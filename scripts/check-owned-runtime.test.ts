import { test } from "node:test";
import { strict as assert } from "node:assert";
import { auditRuntimeSource, checkOwnedRuntime } from "./check-owned-runtime.ts";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { captureScriptProcess } from "./script-process.ts";
import { defineCommittedGitFixture } from "../test-support/git-test-fixture.ts";

test("the root layout guard allows application-local src directories", async () => {
    const fixture = defineCommittedGitFixture({
        "src/obsolete.ts": "export {};",
        "apps/sample/src/entry.ts": "export {};",
    });
    const root = await fixture.checkout({ prefix: "runwield-root-layout-" });
    try {
        assert.deepEqual(
            (await checkOwnedRuntime(root)).map(({ file }) => file),
            ["src"],
        );
        await rm(join(root, "src"), { recursive: true });
        assert.deepEqual(await checkOwnedRuntime(root), []);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("owned-runtime guard rejects registry imports in source, Astro, and HTML", () => {
    for (const source of [
        "import data from 'jsr:@std/fs'",
        "await import('npm:astro@7.3.3')",
        "const mod = require('npm:lodash');",
    ]) {
        assert.ok(auditRuntimeSource(source, "brand/tool.ts").length, source);
    }
    assert.ok(auditRuntimeSource("---\nawait import('jsr:@std/path');\n---\n<p>Hello</p>", "page.astro").length);
    assert.ok(auditRuntimeSource("<script>import('npm:astro@7.3.3')</script>", "preview.html").length);
});

test("owned-runtime guard preserves inert examples and Node builtin imports", () => {
    const source = "// npm:@example/pkg is illustrative\nconst example = 'import(\"jsr:@std/fs\")';";
    assert.deepEqual(auditRuntimeSource(source, "apps/example.ts"), []);
    assert.deepEqual(auditRuntimeSource("<p>import('npm:astro')</p>", "preview.html"), []);
    assert.deepEqual(auditRuntimeSource("import process from 'node:process'; process.cwd()", "apps/runtime.ts"), []);
});

test("maintained mascot tools execute with Bun and an empty executable search path", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-brand-runtime-"));
    const repository = fileURLToPath(new URL("../", import.meta.url));
    const files = [
        "brand/mascot/loops/build.ts",
        "brand/mascot/loops/terminal.ts",
        "brand/mascot/loops/sprites.ts",
        "brand/mascot/loops/preview.template.html",
        "brand/mascot/readme/build.ts",
        "brand/runwield-tui.png",
        "brand/runwield-tui-triage.png",
        "packages/bundled-assets/mascot/frames.ts",
        "packages/design-system/theme-bridge.ts",
        "packages/design-system/themes/dark.ts",
    ];
    try {
        for (const file of files) {
            await mkdir(dirname(join(root, file)), { recursive: true });
            await cp(join(repository, file), join(root, file));
        }
        for (const args of [
            ["brand/mascot/loops/terminal.ts", "reviewer", "--snapshot"],
            ["brand/mascot/loops/build.ts"],
            ["brand/mascot/readme/build.ts"],
        ]) {
            const result = await captureScriptProcess(process.execPath, {
                args: ["--no-env-file", "--no-install", ...args],
                cwd: root,
                env: { PATH: "" },
                signal: AbortSignal.timeout(30_000),
            });
            assert.equal(result.code, 0, new TextDecoder().decode(result.stderr));
            if (args.includes("--snapshot"))
                assert.match(new TextDecoder().decode(result.stdout), /reviewer · 20 columns × 9 rows/);
        }
        assert.match(await readFile(join(root, "brand/mascot/readme/base.svg"), "utf8"), /<svg/);
        assert.match(await readFile(join(root, "brand/mascot/loops/preview.html"), "utf8"), /data:image\/png;base64,/);
        const frames = JSON.parse(await readFile(join(root, "brand/mascot/loops/exports/frames.json"), "utf8"));
        assert.equal(frames.animations.length, 8);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
