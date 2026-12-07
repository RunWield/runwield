import type { ProjectIdentity } from "@runwield/projects";
import { getCwd, getHomeDir } from "../../../../src/constants.ts";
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
): Promise<ProjectIdentity | null> {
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
    const execution: ProjectIdentity | null = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(result.stdout),
    );
    if (execution === null) return null;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (
        !execution ||
        ![execution.projectId, execution.repositoryId, execution.checkoutId].every((id) => uuid.test(id)) ||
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
