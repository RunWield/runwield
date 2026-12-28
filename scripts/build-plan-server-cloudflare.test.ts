import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildPlanServerCloudflare } from "./build-plan-server-cloudflare.ts";
import { captureScriptProcess } from "./script-process.ts";

const realBundle = {
    async run(command: string, args: string[]) {
        const result = await captureScriptProcess(command, { args, stdout: "piped", stderr: "piped" });
        assert(result.success, new TextDecoder().decode(result.stderr));
    },
};

test("WS-SHARE-1: builds a portable Worker and a complete static review shell", async () => {
    const outputDir = await mkdtemp(join(tmpdir(), "plan-worker-build-"));
    try {
        await buildPlanServerCloudflare({ outputDir }, realBundle);
        const assetDir = join(outputDir, "assets");
        assert.deepEqual((await readdir(assetDir)).sort(), [
            "_astro",
            "_headers",
            "brand",
            "components.css",
            "review.html",
            "theme.css",
            "tokens.css",
            "workspace.css",
        ]);
        const html = await readFile(join(assetDir, "review.html"), "utf8");
        assert.match(html, /<astro-island[^>]*component-export="RemotePlanReview"[^>]*props="\{\}"/);
        const references = new Set(html.match(/\/_astro\/[\w.-]+|\/[\w-]+\.css|\/brand\/logo\.svg/g));
        assert(references.size > 5);
        for (const path of references) assert((await readFile(join(assetDir, path))).length > 0, path);
        assert.doesNotMatch(await readFile(join(assetDir, "workspace.css"), "utf8"), /@import "\.\/workspace-styles\//);
        assert.match(await readFile(join(assetDir, "_headers"), "utf8"), /\/_astro\/\*\s+Cache-Control: .*immutable/);
        const worker = await import(join(outputDir, "worker.js"));
        assert.equal((await worker.default.fetch(new Request("http://localhost/"), {})).status, 404);
        assert.equal(typeof worker.PlanServerDurableObject.prototype.alarm, "function");
    } finally {
        await rm(outputDir, { recursive: true });
    }
});

test("WS-SHARE-1: rejects a source asset and a runtime-only Worker import", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-worker-prohibited-"));
    const outputDir = join(root, "output");
    const astro = join(root, "client", "_astro");
    try {
        await mkdir(astro, { recursive: true });
        await mkdir(join(root, "server"));
        await writeFile(
            join(root, "server", "entry.mjs"),
            `export function handle() {
            return new Response("<html></html>", {headers: {"content-type": "text/html"}});
        }`,
        );
        const prohibited = join(astro, "private.ts");
        await writeFile(prohibited, "export const fixture = 1;");
        await assert.rejects(
            buildPlanServerCloudflare({ outputDir, workspaceDist: root }, realBundle),
            /Prohibited Cloudflare asset: private\.ts/,
        );
        await rm(prohibited);
        await writeFile(join(astro, "client.Abcde123.js"), "export {};");
        await assert.rejects(
            buildPlanServerCloudflare(
                { outputDir, workspaceDist: root },
                {
                    async run() {
                        await writeFile(join(outputDir, "worker.js"), 'import "node:fs";');
                    },
                },
            ),
            /Prohibited Cloudflare Worker import: node:fs/,
        );
    } finally {
        await rm(root, { recursive: true });
    }
});
