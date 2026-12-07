import { runtimeSourceArgs } from "../../../../test-support/runtime-source-args.ts";
import { test } from "node:test";
import { cp, readFile, symlink, writeFile } from "node:fs/promises";
import { captureForegroundProcess } from "@runwield/resources/process";
import { ok } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeControlFixture, within } from "./testing/session-save-test-fixture.ts";
import process from "node:process";

test("Worker startup death faults at the total deadline without a main-thread callback", async () => {
    const timeoutMs = 500;
    const f = await makeControlFixture();
    await f.ready();
    const runtimeRoot = join(f.root, "damaged-runtime");
    const packageRoot = join(runtimeRoot, "packages/session-runtime");
    try {
        await cp(new URL("../../../../packages/session-runtime", import.meta.url), packageRoot, { recursive: true });
        await symlink(
            fileURLToPath(new URL("../../../../node_modules", import.meta.url)),
            join(runtimeRoot, "node_modules"),
            "junction",
        );
        // Interrupt the real worker at startup in a disposable copy of the package.
        const worker = join(packageRoot, "remote/session-save-worker.ts");
        const startup = `import { writeFileSync } from "node:fs";
            writeFileSync(new URL("./worker-started", import.meta.url), "started");
            throw new Error("Worker startup death");\n`;
        await writeFile(worker, startup + (await readFile(worker, "utf8")));
        const script = `import { readFileSync } from "node:fs";
            import { RemoteSessionSaveBridge } from "./packages/session-runtime/remote/save.ts";
            const bridge = new RemoteSessionSaveBridge(JSON.parse(readFileSync(0, "utf8")));
            const started = performance.now();
            let failure;
            let sticky = false;
            try { bridge.request("hydrate"); } catch (error) { failure = error; }
            const elapsed = performance.now() - started;
            try { bridge.request("checkpoint"); } catch (error) { sticky = error === failure; }
            bridge.close();
            console.log(JSON.stringify({ message: failure?.message, sticky, elapsed }));`;
        const entry = join(runtimeRoot, "client.ts");
        await writeFile(entry, script);
        const output = await within(
            captureForegroundProcess(process.execPath, {
                args: runtimeSourceArgs(["run", "-A", "--no-check", entry]),
                stdinText: JSON.stringify({
                    baseUrl: f.baseUrl,
                    credential: f.control.credential,
                    operation: f.owner.operation,
                    timeoutMs,
                }),
                env: { HOME: f.home, MNEMOTECA_DB_PATH: join(f.home, "memory.sqlite3") },
                cwd: f.remoteProject,
            }),
        );
        assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
        const result: { message: string; sticky: boolean; elapsed: number } = JSON.parse(
            new TextDecoder().decode(output.stdout),
        );
        assertStringIncludes(result.message, "Remote Session save deadline exceeded");
        assertEquals(result.sticky, true);
        ok(result.elapsed >= timeoutMs - 25, `Save deadline fired early after ${result.elapsed} ms`);
        // Allow scheduling delays without accepting a two-second wait.
        ok(result.elapsed <= timeoutMs + 750, `Save deadline fired late after ${result.elapsed} ms`);
        assertEquals(await readFile(join(packageRoot, "remote/worker-started"), "utf8"), "started");
        assertEquals(f.owner.inspect().contents, f.initial);
        assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).generation, null);
    } finally {
        await f.close();
    }
});
