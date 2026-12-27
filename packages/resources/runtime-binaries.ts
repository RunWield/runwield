import { env } from "node:process";
import { captureForegroundProcess } from "./captured-process.ts";
import { getCwd } from "./home.ts";
import { readRunWieldPackageInstallSync } from "./runtime-install.ts";

const RUNWIELD_INSTALL_URL = "https://github.com/gandazgul/runwield#installation";
const RUNWIELD_INSTALL_COMMAND =
    "curl -fsSL https://raw.githubusercontent.com/gandazgul/runwield/main/install.sh | bash";

const REQUIRED_BINARY_NAMES = {
    mnemoteca: "Mnemoteca",
    cymbal: "Cymbal",
    ketch: "Ketch",
};

type RequiredRuntimeBinary = keyof typeof REQUIRED_BINARY_NAMES;
type RuntimeBinary = RequiredRuntimeBinary | "snip";

interface BinaryCacheRecord {
    path: string;
    available: boolean;
}

const requiredBinaryCache = new Map<RequiredRuntimeBinary, BinaryCacheRecord>();

async function hasBinary(binary: RuntimeBinary): Promise<boolean> {
    try {
        const result = await captureForegroundProcess(binary, { args: ["--help"], cwd: getCwd() });
        return result.code === 0;
    } catch {
        return false;
    }
}

async function hasRequiredBinary(binary: RequiredRuntimeBinary): Promise<boolean> {
    const path = env.PATH || "";
    const cached = requiredBinaryCache.get(binary);
    if (cached?.path === path) return cached.available;

    const available = await hasBinary(binary);
    requiredBinaryCache.set(binary, { path, available });
    return available;
}

function missingBinaryError(displayName: string): Error {
    const packageInstall = readRunWieldPackageInstallSync();
    if (packageInstall) {
        return new Error(
            [
                `[RunWield] ${displayName} binary not found in PATH.`,
                `RunWield is managed by ${packageInstall.packageIdentifier}. Repair the package instead of running the shell installer.`,
                `Command: ${packageInstall.repairCommand}`,
            ].join("\n"),
        );
    }
    return new Error(
        [
            `[RunWield] ${displayName} binary not found in PATH.`,
            `Rerun the RunWield installer to install required runtime helpers: ${RUNWIELD_INSTALL_URL}`,
            `Command: ${RUNWIELD_INSTALL_COMMAND}`,
        ].join("\n"),
    );
}

/** Require a helper on PATH, with repair instructions for the current installation if it is missing. */
export async function requireRuntimeBinary(binary: RequiredRuntimeBinary): Promise<void> {
    if (!(await hasRequiredBinary(binary))) throw missingBinaryError(REQUIRED_BINARY_NAMES[binary]);
}

/** Check whether optional Snip is available in PATH without caching. */
export async function hasSnipBinary(): Promise<boolean> {
    return await hasBinary("snip");
}
