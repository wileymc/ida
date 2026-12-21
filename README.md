# IDA Community

IDA is a self-hosted workspace for meetings, notes, tasks and account history. This source tree includes the web interface, the Tauri desktop client, a PostgreSQL sync server, the CLI and their shared libraries.

## Run locally

Use Bun 1.3.6, the Rust toolchain in `rust-toolchain.toml`, OpenSSL development libraries, Python 3 and PostgreSQL 17. Desktop development also needs the native prerequisites for Tauri 2 on your platform. The desktop client has macOS-specific features.

1. Run `bun install --frozen-lockfile` from the repository root.
2. Follow the [database setup](docs/DEPLOYMENT.md) to prepare an isolated PostgreSQL instance, a dedicated database owner and the workspace role. Startup runs migrations.
3. Copy `server/.env.example` to `server/.env` and restrict the file with `chmod 600 server/.env`. Set `DATABASE_URL` to your own connection string. Use an isolated development database.
4. Create a Google web OAuth client and register `http://localhost:3000/api/auth/callback`. Set the three `OAUTH2_` entries in the server file. The web app requires its own sign-in configuration. Use only test accounts during development.
5. Run `bun run dev:web` and open `http://localhost:5173`. The API listens on loopback at port 3000. For a separate deployment, configure the web origin and public API URL, provide HTTPS and reverse proxy the API and WebSocket routes. Set `ENVIRONMENT=production` and configure `BIND_HOST` explicitly if needed.

For desktop development, stop the dev server started above, then export `DESKTOP_OAUTH2_CLIENT_ID` for a separate installed-app Google OAuth client. If the provider requires an installed-app secret parameter, supply `DESKTOP_OAUTH2_CLIENT_SECRET` to the running process. Run `bun run tauri:dev`. The root example lists supported variables. Build web assets with `bun run build:web` and the desktop frontend with `bun run build`. Community builds use manual updates. Distributors are responsible for their own signing keys, application identifiers, release channels and deep links.

## Optional features

Configure speech, language models, enrichment, billing, object storage, mail and calendar synchronization separately. Enabling an integration can share workspace content with the selected provider. Background mail and integration credentials require a stable random 32-byte key encoded in base64 in `INTEGRATION_CREDENTIALS_KEY`. Keep this key in a secret manager and plan recovery before enabling those features. Enable domain lookups only with consent. Community defaults to cached logos only. In Settings → Appearance, enable **Look up account logos** to request missing logos from Google’s favicon service. This sends website domains and requested icon sizes to Google. The preference is saved on this device. Turning it off keeps cached logos visible.

For self-hosted web apps, enable the same-origin logo proxy with `ENABLE_FAVICON_PROXY=true` on the server. This is separate from email logos. On desktop, setting `ENABLE_REMOTE_FAVICONS=false` in the running app’s environment blocks new native downloads. Distributors can set the initial preference at build time with `VITE_ENABLE_REMOTE_FAVICONS=true`.

See the [CLI and API guide](docs/PUBLIC_API.md) and [OpenAPI document](artifacts/ida-openapi.json).

## Verify a change

Run `bun test`, `cargo test --manifest-path server/Cargo.toml --lib --locked` and `cargo test --manifest-path src-tauri/Cargo.toml --lib --locked`. Integration tests that require a disposable database are opt-in. Set `IDA_TEST_DATABASE_URL` only for a fresh, isolated test instance. Some tests also require an ephemeral integration key and the compiled CLI. Run those tests serially. Never target an existing workspace.

Stage reviewed files and run `bun run verify:distribution`. The check reads the Git index. Review the final archive and test fresh builds before release. See [security](SECURITY.md) and [third-party notices](THIRD_PARTY.md).

The project is distributed under the [MIT License](LICENSE).
