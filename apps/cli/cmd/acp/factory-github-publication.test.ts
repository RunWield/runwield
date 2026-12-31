import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { JsonRecord } from "@runwield/parsing/jsonc";
import { parseProjectId } from "@runwield/projects";
import {
    bindFactoryRouter,
    type FactoryRouterExecutor,
    type FactoryRouterRequest,
} from "@runwield/session-runtime/factory";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";

interface ApiRequest {
    method: string;
    path: string;
}

interface ApiComment {
    id: number;
    body: string;
    user: { id: number };
    issue_url: string;
    html_url: string;
}

const retryAfterSeconds = 600;
const numericCommentsPath = "/repositories/100/issues/7/comments";

interface GitHubFixture {
    execute: FactoryRouterExecutor;
    input: FactoryRouterRequest;
    calls: ApiRequest[];
    comments: ApiComment[];
    mode: "ok" | "lost" | "lost-empty" | "reject";
    issueId: number;
    actorId: number;
    pagination?: { path: string; lastPage: number };
    rateLimit: boolean;
    modelCalls: number;
    publicationPath: string;
}

async function fixture(run: (value: GitHubFixture) => Promise<void> | void): Promise<void> {
    await withRuntimeCommandFixture("factory-github-publication-", async (runtime) => {
        const originalFetch = globalThis.fetch;
        const originalPath = process.env.WLD_FACTORY_GITHUB_TOKEN_FILE;
        const originalProjectId = process.env.WLD_FACTORY_PROJECT_ID;
        const token = "fake-token-must-not-leak";
        const credentialPath = join(runtime.homeDir, "github-token");
        await writeFile(credentialPath, token);
        const projectId = parseProjectId("factory-project_42");
        assert(projectId);
        const operationId = "github-run:router";
        const key = createHash("sha256").update(operationId).digest("hex");
        const publicationPath = join(runtime.homeDir, ".wld", "factory", `${key}.publication.json`);
        const value: Omit<GitHubFixture, "execute"> = {
            input: {
                version: 1,
                operationId,
                projectId,
                loop: "router",
                cwd: runtime.alternateRoot,
                input: { prompt: "Classify the issue; do not implement it." },
                publication: {
                    kind: "github-issue-comment",
                    repository: "RunWield/runwield",
                    repositoryId: "100",
                    issueNumber: 7,
                    issueId: "700",
                },
            },
            calls: [],
            comments: [],
            mode: "ok",
            issueId: 700,
            actorId: 9,
            rateLimit: false,
            modelCalls: 0,
            publicationPath,
        };
        runtime.setModelResponseFactory(() => {
            value.modelCalls++;
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "QUICK_FIX",
                    complexity: "LOW",
                    summary: "Fix @someone <script> and ![external](url).",
                }),
            );
        });
        const handle = async (input: Parameters<typeof fetch>[0], options?: RequestInit): Promise<Response> => {
            const url = new URL(String(input));
            assert.equal(url.origin, "https://api.github.com");
            assert.equal(options?.redirect, "error");
            assert.equal(new Headers(options?.headers).get("Authorization"), `Bearer ${token}`);
            const method = options?.method ?? "GET";
            value.calls.push({ method, path: url.pathname + url.search });
            if (value.rateLimit) {
                return new Response("", { status: 429, headers: { "retry-after": String(retryAfterSeconds) } });
            }
            if (method === "GET" && url.pathname === "/repos/RunWield/runwield") {
                return Response.json({ id: 100, full_name: "RunWield/runwield" });
            }
            if (method === "GET" && url.pathname === "/repos/RunWield/runwield/issues/7") {
                return Response.json({ id: value.issueId, number: 7 });
            }
            if (method === "GET" && url.pathname === "/user") return Response.json({ id: value.actorId });
            if (url.pathname === "/repos/RunWield/runwield/issues/7/comments" || url.pathname === numericCommentsPath) {
                if (method === "GET") {
                    const page = Number(url.searchParams.get("page") ?? "1");
                    if (value.pagination && page < value.pagination.lastPage) {
                        return Response.json(
                            value.comments.map((comment) => ({ ...comment, id: 123, user: { id: 99 } })),
                            {
                                headers: {
                                    link: `<https://api.github.com${value.pagination.path}?per_page=100&page=${page + 1}>; rel="next"`,
                                },
                            },
                        );
                    }
                    return Response.json(value.comments);
                }
                assert.equal(method, "POST");
                assert.equal(typeof options?.body, "string");
                const posted: JsonRecord = JSON.parse(String(options?.body));
                assert(typeof posted.body === "string");
                const routing: JsonRecord = JSON.parse(
                    await readFile(join(runtime.homeDir, ".wld", "factory", `${key}.json`), "utf8"),
                );
                assert(routing.result, "Typed routing must be durable before POST");
                assert.equal(routing.response, undefined, "POST must precede completed ACP receipt");
                const intent: JsonRecord = JSON.parse(await readFile(value.publicationPath, "utf8"));
                assert.equal(intent.phase, "posting", "Publication intent must be durable before POST");
                if (value.mode === "reject") return new Response("rejected", { status: 422 });
                const comment = {
                    id: 800,
                    body: posted.body,
                    user: { id: value.actorId },
                    issue_url: "https://api.github.com/repos/RunWield/runwield/issues/7",
                    html_url: "https://github.com/RunWield/runwield/issues/7#issuecomment-800",
                };
                if (value.mode !== "lost-empty") value.comments.push(comment);
                if (value.mode === "lost" || value.mode === "lost-empty")
                    throw new Error(`Transport error with ${token}`);
                return Response.json(comment, { status: 201 });
            }
            throw new Error(`Unexpected mocked GitHub request: ${method} ${url.pathname}`);
        };
        globalThis.fetch = Object.assign(handle, { preconnect: originalFetch.preconnect });
        try {
            process.env.WLD_FACTORY_GITHUB_TOKEN_FILE = credentialPath;
            process.env.WLD_FACTORY_PROJECT_ID = projectId;
            const execute = bindFactoryRouter();
            assert(execute);
            await run(Object.assign(value, { execute }));
        } finally {
            globalThis.fetch = originalFetch;
            if (originalPath === undefined) delete process.env.WLD_FACTORY_GITHUB_TOKEN_FILE;
            else process.env.WLD_FACTORY_GITHUB_TOKEN_FILE = originalPath;
            if (originalProjectId === undefined) delete process.env.WLD_FACTORY_PROJECT_ID;
            else process.env.WLD_FACTORY_PROJECT_ID = originalProjectId;
        }
    });
}

test("Factory publication reconciles a lost POST across numeric pagination links beyond page 100", async () => {
    await fixture(async (f) => {
        f.mode = "lost";
        await assert.rejects(f.execute(f.input), (error: Error) => {
            assert(!error.message.includes("fake-token"));
            return /acknowledgement unavailable/.test(error.message);
        });
        assert.equal(f.modelCalls, 1);
        f.pagination = { path: numericCommentsPath, lastPage: 102 };
        const result = await f.execute(f.input);
        assert.deepEqual(result.publication, {
            commentId: "800",
            url: "https://github.com/RunWield/runwield/issues/7#issuecomment-800",
        });
        assert.equal(f.calls.filter((call) => call.method === "POST").length, 1);
        assert(f.calls.some((call) => call.path === `${numericCommentsPath}?per_page=100&page=102`));
        assert.equal(f.modelCalls, 1);
        const calls = f.calls.length;
        delete process.env.WLD_FACTORY_GITHUB_TOKEN_FILE;
        assert.deepEqual(await f.execute(f.input), result);
        assert.equal(f.calls.length, calls, "Completed response replay must not need GitHub or credentials");
        assert(f.comments[0].body.includes("&#64;someone &lt;script&gt;"));
    });
});

test("Factory publication refuses pagination links to a different repository or issue", async () => {
    await fixture(async (f) => {
        f.mode = "lost";
        await assert.rejects(f.execute(f.input), /acknowledgement unavailable/);
        for (const path of ["/repositories/101/issues/7/comments", "/repositories/100/issues/8/comments"]) {
            f.pagination = { path, lastPage: 2 };
            await assert.rejects(f.execute(f.input), /Invalid GitHub pagination destination/);
            assert(!f.calls.some((call) => call.path.startsWith(path)));
        }
        assert.equal(f.calls.filter((call) => call.method === "POST").length, 1);
        assert.equal(f.modelCalls, 1);
    });
});

test("Factory publication preserves ambiguous POST intent instead of blindly retrying creation", async () => {
    await fixture(async (f) => {
        f.mode = "lost-empty";
        await assert.rejects(f.execute(f.input), /acknowledgement unavailable/);
        await assert.rejects(f.execute(f.input), /acknowledgement is ambiguous/);
        assert.equal(f.calls.filter((call) => call.method === "POST").length, 1);
        assert.equal(f.modelCalls, 1);
    });
});

test("Factory publication retries an explicitly rejected creation using the saved routing result", async () => {
    await fixture(async (f) => {
        f.mode = "reject";
        await assert.rejects(f.execute(f.input), /HTTP 422/);
        f.mode = "ok";
        assert((await f.execute(f.input)).publication);
        assert.equal(f.calls.filter((call) => call.method === "POST").length, 2);
        assert.equal(f.comments.length, 1);
        assert.equal(f.modelCalls, 1);
    });
});

test("Factory publication refuses changed issue identity before any write", async () => {
    await fixture(async (f) => {
        f.issueId = 701;
        await assert.rejects(f.execute(f.input), /issue identity changed/);
        assert.equal(f.calls.filter((call) => call.method === "POST").length, 0);
        assert(!f.calls.some((call) => call.path === "/user"));
        f.issueId = 700;
        assert((await f.execute(f.input)).publication);
        assert.equal(f.modelCalls, 1);
    });
});

test("Factory publication refuses a changed repository or authenticated author", async () => {
    await fixture(async (f) => {
        assert(f.input.publication);
        f.input.publication.repositoryId = "101";
        await assert.rejects(f.execute(f.input), /repository identity changed/);
        assert.equal(f.calls.length, 1);
        assert.equal(f.calls[0].method, "GET");
    });
    await fixture(async (f) => {
        f.mode = "lost-empty";
        await assert.rejects(f.execute(f.input), /acknowledgement unavailable/);
        f.actorId = 10;
        await assert.rejects(f.execute(f.input), /credential owner changed/);
        assert.equal(f.calls.filter((call) => call.method === "POST").length, 1);
    });
});

test("Factory publication rejects unsafe targets before credentials or network access", async () => {
    await fixture(async (f) => {
        process.env.WLD_FACTORY_GITHUB_TOKEN_FILE = "/missing/secret";
        for (const target of [
            { ...f.input.publication, repository: "https://attacker.example/repo" },
            { ...f.input.publication, repository: "owner/.." },
            { ...f.input.publication, repositoryId: "-100" },
            { ...f.input.publication, issueNumber: 1.2 },
            { ...f.input.publication, credentialPath: "/another/secret" },
        ]) {
            await assert.rejects(f.execute({ ...f.input, publication: target }), /Invalid GitHub/);
        }
        assert.equal(f.calls.length, 0);
    });
});

test("Factory publication rejects a different Project binding before model or GitHub access", async () => {
    await fixture(async (f) => {
        const projectId = parseProjectId(crypto.randomUUID());
        assert(projectId);
        await assert.rejects(f.execute({ ...f.input, projectId }), /does not match the worker binding/);
        assert.equal(f.modelCalls, 0);
        assert.deepEqual(f.calls, []);
    });
});

test("Factory publication honors durable rate backoff without repeatedly calling GitHub", async () => {
    await fixture(async (f) => {
        f.rateLimit = true;
        const started = Date.now();
        await assert.rejects(f.execute(f.input), /HTTP 429/);
        const saved: JsonRecord = JSON.parse(await readFile(f.publicationPath, "utf8"));
        const retryAfterMs = retryAfterSeconds * 1000;
        assert(typeof saved.retryAt === "number");
        assert(saved.retryAt >= started + retryAfterMs && saved.retryAt <= Date.now() + retryAfterMs);
        const calls = f.calls.length;
        await assert.rejects(f.execute(f.input), /backoff is pending/);
        assert.equal(f.calls.length, calls);
        assert.equal(f.modelCalls, 1);
    });
});
