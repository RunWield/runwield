import { checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { seedPlan } from "./plan-state-fixture.ts";
import {
    createPlanReviewSubmission,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
} from "@runwield/plans/retained-plan-review";
import fs from "node:fs/promises";
import { join } from "node:path";
import { assertEquals, assertExists } from "../../../assertions.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { HostedSession } from "@runwield/session-runtime/host";
import { defineCommittedGitFixture } from "../../../git-test-fixture.ts";
import { projects } from "@runwield/projects";
import { createPlanWrittenTool } from "@runwield/session-runtime/host/plan-submission";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

export const sequenceReviewFixture = defineCommittedGitFixture({ ".gitignore": ".wld/\n" });
export type SequenceHostedManager = NonNullable<ConstructorParameters<typeof HostedSession>[0]["sessionManager"]>;

export async function setupSequenceReview(root?: string) {
    const cwd = root || (await sequenceReviewFixture.checkout());
    await seedPlan(cwd, "sequence", "# Search improvements\n\n## Context\n\nIndex then search.", {
        classification: "PROJECT",
        type: "sequence",
        status: "draft",
        affectedPaths: [],
    });
    for (const [index, name] of ["index", "search"].entries()) {
        await seedPlan(cwd, `sequence/${name}`, `# ${name}\n\n## Context\n\nImplement ${name}.`, {
            classification: "PLANNED_CHANGE",
            status: "draft",
            parentPlan: "sequence",
            order: index + 1,
            dependencies: index ? ["index"] : [],
            affectedPaths: [],
        });
    }
    const manager = SessionManager.inMemory(cwd);
    const hostedSession = new HostedSession({
        id: crypto.randomUUID(),
        cwd,
        sessionManager: manager as SequenceHostedManager,
    });
    hostedSession.setRootAgentSession({ dispose() {} });
    hostedSession.beginTurn("review");
    return { cwd, hostedSession };
}

export interface SequenceToolOutcome {
    outcome?: string;
    planName?: string;
    reason?: string;
}

export function runSequencePlanWritten(hostedSession: HostedSession, toolCallId: string, explicitPolicy = false) {
    return createPlanWrittenTool({ hostedSession }).execute(
        toolCallId,
        {
            planName: "sequence",
            plans: [
                {
                    planName: "sequence/index",
                    ...(explicitPolicy && { collaborationRecommendation: "autonomous" as const }),
                },
                { planName: "sequence/search" },
            ],
        },
        undefined,
        undefined,
        {} as ExtensionToolContext,
    );
}

/** Make one record fail a production read without changing the other copy of its Plan binding. */
export async function withDamagedSequenceRecord<Result>(
    directory: string,
    operationId: string,
    record: "operations" | "sequence-review-results",
    fault: "directory" | "malformed" | "unreadable",
    run: () => Promise<Result>,
): Promise<Result> {
    const path = join(directory, record, `${operationId}.json`);
    if (fault === "unreadable") {
        const permissions = (await fs.stat(path)).mode & 0o777;
        await fs.chmod(path, 0);
        try {
            const readable = await fs.access(path, fs.constants.R_OK).then(
                () => true,
                (error: NodeJS.ErrnoException) => {
                    if (error.code === "EACCES" || error.code === "EPERM") return false;
                    throw error;
                },
            );
            if (!readable) return await run();
        } finally {
            await fs.chmod(path, permissions);
        }
    }
    const backup = `${path}.backup`;
    await fs.rename(path, backup);
    try {
        // A directory yields a real read error on runners whose user can bypass permission bits.
        if (fault === "malformed") await fs.writeFile(path, "{ interrupted");
        else await fs.mkdir(path);
        try {
            return await run();
        } finally {
            await fs.rm(path, { recursive: true });
        }
    } finally {
        await fs.rename(backup, path);
    }
}

export async function approveFamilyForExecution(cwd: string, planName = "sequence") {
    const documents = await prepareSequenceReviewPresentation(cwd, planName);
    const version = await prepareSequenceReviewVersion(cwd, planName, documents);
    const decision = {
        approved: true,
        approvalAction: "run" as const,
        documents: documents.map(({ planId, plan }) => ({ planId, plan })),
    };
    const submission = createPlanReviewSubmission(version, decision);
    assertExists(submission);
    const accepted = await checkoutPlanReview.accept(cwd, version, decision, submission);
    assertEquals(accepted.approved, true, accepted.feedback);
    const reference = accepted.sequence?.approvalReference;
    assertExists(reference);
    const initial = await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, submission);
    if (initial.kind !== "ready") throw new Error(`Missing initial Sequence authority: ${initial.kind}`);
    const project = projects.checkout.inspect(cwd);
    if (project.kind !== "existing") throw new Error("Missing the Sequence Project owner.");
    return { initial, reference, submission, identity: project.identity, documents };
}
