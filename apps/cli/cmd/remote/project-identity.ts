import { isProjectId } from "@runwield/projects";

export interface RemoteProjectIdentity {
    projectId: string;
    cwd: string;
    checkoutRoot: string;
    executionAccountHome: string;
    personalOwner: { kind: "managed-remote"; identity: string };
}
import { getCwd, getHomeDir } from "@runwield/resources/home";
import { captureForegroundProcess } from "@runwield/resources/process";
import { fixedPythonCommand } from "./target.ts";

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
    const execution: RemoteProjectIdentity | null = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(result.stdout),
    );
    if (execution === null) return null;
    if (
        !execution ||
        !isProjectId(execution.projectId) ||
        execution.cwd !== launch.cwd ||
        execution.executionAccountHome !== launch.remoteHome ||
        !execution.checkoutRoot.startsWith("/") ||
        execution.checkoutRoot.includes("\0") ||
        execution.personalOwner?.kind !== "managed-remote" ||
        execution.personalOwner.identity !== ownerIdentity
    )
        throw new Error("Remote Project identity does not match this launch.");
    signal.throwIfAborted();
    return execution;
}
