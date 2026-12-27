import { dirname, join } from "node:path";
import { ensurePrivateDir, writeTextAtomically } from "@runwield/resources/fs";
import { sessionStoragePath } from "@runwield/session-files";
import { serializeSessionTranscript } from "./session-jsonl.ts";
import type { FileSessionManifest, FileSessionProject } from "./file-session-store-types.ts";
import {
    listManifests,
    readStoredProject,
    relatedSessionProjects,
    sessionDirForProject,
    type StoredSessionProject,
} from "./file-session-storage.ts";

/** Look up published or recoverable evidence without repairing a Session or opening its writer. */
export function readSessionProjectManifests(project: StoredSessionProject): FileSessionManifest[] {
    return listManifests(project.sessionDirectory, true, project).map(({ manifest }) => manifest);
}

export function findRelatedRemoteSessionProject(
    baseDir: string,
    projectId: string,
    transcriptPath: string,
): StoredSessionProject | undefined {
    const directory = dirname(sessionStoragePath(transcriptPath, baseDir));
    return relatedSessionProjects(baseDir, projectId).find(
        (project) => project.remote && project.sessionDirectory === directory,
    );
}

/** Use the stored project claim before an active remote writer rolls to a new segment. */
export function requireRemoteSessionDirectory(baseDir: string, projectId: string, transcriptPath: string): string {
    const directory = dirname(sessionStoragePath(transcriptPath, baseDir));
    const project = readStoredProject(baseDir, directory);
    if (!project?.remote || project.projectId !== projectId) throw new Error("Remote Project identity is unavailable");
    return directory;
}

export interface RemoteRootTranscriptInput {
    project: FileSessionProject;
    piSessionId: string;
    headerVersion: number;
    cwd: string;
}

export interface CreatedRemoteRootTranscript {
    transcriptPath: string;
    timestamp: string;
}

/** Create the laptop-native first header before cataloging it and acquiring its operation. */
export function createRemoteRootTranscript(
    baseDir: string,
    { project, piSessionId, headerVersion, cwd }: RemoteRootTranscriptInput,
): CreatedRemoteRootTranscript {
    const directory = sessionDirForProject(baseDir, project);
    if (listManifests(directory, true).some(({ manifest }) => manifest.runwieldSessionId === piSessionId))
        throw new Error("Session already exists");
    ensurePrivateDir(directory);
    const timestamp = new Date().toISOString();
    const transcriptPath = join(directory, `${timestamp.replace(/[:.]/g, "-")}_${piSessionId}.jsonl`);
    writeTextAtomically(
        transcriptPath,
        serializeSessionTranscript([{ type: "session", version: headerVersion, id: piSessionId, timestamp, cwd }]),
    );
    return { transcriptPath, timestamp };
}
