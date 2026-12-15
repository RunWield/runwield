import { captureForegroundProcess } from "@runwield/resources/process";
import { executionGit } from "./execution-git.ts";

export interface PublicationRemote {
    name: string;
    ref: string;
}

async function upstream(cwd: string, branch: string): Promise<PublicationRemote | undefined> {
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

/** A new Plan branch uses the selected base branch's configured upstream remote. */
export async function publicationUpstream(cwd: string, landing: string, base: string) {
    const target = await upstream(cwd, landing);
    if (target || landing === base) return target;
    const baseUpstream = await upstream(cwd, base);
    return baseUpstream && { name: baseUpstream.name, ref: `refs/heads/${landing}` };
}

export async function remoteBranchExists(cwd: string, remote: PublicationRemote, signal?: AbortSignal) {
    const result = await captureForegroundProcess("git", {
        cwd,
        signal,
        env: { LC_ALL: "C" },
        args: ["ls-remote", "--exit-code", "--refs", "--", remote.name, remote.ref],
    });
    if (result.code === 2) return false;
    if (!result.success)
        throw new Error(new TextDecoder().decode(result.stderr).trim() || "Cannot read the upstream branch.");
    return true;
}
