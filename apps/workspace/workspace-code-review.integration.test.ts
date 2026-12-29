import { rmdir as fsRmdir } from "node:fs/promises";
// @ts-nocheck: This fixture runs through scripts/run-tests.ts outside Astro check.
import { captureForegroundProcess } from "@runwield/resources/process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    rename as fsRename,
    writeFile as fsWriteFile,
    rm as fsRm,
} from "node:fs/promises";
import { assertEquals, assertFalse, assertRejects, assertStringIncludes } from "../../test-support/assertions.ts";
import { withLiveWorkspaceInteraction } from "./testing/live-interaction-fixture.ts";
import { defineGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { getWorktreeReviewDiff } from "@runwield/projects";
import { configureGuideRunner } from "@runwield/browser-review/routes/api/review-agent-handlers";

async function runGit(cwd: string, args: string[]): Promise<string> {
    const result = await captureForegroundProcess("git", { cwd, args });
    if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
}

test("Workspace Code Review keeps an empty patch reviewable with the repair conversation", async () => {
    await withLiveWorkspaceInteraction(
        {
            id: "interaction-empty",
            type: "code_review",
            prompt: "Review the code changes.",
            _meta: {
                diffText: "",
                planName: "empty-review",
                reviewConversation: {
                    id: "review-conversation",
                    agentLabel: "Reviewer Feedback Engineer",
                    revision: 1,
                    events: [
                        {
                            type: "assistant_text_delta",
                            delta: "The repair is complete.",
                            messageId: "repair-reply",
                            agentName: "reviewer-feedback-engineer",
                        },
                    ],
                },
            },
        },
        async ({ service, reference }) => {
            const liveReview = await service.getLiveCodeReview(reference);

            assertEquals(liveReview?.request?.codeReview?.rawPatch, "");
            assertEquals(liveReview?.request?.codeReview?.conversationEvents?.[0]?.delta, "The repair is complete.");
            assertStringIncludes(String(liveReview?.request?.reviewUrl), "/review/code?");
        },
    );
});

test("Workspace Code Review live interaction keeps planTitle in its payload", async () => {
    await withLiveWorkspaceInteraction(
        {
            id: "interaction-1",
            type: "code_review",
            prompt: "Review the code changes.",
            _meta: {
                diffText: "diff --git a/change.ts b/change.ts\n+change",
                planName: "show-plan-title",
                planTitle: "Readable Plan Title",
                planContent: "# Readable Plan Title\n\nPlan body without a worktree.",
            },
        },
        async ({ service, reference }) => {
            const liveReview = await service.getLiveCodeReview(reference);

            assertEquals(liveReview?.request?.codeReview?.planTitle, "Readable Plan Title");
            assertEquals(liveReview?.request?.codeReview?.planName, "show-plan-title");
            assertEquals(liveReview?.request?.codeReview?.sourceReadable, false);
            assertEquals(liveReview?.request?.codeReview?.planContent, "# Readable Plan Title\n\nPlan body without a worktree.");
        },
    );
});

test("Workspace Code Review reload reads the execution patch and only that revision can be approved", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-workspace-code-reload-"));
    try {
        await runGit(projectRoot, ["init", "-b", "main"]);
        await runGit(projectRoot, ["config", "user.email", "runwield@example.com"]);
        await runGit(projectRoot, ["config", "user.name", "RunWield Test"]);
        await fsWriteFile(`${projectRoot}/review.ts`, "export const label = 'base';\n");
        await runGit(projectRoot, ["add", "review.ts"]);
        await runGit(projectRoot, ["commit", "-m", "fixture base"]);
        await runGit(projectRoot, ["branch", "target"]);
        const initialTargetCommit = await runGit(projectRoot, ["rev-parse", "HEAD"]);
        await runGit(projectRoot, ["switch", "-c", "execution"]);
        await fsWriteFile(`${projectRoot}/review.ts`, "export const label = 'first';\n");
        await withLiveWorkspaceInteraction(
            {
                id: "interaction-reload",
                type: "code_review",
                prompt: "Review the code changes.",
                _meta: {
                    diffText: "stale patch",
                    planName: "reload-code-review",
                    executionCwd: projectRoot,
                    targetBranch: "target",
                    targetBaseRef: "refs/heads/target",
                    initialTargetCommit,
                },
            },
            async ({ app, cookie, csrf, origin, response, service, reference }) => {
                const handler = app.handler();
                const load = (url: string) => handler(new Request(new URL(url, origin), { headers: { cookie } }));
                const approve = (documentRevision: string, requestId: string) =>
                    handler(
                        new Request(
                            `${origin}/api/owner/projects/${reference.projectId}/session-operations/${reference.operationId}/interactions/${reference.interactionId}/answer`,
                            {
                                method: "POST",
                                headers: {
                                    cookie,
                                    "x-runwield-csrf": csrf,
                                    "content-type": "application/json",
                                    origin,
                                },
                                body: JSON.stringify({
                                    requestId,
                                    response: { outcome: "accepted", _meta: { approved: true, documentRevision } },
                                }),
                            },
                        ),
                    );
                const original = await service.getLiveCodeReview(reference);
                const originalRevision = original.request.codeReview.documentRevision;
                const page = await load(original.request.reviewUrl);
                assertEquals(page.status, 200);
                assertStringIncludes(await page.text(), originalRevision);
                await runGit(projectRoot, ["add", "review.ts"]);
                await runGit(projectRoot, ["commit", "-m", "advance target"]);
                await runGit(projectRoot, ["update-ref", "refs/heads/target", "HEAD"]);
                await fsWriteFile(`${projectRoot}/review.ts`, "export const label = 'second';\n");
                const rejectedBeforeReload = await approve(originalRevision, "stale-before-reload");
                assertEquals(rejectedBeforeReload.status, 409);
                assertStringIncludes(await rejectedBeforeReload.text(), "The diff changed");
                const expectedPatch = await getWorktreeReviewDiff(projectRoot, "target");
                const liveReview = await service.getLiveCodeReview(reference);
                const currentRevision = liveReview.request.codeReview.documentRevision;
                assertFalse(originalRevision === currentRevision);
                const reloaded = await load(liveReview.request.reviewUrl);
                assertEquals(reloaded.status, 200);
                assertStringIncludes(await reloaded.text(), currentRevision);
                assertEquals((await approve(originalRevision, "stale-after-reload")).status, 409);

                assertEquals(liveReview?.request?.codeReview?.rawPatch, expectedPatch);
                assertStringIncludes(
                    String(liveReview?.request?.codeReview?.rawPatch),
                    "-export const label = 'first';",
                );
                assertStringIncludes(
                    String(liveReview?.request?.codeReview?.rawPatch),
                    "+export const label = 'second';",
                );
                assertFalse(String(liveReview?.request?.codeReview?.rawPatch).includes("label = 'base'"));
                assertFalse(JSON.stringify(liveReview).includes(projectRoot));

                const indexPath = `${projectRoot}/.git/index`;
                const savedIndexPath = `${projectRoot}/.git/index.saved`;
                await fsRename(indexPath, savedIndexPath);
                await fsMkdir(indexPath);
                try {
                    const unavailable = await load(liveReview.request.reviewUrl);
                    assertEquals(unavailable.status, 503);
                    assertStringIncludes(await unavailable.text(), "The current diff is unavailable");
                    assertEquals((await approve(currentRevision, "unavailable")).status, 409);
                } finally {
                    await fsRmdir(indexPath);
                    await fsRename(savedIndexPath, indexPath);
                }

                const unrelatedRoot = await fsMkdtemp(join(tmpdir(), "runwield-unrelated-review-target-"));
                try {
                    await runGit(unrelatedRoot, ["init", "-b", "target"]);
                    await runGit(unrelatedRoot, ["config", "user.email", "runwield@example.com"]);
                    await runGit(unrelatedRoot, ["config", "user.name", "RunWield Test"]);
                    await fsWriteFile(`${unrelatedRoot}/unrelated.ts`, "export const unrelated = true;\n");
                    await runGit(unrelatedRoot, ["add", "unrelated.ts"]);
                    await runGit(unrelatedRoot, ["commit", "-m", "unrelated target"]);
                    await runGit(projectRoot, ["fetch", unrelatedRoot, "+target:refs/heads/target"]);
                    await assertRejects(
                        () => service.getLiveCodeReview(reference),
                        Error,
                        "The review target has diverged from the upstream commit used to start execution.",
                    );
                } finally {
                    await fsRm(unrelatedRoot, { recursive: true });
                }

                await runGit(projectRoot, ["update-ref", "-d", "refs/heads/target"]);
                await assertRejects(
                    () => service.getLiveCodeReview(reference),
                    Error,
                    "Review target is unavailable: refs/heads/target",
                );
                await runGit(projectRoot, ["update-ref", "refs/heads/target", "HEAD"]);
                const accepted = await approve(currentRevision, "current");
                assertEquals(accepted.status, 202);
                assertEquals((await response)._meta?.approved, true);
            },
            projectRoot,
        );
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
    }
});

const fileCheckoutFixture = defineGitFixture(async (cwd) => {
    await fsWriteFile(`${cwd}/review.ts`, "merge base text\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "base"]);
});

test("a live Workspace validation review can generate and reload a guide for its displayed Git revision", async () => {
    const cwd = await fileCheckoutFixture.checkout();
    const clearGuideRunner = configureGuideRunner((prompt, _signal, providerCwd) => {
        assertEquals(providerCwd, cwd);
        assertStringIncludes(prompt, "+export const revision = 2;");
        return Promise.resolve({
            provider: "fixture",
            stdout: JSON.stringify({
                schemaVersion: "1.0",
                title: "Live review guide",
                sections: [
                    {
                        title: "Revision",
                        role: "core",
                        blocks: [
                            { type: "diff", file: "review.ts", summary: "The revision changed." },
                            {
                                type: "widget",
                                id: "sample",
                                title: "Revision example",
                                reason: "Show its value.",
                                html: '<script src="sample.js"></script>',
                                assets: [
                                    {
                                        name: "sample.js",
                                        contentType: "application/javascript",
                                        content: "document.body.textContent = 'Revision example';",
                                    },
                                ],
                            },
                        ],
                    },
                ],
                everythingElse: [],
            }),
        });
    });
    try {
        await fsWriteFile(`${cwd}/review.ts`, "export const revision = 2;\n");
        await withLiveWorkspaceInteraction(
            {
                type: "code_review",
                prompt: "Review the changes.",
                _meta: { diffText: "stale patch", executionCwd: cwd, targetBranch: "main" },
            },
            async ({ app, service, reference, origin, cookie, csrf, settle }) => {
                const live = await service.getLiveCodeReview(reference);
                const referer = new URL(live.request.reviewUrl, origin).href;
                const handler = app.handler();
                const page = await handler(new Request(referer, { headers: { cookie } }));
                assertEquals(page.status, 200);
                assertStringIncludes(await page.text(), "guideAvailable");
                assertEquals(live.request.codeReview.guideAvailable, true);
                const read = (path: string, from = referer) =>
                    handler(new Request(`${origin}${path}`, { headers: { cookie, referer: from } }));
                const capabilities = await read("/api/agents/capabilities");
                assertEquals(capabilities.status, 200);
                assertEquals(
                    (await capabilities.json()).providers.map(({ id }) => id),
                    ["guide"],
                );
                assertEquals((await read("/api/agents/capabilities", `${referer}-invalid`)).status, 404);
                const launch = (revision: string, token = csrf) =>
                    handler(
                        new Request(`${origin}/api/agents/jobs?revision=${revision}`, {
                            method: "POST",
                            headers: {
                                cookie,
                                referer,
                                origin,
                                "x-runwield-csrf": token,
                                "content-type": "application/json",
                            },
                            body: JSON.stringify({ provider: "guide" }),
                        }),
                    );
                const revision = live.request.codeReview.documentRevision;
                assertEquals((await launch(revision, "bad-csrf")).status, 403);
                assertEquals((await launch("stale")).status, 409);
                const response = await launch(revision);
                assertEquals(response.status, 202);
                const { job } = await response.json();
                assertEquals(job.revision, revision);
                let guide;
                for (let i = 0; i < 100; i++) {
                    guide = await read(`/api/guide/${job.id}`);
                    if (guide.status !== 202) break;
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assertEquals(guide.status, 200);
                const body = await guide.json();
                assertEquals(body.title, "Live review guide");
                const widget = body.sections[0].blocks.find(({ type }) => type === "widget");
                const widgetPath = `/api/review/widgets/${widget.id}`;
                const frame = await read(`${widgetPath}/index.html`);
                assertEquals(frame.status, 200);
                assertStringIncludes(frame.headers.get("content-security-policy") || "", "sandbox allow-scripts");
                const isolatedFrameRead = (path: string) => handler(new Request(`${origin}${path}`));
                assertEquals((await isolatedFrameRead(`${widgetPath}/index.html`)).status, 401);
                const asset = await isolatedFrameRead(`${widgetPath}/sample.js`);
                assertEquals(asset.status, 200);
                assertStringIncludes(await asset.text(), "Revision example");
                assertEquals((await handler(new Request(referer, { headers: { cookie } }))).status, 200);
                assertEquals((await (await read("/api/agents/jobs")).json()).jobs[0].id, job.id);
                await settle();
                assertEquals((await read(`/api/guide/${job.id}`)).status, 404);
                assertEquals((await isolatedFrameRead(`${widgetPath}/sample.js`)).status, 401);
            },
            cwd,
        );
    } finally {
        clearGuideRunner();
        await fsRm(cwd, { recursive: true, force: true });
    }
});

test("Workspace live Code Review reads execution worktree files and merge-base before text", async () => {
    const root = await fileCheckoutFixture.checkout();
    const execution = `${root}/execution`;
    try {
        await git(root, ["worktree", "add", "-b", "execution", execution, "main"]);
        await fsWriteFile(`${root}/review.ts`, "primary checkout text\n");
        await fsWriteFile(`${execution}/review.ts`, "execution worktree text\n");
        await fsWriteFile(`${execution}/added.ts`, "added execution text\n");
        await withLiveWorkspaceInteraction(
            {
                type: "code_review",
                prompt: "Review code.",
                _meta: {
                    diffText: "stale patch",
                    executionCwd: execution,
                    targetBranch: "main",
                    planTitle: "Worktree review",
                },
            },
            async ({ app, service, reference, origin, cookie, settle }) => {
                const review = await service.getLiveCodeReview(reference);
                const referer = new URL(review.request.reviewUrl, origin).href;
                const handler = app.handler();
                const page = await handler(new Request(referer, { headers: { cookie } }));
                assertEquals(page.status, 200);
                assertEquals(page.headers.get("referrer-policy"), "same-origin");
                assertStringIncludes(page.headers.get("content-security-policy") ?? "", "img-src 'self' data: blob:");
                const html = await page.text();
                assertStringIncludes(html, "data-astro-review-shell");
                assertFalse(html.includes('class="workspace-sidebar"'));
                assertStringIncludes(html, "Worktree review");
                assertStringIncludes(html, "execution worktree text");
                assertFalse(html.includes("primary checkout text"));
                const revision = review.request.codeReview.documentRevision;
                await fsWriteFile(`${execution}/review.ts`, "edit after display\n");
                const response = await handler(
                    new Request(`${origin}/api/file-content?path=review.ts&revision=${revision}`, {
                        headers: { cookie, referer },
                    }),
                );
                assertEquals(response.status, 200);
                const body = await response.json();
                assertEquals(body.newContent, "execution worktree text\n");
                assertEquals(body.oldContent, "merge base text\n");
                assertFalse(JSON.stringify(body).includes(execution));
                const added = await handler(
                    new Request(`${origin}/api/file-content?path=added.ts&revision=${revision}`, {
                        headers: { cookie, referer },
                    }),
                );
                assertEquals((await added.json()).oldContent, null);
                assertEquals(
                    (await service.getLiveCodeReview(reference))?.request.codeReview.rawPatch.includes(
                        "edit after display",
                    ),
                    true,
                );
                const stale = await handler(
                    new Request(`${origin}/api/file-content?path=review.ts&revision=${revision}`, {
                        headers: { cookie, referer },
                    }),
                );
                assertEquals(stale.status, 409);
                for (const fallbackReferer of [
                    referer.replace(reference.interactionId, "stale-interaction"),
                    referer.replace(reference.runwieldSessionId, "other-session"),
                ]) {
                    const fallback = await handler(
                        new Request(`${origin}/api/file-content?path=review.ts`, {
                            headers: { cookie, referer: fallbackReferer },
                        }),
                    );
                    assertEquals(fallback.status, 404);
                }
                await settle();
                assertEquals(await service.getLiveCodeReview(reference), null);
                assertEquals(await service.getLiveCodeReviewSource(reference), undefined);
            },
            root,
        );
    } finally {
        await fsRm(root, { recursive: true, force: true });
    }
});

test("Workspace invalidates source when the Git pair changes under the same patch", async () => {
    const cwd = await fileCheckoutFixture.checkout();
    try {
        await git(cwd, ["switch", "main"]);
        await fsWriteFile(`${cwd}/target.ts`, "export function findTarget() { return 1; }\n");
        await git(cwd, ["add", "target.ts"]);
        await git(cwd, ["commit", "-m", "add unchanged target"]);
        await git(cwd, ["switch", "-c", "same-patch-review"]);
        await fsWriteFile(`${cwd}/review.ts`, "findTarget();\n");
        await withLiveWorkspaceInteraction(
            {
                type: "code_review",
                prompt: "Review the call.",
                _meta: { diffText: "initial patch", executionCwd: cwd, targetBranch: "main" },
            },
            async ({ app, cookie, origin, reference, service, settle }) => {
                const first = await service.getLiveCodeReview(reference);
                const referer = new URL(first.request.reviewUrl, origin).href;
                const handler = app.handler();
                const read = (revision: string) =>
                    handler(
                        new Request(`${origin}/api/file-content?path=target.ts&revision=${revision}`, {
                            headers: { cookie, referer },
                        }),
                    );
                const previous = first.request.codeReview;
                assertEquals(
                    (await (await read(previous.documentRevision)).json()).newContent,
                    "export function findTarget() { return 1; }\n",
                );
                await fsWriteFile(`${cwd}/target.ts`, "export function findTarget() { return 2; }\n");
                await git(cwd, ["add", "target.ts"]);
                await git(cwd, ["commit", "-m", "update unchanged target"]);
                await git(cwd, ["branch", "-f", "main", "HEAD"]);
                const current = (await service.getLiveCodeReview(reference)).request.codeReview;
                assertEquals(current.rawPatch, previous.rawPatch);
                assertFalse(current.documentRevision === previous.documentRevision);
                assertEquals((await read(previous.documentRevision)).status, 409);
                assertEquals(
                    (await (await read(current.documentRevision)).json()).newContent,
                    "export function findTarget() { return 2; }\n",
                );
                await settle();
            },
            cwd,
        );
    } finally {
        await fsRm(cwd, { recursive: true, force: true });
    }
});

test("live Code Review checkout rejects foreign identity and expired interactions", async () => {
    const cwd = await fileCheckoutFixture.checkout();
    try {
        await withLiveWorkspaceInteraction(
            {
                type: "code_review",
                prompt: "Review code.",
                _meta: { diffText: "patch", executionCwd: cwd, targetBranch: "main" },
            },
            async ({ service, reference, settle }) => {
                const review = await service.getLiveCodeReview(reference);
                assertEquals(
                    (await service.getLiveCodeReviewSource(reference))?.revision,
                    review?.request.codeReview.documentRevision,
                );
                for (const invalid of [
                    { ...reference, projectId: "other" },
                    { ...reference, runwieldSessionId: "other" },
                    { ...reference, interactionId: "other" },
                ]) {
                    assertEquals(await service.getLiveCodeReviewSource(invalid), undefined);
                    assertEquals(await service.getLiveCodeReview(invalid), null);
                }
                await settle();
                assertEquals(await service.getLiveCodeReviewSource(reference), undefined);
                assertEquals(await service.getLiveCodeReview(reference), null);
            },
            cwd,
        );
    } finally {
        await fsRm(cwd, { recursive: true, force: true });
    }
});

for (const type of ["text", "code_review"]) {
    test(`an interaction without execution context cannot expose a checkout (${type})`, async () => {
        await withLiveWorkspaceInteraction(
            { type, prompt: "Review code.", _meta: { diffText: "patch" } },
            async ({ service, reference }) => {
                assertEquals(await service.getLiveCodeReviewSource(reference), undefined);
                const review = await service.getLiveCodeReview(reference);
                if (type === "code_review") assertEquals(review.request.codeReview.rawPatch, "patch");
                else assertEquals(review, null);
            },
        );
    });
}
