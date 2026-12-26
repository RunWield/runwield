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
import type { NativePlanSubmissionSession } from "../plan-review-submission/session.ts";

const { definition } = toolRegistry.get("plan_prototype");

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

type PlanPrototypeToolDetails =
    | { planId: string; prototypes: PrototypeListItem[] }
    | SubmitPrototypeResult
    | ReadPrototypeResult
    | { planId: string; prototypeId: string; retired: true };

export function createPlanPrototypeTool(cwd: string, hostedSession?: NativePlanSubmissionSession) {
    return defineTool<typeof definition.parameters, PlanPrototypeToolDetails>({
        ...definition,
        async execute(_callId, input) {
            const project = projects.inspect(cwd);
            if (!project) throw new Error("No saved Project for this folder.");
            const identity = hostedSession?.getManagedMetadata();
            if (identity && identity.projectId !== project.id) {
                throw new Error("The Session belongs to a different Project.");
            }
            const { plans } = openPlanStore(project);
            const writer = hostedSession?.getPlanningWriter?.(project.id, input.planId);

            if (input.action === "list") {
                const items = await plans.listPrototypes(input.planId, {
                    includeRetired: input.includeRetired === true,
                });
                const lines = items.map(
                    (item) =>
                        `${item.prototypeId} (${item.title}) — latest: ${item.latestRevision.revisionId}, revisions: ${item.revisions.length}${item.retiredAt ? " [retired]" : ""}`,
                );
                return {
                    content: [{ type: "text", text: lines.join("\n") || "No prototypes found." }],
                    details: { planId: input.planId, prototypes: items },
                };
            }

            const prototypeId = input.prototypeId?.trim();
            if (!prototypeId) throw new Error(`Action "${input.action}" requires prototypeId.`);

            if (input.action === "submit") {
                if (!input.filePath) throw new Error('Action "submit" requires filePath.');
                if (!input.title) throw new Error('Action "submit" requires title.');
                if (!input.screens) throw new Error('Action "submit" requires screens.');
                if (!input.states) throw new Error('Action "submit" requires states.');
                const html = await readContainedPrototypeFile(cwd, input.filePath);
                const result = await plans.submitPrototype(
                    input.planId,
                    {
                        prototypeId,
                        title: input.title,
                        html,
                        screens: input.screens,
                        states: input.states,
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
                    const list = await plans.listPrototypes(input.planId, { includeRetired: true });
                    const entry = list.find((item) => item.prototypeId === prototypeId);
                    if (!entry) throw new Error(`Prototype "${prototypeId}" not found on Plan "${input.planId}".`);
                    revisionId = entry.latestRevision.revisionId;
                }
                const ref: PrototypeRevisionRef = { planId: input.planId, prototypeId, revisionId };
                const result = await plans.readPrototype(ref, { requestingPlanId: input.planId });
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

            await plans.retirePrototype(input.planId, prototypeId, writer, input.expectedRevision);
            return {
                content: [{ type: "text", text: `Retired prototype "${prototypeId}" on Plan "${input.planId}".` }],
                details: { planId: input.planId, prototypeId, retired: true },
            };
        },
    });
}
