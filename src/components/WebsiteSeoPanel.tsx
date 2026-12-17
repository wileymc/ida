import { WebsiteConversionTable, type WebsiteConversionRow } from "./WebsiteConversionTable";
import { AdminTable } from "./AdminTable";
export type WebsiteSeoReport = {
  search_visits: number;
  search_converting_visits: number;
  body_link_clicks: number;
  link_assisted_converting_visits: number;
  search_landing_pages: WebsiteConversionRow[];
  internal_links: Array<{ source_path: string; target_path: string; clicks: number; visits: number }>;
};

export function WebsiteSeoPanel({ report, loading }: { report?: WebsiteSeoReport; loading: boolean }) {
  const count = (value: number | undefined) => value === undefined || loading ? "—" : value.toLocaleString();
  return (
    <section className="website-seo" aria-label="SEO and internal linking">
      <div className="website-seo__header">
        <div>
          <h3>SEO &amp; internal linking</h3>
          <p>Production website only · search-attributed visits exclude tagged paid traffic.</p>
        </div>
        <a href="https://search.google.com/search-console" target="_blank" rel="noopener noreferrer">Search Console ↗</a>
      </div>
      <p className="website-seo__note">
        {loading ? "Loading website outcomes…" : report
          ? "Link clicks are collected after the tracking update is released. Search impressions and rankings are available in Search Console."
          : "SEO reporting is not available from this server yet. Search impressions and rankings are available in Search Console."}
      </p>
      <div className="website-seo__metrics">
        {([
          ["Search visits", report?.search_visits],
          ["Search converting visits", report?.search_converting_visits],
          ["Body link clicks", report?.body_link_clicks],
          ["Link-assisted converting visits", report?.link_assisted_converting_visits],
        ] as const).map(([label, value]) => (
          <div className="metric-card" key={label}>
            <div className="metric-label">{label}</div>
            <div className="metric-value">{count(value)}</div>
          </div>
        ))}
      </div>
      <p className="website-seo__note">A converting visit has a successful form event; it is not a qualified lead. Link-assisted means the form event followed a body-link click in the same visit and date range.</p>
      <div className="website-analytics__breakdowns">
        <WebsiteConversionTable
          title="Search landing pages"
          rows={report?.search_landing_pages ?? []}
          emptyLabel={loading ? "Loading…" : report ? "No search visits in this range" : "Reporting unavailable"}
        />
        <AdminTable
          label="Body link paths"
          className="admin-report-table"
          headings={["Body link paths", "Clicks", "Visits"]}
          emptyState={!report?.internal_links.length && (loading ? "Loading…" : report ? "No body-link clicks recorded in this range" : "Reporting unavailable")}
        >
          {report?.internal_links.map((row) => (
            <tr key={`${row.source_path}:${row.target_path}`}>
              <td title={`${row.source_path} → ${row.target_path}`}>{row.source_path}<br />→ {row.target_path}</td>
              <td>{row.clicks.toLocaleString()}</td>
              <td>{row.visits.toLocaleString()}</td>
            </tr>
          ))}
        </AdminTable>
      </div>
    </section>
  );
}
