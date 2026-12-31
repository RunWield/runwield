import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import { parseProjectId, type ProjectId } from "@runwield/projects";
import { withRuntimeCommandFixture, type RuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import {
    bindFactoryRouter,
    FactoryRouterRequestError,
    type FactoryRouterExecutor,
    type FactoryRouterRequest,
    type FactoryRouterResponse,
} from "@runwield/session-runtime/factory";
import { client, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk/unstable";
import { startRunWieldAcpServer } from "./server.ts";

const FACTORY_EXECUTE_METHOD = "_dev.runwield/factory/execute";

async function withFactoryProject(
    name: string,
    run: (fixture: RuntimeCommandFixture, input: FactoryRouterRequest, execute: FactoryRouterExecutor) => Promise<void>,
) {
    await withRuntimeCommandFixture(name, async (fixture) => {
        const projectId = parseProjectId("factory-project_42");
        assert(projectId);
        const previous = process.env.WLD_FACTORY_PROJECT_ID;
        try {
            process.env.WLD_FACTORY_PROJECT_ID = projectId;
            const execute = bindFactoryRouter();
            assert(execute);
            await run(fixture, request(fixture.alternateRoot, projectId), execute);
        } finally {
            if (previous === undefined) delete process.env.WLD_FACTORY_PROJECT_ID;
            else process.env.WLD_FACTORY_PROJECT_ID = previous;
        }
    });
}

test("Factory Router is advertised and callable through the ACP SDK without creating a conversation", async () => {
    await withFactoryProject("factory-router-wire-", async (fixture, input) => {
        fixture.setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "INQUIRY",
                    complexity: "LOW",
                    summary: "Explain the repository.",
                }),
            ),
        ]);
        const toAgent = new TransformStream<Uint8Array>();
        const toClient = new TransformStream<Uint8Array>();
        const server = startRunWieldAcpServer({ readable: toAgent.readable, writable: toClient.writable });
        const connection = client({ name: "Factory Router test" }).connect(
            ndJsonStream(toAgent.writable, toClient.readable),
        );
        try {
            const initialized = await connection.agent.request("initialize", {
                protocolVersion: PROTOCOL_VERSION,
                clientCapabilities: {},
            });
            assert.deepEqual(initialized.agentCapabilities?._meta?.["dev.runwield/factory"], {
                version: 1,
                loops: ["router"],
            });
            const first = await connection.agent.request<FactoryRouterResponse>(FACTORY_EXECUTE_METHOD, input);
            assert.equal(first.result.routingIntent, "INQUIRY");
            assert.equal(first.projectId, input.projectId);
            assert.deepEqual(
                await connection.agent.request<FactoryRouterResponse>(FACTORY_EXECUTE_METHOD, input),
                first,
            );
            await assert.rejects(connection.agent.request(FACTORY_EXECUTE_METHOD, { ...input, version: 2 }), {
                code: -32602,
                message: "Factory supports version 1 and loop router",
            });
            assert.deepEqual((await connection.agent.request("session/list", {})).sessions, []);
        } finally {
            connection.close();
            server.close();
            await Promise.all([connection.closed, server.closed]);
        }
    });
});

function request(cwd: string, projectId: ProjectId): FactoryRouterRequest {
    return {
        version: 1,
        operationId: "run:router",
        projectId,
        loop: "router",
        cwd,
        input: { prompt: "Fix the misspelled README title." },
    };
}

test("Factory Router validates protocol version, loop and required input before admitting work", async () => {
    await withFactoryProject("factory-router-validation-", async (fixture, valid, executeFactoryRouter) => {
        for (const invalid of [
            null,
            [],
            {},
            { ...valid, version: 2 },
            { ...valid, loop: "engineer" },
            { ...valid, cwd: "relative" },
            { ...valid, input: { prompt: " " } },
            { ...valid, projectId: 7 },
            { ...valid, projectId: "opaque/project" },
        ]) {
            await assert.rejects(executeFactoryRouter(invalid), FactoryRouterRequestError);
        }
        await assert.rejects(stat(join(fixture.homeDir, ".wld", "factory")), { code: "ENOENT" });
    });
});

test("Factory Router concurrently replays one durable result without agent transition or repeated model calls", async () => {
    await withFactoryProject("factory-router-replay-", async (fixture, input, executeFactoryRouter) => {
        const ambientContext = "private fixture context that must stay outside the Factory prompt";
        await Promise.all([
            writeFile(join(fixture.homeDir, ".wld", "AGENTS.md"), ambientContext),
            writeFile(join(input.cwd, "AGENTS.md"), ambientContext),
            writeFile(join(fixture.homeDir, ".wld", "APPEND_SYSTEM.md"), ambientContext),
        ]);
        let calls = 0;
        fixture.setModelResponseFactory((context) => {
            calls++;
            const names = getCurrentTools(context.messages).map((tool) => tool.name);
            assert.deepEqual(names, ["triage_report"]);
            const systemPrompt = context.messages
                .filter((message) => message.role === "system")
                .map(getSystemMessageText)
                .join("\n");
            assert.match(systemPrompt, /Use the supplied input to classify this Factory Router request/);
            assert(!systemPrompt.includes(ambientContext));
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "QUICK_FIX",
                    complexity: "LOW",
                    summary: "Correct one README title.",
                }),
            );
        });
        const [first, concurrent] = await Promise.all([executeFactoryRouter(input), executeFactoryRouter(input)]);
        assert.deepEqual(first, concurrent);
        assert.equal(first.phase, "Completed");
        assert.equal(first.projectId, input.projectId);
        assert.equal(first.result.routingIntent, "QUICK_FIX");
        assert.equal(calls, 1);
        fixture.setModelResponseFactory(() => {
            throw new Error("A receipt replay must not call the model");
        });
        const replacement = bindFactoryRouter();
        assert(replacement);
        assert.deepEqual(await replacement(input), first);
        const key = createHash("sha256").update(input.operationId).digest("hex");
        const receipt = JSON.parse(await readFile(join(fixture.homeDir, ".wld", "factory", `${key}.json`), "utf8"));
        assert.deepEqual(receipt.response, first);
        await assert.rejects(
            executeFactoryRouter({ ...input, input: { prompt: "Different work" } }),
            /different inputs/,
        );
        const otherProjectId = parseProjectId(crypto.randomUUID());
        assert(otherProjectId);
        await assert.rejects(executeFactoryRouter({ ...input, projectId: otherProjectId }), /does not match/);
    });
});

test("Factory Router refuses missing or mismatched Project bindings and other cwd paths before admitting work", async () => {
    await withFactoryProject("factory-router-binding-", async (fixture, input, executeFactoryRouter) => {
        const otherProjectId = parseProjectId(crypto.randomUUID());
        assert(otherProjectId);
        await assert.rejects(executeFactoryRouter({ ...input, projectId: otherProjectId }), /does not match/);
        await assert.rejects(
            executeFactoryRouter({ ...input, cwd: fixture.projectRoot }),
            /cwd does not match the worker workspace/,
        );
        process.env.WLD_FACTORY_PROJECT_ID = "invalid/project";
        assert.equal(bindFactoryRouter(), undefined);
        await assert.rejects(stat(join(fixture.homeDir, ".wld", "factory")), { code: "ENOENT" });
    });
});

test("Factory Router retries an admitted operation after prose or a blank report summary", async () => {
    await withFactoryProject("factory-router-retry-", async (fixture, input, executeFactoryRouter) => {
        fixture.setModelResponse("I would choose QUICK_FIX.");
        await assert.rejects(executeFactoryRouter(input), /exactly one triage_report/);
        const key = createHash("sha256").update(input.operationId).digest("hex");
        const path = join(fixture.homeDir, ".wld", "factory", `${key}.json`);
        assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { request: input });
        fixture.setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "QUICK_FIX",
                    complexity: "LOW",
                    summary: " \t\n\u0085 ",
                }),
            ),
        ]);
        await assert.rejects(executeFactoryRouter(input), /nonblank summary/);
        assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { request: input });
        fixture.setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "QUICK_FIX",
                    complexity: "LOW",
                    summary: "Correct one README title.",
                }),
            ),
        ]);
        const completed = await executeFactoryRouter(input);
        assert.equal(completed.phase, "Completed");
        assert.deepEqual(await executeFactoryRouter(input), completed);
        await writeFile(path, "invalid JSON");
        await assert.rejects(executeFactoryRouter(input), SyntaxError);
    });
});
