use anyhow::Result;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalyticsEvent {
    pub id: String,
    pub event_type: String,
    pub event_data: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_email: Option<String>,
    pub timestamp: i64,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccessRequest {
    pub id: String,
    pub email: String,
    pub how_can_we_help: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct WebsiteAnalyticsEvent {
    pub event_name: String,
    pub path: String,
    pub hostname: String,
    pub referrer_host: Option<String>,
    pub source: String,
    pub utm_medium: Option<String>,
    pub utm_campaign: Option<String>,
    pub utm_content: Option<String>,
    pub utm_term: Option<String>,
    pub session_id: String,
    pub visitor_id: String,
    pub country_code: Option<String>,
    pub device_type: String,
    pub browser: String,
    pub operating_system: String,
    pub metadata: serde_json::Value,
}

#[derive(Debug, Serialize)]
pub struct WebsiteMetricRow {
    pub label: String,
    pub count: i64,
    pub visitors: i64,
}

#[derive(Debug, Serialize)]
pub struct WebsiteDailyMetric {
    pub date: String,
    pub visitors: i64,
    pub visits: i64,
    pub pageviews: i64,
    pub conversions: i64,
}

#[derive(Debug, Serialize)]
pub struct WebsiteConversionRow {
    pub label: String,
    pub visits: i64,
    pub conversions: i64,
    pub conversion_rate: f64,
}

#[derive(Debug, Serialize)]
pub struct WebsiteAnalyticsReport {
    pub seo: crate::website_seo::WebsiteSeoReport,
    pub days: i32,
    pub visitors: i64,
    pub visits: i64,
    pub pageviews: i64,
    pub conversions: i64,
    pub filtered_submissions: i64,
    pub bounce_rate: f64,
    pub average_visit_seconds: f64,
    pub views_per_visit: f64,
    pub conversion_rate: f64,
    pub daily: Vec<WebsiteDailyMetric>,
    pub top_pages: Vec<WebsiteMetricRow>,
    pub landing_pages: Vec<WebsiteMetricRow>,
    pub sources: Vec<WebsiteMetricRow>,
    pub conversions_by_source: Vec<WebsiteConversionRow>,
    pub conversions_by_landing_page: Vec<WebsiteConversionRow>,
    pub campaigns: Vec<WebsiteMetricRow>,
    pub devices: Vec<WebsiteMetricRow>,
    pub browsers: Vec<WebsiteMetricRow>,
    pub operating_systems: Vec<WebsiteMetricRow>,
    pub countries: Vec<WebsiteMetricRow>,
    pub events: Vec<WebsiteMetricRow>,
}

#[derive(Debug, Deserialize)]
pub struct TrackEventRequest {
    #[serde(alias = "eventType")]
    pub event_type: String,
    #[serde(default, alias = "eventData", alias = "payload", alias = "data")]
    pub event_data: Option<serde_json::Value>,
    #[serde(default, alias = "userEmail")]
    pub user_email: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AnalyticsStats {
    pub total_events: i64,
    pub events_today: i64,
    pub event_breakdown: Vec<EventTypeCount>,
}

#[derive(Debug, Serialize)]
pub struct EventTypeCount {
    pub event_type: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DesktopClientInfo {
    pub user_email: String,
    pub app_version: String,
    pub last_seen_at: i64,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct WorkspaceMetrics {
    pub workspace_id: String,
    pub name: String,
    pub slug: Option<String>,
    pub logo_url: Option<String>,
    pub owner_email: String,
    pub org_id: Option<String>,
    pub org_name: Option<String>,
    pub domains: Vec<String>,
    pub member_count: i64,
    pub account_count: i64,
    pub session_count: i64,
    pub sessions_last_30_days: i64,
    pub pipeline_value: i64,
    pub created_at: i64,
    pub workspace_updated_at: i64,
    pub last_activity_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceUserMetrics {
    pub email: String,
    pub name: Option<String>,
    pub is_owner: bool,
    pub can_read: bool,
    pub can_write: bool,
    pub can_admin: bool,
    pub joined_at: i64,
    pub last_login_at: Option<i64>,
    pub access_status: String,
}

fn non_empty_email(value: Option<&serde_json::Value>) -> Option<String> {
    match value {
        Some(serde_json::Value::String(email)) => {
            let email = email.trim().to_lowercase();
            (email.contains('@')).then_some(email)
        }
        _ => None,
    }
}

fn event_payload_user_email(value: &serde_json::Value) -> Option<String> {
    let object = value.as_object()?;
    for key in ["user_email", "email", "userEmail", "created_by"] {
        if let Some(email) = non_empty_email(object.get(key)) {
            return Some(email);
        }
    }
    if let Some(user) = object.get("user").and_then(|value| value.as_object()) {
        if let Some(email) = non_empty_email(user.get("email")) {
            return Some(email);
        }
    }
    for nested_key in ["context", "metadata"] {
        if let Some(nested) = object.get(nested_key).and_then(|value| value.as_object()) {
            for key in ["user_email", "email", "userEmail"] {
                if let Some(email) = non_empty_email(nested.get(key)) {
                    return Some(email);
                }
            }
        }
    }
    None
}

fn parse_event_payload(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.starts_with('{') || trimmed.starts_with('[') {
                serde_json::from_str(trimmed).unwrap_or(serde_json::Value::String(text))
            } else {
                serde_json::Value::String(text)
            }
        }
        other => other,
    }
}

fn normalize_event_payload(
    event_data: Option<serde_json::Value>,
    user_email: Option<&str>,
) -> (Option<serde_json::Value>, Option<String>) {
    let mut data = event_data
        .map(parse_event_payload)
        .unwrap_or_else(|| serde_json::json!({}));
    if data.is_null() {
        data = serde_json::json!({});
    }

    let user_email = user_email
        .map(str::trim)
        .filter(|email| email.contains('@'))
        .map(|email| email.to_lowercase())
        .or_else(|| event_payload_user_email(&data));

    if let Some(object) = data.as_object_mut() {
        if let Some(email) = user_email.as_ref() {
            object
                .entry("user_email".to_string())
                .or_insert_with(|| serde_json::json!(email));
        }
    } else {
        let mut wrapped = serde_json::json!({ "value": data });
        if let (Some(object), Some(email)) = (wrapped.as_object_mut(), user_email.as_ref()) {
            object.insert("user_email".to_string(), serde_json::json!(email));
        }
        data = wrapped;
    }

    (Some(data), user_email)
}

fn event_data_with_user_email(
    event_data: Option<serde_json::Value>,
    user_email: Option<&str>,
) -> Option<serde_json::Value> {
    let Some(email) = user_email
        .map(str::trim)
        .filter(|email| email.contains('@'))
        .map(|email| email.to_lowercase())
    else {
        return event_data;
    };

    let mut data = event_data.unwrap_or_else(|| serde_json::json!({}));
    if data.is_null() {
        data = serde_json::json!({});
    }
    if let Some(object) = data.as_object_mut() {
        object
            .entry("user_email".to_string())
            .or_insert_with(|| serde_json::json!(email));
    } else {
        data = serde_json::json!({
            "value": data,
            "user_email": email,
        });
    }
    Some(data)
}

fn analytics_event_from_row(
    id: String,
    event_type: String,
    event_data: Option<serde_json::Value>,
    user_email: Option<String>,
    timestamp: i64,
    version: Option<String>,
) -> AnalyticsEvent {
    let event_data = event_data_with_user_email(event_data, user_email.as_deref());
    AnalyticsEvent {
        id,
        event_type,
        event_data,
        user_email,
        timestamp,
        version: version.unwrap_or_default(),
    }
}

pub struct Analytics;

impl Analytics {
    /// Initialize analytics tables if they don't exist
    pub async fn init(pool: &PgPool) -> Result<()> {
        // Run DDL statements separately to avoid multi-command prepared statement errors
        let mut tx = pool.begin().await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS analytics_events (
                id TEXT PRIMARY KEY,
                event_type TEXT NOT NULL,
                event_data JSONB,
                timestamp BIGINT NOT NULL,
                version TEXT,
                created_at TIMESTAMP WITH TIME ZONE NOT NULL
            )
            "#,
        )
        .execute(&mut *tx)
        .await?;

        // Migration: remove legacy device_id column/index (analytics no longer tracks devices)
        sqlx::query("DROP INDEX IF EXISTS idx_device_id")
            .execute(&mut *tx)
            .await?;
        sqlx::query("ALTER TABLE analytics_events DROP COLUMN IF EXISTS device_id")
            .execute(&mut *tx)
            .await?;
        sqlx::query("ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS user_email TEXT")
            .execute(&mut *tx)
            .await?;

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_event_type ON analytics_events(event_type)")
            .execute(&mut *tx)
            .await?;

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_timestamp ON analytics_events(timestamp)")
            .execute(&mut *tx)
            .await?;

        sqlx::query("CREATE INDEX IF NOT EXISTS idx_created_at ON analytics_events(created_at)")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_analytics_user_email ON analytics_events(user_email)",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_analytics_desktop_client
             ON analytics_events(LOWER(TRIM(user_email)), timestamp DESC)
             WHERE user_email IS NOT NULL
               AND NULLIF(TRIM(version), '') IS NOT NULL
               AND event_data->>'source' = 'tauri'",
        )
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;

        // Initialize access_requests table
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS access_requests (
                id TEXT PRIMARY KEY,
                email TEXT NOT NULL UNIQUE,
                how_can_we_help TEXT,
                created_at BIGINT NOT NULL
            )
            "#,
        )
        .execute(pool)
        .await?;

        sqlx::query("ALTER TABLE access_requests ADD COLUMN IF NOT EXISTS how_can_we_help TEXT")
            .execute(pool)
            .await?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS website_analytics_events (
                id UUID PRIMARY KEY,
                event_name TEXT NOT NULL,
                path TEXT NOT NULL,
                hostname TEXT NOT NULL,
                referrer_host TEXT,
                source TEXT NOT NULL,
                utm_medium TEXT,
                utm_campaign TEXT,
                utm_content TEXT,
                utm_term TEXT,
                session_id TEXT NOT NULL,
                visitor_id TEXT NOT NULL,
                country_code TEXT,
                device_type TEXT NOT NULL,
                browser TEXT NOT NULL,
                operating_system TEXT NOT NULL,
                metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
                occurred_at BIGINT NOT NULL
            )
            "#,
        )
        .execute(pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_website_analytics_time ON website_analytics_events(occurred_at DESC)",
        )
        .execute(pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_website_analytics_event_time ON website_analytics_events(event_name, occurred_at DESC)",
        )
        .execute(pool)
        .await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_website_analytics_session_time ON website_analytics_events(session_id, occurred_at DESC)",
        )
        .execute(pool)
        .await?;

        Ok(())
    }

    pub async fn track_website_event(pool: &PgPool, event: &WebsiteAnalyticsEvent) -> Result<()> {
        sqlx::query(
            r#"
            INSERT INTO website_analytics_events (
                id, event_name, path, hostname, referrer_host, source,
                utm_medium, utm_campaign, utm_content, utm_term,
                session_id, visitor_id, country_code, device_type, browser,
                operating_system, metadata, occurred_at
            )
            VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9,
                $10, $11, $12, $13, $14, $15, $16, $17, $18
            )
            "#,
        )
        .bind(Uuid::new_v4())
        .bind(&event.event_name)
        .bind(&event.path)
        .bind(&event.hostname)
        .bind(&event.referrer_host)
        .bind(&event.source)
        .bind(&event.utm_medium)
        .bind(&event.utm_campaign)
        .bind(&event.utm_content)
        .bind(&event.utm_term)
        .bind(&event.session_id)
        .bind(&event.visitor_id)
        .bind(&event.country_code)
        .bind(&event.device_type)
        .bind(&event.browser)
        .bind(&event.operating_system)
        .bind(&event.metadata)
        .bind(Utc::now().timestamp())
        .execute(pool)
        .await?;

        Ok(())
    }

    pub async fn get_website_analytics_report(
        pool: &PgPool,
        days: i32,
    ) -> Result<WebsiteAnalyticsReport> {
        let since = Utc::now().timestamp() - i64::from(days) * 86_400;

        let (visitors, visits, pageviews, conversions, filtered_submissions): (
            i64,
            i64,
            i64,
            i64,
            i64,
        ) = sqlx::query_as(
            r#"
                SELECT
                    COUNT(DISTINCT visitor_id) FILTER (WHERE event_name = 'pageview')::BIGINT,
                    COUNT(DISTINCT session_id) FILTER (WHERE event_name = 'pageview')::BIGINT,
                    COUNT(*) FILTER (WHERE event_name = 'pageview')::BIGINT,
                    COUNT(*) FILTER (WHERE event_name = 'contact_submit')::BIGINT,
                    COUNT(*) FILTER (WHERE event_name = 'contact_filtered')::BIGINT
                FROM website_analytics_events
                WHERE occurred_at >= $1
                "#,
        )
        .bind(since)
        .fetch_one(pool)
        .await?;

        let (bounced_visits, average_visit_seconds): (i64, f64) = sqlx::query_as(
            r#"
            WITH visits AS (
                SELECT
                    session_id,
                    COUNT(*) FILTER (WHERE event_name = 'pageview') AS pageviews,
                    GREATEST(MAX(occurred_at) - MIN(occurred_at), 0) AS duration_seconds
                FROM website_analytics_events
                WHERE occurred_at >= $1
                GROUP BY session_id
                HAVING COUNT(*) FILTER (WHERE event_name = 'pageview') > 0
            )
            SELECT
                COUNT(*) FILTER (WHERE pageviews = 1)::BIGINT,
                COALESCE(AVG(duration_seconds), 0)::DOUBLE PRECISION
            FROM visits
            "#,
        )
        .bind(since)
        .fetch_one(pool)
        .await?;

        let daily_rows: Vec<(String, i64, i64, i64, i64)> = sqlx::query_as(
            r#"
            SELECT
                TO_TIMESTAMP(occurred_at)::date::text AS date,
                COUNT(DISTINCT visitor_id) FILTER (WHERE event_name = 'pageview')::BIGINT AS visitors,
                COUNT(DISTINCT session_id) FILTER (WHERE event_name = 'pageview')::BIGINT AS visits,
                COUNT(*) FILTER (WHERE event_name = 'pageview')::BIGINT AS pageviews,
                COUNT(*) FILTER (WHERE event_name = 'contact_submit')::BIGINT AS conversions
            FROM website_analytics_events
            WHERE occurred_at >= $1
            GROUP BY TO_TIMESTAMP(occurred_at)::date
            ORDER BY TO_TIMESTAMP(occurred_at)::date ASC
            "#,
        )
        .bind(since)
        .fetch_all(pool)
        .await?;

        async fn grouped_metrics(
            pool: &PgPool,
            query: &str,
            since: i64,
        ) -> Result<Vec<WebsiteMetricRow>> {
            let rows: Vec<(String, i64, i64)> =
                sqlx::query_as(query).bind(since).fetch_all(pool).await?;
            Ok(rows
                .into_iter()
                .map(|(label, count, visitors)| WebsiteMetricRow {
                    label,
                    count,
                    visitors,
                })
                .collect())
        }

        let top_pages = grouped_metrics(
            pool,
            "SELECT path, COUNT(*)::BIGINT, COUNT(DISTINCT visitor_id)::BIGINT FROM website_analytics_events WHERE occurred_at >= $1 AND event_name = 'pageview' GROUP BY path ORDER BY COUNT(*) DESC, path LIMIT 20",
            since,
        )
        .await?;
        let landing_pages = grouped_metrics(
            pool,
            r#"
            WITH first_pages AS (
                SELECT DISTINCT ON (session_id) session_id, path, visitor_id
                FROM website_analytics_events
                WHERE occurred_at >= $1 AND event_name = 'pageview'
                ORDER BY session_id, occurred_at ASC
            )
            SELECT path, COUNT(*)::BIGINT, COUNT(DISTINCT visitor_id)::BIGINT
            FROM first_pages GROUP BY path ORDER BY COUNT(*) DESC, path LIMIT 20
            "#,
            since,
        )
        .await?;
        let sources = grouped_metrics(
            pool,
            "SELECT source, COUNT(DISTINCT session_id)::BIGINT, COUNT(DISTINCT visitor_id)::BIGINT FROM website_analytics_events WHERE occurred_at >= $1 AND event_name = 'pageview' GROUP BY source ORDER BY COUNT(DISTINCT session_id) DESC, source LIMIT 20",
            since,
        )
        .await?;
        let campaigns = grouped_metrics(
            pool,
            "SELECT utm_campaign, COUNT(DISTINCT session_id)::BIGINT, COUNT(DISTINCT visitor_id)::BIGINT FROM website_analytics_events WHERE occurred_at >= $1 AND event_name = 'pageview' AND utm_campaign IS NOT NULL GROUP BY utm_campaign ORDER BY COUNT(DISTINCT session_id) DESC, utm_campaign LIMIT 20",
            since,
        )
        .await?;
        let devices = grouped_metrics(
            pool,
            "SELECT device_type, COUNT(DISTINCT session_id)::BIGINT, COUNT(DISTINCT visitor_id)::BIGINT FROM website_analytics_events WHERE occurred_at >= $1 AND event_name = 'pageview' GROUP BY device_type ORDER BY COUNT(DISTINCT session_id) DESC, device_type",
            since,
        )
        .await?;
        let browsers = grouped_metrics(
            pool,
            "SELECT browser, COUNT(DISTINCT session_id)::BIGINT, COUNT(DISTINCT visitor_id)::BIGINT FROM website_analytics_events WHERE occurred_at >= $1 AND event_name = 'pageview' GROUP BY browser ORDER BY COUNT(DISTINCT session_id) DESC, browser",
            since,
        )
        .await?;
        let operating_systems = grouped_metrics(
            pool,
            "SELECT operating_system, COUNT(DISTINCT session_id)::BIGINT, COUNT(DISTINCT visitor_id)::BIGINT FROM website_analytics_events WHERE occurred_at >= $1 AND event_name = 'pageview' GROUP BY operating_system ORDER BY COUNT(DISTINCT session_id) DESC, operating_system",
            since,
        )
        .await?;
        let countries = grouped_metrics(
            pool,
            "SELECT country_code, COUNT(DISTINCT session_id)::BIGINT, COUNT(DISTINCT visitor_id)::BIGINT FROM website_analytics_events WHERE occurred_at >= $1 AND event_name = 'pageview' AND country_code IS NOT NULL GROUP BY country_code ORDER BY COUNT(DISTINCT session_id) DESC, country_code LIMIT 20",
            since,
        )
        .await?;
        let events = grouped_metrics(
            pool,
            "SELECT event_name, COUNT(*)::BIGINT, COUNT(DISTINCT visitor_id)::BIGINT FROM website_analytics_events WHERE occurred_at >= $1 AND event_name <> 'pageview' GROUP BY event_name ORDER BY COUNT(*) DESC, event_name",
            since,
        )
        .await?;

        async fn conversion_metrics(
            pool: &PgPool,
            query: &str,
            since: i64,
        ) -> Result<Vec<WebsiteConversionRow>> {
            let rows: Vec<(String, i64, i64)> =
                sqlx::query_as(query).bind(since).fetch_all(pool).await?;
            Ok(rows
                .into_iter()
                .map(|(label, visits, conversions)| WebsiteConversionRow {
                    label,
                    visits,
                    conversions,
                    conversion_rate: if visits == 0 {
                        0.0
                    } else {
                        conversions as f64 / visits as f64 * 100.0
                    },
                })
                .collect())
        }

        let conversions_by_source = conversion_metrics(
            pool,
            r#"
            WITH sessions AS (
                SELECT
                    session_id,
                    MIN(source) AS source,
                    BOOL_OR(event_name = 'contact_submit') AS converted
                FROM website_analytics_events
                WHERE occurred_at >= $1
                GROUP BY session_id
                HAVING COUNT(*) FILTER (WHERE event_name = 'pageview') > 0
            )
            SELECT
                source,
                COUNT(*)::BIGINT AS visits,
                COUNT(*) FILTER (WHERE converted)::BIGINT AS conversions
            FROM sessions
            GROUP BY source
            ORDER BY conversions DESC, visits DESC, source
            LIMIT 20
            "#,
            since,
        )
        .await?;
        let conversions_by_landing_page = conversion_metrics(
            pool,
            r#"
            WITH first_pages AS (
                SELECT DISTINCT ON (session_id) session_id, path
                FROM website_analytics_events
                WHERE occurred_at >= $1 AND event_name = 'pageview'
                ORDER BY session_id, occurred_at ASC
            ), converted_sessions AS (
                SELECT session_id
                FROM website_analytics_events
                WHERE occurred_at >= $1 AND event_name = 'contact_submit'
                GROUP BY session_id
            )
            SELECT
                first_pages.path,
                COUNT(*)::BIGINT AS visits,
                COUNT(converted_sessions.session_id)::BIGINT AS conversions
            FROM first_pages
            LEFT JOIN converted_sessions USING (session_id)
            GROUP BY first_pages.path
            ORDER BY conversions DESC, visits DESC, first_pages.path
            LIMIT 20
            "#,
            since,
        )
        .await?;

        let ratio = |numerator: i64, denominator: i64| {
            if denominator == 0 {
                0.0
            } else {
                numerator as f64 / denominator as f64
            }
        };

        let seo = crate::website_seo::report(pool, since).await?;

        Ok(WebsiteAnalyticsReport {
            seo,
            days,
            visitors,
            visits,
            pageviews,
            conversions,
            filtered_submissions,
            bounce_rate: ratio(bounced_visits, visits) * 100.0,
            average_visit_seconds,
            views_per_visit: ratio(pageviews, visits),
            conversion_rate: ratio(conversions, visits) * 100.0,
            daily: daily_rows
                .into_iter()
                .map(
                    |(date, visitors, visits, pageviews, conversions)| WebsiteDailyMetric {
                        date,
                        visitors,
                        visits,
                        pageviews,
                        conversions,
                    },
                )
                .collect(),
            top_pages,
            landing_pages,
            sources,
            conversions_by_source,
            conversions_by_landing_page,
            campaigns,
            devices,
            browsers,
            operating_systems,
            countries,
            events,
        })
    }

    /// Track an event
    pub async fn track_event(
        pool: &PgPool,
        event_type: &str,
        event_data: Option<serde_json::Value>,
        user_email: Option<&str>,
        version: Option<&str>,
    ) -> Result<()> {
        let id = Uuid::new_v4().to_string();
        let timestamp = Utc::now().timestamp();
        let now = Utc::now();
        let (event_data, user_email) = normalize_event_payload(event_data, user_email);

        sqlx::query(
            r#"
            INSERT INTO analytics_events
            (id, event_type, event_data, user_email, timestamp, version, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            "#,
        )
        .bind(&id)
        .bind(event_type)
        .bind(event_data)
        .bind(user_email)
        .bind(timestamp)
        .bind(version)
        .bind(now)
        .execute(pool)
        .await?;

        Ok(())
    }

    /// Get overall analytics stats
    pub async fn get_stats(pool: &PgPool) -> Result<AnalyticsStats> {
        // Total events
        let total_events: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM analytics_events")
            .fetch_one(pool)
            .await?;

        // Events today
        let today_start = Utc::now().date_naive().and_hms_opt(0, 0, 0).unwrap();
        let events_today: (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM analytics_events WHERE created_at >= $1")
                .bind(today_start)
                .fetch_one(pool)
                .await?;

        // Event breakdown
        let event_breakdown: Vec<(String, i64)> = sqlx::query_as(
            "SELECT event_type, COUNT(*) as count FROM analytics_events GROUP BY event_type ORDER BY count DESC"
        )
        .fetch_all(pool)
        .await?;

        let event_breakdown = event_breakdown
            .into_iter()
            .map(|(event_type, count)| EventTypeCount { event_type, count })
            .collect();

        Ok(AnalyticsStats {
            total_events: total_events.0,
            events_today: events_today.0,
            event_breakdown,
        })
    }

    /// Get stats for last N days
    pub async fn get_stats_last_days(pool: &PgPool, days: i32) -> Result<Vec<DailyStats>> {
        let stats: Vec<(String, i64)> = sqlx::query_as(
            r#"
            SELECT
                DATE(created_at)::text,
                COUNT(*)
            FROM analytics_events
            WHERE created_at >= NOW() - INTERVAL '1 day' * $1
            GROUP BY DATE(created_at)
            ORDER BY DATE(created_at) DESC
            "#,
        )
        .bind(days)
        .fetch_all(pool)
        .await?;

        Ok(stats
            .into_iter()
            .map(|(date, events)| DailyStats {
                date,
                event_count: events,
            })
            .collect())
    }

    /// Get detailed event history (admin only)
    pub async fn get_recent_events(pool: &PgPool, limit: i32) -> Result<Vec<AnalyticsEvent>> {
        let events = sqlx::query_as::<_, (String, String, Option<serde_json::Value>, Option<String>, i64, Option<String>)>(
            "SELECT id, event_type, event_data, user_email, timestamp, version FROM analytics_events ORDER BY timestamp DESC LIMIT $1"
        )
        .bind(limit as i64)
        .fetch_all(pool)
        .await?;

        Ok(events
            .into_iter()
            .map(
                |(id, event_type, event_data, user_email, timestamp, version)| {
                    analytics_event_from_row(
                        id, event_type, event_data, user_email, timestamp, version,
                    )
                },
            )
            .collect())
    }

    /// Get the most recent authenticated desktop telemetry event for each user.
    pub async fn get_latest_desktop_clients(pool: &PgPool) -> Result<Vec<DesktopClientInfo>> {
        let rows = sqlx::query_as::<_, (String, String, i64)>(
            r#"
            SELECT DISTINCT ON (LOWER(TRIM(user_email)))
                LOWER(TRIM(user_email)) AS user_email,
                TRIM(version) AS app_version,
                timestamp AS last_seen_at
            FROM analytics_events
            WHERE user_email IS NOT NULL
              AND NULLIF(TRIM(version), '') IS NOT NULL
              AND event_data->>'source' = 'tauri'
            ORDER BY LOWER(TRIM(user_email)), timestamp DESC, created_at DESC
            "#,
        )
        .fetch_all(pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(
                |(user_email, app_version, last_seen_at)| DesktopClientInfo {
                    user_email,
                    app_version,
                    last_seen_at,
                },
            )
            .collect())
    }

    /// Get workspace-level commercial and operational metrics for the admin dashboard.
    pub async fn get_workspace_metrics(pool: &PgPool) -> Result<Vec<WorkspaceMetrics>> {
        let rows = sqlx::query_as::<_, WorkspaceMetrics>(
            r#"
            WITH account_records AS (
                SELECT
                    vault_id,
                    id,
                    BOOL_AND(deleted) AS deleted,
                    MAX(estimated_deal_size) FILTER (WHERE deleted = false) AS estimated_deal_size,
                    MAX(updated_at) AS last_account_activity
                FROM vault_accounts
                GROUP BY vault_id, id
            ),
            account_metrics AS (
                SELECT
                    vault_id,
                    COUNT(*) FILTER (WHERE deleted = false) AS account_count,
                    COALESCE(
                        SUM(estimated_deal_size) FILTER (WHERE deleted = false),
                        0
                    )::BIGINT AS pipeline_value,
                    MAX(last_account_activity) AS last_account_activity
                FROM account_records
                GROUP BY vault_id
            ),
            session_metrics AS (
                SELECT
                    vault_id,
                    COUNT(DISTINCT id) FILTER (WHERE deleted = false) AS session_count,
                    COUNT(DISTINCT id) FILTER (
                        WHERE deleted = false
                          AND created_at >= EXTRACT(EPOCH FROM NOW() - INTERVAL '30 days')::BIGINT
                    ) AS sessions_last_30_days,
                    MAX(updated_at) AS last_session_activity
                FROM vault_sessions
                GROUP BY vault_id
            ),
            member_metrics AS (
                SELECT
                    v.vault_id,
                    COUNT(DISTINCT LOWER(member_email))::BIGINT AS member_count
                FROM vaults v
                CROSS JOIN LATERAL (
                    SELECT v.owner_email AS member_email
                    UNION ALL
                    SELECT vm.email
                    FROM vault_members vm
                    WHERE vm.vault_id = v.vault_id
                      AND (vm.can_read = true OR vm.can_write = true OR vm.can_admin = true)
                ) members
                GROUP BY v.vault_id
            ),
            domain_metrics AS (
                SELECT
                    org_id,
                    ARRAY_AGG(domain ORDER BY domain) AS domains
                FROM organization_domains
                GROUP BY org_id
            )
            SELECT
                v.vault_id AS workspace_id,
                v.name,
                v.slug,
                v.logo_url,
                v.owner_email,
                v.org_id,
                o.name AS org_name,
                COALESCE(dm.domains, ARRAY[]::TEXT[]) AS domains,
                COALESCE(mm.member_count, 1)::BIGINT AS member_count,
                COALESCE(am.account_count, 0)::BIGINT AS account_count,
                COALESCE(sm.session_count, 0)::BIGINT AS session_count,
                COALESCE(sm.sessions_last_30_days, 0)::BIGINT AS sessions_last_30_days,
                COALESCE(am.pipeline_value, 0)::BIGINT AS pipeline_value,
                v.created_at,
                v.updated_at AS workspace_updated_at,
                GREATEST(
                    v.updated_at,
                    COALESCE(am.last_account_activity, 0),
                    COALESCE(sm.last_session_activity, 0)
                )::BIGINT AS last_activity_at,
                v.deleted_at
            FROM vaults v
            LEFT JOIN organizations o ON o.id = v.org_id
            LEFT JOIN domain_metrics dm ON dm.org_id = v.org_id
            LEFT JOIN account_metrics am ON am.vault_id = v.vault_id
            LEFT JOIN session_metrics sm ON sm.vault_id = v.vault_id
            LEFT JOIN member_metrics mm ON mm.vault_id = v.vault_id
            ORDER BY last_activity_at DESC, LOWER(v.name), v.vault_id
            "#,
        )
        .fetch_all(pool)
        .await?;

        Ok(rows)
    }

    /// Get the owner and explicitly assigned members for a workspace.
    pub async fn get_workspace_user_metrics(
        pool: &PgPool,
        workspace_id: &str,
    ) -> Result<Vec<WorkspaceUserMetrics>> {
        type WorkspaceUserMetricsRow = (
            String,
            Option<String>,
            bool,
            bool,
            bool,
            bool,
            i64,
            Option<i64>,
            String,
        );

        let rows = sqlx::query_as::<_, WorkspaceUserMetricsRow>(
            r#"
            WITH memberships AS (
                SELECT
                    v.owner_email AS email,
                    true AS is_owner,
                    true AS can_read,
                    true AS can_write,
                    true AS can_admin,
                    v.created_at AS joined_at
                FROM vaults v
                WHERE v.vault_id = $1

                UNION ALL

                SELECT
                    vm.email,
                    false AS is_owner,
                    vm.can_read,
                    vm.can_write,
                    vm.can_admin,
                    vm.created_at AS joined_at
                FROM vault_members vm
                WHERE vm.vault_id = $1
                  AND (vm.can_read = true OR vm.can_write = true OR vm.can_admin = true)
            ),
            deduplicated AS (
                SELECT
                    LOWER(TRIM(email)) AS email_key,
                    MIN(TRIM(email)) AS email,
                    BOOL_OR(is_owner) AS is_owner,
                    BOOL_OR(can_read) AS can_read,
                    BOOL_OR(can_write) AS can_write,
                    BOOL_OR(can_admin) AS can_admin,
                    MIN(joined_at) AS joined_at
                FROM memberships
                WHERE TRIM(email) <> ''
                GROUP BY LOWER(TRIM(email))
            )
            SELECT
                COALESCE(u.email, d.email) AS email,
                COALESCE(NULLIF(u.name, ''), NULLIF(u.username, '')) AS name,
                d.is_owner,
                d.can_read,
                d.can_write,
                d.can_admin,
                d.joined_at,
                u.last_login_at,
                COALESCE(u.access_status, 'unknown') AS access_status
            FROM deduplicated d
            LEFT JOIN users u ON LOWER(TRIM(u.email)) = d.email_key
            ORDER BY
                d.is_owner DESC,
                d.can_admin DESC,
                d.can_write DESC,
                LOWER(COALESCE(NULLIF(u.name, ''), NULLIF(u.username, ''), d.email))
            "#,
        )
        .bind(workspace_id)
        .fetch_all(pool)
        .await?;

        Ok(rows
            .into_iter()
            .map(
                |(
                    email,
                    name,
                    is_owner,
                    can_read,
                    can_write,
                    can_admin,
                    joined_at,
                    last_login_at,
                    access_status,
                )| WorkspaceUserMetrics {
                    email,
                    name,
                    is_owner,
                    can_read,
                    can_write,
                    can_admin,
                    joined_at,
                    last_login_at,
                    access_status,
                },
            )
            .collect())
    }

    /// Submit an access request
    pub async fn submit_access_request(
        pool: &PgPool,
        email: &str,
        how_can_we_help: Option<&str>,
    ) -> Result<()> {
        let id = Uuid::new_v4().to_string();
        let created_at = Utc::now().timestamp();
        let how_can_we_help = how_can_we_help
            .map(str::trim)
            .filter(|message| !message.is_empty());

        // Refresh repeat submissions while preserving an existing message when
        // an older email-only client submits the same address.
        sqlx::query(
            r#"
            INSERT INTO access_requests (id, email, how_can_we_help, created_at)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (email) DO UPDATE SET
                how_can_we_help = COALESCE(EXCLUDED.how_can_we_help, access_requests.how_can_we_help),
                created_at = EXCLUDED.created_at
            "#,
        )
        .bind(&id)
        .bind(email.trim().to_lowercase())
        .bind(how_can_we_help)
        .bind(created_at)
        .execute(pool)
        .await?;

        Ok(())
    }

    /// Get all access requests (for admin view)
    pub async fn get_access_requests(pool: &PgPool) -> Result<Vec<AccessRequest>> {
        let requests = sqlx::query_as::<_, (String, String, Option<String>, i64)>(
            "SELECT id, email, how_can_we_help, created_at FROM access_requests ORDER BY created_at DESC",
        )
        .fetch_all(pool)
        .await?;

        Ok(requests
            .into_iter()
            .map(|(id, email, how_can_we_help, created_at)| AccessRequest {
                id,
                email,
                how_can_we_help,
                created_at,
            })
            .collect())
    }

    /// Delete an access request by email (after sending invite)
    pub async fn delete_access_request(pool: &PgPool, email: &str) -> Result<()> {
        sqlx::query("DELETE FROM access_requests WHERE email = $1")
            .bind(email.trim().to_lowercase())
            .execute(pool)
            .await?;
        Ok(())
    }

    /// Delete an access request by its opaque ID for manual admin triage.
    pub async fn delete_access_request_by_id(pool: &PgPool, id: &str) -> Result<bool> {
        let result = sqlx::query("DELETE FROM access_requests WHERE id = $1")
            .bind(id.trim())
            .execute(pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }

    /// Get error statistics for monitoring
    pub async fn get_error_stats(pool: &PgPool) -> Result<ErrorStats> {
        // Errors in last hour
        let one_hour_ago = Utc::now() - chrono::Duration::hours(1);
        let errors_last_hour: (i64,) = sqlx::query_as(
            "SELECT COUNT(*) FROM analytics_events WHERE event_type IN ('error', 'panic') AND created_at >= $1"
        )
        .bind(one_hour_ago)
        .fetch_one(pool)
        .await?;

        // Errors today
        let today_start = Utc::now().date_naive().and_hms_opt(0, 0, 0).unwrap();
        let errors_today: (i64,) = sqlx::query_as(
            "SELECT COUNT(*) FROM analytics_events WHERE event_type IN ('error', 'panic') AND created_at >= $1"
        )
        .bind(today_start)
        .fetch_one(pool)
        .await?;

        // Error breakdown by type
        let error_breakdown: Vec<(String, i64)> = sqlx::query_as(
            r#"
            SELECT
                COALESCE(event_data->>'error_type', event_type) as error_type,
                COUNT(*) as count
            FROM analytics_events
            WHERE event_type IN ('error', 'panic')
            AND created_at >= NOW() - INTERVAL '24 hours'
            GROUP BY error_type
            ORDER BY count DESC
            "#,
        )
        .fetch_all(pool)
        .await?;

        let error_breakdown = error_breakdown
            .into_iter()
            .map(|(error_type, count)| ErrorTypeCount { error_type, count })
            .collect();

        // Recent errors
        let recent_errors = sqlx::query_as::<_, (String, String, Option<serde_json::Value>, Option<String>, i64, Option<String>)>(
            "SELECT id, event_type, event_data, user_email, timestamp, version FROM analytics_events WHERE event_type IN ('error', 'panic') ORDER BY timestamp DESC LIMIT 50"
        )
        .fetch_all(pool)
        .await?;

        let recent_errors = recent_errors
            .into_iter()
            .map(
                |(id, event_type, event_data, user_email, timestamp, version)| {
                    analytics_event_from_row(
                        id, event_type, event_data, user_email, timestamp, version,
                    )
                },
            )
            .collect();

        // Warnings in last hour
        let warnings_last_hour: (i64,) = sqlx::query_as(
            "SELECT COUNT(*) FROM analytics_events WHERE event_type = 'warning' AND created_at >= $1"
        )
        .bind(one_hour_ago)
        .fetch_one(pool)
        .await?;

        // Warnings today
        let warnings_today: (i64,) = sqlx::query_as(
            "SELECT COUNT(*) FROM analytics_events WHERE event_type = 'warning' AND created_at >= $1"
        )
        .bind(today_start)
        .fetch_one(pool)
        .await?;

        // Warning breakdown by type
        let warning_breakdown: Vec<(String, i64)> = sqlx::query_as(
            r#"
            SELECT
                COALESCE(event_data->>'warning_type', event_type) as warning_type,
                COUNT(*) as count
            FROM analytics_events
            WHERE event_type = 'warning'
            AND created_at >= NOW() - INTERVAL '24 hours'
            GROUP BY warning_type
            ORDER BY count DESC
            "#,
        )
        .fetch_all(pool)
        .await?;

        let warning_breakdown = warning_breakdown
            .into_iter()
            .map(|(warning_type, count)| WarningTypeCount {
                warning_type,
                count,
            })
            .collect();

        // Recent warnings
        let recent_warnings = sqlx::query_as::<_, (String, String, Option<serde_json::Value>, Option<String>, i64, Option<String>)>(
            "SELECT id, event_type, event_data, user_email, timestamp, version FROM analytics_events WHERE event_type = 'warning' ORDER BY timestamp DESC LIMIT 50"
        )
        .fetch_all(pool)
        .await?;

        let recent_warnings = recent_warnings
            .into_iter()
            .map(
                |(id, event_type, event_data, user_email, timestamp, version)| {
                    analytics_event_from_row(
                        id, event_type, event_data, user_email, timestamp, version,
                    )
                },
            )
            .collect();

        Ok(ErrorStats {
            errors_last_hour: errors_last_hour.0,
            errors_today: errors_today.0,
            error_breakdown,
            recent_errors,
            warnings_last_hour: warnings_last_hour.0,
            warnings_today: warnings_today.0,
            warning_breakdown,
            recent_warnings,
        })
    }

    /// Get performance statistics
    pub async fn get_performance_stats(pool: &PgPool) -> Result<PerformanceStats> {
        let perf_data: Vec<(String, f64, i64)> = sqlx::query_as(
            r#"
            SELECT
                event_data->>'operation' as operation,
                AVG((event_data->>'duration_ms')::numeric)::double precision as avg_duration,
                COUNT(*) as count
            FROM analytics_events
            WHERE event_type = 'performance'
            AND created_at >= NOW() - INTERVAL '24 hours'
            GROUP BY operation
            ORDER BY avg_duration DESC
            "#,
        )
        .fetch_all(pool)
        .await?;

        let operations = perf_data
            .into_iter()
            .map(|(operation, avg_duration, count)| OperationPerformance {
                operation,
                avg_duration_ms: avg_duration,
                count,
            })
            .collect();

        Ok(PerformanceStats { operations })
    }
}

#[derive(Debug, Serialize)]
pub struct DailyStats {
    pub date: String,
    pub event_count: i64,
}

#[derive(Debug, Serialize)]
pub struct ErrorStats {
    pub errors_last_hour: i64,
    pub errors_today: i64,
    pub error_breakdown: Vec<ErrorTypeCount>,
    pub recent_errors: Vec<AnalyticsEvent>,
    pub warnings_last_hour: i64,
    pub warnings_today: i64,
    pub warning_breakdown: Vec<WarningTypeCount>,
    pub recent_warnings: Vec<AnalyticsEvent>,
}

#[derive(Debug, Serialize)]
pub struct ErrorTypeCount {
    pub error_type: String,
    pub count: i64,
}

#[derive(Debug, Serialize)]
pub struct WarningTypeCount {
    pub warning_type: String,
    pub count: i64,
}

#[derive(Debug, Serialize)]
pub struct PerformanceStats {
    pub operations: Vec<OperationPerformance>,
}

#[derive(Debug, Serialize)]
pub struct OperationPerformance {
    pub operation: String,
    pub avg_duration_ms: f64,
    pub count: i64,
}
