import type { PlanPublication } from "@runwield/plan-lifecycle";
import type { Project } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { executionGit } from "./execution-git.ts";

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
        args: ["merge-base", "--is-ancestor", ancestor, descendant],
    });
    if (result.code === 1) return false;
    if (!result.success) throw new Error(new TextDecoder().decode(result.stderr).trim());
    return true;
}

export async function verifyPublication(project: Project, publication: PlanPublication, signal?: AbortSignal) {
    if (publication.status === "in_place") return true;
    if (publication.status !== "published") return false;
    const remote = publication.remote;
    const target = remote
        ? (
              await executionGitWithSignal(
                  project.root,
                  signal,
                  "ls-remote",
                  "--exit-code",
                  "--refs",
                  "--",
                  remote.name,
                  remote.ref,
              )
          ).split("\t")[0]
        : `refs/heads/${publication.landingBranch}`;
    if (!target) return false;
    return target === publication.commit || gitContains(project.root, publication.commit, target);
}

export async function fetchLandingRef(
    project: Project,
    planId: string,
    remote: { name: string; ref: string },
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
