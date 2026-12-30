import { test } from "node:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import {
    configureOpenAIFixture,
    openAIResponse,
    readOpenAIRequest,
    type RequestBody,
} from "../../test-support/openai-responses-fixture.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getHomeDir } from "@runwield/resources/home";
import { HostedSession } from "@runwield/session-runtime/host";
import { nativePiSessionEvents } from "@runwield/session-runtime/host/native-session-events";
import { codingAgent } from "./coding-agent.ts";
import { createRunWieldModelRuntime } from "./model-registry.ts";
import { readOpenAISpeedFallback } from "./openai-speed.ts";
import { modelPreferences } from "./model-presets.ts";
import { getCustomSetting, getSettingsManager, setCustomSetting } from "./settings.ts";

const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
const baselineCost = 0.0061;

async function withSpeedProject(run: (projectRoot: string) => Promise<void>) {
    const projectRoot = await mkdtemp(join(tmpdir(), "openai-speed-"));
    const original = getCustomSetting("openaiSpeed", "global", projectRoot);
    try {
        await run(projectRoot);
    } finally {
        await setCustomSetting("openaiSpeed", original, "global", projectRoot);
        await rm(projectRoot, { recursive: true, force: true });
    }
}

async function createSpeedSession(runtime: ModelRuntime, model: Model<Api>, cwd: string) {
    const agentDir = join(getHomeDir(), ".wld");
    const settingsManager = getSettingsManager(cwd);
    settingsManager.setTransport("sse");
    const resourceLoader = await codingAgent.loadResources({
        cwd,
        agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noContextFiles: true,
    });
    const { session } = await codingAgent.create({
        cwd,
        agentDir,
        model,
        modelRuntime: runtime,
        settingsManager,
        resourceLoader,
        sessionManager: SessionManager.inMemory(cwd),
        noTools: "all",
    });
    codingAgent.configureProvider(session, {
        openaiSpeed: () => modelPreferences.openaiSpeed(cwd, "engineer"),
        temperature: modelPreferences.forAgent(cwd, "engineer").temperature,
    });
    return session;
}

test("CORE-MODEL-1: a changed speed applies to the next request", async () => {
    await withSpeedProject(async (projectRoot) => {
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
        const runtime = await createRunWieldModelRuntime();
        try {
            const model = configureOpenAIFixture(runtime, "openai", "gpt-6.2-sol", server.url.origin);
            await runtime.refresh({ allowNetwork: false });
            await setCustomSetting("agents", { engineer: { temperature: 0.4 } }, "project", projectRoot);
            await setCustomSetting("compaction", { enabled: false, keepRecentTokens: 1 }, "project", projectRoot);
            const session = await createSpeedSession(runtime, model, projectRoot);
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

test("CORE-MODEL-3: other providers ignore OpenAI speed", async () => {
    const bodies: RequestBody[] = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            bodies.push(await readOpenAIRequest(request));
            return openAIResponse("default");
        },
    });
    const runtime = await createRunWieldModelRuntime();
    try {
        const model = configureOpenAIFixture(runtime, "opencode", "gpt-6.2-sol", server.url.origin);
        const baseline = await runtime.streamSimple(model, context).result();
        const request = { serviceTier: "ultrafast", transport: "sse" as const };
        const reply = await runtime.streamSimple(model, context, request).result();
        strictEqual(reply.stopReason, "stop", reply.errorMessage ?? "");
        deepStrictEqual(bodies[1], bodies[0]);
        ok(!Object.hasOwn(bodies[1], "service_tier"));
        deepStrictEqual(reply.usage.cost, baseline.usage.cost);
        strictEqual(readOpenAISpeedFallback(reply), undefined);
    } finally {
        await runtime.dispose();
        await server.stop(true);
    }
});

test("CORE-MODEL-4: an unavailable speed uses the next speed and its cost", async () => {
    await withSpeedProject(async (projectRoot) => {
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
        const runtime = await createRunWieldModelRuntime();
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
            const session = await createSpeedSession(runtime, model, projectRoot);
            nativePiSessionEvents.observeOpenAISpeed(session, host);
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

test("CORE-MODEL-4: an API rejection falls back before content and is remembered; a reported downgrade uses its own cost", async () => {
    const bodies: RequestBody[] = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            const body: RequestBody = await readOpenAIRequest(request);
            bodies.push(body);
            if (body.service_tier === "ultrafast" && body.model === "gpt-6.2-astra") {
                return Response.json(
                    { error: { message: "Unsupported value for service_tier: ultrafast" } },
                    { status: 400 },
                );
            }
            return openAIResponse(body.model === "gpt-6-luna" ? "default" : (body.service_tier ?? "default"));
        },
    });
    const runtime = await createRunWieldModelRuntime();
    try {
        const astra = configureOpenAIFixture(runtime, "openai", "gpt-6.2-astra", server.url.origin);
        const providerEvents: string[] = [];
        const options = {
            serviceTier: "ultrafast",
            onPayload<Payload>(payload: Payload) {
                return { ...payload, metadata: { client: "existing payload hook" } };
            },
            onProviderStreamEvent<Event>(event: Event) {
                if (event && typeof event === "object" && "type" in event) providerEvents.push(String(event.type));
            },
        };
        for (let i = 0; i < 2; i++) {
            const stream = runtime.streamSimple(astra, context, options);
            const events: string[] = [];
            for await (const event of stream) events.push(event.type);
            const reply = await stream.result();
            strictEqual(reply.stopReason, "stop", reply.errorMessage ?? "");
            strictEqual(events.filter((type) => type === "start").length, 1);
            strictEqual(reply.usage.cost.total, baselineCost * 2);
            deepStrictEqual(readOpenAISpeedFallback(reply), { chosen: "ultrafast", used: "fast" });
        }
        deepStrictEqual(
            bodies.map((body) => body.service_tier),
            ["ultrafast", "priority", "priority"],
        );
        ok(bodies.every(({ metadata }) => metadata?.client === "existing payload hook"));
        strictEqual(providerEvents.filter((type) => type === "response.completed").length, 2);
        const luna = configureOpenAIFixture(runtime, "openai", "gpt-6-luna", server.url.origin);
        const fast = { serviceTier: "fast", maxRetries: 0 };
        const reply = await runtime.streamSimple(luna, context, fast).result();
        strictEqual(reply.usage.cost.total, baselineCost);
        deepStrictEqual(readOpenAISpeedFallback(reply), { chosen: "fast", used: "standard" });
        strictEqual(bodies.at(-1)?.service_tier, "priority");
        strictEqual(bodies.length, 4);
    } finally {
        await runtime.dispose();
        await server.stop(true);
    }
});

test("OpenAI speed fallback does not retry unrelated errors or replay a response that emitted content", async () => {
    const requests: RequestBody[] = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            const body: RequestBody = await readOpenAIRequest(request);
            requests.push(body);
            return body.model === "gpt-6-sol"
                ? Response.json({ error: { message: "Invalid request: missing input" } }, { status: 400 })
                : openAIResponse("default", {
                      type: "error",
                      code: "unsupported_value",
                      message: "Invalid service_tier",
                  });
        },
    });
    const runtime = await createRunWieldModelRuntime();
    try {
        for (const id of ["gpt-6-sol", "gpt-6-astra"]) {
            const model = configureOpenAIFixture(runtime, "openai", id, server.url.origin);
            const options = { serviceTier: "fast", maxRetries: 0 };
            const stream = runtime.streamSimple(model, context, options);
            const deltas: string[] = [];
            for await (const event of stream) if (event.type === "text_delta") deltas.push(event.delta);
            deepStrictEqual(deltas, id === "gpt-6-sol" ? [] : ["hello"]);
            strictEqual((await stream.result()).stopReason, "error");
        }
        deepStrictEqual(
            requests.map((body) => body.service_tier),
            ["priority", "priority"],
        );
    } finally {
        await runtime.dispose();
        await server.stop(true);
    }
});

test("Ultrafast costs three times Standard for GPT-6.2 until the end of February in Pacific time", async (t) => {
    const requests: RequestBody[] = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            if (new URL(request.url).pathname.endsWith("/models")) {
                return Response.json({ models: [{ slug: "gpt-6.2-sol", service_tiers: [{ id: "ultrafast" }] }] });
            }
            const body: RequestBody = await readOpenAIRequest(request);
            requests.push(body);
            return openAIResponse(new URL(request.url).pathname.includes("/codex/") ? "default" : "ultrafast");
        },
    });
    const runtime = await createRunWieldModelRuntime();
    try {
        const options = { serviceTier: "ultrafast", transport: "sse" as const };
        for (const provider of ["openai", "openai-codex"] as const) {
            const model = configureOpenAIFixture(runtime, provider, "gpt-6.2-sol", server.url.origin);
            for (const [time, multiplier] of [
                ["2027-03-01T07:59:59Z", 3],
                ["2027-03-01T08:00:00Z", 6],
            ] as const) {
                const clock = t.mock.method(Date, "now", () => Date.parse(time));
                try {
                    const reply = await runtime.streamSimple(model, context, options).result();
                    strictEqual(reply.stopReason, "stop", reply.errorMessage ?? "");
                    strictEqual(reply.usage.cost.total, baselineCost * multiplier);
                    strictEqual(readOpenAISpeedFallback(reply), undefined);
                } finally {
                    clock.mock.restore();
                }
            }
        }
        deepStrictEqual(
            requests.map((body) => body.service_tier),
            Array(4).fill("ultrafast"),
        );
    } finally {
        await runtime.dispose();
        await server.stop(true);
    }
});
