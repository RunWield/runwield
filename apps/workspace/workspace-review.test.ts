import type { GuidedReviewUsage } from "@runwield/browser-review/guided-review-protocol";
import type { GuideCostTotals } from "@runwield/browser-review/routes/api/review-agent-handlers";
import type { ReviewServerOutput } from "@runwield/session-runtime/interactions";

import {
    removeExecutableFixtureDirectory,
    writeRuntimeExecutableFixture,
} from "../../test-support/runtime-executable-fixture.ts";
import { delimiter } from "node:path";
import { createHash } from "node:crypto";
import { bunEvalArgs } from "../../test-support/runtime-source-args.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { getCwd } from "@runwield/resources/home";
import { test } from "node:test";
import process from "node:process";
import { captureWorktreeReview } from "@runwield/projects";
import { defineGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";
import { encodeGuidedReviewMetadata } from "@runwield/browser-review/guided-review-protocol";

import { RUNWIELD_ROOT } from "@runwield/resources/runtime-root";
import "./server/plan-adapter.ts";

import { createWorkspaceApp } from "./server.ts";
import { createReviewWorkspaceApp, startReviewWorkspaceServer } from "@runwield/browser-review/server/review-server";

import {
    createReviewAgentState,
    cleanupReviewAgentState,
    reviewAgentApi,
    runWldJobCommand,
} from "@runwield/browser-review/routes/api/review-agent-handlers";

import {
    registerReviewDecisionPromise,
    unregisterReviewDecision,
} from "@runwield/browser-review/routes/api/review-handlers";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import {
    makeToolProjectFixture,
    withWorkflowMetricsFixture,
} from "../../test-support/integration/tools/testing/tool-metrics-fixture.ts";

interface GuideCommandFixture {
    stdout: string;
    stderr?: string[];
    gatePath?: string;
    exitCode?: number;
}

interface GuideJobIdentity {
    id: string;
}

interface GuideJobInfo extends GuideJobIdentity {
    status?: string;
    usageState?: string;
    tokens?: GuidedReviewUsage | null;
    cost?: GuideCostTotals | null;
}

interface GuideJobLaunchResponse {
    job: GuideJobIdentity;
}

interface GuideJobsResponse {
    jobs: GuideJobInfo[];
}

interface GuideResponseBlock {
    type: string;
    id?: string;
}

interface GuideResponseSection {
    blocks: GuideResponseBlock[];
}

interface GuideResponse {
    schemaVersion: string;
    sections: GuideResponseSection[];
}

interface UploadedImageResponse {
    path: string;
}

interface ReviewFileComparisonResponse {
    oldContent: string;
    newContent: string;
}

// Anchored to the shared runtime root, not process.cwd(): test realms share one
// process, so a concurrent file's chdir would otherwise pin this to its temp
// directory.
const TEST_PROJECT_ROOT = RUNWIELD_ROOT;
const REVIEW_AGENT_PROJECT_ROOT = makeToolProjectFixture("runwield-workspace-review-agent-");
const GUIDE_EVENT_PREFIX = "RUNWIELD_GUIDED_REVIEW_EVENT ";

const UNUSED_GUIDE_COMMAND = () => Promise.reject(new Error("Fixture guide command should not run."));

function makeGuideJson(title = "Fixture guide") {
    return JSON.stringify({
        schemaVersion: "1.0",
        title,
        sections: [
            {
                title: "Core",
                role: "core",
                blocks: [{ type: "diff", file: "src/a.js", summary: "Review the changed export." }],
            },
        ],
        everythingElse: [],
    });
}

function makeGuideReviewPayload() {
    return {
        rawPatch:
            "diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1,2 @@\n export const a = 1;\n+export const b = 2;\n",
    };
}

function shellQuote(value: string) {
    return process.platform === "win32" ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
}

async function writeGuideCommandFixture(path: string, fixture: GuideCommandFixture) {
    const source = `${path}.mjs`;
    await fsWriteFile(
        source,
        `
import { existsSync } from "node:fs";
const fixture = ${JSON.stringify(fixture)};
for await (const chunk of process.stdin) { void chunk; }
for (const line of fixture.stderr || []) process.stderr.write(line + "\\n");
while (fixture.gatePath && !existsSync(fixture.gatePath)) await new Promise(resolve => setTimeout(resolve, 20));
process.stdout.write(fixture.stdout + "\\n");
process.exitCode = fixture.exitCode || 0;
`,
    );
    return await writeRuntimeExecutableFixture(path, source);
}

async function runReviewGuideJob(state: ReturnType<typeof createReviewAgentState>) {
    const launch = await reviewAgentApi(
        new Request("http://localhost/api/agents/jobs", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ provider: "guide" }),
        }),
        new URL("http://localhost/api/agents/jobs"),
        state,
    );
    if (!launch) throw new Error("expected job launch response");
    const { job }: GuideJobLaunchResponse = await launch.json();
    await state.jobs.get(job.id)?.done;
    return state.jobs.get(job.id)?.info;
}

test("workspace static assets bypass token checks for tokenized pages", async () => {
    const app = createWorkspaceApp({ cwd: getCwd(), token: "secret" }).handler();
    for (const path of ["/tokens.css", "/components.css", "/workspace.css", "/theme.css", "/brand/logo.svg"]) {
        const response = await app(new Request(`http://localhost${path}`));
        assertEquals(response.status, 200);
    }
});

test("review request forwarding does not inherit server request abort signal", async () => {
    const script = `
        import { serveHttp } from "@runwield/resources/http-server";
        import { rebuildRequestWithHeaders } from "./packages/browser-review/server/request.ts";
        const server = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => {
            rebuildRequestWithHeaders(request, new Headers(request.headers));
            return new Response("ok");
        });
        await fetch(\`http://127.0.0.1:\${server.addr.port}\`);
        await server.shutdown();
    `;
    const output = await captureForegroundProcess(process.execPath, {
        args: bunEvalArgs(script),
        cwd: TEST_PROJECT_ROOT,
    });

    assertEquals(output.success, true);
    const stderr = new TextDecoder()
        .decode(output.stderr)
        .split("\n")
        .filter((line) => {
            if (line.includes("Download")) return false;
            return !line.includes("Blocking") || !line.includes("waiting for file lock on node_modules directory");
        })
        .join("\n");
    assertEquals(stderr, "");
});

test("review server reports stdout through its output callback", async () => {
    const output: ReviewServerOutput[] = [];
    const server = startReviewWorkspaceServer({
        cwd: getCwd(),
        token: "review-output",
        reviewPayload: { plan: "# Plan" },
        reviewType: "plan",
        onOutput: (entry) => output.push(entry),
    });

    await server.stop();

    assertEquals(output.length, 1);
    assertEquals(output[0].stream, "stdout");
    assertStringIncludes(output[0].text, "Listening on http://127.0.0.1:");
});

test("review page accepts Unicode Plan payloads", async () => {
    const token = "review-secret";
    const app = createReviewWorkspaceApp({
        cwd: getCwd(),
        token,
        reviewPayload: { plan: "# Café 🚀\n", planPath: "docs/plans/café.md" },
        reviewType: "plan",
    }).handler();

    const response = await app(new Request(`http://localhost/review/plan?token=${token}`));
    assertEquals(response.status, 200);
    assertStringIncludes(await response.text(), "Café 🚀");
});

test("artifact read page receives authenticated read-only payload", async () => {
    const token = "read-secret";
    const app = createReviewWorkspaceApp({
        cwd: getCwd(),
        token,
        reviewPayload: {
            surface: "artifact-read",
            markdown: "# Work Record\n\n## Summary\n\nRead-only.",
            artifactKind: "work-record",
            title: "Work Record",
            artifactPath: "docs/work-records/work-record.md",
            notices: ["NOTICE: superseded"],
        },
        reviewType: "plan",
    }).handler();

    const unauthorized = await app(new Request("http://localhost/review/plan"));
    assertEquals(unauthorized.status, 401);

    const response = await app(new Request(`http://localhost/review/plan?token=${token}`));
    assertEquals(response.status, 200);
    const html = await response.text();
    assertStringIncludes(html, "artifact-read");
    assertStringIncludes(html, "NOTICE: superseded");
});

test("artifact read Close resolves review exit without approval", async () => {
    const token = "read-close-secret";
    const app = createReviewWorkspaceApp({
        cwd: getCwd(),
        token,
        reviewPayload: { surface: "artifact-read", markdown: "# Plan", artifactKind: "plan", title: "Plan" },
        reviewType: "plan",
    }).handler();
    const { promise } = registerReviewDecisionPromise(token);

    const response = await app(
        new Request(`http://localhost/api/review/exit?token=${token}`, {
            method: "POST",
            headers: { "x-runwield-review-token": token, "content-type": "application/json" },
            body: JSON.stringify({ reviewType: "plan" }),
        }),
    );

    assertEquals(response.status, 200);
    assertEquals(await promise, { approved: false, feedback: "", exit: true });
    unregisterReviewDecision(token);
});

test("Plan review surfaces do not expose Guided Review APIs", async () => {
    const token = "plan-review-secret";
    const reviewApp = createReviewWorkspaceApp({
        cwd: getCwd(),
        token,
        reviewPayload: { plan: "# Plan" },
        reviewType: "plan",
    });
    const app = reviewApp.handler();

    const capabilities = await app(
        new Request(`http://localhost/api/agents/capabilities?token=${token}`, {
            headers: { "x-runwield-review-token": token },
        }),
    );
    assertEquals(capabilities.status, 404);

    const guide = await app(
        new Request(`http://localhost/api/guide/job-1?token=${token}`, {
            headers: { "x-runwield-review-token": token },
        }),
    );
    assertEquals(guide.status, 404);

    const widget = await app(
        new Request(`http://localhost/api/review/widgets/widget/index.html?token=${token}`, {
            headers: { "x-runwield-review-token": token },
        }),
    );
    assertEquals(widget.status, 404);
    await reviewApp.cleanup();
});

test("review guide and widget APIs require token and serve explainer state", async () => {
    const token = "guide-secret";
    const reviewApp = createReviewWorkspaceApp({
        cwd: getCwd(),
        token,
        reviewType: "code",
        reviewPayload: {
            rawPatch:
                "diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1,2 @@\n export const a = 1;\n+export const b = 2;\n",
            guidedReviewFixture: {
                schemaVersion: "1.0",
                title: "Fixture guide",
                sections: [
                    {
                        title: "Fixture",
                        role: "core",
                        blocks: [
                            { type: "diff", file: "src/a.js", summary: "Check the fixture diff." },
                            {
                                type: "widget",
                                id: "fixture",
                                entry: "index.html",
                                title: "Fixture",
                                html: '<!doctype html><link rel="stylesheet" href="widget.css"><img src="asset.svg" alt="fixture"><script src="widget.js"></script>',
                                assets: [
                                    {
                                        name: "asset.svg",
                                        contentType: "image/svg+xml",
                                        content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
                                    },
                                    {
                                        name: "widget.css",
                                        contentType: "text/css",
                                        content: "img{width:16px}",
                                    },
                                    {
                                        name: "widget.js",
                                        contentType: "application/javascript",
                                        content: "document.body.dataset.ready = 'true';",
                                    },
                                ],
                            },
                        ],
                    },
                ],
                everythingElse: [],
            },
        },
    });
    const app = reviewApp.handler();

    const denied = await app(new Request("http://localhost/api/agents/capabilities"));
    assertEquals(denied.status, 401);

    const launch = await app(
        new Request("http://localhost/api/agents/jobs", {
            method: "POST",
            headers: { "content-type": "application/json", "x-runwield-review-token": token },
            body: JSON.stringify({ provider: "guide" }),
        }),
    );
    assertEquals(launch.status, 202);
    const { job }: GuideJobLaunchResponse = await launch.json();

    let guide!: Response;
    for (let attempt = 0; attempt < 500; attempt += 1) {
        guide = await app(
            new Request(`http://localhost/api/guide/${job.id}`, {
                headers: { "x-runwield-review-token": token },
            }),
        );
        if (guide.status === 200) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assertEquals(guide.status, 200);
    const guideJson: GuideResponse = await guide.json();
    assertEquals(guideJson.schemaVersion, "1.0");
    const widgetId = guideJson.sections[0].blocks.find((block) => block.type === "widget")!.id;

    const widget = await app(
        new Request(`http://localhost/api/review/widgets/${widgetId}/index.html`, {
            headers: { "x-runwield-review-token": token },
        }),
    );
    assertEquals(widget.status, 200);
    const csp = widget.headers.get("content-security-policy") || "";
    assertStringIncludes(csp, "connect-src 'none'");
    assertStringIncludes(csp, "navigate-to 'none'");
    assertStringIncludes(csp, `http://localhost/api/review/widgets/${widgetId}/widget.css`);
    assertStringIncludes(csp, `http://localhost/api/review/widgets/${widgetId}/widget.js`);
    assertEquals(csp.includes("img-src 'self'"), false);
    const deniedAsset = await app(new Request(`http://localhost/api/review/widgets/${widgetId}/asset.svg`));
    assertEquals(deniedAsset.status, 401);
    const asset = await app(
        new Request(`http://localhost/api/review/widgets/${widgetId}/asset.svg`, {
            headers: { referer: `http://localhost/api/review/widgets/${widgetId}/index.html?token=${token}` },
        }),
    );
    assertEquals(asset.status, 200);
    assertEquals(asset.headers.get("content-type"), "image/svg+xml");
    const css = await app(
        new Request(`http://localhost/api/review/widgets/${widgetId}/widget.css`, {
            headers: { referer: `http://localhost/api/review/widgets/${widgetId}/index.html?token=${token}` },
        }),
    );
    assertEquals(css.status, 200);
    assertEquals(css.headers.get("content-type"), "text/css");
    const js = await app(
        new Request(`http://localhost/api/review/widgets/${widgetId}/widget.js`, {
            headers: { referer: `http://localhost/api/review/widgets/${widgetId}/index.html?token=${token}` },
        }),
    );
    assertEquals(js.status, 200);
    assertEquals(js.headers.get("content-type"), "application/javascript");
    await reviewApp.cleanup();
});

test("default review guide usage frames update a running job and remain after completion", async () => {
    // Mutates PATH, which every concurrently-running test's subprocesses inherit.
    await withProcessGlobalTestLock(async () => {
        const previousPath = process.env["PATH"];
        const previousCommand = process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
        const previousModel = process.env["RUNWIELD_GUIDED_REVIEW_MODEL"];
        const fixtureRoot = await fsMkdtemp(join(tmpdir(), "runwield-guide-usage-route-"));
        const binDir = join(fixtureRoot, "bin");
        const gatePath = join(fixtureRoot, "release");
        const commandPath = join(binDir, "wld");
        try {
            await fsMkdir(binDir, { recursive: true });
            const firstFrame = `${GUIDE_EVENT_PREFIX}${JSON.stringify({
                version: 2,
                type: "usage",
                usage: {
                    inputTokens: 1200,
                    outputTokens: 200,
                    cacheReadTokens: 30,
                    cacheWriteTokens: 4,
                    costUsd: 0.1,
                },
            })}`;
            const secondFrame = `${GUIDE_EVENT_PREFIX}${JSON.stringify({
                version: 2,
                type: "usage",
                usage: {
                    inputTokens: 40,
                    outputTokens: 50,
                    cacheReadTokens: 70,
                    cacheWriteTokens: 6,
                    costUsd: 0.025,
                },
            })}`;
            await writeGuideCommandFixture(commandPath, {
                stdout: makeGuideJson("Usage guide"),
                stderr: [
                    firstFrame,
                    secondFrame,
                    encodeGuidedReviewMetadata({
                        provider: "test-provider",
                        model: "test-model",
                        thinkingLevel: "high",
                    }).trim(),
                ],
                gatePath,
            });
            process.env["PATH"] = previousPath ? `${binDir}${delimiter}${previousPath}` : binDir;
            delete process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
            delete process.env["RUNWIELD_GUIDED_REVIEW_MODEL"];

            const state = createReviewAgentState({
                cwd: REVIEW_AGENT_PROJECT_ROOT,
                token: "usage-token",
                reviewPayload: makeGuideReviewPayload(),
                runGuideCommand: runWldJobCommand,
            });
            const launch = await reviewAgentApi(
                new Request("http://localhost/api/agents/jobs", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ provider: "guide" }),
                }),
                new URL("http://localhost/api/agents/jobs"),
                state,
            );
            assertEquals(launch?.status, 202);
            if (!launch) throw new Error("expected job launch response");
            const { job }: GuideJobLaunchResponse = await launch.json();

            let runningJob: GuideJobInfo | null | undefined = null;
            for (let attempt = 0; attempt < 500; attempt += 1) {
                const jobsResponse = await reviewAgentApi(
                    new Request("http://localhost/api/agents/jobs"),
                    new URL("http://localhost/api/agents/jobs"),
                    state,
                );
                const jobs: GuideJobsResponse = await jobsResponse?.json();
                runningJob = jobs.jobs.find((candidate) => candidate.id === job.id);
                if (runningJob?.cost?.usd === 0.125) break;
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assertEquals(runningJob?.status, "running");
            assertEquals(runningJob?.usageState, "available");
            assertEquals(runningJob?.tokens, {
                inputTokens: 1240,
                outputTokens: 250,
                cacheReadTokens: 100,
                cacheWriteTokens: 10,
                costUsd: 0.125,
            });
            assertEquals(runningJob?.cost, { usd: 0.125 });

            await fsWriteFile(gatePath, "ok");
            await state.jobs.get(job.id)?.done;
            const doneJob = state.jobs.get(job.id)?.info;
            assertEquals(doneJob?.status, "done");
            assertEquals(doneJob?.usageState, "available");
            assertEquals(doneJob?.tokens, runningJob?.tokens);
            assertEquals(doneJob?.providerName, "test-provider");
            assertEquals(doneJob?.model, "test-model");
            assertEquals(doneJob?.thinkingLevel, "high");
            await state.widgets.cleanup();
        } finally {
            if (previousPath === undefined) delete process.env["PATH"];
            else process.env["PATH"] = previousPath;
            if (previousCommand === undefined) delete process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
            else process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"] = previousCommand;
            if (previousModel === undefined) delete process.env["RUNWIELD_GUIDED_REVIEW_MODEL"];
            else process.env["RUNWIELD_GUIDED_REVIEW_MODEL"] = previousModel;
            await removeExecutableFixtureDirectory(fixtureRoot);
        }
    });
});

test("review guide jobs keep reported zero usage available", async () => {
    const state = createReviewAgentState({
        cwd: REVIEW_AGENT_PROJECT_ROOT,
        token: "zero-usage-token",
        reviewPayload: makeGuideReviewPayload(),
        runGuideCommand: (_prompt, _signal, _cwd, progress) => {
            progress?.onUsage?.({
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                costUsd: 0,
            });
            return Promise.resolve({ stdout: makeGuideJson("Zero usage guide"), provider: "wld", model: "wld" });
        },
    });
    const launch = await reviewAgentApi(
        new Request("http://localhost/api/agents/jobs", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ provider: "guide" }),
        }),
        new URL("http://localhost/api/agents/jobs"),
        state,
    );
    if (!launch) throw new Error("expected job launch response");
    const { job }: GuideJobLaunchResponse = await launch.json();
    await state.jobs.get(job.id)?.done;
    const doneJob = state.jobs.get(job.id)?.info;
    assertEquals(doneJob?.status, "done");
    assertEquals(doneJob?.usageState, "available");
    assertEquals(doneJob?.tokens, {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
    });
    assertEquals(doneJob?.cost, { usd: 0 });
    await state.widgets.cleanup();
});

test("custom review guide commands do not interpret unframed stderr usage-like text", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousCommand = process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
        const fixtureRoot = await fsMkdtemp(join(tmpdir(), "runwield-custom-guide-route-"));
        const commandPath = join(fixtureRoot, "custom guide");
        try {
            const executable = await writeGuideCommandFixture(commandPath, {
                stdout: makeGuideJson("Custom guide"),
                stderr: ['{"usage":{"inputTokens":999}}'],
            });
            process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"] = shellQuote(executable);

            const state = createReviewAgentState({
                cwd: REVIEW_AGENT_PROJECT_ROOT,
                token: "custom-no-usage-token",
                reviewPayload: makeGuideReviewPayload(),
                runGuideCommand: runWldJobCommand,
            });
            const doneJob = await runReviewGuideJob(state);
            assertEquals(doneJob?.status, "done");
            assertEquals(doneJob?.providerName, "custom");
            assertEquals(doneJob?.usageState, "unavailable");
            assertEquals(doneJob?.tokens, null);
            assertEquals(doneJob?.cost, null);
            await state.widgets.cleanup();
        } finally {
            if (previousCommand === undefined) delete process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
            else process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"] = previousCommand;
            await removeExecutableFixtureDirectory(fixtureRoot);
        }
    });
});

test("failed default review guide commands report subprocess stderr and keep partial usage", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousPath = process.env["PATH"];
        const previousCommand = process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
        const previousModel = process.env["RUNWIELD_GUIDED_REVIEW_MODEL"];
        const fixtureRoot = await fsMkdtemp(join(tmpdir(), "runwield-failed-guide-route-"));
        const binDir = join(fixtureRoot, "bin");
        const commandPath = join(binDir, "wld");
        try {
            await fsMkdir(binDir, { recursive: true });
            const usageFrame = `${GUIDE_EVENT_PREFIX}${JSON.stringify({
                version: 2,
                type: "usage",
                usage: {
                    inputTokens: 5,
                    outputTokens: 6,
                    cacheReadTokens: 7,
                    cacheWriteTokens: 8,
                    costUsd: 0.009,
                },
            })}`;
            await writeGuideCommandFixture(commandPath, {
                stdout: "",
                stderr: [usageFrame, "plain provider failure"],
                exitCode: 9,
            });
            process.env["PATH"] = previousPath ? `${binDir}${delimiter}${previousPath}` : binDir;
            delete process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
            delete process.env["RUNWIELD_GUIDED_REVIEW_MODEL"];

            const state = createReviewAgentState({
                cwd: REVIEW_AGENT_PROJECT_ROOT,
                token: "failed-usage-token",
                reviewPayload: makeGuideReviewPayload(),
                runGuideCommand: runWldJobCommand,
            });
            const failedJob = await runReviewGuideJob(state);
            assertEquals(failedJob?.status, "failed");
            assertEquals(failedJob?.error, "plain provider failure");
            assertEquals(failedJob?.usageState, "available");
            assertEquals(failedJob?.tokens, {
                inputTokens: 5,
                outputTokens: 6,
                cacheReadTokens: 7,
                cacheWriteTokens: 8,
                costUsd: 0.009,
            });
            assertEquals(failedJob?.cost, { usd: 0.009 });
            await state.widgets.cleanup();
        } finally {
            if (previousPath === undefined) delete process.env["PATH"];
            else process.env["PATH"] = previousPath;
            if (previousCommand === undefined) delete process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
            else process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"] = previousCommand;
            if (previousModel === undefined) delete process.env["RUNWIELD_GUIDED_REVIEW_MODEL"];
            else process.env["RUNWIELD_GUIDED_REVIEW_MODEL"] = previousModel;
            await removeExecutableFixtureDirectory(fixtureRoot);
        }
    });
});

test("default review guide commands fail clearly on malformed usage frames", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousPath = process.env["PATH"];
        const previousCommand = process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
        const previousModel = process.env["RUNWIELD_GUIDED_REVIEW_MODEL"];
        const fixtureRoot = await fsMkdtemp(join(tmpdir(), "runwield-malformed-guide-route-"));
        const binDir = join(fixtureRoot, "bin");
        const commandPath = join(binDir, "wld");
        try {
            await fsMkdir(binDir, { recursive: true });
            await writeGuideCommandFixture(commandPath, {
                stdout: makeGuideJson("Malformed frame guide"),
                stderr: [`${GUIDE_EVENT_PREFIX}{"version":2,"type":"usage","usage":{"inputTokens":999}}`],
            });
            process.env["PATH"] = previousPath ? `${binDir}${delimiter}${previousPath}` : binDir;
            delete process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
            delete process.env["RUNWIELD_GUIDED_REVIEW_MODEL"];

            const state = createReviewAgentState({
                cwd: REVIEW_AGENT_PROJECT_ROOT,
                token: "malformed-frame-token",
                reviewPayload: makeGuideReviewPayload(),
                runGuideCommand: runWldJobCommand,
            });
            const failedJob = await runReviewGuideJob(state);
            assertEquals(failedJob?.status, "failed");
            assertStringIncludes(String(failedJob?.error || ""), "Malformed Guided Review usage frame");
            assertStringIncludes(String(failedJob?.error || ""), "outputTokens");
            assertEquals(failedJob?.usageState, "unavailable");
            assertEquals(failedJob?.tokens, null);
            await state.widgets.cleanup();
        } finally {
            if (previousPath === undefined) delete process.env["PATH"];
            else process.env["PATH"] = previousPath;
            if (previousCommand === undefined) delete process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
            else process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"] = previousCommand;
            if (previousModel === undefined) delete process.env["RUNWIELD_GUIDED_REVIEW_MODEL"];
            else process.env["RUNWIELD_GUIDED_REVIEW_MODEL"] = previousModel;
            await removeExecutableFixtureDirectory(fixtureRoot);
        }
    });
});

test("review guide jobs ground provider prompt in Plan payload", async () => {
    const previousCommand = process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
    process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"] = "test-guide-command";
    try {
        let capturedPrompt = "";
        const state = createReviewAgentState({
            cwd: REVIEW_AGENT_PROJECT_ROOT,
            token: "prompt-token",
            reviewPayload: {
                rawPatch:
                    "diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1,2 @@\n export const a = 1;\n+export const b = 2;\n",
                gitRef: "review target",
                planContent: "# Plan\nShip the user-facing explanation.",
                planAttrs: { classification: "PLANNED_CHANGE", complexity: "HIGH" },
            },
            runGuideCommand: (prompt) => {
                capturedPrompt = prompt;
                return Promise.resolve({
                    stdout: JSON.stringify({
                        schemaVersion: "1.0",
                        title: "Prompt guide",
                        sections: [
                            {
                                title: "Core",
                                role: "core",
                                blocks: [{ type: "diff", file: "src/a.js" }],
                            },
                        ],
                        everythingElse: [],
                    }),
                    provider: "test-provider",
                    model: "test-model",
                });
            },
        });

        const launch = await reviewAgentApi(
            new Request("http://localhost/api/agents/jobs", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ provider: "guide" }),
            }),
            new URL("http://localhost/api/agents/jobs"),
            state,
        );
        assertEquals(launch?.status, 202);
        if (!launch) throw new Error("expected job launch response");
        const { job }: GuideJobLaunchResponse = await launch.json();
        await state.jobs.get(job.id)?.done;

        assertStringIncludes(capturedPrompt, "# Plan");
        assertStringIncludes(capturedPrompt, "Ship the user-facing explanation.");
        assertStringIncludes(capturedPrompt, '"classification": "PLANNED_CHANGE"');
        await state.widgets.cleanup();
    } finally {
        if (previousCommand === undefined) delete process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"];
        else process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"] = previousCommand;
    }
});

test("review guide jobs record generation result metrics", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const state = createReviewAgentState({
            cwd: projectRoot,
            token: "metric-token",
            reviewPayload: {
                rawPatch:
                    "diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1,2 @@\n export const a = 1;\n+export const b = 2;\n",
                guidedReviewFixture: {
                    schemaVersion: "1.0",
                    title: "Metric guide",
                    sections: [
                        {
                            title: "Core",
                            role: "core",
                            blocks: [{ type: "diff", file: "src/a.js" }],
                        },
                    ],
                    everythingElse: [],
                },
            },
            runGuideCommand: UNUSED_GUIDE_COMMAND,
        });

        const launch = await reviewAgentApi(
            new Request("http://localhost/api/agents/jobs", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ provider: "guide" }),
            }),
            new URL("http://localhost/api/agents/jobs"),
            state,
        );
        assertEquals(launch?.status, 202);
        if (!launch) throw new Error("expected job launch response");
        const { job }: GuideJobLaunchResponse = await launch.json();
        await state.jobs.get(job.id)?.done;

        const metrics = await readMetrics();
        assertEquals(metrics.length, 1);
        assertEquals(metrics[0].category, "validation");
        assertEquals(metrics[0].event, "guided_review_generation_result");
        assertEquals(metrics[0].v, 2);
        assertEquals(metrics[0].outcome, "succeeded");
        assertEquals(metrics[0].sectionCount, 1);
        await state.widgets.cleanup();
    });
});

test("review guide failure metrics redact provider error details", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const state = createReviewAgentState({
            cwd: projectRoot,
            token: "metric-token",
            reviewPayload: {
                rawPatch:
                    "diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1,2 @@\n export const a = 1;\n+export const b = 2;\n",
                guidedReviewFixture: {
                    schemaVersion: "1.0",
                    title: "Bad guide",
                    sections: [
                        {
                            title: "Core",
                            role: "core",
                            blocks: [{ type: "diff", file: "/Users/example/secret.js" }],
                        },
                    ],
                    everythingElse: [],
                },
            },
            runGuideCommand: UNUSED_GUIDE_COMMAND,
        });

        const launch = await reviewAgentApi(
            new Request("http://localhost/api/agents/jobs", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ provider: "guide" }),
            }),
            new URL("http://localhost/api/agents/jobs"),
            state,
        );
        assertEquals(launch?.status, 202);
        if (!launch) throw new Error("expected job launch response");
        const { job }: GuideJobLaunchResponse = await launch.json();
        await state.jobs.get(job.id)?.done;

        const [metric] = await readMetrics();
        assertEquals(metric.v, 2);
        assertEquals(metric.outcome, "failed");
        assertEquals(metric.failureKind, "schema_invalid");
        assertEquals("error" in metric, false);
        assertEquals(metric.details, undefined);
        assertEquals(JSON.stringify(metric).includes("/Users/example/secret.js"), false);
        await state.widgets.cleanup();
    });
});

test("review API accepts review token header before workspace app token gate", async () => {
    const token = "review-secret";
    const { promise } = registerReviewDecisionPromise(token);
    try {
        const app = createReviewWorkspaceApp({
            cwd: getCwd(),
            token,
            reviewPayload: {},
            reviewType: "code",
        }).handler();

        const response = await app(
            new Request("http://localhost/api/review/feedback", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-runwield-review-token": token,
                },
                body: JSON.stringify({ approved: false, feedback: "fix annotations" }),
            }),
        );

        assertEquals(response.status, 200);
        assertEquals(await promise, {
            approved: false,
            feedback: "fix annotations",
            annotations: [],
            agentSwitch: undefined,
        });
    } finally {
        unregisterReviewDecision(token);
    }
});

test("Code review approval preserves comments and attached images", async () => {
    const token = "code-approval-secret";
    const { promise } = registerReviewDecisionPromise(token);
    try {
        const app = createReviewWorkspaceApp({
            cwd: getCwd(),
            token,
            reviewPayload: {},
            reviewType: "code",
        }).handler();
        const annotations = [
            {
                id: "code-approval-comment",
                type: "comment",
                scope: "general",
                filePath: "",
                lineStart: 0,
                lineEnd: 0,
                side: "new",
                text: "Keep this implementation detail.",
                images: [{ path: "/tmp/code-approval.png", name: "code-approval" }],
            },
        ];

        const response = await app(
            new Request("http://localhost/api/review/feedback", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-runwield-review-token": token,
                },
                body: JSON.stringify({
                    approved: true,
                    feedback: "# Code Review Feedback\n\nKeep this implementation detail.",
                    annotations,
                }),
            }),
        );

        assertEquals(response.status, 200);
        assertEquals(await promise, {
            approved: true,
            feedback: "# Code Review Feedback\n\nKeep this implementation detail.",
            annotations,
            images: [{ path: "/tmp/code-approval.png", name: "code-approval" }],
            agentSwitch: undefined,
        });
    } finally {
        unregisterReviewDecision(token);
    }
});

test("Plan review feedback preserves all annotations and the edited Plan", async () => {
    const token = "plan-feedback-secret";
    const { promise } = registerReviewDecisionPromise(token);
    try {
        const app = createReviewWorkspaceApp({
            cwd: getCwd(),
            token,
            reviewPayload: {},
            reviewType: "plan",
        }).handler();
        const annotations = [
            {
                id: "annotation-1",
                type: "COMMENT",
                text: "Clarify this section.",
                images: [{ path: "/tmp/annotated.png", name: "annotated" }],
            },
            { id: "annotation-2", type: "DELETION", text: "Remove this sentence." },
        ];
        const globalAttachments = [{ path: "/tmp/reference.png", name: "reference" }];

        const response = await app(
            new Request("http://localhost/api/review/deny", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-runwield-review-token": token,
                },
                body: JSON.stringify({
                    feedback: "# Plan Feedback\n\nClarify this section.",
                    annotations,
                    globalAttachments,
                    plan: "# Edited Plan\n",
                    planSave: { enabled: true, path: "docs/plans/edited.md" },
                }),
            }),
        );

        assertEquals(response.status, 200);
        assertEquals(await promise, {
            approved: false,
            feedback: "# Plan Feedback\n\nClarify this section.",
            annotations,
            globalAttachments,
            images: [
                { path: "/tmp/reference.png", name: "reference" },
                { path: "/tmp/annotated.png", name: "annotated" },
            ],
            plan: "# Edited Plan\n",
            savedPath: "docs/plans/edited.md",
        });
    } finally {
        unregisterReviewDecision(token);
    }
});

test("Plan approval preserves annotations, global images, and the edited Plan", async () => {
    const token = "plan-approval-secret";
    const { promise } = registerReviewDecisionPromise(token);
    try {
        const app = createReviewWorkspaceApp({
            cwd: getCwd(),
            token,
            reviewPayload: {},
            reviewType: "plan",
        }).handler();
        const annotations = [
            {
                id: "approval-annotation",
                type: "COMMENT",
                text: "Keep the command wording.",
                images: [{ path: "/tmp/approval-inline.png", name: "approval-inline" }],
            },
        ];
        const globalAttachments = [{ path: "/tmp/approval-global.png", name: "approval-global" }];

        const response = await app(
            new Request("http://localhost/api/review/decision", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-runwield-review-token": token,
                },
                body: JSON.stringify({
                    approved: true,
                    feedback: "# Approval annotations\n\nKeep the command wording.",
                    annotations,
                    globalAttachments,
                    approvalAction: "run",
                    plan: "# Approved edited Plan\n",
                    planSave: { enabled: true, path: "docs/plans/approved.md" },
                }),
            }),
        );

        assertEquals(response.status, 200);
        assertEquals(await promise, {
            approved: true,
            feedback: "# Approval annotations\n\nKeep the command wording.",
            annotations,
            globalAttachments,
            images: [
                { path: "/tmp/approval-global.png", name: "approval-global" },
                { path: "/tmp/approval-inline.png", name: "approval-inline" },
            ],
            plan: "# Approved edited Plan\n",
            savedPath: "docs/plans/approved.md",
            approvalAction: "run",
            agentSwitch: undefined,
            permissionMode: undefined,
        });
    } finally {
        unregisterReviewDecision(token);
    }
});

test("Plan approval transports Planned Change execution policy", async () => {
    const token = "plan-policy-secret";
    const { promise } = registerReviewDecisionPromise(token);
    try {
        const app = createReviewWorkspaceApp({
            cwd: getCwd(),
            token,
            reviewPayload: { classification: "PLANNED_CHANGE", frontmatter: { classification: "PLANNED_CHANGE" } },
            reviewType: "plan",
        }).handler();

        const response = await app(
            new Request("http://localhost/api/review/decision", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-runwield-review-token": token,
                },
                body: JSON.stringify({
                    approvalAction: "run",
                    executionAgent: "frontend-engineer",
                    collaborationRecommendation: "pair",
                }),
            }),
        );

        assertEquals(response.status, 200);
        assertEquals(await promise, {
            approved: true,
            annotations: [],
            approvalAction: "run",
            executionAgent: "frontend-engineer",
            collaborationRecommendation: "pair",
            feedback: undefined,
            plan: undefined,
            savedPath: undefined,
            agentSwitch: undefined,
            permissionMode: undefined,
        });
    } finally {
        unregisterReviewDecision(token);
    }
});

test("invalid Plan approval execution policy leaves review open for retry", async () => {
    const token = "plan-policy-retry-secret";
    const { promise } = registerReviewDecisionPromise(token);
    try {
        const app = createReviewWorkspaceApp({
            cwd: getCwd(),
            token,
            reviewPayload: { classification: "PLANNED_CHANGE", frontmatter: { classification: "PLANNED_CHANGE" } },
            reviewType: "plan",
        }).handler();

        const invalid = await app(
            new Request("http://localhost/api/review/decision", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-runwield-review-token": token,
                },
                body: JSON.stringify({
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "pair-programming",
                }),
            }),
        );
        assertEquals(invalid.status, 400);

        const valid = await app(
            new Request("http://localhost/api/review/decision", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-runwield-review-token": token,
                },
                body: JSON.stringify({
                    approvalAction: "save",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                }),
            }),
        );

        assertEquals(valid.status, 200);
        assertEquals(await promise, {
            approved: true,
            annotations: [],
            approvalAction: "save",
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
            feedback: undefined,
            plan: undefined,
            savedPath: undefined,
            agentSwitch: undefined,
            permissionMode: undefined,
        });
    } finally {
        unregisterReviewDecision(token);
    }
});

test("PROJECT Plan approval rejects execution policy fields without consuming the review", async () => {
    const token = "project-policy-secret";
    const { promise } = registerReviewDecisionPromise(token);
    try {
        const app = createReviewWorkspaceApp({
            cwd: getCwd(),
            token,
            reviewPayload: { classification: "PROJECT", frontmatter: { classification: "PROJECT" } },
            reviewType: "plan",
        }).handler();

        const invalid = await app(
            new Request("http://localhost/api/review/decision", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-runwield-review-token": token,
                },
                body: JSON.stringify({
                    approvalAction: "decompose",
                    executionAgent: "frontend-engineer",
                    collaborationRecommendation: "pair",
                }),
            }),
        );
        assertEquals(invalid.status, 400);

        const validProjectApproval = await app(
            new Request("http://localhost/api/review/decision", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-runwield-review-token": token,
                },
                body: JSON.stringify({ approvalAction: "decompose" }),
            }),
        );

        assertEquals(validProjectApproval.status, 200);
        assertEquals(await promise, {
            approved: true,
            annotations: [],
            feedback: undefined,
            plan: undefined,
            savedPath: undefined,
            approvalAction: "decompose",
            agentSwitch: undefined,
            permissionMode: undefined,
        });
    } finally {
        unregisterReviewDecision(token);
    }
});

test("review image endpoints upload and serve an annotated image", async () => {
    const token = "review-image-secret";
    const app = createReviewWorkspaceApp({
        cwd: getCwd(),
        token,
        reviewPayload: {},
        reviewType: "plan",
    }).handler();
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const formData = new FormData();
    formData.set("file", new File([bytes], "annotated.png", { type: "image/png" }));

    const upload = await app(
        new Request(`http://localhost/api/upload?token=${token}`, {
            method: "POST",
            body: formData,
        }),
    );
    assertEquals(upload.status, 200);
    const uploaded: UploadedImageResponse = await upload.json();

    try {
        const image = await app(
            new Request(`http://localhost/api/image?token=${token}&path=${encodeURIComponent(uploaded.path)}`),
        );
        assertEquals(image.status, 200);
        assertEquals(image.headers.get("content-type"), "image/png");
        assertEquals(new Uint8Array(await image.arrayBuffer()), bytes);
    } finally {
        await fsRm(uploaded.path).catch(() => {});
    }
});

test("patch-only Code Review refuses working-file reads and disables unsupported open-in actions", async () => {
    const token = "review-file-secret";
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-review-files-"));
    await fsMkdir(`${cwd}/src`);
    await fsWriteFile(`${cwd}/src/example.js`, "export const fixture = true;\n");
    const app = createReviewWorkspaceApp({
        cwd,
        token,
        reviewPayload: {},
        reviewType: "code",
    }).handler();
    const headers = { referer: `http://localhost/review/code?token=${token}` };

    try {
        const content = await app(new Request("http://localhost/api/file-content?path=src%2Fexample.js", { headers }));
        assertEquals(content.status, 404);

        const apps = await app(new Request("http://localhost/api/open-in/apps", { headers }));
        assertEquals(apps.status, 200);
        assertEquals(await apps.json(), { available: false, apps: [] });

        const config = await app(new Request("http://localhost/api/config", { method: "POST", headers }));
        assertEquals(config.status, 200);
        assertEquals(await config.json(), { ok: true });
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("review API returns 401 for invalid token and 404 for expired matching token", async () => {
    const app = createReviewWorkspaceApp({
        cwd: getCwd(),
        token: "expected-review-token",
        reviewPayload: {},
        reviewType: "plan",
    }).handler();

    const invalidResponse = await app(
        new Request("http://localhost/api/review/decision", {
            method: "POST",
            headers: { "x-runwield-review-token": "wrong-review-token" },
        }),
    );
    assertEquals(invalidResponse.status, 401);

    const expiredResponse = await app(
        new Request("http://localhost/api/review/decision", {
            method: "POST",
            headers: { "x-runwield-review-token": "expected-review-token" },
        }),
    );
    assertEquals(expiredResponse.status, 404);
});

test("stopping Code Review ends its agent event stream while another review keeps answering", async () => {
    const plan = startReviewWorkspaceServer({
        cwd: getCwd(),
        token: "stream-plan",
        reviewPayload: { plan: "# Remaining Plan" },
        reviewType: "plan",
    });
    const code = startReviewWorkspaceServer({
        cwd: getCwd(),
        token: "stream-code",
        reviewPayload: {},
        reviewType: "code",
    });
    const abort = new AbortController();
    try {
        assertEquals(code.url, plan.url);
        const response = await fetch(`${code.url}/api/agents/jobs/stream?token=stream-code`, { signal: abort.signal });
        assertEquals(response.status, 200);
        const reader = response.body.getReader();
        assertEquals((await reader.read()).done, false);
        await code.stop();
        assertEquals((await reader.read()).done, true);
        const remaining = await fetch(`${plan.url}/review/plan?token=stream-plan`);
        assertEquals(remaining.status, 200);
        assertStringIncludes(await remaining.text(), "Remaining Plan");
        assertEquals(await code.waitForDecision(), {
            approved: false,
            feedback: "",
            annotations: [],
            exit: true,
            canceled: true,
        });
    } finally {
        abort.abort();
        await code.stop();
        await plan.stop();
    }
});

test("aborting one review signal leaves other registrations on the host live", { timeout: 5000 }, async () => {
    const signal = new AbortController();
    const first = startReviewWorkspaceServer({
        cwd: getCwd(),
        token: "abort-first",
        reviewPayload: { plan: "# First" },
        reviewType: "plan",
        signal: signal.signal,
    });
    const second = startReviewWorkspaceServer({
        cwd: getCwd(),
        token: "abort-second",
        reviewPayload: { plan: "# Second" },
        reviewType: "plan",
    });
    try {
        assertEquals(first.url, second.url);
        signal.abort();
        assertEquals((await first.waitForDecision()).canceled, true);
        const response = await fetch(`${second.url}/review/plan?token=abort-second`);
        assertEquals(response.status, 200);
        await response.text();
    } finally {
        await first.stop();
        await second.stop();
    }
});

test("review cleanup rejects new streams and jobs including requests waiting for their body", async () => {
    const state = createReviewAgentState({
        cwd: getCwd(),
        token: "cleanup-admission",
        reviewPayload: { ...makeGuideReviewPayload(), guidedReviewFixture: JSON.parse(makeGuideJson()) },
        runGuideCommand: UNUSED_GUIDE_COMMAND,
    });
    const streamUrl = new URL("http://localhost/api/agents/jobs/stream");
    const jobsUrl = new URL("http://localhost/api/agents/jobs");
    const stream = await reviewAgentApi(new Request(streamUrl), streamUrl, state);
    const reader = stream.body.getReader();
    assertEquals((await reader.read()).done, false);
    const body = new TransformStream();
    const pending = reviewAgentApi(new Request(jobsUrl, { method: "POST", body: body.readable }), jobsUrl, state);
    try {
        const cleanup = cleanupReviewAgentState(state);
        const lateStream = reviewAgentApi(new Request(streamUrl), streamUrl, state);
        assertEquals((await lateStream).status, 503);
        await cleanup;
        assertEquals((await reader.read()).done, true);
        const newJob = new Request(jobsUrl, { method: "POST", body: JSON.stringify({ provider: "guide" }) });
        assertEquals((await reviewAgentApi(newJob, jobsUrl, state)).status, 503);
        const writer = body.writable.getWriter();
        await writer.write(new TextEncoder().encode(JSON.stringify({ provider: "guide" })));
        await writer.close();
        assertEquals((await pending).status, 503);
    } finally {
        await cleanupReviewAgentState(state);
        await reader.cancel();
    }
});

const pngBefore = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeklEQVR4nO3PUQkAIBTAwBfHuiaxoiH8OITBAtxm7fN1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWPHYBj8mBS7MV5SIAAAAASUVORK5CYII=",
    "base64",
);
const pngAfter = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAcElEQVR4nO3PQQ2AMADAwMlBBG/8oWSGEDMNvLoll1RAb1zvPLqRHwDUBwD1AUB9AFAfANQHAPUBQH0AUB8A1Acl4LufvwEAAAAAAAAAAAAAAOwB2CGAOoA6gDqAOoA6gDqAOoA6gDqAOoA6gDqAugUmV3YBixf1gQAAAABJRU5ErkJggg==",
    "base64",
);
const lfsOid = createHash("sha256").update(pngAfter).digest("hex");

const standaloneFileFixture = defineGitFixture(async (cwd) => {
    await fsWriteFile(`${cwd}/review.ts`, "base text\n");
    await fsWriteFile(`${cwd}/definition.ts`, "\nexport function deliver() {}\n");
    await fsWriteFile(`${cwd}/diagram.png`, pngBefore);
    await fsWriteFile(`${cwd}/before-name.png`, pngBefore);
    await fsWriteFile(`${cwd}/removed.png`, pngAfter);
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "base"]);
    await git(cwd, ["switch", "-c", "execution"]);
    await fsWriteFile(`${cwd}/review.ts`, "execution text\n");
    await fsWriteFile(`${cwd}/diagram.png`, pngAfter);
    await git(cwd, ["mv", "before-name.png", "after-name.png"]);
    await fsRm(`${cwd}/removed.png`);
    const oversize = Buffer.from(pngBefore);
    oversize.writeUInt32BE(10_000, 16);
    oversize.writeUInt32BE(10_000, 20);
    await fsWriteFile(`${cwd}/oversize.png`, oversize);
    await fsWriteFile(`${cwd}/unsafe.png`, "<html><script></script>\0</html>");
    await fsWriteFile(
        `${cwd}/lfs.png`,
        `version https://git-lfs.github.com/spec/v1\noid sha256:${lfsOid}\nsize ${pngAfter.length}\n`,
    );
    await fsWriteFile(
        `${cwd}/new.svg`,
        '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><script>window.sideEffect = true</script><rect width="64" height="64" fill="red"/></svg>\n',
    );
});

test("standalone Code Review file content returns merge-base before text and requires its token", async () => {
    const cwd = await standaloneFileFixture.checkout();
    const sourceTrees = await captureWorktreeReview(cwd, "main");
    const app = createReviewWorkspaceApp({
        cwd,
        token: "file-review-secret",
        sourceTrees,
        reviewPayload: { rawPatch: sourceTrees.diff, targetBranch: "main" },
        reviewType: "code",
    }).handler();
    try {
        const url = "http://localhost/api/file-content?path=review.ts&revision=0";
        assertEquals((await app(new Request(url))).status, 401);
        const response = await app(
            new Request(url, {
                headers: { referer: "http://localhost/review/code?token=file-review-secret" },
            }),
        );
        assertEquals(response.status, 200);
        const body: ReviewFileComparisonResponse = await response.json();
        assertEquals(body.oldContent, "base text\n");
        assertEquals(body.newContent, "execution text\n");
        const headers = { referer: "http://localhost/review/code?token=file-review-secret" };
        assertEquals((await app(new Request(url.replace("revision=0", "revision=9"), { headers }))).status, 409);
        assertEquals((await app(new Request(url.replace("review.ts", "../outside.ts"), { headers }))).status, 403);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("partial-file reads require the exact displayed snapshot", async () => {
    const cwd = await standaloneFileFixture.checkout();
    try {
        const sourceTrees = await captureWorktreeReview(cwd, "main");
        const handler = createReviewWorkspaceApp({
            cwd,
            sourceTrees,
            token: "edit-source",
            reviewType: "code",
            reviewPayload: { rawPatch: sourceTrees.diff },
        }).handler();
        const read = (query: string) =>
            handler(new Request(`http://localhost/api/file-content?token=edit-source&path=review.ts&${query}`));
        const response = await read("snapshot=0");
        assertEquals(response.status, 200);
        assertEquals((await response.json()).newContent, "execution text\n");
        assertEquals((await read("snapshot=1")).status, 409);
        assertEquals((await read("revision=0&snapshot=1")).status, 409);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("definition lookup skips large blobs and opens the selected side independently", async () => {
    const cwd = await standaloneFileFixture.checkout();
    try {
        await fsWriteFile(`${cwd}/definition.ts`, "\0binary");
        await fsWriteFile(`${cwd}/generated.ts`, "export function deliver() {}\n" + " ".repeat(33 * 1024 * 1024));
        const sourceTrees = await captureWorktreeReview(cwd, "main");
        const handler = createReviewWorkspaceApp({
            cwd,
            sourceTrees,
            token: "definition-source",
            reviewType: "code",
            reviewPayload: { rawPatch: sourceTrees.diff },
        }).handler();
        const read = (query: string) =>
            handler(
                new Request(
                    `http://localhost/api/file-content?token=definition-source&path=definition.ts&revision=0&${query}`,
                ),
            );
        const target = await read("side=old");
        assertEquals(target.status, 200);
        assertEquals((await target.json()).oldContent, "\nexport function deliver() {}\n");
        assertEquals((await read("side=new")).status, 415);
        const lookup = await read("side=new&definition=deliver");
        assertEquals(lookup.status, 200);
        assertEquals((await lookup.json()).definitions, []);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("definition lookup refuses excess output without making the diff unreadable", async () => {
    const cwd = await standaloneFileFixture.checkout();
    try {
        await fsWriteFile(`${cwd}/common.ts`, "export function commonSymbol() {}\n".repeat(130_000));
        const sourceTrees = await captureWorktreeReview(cwd, "main");
        const handler = createReviewWorkspaceApp({
            cwd,
            sourceTrees,
            token: "limited-lookup",
            reviewType: "code",
            reviewPayload: { rawPatch: sourceTrees.diff },
        }).handler();
        const read = (suffix: string) =>
            handler(
                new Request(
                    `http://localhost/api/file-content?token=limited-lookup&path=review.ts&revision=0${suffix}`,
                ),
            );
        assertEquals((await read("&definition=commonSymbol&side=new")).status, 503);
        const file = await read("");
        assertEquals(file.status, 200);
        assertEquals((await file.json()).newContent, "execution text\n");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("the patch and full text agree when the repository has a replacement blob", async () => {
    const cwd = await standaloneFileFixture.checkout();
    try {
        const original = await git(cwd, ["rev-parse", "main:review.ts"]);
        const replacement = await git(cwd, ["rev-parse", "main:definition.ts"]);
        await git(cwd, ["replace", original, replacement]);
        const sourceTrees = await captureWorktreeReview(cwd, "main");
        const handler = createReviewWorkspaceApp({
            cwd,
            sourceTrees,
            token: "replace-source",
            reviewType: "code",
            reviewPayload: { rawPatch: sourceTrees.diff },
        }).handler();
        const read = await handler(
            new Request("http://localhost/api/file-content?token=replace-source&path=review.ts&revision=0"),
        );
        assertEquals(read.status, 200);
        const { oldContent } = (await read.json()) as ReviewFileComparisonResponse;
        assertStringIncludes(sourceTrees.diff, `-${oldContent}`);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("token review resolves an unchanged definition and verifies snapshot images and local LFS bytes", async () => {
    const cwd = await standaloneFileFixture.checkout();
    try {
        const snapshot = await captureWorktreeReview(cwd, "main");
        const objectDir = join(cwd, ".git", "lfs", "objects", lfsOid.slice(0, 2), lfsOid.slice(2, 4));
        await fsMkdir(objectDir, { recursive: true });
        const objectPath = join(objectDir, lfsOid);
        await fsWriteFile(objectPath, pngAfter);
        const handler = createReviewWorkspaceApp({
            cwd,
            token: "snapshot-source",
            reviewType: "code",
            sourceTrees: snapshot,
            reviewPayload: { rawPatch: snapshot.diff },
        }).handler();
        const read = (path: string) =>
            handler(
                new Request(`http://localhost/api/${path}`, {
                    headers: { referer: "http://localhost/review/code?token=snapshot-source" },
                }),
            );
        for (const side of ["old", "new"]) {
            const lookup = await read(`file-content?path=review.ts&definition=deliver&side=${side}&revision=0`);
            assertEquals(lookup.status, 200);
            const body = await lookup.json();
            assertEquals(
                body.definitions.map(({ filePath, line }: { filePath: string; line: number }) => [filePath, line]),
                [["definition.ts", 2]],
            );
            const image = await read(`review-image?snapshot=0&side=${side}&path=diagram.png`);
            assertEquals(image.headers.get("content-type"), "image/png");
            assertEquals(Buffer.from(await image.arrayBuffer()), side === "old" ? pngBefore : pngAfter);
        }
        for (const side of ["old", "new"]) {
            const renamed = await read(`review-image?snapshot=0&side=${side}&path=after-name.png`);
            assertEquals(renamed.status, 200);
            assertEquals(Buffer.from(await renamed.arrayBuffer()), pngBefore);
        }
        const removed = await read("review-image?snapshot=0&side=old&path=removed.png");
        assertEquals(Buffer.from(await removed.arrayBuffer()), pngAfter);
        assertEquals((await read("review-image?snapshot=0&side=new&path=removed.png")).status, 404);
        assertEquals((await read("review-image?snapshot=0&side=new&path=oversize.png")).status, 413);
        assertEquals((await read("review-image?snapshot=0&side=new&path=unsafe.png")).status, 415);
        const sizes = await read("review-image-sizes?snapshot=0");
        assertEquals((await sizes.json()).sizes["diagram.png"].new.width, 64);
        const svg = await read("review-image?snapshot=0&side=new&path=new.svg");
        assertEquals(svg.headers.get("content-type"), "image/svg+xml");
        assertStringIncludes(svg.headers.get("content-security-policy") || "", "sandbox");
        assertEquals((await read("review-image?snapshot=0&side=old&path=new.svg")).status, 404);
        assertEquals((await read("review-image?snapshot=1&side=new&path=new.svg")).status, 409);
        const lfs = () => read("review-image?snapshot=0&side=new&path=lfs.png");
        assertEquals(Buffer.from(await (await lfs()).arrayBuffer()), pngAfter);
        await fsRm(objectPath);
        assertEquals((await lfs()).status, 415);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("an old Code Review tab cannot decide a newer round at the same URL", async () => {
    const conversation = { id: "revision-test", agentLabel: "Engineer", revision: 0, events: [] };
    const server = startReviewWorkspaceServer({
        cwd: getCwd(),
        token: "revision-test",
        reviewPayload: { rawPatch: "old" },
        reviewType: "code",
        reviewConversation: conversation,
    });
    const decide = (reviewRevision, approved) =>
        fetch(`${server.url}/api/review/feedback?token=revision-test`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ reviewRevision, approved, feedback: "message", conversationTurn: !approved }),
        });
    try {
        assertEquals((await decide(0, false)).status, 200);
        await server.waitForDecision();
        server.beginReviewRound({ reviewPayload: { rawPatch: "new" }, reviewConversation: conversation });
        assertEquals((await decide(0, true)).status, 409);
        assertEquals((await decide(0, false)).status, 409);
        assertEquals((await decide(1, true)).status, 200);
        assertEquals((await server.waitForDecision()).approved, true);
    } finally {
        await server.stop();
    }
});
