import process from "node:process";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { assertEquals, assertRejects } from "../test-support/assertions.ts";
import { join } from "node:path";
import { readWorkspaceStyles } from "@runwield/browser-review/workspace-styles";
import { buildPlanServerRuntime, findProhibitedRuntimeFiles, listRuntimeFiles } from "./build-plan-server-runtime.ts";

interface RuntimeBuildCommand {
    command: string;
    args: string[];
}

async function makeTempRoot(): Promise<string> {
    return await fsMkdtemp(join(tmpdir(), "runwield-plan-server-runtime-"));
}

async function writeFile(path: string, content = "fixture"): Promise<void> {
    await fsMkdir(join(path, ".."), { recursive: true }).catch(() => {});
    await fsWriteFile(path, content);
}

const AGENT_DEFINITION_ASSETS = [
    "packages/agents/definitions/architect.md",
    "packages/agents/definitions/engineer.md",
    "packages/agents/definitions/guide.md",
    "packages/agents/definitions/ideator.md",
    "packages/agents/definitions/operator.md",
    "packages/agents/definitions/planner.md",
    "packages/agents/definitions/recorder.md",
    "packages/agents/definitions/router.md",
    "packages/agents/definitions/tester.md",
];

async function writeRuntimeInputs(root: string): Promise<void> {
    await writeFile(join(root, "apps/plan-server/remote-server.ts"), "console.log('remote');\n");
    await writeFile(join(root, "dist/workspace-runtime/server.mjs"), "export default {};\n");
    await writeFile(join(root, "dist/workspace-runtime/client/_astro/app.js.asset"), "browser");
    await writeFile(join(root, "brand/logo.svg"), "<svg></svg>\n");
    for (const asset of AGENT_DEFINITION_ASSETS) await writeFile(join(root, asset), "---\nname: test\n---\n");
    await writeFile(join(root, "packages/browser-review/static/styles.css"), "body{}\n");
    await writeFile(join(root, "packages/browser-review/static/workspace.css"), ".workspace{}\n");
    await writeFile(join(root, "packages/design-system/tokens.css"), ":root{}\n");
    await writeFile(join(root, "packages/design-system/components.css"), ".button{}\n");
    await writeFile(join(root, "packages/terminal-theme/catppuccin-mocha.json"), '{"name":"catppuccin-mocha"}\n');
}

test("buildPlanServerRuntime creates a minimal runtime root", async () => {
    const root = await makeTempRoot();
    try {
        await writeRuntimeInputs(root);
        const commands: RuntimeBuildCommand[] = [];
        await buildPlanServerRuntime(
            {
                workspaceRuntimeDir: join(root, "dist/workspace-runtime"),
                runtimeDir: join(root, "dist/plan-server"),
            },
            {
                run: async (command, args) => {
                    commands.push({ command, args });
                    const outputIndex = args.indexOf("--outfile");
                    await writeFile(args[outputIndex + 1], "// bundled remote server\n");
                },
            },
        );

        assertEquals(commands, [
            {
                command: process.execPath,
                args: [
                    "build",
                    "--target",
                    "bun",
                    "--minify",
                    "--outfile",
                    join(root, "dist/plan-server/remote-server.js"),
                    "apps/plan-server/remote-server.ts",
                ],
            },
        ]);

        const packagedCss = await fsReadFile(
            join(root, "dist/plan-server/packages/browser-review/static/workspace.css"),
            "utf8",
        );
        assertEquals(packagedCss, await readWorkspaceStyles("packages/browser-review/static/workspace.css"));
        assertEquals(packagedCss.includes("@import"), false);

        assertEquals(await listRuntimeFiles(join(root, "dist/plan-server")), [
            "brand/logo.svg",
            "dist/workspace-runtime/client/_astro/app.js.asset",
            "dist/workspace-runtime/server.mjs",
            ...AGENT_DEFINITION_ASSETS,
            "packages/browser-review/static/styles.css",
            "packages/browser-review/static/workspace.css",
            "packages/design-system/components.css",
            "packages/design-system/tokens.css",
            "packages/terminal-theme/catppuccin-mocha.json",
            "remote-server.js",
        ]);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("buildPlanServerRuntime removes stale output", async () => {
    const root = await makeTempRoot();
    try {
        await writeRuntimeInputs(root);
        await writeFile(join(root, "dist/plan-server/apps/cli/cli.ts"), "stale");
        await writeFile(
            join(root, "dist/plan-server/packages/agents/definitions/subagent-definitions/reviewer-prompt.md"),
            "stale",
        );
        await buildPlanServerRuntime(
            {
                remoteEntry: join(root, "apps/plan-server/remote-server.ts"),
                workspaceRuntimeDir: join(root, "dist/workspace-runtime"),
                runtimeDir: join(root, "dist/plan-server"),
            },
            {
                run: async (_command, args) => {
                    await writeFile(args[args.indexOf("--outfile") + 1], "// bundled remote server\n");
                },
            },
        );

        const files = await listRuntimeFiles(join(root, "dist/plan-server"));
        assertEquals(files.includes("apps/cli/cli.ts"), false);
        assertEquals(files.includes("packages/agents/definitions/subagent-definitions/reviewer-prompt.md"), false);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("buildPlanServerRuntime fails when required inputs are missing", async () => {
    const root = await makeTempRoot();
    try {
        await assertRejects(
            () =>
                buildPlanServerRuntime(
                    {
                        remoteEntry: join(root, "apps/plan-server/remote-server.ts"),
                        workspaceRuntimeDir: join(root, "dist/workspace-runtime"),
                        runtimeDir: join(root, "dist/plan-server"),
                    },
                    {
                        run: async () => {},
                    },
                ),
            Error,
            "Required Plan Server runtime file is missing",
        );
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("buildPlanServerRuntime fails clearly when Workspace runtime output lacks server entry", async () => {
    const root = await makeTempRoot();
    try {
        await writeRuntimeInputs(root);
        await fsRm(join(root, "dist/workspace-runtime/server.mjs"));
        let didRunBundle = false;

        await assertRejects(
            () =>
                buildPlanServerRuntime(
                    {
                        remoteEntry: join(root, "apps/plan-server/remote-server.ts"),
                        workspaceRuntimeDir: join(root, "dist/workspace-runtime"),
                        runtimeDir: join(root, "dist/plan-server"),
                    },
                    {
                        run: () => {
                            didRunBundle = true;
                            return Promise.resolve();
                        },
                    },
                ),
            Error,
            `Required Plan Server runtime file is missing: ${join(root, "dist/workspace-runtime/server.mjs")}`,
        );
        assertEquals(didRunBundle, false);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("findProhibitedRuntimeFiles rejects broad source and state copies", () => {
    assertEquals(
        findProhibitedRuntimeFiles([
            "remote-server.js",
            "dist/workspace-runtime/server.mjs",
            "packages/browser-review/static/styles.css",
            "apps/plan-server/pages/shared-space.astro",
            "apps/workspace/server.ts",
            "docs/plans/example.md",
            ".wld/collaboration-secrets.json",
            "data/runwield.sqlite",
            ".git/config",
            "apps/workspace/workspace.test.js",
        ]),
        [
            "apps/plan-server/pages/shared-space.astro",
            "apps/workspace/server.ts",
            "docs/plans/example.md",
            ".wld/collaboration-secrets.json",
            "data/runwield.sqlite",
            ".git/config",
            "apps/workspace/workspace.test.js",
        ],
    );
});
