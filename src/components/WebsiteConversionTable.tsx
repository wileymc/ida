import { AdminTable } from "./AdminTable";

export type WebsiteConversionRow = {
  label: string;
  visits: number;
  conversions: number;
  conversion_rate: number;
};

export function WebsiteConversionTable({
  title,
  rows,
  emptyLabel,
}: {
  title: string;
  rows: WebsiteConversionRow[];
  emptyLabel?: string;
}) {
  return (
    <AdminTable
      label={title}
      headings={[title, "Converted / visits", "Rate"]}
      className="admin-report-table"
      emptyState={!rows.length && (emptyLabel ?? "No conversions in this range")}
    >
      {rows.map((row) => (
        <tr key={row.label}>
          <td title={row.label}>{row.label}</td>
          <td>{row.conversions.toLocaleString()} / {row.visits.toLocaleString()}</td>
          <td><strong>{row.conversion_rate.toFixed(1)}%</strong></td>
        </tr>
      ))}
    </AdminTable>
  );
}
