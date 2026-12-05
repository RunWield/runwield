import { CONFIG_DIR_NAME, SettingsManager } from "@earendil-works/pi-coding-agent";
import { assertEquals } from "../../testing/assertions.ts";
import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageCodeExtensions, type ResolvedResource } from "@runwield/pi-ai/package-resources";

test("packageCodeExtensions.filterCompatible returns enabled package resources with compatible package metadata", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-wld-extension-"));
    const nested = join(root, "src", "extensions");
    const compatiblePath = join(nested, "compatible.js");
    const incompatibleRoot = join(root, "incompatible");
    const incompatiblePath = join(incompatibleRoot, "index.js");

    try {
        await fsMkdir(nested, { recursive: true });
        await fsWriteFile(
            join(root, "package.json"),
            JSON.stringify({
                pi: {
                    extensions: ["./compatible.js"],
                    wld: {
                        compatible: true,
                        extensionApi: 1,
                        kind: "code-extension",
                    },
                },
            }),
        );
        await fsWriteFile(compatiblePath, "export default () => ({});\n");
        await fsMkdir(incompatibleRoot);
        await fsWriteFile(join(incompatibleRoot, "package.json"), JSON.stringify({ pi: {} }));
        await fsWriteFile(incompatiblePath, "export default () => ({});\n");

        const resources: ResolvedResource[] = [
            {
                path: compatiblePath,
                enabled: true,
                metadata: { source: "npm:ok", scope: "user", origin: "package", baseDir: nested },
            },
            {
                path: compatiblePath,
                enabled: false,
                metadata: { source: "npm:ok", scope: "user", origin: "package", baseDir: nested },
            },
            {
                path: incompatiblePath,
                enabled: true,
                metadata: { source: "npm:nope", scope: "user", origin: "package", baseDir: incompatibleRoot },
            },
            {
                path: compatiblePath,
                enabled: true,
                metadata: { source: "local", scope: "user", origin: "top-level", baseDir: nested },
            },
        ];

        const compatible = await packageCodeExtensions.filterCompatible(resources);
        assertEquals(compatible, [resources[0]]);
        assertEquals(
            await packageCodeExtensions.filterCompatible([
                {
                    ...resources[0],
                    metadata: { ...resources[0].metadata, baseDir: incompatibleRoot },
                },
            ]),
            [],
        );
        for (const manifest of [
            null,
            [],
            { pi: [] },
            { pi: { wld: [] } },
            { pi: { harns: { compatible: true } } },
            { pi: { wld: { compatible: true } } },
            { pi: { wld: { compatible: true, extensionApi: 2, kind: "code-extension" } } },
            { pi: { wld: { compatible: false, extensionApi: 1, kind: "code-extension" } } },
            { pi: { wld: { compatible: "false", extensionApi: 1, kind: "code-extension" } } },
            { pi: { wld: { compatible: "true", extensionApi: 1, kind: "code-extension" } } },
            { pi: { wld: { compatible: true, extensionApi: "1", kind: "code-extension" } } },
            { pi: { wld: { compatible: true, extensionApi: 1, kind: ["code-extension"] } } },
            { pi: { wld: { extensionApi: 1, kind: "code-extension" } } },
            { pi: { wld: { compatible: true, extensionApi: 1, kind: "metrics-exporter" } } },
        ]) {
            const manifestJson = JSON.stringify(manifest);
            await fsWriteFile(join(root, "package.json"), manifestJson);
            assertEquals(
                await packageCodeExtensions.filterCompatible(resources),
                [],
                `Accepted manifest ${manifestJson}`,
            );
        }
        await fsWriteFile(join(root, "package.json"), '{ "pi":');
        assertEquals(await packageCodeExtensions.filterCompatible(resources), []);
    } finally {
        await fsRm(root, { recursive: true }).catch(() => {});
    }
});

test("packageCodeExtensions.resolveInstalled uses the supplied Pi resource roots and settings", async (context) => {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-wld-extension-"));
    context.after(() => fsRm(root, { recursive: true, force: true }));
    const cwd = join(root, "project");
    const agentDir = join(root, "agent");
    const userPackage = join(agentDir, "user-package");
    const projectPackage = join(cwd, CONFIG_DIR_NAME, "project-package");
    for (const path of [userPackage, projectPackage]) {
        await fsMkdir(path, { recursive: true });
        await fsWriteFile(
            join(path, "package.json"),
            JSON.stringify({
                pi: {
                    extensions: ["index.js"],
                    wld: { compatible: true, extensionApi: 1, kind: "code-extension" },
                },
            }),
        );
        await fsWriteFile(join(path, "index.js"), "export default () => {};\n");
    }

    const settingsManager = SettingsManager.inMemory({ packages: ["./user-package"] });
    settingsManager.setProjectPackages(["./project-package"]);
    const resources = await packageCodeExtensions.resolveInstalled({ cwd, agentDir, settingsManager });
    assertEquals(
        resources.map(({ path, metadata }) => [path, metadata.scope]),
        [
            [join(projectPackage, "index.js"), "project"],
            [join(userPackage, "index.js"), "user"],
        ],
    );
});
