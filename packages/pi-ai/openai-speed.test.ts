import { test } from "node:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import {
    configureOpenAIFixture,
    openAIResponse,
    readOpenAIRequest,
    type RequestBody,
} from "../../test-support/openai-responses-fixture.ts";
import { createRunWieldModelRuntime } from "./model-registry.ts";
import { readOpenAISpeedFallback } from "./openai-speed.ts";

const context = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
const baselineCost = 0.0061;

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

test("CORE-MODEL-4: retries at Standard when OpenAI rejects the service_tier parameter by name", async () => {
    const tiers: Array<string | undefined> = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            const { service_tier } = await readOpenAIRequest(request);
            tiers.push(service_tier);
            return service_tier
                ? Response.json({ error: { message: "Unsupported parameter: 'service_tier'" } }, { status: 400 })
                : openAIResponse("default");
        },
    });
    const runtime = await createRunWieldModelRuntime();
    try {
        const model = configureOpenAIFixture(runtime, "openai", "gpt-6.1-terra", server.url.origin);
        const options = { serviceTier: "fast", maxRetries: 0 };
        const reply = await runtime.streamSimple(model, context, options).result();
        strictEqual(reply.stopReason, "stop", reply.errorMessage ?? "");
        deepStrictEqual(tiers, ["priority", undefined]);
        deepStrictEqual(readOpenAISpeedFallback(reply), { chosen: "fast", used: "standard" });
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
                ? requests.length === 1
                    ? Response.json(
                          {
                              error: {
                                  message:
                                      "Invalid schema for function 'queue': property 'priority' is missing a type.",
                              },
                          },
                          { status: 400 },
                      )
                    : openAIResponse(body.service_tier ?? "default")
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
        const model = configureOpenAIFixture(runtime, "openai", "gpt-6-sol", server.url.origin);
        const options = { serviceTier: "fast", maxRetries: 0 };
        const reply = await runtime.streamSimple(model, context, options).result();
        strictEqual(reply.stopReason, "stop", reply.errorMessage ?? "");
        deepStrictEqual(
            requests.map((body) => body.service_tier),
            ["priority", "priority", "priority"],
        );
    } finally {
        await runtime.dispose();
        await server.stop(true);
    }
});

test("a billed incomplete reply retains the cost of Ultrafast", async (t) => {
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => openAIResponse("ultrafast", { type: "response.incomplete", reason: "content_filter" }),
    });
    const runtime = await createRunWieldModelRuntime();
    const clock = t.mock.method(Date, "now", () => Date.parse("2027-03-01T08:00:00Z"));
    try {
        const model = configureOpenAIFixture(runtime, "openai", "gpt-6.2-sol", server.url.origin);
        const options = { serviceTier: "ultrafast", maxRetries: 0 };
        const reply = await runtime.streamSimple(model, context, options).result();
        strictEqual(reply.stopReason, "error");
        ok(reply.errorMessage?.includes("content_filter"));
        strictEqual(reply.usage.totalTokens, 1150);
        strictEqual(reply.usage.cost.total, baselineCost * 6);
    } finally {
        clock.mock.restore();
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
