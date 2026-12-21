import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { CommandResult, PRRuntime } from "@plannotator/shared/pr-types.ts";
import { getCwd } from "@runwield/resources/home";
import type { CodeReviewAnnotation } from "@runwield/session-runtime/interactions";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../test-support/assertions.ts";
import { ReviewImageUploads, reviewImageUploadApi } from "../routes/api/review-image-handlers.ts";
import { ForgeReviewPublication, postForgeReview } from "./forge-review.ts";
import type { PRReviewTarget } from "./review-target.ts";

const base = "a".repeat(40);
const reviewedHead = "b".repeat(40);
const patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
function ok(stdout = ""): CommandResult {
    return { exitCode: 0, stdout, stderr: "" };
}
function http(status: number, body = "{}"): CommandResult {
    return { exitCode: status >= 400 ? 1 : 0, stdout: `HTTP/2.0 ${status} Reply\r\n\r\n${body}`, stderr: "" };
}

function fixture(platform: "github" | "gitlab", githubHost = "github.com") {
    const uploads = new ReviewImageUploads();
    const publication = new ForgeReviewPublication(uploads);
    const state = {
        head: reviewedHead,
        permission: "WRITE",
        uploadFailure: 0,
        lineFailure: 0,
        unknownSubmission: false,
        moveHeadOnUpload: false,
    };
    const uploaded: Array<{ name: string; bytes: number[]; url: string }> = [];
    const mutations: { endpoint: string; input: string }[] = [];
    const ref =
        platform === "github"
            ? { platform, host: githubHost, owner: "org", repo: "repo", number: 1 }
            : { platform, host: "gitlab.example.com", projectPath: "org/repo", iid: 1 };
    const url =
        platform === "github"
            ? `https://${githubHost}/org/repo/pull/1`
            : `https://${ref.host}/org/repo/-/merge_requests/1`;
    const metadata = {
        ...ref,
        title: "Review",
        author: "author",
        baseBranch: "main",
        headBranch: "topic",
        baseSha: base,
        headSha: reviewedHead,
        url,
    };
    const runtime: PRRuntime = {
        async runCommand(cmd, args) {
            const [group, endpoint] = args;
            if (group === "auth") return ok();
            if (args.includes("POST")) {
                if (state.uploadFailure) return http(state.uploadFailure);
                const path = args[args.indexOf("--input") + 1];
                let name: string;
                let bytes: number[];
                let remote: string;
                if (cmd === "gh") {
                    const endpointUrl = new URL(endpoint);
                    assertEquals(endpointUrl.origin, `https://uploads.${githubHost}`);
                    assertEquals(endpointUrl.pathname, "/user-attachments/assets");
                    assertEquals(endpointUrl.searchParams.get("repository_id"), "42");
                    assertEquals(endpointUrl.searchParams.get("content_type"), "image/png");
                    assertEquals(args.includes("Content-Type: application/octet-stream"), true);
                    name = endpointUrl.searchParams.get("name") || "";
                    bytes = [...(await readFile(path))];
                    remote = `https://${githubHost}/user-attachments/assets/${name}`;
                    uploaded.push({ name, bytes, url: remote });
                    if (state.moveHeadOnUpload) state.head = "c".repeat(40);
                    return http(201, JSON.stringify({ url: remote }));
                }
                assertEquals(endpoint, "projects/org%2Frepo/uploads");
                assertEquals(args[args.indexOf("--hostname") + 1], ref.host);
                const type = args.find((arg) => arg.startsWith("Content-Type: multipart/form-data"))?.slice(14);
                const multipart = await readFile(path);
                const data = await new Response(multipart, { headers: { "Content-Type": type || "" } }).formData();
                const part = data.get("file");
                if (!(part instanceof File)) throw new Error("Missing GitLab image part");
                assertEquals(part.type, "image/png");
                name = part.name;
                bytes = [...new Uint8Array(await part.arrayBuffer())];
                const fullPath = `/-/project/42/uploads/hash/${name}`;
                remote = `https://${ref.host}${fullPath}`;
                uploaded.push({ name, bytes, url: remote });
                return http(201, JSON.stringify({ full_path: fullPath, url: `/uploads/hash/${name}` }));
            }
            if (cmd === "gh") {
                if (group === "pr" && endpoint === "view")
                    return ok(
                        JSON.stringify({
                            id: "node",
                            title: "Review",
                            author: { login: "author" },
                            baseRefName: "main",
                            headRefName: "topic",
                            baseRefOid: base,
                            headRefOid: state.head,
                            url,
                        }),
                    );
                if (group === "pr" && endpoint === "diff") return ok(patch);
                if (endpoint === "graphql")
                    return ok(
                        JSON.stringify({
                            data: { repository: { databaseId: 42, viewerPermission: state.permission } },
                        }),
                    );
                if (endpoint === "user") return ok("reviewer");
                return ok();
            }
            if (endpoint.endsWith("raw_diffs")) return ok(patch);
            return ok(
                JSON.stringify({
                    title: "Review",
                    author: { username: "author" },
                    target_branch: "main",
                    source_branch: "topic",
                    diff_refs: { base_sha: base, start_sha: base, head_sha: state.head },
                    web_url: url,
                }),
            );
        },
        runCommandWithInput(_cmd, args, input) {
            const endpoint = args[1];
            mutations.push({ endpoint, input });
            if (state.unknownSubmission) return Promise.resolve({ exitCode: 1, stdout: "", stderr: "connection lost" });
            if (endpoint.endsWith("discussions") && input.includes('"position_type":"text"') && state.lineFailure)
                return Promise.resolve(http(state.lineFailure));
            if (endpoint === "graphql")
                return Promise.resolve(
                    http(200, JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "thread" } } } })),
                );
            return Promise.resolve(http(201, JSON.stringify({ id: 7, node_id: "pending-review" })));
        },
    };
    const target: PRReviewTarget = {
        mode: "pr",
        ref,
        metadata,
        projectRoot: getCwd(),
        baseLabel: "main",
        baseRef: base,
        gitRef: reviewedHead,
        remote: "origin",
        runtime,
        runtimeForCwd: () => runtime,
        captureComparison: () =>
            Promise.resolve({ diff: patch, head: reviewedHead, ancestor: base, tree: reviewedHead }),
    };
    return { target, publication, uploads, state, uploaded, mutations };
}

async function upload(uploads: ReviewImageUploads, name: string, sample: number) {
    const bytes = [137, 80, 78, 71, 13, 10, 26, 10, sample];
    const form = new FormData();
    form.set("file", new File([new Uint8Array(bytes)], name, { type: "image/png" }));
    const response = await reviewImageUploadApi(
        new Request("http://localhost/api/upload", { method: "POST", body: form }),
        uploads,
    );
    assertEquals(response.status, 200);
    const data = (await response.json()) as { path: string };
    return { path: data.path, bytes };
}

for (const provider of ["github", "gitlab"] as const) {
    test(`${provider} publishes distinct general, line and file pictures with the selected review action`, async () => {
        const { target, publication, uploads, uploaded, mutations } = fixture(provider);
        try {
            const prose = await upload(uploads, "prose.png", 1);
            const line = await upload(uploads, "line.png", 2);
            const file = await upload(uploads, "file.png", 3);
            const action = provider === "github" ? "approve" : "comment";
            const result = await postForgeReview(target, {
                action,
                publication,
                feedback: "",
                annotations: [
                    {
                        id: "prose",
                        scope: "general",
                        guideProse: { originalText: "Selected words\nSecond line" },
                        text: "General note",
                        images: [{ path: prose.path }, { path: prose.path }],
                    },
                    { id: "line", file: "a.ts", line: 1, text: "Line note", images: [{ path: line.path }] },
                    { id: "file", file: "a.ts", scope: "file", images: [{ path: file.path }] },
                ],
            });
            assertEquals(result.status, "posted");
            assertEquals(
                uploaded.map(({ bytes }) => bytes),
                [prose.bytes, line.bytes, file.bytes],
            );
            const [first, second, third] = mutations.map(({ input }) => JSON.parse(input));
            const [generalBody, lineBody, fileBody] =
                provider === "github"
                    ? [third.body, first.comments[0].body, second.variables.body]
                    : [first.body, second.body, third.body];
            for (const [index, body] of [generalBody, lineBody, fileBody].entries()) {
                assertEquals(body.split(uploaded[index].url).length, 2);
                assertEquals(uploaded.filter(({ url }) => body.includes(url)).length, 1);
                assertEquals(
                    [prose.path, line.path, file.path].some((handle) => body.includes(handle)),
                    false,
                );
            }
            assertStringIncludes(generalBody, "> Selected words\n> Second line\n\nGeneral note");
            if (provider === "github") {
                assertEquals(first.commit_id, reviewedHead);
                assertEquals(first.comments[0].line, 1);
                assertEquals(second.variables.path, "a.ts");
                assertEquals(third.event, "APPROVE");
            } else {
                assertEquals(second.position.head_sha, reviewedHead);
                assertEquals(second.position.new_line, 1);
                assertEquals(third.position.position_type, "file");
                assertEquals(
                    mutations.some(({ endpoint }) => endpoint.endsWith("approve")),
                    false,
                );
            }
            assertEquals(mutations.length, 3);
        } finally {
            await uploads.close();
        }
    });
}

test("a refused upload holds approval; retry reuses success and permits picture removal", async () => {
    const { target, publication, uploads, uploaded, state, mutations } = fixture("github");
    try {
        const first = await upload(uploads, "kept.png", 1);
        const second = await upload(uploads, "removed.png", 2);
        const run = target.runtime.runCommand;
        target.runtime.runCommand = async (cmd, args, options) => {
            if (args[1]?.startsWith("https://uploads.")) state.uploadFailure = uploaded.length ? 404 : 0;
            return await run(cmd, args, options);
        };
        const note: CodeReviewAnnotation = { text: "Note", images: [{ path: first.path }, { path: second.path }] };
        const request = { action: "approve" as const, publication, feedback: "", annotations: [note] };
        await assertRejects(() => postForgeReview(target, request), Error, "signed-in credential");
        assertEquals(
            uploaded.map(({ name }) => name),
            ["kept.png"],
        );
        assertEquals(mutations, []);
        note.images = [{ path: first.path }];
        assertEquals((await postForgeReview(target, request)).status, "posted");
        assertEquals(
            uploaded.map(({ name }) => name),
            ["kept.png"],
        );
        assertEquals(JSON.parse(mutations[0].input).event, "APPROVE");
        assertStringIncludes(JSON.parse(mutations[0].input).body, uploaded[0].url);
    } finally {
        await uploads.close();
    }
});

test("a different review's handle and an absolute path cannot publish a picture", async () => {
    const { target, publication, uploads, uploaded, mutations } = fixture("github");
    const foreign = new ReviewImageUploads();
    try {
        const { path } = await upload(foreign, "private.png", 42);
        for (const candidate of [path, foreign.get(path)?.filePath || ""]) {
            await assertRejects(
                () =>
                    postForgeReview(target, {
                        action: "approve",
                        publication,
                        feedback: "",
                        annotations: [{ images: [{ path: candidate }] }],
                    }),
                Error,
                "does not belong to this review",
            );
        }
        assertEquals(uploaded, []);
        assertEquals(mutations, []);
    } finally {
        await foreign.close();
        await uploads.close();
    }
});

test("a stale PR does not upload, and a push during an upload does not submit", async () => {
    const { target, publication, uploads, uploaded, state, mutations } = fixture("github");
    try {
        const { path } = await upload(uploads, "picture.png", 1);
        const request = {
            action: "approve" as const,
            publication,
            feedback: "",
            annotations: [{ images: [{ path }] }],
        };
        state.head = base;
        assertEquals((await postForgeReview(target, request)).status, "refused");
        assertEquals(uploaded, []);
        state.head = reviewedHead;
        state.moveHeadOnUpload = true;
        assertEquals((await postForgeReview(target, request)).status, "refused");
        assertEquals(uploaded.length, 1);
        assertEquals(mutations, []);
    } finally {
        await uploads.close();
    }
});

test("unsupported GitHub hosts and read-only accounts cannot publish pictures", async () => {
    for (const [host, message] of [
        ["github.example.com", "Enterprise Server"],
        ["github.com", "write access"],
    ]) {
        const { target, publication, uploads, uploaded, state, mutations } = fixture("github", host);
        try {
            state.permission = "READ";
            const { path } = await upload(uploads, "picture.png", 1);
            await assertRejects(
                () =>
                    postForgeReview(target, {
                        action: "comment",
                        publication,
                        feedback: "",
                        annotations: [{ images: [{ path }] }],
                    }),
                Error,
                message,
            );
            assertEquals(uploaded, []);
            assertEquals(mutations, []);
        } finally {
            await uploads.close();
        }
    }
});

test("GitLab retry posts only the unsent line comment when the note, file and approval landed", async () => {
    const { target, publication, uploads, uploaded, mutations, state } = fixture("gitlab");
    try {
        const { path } = await upload(uploads, "picture.png", 1);
        const annotations = [
            { id: "general", text: "General note", images: [{ path }] },
            { id: "line", file: "a.ts", line: 1, text: "Line note", images: [{ path }] },
            { id: "file", file: "a.ts", scope: "file", text: "File note", images: [{ path }] },
        ];
        const request = { action: "approve" as const, publication, feedback: "", annotations };
        state.lineFailure = 422;
        const result = await postForgeReview(target, request);
        assertEquals(result.status, "partial");
        assertStringIncludes(result.message, "already recorded the approval");
        assertEquals([...publication.sentAnnotationIds], ["general", "file"]);
        assertEquals(JSON.parse(mutations.find(({ endpoint }) => endpoint.endsWith("/approve"))?.input || "{}"), {
            sha: reviewedHead,
        });
        const previous = mutations.length;
        state.lineFailure = 0;
        annotations[0].text = "Edited general text must not repost the delivered comment";
        assertEquals((await postForgeReview(target, request)).status, "posted");
        assertEquals(uploaded.length, 1);
        assertEquals(mutations.slice(previous).length, 1);
        assertStringIncludes(mutations[previous].input, uploaded[0].url);
        assertStringIncludes(mutations[previous].input, "Line note");
    } finally {
        await uploads.close();
    }
});

test("GitHub does not repeat a submission when the first response could have been lost", async () => {
    const { target, publication, uploads, mutations, state } = fixture("github");
    try {
        const { path } = await upload(uploads, "picture.png", 1);
        const request = {
            action: "approve" as const,
            publication,
            feedback: "",
            annotations: [{ images: [{ path }] }],
        };
        state.unknownSubmission = true;
        const result = await postForgeReview(target, request);
        assertEquals(result.status, "partial");
        assertStringIncludes(result.message, "did not confirm");
        state.unknownSubmission = false;
        assertEquals((await postForgeReview(target, request)).status, "partial");
        assertEquals(mutations.length, 1);
    } finally {
        await uploads.close();
    }
});
