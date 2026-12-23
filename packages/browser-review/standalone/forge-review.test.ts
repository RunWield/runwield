import { rm, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../../test-support/assertions.ts";
import type { PRRuntime } from "@plannotator/shared/pr-types.ts";
import { createReviewWorkspaceApp } from "../server/review-server.ts";
import { type PRReviewTarget, resolveReviewTargetWithForge } from "./review-target.ts";
import { defineGitFixture, git } from "../../../test-support/git-test-fixture.ts";
import { makeForgeFixture } from "../../../test-support/browser-review/forge-fixture.ts";
import { validateAiReviewResult } from "./ai-review.ts";
const fixture = defineGitFixture(async (cwd) => {
    await writeFile(`${cwd}/base.txt`, "base\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "base"]);
    await git(cwd, ["switch", "-c", "topic"]);
    await writeFile(`${cwd}/change.txt`, "change\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "topic"]);
    await git(cwd, ["switch", "main"]);
});
async function reviewFixture(cwd: string) {
    const forge = await makeForgeFixture(cwd);
    const target = await resolveReviewTargetWithForge(
        cwd,
        "https://github.com/org/repo/pull/1",
        forge.runtime,
        () => forge.runtime,
    );
    if (target.mode !== "pr") throw new Error("Expected PR target.");
    return { ...forge, target };
}

async function postReview(
    target: PRReviewTarget,
    options: Parameters<NonNullable<ReturnType<typeof createReviewWorkspaceApp>["forgeReview"]>["submit"]>[1],
) {
    const review = createReviewWorkspaceApp({
        cwd: target.projectRoot,
        token: "forge-review",
        reviewType: "code",
        reviewPayload: { standaloneReview: { mode: "pr" } },
    });
    try {
        if (!review.forgeReview) throw new Error("Expected a PR review.");
        return await review.forgeReview.submit(target, options);
    } finally {
        await review.cleanup();
    }
}

for (const action of ["comment", "approve"] as const) {
    test(`${action} submits its matching Forge action`, async () => {
        const cwd = await fixture.checkout();
        try {
            const { target, submissions } = await reviewFixture(cwd);
            const result = await postReview(target, { action, feedback: "notes", annotations: [] });
            assertEquals(result.status, "posted");
            assertStringIncludes(submissions[0], action === "comment" ? '"event":"COMMENT"' : '"event":"APPROVE"');
            assertStringIncludes(submissions[0], `"commit_id":"${target.metadata.headSha}"`);
        } finally {
            await rm(cwd, { recursive: true });
        }
    });
}
for (const { label, replacement, fence } of [
    { label: "plain replacement", replacement: "replacement", fence: "```" },
    {
        label: "fenced Markdown example",
        replacement: "````md\n```js\nexample()\n```\n````\nAfter the example.",
        fence: "`````",
    },
])
    test(`approval includes the complete ${label} without comment text`, async () => {
        const cwd = await fixture.checkout();
        try {
            const { target, submissions } = await reviewFixture(cwd);
            const result = await postReview(target, {
                action: "approve",
                feedback: "",
                annotations: [{ filePath: "change.txt", lineStart: 1, lineEnd: 2, suggestedCode: replacement }],
            });
            assertEquals(result.status, "posted");
            const submission = JSON.parse(submissions[0]);
            assertEquals(submission.event, "APPROVE");
            assertEquals(submission.comments, [
                {
                    path: "change.txt",
                    start_line: 1,
                    start_side: "RIGHT",
                    line: 2,
                    side: "RIGHT",
                    body: `${fence}suggestion\n${replacement}\n${fence}`,
                },
            ]);
        } finally {
            await rm(cwd, { recursive: true });
        }
    });
test("changed PR head refuses posting", async () => {
    const cwd = await fixture.checkout();
    try {
        const { target, submissions, moveHead } = await reviewFixture(cwd);
        moveHead(await git(cwd, ["rev-parse", "main"]));
        const result = await postReview(target, { action: "approve", feedback: "", annotations: [] });
        assertEquals(result.status, "refused");
        assertStringIncludes(result.message, "head changed");
        assertEquals(submissions, []);
    } finally {
        await rm(cwd, { recursive: true });
    }
});
test("GitLab partial review retains failed comment text", async () => {
    const cwd = await fixture.checkout();
    try {
        const { target } = await reviewFixture(cwd);
        const head = target.metadata.headSha;
        const base = target.metadata.baseSha;
        const runtime: PRRuntime = {
            runCommand: (_cmd, args) =>
                Promise.resolve({
                    exitCode: 0,
                    stderr: "",
                    stdout: args[1].endsWith("raw_diffs")
                        ? "patch"
                        : JSON.stringify({
                              title: "MR",
                              author: { username: "user" },
                              target_branch: "main",
                              source_branch: "topic",
                              diff_refs: { base_sha: base, start_sha: base, head_sha: head },
                              sha: head,
                              web_url: "https://gitlab.com/org/repo/-/merge_requests/1",
                          }),
                }),
            runCommandWithInput: (_cmd, args) =>
                Promise.resolve({
                    exitCode: args[1].endsWith("discussions") ? 1 : 0,
                    stderr: "discussion refused",
                    stdout: args[1].endsWith("discussions") ? "HTTP/2.0 422 Refused\r\n\r\n{}" : "{}",
                }),
        };
        const glTarget: PRReviewTarget = {
            ...target,
            runtime,
            ref: { platform: "gitlab", host: "gitlab.com", projectPath: "org/repo", iid: 1 },
            metadata: {
                platform: "gitlab",
                host: "gitlab.com",
                projectPath: "org/repo",
                iid: 1,
                title: "MR",
                author: "user",
                baseBranch: "main",
                headBranch: "topic",
                baseSha: base,
                headSha: head,
                url: "https://gitlab.com/org/repo/-/merge_requests/1",
            },
        };
        const result = await postReview(glTarget, {
            action: "comment",
            feedback: "body posted",
            annotations: [{ filePath: "a.ts", lineEnd: 2, text: "Do not lose this text" }],
        });
        assertEquals(result.status, "partial");
        assertStringIncludes(result.message, "Do not lose this text");
        assertStringIncludes(result.message, "discussion refused");
    } finally {
        await rm(cwd, { recursive: true });
    }
});
test("local PR worktree edits prevent Forge posting even when remote head is unchanged", async () => {
    const cwd = await fixture.checkout();
    try {
        const { target, submissions } = await reviewFixture(cwd);
        await git(cwd, ["switch", "topic"]);
        const { ensureReviewWorktree } = await import("./review-worktree.ts");
        // A branch target reuses this real checkout. PR posting then checks its Git facts.
        const branchTarget = { ...target, mode: "branch" as const, branch: "topic", worktree: undefined };
        target.worktree = await ensureReviewWorktree(branchTarget);
        await writeFile(`${cwd}/change.txt`, "local Engineer edit\n");
        const result = await postReview(target, { action: "comment", feedback: "notes", annotations: [] });
        assertEquals(result.status, "refused");
        assertStringIncludes(result.message, "Push the Engineer changes");
        assertEquals(submissions, []);
    } finally {
        await rm(cwd, { recursive: true });
    }
});

test("cancel during metadata lookup prevents Forge submission", async () => {
    const cwd = await fixture.checkout();
    try {
        const { target, submissions } = await reviewFixture(cwd);
        const controller = new AbortController();
        const original = target.runtime;
        target.runtime = {
            ...original,
            runCommand: async (cmd, args) => {
                const result = await original.runCommand(cmd, args);
                controller.abort();
                return result;
            },
        };
        const { assertRejects } = await import("../../../test-support/assertions.ts");
        await assertRejects(() =>
            postReview(target, {
                action: "approve",
                feedback: "",
                annotations: [],
                signal: controller.signal,
            }),
        );
        assertEquals(submissions, []);
    } finally {
        await rm(cwd, { recursive: true });
    }
});

test("AI findings post as inline, file-level, and general comments through the real Forge adapter", async () => {
    const cwd = await fixture.checkout();
    try {
        const { target, submissions } = await reviewFixture(cwd);
        const patch =
            "diff --git a/change.txt b/change.txt\n--- a/change.txt\n+++ b/change.txt\n@@ -1,2 +1,2 @@\n-old\n-before\n+change\n+after\n";
        const findings = [
            { file: "change.txt", lineStart: 1, lineEnd: 1, title: "Inline finding" },
            { file: "change.txt", lineStart: 20, lineEnd: 20, title: "File finding" },
            { file: null, lineStart: null, lineEnd: null, title: "General finding" },
        ].map((finding) => ({
            ...finding,
            axis: "spec",
            severity: "issue",
            side: "new",
            body: "Keep the spec contract.",
        }));
        findings.push({
            file: "change.txt",
            lineStart: 1,
            lineEnd: 2,
            title: "Deleted range",
            axis: "spec",
            severity: "issue",
            side: "old",
            body: "Preserve both old values.",
        });
        const result = validateAiReviewResult(JSON.stringify({ schemaVersion: 1, specSource: "PR", findings }), {
            rawPatch: patch,
        });
        if (!result.ok) throw new Error(result.error);
        // JSON is the same boundary used by the page when it sends annotations to the review loop.
        const annotations = JSON.parse(JSON.stringify(result.value.annotations));
        assertEquals((await postReview(target, { action: "comment", feedback: "", annotations })).status, "posted");
        assertEquals(submissions.length, 3);
        const pending = JSON.parse(submissions[0]);
        assertEquals(pending.comments, [
            { path: "change.txt", line: 1, side: "RIGHT", body: annotations[0].text },
            { path: "change.txt", line: 2, start_line: 1, start_side: "LEFT", side: "LEFT", body: annotations[3].text },
        ]);
        const fileThread = JSON.parse(submissions[1]);
        assertEquals(fileThread.variables, {
            reviewId: "pending-review",
            path: "change.txt",
            body: annotations[1].text,
        });
        assertStringIncludes(fileThread.variables.body, "Location: change.txt:20 (new)");
        assertEquals(JSON.parse(submissions[2]), { event: "COMMENT", body: annotations[2].text });
    } finally {
        await rm(cwd, { recursive: true });
    }
});
