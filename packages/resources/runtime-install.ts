import { delimiter, dirname, isAbsolute, join } from "node:path";

import { readFileSync, realpathSync, statSync } from "node:fs";
import { env as processEnv, execPath as runtimeExecutable, platform } from "node:process";

type RunWieldPackageManager = "homebrew" | "winget";

export interface RunWieldPackageInstall {
    schemaVersion: 1;
    packageManager: RunWieldPackageManager;
    packageIdentifier: string;
    updateCommand: string;
    repairCommand: string;
    installDirectory: string;
    version?: string;
}

const RUNWIELD_PACKAGE_METADATA_FILE = "runwield-install.json";

function isRunWieldPackageManager(value: string): value is RunWieldPackageManager {
    return value === "homebrew" || value === "winget";
}

type MetadataValue = string | number | boolean | null | MetadataValue[] | MetadataFields;

interface MetadataFields {
    [key: string]: MetadataValue;
}

function textProperty(record: MetadataFields, key: string): string | null {
    const value = record[key];
    return typeof value === "string" && value.trim() ? value : null;
}

function normalizePackageInstall(value: MetadataFields): RunWieldPackageInstall | null {
    const schemaVersion = value.schemaVersion;
    const packageManager = textProperty(value, "packageManager");
    const packageIdentifier = textProperty(value, "packageIdentifier");
    const updateCommand = textProperty(value, "updateCommand");
    const repairCommand = textProperty(value, "repairCommand");
    const installDirectory = textProperty(value, "installDirectory");
    const version = textProperty(value, "version");

    if (schemaVersion !== 1 || !packageManager || !isRunWieldPackageManager(packageManager)) return null;
    if (!packageIdentifier || !updateCommand || !repairCommand || !installDirectory) return null;

    return {
        schemaVersion,
        packageManager,
        packageIdentifier,
        updateCommand,
        repairCommand,
        installDirectory,
        ...(version ? { version } : {}),
    };
}

function parsePackageMetadata(text: string): RunWieldPackageInstall | null {
    try {
        const parsed: MetadataValue = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        return normalizePackageInstall(parsed);
    } catch {
        return null;
    }
}

function packageMetadataPathForExecutablePath(execPath: string): string | null {
    const path = String(execPath || "");
    if (!path) return null;
    try {
        return join(dirname(realpathSync(path)), RUNWIELD_PACKAGE_METADATA_FILE);
    } catch {
        return join(dirname(path), RUNWIELD_PACKAGE_METADATA_FILE);
    }
}

/** Read package metadata beside the resolved executable, or return null for a standalone install. */
export function readRunWieldPackageInstallSync(execPath = runtimeExecutable): RunWieldPackageInstall | null {
    const metadataPath = packageMetadataPathForExecutablePath(execPath);
    if (!metadataPath) return null;
    try {
        const install = parsePackageMetadata(readFileSync(metadataPath, "utf8"));
        if (!install) return null;
        return {
            ...install,
            installDirectory: isAbsolute(install.installDirectory)
                ? install.installDirectory
                : join(dirname(metadataPath), install.installDirectory),
        };
    } catch {
        return null;
    }
}

function bundledHelperDirectoryForInstall(install: RunWieldPackageInstall): string | null {
    const helpers = join(install.installDirectory, "runtime", "helpers");
    const executableSuffix = platform === "win32" ? ".exe" : "";
    for (const name of ["mnemoteca", "cymbal", "ketch", "agent-browser"]) {
        try {
            const stat = statSync(join(helpers, `${name}${executableSuffix}`));
            if (!stat.isFile()) return null;
        } catch {
            return null;
        }
    }
    return helpers;
}

/** Prepend a complete bundled helper directory to this process's PATH for later child processes. */
export function exposeBundledHelpersSync(execPath = runtimeExecutable): string | null {
    const install = readRunWieldPackageInstallSync(execPath);
    if (!install) return null;
    const helpers = bundledHelperDirectoryForInstall(install);
    if (!helpers) return null;

    const key =
        platform === "win32" ? Object.keys(processEnv).find((key) => key.toLowerCase() === "path") || "Path" : "PATH";
    const current = processEnv[key];
    processEnv[key] = current ? `${helpers}${delimiter}${current}` : helpers;
    return helpers;
}
