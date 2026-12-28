# Run the Plan Server in a container

Use a persistent local volume for SQLite. The service runs as a nonroot user with a read-only application directory.
Compose drops Linux capabilities and binds the service to host loopback by default.

## Prerequisites and startup

Install Podman with a Compose provider, or Docker with Docker Compose. Install `sqlite3` for backup checks.
From the repository root:

```sh
sh scripts/plan-server-container.sh compose up -d --build
curl --fail http://127.0.0.1:8080/healthz
curl --fail http://127.0.0.1:8080/readyz
```

Set `RUNWIELD_CONTAINER_ENGINE=docker` to use Docker instead of Podman. The script reads the Bun pin from `.bun-version`.
`/readyz` checks database access. Keep `/data` mounted on a writable volume owned by the container user. Do not mount
credentials or local project directories into the service.

| Variable                            | Default                               | Purpose                                                                        |
| ----------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------ |
| `RUNWIELD_REMOTE_HOST`              | `0.0.0.0`                             | Listen address inside the container.                                           |
| `RUNWIELD_REMOTE_PORT`              | `8080`                                | HTTP port inside the container.                                                |
| `RUNWIELD_REMOTE_DB_PATH`           | `/data/runwield-shared-spaces.sqlite` | Database path. The legacy alias is `RUNWIELD_WORKSPACE_REMOTE_DB_PATH`.        |
| `RUNWIELD_REMOTE_MAX_REQUEST_BYTES` | `5242880`                             | Maximum JSON request size.                                                     |
| `RUNWIELD_REMOTE_RETENTION_DAYS`    | unset or `0`                          | Inactivity retention. Set a positive number of days to delete inactive shares. |

Set service variables in the Compose configuration. Writes refresh expiry; reads do not. See the
[collaboration guide](../../../../docs/user-documentation/collaboration.md#request-limits-rate-limits-and-retention)
for the effect on existing shares and local Plans.

## Reverse proxy and access

Keep the loopback binding and use a private network or a reverse proxy that terminates public TLS. Use the
[Nginx example](./runwield-plan-server.nginx.conf) to rate-limit `POST /api/spaces/replay` more strictly than review
traffic. Anyone who can reach this endpoint can attempt to create a share. Set `client_max_body_size` no higher than the
Plan Server's limit. Preserve `Authorization: Bearer ...` and keep it out of logs. HTTP Basic Auth can consume the same
header; use a VPN, mTLS, IP allow-list, or cookie-based SSO if you need a separate access control.

## Backup, restore, and upgrades

Stop the service before copying the whole volume. Preserve ownership and include any WAL and SHM files that remain.
For Podman, find the actual volume name with `podman volume ls` (Compose can prefix the name with its project name).
Use `podman volume export <volume> --output <backup.tar>` and extract a copy to check it. Run
`sqlite3 <copied-database> 'PRAGMA integrity_check;'`; the result must be exactly `ok`.

To restore, stop the service, keep the current volume, and restore a checked backup to a separate empty volume. For
Podman, use `podman volume create <restored-volume>` and `podman volume import <restored-volume> <backup.tar>`, then
point the Compose service at the restored volume. Check the restored database with `PRAGMA integrity_check;` before
starting the service. Check `/readyz` and open a known reviewer link. Keep SQLite off shared network filesystems and
never run two servers against one file.

Take and check a cold backup before each upgrade. Migrations run forward only. To roll back to an older image, restore
a database from before the upgrade. Do not start the older image against a newer schema.
