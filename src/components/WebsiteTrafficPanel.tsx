import { WebsiteConversionTable, type WebsiteConversionRow } from "./WebsiteConversionTable";
import { AdminTable } from "./AdminTable";
import { WebsiteSeoPanel, type WebsiteSeoReport } from "./WebsiteSeoPanel";

type WebsiteMetricRow = {
  label: string;
  count: number;
  visitors: number;
};

export type WebsiteAnalyticsReport = {
  seo?: WebsiteSeoReport;
  days: number;
  visitors: number;
  visits: number;
  pageviews: number;
  conversions: number;
  filtered_submissions?: number;
  bounce_rate: number;
  average_visit_seconds: number;
  views_per_visit: number;
  conversion_rate: number;
  daily: Array<{
    date: string;
    visitors: number;
    visits: number;
    pageviews: number;
    conversions: number;
  }>;
  top_pages: WebsiteMetricRow[];
  landing_pages: WebsiteMetricRow[];
  sources: WebsiteMetricRow[];
  conversions_by_source: WebsiteConversionRow[];
  conversions_by_landing_page: WebsiteConversionRow[];
  campaigns: WebsiteMetricRow[];
  devices: WebsiteMetricRow[];
  browsers: WebsiteMetricRow[];
  operating_systems: WebsiteMetricRow[];
  countries: WebsiteMetricRow[];
  events: WebsiteMetricRow[];
};

function WebsiteBreakdown({
  title,
  rows,
  countLabel = "Visits",
  emptyLabel,
}: {
  title: string;
  rows: WebsiteMetricRow[];
  countLabel?: string;
  emptyLabel?: string;
}) {
  return (
    <AdminTable
      label={title}
      headings={[title, "Visitors", countLabel]}
      className="admin-report-table"
      emptyState={!rows.length && (emptyLabel ?? "No data in this range")}
    >
      {rows.map((row) => (
        <tr key={row.label}>
          <td title={row.label}>{row.label}</td>
          <td>{row.visitors.toLocaleString()}</td>
          <td><strong>{row.count.toLocaleString()}</strong></td>
        </tr>
      ))}
    </AdminTable>
  );
}

const emptyReport: WebsiteAnalyticsReport = {
  days: 28, visitors: 0, visits: 0, pageviews: 0, conversions: 0, bounce_rate: 0,
  average_visit_seconds: 0, views_per_visit: 0, conversion_rate: 0,
  daily: [], top_pages: [], landing_pages: [], sources: [], conversions_by_source: [],
  conversions_by_landing_page: [], campaigns: [], devices: [], browsers: [], operating_systems: [], countries: [], events: [],
};

export function WebsiteTrafficPanel({ report, loading: pending, updating, error: websiteAnalyticsError, days: websiteDays, onDaysChange: setWebsiteDays }: {
  report?: WebsiteAnalyticsReport;
  loading: boolean;
  updating: boolean;
  error?: unknown;
  days: number;
  onDaysChange: (days: number) => void;
}) {
  const websiteAnalytics = report ?? emptyReport;
  const loading = pending || !report;
  const emptyLabel = !report ? websiteAnalyticsError ? "Reporting unavailable" : "Loading…" : undefined;
  const formatCount = (value: number) => loading ? "—" : value.toLocaleString();
  return (
          <div className="website-analytics" data-loading={loading || undefined}>
            <div className="website-analytics__toolbar">
              <div>
                <h2>Website traffic</h2>
                <p>Anonymous, bot-filtered acquisition and conversion activity.</p>
              </div>
              <div className="website-analytics__ranges" aria-label="Analytics date range">
                {[7, 28, 90].map((days) => (
                  <button
                    type="button"
                    key={days}
                    className={websiteDays === days ? "active" : ""}
                    aria-pressed={websiteDays === days}
                    onClick={() => setWebsiteDays(days)}
                  >
                    {days}d
                  </button>
                ))}
              </div>
            </div>

            <div className="website-analytics__status" role="status" aria-live="polite">
              {websiteAnalyticsError ? "Website analytics could not be refreshed. Try Refresh to retry."
                : loading ? "Loading website traffic…" : updating ? (websiteAnalytics.days !== websiteDays ? `Loading ${websiteDays}d traffic; showing previous ${websiteAnalytics.days}d results…` : "Refreshing website traffic…") : "Website traffic is up to date."}
            </div>
            <div className="website-analytics__content" aria-busy={pending || updating} data-loading={loading || undefined}>
                <WebsiteSeoPanel report={websiteAnalytics.seo} loading={pending && !websiteAnalyticsError} />
                <div className="website-analytics__metrics">
                  <div className="metric-card">
                    <div className="metric-label">Visitors</div>
                    <div className="metric-value">{formatCount(websiteAnalytics.visitors)}</div>
                  </div>
                  <div className="metric-card">
                    <div className="metric-label">Visits</div>
                    <div className="metric-value">{formatCount(websiteAnalytics.visits)}</div>
                  </div>
                  <div className="metric-card">
                    <div className="metric-label">Pageviews</div>
                    <div className="metric-value">{formatCount(websiteAnalytics.pageviews)}</div>
                    <div className="website-metric-detail"><span className="website-metric-number">{loading ? "—" : websiteAnalytics.views_per_visit.toFixed(1)}</span><span>per visit</span></div>
                  </div>
                  <div className="metric-card">
                    <div className="metric-label">Bounce rate</div>
                    <div className="metric-value">{loading ? "—" : `${websiteAnalytics.bounce_rate.toFixed(1)}%`}</div>
                  </div>
                  <div className="metric-card">
                    <div className="metric-label">Submission events</div>
                    <div className="metric-value">{formatCount(websiteAnalytics.conversions)}</div>
                    <div className="website-metric-detail">
                      <span className="website-metric-number">{loading ? "—" : `${websiteAnalytics.conversion_rate.toFixed(1)}%`}</span><span>of visits · not unique leads</span>
                    </div>
                    <div className="website-metric-detail">
                      <span className="website-metric-number">{formatCount(websiteAnalytics.filtered_submissions ?? 0)}</span><span>filtered attempts recorded</span>
                    </div>
                  </div>
                  <div className="metric-card">
                    <div className="metric-label">Avg. visit</div>
                    <div className="metric-value">
                      {loading ? "—" : websiteAnalytics.average_visit_seconds < 60
                        ? `${Math.round(websiteAnalytics.average_visit_seconds)}s`
                        : `${Math.floor(websiteAnalytics.average_visit_seconds / 60)}m ${Math.round(websiteAnalytics.average_visit_seconds % 60)}s`}
                    </div>
                  </div>
                </div>

                <section className="website-traffic-chart">
                  <div className="website-traffic-chart__header">
                    <div>
                      <h3>Traffic trend</h3>
                      <span>Daily pageviews and successful form events</span>
                    </div>
                  </div>
                  <div className="website-traffic-chart__plot">
                    {websiteAnalytics.daily.map((day) => {
                      const maxViews = Math.max(
                        1,
                        ...websiteAnalytics.daily.map((entry) => entry.pageviews),
                      );
                      return (
                        <div
                          className="website-traffic-chart__day"
                          key={day.date}
                          title={`${day.date}: ${day.pageviews} pageviews, ${day.visitors} visitors, ${day.conversions} submissions`}
                        >
                          <div className="website-traffic-chart__bar-track">
                            {day.conversions > 0 && (
                              <span className="website-traffic-chart__conversion">
                                {day.conversions}
                              </span>
                            )}
                            <span
                              className="website-traffic-chart__bar"
                              style={{ height: `${Math.max(3, (day.pageviews / maxViews) * 100)}%` }}
                            />
                          </div>
                          <span className="website-traffic-chart__date">
                            {new Date(`${day.date}T00:00:00`).toLocaleDateString(undefined, {
                              month: "short",
                              day: "numeric",
                            })}
                          </span>
                        </div>
                      );
                    })}
                    {!websiteAnalytics.daily.length && (
                      <div className="website-breakdown__empty">{emptyLabel ?? "No traffic recorded yet"}</div>
                    )}
                  </div>
                </section>

                <div className="website-analytics__breakdowns">
                  <WebsiteConversionTable
                    emptyLabel={emptyLabel}
                    title="Conversion by source"
                    rows={websiteAnalytics.conversions_by_source}
                  />
                  <WebsiteConversionTable
                    emptyLabel={emptyLabel}
                    title="Conversion by landing page"
                    rows={websiteAnalytics.conversions_by_landing_page}
                  />
                  <WebsiteBreakdown emptyLabel={emptyLabel} title="Sources" rows={websiteAnalytics.sources} />
                  <WebsiteBreakdown emptyLabel={emptyLabel} title="Top pages" rows={websiteAnalytics.top_pages} countLabel="Views" />
                  <WebsiteBreakdown emptyLabel={emptyLabel} title="Landing pages" rows={websiteAnalytics.landing_pages} />
                  <WebsiteBreakdown emptyLabel={emptyLabel} title="Goals and events" rows={websiteAnalytics.events} countLabel="Events" />
                  <WebsiteBreakdown emptyLabel={emptyLabel} title="Campaigns" rows={websiteAnalytics.campaigns} />
                  <WebsiteBreakdown emptyLabel={emptyLabel} title="Devices" rows={websiteAnalytics.devices} />
                  <WebsiteBreakdown emptyLabel={emptyLabel} title="Browsers" rows={websiteAnalytics.browsers} />
                  <WebsiteBreakdown emptyLabel={emptyLabel} title="Operating systems" rows={websiteAnalytics.operating_systems} />
                  <WebsiteBreakdown emptyLabel={emptyLabel} title="Countries" rows={websiteAnalytics.countries} />
                </div>
            </div>
          </div>
  );
}
