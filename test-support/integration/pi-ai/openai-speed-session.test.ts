import { test } from "node:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { codingAgent } from "@runwield/pi-ai/coding-agent";
import { getModelRuntime } from "@runwield/pi-ai/models";
import { readOpenAISpeedFallback } from "@runwield/pi-ai/openai-speed";
import { getSettingsManager, setCustomSetting } from "@runwield/pi-ai/settings";
import { HostedSession } from "@runwield/session-runtime/host";
import { buildAgentSession } from "@runwield/session-runtime/host/native-session";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import {
    configureOpenAIFixture,
    openAIResponse,
    readOpenAIRequest,
    type RequestBody,
} from "../../openai-responses-fixture.ts";

const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
const baselineCost = 0.0061;

test("CORE-MODEL-4: a billed incomplete reply shows the same downgrade notice as a completed reply", async () => {
    await withRuntimeCommandFixture("openai-speed-session-", async ({ projectRoot }) => {
        const tiers: Array<string | undefined> = [];
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
                tiers.push((await readOpenAIRequest(request)).service_tier);
                return openAIResponse(
                    "default",
                    tiers.length === 1 ? { type: "response.incomplete", reason: "content_filter" } : undefined,
                );
            },
        });
        const runtime = await getModelRuntime();
        try {
            const model = configureOpenAIFixture(runtime, "openai", "gpt-6-luna", server.url.origin);
            await runtime.refresh({ allowNetwork: false });
            await setCustomSetting("openaiSpeed", "fast", "global", projectRoot);
            const notices: string[] = [];
            const host = new HostedSession({
                id: "incomplete-speed-fallback",
                cwd: projectRoot,
                eventSink: (event) => {
                    if (event.type === "system_status" && event.message.startsWith(model.name))
                        notices.push(event.message);
                },
            });
            const session = await createSpeedSession(host, `${model.provider}/${model.id}`);
            const expected = ["GPT-6 Luna is not available at Fast on this account. Using Standard."];
            try {
                await codingAgent.prompt(session, { text: "First request" });
                const incomplete = session.messages.at(-1);
                ok(incomplete?.role === "assistant" && incomplete.stopReason === "error");
                ok(incomplete.errorMessage?.includes("content_filter"));
                strictEqual(incomplete.usage.cost.total, baselineCost);
                deepStrictEqual(readOpenAISpeedFallback(incomplete), { chosen: "fast", used: "standard" });
                deepStrictEqual(notices, expected);

                await codingAgent.prompt(session, { text: "Second request" });
                const completed = session.messages.at(-1);
                ok(completed?.role === "assistant" && completed.stopReason === "stop");
                deepStrictEqual(tiers, ["priority", "priority"]);
                deepStrictEqual(notices, expected);
            } finally {
                session.dispose();
            }
        } finally {
            await runtime.dispose();
            await server.stop(true);
        }
    });
});

async function createSpeedSession(hostedSession: HostedSession, modelOverride: string) {
    getSettingsManager(hostedSession.cwd).setTransport("sse");
    const { session } = await buildAgentSession({
        agentName: "engineer",
        toolNames: [],
        modelOverride,
        hostedSession,
    });
    return session;
}

test("CORE-MODEL-1: a changed speed applies to the next request", async () => {
    await withRuntimeCommandFixture("openai-speed-session-", async ({ projectRoot }) => {
        const bodies: RequestBody[] = [];
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
                const body: RequestBody = await readOpenAIRequest(request);
                bodies.push(body);
                return openAIResponse(body.service_tier ?? "default");
            },
        });
        const runtime = await getModelRuntime();
        try {
            const model = configureOpenAIFixture(runtime, "openai", "gpt-6.2-sol", server.url.origin);
            await runtime.refresh({ allowNetwork: false });
            await setCustomSetting("agents", { engineer: { temperature: 0.4 } }, "project", projectRoot);
            await setCustomSetting("compaction", { enabled: false, keepRecentTokens: 1 }, "project", projectRoot);
            const host = new HostedSession({ id: "speed-change", cwd: projectRoot });
            const session = await createSpeedSession(host, `${model.provider}/${model.id}`);
            try {
                await codingAgent.prompt(session, { text: "standard" });
                await setCustomSetting("openaiSpeed", "fast", "global", projectRoot);
                await codingAgent.prompt(session, { text: "fast" });
                await setCustomSetting("openaiSpeed", "ultrafast", "global", projectRoot);
                await codingAgent.prompt(session, { text: "ultrafast" });
                deepStrictEqual(
                    bodies.map((body) => body.service_tier),
                    [undefined, "priority", "ultrafast"],
                );
                ok(!Object.hasOwn(bodies[0], "service_tier"));
                deepStrictEqual(
                    bodies.map((body) => body.temperature),
                    [0.4, 0.4, 0.4],
                );
                const replies = session.messages.filter((message) => message.role === "assistant");
                strictEqual(replies.length, 3);
                ok(replies.every((reply) => reply.stopReason === "stop"));
                strictEqual(replies[1].usage.cost.total, baselineCost * 2);
                const summary = await session.compact();
                ok(summary.summary.includes("hello"));
                const summaryRequests = bodies.slice(3);
                ok(summaryRequests.length > 0);
                ok(summaryRequests.every((body) => body.service_tier === "ultrafast"));
            } finally {
                session.dispose();
            }
        } finally {
            await runtime.dispose();
            await server.stop(true);
        }
    });
});

test("CORE-MODEL-4: the Session reports a slower speed once and uses its cost", async () => {
    await withRuntimeCommandFixture("openai-speed-session-", async ({ projectRoot }) => {
        const bodies: RequestBody[] = [];
        const catalogs: Array<{ url: string; account: string | null; authorization: string | null }> = [];
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
                const url = new URL(request.url);
                if (url.pathname.endsWith("/models")) {
                    const account = request.headers.get("chatgpt-account-id");
                    catalogs.push({
                        url: url.pathname + url.search,
                        account,
                        authorization: request.headers.get("authorization"),
                    });
                    if (account === "unavailable") return new Response(null, { status: 503 });
                    return Response.json({ models: [{ slug: "gpt-6-luna", service_tiers: [{ id: "priority" }] }] });
                }
                bodies.push(await readOpenAIRequest(request));
                // Codex reports default even when the account accepts a faster tier.
                return openAIResponse("default");
            },
        });
        const runtime = await getModelRuntime();
        try {
            const model = configureOpenAIFixture(runtime, "openai-codex", "gpt-6-luna", server.url.origin, "fast-only");
            await runtime.refresh({ allowNetwork: false });
            await setCustomSetting("openaiSpeed", "ultrafast", "global", projectRoot);
            const notices: string[] = [];
            const host = new HostedSession({
                id: "speed-fallback",
                cwd: projectRoot,
                eventSink: (event) => {
                    if (event.type === "system_status" && event.message.startsWith("GPT-6 Luna"))
                        notices.push(event.message);
                },
            });
            const session = await createSpeedSession(host, `${model.provider}/${model.id}`);
            try {
                await codingAgent.prompt(session, { text: "first" });
                await codingAgent.prompt(session, { text: "second" });
                deepStrictEqual(notices, ["GPT-6 Luna is not available at Ultrafast on this account. Using Fast."]);
                const replies = session.messages.filter((message) => message.role === "assistant");
                strictEqual(replies.length, 2);
                for (const reply of replies) {
                    strictEqual(reply.stopReason, "stop", reply.errorMessage ?? "");
                    strictEqual(reply.usage.cost.total, baselineCost * 2);
                    deepStrictEqual(readOpenAISpeedFallback(reply), { chosen: "ultrafast", used: "fast" });
                }
            } finally {
                session.dispose();
            }
            const missing = configureOpenAIFixture(
                runtime,
                "openai-codex",
                "gpt-6.2-sol",
                server.url.origin,
                "fast-only",
            );
            const options = { serviceTier: "ultrafast", transport: "sse" as const };
            const omitted = await runtime.streamSimple(missing, context, options).result();
            strictEqual(omitted.usage.cost.total, baselineCost * 2);
            const unavailable = configureOpenAIFixture(
                runtime,
                "openai-codex",
                "gpt-6.2-sol",
                server.url.origin,
                "unavailable",
            );
            for (const serviceTier of ["ultrafast", "fast"]) {
                const request = { ...options, serviceTier };
                const reply = await runtime.streamSimple(unavailable, context, request).result();
                strictEqual(reply.stopReason, "stop", reply.errorMessage ?? "");
                strictEqual(reply.usage.cost.total, baselineCost * 2);
            }
            const unlisted = configureOpenAIFixture(
                runtime,
                "openai-codex",
                "future-model",
                server.url.origin,
                "unavailable",
            );
            const standard = await runtime.streamSimple(unlisted, context, options).result();
            strictEqual(standard.stopReason, "stop", standard.errorMessage ?? "");
            strictEqual(standard.usage.cost.total, baselineCost);
            deepStrictEqual(readOpenAISpeedFallback(standard), { chosen: "ultrafast", used: "standard" });
            deepStrictEqual(
                catalogs.map(({ url, account }) => [url, account]),
                [
                    ["/backend-api/codex/models?client_version=0.177.3", "fast-only"],
                    ["/backend-api/codex/models?client_version=0.177.3", "unavailable"],
                ],
            );
            ok(catalogs.every(({ authorization }) => authorization?.startsWith("Bearer e30.")));
            deepStrictEqual(
                bodies.map((body) => body.service_tier),
                ["priority", "priority", "priority", "priority", "priority", undefined],
            );
        } finally {
            await runtime.dispose();
            await server.stop(true);
        }
    });
});
