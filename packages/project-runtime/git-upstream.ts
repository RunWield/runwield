import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { resolveStandardGitCheckout } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { captureForegroundProcess } from "@runwield/resources/process";

export interface PublicationUpstream {
    remote: string;
    branch: string;
    url: string;
}

export type PublicationRemoteLookup =
    { kind: "upstream"; upstream: PublicationUpstream } | { kind: "explicit_local" } | { kind: "no_remote" };

async function git(cwd: string, args: string[]) {
    const result = await captureForegroundProcess("git", { cwd, args });
    return {
        code: result.code,
        stdout: new TextDecoder().decode(result.stdout).trim(),
        stderr: new TextDecoder().decode(result.stderr).trim(),
    };
}

function configFileHasNoRemoteOrBranch(path: string): boolean {
    try {
        const info = lstatSync(path, { throwIfNoEntry: false });
        if (!info) return true;
        if (!info.isFile()) return false;
        const text = readFileSync(path, "latin1");
        return !/^\s*\[(?:remote|branch)\b/im.test(text);
    } catch {
        return false;
    }
}

function globalAndSystemConfigsHaveNoRemoteOrBranch(): boolean {
    if (process.env["GIT_CONFIG_PARAMETERS"] || process.env["GIT_CONFIG_COUNT"] || process.env["GIT_CONFIG_SYSTEM"]) {
        return false;
    }
    const globalOverride = process.env["GIT_CONFIG_GLOBAL"];
    if (globalOverride) {
        return configFileHasNoRemoteOrBranch(globalOverride);
    }
    const home = getHomeDir();
    const xdgConfigHome = process.env["XDG_CONFIG_HOME"] || join(home, ".config");
    if (!configFileHasNoRemoteOrBranch(join(home, ".gitconfig"))) return false;
    if (!configFileHasNoRemoteOrBranch(join(xdgConfigHome, "git", "config"))) return false;
    if (process.env["GIT_CONFIG_NOSYSTEM"] !== "1" && !configFileHasNoRemoteOrBranch("/etc/gitconfig")) return false;
    return true;
}

/**
 * Publication authority: the target branch's configured remote, otherwise origin.
 * A dot remote explicitly selects local publication. No remote means local-only.
 * This read does not fetch, change refs, or use branch.<name>.merge: publication
 * delivers to the named target branch on the selected remote.
 */
export async function resolvePublicationRemoteLookup(
    cwd: string,
    targetBranch: string,
): Promise<PublicationRemoteLookup> {
    if (globalAndSystemConfigsHaveNoRemoteOrBranch()) {
        try {
            const fast = resolveStandardGitCheckout(realpathSync(cwd));
            if (fast?.kind === "git" && !/^\s*\[(?:remote|branch)\b/im.test(fast.configBytes.toString("latin1"))) {
                return { kind: "no_remote" };
            }
        } catch {
            // Fall through to Git when the path cannot be resolved directly.
        }
    }
    const configured = await git(cwd, ["config", "--get", `branch.${targetBranch}.remote`]);
    if (configured.code !== 0 && configured.code !== 1) {
        throw new Error(`Cannot determine publication remote: ${configured.stderr || configured.stdout}`);
    }
    const remote = configured.code === 0 && configured.stdout ? configured.stdout : "origin";
    if (remote === ".") return { kind: "explicit_local" };
    const url = await git(cwd, ["remote", "get-url", remote]);
    if (url.code !== 0 || !url.stdout) {
        // Only the absence of the default remote establishes local-only mode.
        // A broken explicit remote is not evidence that the local branch is the target.
        if (configured.code === 0) throw new Error(`Publication remote ${remote} is unavailable.`);
        const remotes = await git(cwd, ["remote"]);
        if (remotes.code !== 0 || remotes.stdout.split("\n").includes(remote)) {
            throw new Error(`Cannot determine publication remote ${remote}.`);
        }
        return { kind: "no_remote" };
    }
    return { kind: "upstream", upstream: { remote, branch: targetBranch, url: url.stdout } };
}

export async function resolvePublicationUpstream(
    cwd: string,
    targetBranch: string,
): Promise<PublicationUpstream | null> {
    const result = await resolvePublicationRemoteLookup(cwd, targetBranch);
    return result.kind === "upstream" ? result.upstream : null;
}
