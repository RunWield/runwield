import process from "node:process";
import { rm, mkdtemp, writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertEquals, assertRejects, assertStringIncludes } from "../../test-support/assertions.ts";
import {
    captureWorktreeTree,
    captureWorktreeReview,
    captureReviewCandidate,
    diffTrees,
    getWorktreeReviewDiff,
    WorktreeReviewComparisonError,
} from "@runwield/projects";
import { git } from "../../test-support/git-test-fixture.ts";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { startCodeReviewSurface } from "@runwield/browser-review/review-launcher";
import { reviewSnapshotFileApi } from "@runwield/browser-review/routes/api/review-file-handlers";
interface ReviewFileContentFixture {
    oldContent: string | null;
    newContent: string | null;
}

for (const mode of ["local", "remote"]) {
    test(`The validation candidate and both human review surfaces receive the same ${mode} target patch`, () =>
        withProcessGlobalTestLock(async () => {
            const projectRoot = await mkdtemp(join(tmpdir(), "review-consumers-"));

            await git(projectRoot, ["init", "-b", "target"]);
            await git(projectRoot, ["config", "user.email", "runwield@example.com"]);
            await git(projectRoot, ["config", "user.name", "RunWield Test"]);
            try {
                await fsWriteFile(`${projectRoot}/.gitignore`, "docs/plans/\n");
                await fsWriteFile(`${projectRoot}/shared.md`, "original target\n");
                await git(projectRoot, ["add", "."]);
                await git(projectRoot, ["commit", "-m", "execution baseline"]);
                const baselineTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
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
                }
                await fsWriteFile(`${projectRoot}/shared.md`, "current review proposal\n");
                const implementation =
                    Array.from({ length: 40 }, (_, index) => `export const planned${index} = true;`).join("\n") + "\n";
                await fsWriteFile(`${projectRoot}/plan-change.js`, implementation);
                const candidate = await captureReviewCandidate(projectRoot, {
                    baseRef: targetBaseRef,
                    head: { kind: "worktree" },
                });
                const currentTree = await captureWorktreeTree(projectRoot);
                const expectedPatch = await diffTrees(projectRoot, expectedBaseTree, currentTree);
                assertEquals(await getWorktreeReviewDiff(projectRoot, "target"), expectedPatch);
                const previousDisableBuiltServer = process.env["WLD_WORKSPACE_DISABLE_BUILT_SERVER"];
                process.env["WLD_WORKSPACE_DISABLE_BUILT_SERVER"] = "1";
                const standalone = await startCodeReviewSurface({
                    rawPatch: "stale patch",
                    gitRef: "target-relative",
                    agentCwd: projectRoot,
                    sourceTrees: candidate,
                    readCodeReviewSnapshot: () => captureWorktreeReview(projectRoot, "target", targetBaseRef),
                    browser: { open: () => Promise.resolve(false) },
                });
                let standalonePatch: string | undefined;
                try {
                    const html = await (await fetch(standalone.url)).text();
                    const embedded =
                        html.match(/<script[^>]*data-code-review-payload[^>]*>([\s\S]*?)<\/script>/)?.[1] || "{}";
                    const payload = JSON.parse(embedded);
                    standalonePatch = payload.rawPatch;
                    const fileUrl = new URL("/api/file-content", standalone.url);
                    fileUrl.searchParams.set("path", "shared.md");
                    fileUrl.searchParams.set("revision", String(payload.reviewRevision));
                    fileUrl.searchParams.set("token", new URL(standalone.url).searchParams.get("token") || "");
                    const fileResponse: ReviewFileContentFixture = await (await fetch(fileUrl)).json();
                    assertEquals(fileResponse.oldContent, expectedBefore);
                    assertEquals(fileResponse.newContent, "current review proposal\n");
                    if (mode === "remote") {
                        await git(projectRoot, ["remote", "remove", "origin"]);
                        // The failed refresh does not change the previously displayed Git objects.
                        assertEquals((await fetch(standalone.url)).status, 500);
                        const missingBase: ReviewFileContentFixture = await (await fetch(fileUrl)).json();
                        assertEquals(missingBase.oldContent, expectedBefore);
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
                    const source = await workspace.getLiveCodeReviewSource({
                        projectId: "project-1",
                        runwieldSessionId: "session-1",
                        operationId: "operation-review",
                        interactionId: "interaction-review",
                    });
                    assertEquals(source?.revision, liveReview?.request.codeReview.documentRevision);
                    const workspaceFile: ReviewFileContentFixture = await (
                        await reviewSnapshotFileApi(
                            new Request(
                                `http://localhost/api/file-content?path=shared.md&revision=${source?.revision}`,
                            ),
                            source,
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
                            await reviewSnapshotFileApi(
                                new Request(
                                    `http://localhost/api/file-content?path=shared.md&revision=${source?.revision}`,
                                ),
                                source,
                            )
                        ).json();
                        assertEquals(missingBase.oldContent, expectedBefore);
                        assertEquals(missingBase.newContent, "current review proposal\n");
                    }
                    workspace.operations.get("operation-review")?.answer?.resolve({ outcome: "canceled" });
                    await interaction;

                    assertEquals(candidate.diff, expectedPatch);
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
            } finally {
                await rm(projectRoot, { recursive: true, force: true });
            }
        }));
}
