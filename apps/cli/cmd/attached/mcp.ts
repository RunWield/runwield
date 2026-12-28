import { realpathSync } from "node:fs";
import { readFile as fsReadFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio";
import {
    type CallToolResult,
    CallToolRequestSchema,
    ErrorCode,
    ListToolsRequestSchema,
    McpError,
} from "@modelcontextprotocol/sdk/types";
import { readStatus, runAttachedOperation } from "@runwield/connect";
import { ensureReviewHosted, stopHostedAttachedReviews } from "./review-host.ts";
import { ATTACHED_OPERATIONS } from "@runwield/workflow/attached-operations";
import { isBlockingCompatibility } from "@runwield/connect/compatibility";
import { actionId, compactResult, compactStatus } from "./presentation.ts";
import process from "node:process";
import type { AttachedHostId } from "@runwield/connect/hosts";

const mcpClientNames: Record<AttachedHostId, readonly string[]> = {
    "claude-code": ["claude-code"],
    // Observed in the Codex CLI initialize request.
    codex: ["codex-mcp-client"],
    // Observed in the Antigravity CLI (agy 1.5.12) initialize request.
    antigravity: ["antigravity-client"],
};

function attachedMcpHost(adapter: AttachedHostId, clientName: string | undefined): string {
    return clientName && mcpClientNames[adapter].includes(clientName) ? adapter : "unsupported-client";
}

export interface AttachedAdapterManifest {
    version: string;
    adapterContract: number;
}

/**
 * @module attached/mcp
 * MCP stdio carrier for the Attached Workflow Coordinator, used by RunWield Connect for
 * external hosts. One tool per coordinator operation; framing only, no workflow rules.
 */

const MAX_STATUS_WAIT_MS = 30_000;
const STATUS_POLL_INTERVAL_MS = 200;
const DEFAULT_PROGRESS_INTERVAL_MS = 30_000;

function resolveProgressIntervalMs(): number {
    const raw = process.env["RUNWIELD_ATTACHED_MCP_PROGRESS_INTERVAL_MS"];
    if (!raw) return DEFAULT_PROGRESS_INTERVAL_MS;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_PROGRESS_INTERVAL_MS;
}

/** Serve coordinator operations over stdio until the host disconnects or signals shutdown. */
export async function runAttachedMcpServer(
    projectRoot: string,
    version: string,
    hostId: AttachedHostId,
    bundled: AttachedAdapterManifest,
): Promise<void> {
    // Codex's native plugin transport has no plugin-root interpolation. Its installed
    // launch arguments carry package metadata; Claude supplies its resolved manifest path.
    const pluginRoot = hostId === "claude-code" ? process.env["RUNWIELD_ATTACHED_PLUGIN_ROOT"] : undefined;
    const manifest = pluginRoot
        ? JSON.parse(await fsReadFile(`${pluginRoot}/.claude-plugin/plugin.json`, "utf8"))
        : bundled;
    if (typeof manifest.version !== "string" || !manifest.version.trim()) {
        throw new Error("RunWield plugin manifest must provide a version.");
    }
    const adapterVersion: string = manifest.version;
    let contract = { adapterContract: bundled.adapterContract };
    if (pluginRoot) {
        try {
            contract = JSON.parse(await fsReadFile(`${pluginRoot}/runwield-adapter.json`, "utf8"));
        } catch (error) {
            if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
            // Plugins published before the adapter descriptor use the pre-contract format.
            contract = { adapterContract: 0 };
        }
    }
    const adapterContract: number = contract.adapterContract;
    let closing = false;
    const shutdown = new AbortController();
    const inFlight = new Set<Promise<CallToolResult>>();
    const server = new Server({ name: "runwield-attached", version }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [
            ...ATTACHED_OPERATIONS.map(({ name, description, inputSchema }) => ({
                name,
                description:
                    name === "status"
                        ? "Read compact workflow state by default. Use inspectOnly:true to identify saved work without advancing it or opening review. Otherwise timeoutMs and waitForRevision wait for browser decisions or pending Sequence status. Fetch role instructions with get_instructions."
                        : description,
                inputSchema: {
                    ...inputSchema,
                    required: inputSchema.required.filter((field) => field !== "evidence"),
                    properties: {
                        ...Object.fromEntries(
                            Object.entries(inputSchema.properties).filter(([field]) => field !== "evidence"),
                        ),
                        ...(name === "status" && {
                            waitForRevision: { type: "integer", minimum: 0 },
                            timeoutMs: { type: "integer", minimum: 0, maximum: MAX_STATUS_WAIT_MS },
                        }),
                    },
                    type: "object" as const,
                },
            })),
        ],
    }));
    const normalizePath = (value: string): string => {
        try {
            return realpathSync(value);
        } catch {
            return resolvePath(value);
        }
    };
    const resolveProjectRoot = async (): Promise<string> => {
        if (hostId !== "antigravity" || !server.getClientCapabilities()?.roots) return projectRoot;
        try {
            const { roots } = await server.listRoots();
            const localRoots: string[] = [];
            for (const entry of roots) {
                if (!entry.uri.startsWith("file://")) continue;
                try {
                    localRoots.push(fileURLToPath(entry.uri));
                } catch {
                    // Skip non-local or malformed file:// URIs instead of discarding later valid roots.
                }
            }
            if (localRoots.length === 0) return projectRoot;
            const current = normalizePath(projectRoot);
            return localRoots.some((root) => normalizePath(root) === current) ? projectRoot : localRoots[0];
        } catch {
            return projectRoot;
        }
    };
    server.setRequestHandler(CallToolRequestSchema, (request) => {
        const task = (async () => {
            const operation = ATTACHED_OPERATIONS.find((entry) => entry.name === request.params.name);
            if (!operation) throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${request.params.name}`);
            const client = server.getClientVersion();
            const effectiveProjectRoot = await resolveProjectRoot();
            const requestArguments = request.params.arguments ?? {};
            const waitForRevision = operation.name === "status" ? requestArguments.waitForRevision : undefined;
            const timeoutMs = operation.name === "status" ? requestArguments.timeoutMs : undefined;
            if (
                (waitForRevision !== undefined &&
                    (typeof waitForRevision !== "number" ||
                        !Number.isSafeInteger(waitForRevision) ||
                        waitForRevision < 0)) ||
                (timeoutMs !== undefined &&
                    (typeof timeoutMs !== "number" ||
                        !Number.isSafeInteger(timeoutMs) ||
                        timeoutMs < 0 ||
                        timeoutMs > MAX_STATUS_WAIT_MS))
            ) {
                throw new McpError(
                    ErrorCode.InvalidParams,
                    `Use waitForRevision >= 0 and timeoutMs between 0 and ${MAX_STATUS_WAIT_MS}.`,
                );
            }
            if (typeof timeoutMs === "number" && timeoutMs > 0 && typeof waitForRevision !== "number") {
                throw new McpError(ErrorCode.InvalidParams, "timeoutMs requires waitForRevision.");
            }
            const statusArguments =
                operation.name === "status"
                    ? Object.fromEntries(
                          Object.entries(requestArguments).filter(
                              ([key]) => !["summaryOnly", "waitForRevision", "timeoutMs"].includes(key),
                          ),
                      )
                    : requestArguments;
            const argumentsWithEvidence = {
                ...statusArguments,
                evidence: {
                    host: attachedMcpHost(hostId, client?.name),
                    hostVersion: client?.version ?? "not-reported",
                    adapterVersion,
                    adapterContract,
                },
            };
            const inputText = JSON.stringify(argumentsWithEvidence);
            const inspection = operation.name === "status" && statusArguments.inspectOnly === true;
            const progressToken = request.params._meta?.progressToken;
            let progress = 0;
            const progressIntervalMs = resolveProgressIntervalMs();
            const timer = setInterval(() => {
                if (closing) return;
                const message =
                    "RunWield Core validation is still running. Waiting for the current check; no host action is needed.";
                const notification =
                    progressToken !== undefined
                        ? server.notification({
                              method: "notifications/progress",
                              params: { progressToken, progress: ++progress, message },
                          })
                        : server.sendLoggingMessage({ level: "info", logger: "runwield", data: message });
                void notification.catch(() => {});
            }, progressIntervalMs);
            let coordinated;
            try {
                coordinated = await runAttachedOperation(operation.name, effectiveProjectRoot, inputText, {
                    signal: shutdown.signal,
                });
            } finally {
                clearInterval(timer);
            }
            const blocked =
                coordinated.ok && "compatibility" in coordinated && coordinated.compatibility
                    ? isBlockingCompatibility(coordinated.compatibility)
                    : false;
            const waitAction = coordinated.workflow?.nextAction;
            if (
                operation.name === "status" &&
                !inspection &&
                coordinated.ok &&
                !blocked &&
                typeof timeoutMs === "number" &&
                timeoutMs > 0 &&
                typeof waitForRevision === "number" &&
                coordinated.workflow &&
                coordinated.workflow.revision === waitForRevision &&
                (waitAction?.kind === "review" ||
                    waitAction?.kind === "code_review" ||
                    (waitAction?.kind === "validation_recovery" && waitAction.retryWith === "status"))
            ) {
                const workflowId = coordinated.workflow.workflowId;
                const expectedActionId = actionId(coordinated.workflow.nextAction, coordinated.workflow);
                const deadline = Date.now() + timeoutMs;
                while (!closing && Date.now() < deadline) {
                    await new Promise((resolve) =>
                        setTimeout(resolve, Math.min(STATUS_POLL_INTERVAL_MS, deadline - Date.now())),
                    );
                    const latest = await readStatus(
                        {
                            projectRoot: effectiveProjectRoot,
                            workflowId,
                            evidence: argumentsWithEvidence.evidence,
                        },
                        { signal: shutdown.signal },
                    );
                    const latestActionId = latest.workflow
                        ? actionId(latest.workflow.nextAction, latest.workflow)
                        : null;
                    coordinated = latest;
                    if (
                        !latest.workflow ||
                        latest.workflow.nextAction.kind !== waitAction.kind ||
                        latest.workflow.revision !== waitForRevision ||
                        latestActionId !== expectedActionId
                    ) {
                        break;
                    }
                }
            }
            const canHost = !closing && !blocked && !inspection && coordinated.operation !== "plan_written";
            const hostedReview =
                canHost && coordinated.workflow
                    ? await ensureReviewHosted(
                          effectiveProjectRoot,
                          coordinated.workflow,
                          undefined,
                          coordinated.ok ? coordinated.reviewReply : undefined,
                          hostId,
                      )
                    : null;
            const refreshed =
                canHost && coordinated.workflow?.review?.status === "pending"
                    ? await readStatus(
                          {
                              projectRoot: effectiveProjectRoot,
                              workflowId: coordinated.workflow.workflowId,
                              evidence: argumentsWithEvidence.evidence,
                          },
                          { signal: shutdown.signal },
                      )
                    : null;
            const review = refreshed?.workflow && refreshed.workflow.nextAction.kind !== "review" ? null : hostedReview;
            const current = coordinated.workflow
                ? {
                      ...coordinated,
                      ...(refreshed?.workflow && { workflow: refreshed.workflow }),
                      ...(review && { review }),
                  }
                : coordinated;
            const result = operation.name === "status" ? compactStatus(current, review) : compactResult(current);
            return {
                content: [{ type: "text" as const, text: JSON.stringify(result) }],
                structuredContent: result,
                isError: !result.ok,
            };
        })();
        inFlight.add(task);
        void task.then(
            () => inFlight.delete(task),
            () => inFlight.delete(task),
        );
        return task;
    });

    const transport = new StdioServerTransport();
    const closed = new Promise<void>((resolve) => {
        transport.onclose = () => {
            closing = true;
            resolve();
        };
    });
    // Hosts may close stdin or signal only this process while Core owns detached CI.
    // Both must reach cancellation and drain before the CLI can exit.
    const closeFromHost = () => {
        if (closing) return;
        closing = true;
        shutdown.abort();
        void transport.close();
    };
    process.stdin.once("end", closeFromHost);
    process.on("SIGTERM", closeFromHost);
    process.on("SIGINT", closeFromHost);
    try {
        await server.connect(transport);
        await closed;
    } finally {
        process.stdin.off("end", closeFromHost);
        closing = true;
        shutdown.abort();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await stopHostedAttachedReviews();
            await Promise.race([
                Promise.allSettled([...inFlight]),
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, 10_000);
                }),
            ]);
        } finally {
            clearTimeout(timer);
            process.off("SIGTERM", closeFromHost);
            process.off("SIGINT", closeFromHost);
        }
    }
}
