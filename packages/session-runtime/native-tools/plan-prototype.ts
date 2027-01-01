import { defineTool } from "@earendil-works/pi-coding-agent";
import {
    openPlanStore,
    type PrototypeListItem,
    type PrototypeRevisionRef,
    type ReadPrototypeResult,
    type SubmitPrototypeResult,
} from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { assertContainedPath } from "@runwield/resources/fs";
import { toolRegistry } from "@runwield/tools";
import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ManagedOperationCapability } from "../managed-operation.ts";
import type { NativePlanSubmissionSession } from "../plan-review-submission/session.ts";
import {
    listSessionPrototypes,
    readSessionPrototype,
    readSessionPrototypeForArtifact,
    retireSessionPrototype,
    submitSessionPrototype,
    type ReadSessionPrototypeResult,
    type SessionPrototypeRef,
    type SubmitSessionPrototypeResult,
} from "../session-prototypes.ts";

const { definition } = toolRegistry.get("plan_prototype");

export type PrototypeToolSession = Pick<NativePlanSubmissionSession, "getManagedMetadata"> & {
    getPlanningWriter?: NativePlanSubmissionSession["getPlanningWriter"];
    getManagedOperationCapability?(): Pick<ManagedOperationCapability, "registerArtifact"> | null;
};

async function readContainedPrototypeFile(cwd: string, filePath: string): Promise<string> {
    const trimmed = filePath.trim();
    if (!trimmed) throw new Error("Prototype filePath must not be empty.");
    const root = resolve(cwd);
    const target = resolve(root, trimmed);
    await assertContainedPath(root, target);
    const stats = await lstat(target);
    if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new Error(`Prototype filePath must be a regular file inside the workspace: ${filePath}`);
    }
    return readFile(target, "utf8");
}

type PromotePrototypeResult = SubmitPrototypeResult & { promotedFrom: SessionPrototypeRef };

type PlanPrototypeToolDetails =
    | { planId: string; prototypes: PrototypeListItem[] }
    | { sessionId: string; prototypes: PrototypeListItem[] }
    | SubmitPrototypeResult
    | PromotePrototypeResult
    | SubmitSessionPrototypeResult
    | ReadPrototypeResult
    | ReadSessionPrototypeResult
    | { planId: string; prototypeId: string; retired: true }
    | { sessionId: string; prototypeId: string; retired: true };

export function createPlanPrototypeTool(cwd: string, hostedSession?: PrototypeToolSession, agentName?: string) {
    return defineTool<typeof definition.parameters, PlanPrototypeToolDetails>({
        ...definition,
        async execute(_callId, input) {
            const project = projects.inspect(cwd);
            if (!project) throw new Error("No saved Project for this folder.");
            const identity = hostedSession?.getManagedMetadata();
            if (identity && identity.projectId !== project.id) {
                throw new Error("The Session belongs to a different Project.");
            }
            const planId = input.planId?.trim();

            if (input.action === "promote") {
                if (!planId) throw new Error('Action "promote" requires planId.');
                const prototypeId = input.prototypeId?.trim();
                if (!prototypeId) throw new Error('Action "promote" requires prototypeId.');
                const sourceSessionId = input.sourceSessionId?.trim() || identity?.runwieldSessionId;
                if (!sourceSessionId) {
                    throw new Error('Action "promote" requires an active managed Session or sourceSessionId.');
                }
                const source = await readSessionPrototypeForArtifact(
                    project,
                    sourceSessionId,
                    prototypeId,
                    input.revisionId,
                );
                const targetPrototypeId = input.targetPrototypeId?.trim() || source.item.prototypeId;
                const title = input.title?.trim() || source.revision.title;
                const scope =
                    input.scope ?? (agentName === "planner" || agentName === "architect" ? "technical" : undefined);
                const { plans } = openPlanStore(project);
                const writer = hostedSession?.getPlanningWriter?.(project.id, planId);
                const result = await plans.submitPrototype(
                    planId,
                    {
                        prototypeId: targetPrototypeId,
                        title,
                        html: source.html,
                        ...(scope ? { scope } : {}),
                        screens: source.revision.screens,
                        states: source.revision.states,
                        ...(source.revision.initHook ? { initHook: source.revision.initHook } : {}),
                    },
                    writer,
                    input.expectedRevision,
                );
                const status = result.deduplicated
                    ? "Existing identical Plan prototype revision"
                    : "Promoted prototype revision";
                return {
                    content: [
                        {
                            type: "text",
                            text: `${status}: session:${sourceSessionId}/${source.item.prototypeId}@${source.revision.revisionId} -> ${result.ref.planId}/${result.ref.prototypeId}@${result.ref.revisionId} (${result.revision.title})`,
                        },
                    ],
                    details: {
                        ...result,
                        promotedFrom: {
                            sessionId: sourceSessionId,
                            prototypeId: source.item.prototypeId,
                            revisionId: source.revision.revisionId,
                        },
                    },
                };
            }

            if (!planId) {
                const requestedSourceSessionId = input.sourceSessionId?.trim();
                if (input.action === "list" || input.action === "read") {
                    const sessionId = requestedSourceSessionId || identity?.runwieldSessionId;
                    if (!sessionId) {
                        throw new Error(
                            "Session-scoped plan_prototype requires an active managed Session, sourceSessionId, or planId.",
                        );
                    }
                    if (input.action === "list") {
                        const items = await listSessionPrototypes(project, sessionId, {
                            includeRetired: input.includeRetired === true,
                        });
                        const lines = items.map(
                            (item) =>
                                `${item.prototypeId} (${item.title}) — latest: ${item.latestRevision.revisionId}, revisions: ${item.revisions.length}${item.retiredAt ? " [retired]" : ""}`,
                        );
                        return {
                            content: [{ type: "text", text: lines.join("\n") || "No prototypes found." }],
                            details: { sessionId, prototypes: items },
                        };
                    }
                    const prototypeId = input.prototypeId?.trim();
                    if (!prototypeId) throw new Error('Action "read" requires prototypeId.');
                    let revisionId = input.revisionId?.trim();
                    if (!revisionId) {
                        const list = await listSessionPrototypes(project, sessionId, { includeRetired: true });
                        const entry = list.find((item) => item.prototypeId === prototypeId);
                        if (!entry) throw new Error(`Prototype "${prototypeId}" not found on Session "${sessionId}".`);
                        revisionId = entry.latestRevision.revisionId;
                    }
                    const result = await readSessionPrototype(project, { sessionId, prototypeId, revisionId });
                    return {
                        content: [
                            {
                                type: "text",
                                text: [
                                    `${result.title} (${result.ref.prototypeId}@${result.ref.revisionId})`,
                                    `Digest: ${result.revision.digest}`,
                                    `Screens: ${result.revision.screens.map((s) => `${s.id} (${s.label})`).join(", ") || "none"}`,
                                    `States: ${result.revision.states.map((s) => `${s.id} (${s.label})`).join(", ") || "none"}`,
                                    "",
                                    result.html,
                                ].join("\n"),
                            },
                        ],
                        details: result,
                    };
                }

                const capability = hostedSession?.getManagedOperationCapability?.() ?? null;
                if (!identity || !capability) {
                    throw new Error(
                        "Session-scoped plan_prototype requires an active managed Session, or supply planId.",
                    );
                }
                if (requestedSourceSessionId && requestedSourceSessionId !== identity.runwieldSessionId) {
                    throw new Error(
                        `Action "${input.action}" can only modify prototypes on the active Session (${identity.runwieldSessionId}).`,
                    );
                }
                const sessionId = identity.runwieldSessionId;
                const prototypeId = input.prototypeId?.trim();
                if (!prototypeId) throw new Error(`Action "${input.action}" requires prototypeId.`);
                if (input.action === "submit") {
                    if (!input.filePath) throw new Error('Action "submit" requires filePath.');
                    if (!input.title) throw new Error('Action "submit" requires title.');
                    const html = await readContainedPrototypeFile(cwd, input.filePath);
                    const result = await submitSessionPrototype(project, sessionId, {
                        prototypeId,
                        title: input.title,
                        html,
                        screens: input.screens ?? [],
                        states: input.states ?? [],
                        ...(input.initHook ? { initHook: input.initHook } : {}),
                    });
                    capability.registerArtifact({
                        kind: "prototype",
                        path: `prototypes/${prototypeId}`,
                        title: input.title,
                        registeredBy: agentName?.trim() || "agent",
                    });
                    const status = result.deduplicated ? "Existing identical revision" : "Sealed prototype revision";
                    return {
                        content: [
                            {
                                type: "text",
                                text: `${status}: session:${sessionId}/${result.ref.prototypeId}@${result.ref.revisionId} (${result.revision.title}). The user can open and annotate it from Session Artifacts.`,
                            },
                        ],
                        details: result,
                    };
                }
                await retireSessionPrototype(project, sessionId, prototypeId);
                return {
                    content: [{ type: "text", text: `Retired prototype "${prototypeId}" on Session "${sessionId}".` }],
                    details: { sessionId, prototypeId, retired: true },
                };
            }

            const { plans } = openPlanStore(project);
            const writer = hostedSession?.getPlanningWriter?.(project.id, planId);

            if (input.action === "list") {
                const items = await plans.listPrototypes(planId, {
                    includeRetired: input.includeRetired === true,
                });
                const lines = items.map(
                    (item) =>
                        `${item.prototypeId} (${item.title}) — latest: ${item.latestRevision.revisionId}, revisions: ${item.revisions.length}${item.scope ? ` [${item.scope}]` : ""}${item.retiredAt ? " [retired]" : ""}`,
                );
                return {
                    content: [{ type: "text", text: lines.join("\n") || "No prototypes found." }],
                    details: { planId, prototypes: items },
                };
            }

            const prototypeId = input.prototypeId?.trim();
            if (!prototypeId) throw new Error(`Action "${input.action}" requires prototypeId.`);

            if (input.action === "submit") {
                if (!input.filePath) throw new Error('Action "submit" requires filePath.');
                if (!input.title) throw new Error('Action "submit" requires title.');
                const html = await readContainedPrototypeFile(cwd, input.filePath);
                const scope =
                    input.scope ?? (agentName === "planner" || agentName === "architect" ? "technical" : undefined);
                const result = await plans.submitPrototype(
                    planId,
                    {
                        prototypeId,
                        title: input.title,
                        html,
                        ...(scope ? { scope } : {}),
                        screens: input.screens ?? [],
                        states: input.states ?? [],
                        ...(input.initHook ? { initHook: input.initHook } : {}),
                    },
                    writer,
                    input.expectedRevision,
                );
                const status = result.deduplicated ? "Existing identical revision" : "Sealed prototype revision";
                return {
                    content: [
                        {
                            type: "text",
                            text: `${status}: ${result.ref.planId}/${result.ref.prototypeId}@${result.ref.revisionId} (${result.revision.title})`,
                        },
                    ],
                    details: result,
                };
            }

            if (input.action === "read") {
                let revisionId = input.revisionId?.trim();
                if (!revisionId) {
                    const list = await plans.listPrototypes(planId, { includeRetired: true });
                    const entry = list.find((item) => item.prototypeId === prototypeId);
                    if (!entry) throw new Error(`Prototype "${prototypeId}" not found on Plan "${planId}".`);
                    revisionId = entry.latestRevision.revisionId;
                }
                const ref: PrototypeRevisionRef = { planId, prototypeId, revisionId };
                const result = await plans.readPrototype(ref, { requestingPlanId: planId });
                return {
                    content: [
                        {
                            type: "text",
                            text: [
                                `${result.title} (${result.ref.prototypeId}@${result.ref.revisionId})`,
                                `Digest: ${result.revision.digest}`,
                                `Screens: ${result.revision.screens.map((s) => `${s.id} (${s.label})`).join(", ") || "none"}`,
                                `States: ${result.revision.states.map((s) => `${s.id} (${s.label})`).join(", ") || "none"}`,
                                "",
                                result.html,
                            ].join("\n"),
                        },
                    ],
                    details: result,
                };
            }

            await plans.retirePrototype(planId, prototypeId, writer, input.expectedRevision);
            return {
                content: [{ type: "text", text: `Retired prototype "${prototypeId}" on Plan "${planId}".` }],
                details: { planId, prototypeId, retired: true },
            };
        },
    });
}
