# Session MCP admission

Session Runtime owns the trusted stdio configuration and the authenticated laptop relay. Native hosts use
[`@runwield/session-runtime/mcp/host`](../../../packages/session-runtime/mcp/host.ts). The
[Pi-AI MCP entry](../../../packages/pi-ai/mcp.ts) owns protocol connections, tool installation, live definitions,
status, and reconnect through Pi. The MCP integration remains Session-owned across root Agent changes. Delegated and
isolated Agents retain their existing tool ceilings.

## Host interface

| Operation                      | Input                                                                                                                                                                                      | Result                                                                                                                                                                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveMcpConfig`             | `cwd` identifies the Session's execution directory. Optional `requestServers` carry the Session's validated stdio definitions.                                                             | `servers` contains the effective definitions. `warnings` contains redacted admission diagnostics. Optional `createTransport(name)` opens a fresh relay for an admitted laptop name. Returning `undefined` for other names lets Pi use stdio on the executing machine. |
| `configureRemoteMcpConnection` | A `RemoteMcpConnection` carries the forwarded loopback `port` and the SSH control bearer `credential`. The remote host attaches it after the authenticated handshake and mount activation. | An asynchronous disposer revokes the selection and awaits that connection's transports. Each selection remains bound to its original connection even if the process later attaches another one.                                                                       |
| `LaptopMcpBridge.handle`       | The native laptop control service passes the HTTP request and an admission check tied to that authenticated, ready connection.                                                             | Handles the existing `/mcp/config` query and `/mcp/transport` lifetime operations. It rechecks admission after asynchronous reads and before starting a process.                                                                                                      |
| `LaptopMcpBridge.close`        | The native laptop control service revokes the connection.                                                                                                                                  | Closes that connection's transports and awaits its owned processes.                                                                                                                                                                                                   |

A `McpRequestServer` has a merge `name`, executable `command`, ordered `args`, and child environment overrides
in `env`. The calling protocol validates the input before passing it to the Session. An `AdmittedMcpServer` also records
its `source` layer (`global`, `project`, or `request`) and, under managed SSH, the `location` used for placement and
status (`laptop` or `remote`). A `McpWarning` carries the `source` layer, check `stage`, and redacted `message`, with
an optional local `filePath` or conflicting request `serverName`.

## Admission and placement

1. On the executing machine, ordinary Sessions read personal `~/.wld/mcp.json`. A managed SSH Session reads enabled
   personal names through its authenticated control connection. Laptop configuration responses retain the existing
   empty stdio placeholders and generic warnings. Executable paths, arguments, environment, and config paths stay on
   the laptop. The laptop withholds the catalog if admission ends while it reads the personal file. Either a failed
   authenticated read or a catalog arriving after connection disposal fails the resolution. Later resolution reads
   the current laptop catalog.
2. Project config comes from the primary checkout's `.wld/mcp.json`, including when the Session runs in a linked
   worktree. It must be a regular, non-symlink file, have owner-only permissions on POSIX, be absent from the Git index,
   and be ignored. Windows mode bits do not represent ACLs. Failure to verify the Git index or ignore rule skips the
   file. Safe entries replace complete personal definitions by name, and disabled entries remove the name.
3. Session requests add definitions after the file layers. An existing name wins and produces a merge warning. The
   host assigns source and placement. The laptop relay re-reads enabled personal configuration by name at each
   transport open and starts those processes in laptop home. Local project and request commands use the Session cwd.

[Core requirements](../../prd/runwield-core-prd.md#agent-and-skill-customization) ·
[ACP validation](../../prd/runwield-acp-protocol-prd.md#advertised-acp-conformance) ·
[Pi ownership](../../adr/018-pi-owned-mcp-integration.md)
