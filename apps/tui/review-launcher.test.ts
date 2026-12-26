import { rmdir as fsRmdir } from "node:fs/promises";
import { captureForegroundProcess } from "@runwield/resources/process";
import { test } from "node:test";
import { rejects } from "node:assert/strict";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    rename as fsRename,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import process from "node:process";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import type { BrowserPort } from "@runwield/resources/browser";
import { HostedSession } from "@runwield/session-runtime/host";
import type { ReviewDecisionValue, ReviewServerOutput } from "@runwield/session-runtime/interactions";
import { defineCommittedGitFixture } from "../../test-support/git-test-fixture.ts";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { createUiApiFixture } from "./ui-api-test-fixture.ts";
import { createTuiInteractionAdapter } from "./runtime-interaction-adapter.ts";
import { captureWorktreeReview, getWorktreeReviewDiff } from "@runwield/projects";
import {
    startArtifactReadSurface,
    startCodeReviewSurface,
    startPlanReviewSurface,
    stopActiveReviewSurfaces,
} from "@runwield/browser-review/review-launcher";

interface PlanDecision {
    [key: string]: ReviewDecisionValue;
    approved: boolean;
    feedback: string;
    exit: boolean;
    canceled: boolean;
}

interface CodeDecision extends PlanDecision {
    annotations: ReviewDecisionValue[];
}

const codeReviewGitFixture = defineCommittedGitFixture();

function recordingBrowser(opened: boolean): BrowserPort & { urls: string[] } {
    const urls: string[] = [];
    return {
        urls,
        open(url) {
            urls.push(url);
            return Promise.resolve(opened);
        },
    };
}

function reviewLauncherTest(name: string, run: (projectRoot: string) => Promise<void>): void {
    test(name, () =>
        withProcessGlobalTestLock(async () => {
            const previous = process.env["WLD_WORKSPACE_DISABLE_BUILT_SERVER"];
            const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-review-launcher-"));
            process.env["WLD_WORKSPACE_DISABLE_BUILT_SERVER"] = "1";
            try {
                await run(projectRoot);
            } finally {
                await stopActiveReviewSurfaces();
                await fsRm(projectRoot, { recursive: true }).catch(() => {});
                if (previous === undefined) delete process.env["WLD_WORKSPACE_DISABLE_BUILT_SERVER"];
                else process.env["WLD_WORKSPACE_DISABLE_BUILT_SERVER"] = previous;
            }
        }),
    );
}

async function runGit(cwd: string, args: string[]): Promise<string> {
    const result = await captureForegroundProcess("git", { cwd, args });
    if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
}

reviewLauncherTest("Plan Review reports its real Workspace URL before opening the browser", async (projectRoot) => {
    const surfaces: Array<{ url: string; opened: boolean }> = [];
    let browserCalls = 0;
    const browser: BrowserPort = {
        open(url) {
            browserCalls += 1;
            assertEquals(surfaces, [{ url, opened: false }]);
            return Promise.resolve(true);
        },
    };
    const server = await startPlanReviewSurface<PlanDecision>({
        cwd: projectRoot,
        plan: "# Plan",
        planPath: "docs/plans/example.md",
        browser,
        onSurfaceReady: (surface) => {
            surfaces.push(surface);
        },
    });
    const decision = server.waitForDecision();
    await server.stop();

    assertEquals(surfaces, [{ url: server.url, opened: false }]);
    assertEquals(browserCalls, 1);
    assertEquals(server.opened, true);
    assertEquals(await decision, { approved: false, feedback: "", exit: true, canceled: true });
});

reviewLauncherTest("artifact reads run the real Workspace server without launching a browser", async (projectRoot) => {
    const browser = recordingBrowser(false);
    const server = await startArtifactReadSurface<PlanDecision>({
        cwd: projectRoot,
        markdown: "# Read Me",
        artifactKind: "work-record",
        title: "Read Me",
        path: "docs/work-records/read-me.md",
        notices: ["NOTICE: maintenance"],
        browser,
    });

    const html = await (await fetch(server.url)).text();
    const decision = server.waitForDecision();
    await server.stop();

    assertEquals(server.opened, false);
    assertEquals(browser.urls, [server.url]);
    assertStringIncludes(html, "artifact-read");
    assertStringIncludes(html, "Read Me");
    assertEquals(await decision, { approved: false, feedback: "", exit: true, canceled: true });
});

reviewLauncherTest(
    "Plan Review exposes trusted execution policy through the real Workspace payload",
    async (projectRoot) => {
        const server = await startPlanReviewSurface<PlanDecision>({
            cwd: projectRoot,
            plan: "# Plan\n",
            frontmatter: {
                classification: "PLANNED_CHANGE",
                executionAgent: "frontend-engineer",
                collaborationRecommendation: "pair",
            },
            browser: recordingBrowser(false),
        });
        const html = await (await fetch(server.url)).text();
        const decision = server.waitForDecision();
        await server.stop();

        assertStringIncludes(html, '"classification":"PLANNED_CHANGE"');
        assertStringIncludes(html, '"executionAgent":"frontend-engineer"');
        assertStringIncludes(html, '"collaborationRecommendation":"pair"');
        assertEquals(await decision, { approved: false, feedback: "", exit: true, canceled: true });
    },
);

reviewLauncherTest("revised Plan Review exposes its initial Plan baseline", async (projectRoot) => {
    const server = await startPlanReviewSurface<PlanDecision>({
        cwd: projectRoot,
        plan: "# Revised Plan\n\nNew approach\n",
        previousPlan: "# Initial Plan\n\nOld approach\n",
        changed: true,
        browser: recordingBrowser(false),
    });
    const html = await (await fetch(server.url)).text();
    const decision = server.waitForDecision();
    await server.stop();

    assertStringIncludes(html, '"previousPlan":"# Initial Plan\\n\\nOld approach\\n"');
    assertStringIncludes(html, '"plan":"# Revised Plan');
    assertStringIncludes(html, '"changed":true');
    assertEquals(await decision, { approved: false, feedback: "", exit: true, canceled: true });
});

reviewLauncherTest("standalone Plan conversation reuses one token page across agent revisions", async (projectRoot) => {
    const browser = recordingBrowser(true);
    const conversation = {
        id: "conversation-fixture",
        agentLabel: "Architect",
        revision: 0,
        events: [] as Array<{
            type: "assistant_text_delta";
            delta: string;
            messageId: string;
            agentName: string;
        }>,
    };
    const first = await startPlanReviewSurface<PlanDecision>({
        cwd: projectRoot,
        plan: "# Initial Plan\n",
        reviewConversation: conversation,
        agentLabel: "Architect",
        browser,
    });
    const token = new URL(first.url).searchParams.get("token") || "";
    const firstDecision = first.waitForDecision();
    const response = await fetch(`${new URL(first.url).origin}/api/review/deny?token=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-runwield-review-token": token },
        body: JSON.stringify({
            approved: false,
            conversationTurn: true,
            feedback: "Clarify the delivery boundary.",
        }),
    });
    assertEquals(response.status, 200);
    const expectedDecision: Partial<PlanDecision> = {
        approved: false,
        conversationTurn: true,
        feedback: "Clarify the delivery boundary.",
        annotations: [],
        plan: undefined,
        savedPath: undefined,
    };
    assertEquals(await firstDecision, expectedDecision);

    conversation.events.push({
        type: "assistant_text_delta",
        delta: "I clarified the delivery boundary.",
        messageId: "architect-reply",
        agentName: "Architect",
    });
    const revised = await startPlanReviewSurface<PlanDecision>({
        cwd: projectRoot,
        plan: "# Revised Plan\n\nClear delivery boundary.\n",
        previousPlan: "# Initial Plan\n",
        reviewConversation: conversation,
        agentLabel: "Architect",
        browser,
    });
    const status = await (
        await fetch(`${new URL(first.url).origin}/api/review/conversation?token=${encodeURIComponent(token)}`, {
            headers: { "x-runwield-review-token": token },
        })
    ).json();

    assertEquals(revised.url, first.url);
    assertEquals(revised.opened, false);
    assertEquals(browser.urls, [first.url]);
    assertEquals(status.agentLabel, "Architect");
    assertEquals(status.revision, 1);
    assertEquals(status.plan, "# Revised Plan\n\nClear delivery boundary.\n");
    assertEquals(status.events[0].delta, "I clarified the delivery boundary.");

    const revisedDecision = revised.waitForDecision();
    await revised.stop();
    assertEquals(await revisedDecision, { approved: false, feedback: "", exit: true, canceled: true });
});

reviewLauncherTest("disposing one Session closes only its own Plan review after reuse", async (projectRoot) => {
    const session = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
    const other = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
    const lookup = { planId: "epic-id", planningAgentName: "architect" };
    const browser = recordingBrowser(false);
    try {
        const reviewConversation = session.getPlanReviewConversation(lookup);
        const first = await startPlanReviewSurface<PlanDecision>({
            cwd: projectRoot,
            plan: "# Epic\n",
            reviewConversation,
            browser,
        });
        const another = await startPlanReviewSurface<PlanDecision>({
            cwd: projectRoot,
            plan: "# Same Epic in another Session\n",
            reviewConversation: other.getPlanReviewConversation(lookup),
            browser,
        });
        const endpoint = new URL(first.url);
        endpoint.pathname = "/api/review/deny";
        const decision = first.waitForDecision();
        const response = await fetch(endpoint, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ approved: false, conversationTurn: true, feedback: "Revise this Epic." }),
        });
        assertEquals(response.status, 200);
        await decision;
        const revised = await startPlanReviewSurface<PlanDecision>({
            cwd: projectRoot,
            plan: "# Revised Epic\n",
            reviewConversation: session.getPlanReviewConversation(lookup),
            browser,
        });
        assertEquals(revised.url, first.url);
        assertEquals(browser.urls, [first.url, another.url]);
        const pending = revised.waitForDecision();
        await Promise.all([session.dispose(), session.dispose()]);
        assertEquals(await pending, { approved: false, feedback: "", exit: true, canceled: true });
        assertEquals((await fetch(first.url)).ok, false);
        assertStringIncludes(await (await fetch(another.url)).text(), "Same Epic in another Session");
        await other.dispose();
        assertEquals(
            await fetch(another.url).then(
                (page) => page.ok,
                () => false,
            ),
            false,
        );
    } finally {
        await Promise.all([session.dispose(), other.dispose()]);
    }
});

reviewLauncherTest("Session disposal closes a Plan review while the browser is still opening", async (projectRoot) => {
    const session = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
    const openingUrl = Promise.withResolvers<string>();
    const opened = Promise.withResolvers<boolean>();
    const launching = startPlanReviewSurface<PlanDecision>({
        cwd: projectRoot,
        plan: "# Epic",
        reviewConversation: session.getPlanReviewConversation({ planId: "epic-id", planningAgentName: "architect" }),
        browser: {
            open(url) {
                openingUrl.resolve(url);
                return opened.promise;
            },
        },
    });
    const canceled = rejects(launching, { name: "AbortError" });
    try {
        const url = await Promise.race([
            openingUrl.promise,
            launching.then(() => {
                throw new Error("The browser opener did not start");
            }),
        ]);
        assertEquals((await fetch(url)).ok, true);
        await session.dispose();
        assertEquals(
            await fetch(url).then(
                (page) => page.ok,
                () => false,
            ),
            false,
        );
    } finally {
        opened.resolve(true);
        await session.dispose();
        await canceled;
    }
});

reviewLauncherTest(
    "standalone Code Review conversation reloads a revised patch in one token page",
    async (projectRoot) => {
        const browser = recordingBrowser(true);
        const conversation = {
            id: "code-conversation-fixture",
            agentLabel: "Reviewer Feedback Engineer",
            revision: 0,
            events: [] as Array<{
                type: "assistant_text_delta";
                delta: string;
                messageId: string;
                agentName: string;
            }>,
        };
        const first = await startCodeReviewSurface<CodeDecision>({
            rawPatch: "diff --git a/a.ts b/a.ts\n+first",
            gitRef: "fixture diff",
            agentCwd: projectRoot,
            reviewConversation: conversation,
            browser,
        });
        const token = new URL(first.url).searchParams.get("token") || "";
        const firstDecision = first.waitForDecision();
        const response = await fetch(
            `${new URL(first.url).origin}/api/review/deny?token=${encodeURIComponent(token)}`,
            {
                method: "POST",
                headers: { "content-type": "application/json", "x-runwield-review-token": token },
                body: JSON.stringify({
                    reviewRevision: 0,
                    approved: false,
                    conversationTurn: true,
                    feedback: "Rename the helper.",
                    annotations: [],
                }),
            },
        );
        assertEquals(response.status, 200);
        const actualFirstDecision: Partial<CodeDecision> = await firstDecision;
        assertEquals(actualFirstDecision, {
            approved: false,
            conversationTurn: true,
            feedback: "Rename the helper.",
            annotations: [],
            plan: undefined,
            savedPath: undefined,
        });

        conversation.events.push({
            type: "assistant_text_delta",
            delta: "I renamed the helper.",
            messageId: "engineer-reply",
            agentName: "Reviewer Feedback Engineer",
        });
        const revisedPatch = "diff --git a/a.ts b/a.ts\n-first\n+renamed";
        const revised = await startCodeReviewSurface<CodeDecision>({
            rawPatch: revisedPatch,
            gitRef: "fixture diff",
            agentCwd: projectRoot,
            reviewConversation: conversation,
            browser,
        });
        const status = await (
            await fetch(`${new URL(first.url).origin}/api/review/conversation?token=${encodeURIComponent(token)}`, {
                headers: { "x-runwield-review-token": token },
            })
        ).json();

        assertEquals(revised.url, first.url);
        assertEquals(revised.opened, false);
        assertEquals(browser.urls, [first.url]);
        assertEquals(status.revision, 1);
        assertEquals(status.rawPatch, revisedPatch);
        assertEquals(status.events[0].delta, "I renamed the helper.");

        const revisedDecision = revised.waitForDecision();
        await revised.stop();
        assertEquals(await revisedDecision, {
            approved: false,
            feedback: "",
            annotations: [],
            exit: true,
            canceled: true,
        });
    },
);

reviewLauncherTest("reloading Code Review recomputes the proposed branch patch", async (projectRoot) => {
    await runGit(projectRoot, ["init", "-b", "main"]);
    await runGit(projectRoot, ["config", "user.email", "runwield@example.com"]);
    await runGit(projectRoot, ["config", "user.name", "RunWield Test"]);
    await fsWriteFile(`${projectRoot}/review.ts`, "export const label = 'base';\n");
    await runGit(projectRoot, ["add", "review.ts"]);
    await runGit(projectRoot, ["commit", "-m", "fixture base"]);
    await runGit(projectRoot, ["branch", "target"]);
    await runGit(projectRoot, ["switch", "-c", "execution"]);
    await fsWriteFile(`${projectRoot}/review.ts`, "export const label = 'first';\n");

    const server = await startCodeReviewSurface<CodeDecision>({
        rawPatch: "stale patch",
        gitRef: "fixture diff",
        agentCwd: projectRoot,
        readCodeReviewSnapshot: () => captureWorktreeReview(projectRoot, "target"),
        browser: recordingBrowser(false),
    });
    const loadReview = async () => {
        const response = await fetch(server.url);
        const html = await response.text();
        const embedded = html.match(/<script[^>]*data-code-review-payload[^>]*>([\s\S]*?)<\/script>/)?.[1] || "{}";
        return { response, html, payload: JSON.parse(embedded) };
    };
    const reviewUrl = new URL(server.url);
    const approve = (reviewRevision: number) =>
        fetch(new URL(`/api/review/feedback${reviewUrl.search}`, reviewUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ approved: true, reviewRevision }),
        });
    const original = await loadReview();
    assertStringIncludes(original.payload.rawPatch, "+export const label = 'first';");
    await runGit(projectRoot, ["add", "review.ts"]);
    await runGit(projectRoot, ["commit", "-m", "advance target"]);
    await runGit(projectRoot, ["update-ref", "refs/heads/target", "HEAD"]);
    await fsWriteFile(`${projectRoot}/review.ts`, "export const label = 'second';\n");
    const rejectedBeforeReload = await approve(original.payload.reviewRevision);
    assertEquals(rejectedBeforeReload.status, 409);
    assertStringIncludes(await rejectedBeforeReload.text(), "The diff changed");
    const expectedPatch = await getWorktreeReviewDiff(projectRoot, "target");
    const { response, html, payload } = await loadReview();

    assertEquals(response.status, 200);
    assertEquals(payload.rawPatch, expectedPatch);
    assertStringIncludes(html, "-export const label = 'first';");
    assertStringIncludes(html, "+export const label = 'second';");
    assertEquals(html.includes("label = 'base'"), false);
    assertEquals(html.includes("stale patch"), false);
    assertEquals(html.includes("targetBranch"), false);
    assertEquals(html.includes(projectRoot), false);
    assertEquals((await approve(original.payload.reviewRevision)).status, 409);
    assertEquals((await loadReview()).payload.reviewRevision, payload.reviewRevision);

    const indexPath = `${projectRoot}/.git/index`;
    const savedIndexPath = `${projectRoot}/.git/index.saved`;
    await fsRename(indexPath, savedIndexPath);
    await fsMkdir(indexPath);
    try {
        const unavailable = await loadReview();
        assertEquals(unavailable.response.status, 500);
        assertStringIncludes(unavailable.html, "The current diff is unavailable");
        assertEquals((await approve(payload.reviewRevision)).status, 409);
    } finally {
        await fsRmdir(indexPath);
        await fsRename(savedIndexPath, indexPath);
    }
    assertEquals((await approve(payload.reviewRevision)).status, 200);
    assertEquals((await server.waitForDecision()).approved, true);

    const unrelatedRoot = await fsMkdtemp(join(tmpdir(), "runwield-unrelated-review-target-"));
    try {
        await runGit(unrelatedRoot, ["init", "-b", "target"]);
        await runGit(unrelatedRoot, ["config", "user.email", "runwield@example.com"]);
        await runGit(unrelatedRoot, ["config", "user.name", "RunWield Test"]);
        await fsWriteFile(`${unrelatedRoot}/unrelated.ts`, "export const unrelated = true;\n");
        await runGit(unrelatedRoot, ["add", "unrelated.ts"]);
        await runGit(unrelatedRoot, ["commit", "-m", "unrelated target"]);
        await runGit(projectRoot, ["fetch", unrelatedRoot, "+target:refs/heads/target"]);

        const invalidResponse = await fetch(server.url);
        const invalidHtml = await invalidResponse.text();
        assertEquals(invalidResponse.status, 500);
        assertEquals(invalidHtml.includes("stale patch"), false);
    } finally {
        await fsRm(unrelatedRoot, { recursive: true });
        await server.stop();
    }
});

reviewLauncherTest("TUI Code Review interaction keeps planTitle through the real Workspace payload", async () => {
    const projectRoot = await codeReviewGitFixture.checkout({ prefix: "runwield-code-review-" });
    const ui = createUiApiFixture();
    try {
        await fsWriteFile(`${projectRoot}/change.ts`, "export const changed = true;\n");
        const comparison = await captureWorktreeReview(projectRoot, "main");
        const abort = new AbortController();
        let inspectPayload = Promise.resolve();
        const browser: BrowserPort = {
            open(url) {
                inspectPayload = (async () => {
                    try {
                        const token = new URL(url).searchParams.get("token") || "";
                        const html = await (await fetch(url)).text();
                        assertStringIncludes(html, '"planTitle":"Readable Plan Title"');
                        assertStringIncludes(html, '"autoStart":true');
                        assertStringIncludes(html, '"untrackedFiles":["change.ts"]');
                        const embedded =
                            html.match(/<script[^>]*data-code-review-payload[^>]*>([\s\S]*?)<\/script>/)?.[1] || "{}";
                        const { reviewRevision } = JSON.parse(embedded);
                        const response = await fetch(
                            `${new URL(url).origin}/api/review/deny?token=${encodeURIComponent(token)}`,
                            {
                                method: "POST",
                                headers: {
                                    "content-type": "application/json",
                                    "x-runwield-review-token": token,
                                },
                                body: JSON.stringify({ feedback: "Not yet.", reviewRevision }),
                            },
                        );
                        assertEquals(response.status, 200);
                    } catch (error) {
                        abort.abort();
                        throw error;
                    }
                })();
                return Promise.resolve(false);
            },
        };
        const adapter = createTuiInteractionAdapter(ui.uiAPI, { browser });
        const response = await adapter.requestInteraction(
            {
                type: "code_review",
                prompt: "Review the code changes.",
                _meta: {
                    planName: "show-plan-title",
                    planTitle: "Readable Plan Title",
                    diffText: comparison.diff,
                    sourceTrees: comparison,
                    executionCwd: projectRoot,
                    readCodeReviewSnapshot: () => captureWorktreeReview(projectRoot, "main"),
                    guidedReview: {
                        mode: "auto",
                        autoStart: true,
                        manualAvailable: true,
                        reasons: ["fixture"],
                        stats: {
                            changedFiles: 1,
                            changedLines: 1,
                            addedLines: 1,
                            removedLines: 0,
                            meaningfulAreas: ["src"],
                            lowSignalOnly: false,
                            paths: ["change.ts"],
                        },
                        score: 4,
                    },
                },
            },
            abort.signal,
        );
        await inspectPayload;
        assertEquals(response, {
            outcome: "selected",
            _meta: { approved: false, feedback: "Not yet.", annotations: [], canceled: false, exit: false },
        });
    } finally {
        ui.close();
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
    }
});

reviewLauncherTest("review server startup output reaches the caller", async (projectRoot) => {
    const output: ReviewServerOutput[] = [];
    const server = await startPlanReviewSurface<PlanDecision>({
        cwd: projectRoot,
        plan: "# Plan",
        browser: recordingBrowser(false),
        onOutput: (entry) => output.push(entry),
    });
    await server.stop();

    assertEquals(
        output.some((entry) => entry.stream === "stdout" && entry.text.includes("Listening on http://")),
        true,
    );
});

reviewLauncherTest("global cleanup stops every real review surface", async (projectRoot) => {
    const planServer = await startPlanReviewSurface<PlanDecision>({
        cwd: projectRoot,
        plan: "# Plan",
        browser: recordingBrowser(false),
    });
    const codeServer = await startCodeReviewSurface<CodeDecision>({
        rawPatch: "diff --git a/a.ts b/a.ts\n+change",
        gitRef: "fixture diff",
        agentCwd: projectRoot,
        browser: recordingBrowser(false),
    });
    const planDecision = planServer.waitForDecision();
    const codeDecision = codeServer.waitForDecision();

    await stopActiveReviewSurfaces();

    assertEquals(await planDecision, { approved: false, feedback: "", exit: true, canceled: true });
    assertEquals(await codeDecision, {
        approved: false,
        feedback: "",
        annotations: [],
        exit: true,
        canceled: true,
    });
});

reviewLauncherTest("Plan, Code and artifact reviews share an origin and decide independently", async (projectRoot) => {
    const browser = recordingBrowser(false);
    const plan = await startPlanReviewSurface<PlanDecision>({ cwd: projectRoot, plan: "# Shared Plan", browser });
    const code = await startCodeReviewSurface<CodeDecision>({
        agentCwd: projectRoot,
        rawPatch: "",
        gitRef: "fixture",
        browser,
    });
    const artifact = await startArtifactReadSurface<PlanDecision>({
        cwd: projectRoot,
        markdown: "# Shared artifact",
        artifactKind: "report",
        title: "Artifact",
        browser,
    });
    const planUrl = new URL(plan.url);
    const codeUrl = new URL(code.url);
    assertEquals(planUrl.origin, codeUrl.origin);
    assertEquals(new URL(artifact.url).origin, planUrl.origin);
    assertEquals(planUrl.searchParams.get("token") === codeUrl.searchParams.get("token"), false);
    for (const surface of [plan, code]) {
        const page = new URL(surface.url);
        const decision = surface.waitForDecision();
        const response = await fetch(new URL(`/api/review/decision${page.search}`, page), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ feedback: page.pathname, ...(surface === code && { reviewRevision: 0 }) }),
        });
        assertEquals(response.status, 200);
        await response.text();
        assertEquals((await decision).approved, true);
        assertEquals((await decision).feedback, page.pathname);
    }
    assertStringIncludes(await (await fetch(artifact.url)).text(), "Shared artifact");
});

reviewLauncherTest(
    "stopping Code Review cancels only its decision and leaves Plan Review working",
    async (projectRoot) => {
        const browser = recordingBrowser(false);
        const plan = await startPlanReviewSurface<PlanDecision>({
            cwd: projectRoot,
            plan: "# Surviving Plan",
            browser,
        });
        const code = await startCodeReviewSurface<CodeDecision>({
            agentCwd: projectRoot,
            rawPatch: "",
            gitRef: "fixture",
            browser,
        });
        assertEquals(new URL(plan.url).origin, new URL(code.url).origin);
        const decision = code.waitForDecision();
        await code.stop();
        assertEquals(await decision, { approved: false, feedback: "", annotations: [], exit: true, canceled: true });
        const stopped = await fetch(code.url);
        assertEquals(stopped.status, 401);
        await stopped.text();
        assertStringIncludes(await (await fetch(plan.url)).text(), "Surviving Plan");
    },
);
