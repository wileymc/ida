# Security

## Report privately

Use the repository’s private vulnerability reporting feature where enabled. Otherwise contact the distributor through its private support channel. For a self-hosted installation, contact the operator. Include the affected version, impact and a minimal example with synthetic data. Keep credentials, customer content and personal data out of public issues, logs and screenshots.

## Deployment checklist

- Use separate web and installed-app OAuth clients. Keep server credentials out of frontend variables and desktop builds. Treat every bundled value as public.
- Use dedicated, least-privilege credentials for each environment. Revoke exposed credentials at the provider, inspect usage and replace the values everywhere. Deleting a file cannot revoke a credential.
- Review tenant access, domain joins, storage policies, web origins and administrative grants. Restrict network access to the database. Use TLS for remote traffic, independent backups and a tested recovery process.
- Review every external integration, destination and retention policy before processing real workspace content. Obtain consent before recording. Treat database files, transcripts, OAuth sessions and local development state as sensitive.
- Distribute only reviewed source and reproducible build inputs. Keep support exports, local configuration and customer material outside the project. The static asset list is in `vite.public.ts`.
- Require branch review and commit-pinned automation on the publishing host. Enable private vulnerability reporting, secret scanning and push protection before accepting contributions. Use isolated build jobs and keep signing keys out of pull requests.
