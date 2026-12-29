# Run the Plan Server on Cloudflare Workers

The Worker serves the browser review page from Workers Static Assets. One SQLite-backed Durable Object named
`default` stores Shared Spaces. The CLI and browser use the same API as the container deployment. The content key stays
in the review link's fragment; the Worker receives ciphertext and bearer-authenticated API requests.

## Prerequisites and build

Install the Bun version in the repository's `.bun-version` and a [Wrangler-supported Node.js version](https://developers.cloudflare.com/workers/wrangler/install-and-update/).
Install the root dependencies, then install the separate Worker toolchain:

```sh
bun run install:locked
cd apps/plan-server/deploy/cloudflare
bun install --frozen-lockfile
bun run build
bun run typecheck
bun run deploy:dry-run
bun run check:local
```

`check:local` starts local workerd with disposable storage, exercises the encrypted API and static assets, and stops
workerd. For manual checks, use `bun run dev` and use the printed loopback URL as the Plan Server URL.

## Deploy and configure

Use an authorized Cloudflare account with Workers enabled. From this directory, authenticate with `bun run wrangler login`,
then run `bun run deploy`. The deployed HTTPS origin is `https://plans.runwield.dev` (custom domain route in
`wrangler.jsonc`; the `workers.dev` URL is disabled while this route exists). Use it as the `planServerUrl` value. Check `/healthz` and `/readyz`
before sharing a Plan. A freshly deployed custom domain or `workers.dev` URL can return Cloudflare error 1042 for up
to two minutes while it propagates; wait and retry before treating a failed health check as a deployment problem.
Keep the Worker name, Durable Object class, and binding stable across upgrades.

| Variable in `wrangler.jsonc`        | Default   | Purpose                                                                       |
| ----------------------------------- | --------- | ----------------------------------------------------------------------------- |
| `RUNWIELD_REMOTE_MAX_REQUEST_BYTES` | `5242880` | Maximum JSON request size. Keep the limit below the SQLite row limit.         |
| `RUNWIELD_REMOTE_RETENTION_DAYS`    | `0`       | Set a positive number of days to delete inactive shares. `0` disables expiry. |

Writes refresh expiry. Reads do not. The Durable Object sets one alarm for the earliest expiry and clears the alarm
when no shares need cleanup.

Workers Free supports SQLite-backed Durable Objects with daily request and SQLite row quotas and lower storage limits.
Workers Paid has higher limits and usage-based charges. Check [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
and [pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) before choosing a plan. All shares
on this deployment use one Durable Object and share its database size and throughput limits.

## Control access and abuse

Anyone who can reach `POST /api/spaces/replay` can attempt to create a share. On a public hostname, configure a
[Cloudflare WAF rate-limit rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) for that method and path.
Make sure requests cannot bypass the rule through another hostname such as `workers.dev`. Monitor request volume and
database usage. If you use Cloudflare Access, keep its credentials separate and preserve the original
`Authorization: Bearer ...` header. Test both the CLI and browser through Access; neither should send its Shared Space
capability as an Access credential. Do not record bearer headers or share links in logs.

## Backup and recover

Use the separate [Cloudflare CLI export command](https://developers.cloudflare.com/durable-objects/observability/export-database/)
with the worker, class, and object name:

```sh
cf durable-objects export --worker runwield-plan-server --class PlanServerDurableObject --name default --output plan-server.sqlite
sqlite3 -readonly plan-server.sqlite 'PRAGMA integrity_check;'
```

Check that the export is complete and that SQLite prints `ok`. Cold storage can lag recent writes. Store exports with
restricted access. Cloudflare does not provide a file import for this export. For a restore, use the documented
[30-day point-in-time recovery API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api)
with the authorized Durable Object operator. A Worker code rollback does not roll back SQLite. Check schema compatibility
before reverting code, and confirm recovery with `/readyz` and a known reviewer link.
