import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlanPublication } from "@runwield/plan-lifecycle";
import type { Project } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { executionGit } from "./execution-git.ts";
import { readRemoteTip, type PublicationRemote } from "./publication-target.ts";

interface DeliveryTarget {
    targetBranch?: string;
    deliveryBranch?: string;
}

export function effectiveDeliveryBranch(settings: DeliveryTarget): string | undefined {
    return settings.deliveryBranch?.trim() || settings.targetBranch?.trim() || undefined;
}

export async function gitContains(cwd: string, ancestor: string, descendant: string) {
    const result = await captureForegroundProcess("git", {
        cwd,
        args: ["--no-replace-objects", "merge-base", "--is-ancestor", ancestor, descendant],
        env: { GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" },
    });
    if (result.code === 1) return false;
    if (!result.success) throw new Error(new TextDecoder().decode(result.stderr).trim());
    return true;
}

export async function verifyPublication(project: Project, publication: PlanPublication, signal?: AbortSignal) {
    if (publication.status === "in_place") return true;
    if (publication.status !== "published") return false;
    if (publication.remote)
        return await verifyRemotePublication(project.root, publication.remote, publication.commit, signal);
    return await gitContains(project.root, publication.commit, `refs/heads/${publication.landingBranch}`);
}

export async function verifyRemotePublication(
    cwd: string,
    remote: PublicationRemote,
    commit: string,
    signal?: AbortSignal,
) {
    const tip = await readRemoteTip(cwd, remote, signal);
    if (!tip) return false;
    if (tip === commit) return true;

    const url = await executionGit(cwd, "remote", "get-url", "--", remote.name);
    const objectFormat = await executionGit(cwd, "rev-parse", "--show-object-format");
    const directory = await mkdtemp(join(tmpdir(), "runwield-publication-proof-"));
    try {
        await executionGitWithSignal(directory, signal, "init", "--bare", `--object-format=${objectFormat}`);
        // Keep the Project's current directory so relative remote URLs still resolve there.
        await executionGitWithSignal(
            cwd,
            signal,
            `--git-dir=${directory}`,
            "fetch",
            "--no-tags",
            "--",
            url,
            remote.ref,
        );
        const found = await captureForegroundProcess("git", {
            cwd: directory,
            signal,
            args: ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`],
        });
        signal?.throwIfAborted();
        if (!found.success) return false;
        return await gitContains(directory, commit, "FETCH_HEAD");
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

export async function fetchLandingRef(
    project: Project,
    planId: string,
    remote: PublicationRemote,
    signal?: AbortSignal,
) {
    await executionGit(project.root, "remote", "get-url", "--", remote.name);
    if (!remote.ref.startsWith("refs/heads/")) throw new Error("Publication requires a remote branch ref.");
    await executionGit(project.root, "check-ref-format", remote.ref);
    const tracking = `refs/runwield/landing/${planId}`;
    await executionGitWithSignal(
        project.root,
        signal,
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--refmap=",
        "--",
        remote.name,
        `+${remote.ref}:${tracking}`,
    );
    return tracking;
}

export async function executionGitWithSignal(cwd: string, signal: AbortSignal | undefined, ...args: string[]) {
    const result = await captureForegroundProcess("git", { cwd, signal, args, env: { LC_ALL: "C" } });
    const decoder = new TextDecoder();
    if (!result.success) throw new Error(decoder.decode(result.stderr).trim() || `git ${args[0]} failed.`);
    return decoder.decode(result.stdout).trimEnd();
}
