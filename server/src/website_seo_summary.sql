WITH events AS (
    SELECT * FROM website_analytics_events WHERE occurred_at >= $1 AND hostname = 'example.org'
), first_pages AS (
    SELECT DISTINCT ON (session_id) session_id, source, utm_medium
    FROM events WHERE event_name = 'pageview' ORDER BY session_id, occurred_at, id
), sessions AS (
    SELECT session_id,
           MIN(occurred_at) FILTER (WHERE event_name = 'internal_link_click' AND metadata->>'placement' = 'body') AS first_link,
           MAX(occurred_at) FILTER (WHERE event_name = 'contact_submit') AS last_submit,
           COUNT(*) FILTER (WHERE event_name = 'internal_link_click' AND metadata->>'placement' = 'body') AS clicks
    FROM events GROUP BY session_id
), search_sessions AS (
    SELECT session_id FROM first_pages
    WHERE LOWER(source) IN ('google', 'bing', 'duckduckgo', 'yahoo')
      AND (NULLIF(LOWER(utm_medium), '') IS NULL OR LOWER(utm_medium) = 'organic')
)
SELECT COUNT(*) FILTER (WHERE search_sessions.session_id IS NOT NULL)::BIGINT,
       COUNT(*) FILTER (WHERE search_sessions.session_id IS NOT NULL AND last_submit IS NOT NULL)::BIGINT,
       COALESCE(SUM(clicks), 0)::BIGINT,
       COUNT(*) FILTER (WHERE first_link IS NOT NULL AND last_submit >= first_link)::BIGINT
FROM sessions JOIN first_pages USING (session_id)
LEFT JOIN search_sessions USING (session_id)
