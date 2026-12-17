use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tracing::{debug, info, trace};

/// A correction submitted by the user when an AI response was incorrect
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Correction {
    pub id: i64,
    pub query: String,
    pub original_response: String,
    pub corrected_response: String,
    pub feedback_type: String, // "incorrect", "incomplete", "outdated", "other"
    pub context: Option<String>, // Additional context about the correction
    pub created_at: i64,
    pub times_used: i64, // How many times this correction has been applied
}

/// Simplified correction for creating new entries
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewCorrection {
    pub query: String,
    pub original_response: String,
    pub corrected_response: String,
    pub feedback_type: String,
    pub context: Option<String>,
}

/// A similar correction found during search
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimilarCorrection {
    pub correction: Correction,
    pub similarity: f32,
}

/// Learning database for storing and retrieving corrections
pub struct LearningDB {
    conn: Arc<Mutex<Connection>>,
}

impl LearningDB {
    fn normalize_timestamp_columns(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE corrections
             SET created_at = created_at / 1000
             WHERE created_at > 100000000000",
            [],
        )?;
        Ok(())
    }

    /// Initialize a new learning database
    pub fn new(db_path: &Path) -> Result<Self> {
        debug!(path = %db_path.display(), "Initializing learning database");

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
             PRAGMA synchronous=FULL;
             PRAGMA cache_size=10000;
             PRAGMA temp_store=memory;",
        )?;

        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };

        db.initialize_schema()?;
        db.normalize_timestamp_columns()?;
        Ok(db)
    }

    /// Create corrections table and FTS index
    fn initialize_schema(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();

        // Corrections table
        conn.execute(
            "CREATE TABLE IF NOT EXISTS corrections (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                query TEXT NOT NULL,
                original_response TEXT NOT NULL,
                corrected_response TEXT NOT NULL,
                feedback_type TEXT NOT NULL DEFAULT 'incorrect',
                context TEXT,
                created_at INTEGER NOT NULL,
                times_used INTEGER NOT NULL DEFAULT 0
            )",
            [],
        )?;

        // FTS5 virtual table for fast query matching
        conn.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS corrections_fts USING fts5(
                correction_id UNINDEXED,
                query,
                corrected_response,
                tokenize='porter unicode61'
            )",
            [],
        )?;

        // Index for timestamp-based queries
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_corrections_created_at ON corrections(created_at DESC)",
            [],
        )
        .ok();

        // Index for feedback type filtering
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_corrections_feedback_type ON corrections(feedback_type)",
            [],
        ).ok();

        // Marks one-time local learning-data migrations that have been applied.
        conn.execute(
            "CREATE TABLE IF NOT EXISTS learning_migrations (
                key TEXT PRIMARY KEY,
                applied_at INTEGER NOT NULL
            )",
            [],
        )?;

        debug!("Learning database schema initialized");
        Ok(())
    }

    /// Import legacy corrections from an older standalone learning DB file.
    ///
    /// This runs at most once per source path and preserves created_at/times_used.
    pub fn import_legacy_corrections_from(&self, legacy_db_path: &Path) -> Result<usize> {
        if !legacy_db_path.exists() {
            return Ok(0);
        }

        let current_conn = self.conn.lock().unwrap();

        let current_db_path = current_conn
            .query_row("PRAGMA database_list", [], |row| row.get::<_, String>(2))
            .unwrap_or_default();
        if !current_db_path.is_empty() && Path::new(&current_db_path) == legacy_db_path {
            return Ok(0);
        }

        let migration_key = format!(
            "legacy-learning-import:{}",
            legacy_db_path.to_string_lossy()
        );
        let already_imported = current_conn
            .query_row(
                "SELECT 1 FROM learning_migrations WHERE key = ?1 LIMIT 1",
                [migration_key.as_str()],
                |_| Ok(true),
            )
            .optional()?
            .unwrap_or(false);
        if already_imported {
            return Ok(0);
        }

        let legacy_conn = Connection::open(legacy_db_path).with_context(|| {
            format!(
                "Failed to open legacy learning database: {}",
                legacy_db_path.display()
            )
        })?;

        let has_corrections_table = legacy_conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='corrections'",
                [],
                |row| row.get::<_, i64>(0).map(|n| n > 0),
            )
            .unwrap_or(false);

        if !has_corrections_table {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_secs() as i64;
            current_conn.execute(
                "INSERT OR REPLACE INTO learning_migrations (key, applied_at) VALUES (?1, ?2)",
                params![migration_key, now],
            )?;
            return Ok(0);
        }

        let mut read_stmt = legacy_conn.prepare(
            "SELECT query, original_response, corrected_response, feedback_type, context, created_at, times_used
             FROM corrections
             ORDER BY id ASC",
        )?;

        let mut imported = 0usize;
        let tx = current_conn.unchecked_transaction()?;
        {
            let mut insert_correction_stmt = tx.prepare(
                "INSERT INTO corrections
                 (query, original_response, corrected_response, feedback_type, context, created_at, times_used)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            let mut insert_fts_stmt = tx.prepare(
                "INSERT INTO corrections_fts (correction_id, query, corrected_response)
                 VALUES (?1, ?2, ?3)",
            )?;

            let rows = read_stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            })?;

            for row in rows {
                let (
                    query,
                    original_response,
                    corrected_response,
                    feedback_type,
                    context,
                    created_at,
                    times_used,
                ) = row?;

                insert_correction_stmt.execute(params![
                    query,
                    original_response,
                    corrected_response,
                    feedback_type,
                    context,
                    created_at,
                    times_used,
                ])?;
                let new_id = tx.last_insert_rowid();
                insert_fts_stmt.execute(params![new_id, query, corrected_response])?;
                imported += 1;
            }
        }

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_secs() as i64;
        tx.execute(
            "INSERT OR REPLACE INTO learning_migrations (key, applied_at) VALUES (?1, ?2)",
            params![migration_key, now],
        )?;
        tx.commit()?;

        Ok(imported)
    }

    /// Add a new correction to the database
    pub fn add_correction(&self, correction: NewCorrection) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_secs() as i64;

        // Insert into corrections table
        conn.execute(
            "INSERT INTO corrections (query, original_response, corrected_response, feedback_type, context, created_at, times_used)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
            params![
                correction.query,
                correction.original_response,
                correction.corrected_response,
                correction.feedback_type,
                correction.context,
                now
            ],
        )?;

        let correction_id = conn.last_insert_rowid();

        // Insert into FTS index
        conn.execute(
            "INSERT INTO corrections_fts (correction_id, query, corrected_response)
             VALUES (?1, ?2, ?3)",
            params![
                correction_id,
                correction.query,
                correction.corrected_response
            ],
        )?;

        info!(correction_id = correction_id, "Added new correction");
        Ok(correction_id)
    }

    /// Find corrections similar to the given query using FTS5 search
    pub fn find_similar_corrections(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<SimilarCorrection>> {
        let conn = self.conn.lock().unwrap();

        // Sanitize query for FTS5
        let sanitized_query = sanitize_fts5_query(query);

        // Use FTS5 MATCH with BM25 ranking
        let mut stmt = conn.prepare(
            "SELECT c.id, c.query, c.original_response, c.corrected_response,
                    c.feedback_type, c.context, c.created_at, c.times_used,
                    bm25(corrections_fts) as score
             FROM corrections_fts fts
             JOIN corrections c ON c.id = fts.correction_id
             WHERE corrections_fts MATCH ?1
             ORDER BY score
             LIMIT ?2",
        )?;

        let results = stmt
            .query_map(params![sanitized_query, limit as i64], |row| {
                Ok(SimilarCorrection {
                    correction: Correction {
                        id: row.get(0)?,
                        query: row.get(1)?,
                        original_response: row.get(2)?,
                        corrected_response: row.get(3)?,
                        feedback_type: row.get(4)?,
                        context: row.get(5)?,
                        created_at: row.get(6)?,
                        times_used: row.get(7)?,
                    },
                    similarity: -row.get::<_, f64>(8)? as f32, // BM25 returns negative scores
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        trace!(
            query = query,
            found = results.len(),
            "Found similar corrections"
        );
        Ok(results)
    }

    /// Increment the usage count for a correction
    pub fn increment_usage(&self, correction_id: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();

        conn.execute(
            "UPDATE corrections SET times_used = times_used + 1 WHERE id = ?1",
            params![correction_id],
        )?;

        trace!(
            correction_id = correction_id,
            "Incremented correction usage"
        );
        Ok(())
    }

    /// Get all corrections, optionally filtered by feedback type
    pub fn list_corrections(
        &self,
        feedback_type: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<Vec<Correction>> {
        let conn = self.conn.lock().unwrap();

        let corrections: Vec<Correction> = if let Some(ft) = feedback_type {
            let mut stmt = conn.prepare(
                "SELECT id, query, original_response, corrected_response, feedback_type,
                        context, created_at, times_used
                 FROM corrections
                 WHERE feedback_type = ?1
                 ORDER BY created_at DESC
                 LIMIT ?2 OFFSET ?3",
            )?;

            let rows = stmt.query_map(params![ft, limit as i64, offset as i64], |row| {
                Ok(Correction {
                    id: row.get(0)?,
                    query: row.get(1)?,
                    original_response: row.get(2)?,
                    corrected_response: row.get(3)?,
                    feedback_type: row.get(4)?,
                    context: row.get(5)?,
                    created_at: row.get(6)?,
                    times_used: row.get(7)?,
                })
            })?;
            rows.collect::<std::result::Result<Vec<_>, _>>()?
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, query, original_response, corrected_response, feedback_type,
                        context, created_at, times_used
                 FROM corrections
                 ORDER BY created_at DESC
                 LIMIT ?1 OFFSET ?2",
            )?;

            let rows = stmt.query_map(params![limit as i64, offset as i64], |row| {
                Ok(Correction {
                    id: row.get(0)?,
                    query: row.get(1)?,
                    original_response: row.get(2)?,
                    corrected_response: row.get(3)?,
                    feedback_type: row.get(4)?,
                    context: row.get(5)?,
                    created_at: row.get(6)?,
                    times_used: row.get(7)?,
                })
            })?;
            rows.collect::<std::result::Result<Vec<_>, _>>()?
        };

        Ok(corrections)
    }

    /// Update an existing correction
    pub fn update_correction(
        &self,
        correction_id: i64,
        corrected_response: &str,
        context: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();

        conn.execute(
            "UPDATE corrections SET corrected_response = ?1, context = ?2 WHERE id = ?3",
            params![corrected_response, context, correction_id],
        )?;

        // Update FTS index
        conn.execute(
            "UPDATE corrections_fts SET corrected_response = ?1 WHERE correction_id = ?2",
            params![corrected_response, correction_id],
        )?;

        info!(correction_id = correction_id, "Updated correction");
        Ok(())
    }

    /// Delete a correction
    pub fn delete_correction(&self, correction_id: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();

        // Delete from FTS first
        conn.execute(
            "DELETE FROM corrections_fts WHERE correction_id = ?1",
            params![correction_id],
        )?;

        // Delete from main table
        conn.execute(
            "DELETE FROM corrections WHERE id = ?1",
            params![correction_id],
        )?;

        info!(correction_id = correction_id, "Deleted correction");
        Ok(())
    }

    /// Get total count of corrections
    pub fn count_corrections(&self) -> Result<i64> {
        let conn = self.conn.lock().unwrap();

        let count: i64 =
            conn.query_row("SELECT COUNT(*) FROM corrections", [], |row| row.get(0))?;

        Ok(count)
    }

    /// Get a single correction by ID
    #[allow(dead_code)]
    pub fn get_correction(&self, correction_id: i64) -> Result<Option<Correction>> {
        let conn = self.conn.lock().unwrap();

        let mut stmt = conn.prepare(
            "SELECT id, query, original_response, corrected_response, feedback_type,
                    context, created_at, times_used
             FROM corrections
             WHERE id = ?1",
        )?;

        let correction = stmt
            .query_row(params![correction_id], |row| {
                Ok(Correction {
                    id: row.get(0)?,
                    query: row.get(1)?,
                    original_response: row.get(2)?,
                    corrected_response: row.get(3)?,
                    feedback_type: row.get(4)?,
                    context: row.get(5)?,
                    created_at: row.get(6)?,
                    times_used: row.get(7)?,
                })
            })
            .optional()?;

        Ok(correction)
    }

    /// Get a correction by exact query and original response match
    pub fn get_correction_by_query(
        &self,
        query: &str,
        original_response: &str,
    ) -> Result<Option<Correction>> {
        let conn = self.conn.lock().unwrap();

        let mut stmt = conn.prepare(
            "SELECT id, query, original_response, corrected_response, feedback_type,
                    context, created_at, times_used
             FROM corrections
             WHERE query = ?1 AND original_response = ?2
             ORDER BY created_at DESC
             LIMIT 1",
        )?;

        let correction = stmt
            .query_row(params![query, original_response], |row| {
                Ok(Correction {
                    id: row.get(0)?,
                    query: row.get(1)?,
                    original_response: row.get(2)?,
                    corrected_response: row.get(3)?,
                    feedback_type: row.get(4)?,
                    context: row.get(5)?,
                    created_at: row.get(6)?,
                    times_used: row.get(7)?,
                })
            })
            .optional()?;

        Ok(correction)
    }
}

/// Sanitize query text for FTS5 MATCH syntax
fn sanitize_fts5_query(query: &str) -> String {
    let words: Vec<&str> = query.split_whitespace().filter(|w| !w.is_empty()).collect();

    if words.is_empty() {
        return String::from("\"\"");
    }

    let quoted_words: Vec<String> = words
        .iter()
        .map(|word| {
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

    quoted_words.join(" OR ")
}

/// Build context string from similar corrections to inject into prompts
pub fn build_correction_context(corrections: &[SimilarCorrection]) -> Option<String> {
    if corrections.is_empty() {
        return None;
    }

    let mut context = String::from(
        "\n\n**IMPORTANT - Previous Corrections (use these to improve your response):**\n",
    );

    for (i, sc) in corrections.iter().take(3).enumerate() {
        context.push_str(&format!(
            "\n{}. For a similar question: \"{}\"\n   The CORRECT answer is: \"{}\"\n",
            i + 1,
            truncate_string(&sc.correction.query, 200),
            truncate_string(&sc.correction.corrected_response, 500)
        ));

        if let Some(ctx) = &sc.correction.context {
            context.push_str(&format!("   Note: {}\n", ctx));
        }
    }

    context.push_str("\nUse these corrections to inform your response. If the current question is similar, follow the corrected answer format and content.\n");

    Some(context)
}

fn truncate_string(s: &str, max_len: usize) -> String {
    if s.len() <= max_len {
        s.to_string()
    } else {
        format!("{}...", &s[..max_len])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_add_and_find_correction() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test_learning.db");
        let db = LearningDB::new(&db_path).unwrap();

        let correction = NewCorrection {
            query: "What is the maximum file size for uploads?".to_string(),
            original_response: "The maximum file size is 10MB.".to_string(),
            corrected_response:
                "The maximum file size is 100MB for Enterprise users and 25MB for standard users."
                    .to_string(),
            feedback_type: "incorrect".to_string(),
            context: Some("Updated in v2.0".to_string()),
        };

        let id = db.add_correction(correction).unwrap();
        assert!(id > 0);

        // Find similar corrections
        let similar = db
            .find_similar_corrections("maximum file size uploads", 5)
            .unwrap();
        assert!(!similar.is_empty());
        assert_eq!(similar[0].correction.id, id);
    }

    #[test]
    fn test_sanitize_fts5_query() {
        assert_eq!(sanitize_fts5_query("hello world"), "\"hello\" OR \"world\"");
        assert_eq!(sanitize_fts5_query("test-query"), "\"test query\"");
        assert_eq!(sanitize_fts5_query(""), "\"\"");
    }
}
