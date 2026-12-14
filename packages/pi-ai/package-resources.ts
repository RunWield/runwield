import { readFile as fsReadFile, realpath as fsRealpath, stat as fsStat } from "node:fs/promises";
/**
 * @module package-resources
 * Helpers for consuming Pi package resources through RunWield policy.
 */

import { DefaultPackageManager, SettingsManager as PiSettingsManager } from "@earendil-works/pi-coding-agent";
import type { PackageSource, ResolvedPaths, ResolvedResource, SettingsManager } from "@earendil-works/pi-coding-agent";
export type { PathMetadata, ResolvedPaths, ResolvedResource } from "@earendil-works/pi-coding-agent";

import { dirname, isAbsolute, join, parse, relative } from "node:path";
import { getCwd } from "@runwield/resources/home";
import { getSettingsDir, getSettingsManager } from "./settings.ts";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";
import {
    assertPersonalResourcePath,
    personalPackageRoots,
    remotePersonalResourcesActive,
} from "@runwield/resources/personal";

export interface PackagePromptResourceOptions {
    cwd?: string;
    agentDir?: string;
    settingsManager?: SettingsManager;
}

export interface PackageResourceCounts {
    themes: number;
    prompts: number;
    extensions: number;
    skills: number;
}

function isEnabledPackageResource(resource: ResolvedResource) {
    return resource.enabled === true && resource.metadata?.origin === "package";
}

/** Pi settings used for installed code extension discovery. */
export interface WldExtensionResourceOptions {
    /** Directory for Pi's Project resource resolution. Defaults to the current working directory. */
    cwd?: string;
    /** Directory for Pi's personal resources. Defaults to RunWield's global settings directory. */
    agentDir?: string;
    /** Settings snapshot to resolve. Defaults to RunWield's current settings. */
    settingsManager?: SettingsManager;
}

async function fileExists(filePath: string): Promise<boolean> {
    try {
        const stat = await fsStat(filePath);
        return stat.isFile();
    } catch {
        return false;
    }
}

async function findNearestPackageRoot(startDir: string): Promise<string | null> {
    let current = startDir;
    while (true) {
        if (await fileExists(join(current, "package.json"))) return current;
        const parent = dirname(current);
        if (parent === current || parse(current).root === current) return null;
        current = parent;
    }
}

async function findPackageRootForExtensionResource(resource: ResolvedResource): Promise<string | null> {
    const baseDir = resource.metadata?.baseDir;
    if (baseDir && (await fileExists(join(baseDir, "package.json")))) return baseDir;
    return await findNearestPackageRoot(dirname(resource.path));
}

function isJsonRecord(value: JsonValue | undefined): value is JsonRecord {
    return value != null && typeof value === "object" && !Array.isArray(value);
}

async function hasCompatibleExtensionManifest(packageRoot: string): Promise<boolean> {
    try {
        const raw = await fsReadFile(join(packageRoot, "package.json"), "utf8");
        const manifest: JsonValue = JSON.parse(raw);
        if (!isJsonRecord(manifest) || !isJsonRecord(manifest.pi) || !isJsonRecord(manifest.pi.wld)) return false;
        const marker = manifest.pi.wld;
        return marker.compatible === true && marker.extensionApi === 1 && marker.kind === "code-extension";
    } catch {
        return false;
    }
}

async function filterCompatibleCodeExtensions(resources: readonly ResolvedResource[]): Promise<ResolvedResource[]> {
    const compatible: ResolvedResource[] = [];
    for (const resource of resources) {
        if (!isEnabledPackageResource(resource)) continue;
        const packageRoot = await findPackageRootForExtensionResource(resource);
        if (packageRoot && (await hasCompatibleExtensionManifest(packageRoot))) compatible.push(resource);
    }
    return compatible;
}

/** Discover executable resources for native Pi hosts. Host code owns consent and loading. */
export const packageCodeExtensions = {
    /**
     * Keep enabled package extensions whose package declares WLD compatibility for API 1 and code-extension kind.
     * Returns the original resource records in input order and reads package manifests without executing code.
     */
    filterCompatible: filterCompatibleCodeExtensions,

    /** Resolve compatible resources using Pi's configured package scopes and filters, skipping missing packages. */
    async resolveInstalled(options: WldExtensionResourceOptions = {}): Promise<ResolvedResource[]> {
        const packageManager = new DefaultPackageManager({
            cwd: options.cwd || getCwd(),
            agentDir: options.agentDir || getSettingsDir("global"),
            settingsManager: options.settingsManager || getSettingsManager(),
        });
        const resolved = await packageManager.resolve(() => Promise.resolve("skip"));
        return await filterCompatibleCodeExtensions(resolved.extensions);
    },
};

/**
 * Resolve installed package prompt resources without installing missing packages.
 * Prompt templates are passive Markdown resources, so they do not require the
 * executable extension compatibility gate.
 */
export async function resolveInstalledPackagePromptResources(
    options: PackagePromptResourceOptions = {},
): Promise<ResolvedResource[]> {
    const settings = options.settingsManager || getSettingsManager(options.cwd);
    const remote = remotePersonalResourcesActive();
    const roots = personalPackageRoots();
    if (remote) {
        for (const [source, path] of Object.entries(roots)) {
            await assertPersonalResourcePath(path, `package root "${source}"`, { packageResource: true });
            await assertPersonalResourcePath(join(path, "package.json"), `package manifest "${source}"`, {
                packageResource: true,
            });
        }
    }
    const originalSources = new Map<string, string>();
    // Only the laptop-verified package inventory is eligible remotely. In
    // particular, Pi must never probe a remote account's legacy global npm root.
    const settingsManager = remote ? mappedRemotePackageSettings(settings, roots, originalSources) : settings;
    const packageManager = new DefaultPackageManager({
        cwd: options.cwd || getCwd(),
        agentDir: options.agentDir || getSettingsDir("global"),
        settingsManager: settingsManager,
    });

    const resolved = await packageManager.resolve(() => Promise.resolve("skip"));
    const prompts = filterEnabledPackagePrompts(resolved);
    if (remote) {
        const project = await fsRealpath(options.cwd || getCwd());
        for (const resource of prompts) {
            if (resource.metadata.scope === "project") {
                const path = await fsRealpath(resource.path);
                const rest = relative(project, path);
                if (rest !== "" && rest !== ".." && !rest.startsWith("../") && !isAbsolute(rest)) continue;
            }
            await assertPersonalResourcePath(resource.path, `package prompt "${resource.metadata.source}"`, {
                packageResource: true,
            });
        }
    }
    return remote
        ? prompts.map((resource) => ({
              ...resource,
              metadata: {
                  ...resource.metadata,
                  source: originalSources.get(resource.metadata.source) ?? resource.metadata.source,
              },
          }))
        : prompts;
}

/**
 * Map only laptop-installed global packages. Pi's loader also resolves packages before applying resource flags.
 */
export function mappedRemotePackageSettings(
    settings: SettingsManager,
    roots: Readonly<Record<string, string>> = personalPackageRoots(),
    originalSources: Map<string, string> = new Map(),
) {
    return new Proxy(settings, {
        get(target, key) {
            if (key === "getGlobalSettings") {
                return () => ({
                    ...target.getGlobalSettings(),
                    packages: (target.getGlobalSettings().packages ?? []).flatMap<PackageSource>((entry) => {
                        const source = typeof entry === "string" ? entry : entry.source;
                        const path = roots[source];
                        if (!path) return [];
                        // Pi must read the installed laptop directory, never install
                        // a missing package or interpret a laptop path on the server.
                        if (!originalSources.has(path)) originalSources.set(path, source);
                        return [typeof entry === "string" ? path : { ...entry, source: path }];
                    }),
                });
            }
            return Reflect.get(target, key, target);
        },
    });
}

export function filterEnabledPackagePrompts(resolved: ResolvedPaths) {
    return resolved.prompts.filter(isEnabledPackageResource);
}

export function getPackagePromptTemplatePaths(resources: ResolvedResource[]) {
    return resources.map((resource) => resource.path);
}

export function countPackageResourcesForSource(resolved: ResolvedPaths, source: string): PackageResourceCounts {
    const fromSource = (resource: ResolvedResource) => resource.metadata?.source === source;
    return {
        themes: resolved.themes.filter(fromSource).length,
        prompts: resolved.prompts.filter(fromSource).length,
        extensions: resolved.extensions.filter(fromSource).length,
        skills: resolved.skills.filter(fromSource).length,
    };
}

/** Match command input using Pi's normalization, without rewriting saved source/filter choices. */
export function resolveConfiguredUserPackageSource(source: string, options: PackagePromptResourceOptions = {}): string {
    const cwd = options.cwd || getCwd();
    const agentDir = options.agentDir || getSettingsDir("global");
    const settings = options.settingsManager || getSettingsManager(cwd);
    const packages = settings.getGlobalSettings().packages || [];
    const normalizationSettings = PiSettingsManager.inMemory({ packages });
    const normalizer = new DefaultPackageManager({ cwd, agentDir, settingsManager: normalizationSettings });
    // Pi owns source identity (npm versions, Git refs, and command-relative local paths).
    // Remove only from the private snapshot to find its matched saved entry.
    if (normalizer.removeSourceFromSettings(source)) {
        const remaining = new Set(
            (normalizationSettings.getGlobalSettings().packages || []).map((entry) =>
                typeof entry === "string" ? entry : entry.source,
            ),
        );
        const matched = packages.find((entry) => !remaining.has(typeof entry === "string" ? entry : entry.source))!;
        return typeof matched === "string" ? matched : matched.source;
    }
    normalizer.addSourceToSettings(source);
    const entry = normalizationSettings.getGlobalSettings().packages!.at(-1)!;
    const normalizedSource = typeof entry === "string" ? entry : entry.source;
    const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager: settings });
    const requestedPath = manager.getInstalledPath(normalizedSource, "user");
    return (
        manager
            .listConfiguredPackages()
            .find(
                (pkg) =>
                    pkg.scope === "user" &&
                    (pkg.source === normalizedSource || Boolean(requestedPath && pkg.installedPath === requestedPath)),
            )?.source || normalizedSource
    );
}

/** Read Pi's extension entries without loading them. */
export async function packageExtensionPaths(packageRoot: string): Promise<string[]> {
    const manager = new DefaultPackageManager({
        cwd: packageRoot,
        agentDir: packageRoot,
        settingsManager: PiSettingsManager.inMemory(),
    });
    const resources = await manager.resolveExtensionSources([packageRoot]);
    return resources.extensions.map(({ path }) => path);
}

export interface ConfiguredPersonalPackage {
    source: string;
    installedPath?: string;
}

/** List installed personal packages using the laptop inventory when mounted. */
export async function listConfiguredPersonalPackages(
    options: PackagePromptResourceOptions = {},
): Promise<ConfiguredPersonalPackage[]> {
    const settings = options.settingsManager || getSettingsManager(options.cwd);
    if (!options.settingsManager) await settings.reload();
    if (remotePersonalResourcesActive()) {
        const roots = personalPackageRoots();
        return (settings.getGlobalSettings().packages || []).map((entry) => {
            const source = typeof entry === "string" ? entry : entry.source;
            return { source, installedPath: roots[source] };
        });
    }
    const manager = new DefaultPackageManager({
        cwd: options.cwd || getCwd(),
        agentDir: options.agentDir || getSettingsDir("global"),
        settingsManager: settings,
    });
    return manager.listConfiguredPackages().filter(({ scope }) => scope === "user");
}
