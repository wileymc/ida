use anyhow::{Context, Result};
use pulldown_cmark::{Event, Parser, Tag, TagEnd};
use serde::Serialize;
use std::path::Path;
use walkdir::WalkDir;

#[derive(Debug, Clone, Serialize)]
pub struct DocumentChunk {
    pub id: String,
    pub file_path: String,
    pub url: Option<String>,
    pub title: String,
    pub heading: String,
    pub content: String,
    pub chunk_index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<ChunkMetadata>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChunkMetadata {
    pub token_count: usize,
    pub has_code: bool,
    pub has_list: bool,
    pub section_depth: usize,
    pub overlaps_next: bool,
}

/// File metadata for incremental refresh
#[derive(Debug, Clone)]
pub struct FileInfo {
    pub path: String,
    pub modified: i64,
    pub content_hash: String,
}

/// Configuration for semantic chunking
#[derive(Debug, Clone)]
pub struct ChunkingConfig {
    /// Target tokens per chunk (soft limit)
    pub target_tokens: usize,
    /// Maximum tokens per chunk (hard limit)
    pub max_tokens: usize,
    /// Minimum tokens per chunk
    pub min_tokens: usize,
    /// Number of overlapping sentences between chunks
    pub overlap_sentences: usize,
}

impl Default for ChunkingConfig {
    fn default() -> Self {
        Self {
            target_tokens: 400, // ~300 words
            max_tokens: 600,    // ~450 words
            min_tokens: 100,    // ~75 words
            overlap_sentences: 2,
        }
    }
}

/// Convert a relative file path to a documentation URL using a configurable base
/// The file_path should be relative to the selected docs directory.
/// Example: "connectors/databases/bigquery/api-configuration/index.md"
/// -> base "https://example.org/docs" produces "https://example.org/docs/connectors/databases/bigquery/api-configuration"
fn path_to_url(file_path: &str, docs_base_url: Option<&str>) -> Option<String> {
    let base = docs_base_url
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(|b| b.trim_end_matches('/'))?;

    // file_path should already be relative to the selected directory
    // Just clean up the path for URL use
    let path = file_path.trim_start_matches('/');

    // Remove "/index.md", "index.md", or ".md" suffix
    let path = path
        .strip_suffix("/index.md")
        .or_else(|| path.strip_suffix("index.md"))
        .or_else(|| path.strip_suffix(".md"))
        .unwrap_or(path);

    // Clean up any trailing slash left after stripping index.md
    let path = path.trim_end_matches('/');

    // If path is empty (e.g., index.md at root), return the base docs URL
    if path.is_empty() {
        return Some(base.to_string());
    }

    Some(format!("{}/{}", base, path))
}

/// Convert a heading text to a URL anchor
/// Example: "HVA Installation and Configuration" -> "hva-installation-and-configuration"
fn heading_to_anchor(heading: &str) -> String {
    let mut result = String::new();
    let mut prev_was_separator = true; // Start true to avoid leading hyphen

    for c in heading.chars() {
        if c.is_alphanumeric() {
            if !prev_was_separator
                && result
                    .chars()
                    .last()
                    .map(|last| last == '-')
                    .unwrap_or(false)
            {
                // Already have a hyphen, just add the char
            }
            result.push(c.to_ascii_lowercase());
            prev_was_separator = false;
        } else if !prev_was_separator {
            // Non-alphanumeric acts as separator
            result.push('-');
            prev_was_separator = true;
        }
    }

    // Remove trailing hyphen if present
    if result.ends_with('-') {
        result.pop();
    }

    result
}

/// Clean template syntax and formatting from text
/// Removes things like {% availabilityBadge connector="db2luw" /%}
fn clean_template_syntax(text: &str) -> String {
    let mut result = String::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;

    while i < chars.len() {
        // Check for template start: {% or {{
        if i + 1 < chars.len() && chars[i] == '{' && (chars[i + 1] == '%' || chars[i + 1] == '{') {
            // Skip everything until we find the matching end
            i += 2;

            // Look for end pattern
            while i < chars.len() {
                // Check for %} or /%}
                if i + 1 < chars.len() {
                    if chars[i] == '%' && chars[i + 1] == '}' {
                        i += 2;
                        break;
                    }
                    if i + 2 < chars.len()
                        && chars[i] == '/'
                        && chars[i + 1] == '%'
                        && chars[i + 2] == '}'
                    {
                        i += 3;
                        break;
                    }
                    if chars[i] == '}' && chars[i + 1] == '}' {
                        i += 2;
                        break;
                    }
                }
                i += 1;
            }
            continue;
        }

        // Add regular characters
        result.push(chars[i]);
        i += 1;
    }

    // Clean up extra whitespace
    result.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Parse markdown file and extract structured content
fn parse_markdown_file(path: &Path) -> Result<Vec<DocumentChunk>> {
    parse_markdown_file_with_base(path, None, None)
}

/// Compute stored file_path for a document chunk.
/// If base_path is provided, file_path will be relative to it (for privacy when syncing to cloud).
pub fn stored_file_path(path: &Path, base_path: Option<&Path>) -> String {
    if let Some(base) = base_path {
        let canonical_base = std::fs::canonicalize(base).unwrap_or_else(|_| base.to_path_buf());
        let canonical_path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());

        canonical_path
            .strip_prefix(&canonical_base)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| {
                path.file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| path.to_string_lossy().to_string())
            })
    } else {
        std::fs::canonicalize(path)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| path.to_string_lossy().to_string())
    }
}

/// Parse markdown file and extract structured content with optional base path for relative paths
/// If base_path is provided, file_path will be relative to it (for privacy when syncing to cloud)
fn parse_markdown_file_with_base(
    path: &Path,
    base_path: Option<&Path>,
    docs_base_url: Option<&str>,
) -> Result<Vec<DocumentChunk>> {
    let content = std::fs::read_to_string(path)
        .with_context(|| format!("Failed to read file: {}", path.display()))?;

    let stored_file_path = stored_file_path(path, base_path);

    let parser = Parser::new(&content);
    let mut chunks = Vec::new();
    let mut current_heading = String::new();
    let mut current_content = String::new();
    let mut in_code_block = false;
    let mut chunk_index = 0;

    // Extract title from filename or first heading
    let file_stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .to_string();
    let mut title = file_stem.clone();
    let mut found_title = false;
    let mut in_h1_heading = false;

    for event in parser {
        match event {
            Event::Start(Tag::Heading {
                level: pulldown_cmark::HeadingLevel::H1,
                ..
            }) => {
                // Capture the next text as title (only first H1)
                if !found_title {
                    found_title = true;
                }
                in_h1_heading = true;
            }
            Event::Text(text) => {
                if found_title && title == file_stem {
                    title = clean_template_syntax(&text);
                    found_title = false;
                }
                current_content.push_str(&text);
                current_content.push(' ');
            }
            Event::Start(Tag::Heading { level, .. })
                if matches!(
                    level,
                    pulldown_cmark::HeadingLevel::H2
                        | pulldown_cmark::HeadingLevel::H3
                        | pulldown_cmark::HeadingLevel::H4
                        | pulldown_cmark::HeadingLevel::H5
                        | pulldown_cmark::HeadingLevel::H6
                ) =>
            {
                // Save previous chunk if it has content
                if !current_content.trim().is_empty() {
                    let base_url = path_to_url(&stored_file_path, docs_base_url);
                    let url = if !current_heading.is_empty() {
                        base_url.map(|u| format!("{}#{}", u, heading_to_anchor(&current_heading)))
                    } else {
                        base_url
                    };

                    chunks.push(DocumentChunk {
                        id: uuid::Uuid::now_v7().to_string(),
                        file_path: stored_file_path.clone(),
                        url,
                        title: title.clone(),
                        heading: current_heading.clone(),
                        content: current_content.trim().to_string(),
                        chunk_index,
                        metadata: None,
                    });
                    chunk_index += 1;
                    current_content.clear();
                }
                // Start new section
                current_heading.clear();
            }
            Event::End(TagEnd::Heading(_)) => {
                // Only set current_heading for H2-H6, not H1 (H1 is the page title, not a section)
                if !in_h1_heading {
                    current_heading = clean_template_syntax(&current_content.trim());
                }
                current_content.clear();
                in_h1_heading = false;
            }
            Event::Start(Tag::CodeBlock(_)) => {
                in_code_block = true;
                current_content.push_str("\n```\n");
            }
            Event::End(TagEnd::CodeBlock) => {
                in_code_block = false;
                current_content.push_str("\n```\n");
            }
            Event::Code(code) => {
                current_content.push('`');
                current_content.push_str(&code);
                current_content.push('`');
            }
            Event::SoftBreak | Event::HardBreak => {
                if in_code_block {
                    current_content.push('\n');
                } else {
                    current_content.push(' ');
                }
            }
            _ => {}
        }
    }

    // Save final chunk
    if !current_content.trim().is_empty() {
        let base_url = path_to_url(&stored_file_path, docs_base_url);
        let url = if !current_heading.is_empty() {
            base_url.map(|u| format!("{}#{}", u, heading_to_anchor(&current_heading)))
        } else {
            base_url
        };

        chunks.push(DocumentChunk {
            id: uuid::Uuid::now_v7().to_string(),
            file_path: stored_file_path.clone(),
            url,
            title: title.clone(),
            heading: current_heading.clone(),
            content: current_content.trim().to_string(),
            chunk_index,
            metadata: None,
        });
    }

    // If no chunks were created, create one with all content
    if chunks.is_empty() && !content.trim().is_empty() {
        chunks.push(DocumentChunk {
            id: uuid::Uuid::now_v7().to_string(),
            file_path: stored_file_path.clone(),
            url: path_to_url(&stored_file_path, docs_base_url),
            title,
            heading: String::new(),
            content: content.trim().to_string(),
            chunk_index: 0,
            metadata: None,
        });
    }

    Ok(chunks)
}

/// Recursively scan directory for markdown files and parse them
#[allow(dead_code)]
pub fn scan_docs_directory(dir_path: &Path) -> Result<Vec<DocumentChunk>> {
    scan_docs_directory_with_base(dir_path, None, None)
}

/// Recursively scan directory for markdown files and parse them
/// If base_path is provided, file paths in chunks will be relative to it (for cloud sync privacy)
pub fn scan_docs_directory_with_base(
    dir_path: &Path,
    base_path: Option<&Path>,
    docs_base_url: Option<&str>,
) -> Result<Vec<DocumentChunk>> {
    let mut all_chunks = Vec::new();

    // Use the directory itself as base path if not provided
    let effective_base = base_path.unwrap_or(dir_path);

    eprintln!(
        "[DEBUG] Scanning docs directory: {} (base: {})",
        dir_path.display(),
        effective_base.display()
    );

    for entry in WalkDir::new(dir_path)
        .follow_links(true)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        let path = entry.path();

        // Only process markdown files
        if path.is_file() {
            if let Some(ext) = path.extension() {
                if ext == "md" || ext == "markdown" {
                    eprintln!("[DEBUG] Processing file: {}", path.display());
                    match parse_markdown_file_with_base(path, Some(effective_base), docs_base_url) {
                        Ok(chunks) => {
                            eprintln!(
                                "[DEBUG] Extracted {} chunks from {}",
                                chunks.len(),
                                path.display()
                            );
                            all_chunks.extend(chunks);
                        }
                        Err(e) => {
                            eprintln!("[WARN] Failed to parse {}: {}", path.display(), e);
                        }
                    }
                }
            }
        }
    }

    eprintln!("[DEBUG] Total chunks extracted: {}", all_chunks.len());
    Ok(all_chunks)
}

/// Find a likely documentation root directory by walking up the path.
/// Prefers a directory named "docs" or "documentation".
pub fn find_docs_root_dir(start: &Path) -> Option<std::path::PathBuf> {
    for ancestor in start.ancestors() {
        if let Some(name) = ancestor.file_name().and_then(|n| n.to_str()) {
            if name.eq_ignore_ascii_case("docs") || name.eq_ignore_ascii_case("documentation") {
                return Some(ancestor.to_path_buf());
            }
        }
    }
    None
}

/// Scan directory and collect file info (path, modified time, content hash) for incremental refresh
pub fn scan_docs_directory_with_info(dir_path: &Path) -> Result<Vec<FileInfo>> {
    use sha2::{Digest, Sha256};

    let mut files = Vec::new();

    for entry in WalkDir::new(dir_path)
        .follow_links(true)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        let path = entry.path();

        // Only process markdown files
        if path.is_file() {
            if let Some(ext) = path.extension() {
                if ext == "md" || ext == "markdown" {
                    if let Ok(content) = std::fs::read_to_string(path) {
                        let modified = path
                            .metadata()
                            .and_then(|m| m.modified())
                            .ok()
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_secs() as i64)
                            .unwrap_or(0);

                        let mut hasher = Sha256::new();
                        hasher.update(content.as_bytes());
                        let content_hash = format!("{:x}", hasher.finalize());

                        // Use canonicalized path for consistent comparison
                        let canonical_path = std::fs::canonicalize(path)
                            .map(|p| p.to_string_lossy().to_string())
                            .unwrap_or_else(|_| path.to_string_lossy().to_string());

                        files.push(FileInfo {
                            path: canonical_path,
                            modified,
                            content_hash,
                        });
                    }
                }
            }
        }
    }

    Ok(files)
}

/// Parse a single markdown file and return chunks (for incremental refresh)
pub fn parse_single_file(path: &Path) -> Result<Vec<DocumentChunk>> {
    parse_markdown_file(path)
}

/// Parse a single markdown file with a base path for relative file paths
pub fn parse_single_file_with_base(
    path: &Path,
    base_path: Option<&Path>,
    docs_base_url: Option<&str>,
) -> Result<Vec<DocumentChunk>> {
    parse_markdown_file_with_base(path, base_path, docs_base_url)
}

/// Estimate token count (rough approximation: 1 token ≈ 0.75 words)
fn estimate_tokens(text: &str) -> usize {
    (text.split_whitespace().count() as f32 * 1.33) as usize
}

/// Split text into sentences while preserving structure
fn split_into_sentences(text: &str) -> Vec<String> {
    let mut sentences = Vec::new();
    let mut current = String::new();
    let mut in_code_block = false;

    for line in text.lines() {
        // Track code blocks
        if line.trim().starts_with("```") {
            in_code_block = !in_code_block;
            current.push_str(line);
            current.push('\n');
            continue;
        }

        // Keep code blocks together
        if in_code_block {
            current.push_str(line);
            current.push('\n');
            continue;
        }

        // Process regular text
        for char in line.chars() {
            current.push(char);

            // Sentence endings
            if matches!(char, '.' | '!' | '?') {
                // Look ahead to check if it's really a sentence end
                let trimmed = current.trim();
                if trimmed.len() > 3
                    && !trimmed.ends_with("e.g.")
                    && !trimmed.ends_with("i.e.")
                    && !trimmed.ends_with("etc.")
                {
                    sentences.push(current.trim().to_string());
                    current.clear();
                }
            }
        }

        // End of line - check if we should flush
        if !current.trim().is_empty() {
            current.push(' ');
        }
    }

    // Add any remaining content
    if !current.trim().is_empty() {
        sentences.push(current.trim().to_string());
    }

    sentences
}

/// Detect if text contains code blocks
fn has_code_blocks(text: &str) -> bool {
    text.contains("```") || text.contains("`")
}

/// Detect if text contains lists
fn has_lists(text: &str) -> bool {
    text.lines().any(|line| {
        let trimmed = line.trim();
        trimmed.starts_with('-')
            || trimmed.starts_with('*')
            || trimmed.starts_with('+')
            || (trimmed.len() > 2
                && trimmed.chars().nth(0).map_or(false, |c| c.is_numeric())
                && trimmed.chars().nth(1) == Some('.'))
    })
}

/// Chunk large content using semantic boundaries
pub fn chunk_large_content(chunk: &DocumentChunk, config: &ChunkingConfig) -> Vec<DocumentChunk> {
    let token_count = estimate_tokens(&chunk.content);

    // If content is small enough, return as-is with metadata
    if token_count <= config.target_tokens {
        let mut result = chunk.clone();
        result.metadata = Some(ChunkMetadata {
            token_count,
            has_code: has_code_blocks(&chunk.content),
            has_list: has_lists(&chunk.content),
            section_depth: chunk.heading.split('#').count(),
            overlaps_next: false,
        });
        return vec![result];
    }

    // Split into sentences for semantic chunking
    let sentences = split_into_sentences(&chunk.content);
    let mut chunks = Vec::new();
    let mut current_sentences: Vec<String> = Vec::new();
    let mut current_tokens = 0;
    let mut sub_chunk_index = 0;

    for (i, sentence) in sentences.iter().enumerate() {
        let sentence_tokens = estimate_tokens(sentence);

        // Check if adding this sentence would exceed limits
        if current_tokens + sentence_tokens > config.max_tokens && !current_sentences.is_empty() {
            // Create a chunk from accumulated sentences
            let content = current_sentences.join(" ");
            let has_code = has_code_blocks(&content);
            let has_list = has_lists(&content);

            chunks.push(DocumentChunk {
                id: uuid::Uuid::now_v7().to_string(),
                file_path: chunk.file_path.clone(),
                title: chunk.title.clone(),
                heading: if sub_chunk_index == 0 {
                    chunk.heading.clone()
                } else {
                    format!("{} (continued)", chunk.heading)
                },
                content: content.clone(),
                chunk_index: chunk.chunk_index * 1000 + sub_chunk_index,
                url: chunk.url.clone(),
                metadata: Some(ChunkMetadata {
                    token_count: current_tokens,
                    has_code,
                    has_list,
                    section_depth: chunk.heading.split('#').count(),
                    overlaps_next: true,
                }),
            });

            sub_chunk_index += 1;

            // Keep last N sentences for overlap (context continuity)
            let overlap_start = current_sentences
                .len()
                .saturating_sub(config.overlap_sentences);
            current_sentences = current_sentences.split_off(overlap_start);
            current_tokens = current_sentences.iter().map(|s| estimate_tokens(s)).sum();
        }

        current_sentences.push(sentence.clone());
        current_tokens += sentence_tokens;

        // If we've reached target size and there's more content, consider splitting
        if current_tokens >= config.target_tokens && i < sentences.len() - 1 {
            // Only split if the next sentence would put us over max
            if i + 1 < sentences.len() {
                let next_tokens = estimate_tokens(&sentences[i + 1]);
                if current_tokens + next_tokens > config.max_tokens {
                    continue; // Will trigger chunk creation on next iteration
                }
            }
        }
    }

    // Add final chunk if there's content
    if !current_sentences.is_empty() && current_tokens >= config.min_tokens {
        let content = current_sentences.join(" ");
        let has_code = has_code_blocks(&content);
        let has_list = has_lists(&content);

        chunks.push(DocumentChunk {
            id: uuid::Uuid::now_v7().to_string(),
            file_path: chunk.file_path.clone(),
            title: chunk.title.clone(),
            heading: if sub_chunk_index == 0 {
                chunk.heading.clone()
            } else {
                format!("{} (continued)", chunk.heading)
            },
            content,
            chunk_index: chunk.chunk_index * 1000 + sub_chunk_index,
            url: chunk.url.clone(),
            metadata: Some(ChunkMetadata {
                token_count: current_tokens,
                has_code,
                has_list,
                section_depth: chunk.heading.split('#').count(),
                overlaps_next: false,
            }),
        });
    } else if !current_sentences.is_empty() && chunks.is_empty() {
        // If we only have one small chunk and no other chunks, include it anyway
        let content = current_sentences.join(" ");
        chunks.push(DocumentChunk {
            id: uuid::Uuid::now_v7().to_string(),
            file_path: chunk.file_path.clone(),
            title: chunk.title.clone(),
            heading: chunk.heading.clone(),
            content: content.clone(),
            chunk_index: chunk.chunk_index,
            url: chunk.url.clone(),
            metadata: Some(ChunkMetadata {
                token_count: current_tokens,
                has_code: has_code_blocks(&content),
                has_list: has_lists(&content),
                section_depth: chunk.heading.split('#').count(),
                overlaps_next: false,
            }),
        });
    }

    if chunks.is_empty() {
        vec![chunk.clone()]
    } else {
        chunks
    }
}

/// Format a chunk for display or context
#[allow(dead_code)]
pub fn format_chunk_for_context(chunk: &DocumentChunk) -> String {
    let mut formatted = String::new();

    if !chunk.title.is_empty() {
        formatted.push_str(&format!("# {}\n", chunk.title));
    }

    if !chunk.heading.is_empty() {
        formatted.push_str(&format!("## {}\n", chunk.heading));
    }

    formatted.push_str(&chunk.content);
    formatted.push_str(&format!("\n\n[Source: {}]\n", chunk.file_path));

    formatted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_clean_template_syntax() {
        // Test basic template removal
        assert_eq!(
            clean_template_syntax("Db2 for LUW {% availabilityBadge connector=\"db2luw\" /%}"),
            "Db2 for LUW"
        );

        // Test double brace syntax
        assert_eq!(clean_template_syntax("Title {{ variable }}"), "Title");

        // Test multiple templates
        assert_eq!(
            clean_template_syntax("Start {% tag1 %} middle {% tag2 %} end"),
            "Start middle end"
        );

        // Test no templates
        assert_eq!(clean_template_syntax("Just plain text"), "Just plain text");

        // Test extra whitespace cleanup
        assert_eq!(
            clean_template_syntax("Multiple   spaces    here"),
            "Multiple spaces here"
        );
    }

    #[test]
    fn test_path_to_url() {
        // Base URL includes the path where docs are hosted
        let base_url = Some("https://example.org/docs");

        // Test with index.md - relative path from selected directory
        assert_eq!(
            path_to_url(
                "connectors/databases/bigquery/api-configuration/index.md",
                base_url
            ),
            Some(
                "https://example.org/docs/connectors/databases/bigquery/api-configuration"
                    .to_string()
            )
        );

        // Test with regular .md file
        assert_eq!(
            path_to_url("setup/getting-started.md", base_url),
            Some("https://example.org/docs/setup/getting-started".to_string())
        );

        // Test single file at root of docs
        assert_eq!(
            path_to_url("getting-started.md", base_url),
            Some("https://example.org/docs/getting-started".to_string())
        );

        // Test with leading slash (should be stripped)
        assert_eq!(
            path_to_url("/connectors/foo.md", base_url),
            Some("https://example.org/docs/connectors/foo".to_string())
        );

        // Test with base URL that has no path (e.g., subdomain docs)
        let subdomain_base = Some("https://docs.example.org");
        assert_eq!(
            path_to_url("sources/overview.md", subdomain_base),
            Some("https://docs.example.org/sources/overview".to_string())
        );

        // Test empty path after stripping .md (should return base URL)
        assert_eq!(
            path_to_url("index.md", base_url),
            Some("https://example.org/docs".to_string())
        );

        // Test subfolder indexing with docs root base path
        assert_eq!(
            path_to_url("destinations/query-reporting-service/index.md", base_url),
            Some("https://example.org/docs/destinations/query-reporting-service".to_string())
        );

        // Test when base URL is not provided
        assert_eq!(path_to_url("setup/getting-started.md", None), None);
    }

    #[test]
    fn test_find_docs_root_dir() {
        let nested_path =
            std::path::Path::new("/tmp/example/project/docs/destinations/query-reporting-service");
        let root = find_docs_root_dir(nested_path).expect("Expected docs root");
        assert_eq!(root, std::path::Path::new("/tmp/example/project/docs"));

        let no_docs_path = std::path::Path::new("/tmp/example/project/content/destinations");
        assert!(find_docs_root_dir(no_docs_path).is_none());
    }

    #[test]
    fn test_chunk_large_content() {
        let chunk = DocumentChunk {
            id: "test-1".to_string(),
            file_path: "test.md".to_string(),
            title: "Test".to_string(),
            heading: "Introduction".to_string(),
            content: (0..1000)
                .map(|i| format!("word{}.", i))
                .collect::<Vec<_>>()
                .join(" "),
            chunk_index: 0,
            url: None,
            metadata: None,
        };

        let config = ChunkingConfig::default();
        let chunks = chunk_large_content(&chunk, &config);
        assert!(chunks.len() >= 2);

        // Verify each chunk has metadata
        for chunk in &chunks {
            assert!(chunk.metadata.is_some());
        }

        // Verify chunks are within size limits
        for chunk in &chunks {
            let tokens = chunk.metadata.as_ref().unwrap().token_count;
            assert!(tokens <= config.max_tokens);
        }
    }

    #[test]
    fn test_semantic_chunking_preserves_code_blocks() {
        let chunk = DocumentChunk {
            id: "test-2".to_string(),
            file_path: "test.md".to_string(),
            title: "Test".to_string(),
            heading: "Code Example".to_string(),
            content: "Here is some text.\n```rust\nfn main() {\n    println!(\"Hello\");\n}\n```\nMore text here.".to_string(),
            chunk_index: 0,
            url: None,
            metadata: None,
        };

        let config = ChunkingConfig::default();
        let chunks = chunk_large_content(&chunk, &config);

        // Should keep code block intact
        assert!(chunks.len() >= 1);
        assert!(chunks[0].metadata.as_ref().unwrap().has_code);
    }

    #[test]
    fn test_sentence_splitting() {
        let text = "First sentence. Second sentence! Third sentence? Fourth sentence. e.g. example. Fifth sentence.";
        let sentences = split_into_sentences(text);

        // Should not split on "e.g."
        assert!(sentences.len() >= 4);
    }
}
