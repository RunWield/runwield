import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { readWorkspaceStyles } from "@runwield/browser-review/workspace-styles";
import { renderRunWieldThemeCss } from "@runwield/design-system/theme-bridge";
import { captureScriptProcess } from "./script-process.ts";

interface CloudflareBuildOptions {
    workspaceDist?: string;
    outputDir?: string;
}

interface CloudflareBuildPort {
    run(command: string, args: string[]): Promise<void>;
}

interface WorkspaceRenderer {
    handle(request: Request): Response | Promise<Response>;
}

const STATIC_FILES = {
    "tokens.css": "packages/design-system/tokens.css",
    "components.css": "packages/design-system/components.css",
    "brand/logo.svg": "brand/logo.svg",
};
const GENERATED_FILES = ["review.html", "workspace.css", "theme.css", "_headers"];
const ASTRO_ASSET = /^[\w.-]+[.-][\w-]{8}\.(?:js|css|woff2?|ttf|wasm|png|svg)$/;

export async function buildPlanServerCloudflare(options: CloudflareBuildOptions, port: CloudflareBuildPort) {
    const workspaceDist = options.workspaceDist ?? "dist/workspace-bun";
    const output = options.outputDir ?? "dist/plan-server-cloudflare";
    const worker = join(output, "worker.js");
    const assets = join(output, "assets");
    const astroSource = join(workspaceDist, "client", "_astro");
    const astroOutput = join(assets, "_astro");
    const renderer: WorkspaceRenderer = await import(pathToFileURL(resolve(workspaceDist, "server/entry.mjs")).href);
    const shell = await renderer.handle(new Request("http://localhost/p/static"));
    if (!shell.ok || !shell.headers.get("content-type")?.includes("text/html")) {
        throw new Error(`Cannot render the static Plan Review shell: HTTP ${shell.status}.`);
    }
    const astroFiles = await readdir(astroSource, { withFileTypes: true });
    if (!astroFiles.length) throw new Error(`No Astro assets in ${astroSource}.`);
    for (const file of astroFiles) {
        if (!file.isFile() || !ASTRO_ASSET.test(file.name) || file.name.startsWith(".")) {
            throw new Error(`Prohibited Cloudflare asset: ${file.name}`);
        }
    }
    await rm(output, { recursive: true, force: true });
    await Promise.all([mkdir(join(assets, "brand"), { recursive: true }), mkdir(astroOutput, { recursive: true })]);
    await Promise.all([
        writeFile(join(assets, "review.html"), await shell.text()),
        writeFile(
            join(assets, "workspace.css"),
            await readWorkspaceStyles("packages/browser-review/static/workspace.css"),
        ),
        writeFile(join(assets, "theme.css"), renderRunWieldThemeCss()),
        writeFile(join(assets, "_headers"), "/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n"),
        ...Object.entries(STATIC_FILES).map(([file, source]) => copyFile(source, join(assets, file))),
        ...astroFiles.map(({ name }) => copyFile(join(astroSource, name), join(astroOutput, name))),
    ]);
    await port.run(process.execPath, [
        "build",
        "--target",
        "browser",
        "--format",
        "esm",
        "--outfile",
        worker,
        "apps/plan-server/deploy/cloudflare/worker.ts",
    ]);
    const source = await readFile(worker, "utf8");
    const imports = new Bun.Transpiler({ loader: "js" }).scanImports(source);
    for (const { path } of imports) {
        if (/^(node|bun):/.test(path)) throw new Error(`Prohibited Cloudflare Worker import: ${path}`);
    }
    const allowed = new Set([
        "worker.js",
        ...[...Object.keys(STATIC_FILES), ...GENERATED_FILES].map((file) => join("assets", file)),
        ...astroFiles.map(({ name }) => join("assets", "_astro", name)),
    ]);
    for (const file of await readdir(output, { recursive: true, withFileTypes: true })) {
        if (file.isDirectory()) continue;
        const path = join(file.parentPath, file.name);
        if (!file.isFile() || !allowed.has(relative(output, path))) {
            throw new Error(`Prohibited Cloudflare build output: ${path}`);
        }
    }
}

if (import.meta.main) {
    await buildPlanServerCloudflare(
        {},
        {
            async run(command, args) {
                const result = await captureScriptProcess(command, { args, stdout: "inherit", stderr: "inherit" });
                if (!result.success) throw new Error(`Cloudflare Worker bundle failed with exit code ${result.code}.`);
            },
        },
    );
    console.log("Cloudflare Plan Server built in dist/plan-server-cloudflare.");
}
