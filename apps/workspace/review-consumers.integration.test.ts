import process from "node:process";
import { seedPlan } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { mkdtemp, writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../../test-support/assertions.ts";
import { executeWorkflowTestTools } from "../../test-support/integration/workflow/testing/workflow-agent-tools.ts";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import {
    captureWorktreeTree,
    diffTrees,
    getWorktreeReviewDiff,
    WorktreeReviewComparisonError,
} from "@runwield/project-runtime/git-snapshot";
import {
    parseDiffFiles,
    type ReviewDiffDetails,
    type ReviewDiffParams,
    type ReviewDiffTexts,
} from "@runwield/workflow/review";
import type { ReviewDiffTool } from "@runwield/session-runtime/validation-feedback";
import {
    git,
    makeRecordedSession,
    makeUi,
    runValidationPhase,
} from "../../test-support/integration/workflow/validation-test-helpers.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { startCodeReviewSurface } from "@runwield/browser-review/review-launcher";
import { reviewFileContentApi } from "@runwield/browser-review/routes/api/review-file-handlers";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type TextContent, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { SemanticReviewPort } from "@runwield/session-runtime/validation-reviewer";
import { type ReviewFindingInput, type ReviewOutcomeDetails } from "@runwield/tools";

type ReviewSessionOptions = Parameters<SemanticReviewPort["runIsolatedAgentSession"]>[0];

type ReviewerDiffListFixture = Pick<ReviewDiffDetails, "command" | "scope" | "fileCount">;

type ReviewerFindingFixture = Required<Pick<ReviewFindingInput, "title" | "requirement" | "evidence">>;

type ReviewerCompletionCollections = {
    findings: ReviewerFindingFixture[];
    advisories: [];
};

type ReviewerCompletionFixture = Pick<ReviewOutcomeDetails, "outcome" | "approved" | "feedback"> &
    ReviewerCompletionCollections;

type ReviewerToolDetails = ReviewerDiffListFixture | ReviewerCompletionFixture;

type NativeReviewerToolResult = ToolResultMessage<ReviewerToolDetails>;

type ReviewerToolResultFixture = Partial<NativeReviewerToolResult> &
    Required<Pick<NativeReviewerToolResult, "role" | "toolName" | "details">>;

type ReviewSessionRunner = (
    options: ReviewSessionOptions,
) => Promise<ReviewerToolResultFixture[]> | ReviewerToolResultFixture[];

interface ReviewDiffFixtureResult {
    content: TextContent[];
    details: ReviewDiffDetails;
}

interface ReviewDiffFixtureSurface {
    __runwieldReviewDiffs: ReviewDiffTexts;
    execute: (id: string, params: ReviewDiffParams) => Promise<ReviewDiffFixtureResult>;
}

type ReviewDiffFixtureTool = ReviewDiffTool & ReviewDiffFixtureSurface;

interface ReviewFileContentFixture {
    oldContent: string | null;
    newContent: string | null;
}

/** @param {Array<Record<string, string>>} findings */
function reviewerMessages(findings: ReviewerFindingFixture[]): ReviewerToolResultFixture[] {
    return [
        {
            role: "toolResult",
            toolName: "review_diff",
            details: { command: "list", scope: "full", fileCount: 1 },
        },
        {
            role: "toolResult",
            toolName: "review_complete",
            details: {
                outcome: "feedback",
                approved: false,
                feedback: "Missing guard",
                findings,
                advisories: [],
            },
        },
    ];
}

/** @param {Function} runIsolatedAgentSession */
function reviewPort(runIsolatedAgentSession: ReviewSessionRunner): SemanticReviewPort {
    return {
        runIsolatedAgentSession: async (options) => {
            const messages = await runIsolatedAgentSession(options);
            await executeWorkflowTestTools(
                options,
                messages.flatMap((message) => {
                    const call = { name: message.toolName, arguments: message.details || {} };
                    if (call.name !== "review_diff") return [call];
                    const tool = options.customTools!.find(
                        (candidate) => candidate.name === "review_diff",
                    ) as ReviewDiffFixtureTool;
                    return [
                        call,
                        ...parseDiffFiles(tool.__runwieldReviewDiffs.full).map((file) => ({
                            name: "review_diff",
                            arguments: { command: "show", scope: "full", path: file.path },
                        })),
                    ];
                }),
            );
            return messages as AgentMessage[];
        },
    };
}

for (const mode of ["local", "remote"]) {
    test(`AI, repair, and both human review surfaces receive the same ${mode} target patch`, () =>
        withProcessGlobalTestLock(async () => {
            const projectRoot = await mkdtemp(join(tmpdir(), "review-consumers-"));
            const hostedSession = makeRecordedSession("review-consumers-test", makeUi());
            await git(projectRoot, ["init", "-b", "target"]);
            await git(projectRoot, ["config", "user.email", "runwield@example.com"]);
            await git(projectRoot, ["config", "user.name", "RunWield Test"]);
            return await withRetainedPlanFixture(projectRoot, async () => {
                await seedPlan(projectRoot, "p", "# Review fixture\n", {
                    classification: "QUICK_FIX",
                    status: "validated_ci",
                });
                await fsWriteFile(`${projectRoot}/.gitignore`, "docs/plans/\n");
                await fsWriteFile(`${projectRoot}/shared.md`, "original target\n");
                await git(projectRoot, ["add", "."]);
                await git(projectRoot, ["commit", "-m", "execution baseline"]);
                let baselineTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
                let expectedBaseTree = baselineTree;
                let targetBaseRef = "refs/heads/target";
                let expectedBefore = "original target\n";
                await git(projectRoot, ["switch", "-c", "execution"]);
                await git(projectRoot, ["switch", "target"]);
                await fsWriteFile(`${projectRoot}/target-only.js`, "export const targetOnly = true;\n");
                await git(projectRoot, ["add", "target-only.js"]);
                await git(projectRoot, ["commit", "-m", "target-only behavior"]);
                await git(projectRoot, ["switch", "execution"]);
                if (mode === "remote") {
                    await fsWriteFile(`${projectRoot}/delivered.ts`, "export const delivered = true;\n");
                    await fsWriteFile(`${projectRoot}/shared.md`, "published target\n");
                    await git(projectRoot, ["add", "delivered.ts", "shared.md"]);
                    await git(projectRoot, ["commit", "-m", "previous remote delivery"]);
                    expectedBaseTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
                    expectedBefore = "published target\n";
                    const remote = `${projectRoot}/.git/review-remote.git`;
                    await git(projectRoot, ["clone", "--bare", ".", remote]);
                    await git(projectRoot, [
                        "--git-dir",
                        remote,
                        "update-ref",
                        "refs/heads/target",
                        "refs/heads/execution",
                    ]);
                    await git(projectRoot, ["remote", "add", "origin", remote]);
                    await git(projectRoot, ["fetch", "origin"]);
                    targetBaseRef = "refs/remotes/origin/target";
                    await fsWriteFile(`${projectRoot}/retained.md`, "still proposed from an earlier execution\n");
                    await git(projectRoot, ["add", "retained.md"]);
                    await git(projectRoot, ["commit", "-m", "retained proposal"]);
                    baselineTree = await captureWorktreeTree(projectRoot);
                }
                await fsWriteFile(`${projectRoot}/shared.md`, "current review proposal\n");
                const implementation =
                    Array.from({ length: 40 }, (_, index) => `export const planned${index} = true;`).join("\n") + "\n";
                await fsWriteFile(`${projectRoot}/plan-change.js`, implementation);
                hostedSession.setActiveExecutionWorkflow({
                    planName: "p",
                    triageMeta: { classification: "QUICK_FIX", status: "validated_ci" },
                    executionAgent: "engineer",
                    projectRoot,
                    executionCwd: projectRoot,
                    baselineTree,
                    executionMode: "worktree",
                    worktreeId: "wt-review-consumers",
                    worktreeBranch: "execution",
                    worktreeBaseBranch: "target",
                    worktreeBaseRef: targetBaseRef,
                });
                let aiPatch = "";
                const findings = [{ title: "Missing guard", requirement: "Step 1", evidence: "plan-change.js" }];

                const result = await runValidationPhase({
                    hostedSession,
                    planName: "p",
                    planContent: "# p",
                    triageMeta: { classification: "QUICK_FIX", status: "validated_ci" },
                    supportsSemanticRepairHandoff: true,
                    semanticReviewPort: reviewPort(async (/** @type {any} */ options) => {
                        const tool = options.customTools?.find(
                            (candidate) => candidate.name === "review_diff",
                        ) as ReviewDiffFixtureTool;
                        const listed = await tool.execute("list-full", { command: "list", scope: "full" });
                        assertStringIncludes(listed.content[0].text, "plan-change.js");
                        const paths = Array.from(
                            String(listed.content[0].text).matchAll(/^\| `([^`]+)` \|/gm),
                            (match) => match[1],
                        );
                        for (const path of paths) {
                            let offsetBytes = 0;
                            for (;;) {
                                const page = await tool.execute(`show-${path}-${offsetBytes}`, {
                                    command: "show",
                                    scope: "full",
                                    path,
                                    offsetBytes,
                                    maxBytes: 256,
                                });
                                const content = String(page.content[0].text).match(/```diff\n([\s\S]*?)\n```$/)?.[1];
                                assertExists(content);
                                aiPatch += content;
                                if (!page.details.truncated) break;
                                if (page.details.nextOffsetBytes === undefined)
                                    throw new Error("Truncated diff is missing its next offset.");
                                offsetBytes = page.details.nextOffsetBytes;
                            }
                        }
                        return reviewerMessages(findings);
                    }),
                });

                assertEquals(result.kind, "semantic_repair_handoff");
                const repairPatch = result.semanticRepairHandoff?.diffText;
                const currentTree = await captureWorktreeTree(projectRoot);
                const expectedPatch = await diffTrees(projectRoot, expectedBaseTree, currentTree);
                assertEquals(await getWorktreeReviewDiff(projectRoot, "target"), expectedPatch);
                const previousDisableBuiltServer = process.env["WLD_WORKSPACE_DISABLE_BUILT_SERVER"];
                process.env["WLD_WORKSPACE_DISABLE_BUILT_SERVER"] = "1";
                const standalone = await startCodeReviewSurface({
                    rawPatch: "stale patch",
                    gitRef: "target-relative",
                    agentCwd: projectRoot,
                    targetBranch: "target",
                    targetBaseRef,
                    browser: { open: () => Promise.resolve(false) },
                });
                let standalonePatch: string | undefined;
                try {
                    const html = await (await fetch(standalone.url)).text();
                    const embedded =
                        html.match(/<script[^>]*data-code-review-payload[^>]*>([\s\S]*?)<\/script>/)?.[1] || "{}";
                    standalonePatch = JSON.parse(embedded).rawPatch;
                    const fileUrl = new URL("/api/file-content", standalone.url);
                    fileUrl.searchParams.set("path", "shared.md");
                    fileUrl.searchParams.set("token", new URL(standalone.url).searchParams.get("token") || "");
                    const fileResponse: ReviewFileContentFixture = await (await fetch(fileUrl)).json();
                    assertEquals(fileResponse.oldContent, expectedBefore);
                    assertEquals(fileResponse.newContent, "current review proposal\n");
                    if (mode === "remote") {
                        await git(projectRoot, ["remote", "remove", "origin"]);
                        // The page and before-file route must retain the recorded remote
                        // requirement, rather than silently switching to the stale local target.
                        assertEquals((await fetch(standalone.url)).status, 500);
                        const missingBase: ReviewFileContentFixture = await (await fetch(fileUrl)).json();
                        assertEquals(missingBase.oldContent, null);
                        assertEquals(missingBase.newContent, "current review proposal\n");
                        await git(projectRoot, ["remote", "add", "origin", `${projectRoot}/.git/review-remote.git`]);
                        await git(projectRoot, ["fetch", "origin"]);
                    }
                } finally {
                    await standalone.stop();
                    if (previousDisableBuiltServer === undefined)
                        delete process.env["WLD_WORKSPACE_DISABLE_BUILT_SERVER"];
                    else process.env["WLD_WORKSPACE_DISABLE_BUILT_SERVER"] = previousDisableBuiltServer;
                }

                const { openOwnerCoordinationStore } = await import("@runwield/owner-coordination");
                const store = openOwnerCoordinationStore({ dbPath: ":memory:" });
                const workspace = new WorkspaceSessionContinuationService({ store });
                try {
                    workspace.operations.set("operation-review", {
                        status: "running",
                        projectId: "project-1",
                        runwieldSessionId: "session-1",
                        events: [],
                    });
                    const interaction = workspace
                        .createInteractionAdapter({ operationId: "operation-review" })
                        .requestInteraction({
                            id: "interaction-review",
                            type: "code_review",
                            prompt: "Review the code changes.",
                            _meta: {
                                diffText: "stale patch",
                                planName: "p",
                                executionCwd: projectRoot,
                                targetBranch: "target",
                                targetBaseRef,
                            },
                        });
                    const liveReview = await workspace.getLiveCodeReview({
                        projectId: "project-1",
                        runwieldSessionId: "session-1",
                        operationId: "operation-review",
                        interactionId: "interaction-review",
                    });
                    const workspacePatch = liveReview?.request?.codeReview?.rawPatch;
                    const checkout = await workspace.getLiveCodeReviewCheckout({
                        projectId: "project-1",
                        runwieldSessionId: "session-1",
                        operationId: "operation-review",
                        interactionId: "interaction-review",
                    });
                    assertEquals(checkout, { cwd: projectRoot, targetBranch: "target", targetBaseRef });
                    const workspaceFile: ReviewFileContentFixture = await (
                        await reviewFileContentApi(
                            new Request("http://localhost/api/file-content?path=shared.md"),
                            checkout || {},
                        )
                    ).json();
                    assertEquals(workspaceFile.oldContent, expectedBefore);
                    assertEquals(workspaceFile.newContent, "current review proposal\n");
                    if (mode === "remote") {
                        await git(projectRoot, ["remote", "remove", "origin"]);
                        await assertRejects(
                            () =>
                                workspace.getLiveCodeReview({
                                    projectId: "project-1",
                                    runwieldSessionId: "session-1",
                                    operationId: "operation-review",
                                    interactionId: "interaction-review",
                                }),
                            WorktreeReviewComparisonError,
                        );
                        const missingBase: ReviewFileContentFixture = await (
                            await reviewFileContentApi(
                                new Request("http://localhost/api/file-content?path=shared.md"),
                                checkout || {},
                            )
                        ).json();
                        assertEquals(missingBase.oldContent, null);
                        assertEquals(missingBase.newContent, "current review proposal\n");
                    }
                    workspace.operations.get("operation-review")?.answer?.resolve({ outcome: "canceled" });
                    await interaction;

                    assertEquals(aiPatch, expectedPatch);
                    assertEquals(repairPatch, expectedPatch);
                    assertEquals(standalonePatch, expectedPatch);
                    assertEquals(workspacePatch, expectedPatch);
                    assertStringIncludes(expectedPatch, "plan-change.js");
                    assertEquals(expectedPatch.includes("target-only.js"), false);
                    assertStringIncludes(expectedPatch, `-${expectedBefore.trim()}`);
                    if (mode === "remote") {
                        assertEquals(expectedPatch.includes("delivered.ts"), false);
                        assertStringIncludes(expectedPatch, "retained.md");
                    }
                } finally {
                    workspace.close();
                    store.close();
                }
            });
        }));
}
