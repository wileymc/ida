# Self-hosting IDA

Use a dedicated PostgreSQL 17 instance for each environment. Keep deployment credentials, DNS, signing identities and infrastructure automation in a separate, access-controlled location. This repository runs source checks and builds. It has no production deployment credentials or automatic release job.

## Prepare the database

On a new isolated instance, run these statements in `psql` as a database administrator. The workspace role is cluster-wide. Do not reuse an existing role with that name without checking its membership and privileges.

```sql
CREATE ROLE ida_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE ida_workspace_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
GRANT ida_workspace_runtime TO ida_owner WITH ADMIN OPTION;
CREATE DATABASE ida_community OWNER ida_owner;
```

Use `\password ida_owner` at the interactive prompt or use your database provider’s secret manager. The application connects as the database owner. Its migration grants the workspace role to the current user. Workspace requests switch to this role to apply row-level security. The application never needs a cluster administrator password.

Set `DATABASE_URL` through the service manager. For a remote database use a protected network with authenticated, encrypted transport. Test the actual connection security of your deployment. Do not expose PostgreSQL to the internet.

## Build and run

1. Check out a reviewed commit and build with `bun install --frozen-lockfile`, `bun run build:web` and `cargo build --release --locked --manifest-path server/Cargo.toml`. The browser output is in `dist/webapp`. The server binary is `server/target/release/ida-server` with the default Cargo configuration.
2. Install the server under an unprivileged service account in an isolated working directory. Keep environment files and static content out of its parent directory. Start with one server instance. Realtime delivery across multiple server processes needs additional coordination.
3. Supply the server variables in [the example](../server/.env.example) at runtime. Set `ENVIRONMENT=production`, set `WEBAPP_URL` and `PUBLIC_URL` to your own HTTPS origins and register the exact `/api/auth/callback` URL with your OAuth provider. Leave development and test variables unset. Keep the server session and integration keys stable across releases. Keep the integration encryption key backed up separately from the database.
4. Use a same-origin reverse proxy for `/api/`, including WebSocket upgrades on `/api/realtime/ws`. The [nginx template](../server/nginx.webapp.conf.template) expects a trusted `API_ORIGIN` without a trailing slash. Substitute only that variable, preserve the nginx variables, provide the system CA bundle and terminate HTTPS at the edge. Use loopback for a local backend or verified HTTPS for a remote backend. Keep raw queries, cookies and authorization headers out of logs, including at the outer proxy.
5. Check the API service’s `/health` and the web shell separately. Verify signed-out requests to admin analytics return 401, ordinary members receive 403 and only authorized administrators see metrics. Confirm that Google sign-in, sign-out, workspace isolation, sync, reconnect and media access work with test users. Review the permissions and billing of every enabled provider before real users join.

## Changes and recovery

Pin a reviewed Git commit in private deployment automation. Build once, record immutable artifact digests and test in a separate environment using synthetic accounts. Never execute untrusted pull request code with deployment credentials.

Before an upgrade, preserve the running server and web digests, OAuth settings, stable encryption keys, object storage and a consistent PostgreSQL backup. Restore the backup into a disposable database first. Startup performs migrations and background work. Never start a trial deployment against the live database. Test forward and backward compatibility on the restored copy, including sign-in, access boundaries and data round trips.

Cut over only after validating the candidate. Keep a single writer during any database move. For a compatible schema, revert to the previous trusted artifacts if checks fail. For an incompatible schema, stop writes, retain a snapshot of the failed state and reconcile newer writes before any database recovery. Avoid restoring an old backup over live changes. Community desktop builds have a separate application identity and use manual updates.
