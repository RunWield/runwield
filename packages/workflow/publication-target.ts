import { captureForegroundProcess } from "@runwield/resources/process";
import { executionGit } from "./execution-git.ts";

export interface PublicationRemote {
    name: string;
    ref: string;
}

export async function branchUpstream(cwd: string, branch: string): Promise<PublicationRemote | undefined> {
    const ref = `refs/heads/${branch}`;
    const tracking = await executionGit(
        cwd,
        "for-each-ref",
        "--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)",
        "--",
        ref,
    );
    for (const row of tracking.split("\n")) {
        const [localRef, name, remoteRef] = row.split("\0");
        if (localRef === ref && name && name !== "." && remoteRef?.startsWith("refs/heads/")) {
            return { name, ref: remoteRef };
        }
    }
}

/** Tracking selects the remote. Delivery keeps the recorded landing branch name. */
export async function publicationUpstream(cwd: string, landing: string, base: string) {
    const target = await branchUpstream(cwd, landing);
    const name = target?.name ?? (landing !== base ? (await branchUpstream(cwd, base))?.name : undefined);
    return name ? { name, ref: `refs/heads/${landing}` } : undefined;
}

export async function readRemoteTip(cwd: string, remote: PublicationRemote, signal?: AbortSignal) {
    const result = await captureForegroundProcess("git", {
        cwd,
        signal,
        env: { LC_ALL: "C" },
        args: ["ls-remote", "--exit-code", "--refs", "--", remote.name, remote.ref],
    });
    signal?.throwIfAborted();
    if (result.code === 2) return undefined;
    if (!result.success)
        throw new Error(new TextDecoder().decode(result.stderr).trim() || "Cannot read the upstream branch.");
    return new TextDecoder().decode(result.stdout).trimEnd().split("\t")[0];
}
