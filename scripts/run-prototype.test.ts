import { fileURLToPath } from "node:url";
import { captureScriptProcess } from "./script-process.ts";
import { runtimeSourceArgs } from "../test-support/runtime-source-args.ts";
import { getCwd } from "@runwield/resources/home";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { assertEquals, assertRejects } from "../test-support/assertions.ts";
import { join } from "node:path";
import { findTrackedPrototypeArtifacts, validatePrototypeSetup } from "./run-prototype.ts";

async function makeGitFixture(): Promise<string> {
    const dir = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
    await captureScriptProcess("git", { args: ["init"], cwd: dir, stdout: "null", stderr: "null" });
    await fsWriteFile(join(dir, ".gitignore"), "prototypes/\n");
    return dir;
}

async function makePrototype(dir: string, slug: string, task = "bun -e 'console.log(1)'"): Promise<string> {
    const root = join(dir, "prototypes", slug);
    await fsMkdir(root, { recursive: true });
    await fsWriteFile(join(root, "README.md"), `# ${slug}\n`);
    await fsWriteFile(join(root, "package.json"), JSON.stringify({ scripts: { dev: task } }, null, 4));
    return root;
}

test("prototype setup admits safe names and refuses ambiguous or escaping paths", async () => {
    const dir = await makeGitFixture();
    try {
        for (const slug of ["plan-review-toolbar", "plan2-review"]) {
            await makePrototype(dir, slug);
            assertEquals(
                (await validatePrototypeSetup(dir, slug)).relativeConfigPath,
                `prototypes/${slug}/package.json`,
            );
        }
        for (const slug of ["PlanReview", "../escape", "plan--review", "plan_review"]) {
            await assertRejects(() => validatePrototypeSetup(dir, slug), Error, "kebab-case");
        }
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("prototype setup requires ignored prototypes root, local Bun config, and dev task", async () => {
    const dir = await makeGitFixture();
    try {
        await makePrototype(dir, "happy-path");
        const setup = await validatePrototypeSetup(dir, "happy-path");
        assertEquals(setup.relativeConfigPath, "prototypes/happy-path/package.json");

        await fsMkdir(join(dir, "prototypes", "missing-dev"), { recursive: true });
        await fsWriteFile(join(dir, "prototypes", "missing-dev", "package.json"), JSON.stringify({ scripts: {} }));
        await assertRejects(
            () => validatePrototypeSetup(dir, "missing-dev"),
            Error,
            "must define a local scripts.dev command",
        );
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("prototype setup fails when the root is not ignored", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
    try {
        await captureScriptProcess("git", { args: ["init"], cwd: dir, stdout: "null", stderr: "null" });
        await makePrototype(dir, "not-ignored");
        await assertRejects(() => validatePrototypeSetup(dir, "not-ignored"), Error, "must be gitignored");
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("repository has no tracked executable prototype artifacts", async () => {
    assertEquals(await findTrackedPrototypeArtifacts({ cwd: getCwd() }), []);
});

test("prototype launcher executes the configured Bun script and preserves its exit code", async () => {
    const dir = await makeGitFixture();
    try {
        const root = await makePrototype(dir, "real-launch", "bun dev.js");
        await fsWriteFile(
            join(root, "dev.js"),
            'import {writeFile} from "node:fs/promises"; await writeFile("ran.txt", "configured dev task"); const input = await Bun.stdin.text(); console.log("received:" + input.trim()); console.error("diagnostic"); process.exit(7);',
        );
        const result = await captureScriptProcess(process.execPath, {
            args: runtimeSourceArgs([
                "run",
                "-A",
                fileURLToPath(new URL("./run-prototype.ts", import.meta.url)),
                "real-launch",
            ]),
            cwd: dir,
            input: "owner input\n",
            stdout: "piped",
            stderr: "piped",
        });
        assertEquals(await fsReadFile(join(root, "ran.txt"), "utf8"), "configured dev task");
        assertEquals(result.code, 7);
        assertEquals(new TextDecoder().decode(result.stdout).trim(), "received:owner input");
        assertEquals(new TextDecoder().decode(result.stderr).includes("diagnostic"), true);
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("repository scan catches force-added ignored prototypes and production prototype markers", async () => {
    const dir = await makeGitFixture();
    try {
        const marker = ["THROWAWAY", "PROTOTYPE"].join(" ");
        await makePrototype(dir, "tracked-prototype");
        await fsMkdir(join(dir, "docs"), { recursive: true });
        await fsMkdir(join(dir, "scripts"), { recursive: true });
        await fsMkdir(join(dir, "packages", "bundled-assets", "skills", "prototype"), { recursive: true });
        await fsMkdir(join(dir, "src", "ui", "__fixtures__"), { recursive: true });
        await fsWriteFile(join(dir, "docs", "DesignPrototype.md"), "production docs are guarded\n");
        await fsWriteFile(join(dir, "scripts", "foo.prototype.js"), "export const x = 1;\n");
        await fsWriteFile(join(dir, "scripts", "foo.prototype.test.js"), `// ${marker}\n`);
        await fsWriteFile(
            join(dir, "packages", "bundled-assets", "skills", "prototype", "helper.js"),
            `// ${marker}\n`,
        );
        await fsWriteFile(
            join(dir, "packages", "bundled-assets", "skills", "prototype", "README.md"),
            `${marker} docs\n`,
        );
        await fsWriteFile(join(dir, "src", "ui", "Widget.prototype.test.js"), "export const x = 1;\n");
        await fsWriteFile(join(dir, "src", "ui", "WidgetPrototype.js"), "export const x = 1;\n");
        await fsWriteFile(join(dir, "src", "ui", "marker.js"), `// ${marker}\n`);
        await fsWriteFile(join(dir, "src", "ui", "__fixtures__", "FixturePrototype.js"), `// ${marker}\n`);
        await captureScriptProcess("git", {
            args: [
                "add",
                "-f",
                "prototypes/tracked-prototype/README.md",
                "docs/DesignPrototype.md",
                "scripts/foo.prototype.js",
                "scripts/foo.prototype.test.js",
                "packages/bundled-assets/skills/prototype/helper.js",
                "packages/bundled-assets/skills/prototype/README.md",
                "src/ui/Widget.prototype.test.js",
                "src/ui/WidgetPrototype.js",
                "src/ui/marker.js",
                "src/ui/__fixtures__/FixturePrototype.js",
            ],
            cwd: dir,
            stdout: "null",
            stderr: "null",
        });
        assertEquals(await findTrackedPrototypeArtifacts({ cwd: dir }), [
            "docs/DesignPrototype.md",
            "packages/bundled-assets/skills/prototype/helper.js",
            "prototypes/tracked-prototype/README.md",
            "scripts/foo.prototype.js",
            "scripts/foo.prototype.test.js",
            "src/ui/Widget.prototype.test.js",
            "src/ui/WidgetPrototype.js",
            "src/ui/marker.js",
        ]);
    } finally {
        await fsRm(dir, { recursive: true });
    }
});
