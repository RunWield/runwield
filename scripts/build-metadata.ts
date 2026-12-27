/* Common, content-based identity for explicit local and GNU/Linux builds.
 * This is build tooling, not a Git-commit or VERSION comparison.
 */
import { join } from "node:path";
import { lstat, readdir, readFile } from "node:fs/promises";

export const REMOTE_PROTOCOL_VERSION = 1;
export const BUILD_VERSION_PATH = "packages/resources/version.ts";
export const BUILD_IDENTITY_PATH = "packages/resources/build-identity.ts";
export const BUILD_METADATA_SCHEMA = 1;

// Capture first-party sources, generated workspace resources, config/lock and
// the one npm resource directory explicitly embedded by the executable compiler. The lock
// identifies resolved dependencies; their locally installed bytes are not a
// portable identity across npm installations/platforms.
const INPUTS = [
    "apps/cli",
    "apps/plan-server",
    "apps/tui",
    "apps/workspace",
    "scripts",
    "packages/acp",
    "packages/agents",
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
    "packages/workflow",
    "packages/workflow-presentation",
    "plugins",
    "third_party/plannotator/packages",
    "brand",
    "packaging/remote/tested-dependencies.json",
    "dist/workspace-runtime",
    "package.json",
    "bun.lock",
    "bunfig.toml",
    "tsconfig.json",
    "tsconfig.bun.json",
    "config.schema.json",
    "node_modules/@earendil-works/pi-coding-agent/dist/utils",
];
const EXCLUDED = new Set([
    BUILD_IDENTITY_PATH,
    BUILD_VERSION_PATH,
    "src/shared/version.js",
    "src/shared/build-identity.js",
]);
const encoder = new TextEncoder();

export async function sha256Bytes(bytes: Uint8Array): Promise<string> {
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}

export async function sha256File(path: string): Promise<string> {
    return sha256Bytes(await readFile(path));
}

async function inputFiles(root: string, includeRuntime: boolean): Promise<string[]> {
    const found: string[] = [];
    async function visit(name: string): Promise<void> {
        if (
            EXCLUDED.has(name) ||
            name.endsWith(".test.js") ||
            name.endsWith(".test.ts") ||
            name.endsWith(".test.tsx") ||
            name.endsWith(".spec.ts")
        )
            return;
        const path = join(root, name);
        const info = await lstat(path);
        if (info.isSymbolicLink()) {
            // Documentation links in the vendored tree are not compiled.
            if (name.startsWith("third_party/") && name.endsWith(".md")) return;
            throw new Error(`Build input is a symlink: ${name}`);
        }
        if (info.isDirectory()) {
            const entries = [];
            entries.push(...(await readdir(path)));
            for (const entry of entries.sort()) {
                if (["node_modules", ".git", ".astro", ".vite", "dist", "coverage"].includes(entry)) continue;
                await visit(`${name}/${entry}`);
            }
        } else if (info.isFile()) found.push(name);
        else throw new Error(`Unsupported build input: ${name}`);
    }
    for (const name of INPUTS) {
        if (!includeRuntime && name === "dist/workspace-runtime") continue;
        await visit(name);
    }
    return found.sort();
}

/** Common flags/includes exclude output, target, and reload. */
export async function computeBuildIdentity(
    root: string,
    runtimeVersion: string,
    compileOptions: string[],
    includeRuntime = true,
): Promise<string> {
    const parts = [
        JSON.stringify({
            schema: BUILD_METADATA_SCHEMA,
            protocol: REMOTE_PROTOCOL_VERSION,
            runtimeVersion,
            compileOptions,
        }),
    ];
    for (const name of await inputFiles(root, includeRuntime)) {
        parts.push(JSON.stringify([name, await sha256File(join(root, name))]));
    }
    return sha256Bytes(encoder.encode(parts.join("\n")));
}

export interface ArtifactMetadata {
    schema: number;
    protocol: number;
    buildId: string;
    target: string;
    version: string;
    sha256: string;
}

export async function verifyBuildArtifact(
    artifact: string,
    metadataPath = `${artifact}.build.json`,
): Promise<ArtifactMetadata> {
    const metadata: ArtifactMetadata = JSON.parse(await readFile(metadataPath, "utf8"));
    if (
        metadata.schema !== BUILD_METADATA_SCHEMA ||
        metadata.protocol !== REMOTE_PROTOCOL_VERSION ||
        !/^[a-f0-9]{64}$/.test(metadata.buildId) ||
        !/^[a-z0-9_-]+$/.test(metadata.target) ||
        typeof metadata.version !== "string" ||
        !metadata.version ||
        metadata.version.length > 100 ||
        !/^[a-f0-9]{64}$/.test(metadata.sha256)
    ) {
        throw new Error(`Invalid build metadata: ${metadataPath}`);
    }
    if ((await sha256File(artifact)) !== metadata.sha256) {
        throw new Error(`Build artifact checksum mismatch: ${artifact}`);
    }
    return metadata;
}
