WITH events AS (
    SELECT * FROM website_analytics_events WHERE occurred_at >= $1 AND hostname = 'example.org'
), first_pages AS (
    SELECT DISTINCT ON (session_id) session_id, path, source, utm_medium
    FROM events WHERE event_name = 'pageview' ORDER BY session_id, occurred_at, id
), converted AS (
    SELECT DISTINCT session_id FROM events WHERE event_name = 'contact_submit'
)
SELECT path, COUNT(*)::BIGINT, COUNT(converted.session_id)::BIGINT
FROM first_pages LEFT JOIN converted USING (session_id)
WHERE LOWER(source) IN ('google', 'bing', 'duckduckgo', 'yahoo')
  AND (NULLIF(LOWER(utm_medium), '') IS NULL OR LOWER(utm_medium) = 'organic')
GROUP BY path ORDER BY COUNT(*) DESC, path LIMIT 50
