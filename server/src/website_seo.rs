//! Production marketing-site outcomes, separate from Search Console rankings.
use crate::analytics::WebsiteConversionRow;
use anyhow::Result;
use serde::Serialize;
use sqlx::PgPool;

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct InternalLinkMetric {
    pub source_path: String,
    pub target_path: String,
    pub clicks: i64,
    pub visits: i64,
}

#[derive(Debug, Serialize)]
pub struct WebsiteSeoReport {
    pub search_visits: i64,
    pub search_converting_visits: i64,
    pub body_link_clicks: i64,
    pub link_assisted_converting_visits: i64,
    pub search_landing_pages: Vec<WebsiteConversionRow>,
    pub internal_links: Vec<InternalLinkMetric>,
}

pub async fn report(pool: &PgPool, since: i64) -> Result<WebsiteSeoReport> {
    // One bounded production-host window. A conversion must occur after the first
    // tracked body-link click; session counts are not counts of qualified leads.
    let (
        search_visits,
        search_converting_visits,
        body_link_clicks,
        link_assisted_converting_visits,
    ): (i64, i64, i64, i64) = sqlx::query_as(include_str!("website_seo_summary.sql"))
        .bind(since)
        .fetch_one(pool)
        .await?;
    let rows: Vec<(String, i64, i64)> = sqlx::query_as(include_str!("website_seo_landings.sql"))
        .bind(since)
        .fetch_all(pool)
        .await?;
    let internal_links = sqlx::query_as::<_, InternalLinkMetric>(
        r#"SELECT path AS source_path, metadata->>'target_path' AS target_path,
                  COUNT(*)::BIGINT AS clicks, COUNT(DISTINCT session_id)::BIGINT AS visits
           FROM website_analytics_events
           WHERE occurred_at >= $1 AND hostname = 'example.org'
             AND event_name = 'internal_link_click' AND metadata->>'placement' = 'body'
             AND metadata->>'target_path' LIKE '/%'
             AND metadata->>'target_path' NOT LIKE '//%'
           GROUP BY path, metadata->>'target_path'
           ORDER BY clicks DESC, path, target_path LIMIT 50"#,
    )
    .bind(since)
    .fetch_all(pool)
    .await?;
    Ok(WebsiteSeoReport {
        search_visits,
        search_converting_visits,
        body_link_clicks,
        link_assisted_converting_visits,
        search_landing_pages: rows
            .into_iter()
            .map(|(label, visits, conversions)| WebsiteConversionRow {
                label,
                visits,
                conversions,
                conversion_rate: if visits > 0 {
                    100.0 * conversions as f64 / visits as f64
                } else {
                    0.0
                },
            })
            .collect(),
        internal_links,
    })
}
