import { isProjectId, projects } from "@runwield/projects";
import { getCwd, getHomeDir } from "@runwield/resources/home";
import { captureForegroundProcess } from "@runwield/resources/process";
import { fixedPythonCommand } from "./target.ts";

interface RemoteProjectEvidence {
    projectId?: string;
    gitUri?: string;
    cwd: string;
    checkoutRoot: string;
    checkoutDirectory: string;
    executionAccountHome: string;
    personalOwner: { kind: "managed-remote"; identity: string };
}

export interface RemoteProjectIdentity extends RemoteProjectEvidence {
    projectId: string;
}

/** Trusted launcher input. HTTP requests never supply these locations or executable identities. */
export interface RemoteProjectIdentityTarget {
    host: string;
    cwd: string;
    remoteHome: string;
    executable: string;
}
const INSPECT = fixedPythonCommand(String.raw`import json, subprocess, sys
request = json.loads(sys.stdin.readline())
result = subprocess.run([request['executable'], '--remote-project-identity'], input=json.dumps(request['identity']) + '\n', text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
sys.stdout.write(result.stdout)
sys.stderr.write(result.stderr)
sys.exit(result.returncode)
`);

/** Independently verify the checkout identity for laptop Session and Memory access. */
export async function resolveRemoteProjectIdentity(
    launch: RemoteProjectIdentityTarget,
    signal: AbortSignal,
): Promise<RemoteProjectIdentity | null> {
    const ownerIdentity = getHomeDir();
    const result = await captureForegroundProcess("ssh", {
        cwd: getCwd(),
        args: ["-T", "--", launch.host, INSPECT],
        stdinText:
            JSON.stringify({
                executable: launch.executable,
                identity: { cwd: launch.cwd, ownerIdentity },
            }) + "\n",
        signal,
    });
    if (!result.success || result.stdout.byteLength > 16 * 1024)
        throw new Error("The remote identity probe did not return verified Project identity.");
    const execution: RemoteProjectEvidence = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(result.stdout),
    );
    if (
        !execution ||
        (execution.projectId !== undefined && !isProjectId(execution.projectId)) ||
        (execution.gitUri !== undefined && typeof execution.gitUri !== "string") ||
        execution.cwd !== launch.cwd ||
        execution.executionAccountHome !== launch.remoteHome ||
        typeof execution.checkoutRoot !== "string" ||
        !execution.checkoutRoot.startsWith("/") ||
        execution.checkoutRoot.includes("\0") ||
        typeof execution.checkoutDirectory !== "string" ||
        !/^\d+:\d+$/.test(execution.checkoutDirectory) ||
        execution.personalOwner?.kind !== "managed-remote" ||
        execution.personalOwner.identity !== ownerIdentity
    )
        throw new Error("Remote Project identity does not match this launch.");
    signal.throwIfAborted();
    const matches =
        !execution.projectId && execution.gitUri
            ? projects.list().filter(({ gitUri }) => gitUri === execution.gitUri)
            : [];
    const projectId = execution.projectId ?? (matches.length === 1 ? matches[0].id : undefined);
    return projectId ? { ...execution, projectId } : null;
}
