import { ok } from "node:assert/strict";
import { recorderSubmitting } from "../../../src/shared/work-records/test-fixtures/recording.ts";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { join } from "node:path";
import { HostedSession } from "@runwield/session-runtime/host";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { createPlanDeviationTool } from "@runwield/session-runtime/host/native-tools/plan-deviation";

import { defineCommittedGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { executeWorkflowTestTools } from "../../../src/testing/workflow-agent-tools.ts";
import { runValidationPhase } from "@runwield/session-runtime/host/validation";
import { createWorkRecordMnemotecaFixture } from "../../../src/shared/work-records/test-fixtures/mnemoteca-port.ts";
import { findWorkRecordById } from "@runwield/plans/work-record-store";

import type { RuntimeInteractionRequest } from "@runwield/session-runtime/interactions";
import type { IsolatedAgentSessionOptions } from "@runwield/session-runtime/agent-workflow-step";

const FIXTURE = defineCommittedGitFixture({
    "README.md": "# Fixture\n",
});

type PlanDeviationTool = ReturnType<typeof createPlanDeviationTool>;
type PlanDeviationToolContext = Parameters<PlanDeviationTool["execute"]>[4];

async function executeDeviation(tool: PlanDeviationTool) {
    const context = {} as PlanDeviationToolContext;
    return await tool.execute(
        "deviation-call-1",
        {
            supersededRequirement: "Replace the existing navigation.",
            replacementRequirement: "Keep the existing navigation.",
            reason: "The user confirmed the direction during Pair Execution.",
        },
        undefined,
        undefined,
        context,
    );
}

test("confirmed Pair Plan Deviation survives restart, review, and Work Record backfill", async () => {
    const projectRoot = await FIXTURE.checkout({ prefix: "runwield-plan-deviation-primary-" });
    return await withRetainedPlanFixture(projectRoot, async () => {
        const executionRoot = await fsMkdtemp(join(tmpdir(), "runwield-plan-deviation-worktree-"));
        await fsRm(executionRoot, { recursive: true });
        try {
            await git(projectRoot, ["worktree", "add", "-b", "worktree/navigation", executionRoot, "HEAD"]);
            await enterProjectRuntime(executionRoot);
            await fsMkdir(join(executionRoot, "src"), { recursive: true });
            await fsWriteFile(join(executionRoot, "src", "app.js"), "export const nav = 'replace';\n");
            await seedPlan(executionRoot, "navigation", "# Navigation\n\nReplace the existing navigation.", {
                planId: "plan-navigation",
                classification: "PLANNED_CHANGE",
                workKind: "FEATURE",
                complexity: "LOW",
                summary: "Navigation fixture.",
                affectedPaths: ["src/app.js"],
                createdAt: "2026-09-10T00:00:00.000Z",
                status: "validated_ci",
                executionAgent: "engineer",
                collaborationRecommendation: "pair",
            });
            await git(executionRoot, ["add", "."]);
            await git(executionRoot, ["commit", "-m", "validation baseline"]);
            const baselineTree = await git(executionRoot, ["rev-parse", "HEAD^{tree}"]);
            const baselineCommit = await git(executionRoot, ["rev-parse", "HEAD"]);
            await fsWriteFile(join(executionRoot, "src", "app.js"), "export const nav = 'keep';\n");

            const pairRequests: RuntimeInteractionRequest[] = [];
            const pairSession = new HostedSession({
                id: `plan-deviation-pair-${crypto.randomUUID()}`,
                cwd: projectRoot,
                interactionAdapter: {
                    supportsInteraction: (type) => type === "plan_deviation_confirmation",
                    requestInteraction: (request) => {
                        pairRequests.push(request);
                        return { outcome: "accepted", value: true };
                    },
                },
            });
            pairSession.setActiveExecutionWorkflow({
                planName: "navigation",
                triageMeta: { classification: "PLANNED_CHANGE", workKind: "FEATURE", status: "validated_ci" },
                executionAgent: "engineer",
                executionStarted: true,
                collaborationStyle: "pair",
                collaborationRecommendation: "pair",
                projectRoot,
                executionCwd: executionRoot,
                executionMode: "worktree",
                worktreeId: "attempt-navigation",
                worktreeBranch: "worktree/navigation",
                worktreeBaseBranch: "main",
                worktreeBaseCommit: baselineCommit,
                baselineTree,
            });

            const deviation = await executeDeviation(createPlanDeviationTool({ hostedSession: pairSession }));
            assertEquals(deviation.details.decision, "recorded");
            const planMarkdown = await fsReadFile(join(executionRoot, "docs", "plans", "navigation.md"), "utf8");
            assertStringIncludes(planMarkdown, "planDeviations:");
            assertStringIncludes(planMarkdown, 'replacementRequirement: "Keep the existing navigation."');
            pairSession.dispose();

            const reviewPrompts: string[] = [];
            const validationSession = new HostedSession({
                id: `plan-deviation-validation-${crypto.randomUUID()}`,
                cwd: projectRoot,
            });
            validationSession.setActiveExecutionWorkflow({
                planName: "navigation",
                triageMeta: { classification: "PLANNED_CHANGE", workKind: "FEATURE", status: "validated_ci" },
                executionAgent: "engineer",
                executionStarted: true,
                projectRoot,
                executionCwd: executionRoot,
                executionMode: "worktree",
                worktreeId: "attempt-navigation",
                worktreeBranch: "worktree/navigation",
                worktreeBaseBranch: "main",
                worktreeBaseCommit: baselineCommit,
                baselineTree,
            });
            const loadedForValidation = await checkoutPlanDocuments.open(executionRoot).load("navigation");
            if (!loadedForValidation) throw new Error("Plan disappeared before validation.");

            const phase = await runValidationPhase({
                hostedSession: validationSession,
                planName: "navigation",
                planContent: loadedForValidation.markdown,
                triageMeta: {
                    classification: "PLANNED_CHANGE",
                    workKind: "FEATURE",
                    status: "validated_ci",
                },
                git: createGitPort(),
                localCI: {
                    run: () => Promise.reject(new Error("Semantic-only phase must not run CI.")),
                },
                semanticReviewPort: {
                    runIsolatedAgentSession: async (options: IsolatedAgentSessionOptions) => {
                        reviewPrompts.push(options.userRequest);
                        await executeWorkflowTestTools(options, [
                            { name: "review_diff", arguments: { command: "list", scope: "full" } },
                            { name: "review_complete", arguments: { approved: true, findings: [], advisories: [] } },
                        ]);
                        return [];
                    },
                },
                workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            });
            assertEquals(phase.kind, "paused");
            assertStringIncludes(reviewPrompts[0], "## Approved Plan Deviations");
            assertStringIncludes(reviewPrompts[0], "Replacement requirement: Keep the existing navigation.");
            validationSession.dispose();

            const readyForRecord = await checkoutPlanDocuments.open(executionRoot).load("navigation");
            if (!readyForRecord) throw new Error("Plan disappeared before record generation.");
            await seedPlan(
                executionRoot,
                "navigation",
                readyForRecord.markdown,
                { status: "verified" },
                { expectedRevision: readyForRecord.revision },
            );
            const source = (await checkoutWorkRecords.previewBackfill(executionRoot)).eligible.find(
                (candidate) => candidate.planName === "navigation",
            );
            if (!source) throw new Error("Work Record backfill did not discover the verified Plan.");
            const outcome = await openWorkRecordRecording(executionRoot, {
                localIndexProcess: createWorkRecordMnemotecaFixture(),
                runRecorder: recorderSubmitting(() =>
                    Promise.resolve({
                        title: "Navigation Deviation",
                        summary: "Completed the confirmed navigation direction.",
                    }),
                ),
            }).backfill(source);
            ok(outcome.status === "generated", JSON.stringify(outcome));
            const record = await findWorkRecordById(executionRoot, outcome.recordId!);
            assertStringIncludes(
                record?.sections["Deviations from Plan"] || "",
                "Superseded requirement: Replace the existing navigation.",
            );
            assertStringIncludes(
                record?.sections["Deviations from Plan"] || "",
                "Replacement requirement: Keep the existing navigation.",
            );
            assertStringIncludes(
                record?.sections["Deviations from Plan"] || "",
                "Reason: The user confirmed the direction during Pair Execution.",
            );
        } finally {
            try {
                await git(projectRoot, ["worktree", "remove", "--force", executionRoot]);
            } catch {
                try {
                    await fsRm(executionRoot, { recursive: true });
                } catch {
                    /* already gone */
                }
            }
            await fsRm(projectRoot, { recursive: true });
        }
    });
});
