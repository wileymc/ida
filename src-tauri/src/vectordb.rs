use anyhow::{Context, Result};
use lru::LruCache;
use rusqlite::{ffi::sqlite3_auto_extension, params, Connection};
use serde::{Deserialize, Serialize};
use std::num::NonZeroUsize;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Once;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Mutex as TokioMutex;
use tracing::{debug, info, trace, warn};

use crate::docs::DocumentChunk;

const EMBEDDING_DIMENSIONS: usize = 1536; // text-embedding-3-small

/// Maximum characters for embedding input
/// text-embedding-3-small has 8192 token limit, ~4 chars per token = ~32k chars
/// Using 24k as safe limit to account for token encoding variations
const MAX_EMBEDDING_CHARS: usize = 24000;

/// Truncate text to stay within embedding model token limits
/// This is applied automatically in embedding generation functions
pub fn truncate_for_embedding(text: &str, max_chars: usize) -> String {
    if text.len() <= max_chars {
        text.to_string()
    } else {
        // Truncate at word boundary if possible
        let truncated = &text[..max_chars];
        if let Some(last_space) = truncated.rfind(' ') {
            truncated[..last_space].to_string()
        } else {
            truncated.to_string()
        }
    }
}

/// Sanitize query text for FTS5 MATCH syntax
/// Escapes special FTS5 characters and wraps phrases in quotes
fn sanitize_fts5_query(query: &str) -> String {
    // Remove or escape FTS5 special characters: " * ( ) : -
    // Split by whitespace and quote each word, then join with OR
    let words: Vec<&str> = query.split_whitespace().filter(|w| !w.is_empty()).collect();

    if words.is_empty() {
        return String::from("\"\"");
    }

    // Escape double quotes within words and wrap each word in quotes
    let quoted_words: Vec<String> = words
        .iter()
        .map(|word| {
            // Remove FTS5 special operators
            let cleaned = word
                .replace("\"", "")
                .replace("*", "")
                .replace("(", "")
                .replace(")", "")
                .replace(":", "")
                .replace("-", " ");

            if cleaned.trim().is_empty() {
                return String::new();
            }

            format!("\"{}\"", cleaned.trim())
        })
        .filter(|w| !w.is_empty())
        .collect();

    if quoted_words.is_empty() {
        return String::from("\"\"");
    }

    // Join with OR to match any of the words
    quoted_words.join(" OR ")
}

/// Parse excluded_paths from JSON string stored in database
fn parse_excluded_paths(json_str: Option<String>) -> Vec<String> {
    json_str
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// Serialize excluded_paths to JSON string for database storage
fn serialize_excluded_paths(paths: &[String]) -> String {
    serde_json::to_string(paths).unwrap_or_else(|_| "[]".to_string())
}

static INIT_VEC: Once = Once::new();

// Global HTTP client for connection pooling
lazy_static::lazy_static! {
    static ref HTTP_CLIENT: reqwest::Client = reqwest::Client::builder()
        .pool_max_idle_per_host(10)
        .pool_idle_timeout(std::time::Duration::from_secs(90))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .expect("Failed to create HTTP client");

    // LRU cache for embeddings (cache up to 1000 queries)
    static ref EMBEDDING_CACHE: Mutex<LruCache<String, Vec<f32>>> =
        Mutex::new(LruCache::new(NonZeroUsize::new(1000).unwrap()));

    static ref EMBEDDING_RATE_STATE: TokioMutex<EmbeddingRateState> = TokioMutex::new(EmbeddingRateState::new());
}

struct EmbeddingRateState {
    window_start: Instant,
    tokens_used: u64,
    requests_used: u64,
}

impl EmbeddingRateState {
    fn new() -> Self {
        Self {
            window_start: Instant::now(),
            tokens_used: 0,
            requests_used: 0,
        }
    }
}

fn get_embedding_limits() -> (u64, u64) {
    let tpm = std::env::var("IDA_EMBEDDING_TPM")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(1_000_000);
    let rpm = std::env::var("IDA_EMBEDDING_RPM")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(3_000);
    (tpm, rpm)
}

fn estimate_tokens_for_embedding(text: &str) -> u64 {
    // Rough estimate: ~4 chars per token
    ((text.chars().count() as f64) / 4.0).ceil() as u64
}

async fn throttle_embedding_request(request_tokens: u64) {
    let (tpm_limit, rpm_limit) = get_embedding_limits();
    if tpm_limit == 0 && rpm_limit == 0 {
        return;
    }

    loop {
        let wait = {
            let mut state = EMBEDDING_RATE_STATE.lock().await;
            let elapsed = state.window_start.elapsed();
            if elapsed >= Duration::from_secs(60) {
                state.window_start = Instant::now();
                state.tokens_used = 0;
                state.requests_used = 0;
            }

            let next_tokens = state.tokens_used.saturating_add(request_tokens);
            let next_requests = state.requests_used.saturating_add(1);

            let tpm_ok = tpm_limit == 0 || next_tokens <= tpm_limit;
            let rpm_ok = rpm_limit == 0 || next_requests <= rpm_limit;

            if tpm_ok && rpm_ok {
                state.tokens_used = next_tokens;
                state.requests_used = next_requests;
                None
            } else {
                Some(Duration::from_secs(60).saturating_sub(elapsed))
            }
        };

        if let Some(wait) = wait {
            tokio::time::sleep(wait).await;
            continue;
        }

        return;
    }
}

fn retry_after_delay(response: &reqwest::Response, fallback_ms: u64) -> Duration {
    if let Some(header) = response.headers().get("retry-after") {
        if let Ok(value) = header.to_str() {
            if let Ok(seconds) = value.parse::<u64>() {
                return Duration::from_secs(seconds);
            }
        }
    }
    Duration::from_millis(fallback_ms)
}

fn summarize_error_text(error_text: &str) -> String {
    const MAX_LEN: usize = 180;
    let trimmed = error_text.trim().replace('\n', " ");
    if trimmed.len() <= MAX_LEN {
        trimmed
    } else {
        format!("{}...", &trimmed[..MAX_LEN])
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchResult {
    pub chunk_id: String,
    pub file_path: String,
    pub title: String,
    pub heading: String,
    pub content: String,
    pub score: f32,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultSearchResult {
    pub chunk_id: String,
    pub file_path: String,
    pub title: String,
    pub heading: String,
    pub content: String,
    pub url: Option<String>,
    pub source_id: String,
    pub source_name: String,
    pub source_type: String,
    pub rank: f32,
}

#[derive(Clone)]
pub struct VectorDB {
    conn: Arc<Mutex<Connection>>,
    #[allow(dead_code)]
    db_path: PathBuf,
}

impl VectorDB {
    fn normalize_timestamp_columns(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        for (table, columns) in [
            ("document_chunks", vec!["created_at", "file_modified"]),
            ("documentation_sources", vec!["created_at", "updated_at"]),
            ("pending_chunks", vec!["created_at"]),
            ("sync_metadata", vec!["value"]),
        ] {
            for column in columns {
                conn.execute(
                    &format!(
                        "UPDATE {table}
                         SET {column} = {column} / 1000
                         WHERE {column} > 100000000000"
                    ),
                    [],
                )?;
            }
        }
        Ok(())
    }

    /// Initialize a new vector database
    pub fn new(db_path: &Path) -> Result<Self> {
        debug!(path = %db_path.display(), "Initializing vector database");

        // Register sqlite-vec extension once globally
        INIT_VEC.call_once(|| {
            unsafe {
                sqlite3_auto_extension(Some(std::mem::transmute(
                    sqlite_vec::sqlite3_vec_init as *const (),
                )));
            }
            debug!("Registered sqlite-vec auto extension");
        });

        // Ensure the parent directory exists
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent).with_context(|| {
                format!("Failed to create database directory: {}", parent.display())
            })?;
        }

        let conn = Connection::open(db_path).context("Failed to open database connection")?;

        // Configure SQLite for better persistence
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA busy_timeout=5000;
             PRAGMA wal_autocheckpoint=1000;
             PRAGMA cache_size=10000;
             PRAGMA temp_store=memory;",
        )
        .context("Failed to configure database")?;

        debug!("Database configured with WAL mode and FULL synchronous");

        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
            db_path: db_path.to_path_buf(),
        };

        db.initialize_schema()?;
        db.normalize_timestamp_columns()?;
        Ok(db)
    }

    /// Create a filesystem-level safety snapshot of the SQLite DB (and WAL sidecars).
    /// This is used before applying unusually large delete batches from sync.
    #[allow(dead_code)]
    pub fn create_safety_backup(&self, label: &str) -> Result<PathBuf> {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();

        let sanitized_label: String = label
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();

        let parent = self
            .db_path
            .parent()
            .ok_or_else(|| anyhow::anyhow!("Database path has no parent directory"))?;
        let backups_dir = parent.join("safety_backups");
        std::fs::create_dir_all(&backups_dir)?;

        let file_name = self
            .db_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("vault.db");
        let backup_main = backups_dir.join(format!("{}.{}.{}.bak", file_name, sanitized_label, ts));

        std::fs::copy(&self.db_path, &backup_main)
            .with_context(|| format!("Failed to copy DB to {}", backup_main.display()))?;

        // Copy sidecars if present so WAL-mode state can be recovered as well.
        let wal_src = self.db_path.with_extension("db-wal");
        if wal_src.exists() {
            let wal_dst = backup_main.with_extension("bak-wal");
            let _ = std::fs::copy(&wal_src, wal_dst);
        }

        let shm_src = self.db_path.with_extension("db-shm");
        if shm_src.exists() {
            let shm_dst = backup_main.with_extension("bak-shm");
            let _ = std::fs::copy(&shm_src, shm_dst);
        }

        Ok(backup_main)
    }

    /// Create tables and indices
    fn initialize_schema(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();

        // Document chunks table
        conn.execute(
            "CREATE TABLE IF NOT EXISTS document_chunks (
                id TEXT PRIMARY KEY,
                file_path TEXT NOT NULL,
                title TEXT NOT NULL,
                heading TEXT NOT NULL,
                content TEXT NOT NULL,
                chunk_index INTEGER NOT NULL,
                url TEXT,
                created_at INTEGER NOT NULL
            )",
            [],
        )?;

        // Vector embeddings table using sqlite-vec
        conn.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS vec_embeddings USING vec0(
                chunk_id TEXT PRIMARY KEY,
                embedding FLOAT[1536]
            )",
            [],
        )?;
        // FTS5 virtual table for full-text search (BM25)
        conn.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS fts_chunks USING fts5(
                chunk_id UNINDEXED,
                title,
                heading,
                content,
                tokenize='porter unicode61'
            )",
            [],
        )?;

        // Documentation sources tracking table
        conn.execute(
            "CREATE TABLE IF NOT EXISTS documentation_sources (
                id TEXT PRIMARY KEY,
                source_type TEXT NOT NULL,
                name TEXT NOT NULL,
                url TEXT,
                file_path TEXT,
                chunk_count INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                synced_to_cloud INTEGER NOT NULL DEFAULT 0,
                org_id TEXT,
                status TEXT NOT NULL DEFAULT 'ready',
                is_cloud_source INTEGER NOT NULL DEFAULT 0,
                created_by TEXT,
                folder TEXT
            )",
            [],
        )?;

        // Add folder column if it doesn't exist (migration)
        conn.execute(
            "ALTER TABLE documentation_sources ADD COLUMN folder TEXT",
            [],
        )
        .ok();

        // Add excluded_paths column if it doesn't exist (migration)
        // Stores JSON array of excluded path patterns
        conn.execute(
            "ALTER TABLE documentation_sources ADD COLUMN excluded_paths TEXT DEFAULT '[]'",
            [],
        )
        .ok();

        // Add source_id column to document_chunks if it doesn't exist
        // Check if column exists first
        let has_source_id: bool = conn
            .prepare("SELECT source_id FROM document_chunks LIMIT 1")
            .is_ok();

        if !has_source_id {
            conn.execute(
                "ALTER TABLE document_chunks ADD COLUMN source_id TEXT REFERENCES documentation_sources(id)",
                [],
            ).ok(); // Ignore error if column already exists
        }

        // Add is_cloud_source column if it doesn't exist (migration)
        let has_is_cloud_source: bool = conn
            .prepare("SELECT is_cloud_source FROM documentation_sources LIMIT 1")
            .is_ok();

        if !has_is_cloud_source {
            conn.execute(
                "ALTER TABLE documentation_sources ADD COLUMN is_cloud_source INTEGER NOT NULL DEFAULT 0",
                [],
            ).ok();
        }

        // Add created_by column if it doesn't exist (migration)
        let has_created_by: bool = conn
            .prepare("SELECT created_by FROM documentation_sources LIMIT 1")
            .is_ok();

        if !has_created_by {
            conn.execute(
                "ALTER TABLE documentation_sources ADD COLUMN created_by TEXT",
                [],
            )
            .ok();
        }

        // Add content_hash column to document_chunks for incremental refresh (migration)
        let has_content_hash: bool = conn
            .prepare("SELECT content_hash FROM document_chunks LIMIT 1")
            .is_ok();

        if !has_content_hash {
            conn.execute(
                "ALTER TABLE document_chunks ADD COLUMN content_hash TEXT",
                [],
            )
            .ok();
        }

        // Add file_modified column to document_chunks for incremental refresh (migration)
        let has_file_modified: bool = conn
            .prepare("SELECT file_modified FROM document_chunks LIMIT 1")
            .is_ok();

        if !has_file_modified {
            conn.execute(
                "ALTER TABLE document_chunks ADD COLUMN file_modified INTEGER",
                [],
            )
            .ok();
        }

        // Add index for efficient file path lookups during incremental refresh
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_chunks_file_path ON document_chunks(source_id, file_path)",
            [],
        ).ok();

        // Pending indexing queue for resumable indexing
        conn.execute(
            "CREATE TABLE IF NOT EXISTS pending_chunks (
                id TEXT PRIMARY KEY,
                source_id TEXT NOT NULL,
                file_path TEXT NOT NULL,
                title TEXT NOT NULL,
                heading TEXT NOT NULL,
                content TEXT NOT NULL,
                chunk_index INTEGER NOT NULL,
                url TEXT,
                created_at INTEGER NOT NULL,
                FOREIGN KEY (source_id) REFERENCES documentation_sources(id)
            )",
            [],
        )?;

        // Index for efficient pending chunk queries
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_pending_chunks_source ON pending_chunks(source_id)",
            [],
        )
        .ok();

        // Sync metadata table for tracking cloud sync state per vault
        conn.execute(
            "CREATE TABLE IF NOT EXISTS sync_metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )",
            [],
        )
        .ok();

        // Clean up stale "indexing" statuses from interrupted operations
        // If the app is starting up, any "indexing" status is from a crashed/interrupted operation
        // Use actual chunk count from document_chunks table (not stored chunk_count which may be stale)
        // and update both status and chunk_count to keep them in sync
        let stale_fixed = conn.execute(
            "UPDATE documentation_sources
             SET status = CASE
                 WHEN (SELECT COUNT(*) FROM document_chunks WHERE source_id = documentation_sources.id) > 0 THEN 'ready'
                 ELSE 'error'
             END,
             chunk_count = (SELECT COUNT(*) FROM document_chunks WHERE source_id = documentation_sources.id)
             WHERE status = 'indexing'
             AND id NOT IN (SELECT DISTINCT source_id FROM pending_chunks)",
            [],
        ).unwrap_or(0);

        if stale_fixed > 0 {
            info!(
                count = stale_fixed,
                "Fixed stale indexing statuses on startup"
            );
        }

        // Check for sources with pending chunks that need resuming
        let pending_sources: Vec<String> = {
            let mut stmt = conn.prepare("SELECT DISTINCT source_id FROM pending_chunks")?;
            let results: Vec<String> = stmt
                .query_map([], |row| row.get(0))?
                .filter_map(|r| r.ok())
                .collect();
            results
        };

        if !pending_sources.is_empty() {
            info!(
                count = pending_sources.len(),
                "Found sources with pending chunks to resume"
            );
        }

        debug!("Database schema initialized");
        Ok(())
    }

    /// Insert a document chunk with its embedding
    pub fn insert_chunk(
        &self,
        chunk: &DocumentChunk,
        embedding: Vec<f32>,
        source_id: Option<&str>,
    ) -> Result<()> {
        if embedding.len() != EMBEDDING_DIMENSIONS {
            anyhow::bail!(
                "Embedding dimension mismatch: expected {}, got {}",
                EMBEDDING_DIMENSIONS,
                embedding.len()
            );
        }

        #[allow(unused_mut)]
        let mut conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        // Insert chunk metadata with source_id for proper association
        conn.execute(
            "INSERT OR REPLACE INTO document_chunks
             (id, file_path, title, heading, content, chunk_index, url, created_at, source_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                chunk.id,
                chunk.file_path,
                chunk.title,
                chunk.heading,
                chunk.content,
                chunk.chunk_index,
                chunk.url,
                now,
                source_id
            ],
        )?;

        // Insert embedding vector
        let embedding_blob = serialize_f32_vector(&embedding);
        conn.execute(
            "INSERT OR REPLACE INTO vec_embeddings (chunk_id, embedding) VALUES (?1, ?2)",
            params![chunk.id, embedding_blob],
        )?;

        // Insert into FTS5 for full-text search
        conn.execute(
            "INSERT OR REPLACE INTO fts_chunks (chunk_id, title, heading, content) VALUES (?1, ?2, ?3, ?4)",
            params![chunk.id, chunk.title, chunk.heading, chunk.content],
        )?;

        // Explicit checkpoint to ensure data is written
        conn.cache_flush()?;

        Ok(())
    }

    /// Insert a document chunk with content hash and file modification time for incremental refresh
    pub fn insert_chunk_with_hash(
        &self,
        chunk: &DocumentChunk,
        embedding: Vec<f32>,
        source_id: Option<&str>,
        content_hash: &str,
        file_modified: Option<i64>,
    ) -> Result<()> {
        if embedding.len() != EMBEDDING_DIMENSIONS {
            anyhow::bail!(
                "Embedding dimension mismatch: expected {}, got {}",
                EMBEDDING_DIMENSIONS,
                embedding.len()
            );
        }

        #[allow(unused_mut)]
        let mut conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        // Insert chunk metadata with source_id, content_hash, and file_modified
        conn.execute(
            "INSERT OR REPLACE INTO document_chunks
             (id, file_path, title, heading, content, chunk_index, url, created_at, source_id, content_hash, file_modified)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                chunk.id,
                chunk.file_path,
                chunk.title,
                chunk.heading,
                chunk.content,
                chunk.chunk_index,
                chunk.url,
                now,
                source_id,
                content_hash,
                file_modified,
            ],
        )?;

        // Insert embedding vector
        let embedding_blob = serialize_f32_vector(&embedding);
        conn.execute(
            "INSERT OR REPLACE INTO vec_embeddings (chunk_id, embedding) VALUES (?1, ?2)",
            params![chunk.id, embedding_blob],
        )?;

        // Insert into FTS5 for full-text search
        conn.execute(
            "INSERT OR REPLACE INTO fts_chunks (chunk_id, title, heading, content) VALUES (?1, ?2, ?3, ?4)",
            params![chunk.id, chunk.title, chunk.heading, chunk.content],
        )?;

        conn.cache_flush()?;
        Ok(())
    }

    /// Get file info (content_hash, file_modified) for all files in a source
    /// Returns a map of file_path -> (content_hash, file_modified, chunk_count)
    pub fn get_source_file_info(
        &self,
        source_id: &str,
    ) -> Result<std::collections::HashMap<String, (Option<String>, Option<i64>, i64)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT file_path, content_hash, file_modified, COUNT(*) as chunk_count
             FROM document_chunks
             WHERE source_id = ?1
             GROUP BY file_path",
        )?;

        let mut result = std::collections::HashMap::new();
        let rows = stmt.query_map(params![source_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })?;

        for row in rows {
            let (path, hash, modified, count) = row?;
            result.insert(path, (hash, modified, count));
        }

        Ok(result)
    }

    /// Get URL info (content_hash) for all URLs in a source
    /// Returns a map of url -> (content_hash, chunk_count)
    pub fn get_source_url_info(
        &self,
        source_id: &str,
    ) -> Result<std::collections::HashMap<String, (Option<String>, i64)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT url, content_hash, COUNT(*) as chunk_count
             FROM document_chunks
             WHERE source_id = ?1 AND url IS NOT NULL
             GROUP BY url",
        )?;

        let mut result = std::collections::HashMap::new();
        let rows = stmt.query_map(params![source_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;

        for row in rows {
            let (url, hash, count) = row?;
            result.insert(url, (hash, count));
        }

        Ok(result)
    }

    /// Update content_hash and file_modified for all chunks with a given file_path in a source
    /// This is used for backfilling metadata without re-embedding
    #[allow(dead_code)]
    pub fn update_file_metadata(
        &self,
        source_id: &str,
        file_path: &str,
        content_hash: &str,
        file_modified: i64,
    ) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
        let updated = conn.execute(
            "UPDATE document_chunks SET content_hash = ?1, file_modified = ?2 WHERE source_id = ?3 AND file_path = ?4",
            params![content_hash, file_modified, source_id, file_path],
        )?;
        Ok(updated)
    }

    /// Delete all chunks for a specific file path within a source
    pub fn delete_chunks_for_file(&self, source_id: &str, file_path: &str) -> Result<usize> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        // Get chunk IDs for this file
        let chunk_ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM document_chunks WHERE source_id = ?1 AND file_path = ?2",
            )?;
            let ids: Vec<String> = stmt
                .query_map(params![source_id, file_path], |row| row.get(0))?
                .filter_map(|r| r.ok())
                .collect();
            ids
        };

        let count = chunk_ids.len();

        if !chunk_ids.is_empty() {
            for batch in chunk_ids.chunks(500) {
                let placeholders: String = batch
                    .iter()
                    .enumerate()
                    .map(|(i, _)| format!("?{}", i + 1))
                    .collect::<Vec<_>>()
                    .join(",");

                let sql_fts = format!(
                    "DELETE FROM fts_chunks WHERE chunk_id IN ({})",
                    placeholders
                );
                let sql_vec = format!(
                    "DELETE FROM vec_embeddings WHERE chunk_id IN ({})",
                    placeholders
                );
                let sql_chunks =
                    format!("DELETE FROM document_chunks WHERE id IN ({})", placeholders);

                let params: Vec<&dyn rusqlite::ToSql> =
                    batch.iter().map(|id| id as &dyn rusqlite::ToSql).collect();

                tx.execute(&sql_fts, params.as_slice())?;
                tx.execute(&sql_vec, params.as_slice())?;
                tx.execute(&sql_chunks, params.as_slice())?;
            }
        }

        tx.commit()?;
        Ok(count)
    }

    /// Delete all chunks for a specific URL within a source
    pub fn delete_chunks_for_url(&self, source_id: &str, url: &str) -> Result<usize> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        // Get chunk IDs for this URL
        let chunk_ids: Vec<String> = {
            let mut stmt =
                tx.prepare("SELECT id FROM document_chunks WHERE source_id = ?1 AND url = ?2")?;
            let ids: Vec<String> = stmt
                .query_map(params![source_id, url], |row| row.get(0))?
                .filter_map(|r| r.ok())
                .collect();
            ids
        };

        let count = chunk_ids.len();

        if !chunk_ids.is_empty() {
            for batch in chunk_ids.chunks(500) {
                let placeholders: String = batch
                    .iter()
                    .enumerate()
                    .map(|(i, _)| format!("?{}", i + 1))
                    .collect::<Vec<_>>()
                    .join(",");

                let sql_fts = format!(
                    "DELETE FROM fts_chunks WHERE chunk_id IN ({})",
                    placeholders
                );
                let sql_vec = format!(
                    "DELETE FROM vec_embeddings WHERE chunk_id IN ({})",
                    placeholders
                );
                let sql_chunks =
                    format!("DELETE FROM document_chunks WHERE id IN ({})", placeholders);

                let params: Vec<&dyn rusqlite::ToSql> =
                    batch.iter().map(|id| id as &dyn rusqlite::ToSql).collect();

                tx.execute(&sql_fts, params.as_slice())?;
                tx.execute(&sql_vec, params.as_slice())?;
                tx.execute(&sql_chunks, params.as_slice())?;
            }
        }

        tx.commit()?;
        Ok(count)
    }

    /// Hybrid search combining vector similarity and BM25 keyword search
    /// Uses Reciprocal Rank Fusion (RRF) to combine scores
    pub fn search_hybrid(
        &self,
        query_text: &str,
        query_embedding: Vec<f32>,
        limit: usize,
    ) -> Result<Vec<SearchResult>> {
        if query_embedding.len() != EMBEDDING_DIMENSIONS {
            anyhow::bail!("Query embedding dimension mismatch");
        }

        let conn = self.conn.lock().unwrap();

        // Debug: Count total chunks and embeddings
        let chunk_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM document_chunks", [], |row| row.get(0))
            .unwrap_or(0);
        let embedding_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM vec_embeddings", [], |row| row.get(0))
            .unwrap_or(0);
        eprintln!(
            "[SEARCH-HYBRID] Database has {} chunks, {} embeddings",
            chunk_count, embedding_count
        );
        eprintln!("[SEARCH-HYBRID] Query: '{}'", query_text);

        // 1. Vector search - get top 2*limit candidates
        let embedding_blob = serialize_f32_vector(&query_embedding);
        let mut vector_stmt = conn.prepare(
            "SELECT
                chunk_id,
                vec_distance_cosine(embedding, ?1) as distance
             FROM vec_embeddings
             ORDER BY distance ASC
             LIMIT ?2",
        )?;

        let vector_results = vector_stmt.query_map(params![embedding_blob, limit * 2], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, f32>(1)?))
        })?;

        let mut vector_scores: std::collections::HashMap<String, f32> =
            std::collections::HashMap::new();
        for (rank, result) in vector_results.enumerate() {
            let (chunk_id, distance) = result?;
            let score = 1.0 - distance; // Convert to similarity
            vector_scores.insert(chunk_id.clone(), score);
            // Also store rank for RRF
            vector_scores
                .entry(chunk_id)
                .and_modify(|s| *s = (*s * 0.7) + ((1.0 / (rank as f32 + 60.0)) * 0.3));
        }
        eprintln!(
            "[SEARCH-HYBRID] Vector search found {} candidates",
            vector_scores.len()
        );

        // 2. FTS5 keyword search - get top 2*limit candidates
        // Sanitize the query text for FTS5 syntax
        let sanitized_query = sanitize_fts5_query(query_text);
        eprintln!("[SEARCH-HYBRID] FTS5 query: '{}'", sanitized_query);

        let mut fts_stmt = conn.prepare(
            "SELECT
                chunk_id,
                rank
             FROM fts_chunks
             WHERE fts_chunks MATCH ?1
             ORDER BY rank
             LIMIT ?2",
        )?;

        let fts_results = fts_stmt.query_map(params![sanitized_query, limit * 2], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, f32>(1)?))
        })?;

        let mut fts_scores: std::collections::HashMap<String, f32> =
            std::collections::HashMap::new();
        for (rank, result) in fts_results.enumerate() {
            let (chunk_id, bm25_score) = result?;
            // Normalize BM25 score (negative, closer to 0 is better)
            let normalized_score = 1.0 / (1.0 + (-bm25_score).abs());
            fts_scores.insert(chunk_id.clone(), normalized_score);
            // Also add RRF component
            fts_scores
                .entry(chunk_id)
                .and_modify(|s| *s = (*s * 0.7) + ((1.0 / (rank as f32 + 60.0)) * 0.3));
        }
        eprintln!(
            "[SEARCH-HYBRID] FTS5 search found {} candidates",
            fts_scores.len()
        );

        // 3. Combine scores using weighted sum
        let mut combined_scores: std::collections::HashMap<String, f32> =
            std::collections::HashMap::new();

        // Get all unique chunk IDs
        let all_chunk_ids: std::collections::HashSet<String> = vector_scores
            .keys()
            .chain(fts_scores.keys())
            .cloned()
            .collect();

        for chunk_id in all_chunk_ids {
            let vector_score = vector_scores.get(&chunk_id).copied().unwrap_or(0.0);
            let fts_score = fts_scores.get(&chunk_id).copied().unwrap_or(0.0);

            // Weighted combination: 70% vector, 30% keyword
            // If both found, boost the score
            let combined = if vector_score > 0.0 && fts_score > 0.0 {
                (vector_score * 0.7 + fts_score * 0.3) * 1.2 // Boost when both match
            } else {
                vector_score * 0.7 + fts_score * 0.3
            };

            combined_scores.insert(chunk_id, combined);
        }

        // 4. Sort by combined score and get top results
        let mut ranked_chunks: Vec<(String, f32)> = combined_scores.into_iter().collect();
        ranked_chunks.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        eprintln!(
            "[SEARCH-HYBRID] Combined {} unique chunks, top 5 scores: {:?}",
            ranked_chunks.len(),
            ranked_chunks
                .iter()
                .take(5)
                .map(|(id, s)| (id.chars().take(20).collect::<String>(), *s))
                .collect::<Vec<_>>()
        );
        ranked_chunks.truncate(limit);

        // 5. Fetch full chunk data
        let mut results = Vec::new();
        for (chunk_id, score) in ranked_chunks {
            let chunk_data = conn.query_row(
                "SELECT id, file_path, title, heading, content, url FROM document_chunks WHERE id = ?1",
                params![chunk_id],
                |row| {
                    Ok(SearchResult {
                        chunk_id: row.get(0)?,
                        file_path: row.get(1)?,
                        title: row.get(2)?,
                        heading: row.get(3)?,
                        content: row.get(4)?,
                        score,
                        url: row.get(5)?,
                    })
                },
            )?;
            results.push(chunk_data);
        }

        Ok(results)
    }

    /// Hybrid search with exclusion filtering
    /// Excludes chunks whose file_path starts with any of the excluded paths
    pub fn search_hybrid_with_exclusions(
        &self,
        query_text: &str,
        query_embedding: Vec<f32>,
        limit: usize,
        excluded_paths: &[String],
    ) -> Result<Vec<SearchResult>> {
        // If no exclusions, use the regular search
        if excluded_paths.is_empty() {
            return self.search_hybrid(query_text, query_embedding, limit);
        }

        // Get more results to account for filtered ones
        let extra_limit = limit + excluded_paths.len() * 2;
        let results = self.search_hybrid(query_text, query_embedding, extra_limit)?;

        // Filter out excluded paths
        let filtered: Vec<SearchResult> = results
            .into_iter()
            .filter(|r| {
                !excluded_paths.iter().any(|excluded| {
                    // Match if file_path starts with the excluded path
                    // Handle both folder: prefix and raw paths
                    let excluded_clean = excluded.strip_prefix("folder:").unwrap_or(excluded);
                    r.file_path.starts_with(excluded_clean)
                        || r.file_path.contains(&format!("/{}", excluded_clean))
                })
            })
            .take(limit)
            .collect();

        Ok(filtered)
    }

    /// Get all excluded paths for sources in this vault
    pub fn get_all_source_exclusions(
        &self,
    ) -> Result<std::collections::HashMap<String, Vec<String>>> {
        let sources = self.get_sources()?;
        Ok(sources
            .into_iter()
            .filter(|s| !s.excluded_paths.is_empty())
            .map(|s| (s.id, s.excluded_paths))
            .collect())
    }

    /// Get total number of chunks in database
    #[allow(dead_code)]
    pub fn count_chunks(&self) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
        let count: usize =
            conn.query_row("SELECT COUNT(*) FROM document_chunks", [], |row| row.get(0))?;
        Ok(count)
    }

    /// Get statistics about the database
    pub fn get_stats(&self) -> Result<DatabaseStats> {
        let conn = self.conn.lock().unwrap();

        let total_chunks: usize =
            conn.query_row("SELECT COUNT(*) FROM document_chunks", [], |row| row.get(0))?;

        let total_files: usize = conn.query_row(
            "SELECT COUNT(DISTINCT file_path) FROM document_chunks",
            [],
            |row| row.get(0),
        )?;

        Ok(DatabaseStats {
            total_chunks,
            total_files,
        })
    }

    /// Count total number of documentation sources
    pub fn count_sources(&self) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
        let count: usize =
            conn.query_row("SELECT COUNT(*) FROM documentation_sources", [], |row| {
                row.get(0)
            })?;
        Ok(count)
    }

    /// Get sample chunk titles and headings for generating chat suggestions
    /// Returns a list of (title, heading, content_preview) tuples
    /// Respects excluded paths - chunks from excluded directories are filtered out
    pub fn get_sample_chunk_info(
        &self,
        limit: usize,
        excluded_paths: &[String],
    ) -> Result<Vec<(String, String, String)>> {
        let conn = self.conn.lock().unwrap();

        // Get extra samples to account for filtering
        let fetch_limit = if excluded_paths.is_empty() {
            limit
        } else {
            limit * 2
        };

        // Get diverse samples by selecting from different sources and varying content
        let mut stmt = conn.prepare(
            "SELECT DISTINCT file_path, title, heading, substr(content, 1, 200) as preview
             FROM document_chunks
             WHERE heading != '' AND heading != title
             ORDER BY RANDOM()
             LIMIT ?1",
        )?;

        let all_samples: Vec<(String, String, String, String)> = stmt
            .query_map(params![fetch_limit], |row| {
                Ok((
                    row.get::<_, String>(0)?, // file_path
                    row.get::<_, String>(1)?, // title
                    row.get::<_, String>(2)?, // heading
                    row.get::<_, String>(3)?, // preview
                ))
            })?
            .filter_map(|r| r.ok())
            .collect();

        // Filter out excluded paths
        let samples: Vec<(String, String, String)> = all_samples
            .into_iter()
            .filter(|(file_path, _, _, _)| {
                !excluded_paths.iter().any(|excluded| {
                    let excluded_clean = excluded.strip_prefix("folder:").unwrap_or(excluded);
                    file_path.starts_with(excluded_clean)
                        || file_path.contains(&format!("/{}", excluded_clean))
                })
            })
            .map(|(_, title, heading, preview)| (title, heading, preview))
            .take(limit)
            .collect();

        Ok(samples)
    }

    /// Force flush all pending writes to disk
    pub fn flush(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.cache_flush()?;
        // Execute WAL checkpoint to ensure all data is in the main database file
        conn.execute_batch("PRAGMA wal_checkpoint(FULL);")?;
        debug!("Database flushed to disk");
        Ok(())
    }

    /// Verify if a URL exists in the database
    /// Returns true only if the URL is actually stored in document_chunks
    #[allow(dead_code)]
    pub fn verify_url_exists(&self, url: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM document_chunks WHERE url = ?1",
            params![url],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    }

    /// Get a single chunk by ID
    #[allow(dead_code)]
    pub fn get_chunk(&self, chunk_id: &str) -> Result<Option<DocumentChunk>> {
        let conn = self.conn.lock().unwrap();
        let result = conn.query_row(
            "SELECT id, file_path, title, heading, content, chunk_index, url
             FROM document_chunks WHERE id = ?1",
            params![chunk_id],
            |row| {
                Ok(DocumentChunk {
                    id: row.get(0)?,
                    file_path: row.get(1)?,
                    title: row.get(2)?,
                    heading: row.get(3)?,
                    content: row.get(4)?,
                    chunk_index: row.get(5)?,
                    url: row.get(6)?,
                    metadata: None,
                })
            },
        );

        match result {
            Ok(chunk) => Ok(Some(chunk)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Get embedding for a chunk
    #[allow(dead_code)]
    pub fn get_embedding(&self, chunk_id: &str) -> Result<Option<Vec<f32>>> {
        let conn = self.conn.lock().unwrap();
        let result: Result<Vec<u8>, _> = conn.query_row(
            "SELECT embedding FROM vec_embeddings WHERE chunk_id = ?1",
            params![chunk_id],
            |row| row.get(0),
        );

        match result {
            Ok(blob) => {
                let embedding = deserialize_f32_vector(&blob);
                Ok(Some(embedding))
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Delete a chunk by ID
    pub fn delete_chunk(&self, chunk_id: &str) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        // Delete from FTS
        tx.execute(
            "DELETE FROM fts_chunks WHERE chunk_id = ?1",
            params![chunk_id],
        )?;

        // Delete embedding
        tx.execute(
            "DELETE FROM vec_embeddings WHERE chunk_id = ?1",
            params![chunk_id],
        )?;

        // Delete chunk
        let deleted = tx.execute(
            "DELETE FROM document_chunks WHERE id = ?1",
            params![chunk_id],
        )?;

        tx.commit()?;
        Ok(deleted > 0)
    }

    /// Get all chunk IDs in the database
    pub fn get_all_chunk_ids(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT id FROM document_chunks")?;
        let ids = stmt
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<String>, _>>()?;
        Ok(ids)
    }

    /// Get all chunks for a specific source with their embeddings (for cloud push)
    pub fn get_chunks_by_source_with_embeddings(
        &self,
        source_id: &str,
    ) -> Result<Vec<(crate::docs::DocumentChunk, Option<Vec<f32>>)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT dc.id, dc.file_path, dc.title, dc.heading, dc.content, dc.url, dc.chunk_index, ve.embedding
             FROM document_chunks dc
             LEFT JOIN vec_embeddings ve ON dc.id = ve.chunk_id
             WHERE dc.source_id = ?1"
        )?;

        let chunks = stmt
            .query_map(params![source_id], |row| {
                let embedding_blob: Option<Vec<u8>> = row.get(7)?;
                let embedding = embedding_blob.map(|blob| deserialize_f32_vector(&blob));

                Ok((
                    crate::docs::DocumentChunk {
                        id: row.get(0)?,
                        file_path: row.get(1)?,
                        title: row.get(2)?,
                        heading: row.get(3)?,
                        content: row.get(4)?,
                        url: row.get(5)?,
                        chunk_index: row.get::<_, i32>(6)? as usize,
                        metadata: None,
                    },
                    embedding,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(chunks)
    }

    /// Get all chunks for a specific source
    pub fn get_chunks_by_source(&self, source_id: &str) -> Result<Vec<crate::docs::DocumentChunk>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, file_path, title, heading, content, url, chunk_index
             FROM document_chunks WHERE source_id = ?1",
        )?;

        let chunks = stmt
            .query_map(params![source_id], |row| {
                Ok(crate::docs::DocumentChunk {
                    id: row.get(0)?,
                    file_path: row.get(1)?,
                    title: row.get(2)?,
                    heading: row.get(3)?,
                    content: row.get(4)?,
                    url: row.get(5)?,
                    chunk_index: row.get::<_, i32>(6)? as usize,
                    metadata: None,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(chunks)
    }

    /// Get file tree summary for a source (file paths with chunk counts, no content)
    pub fn get_source_file_tree(&self, source_id: &str) -> Result<Vec<(String, i64)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT COALESCE(file_path, url, 'unknown') as path, COUNT(*) as chunk_count
             FROM document_chunks
             WHERE source_id = ?1
             GROUP BY path
             ORDER BY path",
        )?;

        let files = stmt
            .query_map(params![source_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(files)
    }

    /// Get chunks for a specific file path within a source
    pub fn get_chunks_for_file(
        &self,
        source_id: &str,
        file_path: &str,
    ) -> Result<Vec<crate::docs::DocumentChunk>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, file_path, title, heading, content, url, chunk_index
             FROM document_chunks
             WHERE source_id = ?1 AND (file_path = ?2 OR url = ?2)
             ORDER BY chunk_index",
        )?;

        let chunks = stmt
            .query_map(params![source_id, file_path], |row| {
                Ok(crate::docs::DocumentChunk {
                    id: row.get(0)?,
                    file_path: row.get(1)?,
                    title: row.get(2)?,
                    heading: row.get(3)?,
                    content: row.get(4)?,
                    url: row.get(5)?,
                    chunk_index: row.get::<_, i32>(6)? as usize,
                    metadata: None,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(chunks)
    }

    /// Search chunks within a vault using full-text search
    /// Returns matching chunks grouped by source with relevance scores
    pub fn search_vault_chunks(
        &self,
        vault_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<VaultSearchResult>> {
        if query.trim().is_empty() {
            return Ok(vec![]);
        }

        let conn = self.conn.lock().unwrap();
        let sanitized_query = sanitize_fts5_query(query);

        // Search FTS5 and join with document_chunks to get source info
        // Filter by vault_id through documentation_sources
        let mut stmt = conn.prepare(
            "SELECT
                dc.id,
                dc.file_path,
                dc.title,
                dc.heading,
                dc.content,
                dc.url,
                dc.source_id,
                ds.name as source_name,
                ds.source_type,
                fts.rank
             FROM fts_chunks fts
             JOIN document_chunks dc ON dc.id = fts.chunk_id
             JOIN documentation_sources ds ON ds.id = dc.source_id
             WHERE fts MATCH ?1
               AND ds.vault_id = ?2
             ORDER BY fts.rank
             LIMIT ?3",
        )?;

        let results = stmt
            .query_map(params![sanitized_query, vault_id, limit], |row| {
                Ok(VaultSearchResult {
                    chunk_id: row.get(0)?,
                    file_path: row.get(1)?,
                    title: row.get(2)?,
                    heading: row.get(3)?,
                    content: row.get(4)?,
                    url: row.get(5)?,
                    source_id: row.get(6)?,
                    source_name: row.get(7)?,
                    source_type: row.get(8)?,
                    rank: row.get(9)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(results)
    }

    // ========================================================================
    // Source Management
    // ========================================================================

    /// Create a new documentation source
    pub fn create_source(&self, source: &DocumentationSource) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO documentation_sources
             (id, source_type, name, url, file_path, chunk_count, created_at, updated_at, synced_to_cloud, org_id, status, is_cloud_source, created_by, folder)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                source.id,
                source.source_type,
                source.name,
                source.url,
                source.file_path,
                source.chunk_count,
                source.created_at,
                source.updated_at,
                source.synced_to_cloud,
                source.org_id,
                source.status,
                source.is_cloud_source,
                source.created_by,
                source.folder,
            ],
        )?;
        Ok(())
    }

    /// Get all documentation sources
    pub fn get_sources(&self) -> Result<Vec<DocumentationSource>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, source_type, name, url, file_path, chunk_count, created_at, updated_at, synced_to_cloud, org_id, status, is_cloud_source, created_by, folder, excluded_paths
             FROM documentation_sources
             ORDER BY updated_at DESC"
        )?;

        let sources = stmt
            .query_map([], |row| {
                Ok(DocumentationSource {
                    id: row.get(0)?,
                    source_type: row.get(1)?,
                    name: row.get(2)?,
                    url: row.get(3)?,
                    file_path: row.get(4)?,
                    chunk_count: row.get(5)?,
                    created_at: row.get(6)?,
                    updated_at: row.get(7)?,
                    synced_to_cloud: row.get(8)?,
                    org_id: row.get(9)?,
                    status: row.get(10)?,
                    is_cloud_source: row.get(11)?,
                    created_by: row.get(12)?,
                    folder: row.get(13)?,
                    excluded_paths: parse_excluded_paths(row.get(14)?),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(sources)
    }

    /// Get a documentation source by ID
    pub fn get_source(&self, source_id: &str) -> Result<Option<DocumentationSource>> {
        let conn = self.conn.lock().unwrap();
        let result = conn.query_row(
            "SELECT id, source_type, name, url, file_path, chunk_count, created_at, updated_at, synced_to_cloud, org_id, status, is_cloud_source, created_by, folder, excluded_paths
             FROM documentation_sources WHERE id = ?1",
            params![source_id],
            |row| {
                Ok(DocumentationSource {
                    id: row.get(0)?,
                    source_type: row.get(1)?,
                    name: row.get(2)?,
                    url: row.get(3)?,
                    file_path: row.get(4)?,
                    chunk_count: row.get(5)?,
                    created_at: row.get(6)?,
                    updated_at: row.get(7)?,
                    synced_to_cloud: row.get(8)?,
                    org_id: row.get(9)?,
                    status: row.get(10)?,
                    is_cloud_source: row.get(11)?,
                    created_by: row.get(12)?,
                    folder: row.get(13)?,
                    excluded_paths: parse_excluded_paths(row.get(14)?),
                })
            },
        );

        match result {
            Ok(source) => Ok(Some(source)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Get a documentation source by URL
    pub fn get_source_by_url(&self, url: &str) -> Result<Option<DocumentationSource>> {
        let conn = self.conn.lock().unwrap();
        let result = conn.query_row(
            "SELECT id, source_type, name, url, file_path, chunk_count, created_at, updated_at, synced_to_cloud, org_id, status, is_cloud_source, created_by, folder, excluded_paths
             FROM documentation_sources WHERE url = ?1",
            params![url],
            |row| {
                Ok(DocumentationSource {
                    id: row.get(0)?,
                    source_type: row.get(1)?,
                    name: row.get(2)?,
                    url: row.get(3)?,
                    file_path: row.get(4)?,
                    chunk_count: row.get(5)?,
                    created_at: row.get(6)?,
                    updated_at: row.get(7)?,
                    synced_to_cloud: row.get(8)?,
                    org_id: row.get(9)?,
                    status: row.get(10)?,
                    is_cloud_source: row.get(11)?,
                    created_by: row.get(12)?,
                    folder: row.get(13)?,
                    excluded_paths: parse_excluded_paths(row.get(14)?),
                })
            },
        );

        match result {
            Ok(source) => Ok(Some(source)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Update source chunk count and mark as ready
    pub fn update_source_chunk_count(&self, source_id: &str, chunk_count: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        conn.execute(
            "UPDATE documentation_sources SET chunk_count = ?1, updated_at = ?2, status = 'ready' WHERE id = ?3",
            params![chunk_count, now, source_id],
        )?;
        Ok(())
    }

    /// Update excluded paths for a source
    pub fn update_source_excluded_paths(
        &self,
        source_id: &str,
        excluded_paths: &[String],
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        let excluded_paths_json = serialize_excluded_paths(excluded_paths);

        conn.execute(
            "UPDATE documentation_sources SET excluded_paths = ?1, updated_at = ?2 WHERE id = ?3",
            params![excluded_paths_json, now, source_id],
        )?;
        Ok(())
    }

    /// Get excluded paths for a source
    pub fn get_source_excluded_paths(&self, source_id: &str) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let result: Option<String> = conn
            .query_row(
                "SELECT excluded_paths FROM documentation_sources WHERE id = ?1",
                params![source_id],
                |row| row.get(0),
            )
            .ok();

        Ok(parse_excluded_paths(result))
    }

    /// Update source chunk count from actual database count and mark as ready
    pub fn sync_source_chunk_count(&self, source_id: &str) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        // Get actual chunk count from document_chunks table
        let actual_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM document_chunks WHERE source_id = ?1",
            params![source_id],
            |row| row.get(0),
        )?;

        conn.execute(
            "UPDATE documentation_sources SET chunk_count = ?1, updated_at = ?2, status = 'ready' WHERE id = ?3",
            params![actual_count, now, source_id],
        )?;

        Ok(actual_count)
    }

    /// Update source status
    pub fn update_source_status(&self, source_id: &str, status: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        conn.execute(
            "UPDATE documentation_sources SET status = ?1, updated_at = ?2 WHERE id = ?3",
            params![status, now, source_id],
        )?;
        Ok(())
    }

    // ========================================================================
    // Pending Chunks Queue (for resumable indexing)
    // ========================================================================

    /// Queue chunks for indexing (stores them before embedding generation)
    pub fn queue_pending_chunks(&self, source_id: &str, chunks: &[DocumentChunk]) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        let tx = conn.transaction()?;

        for chunk in chunks {
            tx.execute(
                "INSERT OR REPLACE INTO pending_chunks
                 (id, source_id, file_path, title, heading, content, chunk_index, url, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    chunk.id,
                    source_id,
                    chunk.file_path,
                    chunk.title,
                    chunk.heading,
                    chunk.content,
                    chunk.chunk_index,
                    chunk.url,
                    now,
                ],
            )?;
        }

        tx.commit()?;
        info!(source_id = %source_id, count = chunks.len(), "Queued chunks for indexing");
        Ok(())
    }

    /// Get pending chunks for a source
    pub fn get_pending_chunks(&self, source_id: &str) -> Result<Vec<DocumentChunk>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, file_path, title, heading, content, chunk_index, url
             FROM pending_chunks
             WHERE source_id = ?1
             ORDER BY chunk_index",
        )?;

        let chunks = stmt
            .query_map(params![source_id], |row| {
                Ok(DocumentChunk {
                    id: row.get(0)?,
                    file_path: row.get(1)?,
                    title: row.get(2)?,
                    heading: row.get(3)?,
                    content: row.get(4)?,
                    chunk_index: row.get::<_, i64>(5)? as usize,
                    url: row.get(6)?,
                    metadata: None,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(chunks)
    }

    /// Remove a chunk from the pending queue (after successful indexing)
    pub fn remove_pending_chunk(&self, chunk_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM pending_chunks WHERE id = ?1",
            params![chunk_id],
        )?;
        Ok(())
    }

    /// Remove all pending chunks for a source (cleanup after completion)
    pub fn clear_pending_chunks(&self, source_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let deleted = conn.execute(
            "DELETE FROM pending_chunks WHERE source_id = ?1",
            params![source_id],
        )?;
        if deleted > 0 {
            info!(source_id = %source_id, count = deleted, "Cleared pending chunks");
        }
        Ok(())
    }

    /// Get all sources with pending chunks (for resume on startup)
    pub fn get_sources_with_pending_chunks(&self) -> Result<Vec<(String, i64)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT source_id, COUNT(*) as pending_count
             FROM pending_chunks
             GROUP BY source_id",
        )?;

        let results = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(results)
    }

    /// Get count of pending chunks for a source
    #[allow(dead_code)]
    pub fn get_pending_chunk_count(&self, source_id: &str) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM pending_chunks WHERE source_id = ?1",
            params![source_id],
            |row| row.get(0),
        )?;
        Ok(count)
    }

    /// Update source sync status
    pub fn update_source_synced(
        &self,
        source_id: &str,
        synced: bool,
        org_id: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        conn.execute(
            "UPDATE documentation_sources SET synced_to_cloud = ?1, org_id = ?2, updated_at = ?3 WHERE id = ?4",
            params![synced as i32, org_id, now, source_id],
        )?;
        Ok(())
    }

    /// Update source folder
    pub fn update_source_folder(&self, source_id: &str, folder: Option<&str>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        conn.execute(
            "UPDATE documentation_sources SET folder = ?1, updated_at = ?2 WHERE id = ?3",
            params![folder, now, source_id],
        )?;
        Ok(())
    }

    /// Update source name
    pub fn update_source_name(&self, source_id: &str, name: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        conn.execute(
            "UPDATE documentation_sources SET name = ?1, updated_at = ?2 WHERE id = ?3",
            params![name, now, source_id],
        )?;
        Ok(())
    }

    /// Get all unique folder names
    pub fn get_all_folders(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT DISTINCT folder FROM documentation_sources WHERE folder IS NOT NULL ORDER BY folder"
        )?;

        let folders: Result<Vec<String>, _> =
            stmt.query_map([], |row| row.get::<_, String>(0))?.collect();

        folders.context("Failed to fetch folders")
    }

    /// Upsert a source from cloud sync - uses the original source_id, no prefixing
    /// Creates the source if it doesn't exist, or updates metadata if it does
    /// Returns the source_id (unchanged from input)
    pub fn upsert_source_from_cloud(
        &self,
        source_id: &str,
        source_type: &str,
        source_name: &str,
        source_url: Option<&str>,
        org_id: Option<&str>,
        created_by: Option<&str>,
    ) -> Result<String> {
        let conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        // Check if source already exists
        let exists: bool = conn
            .query_row(
                "SELECT 1 FROM documentation_sources WHERE id = ?1",
                params![source_id],
                |_| Ok(true),
            )
            .unwrap_or(false);

        if exists {
            // Update existing source metadata (but don't overwrite local-only fields)
            conn.execute(
                "UPDATE documentation_sources
                 SET updated_at = ?1, synced_to_cloud = 1
                 WHERE id = ?2",
                params![now, source_id],
            )?;
        } else {
            // Create new source from cloud
            conn.execute(
                "INSERT INTO documentation_sources
                 (id, source_type, name, url, file_path, chunk_count, created_at, updated_at, synced_to_cloud, org_id, status, is_cloud_source, created_by)
                 VALUES (?1, ?2, ?3, ?4, NULL, 0, ?5, ?5, 1, ?6, 'ready', 1, ?7)",
                params![source_id, source_type, source_name, source_url, now, org_id, created_by],
            )?;
        }

        Ok(source_id.to_string())
    }

    /// Check which chunk IDs already exist with matching content (to skip re-embedding)
    /// Returns a set of chunk IDs that exist AND have the same content
    pub fn get_existing_chunk_ids_with_content(
        &self,
        chunks: &[(String, String)],
    ) -> Result<std::collections::HashSet<String>> {
        use std::collections::HashSet;

        let conn = self.conn.lock().unwrap();
        let mut existing = HashSet::new();

        for (chunk_id, content) in chunks {
            let result: Option<String> = conn
                .query_row(
                    "SELECT content FROM document_chunks WHERE id = ?1",
                    params![chunk_id],
                    |row| row.get(0),
                )
                .ok();

            if let Some(existing_content) = result {
                if existing_content == *content {
                    existing.insert(chunk_id.clone());
                }
            }
        }

        Ok(existing)
    }

    /// Insert or update a chunk from the cloud (generates embedding if needed)
    pub fn upsert_cloud_chunk(
        &self,
        chunk: &DocumentChunk,
        source_id: &str,
        embedding: Vec<f32>,
    ) -> Result<bool> {
        if embedding.len() != EMBEDDING_DIMENSIONS {
            anyhow::bail!(
                "Embedding dimension mismatch: expected {}, got {}",
                EMBEDDING_DIMENSIONS,
                embedding.len()
            );
        }

        let mut conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        let tx = conn.transaction()?;

        // Check if chunk already exists
        let exists: bool = tx
            .query_row(
                "SELECT 1 FROM document_chunks WHERE id = ?1",
                params![chunk.id],
                |_| Ok(true),
            )
            .unwrap_or(false);

        // Insert or update chunk metadata
        tx.execute(
            "INSERT INTO document_chunks
             (id, file_path, title, heading, content, chunk_index, url, created_at, source_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
                file_path = excluded.file_path,
                title = excluded.title,
                heading = excluded.heading,
                content = excluded.content,
                chunk_index = excluded.chunk_index,
                url = excluded.url,
                created_at = excluded.created_at,
                source_id = excluded.source_id",
            params![
                chunk.id,
                chunk.file_path,
                chunk.title,
                chunk.heading,
                chunk.content,
                chunk.chunk_index,
                chunk.url,
                now,
                source_id
            ],
        )?;

        // Refresh embedding vector. Delete first to avoid UNIQUE violations
        // on sqlite-vec variants that don't support OR REPLACE consistently.
        tx.execute(
            "DELETE FROM vec_embeddings WHERE chunk_id = ?1",
            params![chunk.id],
        )?;

        let embedding_blob = serialize_f32_vector(&embedding);
        tx.execute(
            "INSERT INTO vec_embeddings (chunk_id, embedding) VALUES (?1, ?2)",
            params![chunk.id, embedding_blob],
        )?;

        // Refresh FTS entry.
        tx.execute(
            "DELETE FROM fts_chunks WHERE chunk_id = ?1",
            params![chunk.id],
        )?;
        tx.execute(
            "INSERT INTO fts_chunks (chunk_id, title, heading, content) VALUES (?1, ?2, ?3, ?4)",
            params![chunk.id, chunk.title, chunk.heading, chunk.content],
        )?;

        tx.commit()?;

        Ok(!exists) // Return true if this was a new chunk
    }

    /// Delete chunks by IDs (used for cloud sync deletions)
    pub fn delete_chunks_by_ids(&self, chunk_ids: &[String]) -> Result<usize> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut deleted = 0;

        for chunk_id in chunk_ids {
            tx.execute(
                "DELETE FROM fts_chunks WHERE chunk_id = ?1",
                params![chunk_id],
            )?;
            tx.execute(
                "DELETE FROM vec_embeddings WHERE chunk_id = ?1",
                params![chunk_id],
            )?;
            let count = tx.execute(
                "DELETE FROM document_chunks WHERE id = ?1",
                params![chunk_id],
            )?;
            deleted += count;
        }

        tx.commit()?;
        Ok(deleted)
    }

    /// Delete chunks by directory path (for a specific source)
    /// This deletes all chunks where the file_path starts with the given directory
    pub fn delete_chunks_by_directory(
        &self,
        source_id: &str,
        directory_path: &str,
    ) -> Result<usize> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        // Normalize directory path and ensure it ends with separator for prefix matching
        let dir_prefix = if directory_path.ends_with('/') || directory_path.ends_with('\\') {
            directory_path.to_string()
        } else {
            format!("{}/", directory_path)
        };

        // Match both forward and backslash variants
        let like_pattern_fwd = format!("{}%", dir_prefix);
        let like_pattern_bck = format!("{}%", dir_prefix.replace('/', "\\"));

        // Get chunk IDs that match this directory
        let chunk_ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM document_chunks
                 WHERE source_id = ?1 AND (
                     file_path LIKE ?2 OR file_path LIKE ?3
                 )",
            )?;
            let rows = stmt.query_map(
                params![source_id, like_pattern_fwd, like_pattern_bck],
                |row| row.get(0),
            )?;
            rows.collect::<Result<Vec<_>, _>>()?
        };

        let total_to_delete = chunk_ids.len();
        if total_to_delete == 0 {
            return Ok(0);
        }

        // Delete in batches using IN clauses for better performance
        const BATCH_SIZE: usize = 100;
        for batch in chunk_ids.chunks(BATCH_SIZE) {
            let placeholders: Vec<String> = (1..=batch.len()).map(|i| format!("?{}", i)).collect();
            let placeholders_str = placeholders.join(", ");

            // Delete from FTS
            let fts_sql = format!(
                "DELETE FROM fts_chunks WHERE chunk_id IN ({})",
                placeholders_str
            );
            let mut fts_stmt = tx.prepare(&fts_sql)?;
            for (i, id) in batch.iter().enumerate() {
                fts_stmt.raw_bind_parameter(i + 1, id)?;
            }
            fts_stmt.raw_execute()?;

            // Delete from vec_embeddings
            let vec_sql = format!(
                "DELETE FROM vec_embeddings WHERE chunk_id IN ({})",
                placeholders_str
            );
            let mut vec_stmt = tx.prepare(&vec_sql)?;
            for (i, id) in batch.iter().enumerate() {
                vec_stmt.raw_bind_parameter(i + 1, id)?;
            }
            vec_stmt.raw_execute()?;

            // Delete from document_chunks
            let chunks_sql = format!(
                "DELETE FROM document_chunks WHERE id IN ({})",
                placeholders_str
            );
            let mut chunks_stmt = tx.prepare(&chunks_sql)?;
            for (i, id) in batch.iter().enumerate() {
                chunks_stmt.raw_bind_parameter(i + 1, id)?;
            }
            chunks_stmt.raw_execute()?;
        }

        // Update source chunk count
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        tx.execute(
            "UPDATE documentation_sources
             SET chunk_count = (SELECT COUNT(*) FROM document_chunks WHERE source_id = ?1),
                 updated_at = ?2
             WHERE id = ?1",
            params![source_id, now],
        )?;

        tx.commit()?;
        Ok(total_to_delete)
    }

    /// Update the chunk count for a cloud source
    pub fn update_cloud_source_count(&self, source_id: &str) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        // Count chunks for this source
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM document_chunks WHERE source_id = ?1",
            params![source_id],
            |row| row.get(0),
        )?;

        conn.execute(
            "UPDATE documentation_sources SET chunk_count = ?1, updated_at = ?2 WHERE id = ?3",
            params![count, now, source_id],
        )?;

        Ok(count)
    }

    /// Delete a documentation source and all its chunks
    pub fn delete_source(&self, source_id: &str) -> Result<DeleteSourceResult> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;

        // Get chunk IDs for this source (by file_path pattern or explicit source_id)
        let chunk_ids: Vec<String> = {
            // First try by source_id column
            let mut stmt = tx.prepare("SELECT id FROM document_chunks WHERE source_id = ?1")?;
            let ids: Vec<String> = stmt
                .query_map(params![source_id], |row| row.get(0))?
                .filter_map(|r| r.ok())
                .collect();

            if ids.is_empty() {
                // Fall back to matching by file_path from the source
                let source_info: Option<(Option<String>, Option<String>)> = tx
                    .query_row(
                        "SELECT url, file_path FROM documentation_sources WHERE id = ?1",
                        params![source_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .ok();

                if let Some((url, file_path)) = source_info {
                    let mut all_ids = Vec::new();
                    if let Some(url) = url {
                        // Extract domain from URL for matching
                        if let Ok(parsed) = url::Url::parse(&url) {
                            if let Some(host) = parsed.host_str() {
                                let mut stmt =
                                    tx.prepare("SELECT id FROM document_chunks WHERE url LIKE ?1")?;
                                let ids: Vec<String> = stmt
                                    .query_map(params![format!("%{}%", host)], |row| row.get(0))?
                                    .filter_map(|r| r.ok())
                                    .collect();
                                all_ids.extend(ids);
                            }
                        }
                    }
                    if let Some(fp) = file_path {
                        let mut stmt =
                            tx.prepare("SELECT id FROM document_chunks WHERE file_path LIKE ?1")?;
                        let ids: Vec<String> = stmt
                            .query_map(params![format!("{}%", fp)], |row| row.get(0))?
                            .filter_map(|r| r.ok())
                            .collect();
                        all_ids.extend(ids);
                    }
                    all_ids
                } else {
                    vec![]
                }
            } else {
                ids
            }
        };

        let chunks_deleted = chunk_ids.len();

        // Delete chunks in batch using IN clause (much faster than one-by-one)
        if !chunk_ids.is_empty() {
            // SQLite has a limit on the number of parameters, so we batch in groups of 500
            for batch in chunk_ids.chunks(500) {
                let placeholders: String = batch
                    .iter()
                    .enumerate()
                    .map(|(i, _)| format!("?{}", i + 1))
                    .collect::<Vec<_>>()
                    .join(",");

                let sql_fts = format!(
                    "DELETE FROM fts_chunks WHERE chunk_id IN ({})",
                    placeholders
                );
                let sql_vec = format!(
                    "DELETE FROM vec_embeddings WHERE chunk_id IN ({})",
                    placeholders
                );
                let sql_chunks =
                    format!("DELETE FROM document_chunks WHERE id IN ({})", placeholders);

                let params: Vec<&dyn rusqlite::ToSql> =
                    batch.iter().map(|id| id as &dyn rusqlite::ToSql).collect();

                tx.execute(&sql_fts, params.as_slice())?;
                tx.execute(&sql_vec, params.as_slice())?;
                tx.execute(&sql_chunks, params.as_slice())?;
            }
        }

        // Delete the source record
        tx.execute(
            "DELETE FROM documentation_sources WHERE id = ?1",
            params![source_id],
        )?;

        tx.commit()?;

        Ok(DeleteSourceResult {
            source_id: source_id.to_string(),
            chunks_deleted,
        })
    }

    /// Get sources with aggregated stats
    pub fn get_sources_with_stats(&self) -> Result<Vec<DocumentationSourceWithStats>> {
        let conn = self.conn.lock().unwrap();

        // Get sources
        let mut stmt = conn.prepare(
            "SELECT s.id, s.source_type, s.name, s.url, s.file_path, s.chunk_count,
                    s.created_at, s.updated_at, s.synced_to_cloud, s.org_id, s.status,
                    (SELECT COUNT(*) FROM document_chunks WHERE source_id = s.id) as actual_chunks,
                    s.is_cloud_source, s.created_by
             FROM documentation_sources s
             ORDER BY s.updated_at DESC",
        )?;

        let sources = stmt
            .query_map([], |row| {
                let stored_count: i64 = row.get(5)?;
                let actual_count: i64 = row.get(11)?;
                // Use actual count if available, otherwise stored count
                let chunk_count = if actual_count > 0 {
                    actual_count
                } else {
                    stored_count
                };

                Ok(DocumentationSourceWithStats {
                    id: row.get(0)?,
                    source_type: row.get(1)?,
                    name: row.get(2)?,
                    url: row.get(3)?,
                    file_path: row.get(4)?,
                    chunk_count,
                    created_at: row.get(6)?,
                    updated_at: row.get(7)?,
                    synced_to_cloud: row.get(8)?,
                    org_id: row.get(9)?,
                    status: row.get(10)?,
                    is_cloud_source: row.get(12)?,
                    created_by: row.get(13)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(sources)
    }

    /// Infer sources from existing chunks (for migration)
    pub fn infer_sources_from_chunks(&self) -> Result<Vec<DocumentationSource>> {
        let conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        // Group chunks by URL domain or file path
        let mut stmt = conn.prepare(
            "SELECT
                COALESCE(
                    -- Extract domain from URL
                    CASE WHEN url IS NOT NULL AND url != ''
                        THEN SUBSTR(url, INSTR(url, '://') + 3,
                             CASE WHEN INSTR(SUBSTR(url, INSTR(url, '://') + 3), '/') > 0
                                  THEN INSTR(SUBSTR(url, INSTR(url, '://') + 3), '/') - 1
                                  ELSE LENGTH(SUBSTR(url, INSTR(url, '://') + 3)) END)
                        ELSE NULL END,
                    -- Or use base file path
                    CASE WHEN INSTR(file_path, '/') > 0
                        THEN SUBSTR(file_path, 1, INSTR(file_path, '/'))
                        ELSE file_path END
                ) as source_key,
                MIN(url) as sample_url,
                MIN(file_path) as sample_path,
                COUNT(*) as chunk_count,
                MIN(created_at) as first_created
             FROM document_chunks
             WHERE source_id IS NULL OR source_id = ''
             GROUP BY source_key
             ORDER BY chunk_count DESC",
        )?;

        let inferred: Vec<DocumentationSource> = stmt
            .query_map([], |row| {
                let source_key: String = row.get(0)?;
                let sample_url: Option<String> = row.get(1)?;
                let sample_path: Option<String> = row.get(2)?;
                let chunk_count: i64 = row.get(3)?;
                let first_created: i64 = row.get(4)?;

                let (source_type, name) = if sample_url.is_some() {
                    ("url".to_string(), source_key.clone())
                } else {
                    ("folder".to_string(), source_key.clone())
                };

                Ok(DocumentationSource {
                    id: format!("inferred-{}", uuid::Uuid::now_v7()),
                    source_type,
                    name,
                    url: sample_url,
                    file_path: sample_path,
                    chunk_count,
                    created_at: first_created,
                    updated_at: now,
                    synced_to_cloud: false,
                    org_id: None,
                    status: "ready".to_string(),
                    is_cloud_source: false,
                    created_by: None,
                    folder: None,
                    excluded_paths: vec![],
                })
            })?
            .filter_map(|r| r.ok())
            .collect();

        Ok(inferred)
    }

    fn get_sync_metadata_i64(&self, key: &str) -> Option<i64> {
        let conn = self.conn.lock().ok()?;
        conn.query_row(
            "SELECT value FROM sync_metadata WHERE key = ?1",
            params![key],
            |row| {
                let value: String = row.get(0)?;
                value
                    .parse::<i64>()
                    .map_err(|_| rusqlite::Error::InvalidQuery)
            },
        )
        .ok()
    }

    fn set_sync_metadata_i64(&self, key: &str, value: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO sync_metadata (key, value) VALUES (?1, ?2)",
            params![key, value.to_string()],
        )?;
        Ok(())
    }

    fn delete_sync_metadata(&self, key: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM sync_metadata WHERE key = ?1", params![key])?;
        Ok(())
    }

    /// Get the cloud sync version for delta syncing
    pub fn get_cloud_sync_version(&self) -> Option<i64> {
        self.get_sync_metadata_i64("cloud_sync_version")
    }

    /// Set the cloud sync version for delta syncing
    pub fn set_cloud_sync_version(&self, version: i64) -> Result<()> {
        self.set_sync_metadata_i64("cloud_sync_version", version)
    }

    /// Get resumable snapshot offset for vault chunk hydration.
    pub fn get_chunk_snapshot_offset(&self) -> Option<i64> {
        self.get_sync_metadata_i64("chunk_snapshot_offset")
    }

    /// Persist resumable snapshot offset for vault chunk hydration.
    pub fn set_chunk_snapshot_offset(&self, offset: i64) -> Result<()> {
        self.set_sync_metadata_i64("chunk_snapshot_offset", offset)
    }

    /// Clear resumable snapshot offset after successful snapshot completion.
    pub fn clear_chunk_snapshot_offset(&self) -> Result<()> {
        self.delete_sync_metadata("chunk_snapshot_offset")
    }
}

/// Documentation source record
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentationSource {
    pub id: String,
    pub source_type: String, // "url", "folder", "paste", "cloud"
    pub name: String,
    pub url: Option<String>,
    pub file_path: Option<String>,
    pub chunk_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub synced_to_cloud: bool,
    pub org_id: Option<String>,
    pub status: String, // "ready", "indexing", "error"
    #[serde(default)]
    pub is_cloud_source: bool, // true if pulled from cloud, false if indexed locally
    pub created_by: Option<String>, // email of user who created this source
    pub folder: Option<String>, // folder/category for organization
    #[serde(default)]
    pub excluded_paths: Vec<String>, // paths/directories excluded from recommendations and chat
}

/// Documentation source with computed stats
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentationSourceWithStats {
    pub id: String,
    pub source_type: String,
    pub name: String,
    pub url: Option<String>,
    pub file_path: Option<String>,
    pub chunk_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub synced_to_cloud: bool,
    pub org_id: Option<String>,
    pub status: String,
    #[serde(default)]
    pub is_cloud_source: bool,
    pub created_by: Option<String>,
}

/// Result of deleting a source
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeleteSourceResult {
    pub source_id: String,
    pub chunks_deleted: usize,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DatabaseStats {
    pub total_chunks: usize,
    pub total_files: usize,
}

/// Serialize f32 vector to bytes for sqlite-vec
fn serialize_f32_vector(vec: &[f32]) -> Vec<u8> {
    vec.iter().flat_map(|&f| f.to_le_bytes()).collect()
}

/// Deserialize bytes to f32 vector
#[allow(dead_code)]
fn deserialize_f32_vector(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

/// Generate embeddings using OpenAI API via proxy with caching
/// Automatically truncates text to stay within model token limits
pub async fn generate_embedding(text: &str) -> Result<Vec<f32>> {
    // Truncate text to stay within token limits
    let truncated_text = truncate_for_embedding(text, MAX_EMBEDDING_CHARS);
    let request_tokens = estimate_tokens_for_embedding(&truncated_text);

    // Create a cache key (simple hash of the text)
    let cache_key = truncated_text.clone();

    // Check cache first
    {
        let mut cache = EMBEDDING_CACHE.lock().unwrap();
        if let Some(cached_embedding) = cache.get(&cache_key) {
            trace!("Embedding cache hit");
            return Ok(cached_embedding.clone());
        }
    }

    trace!("Embedding cache miss, generating new embedding");

    #[derive(Serialize)]
    struct EmbeddingRequest {
        input: String,
        model: String,
    }

    #[derive(Deserialize)]
    struct EmbeddingResponse {
        data: Vec<EmbeddingData>,
    }

    #[derive(Deserialize)]
    struct EmbeddingData {
        embedding: Vec<f32>,
    }

    let request = EmbeddingRequest {
        input: truncated_text.clone(),
        model: "text-embedding-3-small".to_string(),
    };

    const MAX_RETRIES: u32 = 5;
    let mut retry_count = 0;
    let embedding_response: EmbeddingResponse = loop {
        throttle_embedding_request(request_tokens).await;
        let response = crate::proxy::proxy_post_json(
            crate::proxy::endpoints::OPENAI_EMBEDDINGS,
            &request,
            None, // No auth required for now
        )
        .await
        .context("Failed to send embedding request to proxy")?;

        if response.status().is_success() {
            break response.json().await?;
        }

        let status = response.status();
        let delay = retry_after_delay(&response, 1000 * (2_u64.pow(retry_count + 1)));
        let error_text = response.text().await?;

        if error_text.contains("insufficient_quota") || error_text.contains("billing") {
            anyhow::bail!(
                "OpenAI API quota exceeded - check your billing: {}",
                error_text
            );
        }

        let is_rate_limited = status.as_u16() == 429;
        let is_retryable = is_rate_limited || status.is_server_error();

        if is_retryable && retry_count < MAX_RETRIES {
            retry_count += 1;
            warn!(
                status = %status,
                retry = retry_count,
                delay_ms = delay.as_millis() as u64,
                error_preview = %summarize_error_text(&error_text),
                "Embedding request failed; retrying (429=rate limit, 5xx=transient proxy/OpenAI error)"
            );
            tokio::time::sleep(delay).await;
            continue;
        }

        anyhow::bail!("OpenAI Embedding API error {}: {}", status, error_text);
    };
    let embedding = embedding_response.data[0].embedding.clone();

    // Cache the result
    {
        let mut cache = EMBEDDING_CACHE.lock().unwrap();
        cache.put(cache_key, embedding.clone());
    }

    Ok(embedding)
}

/// Generate embeddings for multiple texts in a single API call (batch)
/// OpenAI supports up to 2048 inputs per request, but we cap at 100 for safety
/// Automatically truncates texts to stay within model token limits
pub async fn generate_embeddings_batch(texts: &[String]) -> Result<Vec<Vec<f32>>> {
    if texts.is_empty() {
        return Ok(vec![]);
    }

    // Truncate all texts to stay within token limits
    let truncated_texts: Vec<String> = texts
        .iter()
        .map(|t| truncate_for_embedding(t, MAX_EMBEDDING_CHARS))
        .collect();

    // Check cache for all texts first (use truncated text as cache key)
    let mut results: Vec<Option<Vec<f32>>> = vec![None; truncated_texts.len()];
    let mut uncached_indices: Vec<usize> = Vec::new();
    let mut uncached_texts: Vec<String> = Vec::new();

    {
        let mut cache = EMBEDDING_CACHE.lock().unwrap();
        for (i, text) in truncated_texts.iter().enumerate() {
            if let Some(cached) = cache.get(text) {
                results[i] = Some(cached.clone());
            } else {
                uncached_indices.push(i);
                uncached_texts.push(text.clone());
            }
        }
    }

    // If all cached, return immediately
    if uncached_texts.is_empty() {
        trace!("All {} embeddings found in cache", truncated_texts.len());
        return Ok(results.into_iter().map(|r| r.unwrap()).collect());
    }

    trace!(
        "Generating {} embeddings in batch ({} cached)",
        uncached_texts.len(),
        truncated_texts.len() - uncached_texts.len()
    );

    #[derive(Serialize)]
    struct BatchEmbeddingRequest {
        input: Vec<String>,
        model: String,
    }

    #[derive(Deserialize)]
    struct EmbeddingResponse {
        data: Vec<EmbeddingData>,
    }

    #[derive(Deserialize)]
    struct EmbeddingData {
        embedding: Vec<f32>,
        index: usize,
    }

    // Process in sub-batches of 100 to stay well under API limits
    const BATCH_SIZE: usize = 100;
    const MAX_RETRIES: u32 = 5;

    for batch_start in (0..uncached_texts.len()).step_by(BATCH_SIZE) {
        let batch_end = (batch_start + BATCH_SIZE).min(uncached_texts.len());
        let batch_texts: Vec<String> = uncached_texts[batch_start..batch_end].to_vec();
        let batch_indices: Vec<usize> = uncached_indices[batch_start..batch_end].to_vec();

        let request = BatchEmbeddingRequest {
            input: batch_texts.clone(),
            model: "text-embedding-3-small".to_string(),
        };
        let request_tokens: u64 = batch_texts
            .iter()
            .map(|text| estimate_tokens_for_embedding(text))
            .sum();

        // Retry loop with exponential backoff for rate limiting
        let mut retry_count = 0;
        let embedding_response: EmbeddingResponse = loop {
            throttle_embedding_request(request_tokens).await;
            let response = crate::proxy::proxy_post_json(
                crate::proxy::endpoints::OPENAI_EMBEDDINGS,
                &request,
                None,
            )
            .await
            .context("Failed to send batch embedding request to proxy")?;

            if response.status().is_success() {
                break response.json().await?;
            }

            let status = response.status();
            let delay = retry_after_delay(&response, 1000 * (2_u64.pow(retry_count + 1)));
            let error_text = response.text().await?;

            // Don't retry on quota/billing errors - fail immediately
            if error_text.contains("insufficient_quota") || error_text.contains("billing") {
                anyhow::bail!(
                    "OpenAI API quota exceeded - check your billing: {}",
                    error_text
                );
            }

            // Check if rate limited (429) and retry with backoff
            let is_rate_limited = status.as_u16() == 429;
            let is_retryable = is_rate_limited || status.is_server_error();

            if is_retryable && retry_count < MAX_RETRIES {
                retry_count += 1;
                warn!(
                    status = %status,
                    retry = retry_count,
                    delay_ms = delay.as_millis() as u64,
                    error_preview = %summarize_error_text(&error_text),
                    "Embedding batch request failed; retrying (429=rate limit, 5xx=transient proxy/OpenAI error)"
                );
                tokio::time::sleep(delay).await;
                continue;
            }

            anyhow::bail!("OpenAI Embedding API error {}: {}", status, error_text);
        };

        // Cache and store results (API returns embeddings in order with index field)
        {
            let mut cache = EMBEDDING_CACHE.lock().unwrap();
            for data in embedding_response.data {
                let original_idx = batch_indices[data.index];
                let text = &truncated_texts[original_idx];
                cache.put(text.clone(), data.embedding.clone());
                results[original_idx] = Some(data.embedding);
            }
        }

        // Delay between sub-batches to respect rate limits (500ms)
        if batch_end < uncached_texts.len() {
            tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
        }
    }

    // Verify all results are filled
    let final_results: Vec<Vec<f32>> = results
        .into_iter()
        .enumerate()
        .map(|(i, r)| r.ok_or_else(|| anyhow::anyhow!("Missing embedding for index {}", i)))
        .collect::<Result<Vec<_>>>()?;

    Ok(final_results)
}

/// Progress callback type for embedding generation
pub type EmbeddingProgressCallback = Box<dyn Fn(usize, usize) + Send + Sync>;

/// Generate embeddings for multiple texts with progress reporting
/// Calls the progress callback with (processed_count, total_count) after each batch
/// Automatically truncates texts to stay within model token limits
pub async fn generate_embeddings_batch_with_progress(
    texts: &[String],
    progress_callback: EmbeddingProgressCallback,
) -> Result<Vec<Vec<f32>>> {
    if texts.is_empty() {
        return Ok(vec![]);
    }

    // Truncate all texts to stay within token limits
    let truncated_texts: Vec<String> = texts
        .iter()
        .map(|t| truncate_for_embedding(t, MAX_EMBEDDING_CHARS))
        .collect();

    // Check cache for all texts first (use truncated text as cache key)
    let mut results: Vec<Option<Vec<f32>>> = vec![None; truncated_texts.len()];
    let mut uncached_indices: Vec<usize> = Vec::new();
    let mut uncached_texts: Vec<String> = Vec::new();

    {
        let mut cache = EMBEDDING_CACHE.lock().unwrap();
        for (i, text) in truncated_texts.iter().enumerate() {
            if let Some(cached) = cache.get(text) {
                results[i] = Some(cached.clone());
            } else {
                uncached_indices.push(i);
                uncached_texts.push(text.clone());
            }
        }
    }

    // Report cached items as already processed
    let cached_count = truncated_texts.len() - uncached_texts.len();
    if cached_count > 0 {
        progress_callback(cached_count, truncated_texts.len());
    }

    // If all cached, return immediately
    if uncached_texts.is_empty() {
        trace!("All {} embeddings found in cache", truncated_texts.len());
        return Ok(results.into_iter().map(|r| r.unwrap()).collect());
    }

    trace!(
        "Generating {} embeddings in batch ({} cached)",
        uncached_texts.len(),
        cached_count
    );

    #[derive(Serialize)]
    struct BatchEmbeddingRequest {
        input: Vec<String>,
        model: String,
    }

    #[derive(Deserialize)]
    struct EmbeddingResponse {
        data: Vec<EmbeddingData>,
    }

    #[derive(Deserialize)]
    struct EmbeddingData {
        embedding: Vec<f32>,
        index: usize,
    }

    // Process in sub-batches of 100 to stay well under API limits
    const BATCH_SIZE: usize = 100;
    const MAX_RETRIES: u32 = 5;

    let mut processed_count = cached_count;

    for batch_start in (0..uncached_texts.len()).step_by(BATCH_SIZE) {
        let batch_end = (batch_start + BATCH_SIZE).min(uncached_texts.len());
        let batch_texts: Vec<String> = uncached_texts[batch_start..batch_end].to_vec();
        let batch_indices: Vec<usize> = uncached_indices[batch_start..batch_end].to_vec();

        let request = BatchEmbeddingRequest {
            input: batch_texts.clone(),
            model: "text-embedding-3-small".to_string(),
        };

        let request_tokens: u64 = batch_texts
            .iter()
            .map(|text| estimate_tokens_for_embedding(text))
            .sum();

        // Retry loop with exponential backoff for rate limiting
        let mut retry_count = 0;
        let embedding_response: EmbeddingResponse = loop {
            throttle_embedding_request(request_tokens).await;
            let response = crate::proxy::proxy_post_json(
                crate::proxy::endpoints::OPENAI_EMBEDDINGS,
                &request,
                None,
            )
            .await
            .context("Failed to send batch embedding request to proxy")?;

            if response.status().is_success() {
                break response.json().await?;
            }

            let status = response.status();
            let delay = retry_after_delay(&response, 1000 * (2_u64.pow(retry_count + 1)));
            let error_text = response.text().await?;

            // Don't retry on quota/billing errors - fail immediately
            if error_text.contains("insufficient_quota") || error_text.contains("billing") {
                anyhow::bail!(
                    "OpenAI API quota exceeded - check your billing: {}",
                    error_text
                );
            }

            // Check if rate limited (429) and retry with backoff
            let is_rate_limited = status.as_u16() == 429;
            let is_retryable = is_rate_limited || status.is_server_error();

            if is_retryable && retry_count < MAX_RETRIES {
                retry_count += 1;
                warn!(
                    status = %status,
                    retry = retry_count,
                    delay_ms = delay.as_millis() as u64,
                    error_preview = %summarize_error_text(&error_text),
                    "Embedding batch request failed; retrying (429=rate limit, 5xx=transient proxy/OpenAI error)"
                );
                tokio::time::sleep(delay).await;
                continue;
            }

            anyhow::bail!("OpenAI Embedding API error {}: {}", status, error_text);
        };

        // Cache and store results (API returns embeddings in order with index field)
        {
            let mut cache = EMBEDDING_CACHE.lock().unwrap();
            for data in embedding_response.data {
                let original_idx = batch_indices[data.index];
                let text = &truncated_texts[original_idx];
                cache.put(text.clone(), data.embedding.clone());
                results[original_idx] = Some(data.embedding);
            }
        }

        // Update progress
        processed_count += batch_texts.len();
        progress_callback(processed_count, truncated_texts.len());

        // Delay between sub-batches to respect rate limits (500ms)
        if batch_end < uncached_texts.len() {
            tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
        }
    }

    // Verify all results are filled
    let final_results: Vec<Vec<f32>> = results
        .into_iter()
        .enumerate()
        .map(|(i, r)| r.ok_or_else(|| anyhow::anyhow!("Missing embedding for index {}", i)))
        .collect::<Result<Vec<_>>>()?;

    Ok(final_results)
}

/// Alias for generate_embedding for use in sync module
#[allow(dead_code)]
pub async fn get_embedding(text: &str) -> Result<Vec<f32>> {
    generate_embedding(text).await
}

/// Batch process chunks with rate limiting
#[allow(dead_code)]
pub async fn embed_chunks_batch(
    chunks: &[DocumentChunk],
    batch_size: usize,
) -> Result<Vec<(DocumentChunk, Vec<f32>)>> {
    let mut results = Vec::new();

    for (i, chunk) in chunks.iter().enumerate() {
        debug!(
            chunk_num = i + 1,
            total = chunks.len(),
            "Generating embedding for chunk"
        );

        // Create text for embedding (combine title, heading, content)
        let text = format!("{} {} {}", chunk.title, chunk.heading, chunk.content);

        match generate_embedding(&text).await {
            Ok(embedding) => {
                results.push((chunk.clone(), embedding));
            }
            Err(e) => {
                warn!(chunk_id = %chunk.id, error = %e, "Failed to generate embedding for chunk");
                // Continue with other chunks
            }
        }

        // Rate limiting: sleep between requests (OpenAI has rate limits)
        if (i + 1) % batch_size == 0 && i + 1 < chunks.len() {
            trace!("Sleeping to respect rate limits...");
            tokio::time::sleep(tokio::time::Duration::from_millis(1000)).await;
        }
    }

    Ok(results)
}
