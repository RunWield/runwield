# Self-Hosted Collaborative Planning

RunWield can share a Plan as an encrypted **Shared Space** so teammates can review and comment on it in a browser
without installing RunWield. You run your own Plan Server, then use `wld plans share`, `pull`, `push`, and `unshare`
with it.

This guide uses placeholder addresses such as `https://plans.example.com`; replace them with your own.

Choose a deployment:

- [OCI container operator guide](../../apps/plan-server/deploy/container/README.md): use Podman or Docker and a persistent SQLite volume.
- [Cloudflare Workers operator guide](../../apps/plan-server/deploy/cloudflare/README.md): use a SQLite-backed Durable Object and Workers Static Assets.

Both options use the same Shared Space API and encrypted browser review. The container serves plain HTTP and binds
to loopback by default. Cloudflare serves HTTPS at the Worker hostname.

Upgrade the Plan Server before creating new shares with `wld`. The updated client uses a random request ID so
you can retry a share after a lost reply and recover its original links. Existing reviewer and maintainer links
continue to work after the upgrade.

## Access and rate limits

The Plan Server has no user accounts or password for creating Shared Spaces. Anyone who can reach
`POST /api/spaces/replay` can attempt to create a share. Keep trusted deployments on a private network or VPN.
For public deployments, use the rate limits in the operator guide for your target. TLS proxies and access controls must
preserve `Authorization: Bearer ...` and keep it out of logs. Use the externally reachable HTTPS origin as the
Plan Server URL.

## Request limits and retention

The Plan Server rejects JSON request bodies larger than `RUNWIELD_REMOTE_MAX_REQUEST_BYTES` with `413`. This protects
both deployment targets. Set a proxy limit no higher than the application limit.

Inactivity retention is optional:

- unset or `0`: Shared Spaces do not expire;
- positive integer: each Shared Space receives an `expiresAt` timestamp that is visible in `wld plans share`,
  `wld plans pull`, and the remote review page;
- new Revisions, comments, resolve/reopen, and close refresh expiry;
- reads and page reloads do not refresh expiry;
- deletion and expiry remove the share, its revisions, comments, and capability hashes. The server retains only the
  random create request ID. A late retry returns a gone response. A deliberate new share receives a fresh ID;
- expired links behave like deleted/not-found remotes, and local Plans stay locked until a maintainer uses
  `wld plans unshare <plan>` recovery.

When retention is enabled on an existing database, rows without expiry receive one full configured retention window at
startup. Disabling retention clears persisted expiry and stops cleanup.

## Configure the CLI Plan Server URL

`planServerUrl` is a non-secret setting containing only the normalized Plan Server base URL. It must not include
`/p/<space-id>`, query parameters, or a `#key=...` fragment.

Project setting example in `.wld/settings.json`:

```jsonc
{
    "planServerUrl": "https://plans.example.com",
}
```

Global setting example in `~/.wld/settings.json`:

```jsonc
{
    "planServerUrl": "http://127.0.0.1:8080",
}
```

To choose a server when first publishing a Plan, pass `--plan-server`:

```bash
wld plans share my-plan --plan-server http://127.0.0.1:8080
```

RunWield saves the server and Shared Space with the Plan. Pull by name or ID and unshare use that saved binding,
even after the default server changes. Pulling a maintainer link uses the server in the link. Pushing a later revision
uses the saved binding too. If you pass `--plan-server` to push, the URL must match the saved server.

## Collaboration workflow

1. Share an active local Plan:

    ```bash
    wld plans share my-plan
    ```

    RunWield encrypts the Plan payload, creates a remote Shared Space, writes non-secret collaboration metadata to the
    Plan Front Matter, stores secrets locally, and prints reviewer and maintainer URLs once. If retention is enabled, the
    command also prints the current expiry.

2. Send reviewer URLs to stakeholders. Reviewers open the browser page, enter a display name, add global or inline
   comments, and resolve/reopen comments as needed. Reviewer URLs can read, comment, resolve, and reopen; they cannot
   pull, push, close, or unshare from the CLI.

3. Pull feedback as a maintainer:

    ```bash
    wld plans pull my-plan
    # or, in another checkout:
    wld plans pull '<maintainer-url>' --to my-plan
    ```

    Pull decrypts the latest Revision and its comments locally, updates or creates a locked local Plan, reports current
    expiry when present, and launches Planner or Architect with decrypted review context for incorporation. Use
    `--to` on the first import to choose the local name. On later pulls, use that name, the Plan ID, or the original
    maintainer link to refresh the same Plan.

4. After accepting the local Plan revision, publish it:

    ```bash
    wld plans push my-plan
    ```

    Push encrypts the current local Plan body as the next remote Revision. The same reviewer link remains valid and can
    switch between Revisions; comments remain scoped to the Revision where they were created.

5. When review is intentionally over and the remote Shared Space should be removed:

    ```bash
    wld plans unshare my-plan
    ```

    Unshare shows the saved server, Shared Space, and revision before deleting the shared copy. It requires
    maintainer access. The Plan Server checks that the approved revision and status still match. Upgrade an older
    Plan Server before running unshare with an updated client. After confirmed removal, the local Plan keeps its
    content and becomes editable, and RunWield removes the matching sharing credentials. `--force` skips the prompt.

## Privacy model

The Plan Server stores ciphertext for semantic content:

- Plan bodies and Plan metadata payloads intended for review.
- Comment bodies.
- Reviewer display names.
- Original/selected text and annotation anchor/context metadata.

Allowed plaintext server metadata is limited to routing and lifecycle data such as Shared Space ids, `planId`, status,
Revision numbers, timestamps, resolved flags, optional `expiresAt`, and capability hashes. Raw content keys, raw bearer
capabilities, maintainer URLs, reviewer URLs, and plaintext comments must not be stored in SQLite, Plan Front Matter,
normal settings, logs, docs, commits, or issue trackers.

Content keys live in the browser URL fragment and local secret stores. The fragment is not sent in HTTP requests. Bearer
capabilities authorize API requests and are stored on the server only as hashes.

Local collaboration secret stores are plaintext JSON files with restrictive file permissions where the platform allows
that. Treat the files and maintainer URLs like passwords.

## Secret storage

Sharing credentials — the content key and the reviewer and maintainer capabilities — are stored per Plan in the
RunWield project directory:

```text
~/.wld/projects/<project-id>/plan-server/<sha256-of-plan-id>.json
```

The file has restrictive permissions. Treat its contents, and the maintainer URL built from them, like passwords.
The share command prints the reviewer and maintainer URLs once. If you lose them, rebuild both URLs from this file:
it stores the server URL, Shared Space id, content key, and both capabilities. No `wld` command reprints them.
Anyone with a maintainer URL can import maintainer capability material and then pull, push, or unshare the Shared
Space.

## Recovery cases

- **Lost local secrets:** re-import them by running `wld plans pull '<maintainer-url>'`. A reviewer URL is not enough
  for maintainer actions.
- **Reviewer-only URL:** can review in the browser but cannot pull, push, or unshare. Ask a maintainer for a maintainer
  URL if you need CLI maintenance access.
- **Deleted or expired remote:** pull/push will report not found or deleted state and leave local Shared Plan Lock
  metadata in place. Run `wld plans unshare <plan>` and confirm the already-deleted cleanup path to clear local
  metadata/secrets.
- **Unavailable Plan Server or 5xx/network failure:** local Plans stay locked because RunWield cannot prove whether the
  remote is safe to detach. Retry when the server is reachable.
- **Wrong capability or wrong Plan Server:** commands fail without local cleanup. Check that you are using a maintainer
  URL and the Plan's stored Plan Server URL.
- **Out-of-band local edits while locked:** RunWield detects body-hash divergence and refuses silent overwrite. Pull or
  resolve recovery explicitly instead of editing remote-canonical Plans directly.
