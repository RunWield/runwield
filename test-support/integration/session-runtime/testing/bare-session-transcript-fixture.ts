import { sessionDirForRoot } from "@runwield/session-runtime/persistence/host";
import { mkdir as fsMkdir, writeFile as fsWriteFile } from "node:fs/promises";
import { join } from "node:path";

/** Write a minimal Pi transcript in the Session store's project directory. */
export async function writeBareSessionTranscript(
    sessionBaseDir: string,
    projectRoot: string,
    piSessionId: string,
    timestamp: string,
): Promise<string> {
    const sessionDir = sessionDirForRoot(sessionBaseDir, projectRoot);
    await fsMkdir(sessionDir, { recursive: true });
    const transcriptPath = join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${piSessionId}.jsonl`);
    await fsWriteFile(
        transcriptPath,
        `${JSON.stringify({ type: "session", version: 3, id: piSessionId, timestamp, cwd: projectRoot })}\n`,
    );
    return transcriptPath;
}
