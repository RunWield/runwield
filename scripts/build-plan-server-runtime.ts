import process from "node:process";
import { captureScriptProcess } from "./script-process.ts";
import {
    copyFile as fsCopyFile,
    mkdir as fsMkdir,
    readdir as fsReaddir,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
/**
 * Build the self-hosted Plan Server runtime root.
 *
 * The generated directory is intentionally small enough for an OCI image final
 * stage to copy wholesale without baking in Plans, local checkout state, or the
 * repository's executable source tree.
 */

import { basename, dirname, join } from "node:path";
import { readWorkspaceStyles } from "@runwield/browser-review/workspace-styles";

const DEFAULT_REMOTE_ENTRY = "apps/plan-server/remote-server.ts";
const DEFAULT_WORKSPACE_RUNTIME_DIR = "dist/workspace-runtime";
const DEFAULT_PLAN_SERVER_RUNTIME_DIR = "dist/plan-server";
const DEFAULT_BUNDLE_PATH = "remote-server.js";

export const REQUIRED_WORKSPACE_RUNTIME_FILES = Object.freeze(["server.mjs"]);

export interface RuntimeAssetCopy {
    source: string;
    destination: string;
}

export interface PlanServerRuntimeBuildOptions {
    remoteEntry?: string;
    workspaceRuntimeDir?: string;
    runtimeDir?: string;
    bundlePath?: string;
    assetCopies?: RuntimeAssetCopy[];
}

export interface PlanServerRuntimeBuildPort {
    run(command: string, args: string[]): Promise<void>;
}

export const DEFAULT_PLAN_SERVER_RUNTIME_ASSETS: RuntimeAssetCopy[] = [
    { source: "brand/logo.svg", destination: "brand/logo.svg" },
    { source: "packages/agents/definitions/architect.md", destination: "packages/agents/definitions/architect.md" },
    { source: "packages/agents/definitions/engineer.md", destination: "packages/agents/definitions/engineer.md" },
    { source: "packages/agents/definitions/guide.md", destination: "packages/agents/definitions/guide.md" },
    { source: "packages/agents/definitions/ideator.md", destination: "packages/agents/definitions/ideator.md" },
    { source: "packages/agents/definitions/operator.md", destination: "packages/agents/definitions/operator.md" },
    { source: "packages/agents/definitions/planner.md", destination: "packages/agents/definitions/planner.md" },
    { source: "packages/agents/definitions/recorder.md", destination: "packages/agents/definitions/recorder.md" },
    { source: "packages/agents/definitions/router.md", destination: "packages/agents/definitions/router.md" },
    { source: "packages/agents/definitions/tester.md", destination: "packages/agents/definitions/tester.md" },
    { source: "packages/browser-review/static/styles.css", destination: "packages/browser-review/static/styles.css" },
    {
        source: "packages/browser-review/static/workspace.css",
        destination: "packages/browser-review/static/workspace.css",
    },
    { source: "packages/design-system/tokens.css", destination: "packages/design-system/tokens.css" },
    { source: "packages/design-system/components.css", destination: "packages/design-system/components.css" },
    {
        source: "packages/terminal-theme/catppuccin-mocha.json",
        destination: "packages/terminal-theme/catppuccin-mocha.json",
    },
];

async function assertFile(path: string): Promise<void> {
    const info = await fsStat(path).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    });
    if (!info?.isFile()) throw new Error(`Required Plan Server runtime file is missing: ${path}`);
}

async function assertDirectory(path: string): Promise<void> {
    const info = await fsStat(path).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    });
    if (!info?.isDirectory()) throw new Error(`Required Plan Server runtime directory is missing: ${path}`);
}

async function assertWorkspaceRuntimeFiles(workspaceRuntimeDir: string): Promise<void> {
    await assertDirectory(workspaceRuntimeDir);
    for (const file of REQUIRED_WORKSPACE_RUNTIME_FILES) {
        await assertFile(join(workspaceRuntimeDir, file));
    }
}

async function runCommand(command: string, args: string[]): Promise<void> {
    const result = await captureScriptProcess(command, {
        args,
        stdout: "piped",
        stderr: "piped",
    });
    if (result.success) return;

    const decoder = new TextDecoder();
    const output = `${decoder.decode(result.stdout)}\n${decoder.decode(result.stderr)}`.trim();
    throw new Error(output || `${command} failed with exit code ${result.code}`);
}

const SYSTEM_PLAN_SERVER_RUNTIME_BUILD_PORT: PlanServerRuntimeBuildPort = Object.freeze({ run: runCommand });

async function copyDirectory(source: string, destination: string): Promise<void> {
    await fsMkdir(destination, { recursive: true });
    for await (const entry of await fsReaddir(source, { withFileTypes: true })) {
        const sourcePath = join(source, entry.name);
        const destinationPath = join(destination, entry.name);
        if (entry.isDirectory()) {
            await copyDirectory(sourcePath, destinationPath);
            continue;
        }
        if (!entry.isFile()) throw new Error(`Unsupported Plan Server runtime entry: ${sourcePath}`);
        await fsCopyFile(sourcePath, destinationPath);
    }
}

export function listRuntimeAssetDestinations(
    assets: RuntimeAssetCopy[] = DEFAULT_PLAN_SERVER_RUNTIME_ASSETS,
): string[] {
    return assets.map((asset) => asset.destination).sort();
}

export async function listRuntimeFiles(runtimeDir: string): Promise<string[]> {
    const files: string[] = [];

    async function walk(root: string, prefix: string): Promise<void> {
        for await (const entry of await fsReaddir(root, { withFileTypes: true })) {
            const childPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
            const childPath = join(root, entry.name);
            if (entry.isDirectory()) await walk(childPath, childPrefix);
            else if (entry.isFile()) files.push(childPrefix);
        }
    }

    await walk(runtimeDir, "");
    return files.sort();
}

export function findProhibitedRuntimeFiles(files: string[]): string[] {
    return files.filter((file) => {
        if (file === DEFAULT_BUNDLE_PATH) return false;
        if (file.startsWith("dist/workspace-runtime/")) return false;
        if (listRuntimeAssetDestinations().includes(file)) return false;
        return (
            file.endsWith(".js") ||
            file.endsWith(".jsx") ||
            file.endsWith(".ts") ||
            file.endsWith(".tsx") ||
            file.startsWith("apps/") ||
            file.startsWith("docs/plans/") ||
            file.startsWith(".wld/") ||
            file.startsWith(".git/") ||
            file.includes("collaboration-secrets") ||
            file.endsWith(".sqlite") ||
            file.includes("/sessions/") ||
            file.includes(".test.")
        );
    });
}

export async function buildPlanServerRuntime(
    options: PlanServerRuntimeBuildOptions,
    port: PlanServerRuntimeBuildPort,
): Promise<void> {
    const remoteEntry = options.remoteEntry || DEFAULT_REMOTE_ENTRY;
    const workspaceRuntimeDir = options.workspaceRuntimeDir || DEFAULT_WORKSPACE_RUNTIME_DIR;
    const runtimeDir = options.runtimeDir || DEFAULT_PLAN_SERVER_RUNTIME_DIR;
    const bundlePath = options.bundlePath || DEFAULT_BUNDLE_PATH;
    const bundleOutput = join(runtimeDir, bundlePath);
    const assetCopies = options.assetCopies || DEFAULT_PLAN_SERVER_RUNTIME_ASSETS;

    await assertFile(remoteEntry);
    await assertWorkspaceRuntimeFiles(workspaceRuntimeDir);
    for (const asset of assetCopies) await assertFile(asset.source);

    await fsRm(runtimeDir, { recursive: true }).catch((error) => {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    });
    await fsMkdir(dirname(bundleOutput), { recursive: true });

    await port.run(process.execPath, ["build", "--target", "bun", "--minify", "--outfile", bundleOutput, remoteEntry]);

    await assertFile(bundleOutput);
    await copyDirectory(workspaceRuntimeDir, join(runtimeDir, "dist", "workspace-runtime"));
    await assertWorkspaceRuntimeFiles(join(runtimeDir, "dist", "workspace-runtime"));
    for (const asset of assetCopies) {
        const destination = join(runtimeDir, asset.destination);
        await fsMkdir(dirname(destination), { recursive: true });
        if (asset.destination === "packages/browser-review/static/workspace.css") {
            await fsWriteFile(destination, await readWorkspaceStyles(asset.source));
        } else {
            await fsCopyFile(asset.source, destination);
        }
    }

    const prohibited = findProhibitedRuntimeFiles(await listRuntimeFiles(runtimeDir));
    if (prohibited.length > 0) throw new Error(`Prohibited Plan Server runtime files: ${prohibited.join(", ")}`);
}

if (import.meta.main) {
    await buildPlanServerRuntime({}, SYSTEM_PLAN_SERVER_RUNTIME_BUILD_PORT);
    console.log(
        `Plan Server runtime prepared at ${DEFAULT_PLAN_SERVER_RUNTIME_DIR} from ${basename(DEFAULT_REMOTE_ENTRY)}.`,
    );
}
