import { test } from "node:test";
import { tmpdir } from "node:os";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    writeFile as fsWriteFile,
    readFile as fsReadFile,
    rm as fsRm,
} from "node:fs/promises";
import { join } from "node:path";
import {
    deepStrictEqual as assertEquals,
    ok as assert,
    rejects as assertRejects,
    strictEqual as assertSame,
    throws as assertThrows,
} from "node:assert/strict";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
    configureRemoteModelConnection,
    getNativeModelRegistry,
    getModelRuntime,
    RunWieldModelRegistry,
} from "@runwield/pi-ai/models";
import { invocationModels } from "@runwield/pi-ai/invocation-models";
import { handleModelRequest, LocalModelBridge } from "@runwield/pi-ai/remote-models";
import { configureRemotePersonalResources } from "@runwield/resources/personal";

async function fixture() {
    let upstreamAuthorization = "";
    let upstreamBody = "";
    const provider = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        async fetch(request) {
            if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
            upstreamAuthorization = request.headers.get("Authorization") ?? "";
            upstreamBody = await request.text();
            const chunk = {
                id: "synthetic-reply",
                object: "chat.completion.chunk",
                created: 1,
                model: "allowed",
                choices: [{ index: 0, delta: { role: "assistant", content: "from laptop HTTP" }, finish_reason: null }],
            };
            return new Response(
                `data: ${JSON.stringify(chunk)}\n\n` +
                    `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
                    "data: [DONE]\n\n",
                { headers: { "Content-Type": "text/event-stream" } },
            );
        },
    });
    const source = await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        allowModelNetwork: false,
        refreshOnCreate: false,
    });
    source.registerProvider("laptop-synthetic", {
        name: "Laptop HTTP",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        apiKey: "laptop-api-secret",
        models: [
            {
                id: "allowed",
                name: "Allowed",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 1000,
                maxTokens: 100,
            },
        ],
    });
    await source.refresh({ allowNetwork: false });
    const bridge = new LocalModelBridge(source);
    const credential = "a".repeat(64);
    let catalogStatus = 200;
    let holdCatalog: (() => Promise<void>) | undefined;
    const control = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        async fetch(request) {
            if (request.headers.get("Authorization") !== `Bearer ${credential}`)
                return new Response(null, { status: 401 });
            const path = new URL(request.url).pathname;
            if (path === "/models/catalog") {
                if (holdCatalog) await holdCatalog();
                if (catalogStatus !== 200) return new Response(null, { status: catalogStatus });
            }
            return handleModelRequest(bridge, request, path);
        },
    });
    assert(control.port);
    return {
        connection: { port: control.port, credential },
        runtime: source,
        setCatalogStatus: (status: number) => (catalogStatus = status),
        holdCatalog: (hold?: () => Promise<void>) => (holdCatalog = hold),
        upstreamAuthorization: () => upstreamAuthorization,
        upstreamBody: () => upstreamBody,
        async close() {
            bridge.close();
            await control.stop();
            await provider.stop();
        },
    };
}

function errorMessageIncludes(fragment: string) {
    return (error: Error) => error instanceof Error && error.message.includes(fragment);
}

function assertClosed() {
    assertThrows(() => getModelRuntime(), errorMessageIncludes("explicit control connection"));
    assertThrows(() => getNativeModelRegistry(), errorMessageIncludes("explicit control connection"));
}

test("production remote model composition boundary", async (test) => {
    const root = await fsMkdtemp(join(tmpdir(), "remote-model-composition-"));
    const service = await fixture();
    const auth = '{"mounted-only":{"type":"api_key","key":"mounted-secret"}}';
    const models = JSON.stringify({
        providers: {
            "mounted-only": {
                apiKey: "mounted-secret",
                api: "openai-completions",
                baseUrl: "https://must-not-run.invalid",
                models: [{ id: "mounted-model" }],
            },
        },
    });
    await fsWriteFile(join(root, "auth.json"), auth);
    await fsWriteFile(join(root, "models.json"), models);
    try {
        await test.test("setup requires an active mounted context", async () => {
            await assertRejects(
                () => configureRemoteModelConnection(service.connection),
                errorMessageIncludes("mounted context"),
            );
        });
        await test.test("headless invocation uses Project preferences and the selected provider", async () => {
            const projectRoot = join(root, "headless-project");
            await fsMkdir(join(projectRoot, ".wld"), { recursive: true });
            await fsWriteFile(
                join(projectRoot, ".wld", "settings.json"),
                JSON.stringify({
                    agents: { engineer: { model: "laptop-synthetic/allowed", thinkingLevel: "high" } },
                }),
            );
            const agentName = "reviewer-feedback-engineer";
            const agent = { name: "repair-definition", model: "mounted-only/mounted-model", thinkingLevel: "low" };
            const registry = new RunWieldModelRegistry({ runtime: service.runtime, configDir: projectRoot });
            const engineer = { name: "engineer", model: "mounted-only/mounted-model", thinkingLevel: "low" };
            const byDefinition = { projectRoot, agent: engineer, registry };
            const selectedByDefinition = await invocationModels.resolve(byDefinition);
            assert(selectedByDefinition.ok);
            assertEquals(selectedByDefinition.model.provider, "laptop-synthetic");
            assertEquals(selectedByDefinition.model.id, "allowed");
            assertEquals(selectedByDefinition.source, 'settings model for agent "engineer"');
            assertEquals(invocationModels.resolveThinking(byDefinition), {
                resolvedThinkingLevel: "high",
                thinkingLevelSource: "settings agent thinking level",
            });
            const options = { projectRoot, agent, agentName, registry };
            const selected = await invocationModels.resolve(options);
            assert(selected.ok);
            assertEquals(selected.source, 'Engineer fallback model for agent "reviewer-feedback-engineer"');
            assertEquals(selected.engineerFallback, "laptop-synthetic/allowed");
            assertEquals(
                selected.observations.map(({ event }) => event),
                ["candidate_evaluated", "selection_resolved"],
            );
            assertEquals(invocationModels.resolveThinking(options), {
                resolvedThinkingLevel: "high",
                thinkingLevelSource: "Engineer fallback thinking level",
            });
            assertThrows(
                () => invocationModels.assertNamedThinking(selected.model, "high", true),
                /does not support thinkingLevel/,
            );
            const rejected = await invocationModels.resolve({ ...options, modelOverride: "unqualified-model" });
            assert(!rejected.ok);
            assertEquals(
                rejected.error.message,
                "Invalid invocation model override: unqualified-model. Use provider/id.",
            );
            assertEquals(
                rejected.observations.map(({ event }) => event),
                ["candidate_evaluated", "selection_failed"],
            );
            const result = await service.runtime
                .streamSimple(selected.model, {
                    messages: [{ role: "user", content: "headless selected model", timestamp: 1 }],
                })
                .result();
            assertEquals(result.content, [{ type: "text", text: "from laptop HTTP" }]);
            assertEquals(service.upstreamAuthorization(), "Bearer laptop-api-secret");
            assertEquals(JSON.parse(service.upstreamBody()).model, "allowed");
            assert(service.upstreamBody().includes("headless selected model"));
        });
        configureRemotePersonalResources({ globalRoot: root });

        await test.test("unconfigured consumers fail closed", () => assertClosed());

        await test.test("invalid control descriptors do not install a composition", async () => {
            for (const connection of [
                { ...service.connection, port: 0 },
                { ...service.connection, port: 65536 },
                { ...service.connection, port: 1.5 },
                { ...service.connection, credential: "invalid" },
            ]) {
                await assertRejects(
                    () => configureRemoteModelConnection(connection),
                    errorMessageIncludes("valid control connection"),
                );
                assertClosed();
            }
        });

        await test.test("catalog failures leave no local fallback and permit a retry", async () => {
            for (const status of [401, 503]) {
                service.setCatalogStatus(status);
                await assertRejects(
                    () => configureRemoteModelConnection(service.connection),
                    errorMessageIncludes(`(${status})`),
                );
                assertClosed();
            }
            service.setCatalogStatus(200);
            const clear = await configureRemoteModelConnection(service.connection);
            clear();
            assertClosed();
        });

        await test.test("setup is atomic and rejects a concurrent installation", async () => {
            let arrived = () => {};
            let release = () => {};
            const requestArrived = new Promise<void>((resolve) => (arrived = resolve));
            const held = new Promise<void>((resolve) => (release = resolve));
            service.holdCatalog(() => {
                arrived();
                return held;
            });
            const pending = configureRemoteModelConnection(service.connection);
            let clear = () => {};
            try {
                await requestArrived;
                assertClosed();
                await assertRejects(
                    () => configureRemoteModelConnection(service.connection),
                    errorMessageIncludes("fresh valid"),
                );
            } finally {
                release();
                service.holdCatalog();
                clear = await pending;
                clear();
            }
        });

        await test.test("normal consumers use the installed laptop runtime and real HTTP provider", async () => {
            const connection = { ...service.connection };
            const clear = await configureRemoteModelConnection(connection);
            try {
                const registry = getNativeModelRegistry();
                const runtime = await getModelRuntime();
                assert(registry.remote);
                assertSame(await registry.getRuntime(), runtime);
                assertSame(getNativeModelRegistry(), registry);
                assertEquals(
                    registry.getSelectable().map(({ provider, id }) => `${provider}/${id}`),
                    ["laptop-synthetic/allowed"],
                );
                assertEquals(registry.find("mounted-only", "mounted-model"), undefined);
                assertEquals(registry.find("claude-cli", "sonnet"), undefined);
                const selection = await invocationModels.resolve({
                    projectRoot: root,
                    agent: { name: "engineer", model: "mounted-only/mounted-model" },
                    agentName: "engineer",
                    modelOverride: "laptop-synthetic/allowed",
                });
                assert(selection.ok);
                assertEquals(selection.source, "invocation model override");
                const { model } = selection;
                assertEquals(model.baseUrl, "");
                assertEquals(model.headers, undefined);
                // A caller cannot retarget the installed runtime by changing its original descriptor.
                connection.credential = "b".repeat(64);
                connection.port = 1;
                const stream = runtime.streamSimple(model, {
                    messages: [{ role: "user", content: "remote project result", timestamp: 1 }],
                });
                const result = await stream.result();
                assertEquals(result.stopReason, "stop");
                assertEquals(result.content, [{ type: "text", text: "from laptop HTTP" }]);
                assertEquals(service.upstreamAuthorization(), "Bearer laptop-api-secret");
                assertEquals(JSON.parse(service.upstreamBody()).model, "allowed");
                assert(service.upstreamBody().includes("remote project result"));
            } finally {
                clear();
            }
        });

        await test.test("installed registry keeps authentication and catalog mutations laptop-owned", async () => {
            const clear = await configureRemoteModelConnection(service.connection);
            try {
                const registry = getNativeModelRegistry();
                const model = registry.find("laptop-synthetic", "allowed")!;
                assertEquals(await registry.getApiKeyAndHeaders(model), {
                    ok: false,
                    error: "Remote model credentials stay on the laptop",
                });
                assertEquals(await registry.getApiKeyForProvider("mounted-only"), undefined);
                assertEquals(await registry.listStoredCredentialProviders(), []);
                await assertRejects(
                    () => registry.setProviderApiKey("laptop-synthetic", "new-key"),
                    errorMessageIncludes("laptop-owned"),
                );
                await assertRejects(
                    () => registry.logoutProvider("laptop-synthetic"),
                    errorMessageIncludes("laptop-owned"),
                );
                await assertRejects(
                    () =>
                        registry.loginProvider("laptop-synthetic", "api_key", {
                            prompt: () => Promise.resolve("key"),
                            notify() {},
                        }),
                    errorMessageIncludes("laptop-owned"),
                );
                await assertRejects(() => registry.refresh(), errorMessageIncludes("new control connection"));
                assertThrows(() => registry.registerProvider("new-provider", {}), errorMessageIncludes("laptop-owned"));
                assertThrows(
                    () => registry.unregisterProvider("laptop-synthetic"),
                    errorMessageIncludes("laptop-owned"),
                );
                assertEquals(
                    registry.getSelectable().map((item) => item.id),
                    ["allowed"],
                );
                assertEquals(await fsReadFile(join(root, "auth.json"), "utf8"), auth);
                assertEquals(await fsReadFile(join(root, "models.json"), "utf8"), models);
            } finally {
                clear();
            }
        });

        await test.test("cleanup is idempotent and cannot clear a successor connection", async () => {
            const firstClear = await configureRemoteModelConnection(service.connection);
            const firstRuntime = await getModelRuntime();
            await assertRejects(
                () => configureRemoteModelConnection(service.connection),
                errorMessageIncludes("fresh valid"),
            );
            firstClear();
            firstClear();
            assertClosed();
            const nextClear = await configureRemoteModelConnection(service.connection);
            try {
                const nextRuntime = await getModelRuntime();
                assert(nextRuntime !== firstRuntime);
                firstClear();
                assertSame(await getModelRuntime(), nextRuntime);
                assertSame(await getNativeModelRegistry().getRuntime(), nextRuntime);
            } finally {
                nextClear();
            }
            assertClosed();
        });
    } finally {
        await service.close();
        await fsRm(root, { recursive: true });
    }
});
