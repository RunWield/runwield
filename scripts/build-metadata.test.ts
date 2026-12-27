import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { notDeepStrictEqual as assertNotEquals } from "node:assert/strict";
import { assertEquals, assertRejects } from "../test-support/assertions.ts";
import { join } from "node:path";
import { computeBuildIdentity, sha256File, verifyBuildArtifact } from "./build-metadata.ts";
import type { ArtifactMetadata } from "./build-metadata.ts";
import { prepareDevelopmentArtifacts } from "./release-assets.ts";
import { writeBuildIdentityFile } from "./write-version.ts";

async function fixture() {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
    for (const dir of [
        "apps/plan-server",
        "apps/cli/cmd/sleep",
        "apps/tui",
        "apps/workspace",
        "scripts",
        "packages/acp",
        "packages/agents/definitions",
        "packages/browser-review",
        "packages/bundled-assets",
        "packages/connect",
        "packages/design-system",
        "packages/owner-coordination",
        "packages/parsing",
        "packages/pi-ai",
        "packages/plan-lifecycle",
        "packages/plan-server",
        "packages/plan-store",
        "packages/projects",
        "packages/resources",
        "packages/session-files",
        "packages/session-runtime",
        "packages/tools",
        "packages/terminal-theme",
        "packages/workflow/publication-format",
        "packages/workflow-presentation",
        "plugins",
        "third_party/plannotator/packages",
        "brand",
        "packaging/remote",
        "dist/workspace-runtime",
        "node_modules/@earendil-works/pi-coding-agent/dist/utils",
    ]) {
        await fsMkdir(join(root, dir), { recursive: true });
    }
    for (const file of [
        "package.json",
        "bun.lock",
        "bunfig.toml",
        "tsconfig.json",
        "tsconfig.bun.json",
        "config.schema.json",
        "packages/resources/runtime-root.ts",
        "apps/cli/cli.ts",
        "packaging/remote/tested-dependencies.json",
        "packages/resources/version.ts",
        "scripts/compile-bun.ts",
        "packages/tools/routing.ts",
        "dist/workspace-runtime/server.mjs",
        "node_modules/@earendil-works/pi-coding-agent/dist/utils/worker.js",
    ]) {
        await fsWriteFile(join(root, file), "initial");
    }
    return root;
}

test("common identity changes for dirty included source and resources, not generated identity/version", async () => {
    const root = await fixture();
    try {
        const identity = () => computeBuildIdentity(root, "bun:1.4.3", ["compile", "--bundle"]);
        const first = await identity();
        await fsWriteFile(join(root, "obsolete.json"), "obsolete runtime configuration");
        await fsWriteFile(join(root, "obsolete.lock"), "obsolete runtime lock");
        assertEquals(await identity(), first);
        await writeBuildIdentityFile(join(root, "packages/resources/build-identity.ts"), first);
        await fsWriteFile(join(root, "packages/resources/version.ts"), "release");
        assertEquals(await identity(), first);
        await fsWriteFile(join(root, "apps/cli/cli.ts"), "dirty, same commit");
        assertNotEquals(await identity(), first);
        const changedSource = await identity();
        await fsWriteFile(join(root, "packages/tools/routing.ts"), "changed package source");
        assertNotEquals(await identity(), changedSource);
        for (const file of [
            "apps/cli/cmd/sleep/prompt.md",
            "apps/plan-server/server.ts",
            "apps/tui/tui.ts",
            "apps/workspace/server.ts",
            "packages/browser-review/server.ts",
            "packages/owner-coordination/runtime.ts",
            "packages/terminal-theme/theme.ts",
            "packages/acp/index.ts",
            "packages/agents/definitions/router.md",
            "packages/connect/coordinator.ts",
            "plugins/runwield-adapter.json",
            "packages/bundled-assets/index.ts",
            "packages/pi-ai/image-resize-worker.ts",
            "packages/parsing/front-matter.ts",
            "packages/pi-ai/index.ts",
            "packages/plan-lifecycle/index.ts",
            "packages/plan-server/index.ts",
            "packages/plan-store/index.ts",
            "packages/projects/registry.ts",
            "packages/resources/home.ts",
            "packages/resources/runtime-root.ts",
            "packages/session-files/index.ts",
            "packages/session-runtime/index.ts",
            "packages/workflow/index.ts",
            "packages/workflow-presentation/workflow-presentation.ts",
            "packages/workflow/publication-format/index.ts",
        ]) {
            const before = await identity();
            await fsWriteFile(join(root, file), "changed build input");
            assertNotEquals(await identity(), before);
        }
        const changed = await identity();
        await fsWriteFile(join(root, "dist/workspace-runtime/server.mjs"), "changed resource");
        assertNotEquals(await identity(), changed);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("common identity includes lock, compiler version/options and explicit npm resources", async () => {
    const root = await fixture();
    try {
        const identity = () => computeBuildIdentity(root, "bun:1.4.3", ["--bundle"]);
        const first = await identity();
        assertNotEquals(await computeBuildIdentity(root, "bun:1.4.4", ["--bundle"]), first);
        assertNotEquals(await computeBuildIdentity(root, "bun:1.4.3", ["--minify"]), first);
        for (const file of [
            "bun.lock",
            "packaging/remote/tested-dependencies.json",
            "package.json",
            "bunfig.toml",
            "tsconfig.json",
            "tsconfig.bun.json",
            "node_modules/@earendil-works/pi-coding-agent/dist/utils/worker.js",
        ]) {
            const before = await identity();
            await fsWriteFile(join(root, file), "changed");
            assertNotEquals(await identity(), before);
        }
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("development bundle verifies all checksums, build identities and GNU targets before staging", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
    const paths = ["launcher", "x64", "arm64"].map((name) => join(root, name));
    const targets = ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"];
    const output = join(root, "bundle");
    try {
        for (let index = 0; index < paths.length; index++) {
            await fsWriteFile(paths[index], `binary ${index}`);
            await fsWriteFile(
                `${paths[index]}.build.json`,
                JSON.stringify({
                    schema: 1,
                    protocol: 1,
                    buildId: "a".repeat(64),
                    target: targets[index],
                    version: "test-build",
                    sha256: await sha256File(paths[index]),
                }),
            );
        }
        await prepareDevelopmentArtifacts(paths[0], paths[1], paths[2], output);
        assertEquals(
            (await verifyBuildArtifact(join(output, "wld-aarch64-unknown-linux-gnu"))).buildId,
            "a".repeat(64),
        );
        await fsWriteFile(paths[1], "corrupted");
        await assertRejects(
            () => prepareDevelopmentArtifacts(paths[0], paths[1], paths[2], join(root, "invalid")),
            Error,
            "checksum",
        );
        await fsWriteFile(paths[1], "binary 1");
        const bad: ArtifactMetadata = JSON.parse(await fsReadFile(`${paths[2]}.build.json`, "utf8"));
        bad.buildId = "b".repeat(64);
        await fsWriteFile(`${paths[2]}.build.json`, JSON.stringify(bad));
        await assertRejects(
            () => prepareDevelopmentArtifacts(paths[0], paths[1], paths[2], join(root, "invalid")),
            Error,
            "mismatched",
        );
        assertEquals(
            await fsStat(join(root, "invalid"))
                .then(() => true)
                .catch(() => false),
            false,
        );
        bad.buildId = "a".repeat(64);
        bad.version = "another-release";
        await fsWriteFile(`${paths[2]}.build.json`, JSON.stringify(bad));
        await assertRejects(
            () => prepareDevelopmentArtifacts(paths[0], paths[1], paths[2], join(root, "invalid")),
            Error,
            "VERSION",
        );
    } finally {
        await fsRm(root, { recursive: true });
    }
});
