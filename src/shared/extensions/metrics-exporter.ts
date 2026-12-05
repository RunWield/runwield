import { workflowMetrics } from "@runwield/workflow/metrics";
import { readFile as fsReadFile, realpath as fsRealpath, stat as fsStat } from "node:fs/promises";
import { realpathSync, readFileSync } from "node:fs";
/** Host-approved metrics exporter inventory. This module never imports package code. */
import { DefaultPackageManager, SettingsManager, type PackageSource } from "@earendil-works/pi-coding-agent";
import { isAbsolute, join, relative } from "node:path";
import { getCwd } from "../../constants.ts";
import type { JsonValue } from "@runwield/parsing/jsonc";
import type { PackagePromptResourceOptions } from "@runwield/pi-ai/package-resources";
import { setCustomSetting } from "../settings.ts";
import { getCustomSetting, getSettingsDir, getSettingsManager } from "@runwield/pi-ai/settings";
import {
    assertPersonalResourcePath,
    personalPackageRoots,
    remotePersonalResourcesActive,
} from "../remote/personal-resources.ts";

export type MetricsExporterCredentialField = {
    key: string;
    label: string;
    secret: boolean;
};

export interface MetricsExporterDeclaration {
    contract: 1;
    id: string;
    entry: string;
    credentials?: MetricsExporterCredentialField[];
}

export type MetricsExporterApproval = {
    id: string;
    source: string;
    installedPath: string;
    version: string;
    approvedAt: string;
};

export interface InstalledMetricsExporter {
    id: string;
    source: string;
    installedPath: string;
    version: string;
    entryPath: string;
    approved: boolean;
    credentialFields: MetricsExporterCredentialField[];
}

const APPROVAL_KEY = "metricsExporterApprovals";

/** Invalid, missing, escaping, and Pi extension entries are not exporter declarations. */
export async function readMetricsExporterDeclaration(packageRoot: string): Promise<MetricsExporterDeclaration | null> {
    try {
        const manifest = JSON.parse(await fsReadFile(join(packageRoot, "package.json"), "utf8"));
        const declaration = manifest?.wld?.metricsExporter;
        if (
            declaration?.contract !== 1 ||
            typeof declaration.id !== "string" ||
            !declaration.id.trim() ||
            typeof declaration.entry !== "string" ||
            !declaration.entry ||
            isAbsolute(declaration.entry)
        )
            return null;
        if (declaration.credentials !== undefined) {
            if (!Array.isArray(declaration.credentials) || declaration.credentials.length > 8) return null;
            const keys = new Set<string>();
            for (const field of declaration.credentials) {
                if (
                    !field ||
                    typeof field.key !== "string" ||
                    !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(field.key) ||
                    keys.has(field.key) ||
                    typeof field.label !== "string" ||
                    !field.label.trim() ||
                    field.label.length > 64 ||
                    typeof field.secret !== "boolean"
                )
                    return null;
                keys.add(field.key);
            }
        }
        const root = await fsRealpath(packageRoot);
        const entryPath = await fsRealpath(join(root, declaration.entry));
        const rest = relative(root, entryPath);
        if (!rest || rest === ".." || rest.startsWith("../") || rest.startsWith("..\\") || isAbsolute(rest)) {
            return null;
        }
        if (!(await fsStat(entryPath)).isFile()) return null;
        const manager = new DefaultPackageManager({
            cwd: root,
            agentDir: root,
            settingsManager: SettingsManager.inMemory(),
        });
        const resources = await manager.resolveExtensionSources([root]);
        for (const resource of resources.extensions) {
            if ((await fsRealpath(resource.path)) === entryPath) return null;
        }
        return {
            contract: 1,
            id: declaration.id,
            entry: declaration.entry,
            ...(declaration.credentials === undefined
                ? {}
                : {
                      credentials: declaration.credentials.map((field: MetricsExporterCredentialField) => ({
                          key: field.key,
                          label: field.label,
                          secret: field.secret,
                      })),
                  }),
        };
    } catch {
        return null;
    }
}

function approvals(): MetricsExporterApproval[] {
    const raw = getCustomSetting(APPROVAL_KEY, "global");
    if (!Array.isArray(raw)) return [];
    const records: JsonValue[] = raw;
    return records.filter(
        (record): record is MetricsExporterApproval =>
            record !== null &&
            typeof record === "object" &&
            !Array.isArray(record) &&
            typeof record.id === "string" &&
            typeof record.source === "string" &&
            typeof record.installedPath === "string" &&
            typeof record.version === "string" &&
            typeof record.approvedAt === "string",
    );
}

function sameIdentity(record: MetricsExporterApproval, exporter: InstalledMetricsExporter): boolean {
    return (
        record.id === exporter.id &&
        record.source === exporter.source &&
        record.installedPath === exporter.installedPath &&
        record.version === exporter.version
    );
}

export async function listInstalledMetricsExporters(
    options: PackagePromptResourceOptions = {},
): Promise<InstalledMetricsExporter[]> {
    const settings = options.settingsManager || getSettingsManager(options.cwd);
    if (!options.settingsManager) await settings.reload();
    const remote = remotePersonalResourcesActive();
    const roots = personalPackageRoots();
    // No resolve(): Project packages must never replace the user's exporter.
    const manager = remote
        ? null
        : new DefaultPackageManager({
              cwd: options.cwd || getCwd(),
              agentDir: options.agentDir || getSettingsDir("global"),
              settingsManager: settings,
          });
    const packages = remote
        ? (settings.getGlobalSettings().packages || []).map((entry) => {
              const source = typeof entry === "string" ? entry : entry.source;
              return { source, scope: "user", installedPath: roots[source] };
          })
        : manager!.listConfiguredPackages();
    const saved = approvals();
    const exporters: InstalledMetricsExporter[] = [];
    for (const pkg of packages) {
        if (pkg.scope !== "user" || !pkg.installedPath) continue;
        if (remote) {
            await assertPersonalResourcePath(pkg.installedPath, "metrics exporter package", { packageResource: true });
            await assertPersonalResourcePath(join(pkg.installedPath, "package.json"), "metrics exporter manifest", {
                packageResource: true,
            });
        }
        const declaration = await readMetricsExporterDeclaration(pkg.installedPath);
        if (!declaration) continue;
        const installedPath = await fsRealpath(pkg.installedPath);
        const manifest = JSON.parse(await fsReadFile(join(installedPath, "package.json"), "utf8"));
        const entryPath = await fsRealpath(join(installedPath, declaration.entry));
        if (remote) {
            await assertPersonalResourcePath(join(pkg.installedPath, declaration.entry), "metrics exporter entry", {
                packageResource: true,
            });
        }
        const exporter: InstalledMetricsExporter = {
            id: declaration.id,
            source: pkg.source,
            installedPath,
            version: typeof manifest.version === "string" ? manifest.version : "",
            entryPath,
            approved: false,
            credentialFields: declaration.credentials ?? [],
        };
        exporter.approved = saved.some((record) => sameIdentity(record, exporter));
        exporters.push(exporter);
    }
    return exporters;
}

/** Re-read installed identities on every resolution. Worker execution belongs to the caller. */
export async function resolveApprovedMetricsExporters(
    options: PackagePromptResourceOptions = {},
): Promise<InstalledMetricsExporter[]> {
    return (await listInstalledMetricsExporters(options)).filter((exporter) => exporter.approved);
}

/** Short final identity check. The export configuration lock serializes approval edits. */
export function metricsExporterStillApproved(exporter: InstalledMetricsExporter): boolean {
    if (!approvals().some((saved) => sameIdentity(saved, exporter))) return false;
    const packages = (getCustomSetting("packages", "global") ?? []) as PackageSource[];
    if (!packages.some((pkg) => (typeof pkg === "string" ? pkg : pkg.source) === exporter.source)) return false;
    try {
        if (isAbsolute(exporter.source) && realpathSync(exporter.source) !== exporter.installedPath) return false;
        const manifest = JSON.parse(readFileSync(join(exporter.installedPath, "package.json"), "utf8"));
        const declaration = manifest?.wld?.metricsExporter;
        return (
            declaration?.contract === 1 &&
            declaration.id === exporter.id &&
            (typeof manifest.version === "string" ? manifest.version : "") === exporter.version &&
            typeof declaration.entry === "string" &&
            realpathSync(join(exporter.installedPath, declaration.entry)) === exporter.entryPath
        );
    } catch {
        return false;
    }
}

export async function approveMetricsExporter(exporter: InstalledMetricsExporter): Promise<void> {
    await workflowMetrics.export.withConfigurationLock(async () => {
        const record: MetricsExporterApproval = {
            id: exporter.id,
            source: exporter.source,
            installedPath: exporter.installedPath,
            version: exporter.version,
            approvedAt: new Date().toISOString(),
        };
        await setCustomSetting(
            APPROVAL_KEY,
            [...approvals().filter((saved) => !(saved.source === record.source && saved.id === record.id)), record],
            "global",
        );
        if (!approvals().some((saved) => sameIdentity(saved, exporter))) {
            throw new Error(`Approval for metrics exporter ${exporter.id} was not saved`);
        }
    });
}

export async function removeMetricsExporterApprovals(source: string): Promise<void> {
    await workflowMetrics.export.withConfigurationLock(async () => {
        const saved = approvals();
        if (!saved.some((record) => record.source === source)) return;
        await setCustomSetting(
            APPROVAL_KEY,
            saved.filter((record) => record.source !== source),
            "global",
        );
        if (approvals().some((record) => record.source === source)) {
            throw new Error("Exporter approval removal was not saved");
        }
    });
}
