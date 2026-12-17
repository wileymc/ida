use anyhow::{Context, Result};
use reqwest::Client;
use scraper::{Html, Selector};
use std::collections::{HashSet, VecDeque};
use url::Url;

use crate::docs::DocumentChunk;

// ============================================================================
// Sitemap and Robots.txt Support
// ============================================================================

/// Represents a parsed robots.txt file
#[derive(Debug, Clone, Default)]
pub struct RobotsTxt {
    /// Disallowed paths for our user agent
    disallow_paths: Vec<String>,
    /// Allowed paths (takes precedence over disallow)
    allow_paths: Vec<String>,
    /// Crawl delay in seconds (if specified)
    pub crawl_delay: Option<u64>,
    /// Sitemap URLs found in robots.txt
    pub sitemaps: Vec<String>,
}

impl RobotsTxt {
    /// Parse robots.txt content
    pub fn parse(content: &str, user_agent: &str) -> Self {
        let mut robots = RobotsTxt::default();
        let user_agent = user_agent.to_lowercase();

        // robots.txt is organized into groups:
        //   User-agent: X
        //   Disallow: ...
        //   Allow: ...
        // separated by blank lines.
        // A group can list multiple User-agent lines; if *any* matches, the group applies.
        let mut group_applies = false;
        let mut group_has_directives = false;

        for line in content.lines() {
            let line = line.trim();

            // Blank line ends a group.
            if line.is_empty() {
                group_applies = false;
                group_has_directives = false;
                continue;
            }

            // Skip comments and empty lines
            if line.starts_with('#') {
                continue;
            }

            // Parse key: value format
            let parts: Vec<&str> = line.splitn(2, ':').collect();
            if parts.len() != 2 {
                continue;
            }

            let key = parts[0].trim().to_lowercase();
            let value = parts[1].trim();

            match key.as_str() {
                "user-agent" => {
                    let ua = value.to_lowercase();

                    // If we've already seen directives in this group, a new User-agent starts a new group.
                    if group_has_directives {
                        group_applies = false;
                        group_has_directives = false;
                    }

                    // A user-agent group applies when the UA token is "*" or is a substring of our UA.
                    // (Do NOT treat generic substrings like "bot" as matching.)
                    let this_ua_matches = ua == "*" || user_agent.contains(&ua);
                    group_applies = group_applies || this_ua_matches;
                }
                "disallow" if group_applies && !value.is_empty() => {
                    group_has_directives = true;
                    robots.disallow_paths.push(value.to_string());
                }
                "allow" if group_applies && !value.is_empty() => {
                    group_has_directives = true;
                    robots.allow_paths.push(value.to_string());
                }
                "crawl-delay" if group_applies => {
                    group_has_directives = true;
                    if let Ok(delay) = value.parse::<u64>() {
                        robots.crawl_delay = Some(delay);
                    }
                }
                "sitemap" => {
                    // Sitemaps apply globally, not just to our section
                    robots.sitemaps.push(value.to_string());
                }
                _ => {}
            }
        }

        robots
    }

    /// Check if a path is allowed to be crawled
    pub fn is_allowed(&self, path: &str) -> bool {
        // Check allow rules first (they take precedence)
        for allow in &self.allow_paths {
            if path_matches(path, allow) {
                return true;
            }
        }

        // Check disallow rules
        for disallow in &self.disallow_paths {
            if path_matches(path, disallow) {
                return false;
            }
        }

        // Default: allowed
        true
    }
}

/// Check if a path matches a robots.txt pattern
/// Supports:
/// - Simple prefix matching: /admin/ matches /admin/settings
/// - Wildcards: /search* matches /search?q=test
/// - End anchors: /*.json$ matches paths ending in .json
fn path_matches(path: &str, pattern: &str) -> bool {
    // Handle end anchor
    let (pattern, must_end) = if pattern.ends_with('$') {
        (&pattern[..pattern.len() - 1], true)
    } else {
        (pattern, false)
    };

    // Handle wildcard patterns
    if pattern.contains('*') {
        let parts: Vec<&str> = pattern.split('*').collect();
        let mut remaining = path;

        for (i, part) in parts.iter().enumerate() {
            if part.is_empty() {
                continue;
            }

            if i == 0 {
                // First non-empty part must be a prefix
                if !remaining.starts_with(part) {
                    return false;
                }
                remaining = &remaining[part.len()..];
            } else {
                // Other parts can appear anywhere in remaining
                if let Some(pos) = remaining.find(part) {
                    remaining = &remaining[pos + part.len()..];
                } else {
                    return false;
                }
            }
        }

        // If anchored, remaining must be empty
        if must_end && !remaining.is_empty() {
            return false;
        }

        true
    } else {
        // No wildcards - simple prefix or exact match
        if must_end {
            path == pattern
        } else {
            path.starts_with(pattern)
        }
    }
}

/// Represents a URL entry from a sitemap
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct SitemapUrl {
    pub loc: String,
    /// Last modification date (reserved for future use in incremental updates)
    pub lastmod: Option<String>,
    /// Priority hint from sitemap (reserved for future use in crawl ordering)
    pub priority: Option<f32>,
}

/// Parse sitemap XML content (handles both regular sitemaps and sitemap indexes)
pub fn parse_sitemap(content: &str) -> Result<(Vec<SitemapUrl>, Vec<String>)> {
    let mut urls = Vec::new();
    let mut sitemap_indexes = Vec::new();

    // Check if this is a sitemap index
    let is_index = content.contains("<sitemapindex") || content.contains(":sitemapindex");

    if is_index {
        // Parse sitemap index - extract nested sitemap URLs
        for sitemap_match in extract_xml_values(content, "sitemap") {
            if let Some(loc) = extract_single_xml_value(&sitemap_match, "loc") {
                sitemap_indexes.push(loc);
            }
        }
    } else {
        // Parse regular sitemap
        for url_match in extract_xml_values(content, "url") {
            if let Some(loc) = extract_single_xml_value(&url_match, "loc") {
                let lastmod = extract_single_xml_value(&url_match, "lastmod");
                let priority =
                    extract_single_xml_value(&url_match, "priority").and_then(|p| p.parse().ok());

                urls.push(SitemapUrl {
                    loc,
                    lastmod,
                    priority,
                });
            }
        }
    }

    Ok((urls, sitemap_indexes))
}

/// Extract all occurrences of a tag's content from XML
fn extract_xml_values(content: &str, tag: &str) -> Vec<String> {
    let mut results = Vec::new();
    let open_tag = format!("<{}", tag);
    let close_tag = format!("</{}", tag);

    let mut search_start = 0;
    while let Some(start) = content[search_start..].find(&open_tag) {
        let abs_start = search_start + start;

        // Find the end of the opening tag
        if let Some(tag_end) = content[abs_start..].find('>') {
            let content_start = abs_start + tag_end + 1;

            // Find the closing tag
            if let Some(end) = content[content_start..].find(&close_tag) {
                let content_end = content_start + end;
                results.push(content[content_start..content_end].to_string());
                search_start = content_end;
            } else {
                break;
            }
        } else {
            break;
        }
    }

    results
}

/// Extract a single XML tag value
fn extract_single_xml_value(content: &str, tag: &str) -> Option<String> {
    let open_patterns = [
        format!("<{}>", tag),
        format!("<{}:", tag), // namespace prefix
    ];

    for open_tag in &open_patterns {
        if let Some(start) = content.find(open_tag.as_str()) {
            let content_start = start + open_tag.len();
            // Handle namespace prefix in open tag
            let actual_start = if open_tag.ends_with(':') {
                // Find the actual > after the namespace
                content[content_start..]
                    .find('>')
                    .map(|p| content_start + p + 1)?
            } else {
                content_start
            };

            // Find any closing tag variant
            let close_pos = content[actual_start..].find('<')?;
            let value = content[actual_start..actual_start + close_pos]
                .trim()
                .to_string();
            if !value.is_empty() {
                return Some(value);
            }
        }
    }

    // Simple approach for standard tags
    let open_tag = format!("<{}>", tag);
    let close_tag = format!("</{}>", tag);

    let start = content.find(&open_tag)? + open_tag.len();
    let end = content.find(&close_tag)?;

    if start < end {
        Some(content[start..end].trim().to_string())
    } else {
        None
    }
}

// ============================================================================
// Crawler Configuration and Implementation
// ============================================================================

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

#[derive(Debug, Clone, PartialEq)]
pub enum CrawlMode {
    /// Traditional recursive link-following crawl
    Recursive,
    /// Use sitemap.xml for URL discovery (faster, more complete)
    Sitemap,
    /// Try sitemap first, fall back to recursive if no sitemap found
    Auto,
}

impl Default for CrawlMode {
    fn default() -> Self {
        CrawlMode::Auto
    }
}

#[derive(Debug, Clone)]
pub struct CrawlerConfig {
    /// Maximum number of pages to crawl
    pub max_pages: usize,
    /// Maximum depth to crawl (0 = only the start URL)
    pub max_depth: usize,
    /// Stay within the same domain
    pub same_domain_only: bool,
    /// Require URLs to start with the base path
    pub require_base_path: bool,
    /// User agent for HTTP requests
    pub user_agent: String,
    /// Delay between requests in milliseconds
    pub request_delay_ms: u64,
    /// Crawl mode: recursive, sitemap, or auto
    pub crawl_mode: CrawlMode,
    /// Respect robots.txt rules
    pub respect_robots_txt: bool,
}

impl Default for CrawlerConfig {
    fn default() -> Self {
        Self {
            max_pages: 500,
            max_depth: 10,
            same_domain_only: true,
            require_base_path: true,
            user_agent: "Ida Documentation Crawler/1.0".to_string(),
            request_delay_ms: 500,
            crawl_mode: CrawlMode::Auto,
            respect_robots_txt: true,
        }
    }
}

#[derive(Debug, Clone)]
struct CrawlItem {
    url: Url,
    depth: usize,
}

pub struct WebCrawler {
    config: CrawlerConfig,
    client: Client,
    visited: HashSet<String>,
    queue: VecDeque<CrawlItem>,
    base_url: Url,
    robots: Option<RobotsTxt>,
}

impl WebCrawler {
    pub fn new(start_url: &str, config: CrawlerConfig) -> Result<Self> {
        let base_url =
            Url::parse(start_url).with_context(|| format!("Invalid URL: {}", start_url))?;

        let client = Client::builder()
            .user_agent(&config.user_agent)
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .context("Failed to build HTTP client")?;

        let mut queue = VecDeque::new();
        queue.push_back(CrawlItem {
            url: base_url.clone(),
            depth: 0,
        });

        Ok(Self {
            config,
            client,
            visited: HashSet::new(),
            queue,
            base_url,
            robots: None,
        })
    }

    /// Fetch and parse robots.txt for the site
    async fn fetch_robots_txt(&mut self) -> Result<()> {
        let robots_url = format!(
            "{}://{}/robots.txt",
            self.base_url.scheme(),
            self.base_url.host_str().unwrap_or("")
        );

        eprintln!("[CRAWLER] Fetching robots.txt: {}", robots_url);

        match self.client.get(&robots_url).send().await {
            Ok(response) if response.status().is_success() => {
                let content = response.text().await.unwrap_or_default();
                let robots = RobotsTxt::parse(&content, &self.config.user_agent);

                eprintln!(
                    "[CRAWLER] Parsed robots.txt: {} disallow rules, {} sitemaps found",
                    robots.disallow_paths.len(),
                    robots.sitemaps.len()
                );

                // Apply crawl delay from robots.txt if specified
                if let Some(delay) = robots.crawl_delay {
                    let delay_ms = delay * 1000;
                    if delay_ms > self.config.request_delay_ms {
                        eprintln!("[CRAWLER] Applying crawl-delay from robots.txt: {}s", delay);
                        self.config.request_delay_ms = delay_ms;
                    }
                }

                self.robots = Some(robots);
            }
            Ok(_) => {
                eprintln!("[CRAWLER] No robots.txt found (404 or other error)");
            }
            Err(e) => {
                eprintln!("[CRAWLER] Failed to fetch robots.txt: {}", e);
            }
        }

        Ok(())
    }

    /// Discover URLs from sitemap.xml
    async fn discover_from_sitemap(&mut self) -> Result<Vec<String>> {
        let mut discovered_urls = Vec::new();
        let mut sitemaps_to_process = Vec::new();

        // First, check if robots.txt has sitemap references
        if let Some(robots) = &self.robots {
            sitemaps_to_process.extend(robots.sitemaps.clone());
        }

        // Also try common sitemap locations
        let base = format!(
            "{}://{}",
            self.base_url.scheme(),
            self.base_url.host_str().unwrap_or("")
        );

        let common_sitemaps = [
            format!("{}/sitemap.xml", base),
            format!("{}/sitemap_index.xml", base),
            format!("{}/sitemap-index.xml", base),
            format!("{}/sitemapindex.xml", base),
            format!("{}/sitemap1.xml", base),
        ];

        for sitemap_url in common_sitemaps {
            if !sitemaps_to_process.contains(&sitemap_url) {
                sitemaps_to_process.push(sitemap_url);
            }
        }

        // Process sitemap queue (handles sitemap indexes recursively)
        let mut processed_sitemaps = HashSet::new();

        while let Some(sitemap_url) = sitemaps_to_process.pop() {
            if processed_sitemaps.contains(&sitemap_url) {
                continue;
            }
            processed_sitemaps.insert(sitemap_url.clone());

            eprintln!("[CRAWLER] Fetching sitemap: {}", sitemap_url);

            match self.client.get(&sitemap_url).send().await {
                Ok(response) if response.status().is_success() => {
                    let content = response.text().await.unwrap_or_default();

                    match parse_sitemap(&content) {
                        Ok((urls, indexes)) => {
                            eprintln!(
                                "[CRAWLER]   -> Found {} URLs, {} nested sitemaps",
                                urls.len(),
                                indexes.len()
                            );

                            // Add discovered URLs
                            for url_entry in urls {
                                discovered_urls.push(url_entry.loc);
                            }

                            // Add nested sitemaps to process
                            for index_url in indexes {
                                if !processed_sitemaps.contains(&index_url) {
                                    sitemaps_to_process.push(index_url);
                                }
                            }
                        }
                        Err(e) => {
                            eprintln!("[CRAWLER]   -> Failed to parse sitemap: {}", e);
                        }
                    }
                }
                Ok(response) => {
                    eprintln!(
                        "[CRAWLER]   -> Sitemap not found (status: {})",
                        response.status()
                    );
                }
                Err(e) => {
                    eprintln!("[CRAWLER]   -> Failed to fetch sitemap: {}", e);
                }
            }

            // Small delay between sitemap fetches
            tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        }

        eprintln!(
            "[CRAWLER] Sitemap discovery complete: {} total URLs found",
            discovered_urls.len()
        );
        Ok(discovered_urls)
    }

    /// Crawl the website and extract document chunks
    pub async fn crawl(&mut self) -> Result<Vec<DocumentChunk>> {
        let mut all_chunks = Vec::new();
        let mut page_count = 0;
        let mut robots_skipped = 0usize;

        eprintln!("[CRAWLER] Starting crawl from: {}", self.base_url);
        eprintln!(
            "[CRAWLER] Config: max_pages={}, max_depth={}, same_domain={}, mode={:?}",
            self.config.max_pages,
            self.config.max_depth,
            self.config.same_domain_only,
            self.config.crawl_mode
        );

        // Step 1: Fetch robots.txt if configured
        if self.config.respect_robots_txt {
            self.fetch_robots_txt().await?;
        }

        // Step 2: Try sitemap discovery based on mode
        let use_sitemap = match self.config.crawl_mode {
            CrawlMode::Sitemap => true,
            CrawlMode::Auto => {
                // Try sitemap first in auto mode
                let urls = self.discover_from_sitemap().await.unwrap_or_default();
                if !urls.is_empty() {
                    // Filter URLs based on base path and add to queue
                    for url_str in urls {
                        if let Ok(url) = Url::parse(&url_str) {
                            if self.should_crawl(&url) {
                                self.queue.push_back(CrawlItem { url, depth: 0 });
                            }
                        }
                    }
                    eprintln!(
                        "[CRAWLER] Auto mode: using sitemap ({} URLs in queue)",
                        self.queue.len()
                    );
                    true
                } else {
                    eprintln!(
                        "[CRAWLER] Auto mode: no sitemap found, falling back to recursive crawl"
                    );
                    false
                }
            }
            CrawlMode::Recursive => false,
        };

        // If we're in recursive mode and the start URL is blocked by robots.txt, fail fast with
        // a clear error instead of completing with 0 pages/chunks.
        if !use_sitemap && self.config.respect_robots_txt {
            if let Some(robots) = &self.robots {
                if !robots.is_allowed(self.base_url.path()) {
                    return Err(anyhow::anyhow!(format!(
                        "Start URL is disallowed by robots.txt: {}",
                        self.base_url
                    )));
                }
            }
        }

        // For explicit sitemap mode, discover URLs
        if self.config.crawl_mode == CrawlMode::Sitemap && !use_sitemap {
            let urls = self.discover_from_sitemap().await?;
            for url_str in urls {
                if let Ok(url) = Url::parse(&url_str) {
                    if self.should_crawl(&url) {
                        self.queue.push_back(CrawlItem { url, depth: 0 });
                    }
                }
            }
        }

        // Step 3: Process the queue
        while let Some(item) = self.queue.pop_front() {
            if page_count >= self.config.max_pages {
                eprintln!(
                    "[CRAWLER] Reached max pages limit ({})",
                    self.config.max_pages
                );
                break;
            }

            // Skip depth check for sitemap-discovered URLs (they're all depth 0)
            if !use_sitemap && item.depth > self.config.max_depth {
                continue;
            }

            let url_str = item.url.to_string();

            // Skip if already visited
            if self.visited.contains(&url_str) {
                continue;
            }

            // Check robots.txt rules
            if self.config.respect_robots_txt {
                if let Some(robots) = &self.robots {
                    if !robots.is_allowed(item.url.path()) {
                        eprintln!("[CRAWLER] Skipping (disallowed by robots.txt): {}", url_str);
                        robots_skipped += 1;
                        continue;
                    }
                }
            }

            self.visited.insert(url_str.clone());
            page_count += 1;

            eprintln!(
                "[CRAWLER] [{}/{}] Crawling (depth {}): {}",
                page_count, self.config.max_pages, item.depth, url_str
            );

            // Fetch and parse the page
            match self.fetch_and_parse(&item.url, item.depth).await {
                Ok((chunks, links)) => {
                    eprintln!(
                        "[CRAWLER]   -> Extracted {} chunks, found {} links",
                        chunks.len(),
                        links.len()
                    );
                    all_chunks.extend(chunks);

                    // Only follow links in recursive mode
                    if !use_sitemap {
                        for link_url in links {
                            if self.should_crawl(&link_url)
                                && !self.visited.contains(&link_url.to_string())
                            {
                                self.queue.push_back(CrawlItem {
                                    url: link_url,
                                    depth: item.depth + 1,
                                });
                            }
                        }
                    }
                }
                Err(e) => {
                    eprintln!("[CRAWLER]   -> Error: {}", e);
                }
            }

            // Delay between requests
            if self.config.request_delay_ms > 0 {
                tokio::time::sleep(tokio::time::Duration::from_millis(
                    self.config.request_delay_ms,
                ))
                .await;
            }
        }

        eprintln!(
            "[CRAWLER] Crawl complete. Visited {} pages, extracted {} chunks",
            self.visited.len(),
            all_chunks.len()
        );

        // If we skipped URLs due to robots and ended up with nothing, surface a more actionable
        // error than "No content extracted".
        if all_chunks.is_empty() && self.visited.is_empty() && robots_skipped > 0 {
            return Err(anyhow::anyhow!(format!(
                "Crawl blocked by robots.txt (skipped {} URL(s)); no pages were eligible to crawl",
                robots_skipped
            )));
        }

        Ok(all_chunks)
    }

    /// Fetch a URL and extract content + links
    async fn fetch_and_parse(
        &self,
        url: &Url,
        _depth: usize,
    ) -> Result<(Vec<DocumentChunk>, Vec<Url>)> {
        let response = self
            .client
            .get(url.as_str())
            .send()
            .await
            .with_context(|| format!("Failed to fetch URL: {}", url))?;

        // Check if it's HTML
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");

        if !content_type.contains("text/html") {
            return Ok((Vec::new(), Vec::new()));
        }

        let html = response
            .text()
            .await
            .context("Failed to read response body")?;

        let document = Html::parse_document(&html);

        // Extract content
        let chunks = self.extract_content(&document, url)?;

        // Extract links
        let links = self.extract_links(&document, url)?;

        Ok((chunks, links))
    }

    /// Extract text content and structure from HTML
    fn extract_content(&self, document: &Html, url: &Url) -> Result<Vec<DocumentChunk>> {
        let mut chunks = Vec::new();

        // Extract title
        let title_selector = Selector::parse("title").unwrap();
        let raw_title = document
            .select(&title_selector)
            .next()
            .map(|el| el.text().collect::<String>())
            .unwrap_or_else(|| "Untitled".to_string())
            .trim()
            .to_string();
        let title = clean_template_syntax(&raw_title);

        // Try to find main content area (common selectors for documentation sites)
        let main_selectors = [
            "main",
            "article",
            ".content",
            ".main-content",
            "#content",
            "#main",
            ".documentation",
            ".doc-content",
            "[role='main']",
        ];

        let mut main_content = None;
        for selector_str in &main_selectors {
            if let Ok(selector) = Selector::parse(selector_str) {
                if let Some(element) = document.select(&selector).next() {
                    main_content = Some(element);
                    break;
                }
            }
        }

        // If no main content found, use body
        let content_root = main_content.unwrap_or_else(|| {
            let body_selector = Selector::parse("body").unwrap();
            document.select(&body_selector).next().unwrap()
        });

        // Extract structured content by sections (h1, h2, h3, etc.)
        let _heading_selector = Selector::parse("h1, h2, h3, h4, h5, h6").unwrap();
        let _p_selector = Selector::parse("p, li, pre, code").unwrap();

        let mut current_heading = String::new();
        let mut current_content = String::new();
        let mut chunk_index = 0;

        // Walk through the content tree
        for element in content_root.descendants() {
            if let Some(element_ref) = scraper::ElementRef::wrap(element) {
                let tag_name = element_ref.value().name();

                // Check if it's a heading
                if matches!(tag_name, "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
                    // Save previous section
                    if !current_content.trim().is_empty() {
                        chunks.push(DocumentChunk {
                            id: uuid::Uuid::now_v7().to_string(),
                            file_path: url.to_string(),
                            url: Some(url.to_string()),
                            title: title.clone(),
                            heading: current_heading.clone(),
                            content: current_content.trim().to_string(),
                            chunk_index,
                            metadata: None, // Will be populated during semantic chunking
                        });
                        chunk_index += 1;
                        current_content.clear();
                    }

                    // Start new section
                    let raw_heading: String = element_ref.text().collect();
                    current_heading = clean_template_syntax(&raw_heading.trim());
                } else if matches!(tag_name, "p" | "li" | "pre" | "code") {
                    let text: String = element_ref.text().collect();
                    let text = text.trim();
                    if !text.is_empty() {
                        current_content.push_str(text);
                        current_content.push(' ');
                    }
                }
            }
        }

        // Save final section
        if !current_content.trim().is_empty() {
            chunks.push(DocumentChunk {
                id: uuid::Uuid::now_v7().to_string(),
                file_path: url.to_string(),
                url: Some(url.to_string()),
                title: title.clone(),
                heading: current_heading.clone(),
                content: current_content.trim().to_string(),
                chunk_index,
                metadata: None,
            });
        }

        // If no chunks were created, create one with all text
        if chunks.is_empty() {
            let text: String = content_root.text().collect();
            let text = text.trim();
            if !text.is_empty() {
                chunks.push(DocumentChunk {
                    id: uuid::Uuid::now_v7().to_string(),
                    file_path: url.to_string(),
                    url: Some(url.to_string()),
                    title: title.clone(),
                    heading: String::new(),
                    content: text.to_string(),
                    chunk_index: 0,
                    metadata: None,
                });
            }
        }

        Ok(chunks)
    }

    /// Extract all links from the page
    fn extract_links(&self, document: &Html, base_url: &Url) -> Result<Vec<Url>> {
        let link_selector = Selector::parse("a[href]").unwrap();
        let mut links = Vec::new();

        for element in document.select(&link_selector) {
            if let Some(href) = element.value().attr("href") {
                // Skip anchors, javascript, mailto, etc.
                if href.starts_with('#')
                    || href.starts_with("javascript:")
                    || href.starts_with("mailto:")
                    || href.starts_with("tel:")
                {
                    continue;
                }

                // Parse and normalize URL
                if let Ok(absolute_url) = base_url.join(href) {
                    // Remove fragment
                    let mut clean_url = absolute_url.clone();
                    clean_url.set_fragment(None);
                    links.push(clean_url);
                }
            }
        }

        Ok(links)
    }

    /// Check if a URL should be crawled
    fn should_crawl(&self, url: &Url) -> bool {
        // Must be HTTP(S)
        if url.scheme() != "http" && url.scheme() != "https" {
            return false;
        }

        // Check domain constraint
        if self.config.same_domain_only {
            if url.domain() != self.base_url.domain() {
                return false;
            }
        }

        // Check base path constraint
        if self.config.require_base_path {
            let base_path = self.base_url.path();
            let url_path = url.path();

            // Extract the base path (everything up to the last segment or filename)
            let base_prefix = if base_path.ends_with('/') {
                base_path.to_string()
            } else {
                // Remove the last segment (likely a filename)
                base_path
                    .rsplitn(2, '/')
                    .nth(1)
                    .map(|p| format!("{}/", p))
                    .unwrap_or_else(|| "/".to_string())
            };

            if !url_path.starts_with(&base_prefix) {
                return false;
            }
        }

        // Skip common non-documentation URLs
        let path = url.path().to_lowercase();
        let skip_patterns = [
            "/api/",
            "/login",
            "/signup",
            "/signin",
            "/logout",
            "/download",
            "/downloads",
            "/images/",
            "/css/",
            "/js/",
            "/static/",
            "/assets/",
            "/media/",
            ".pdf",
            ".zip",
            ".tar.gz",
            ".jpg",
            ".jpeg",
            ".png",
            ".gif",
            ".svg",
            ".ico",
        ];

        for pattern in &skip_patterns {
            if path.contains(pattern) {
                return false;
            }
        }

        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_url_normalization() {
        let base = Url::parse("https://example.com/docs/").unwrap();
        let relative = base.join("guide/intro.html").unwrap();
        assert_eq!(
            relative.as_str(),
            "https://example.com/docs/guide/intro.html"
        );
    }

    #[test]
    fn test_robots_txt_parsing() {
        let content = r#"
User-agent: *
Disallow: /admin/
Disallow: /private/*
Allow: /admin/public/
Crawl-delay: 2

Sitemap: https://example.com/sitemap.xml
Sitemap: https://example.com/sitemap-blog.xml
        "#;

        let robots = RobotsTxt::parse(content, "Ida Documentation Crawler/1.0");

        assert_eq!(robots.disallow_paths.len(), 2);
        assert_eq!(robots.allow_paths.len(), 1);
        assert_eq!(robots.crawl_delay, Some(2));
        assert_eq!(robots.sitemaps.len(), 2);

        // Test path matching
        assert!(robots.is_allowed("/docs/intro"));
        assert!(!robots.is_allowed("/admin/settings"));
        assert!(robots.is_allowed("/admin/public/page")); // Allow takes precedence
        assert!(!robots.is_allowed("/private/data"));
    }

    #[test]
    fn test_robots_txt_user_agent_matching_does_not_treat_generic_bot_as_match() {
        let content = r#"
User-agent: Googlebot
Disallow: /

User-agent: *
Disallow: /private/
Allow: /docs/
        "#;

        let robots = RobotsTxt::parse(content, "Ida Documentation Crawler/1.0");

        // Should NOT inherit Googlebot's Disallow: / rules.
        assert!(robots.is_allowed("/"));
        assert!(robots.is_allowed("/docs/getting-started"));
        assert!(!robots.is_allowed("/private/secret"));
    }

    #[test]
    fn test_robots_txt_wildcard_patterns() {
        let robots = RobotsTxt {
            disallow_paths: vec!["/search*".to_string(), "/*.json$".to_string()],
            allow_paths: vec![],
            crawl_delay: None,
            sitemaps: vec![],
        };

        assert!(!robots.is_allowed("/search"));
        assert!(!robots.is_allowed("/search?q=test"));
        assert!(!robots.is_allowed("/api/data.json"));
        assert!(robots.is_allowed("/api/data.json/more")); // Doesn't end with .json
        assert!(robots.is_allowed("/docs/page"));
    }

    #[test]
    fn test_sitemap_parsing() {
        let sitemap = r#"<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url>
        <loc>https://example.com/page1</loc>
        <lastmod>2024-01-01</lastmod>
        <priority>0.8</priority>
    </url>
    <url>
        <loc>https://example.com/page2</loc>
    </url>
</urlset>"#;

        let (urls, indexes) = parse_sitemap(sitemap).unwrap();

        assert_eq!(urls.len(), 2);
        assert_eq!(urls[0].loc, "https://example.com/page1");
        assert_eq!(urls[0].lastmod, Some("2024-01-01".to_string()));
        assert_eq!(urls[0].priority, Some(0.8));
        assert_eq!(urls[1].loc, "https://example.com/page2");
        assert!(indexes.is_empty());
    }

    #[test]
    fn test_sitemap_index_parsing() {
        let sitemap_index = r#"<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <sitemap>
        <loc>https://example.com/sitemap-docs.xml</loc>
    </sitemap>
    <sitemap>
        <loc>https://example.com/sitemap-blog.xml</loc>
    </sitemap>
</sitemapindex>"#;

        let (urls, indexes) = parse_sitemap(sitemap_index).unwrap();

        assert!(urls.is_empty());
        assert_eq!(indexes.len(), 2);
        assert_eq!(indexes[0], "https://example.com/sitemap-docs.xml");
        assert_eq!(indexes[1], "https://example.com/sitemap-blog.xml");
    }

    #[test]
    fn test_path_matching() {
        // Simple prefix
        assert!(path_matches("/admin/settings", "/admin/"));
        assert!(!path_matches("/docs/page", "/admin/"));

        // Wildcard
        assert!(path_matches("/search?q=test", "/search*"));
        assert!(path_matches("/user/123/profile", "/user/*/profile"));

        // End anchor
        assert!(path_matches("/data.json", "/*.json$"));
        assert!(!path_matches("/data.json/more", "/*.json$"));
    }
}
