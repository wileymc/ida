import { AdminTable } from "./AdminTable";
export type AppDeployment = {
  id: string;
  name: string;
  customer: string;
  platform: string;
  version?: string | null;
  lastActivityAt?: number | null;
  activityNote?: string;
  usage?: string;
};

function formatActivity(timestamp: number | null | undefined, isLoading: boolean) {
  if (timestamp === undefined) return isLoading ? "Loading…" : "Status unavailable";
  if (timestamp === null) return "No activity received";
  return new Date(timestamp * 1000).toLocaleString();
}

export function AppDeploymentsTable({
  deployments,
  isLoading,
}: {
  deployments: AppDeployment[];
  isLoading: boolean;
}) {
  return (
    <section className="app-deployments" aria-labelledby="app-deployments-title">
      <header className="workspaces-hero">
        <h2 id="app-deployments-title">Customer deployments</h2>
      </header>
      <AdminTable
        label="Customer deployments"
        className="admin-deployments"
        headings={["App", "Customer", "Platform", "Reported version", "Last activity", "Usage"]}
        emptyState={!deployments.length && "No app deployments configured"}
      >
        {deployments.map((deployment) => (
          <tr key={deployment.id}>
            <td><strong>{deployment.name}</strong></td>
            <td>{deployment.customer}</td>
            <td>{deployment.platform}</td>
            <td>{deployment.version ? `v${deployment.version}` : "—"}</td>
            <td>
              {formatActivity(deployment.lastActivityAt, isLoading)}
              {deployment.activityNote && <small>{deployment.activityNote}</small>}
            </td>
            <td>{deployment.usage ?? "—"}</td>
          </tr>
        ))}
      </AdminTable>
    </section>
  );
}
