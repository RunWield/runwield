import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { pathToFileURL as toFileUrl } from "node:url";
import { copyProduction, withServer } from "../../test-support/langfuse-exporter-fixture.ts";
import { observation } from "./test-fixture.ts";

test("production-only copy loads and sends without repository configuration or dependencies", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-"));
    try {
        const packageRoot = join(root, "package");
        await copyProduction(packageRoot);
        await withServer(async ({ context, requests }) => {
            const script = join(root, "check.ts");
            await writeFile(
                script,
                `import {deliver, confirm} from ${JSON.stringify(
                    toFileUrl(join(packageRoot, "exporter.ts")).href,
                )};\nconsole.log(JSON.stringify(await deliver(${JSON.stringify(observation())}, ${JSON.stringify(
                    context,
                )})));\nconsole.log(typeof confirm);\n`,
            );
            const child = Bun.spawn([process.execPath, "run", "--no-install", script], {
                cwd: root,
                stdout: "pipe",
                stderr: "pipe",
            });
            const [code, stdout, stderr] = await Promise.all([
                child.exited,
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
            ]);
            assertEquals(code, 0, stderr);
            assertEquals(stdout.trim(), '{"outcome":"accepted","code":"otlp_success"}\nfunction');
            assertEquals(requests.length, 1);
        });
    } finally {
        await rm(root, { recursive: true });
    }
});
