import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";

export type SavedPlanSessionFixture = Awaited<ReturnType<typeof openFixture>>;

/** Save a Pi transcript through the public catalog, without starting a runtime. */
export async function withSavedPlanSessionFixture<Value>(body: (fixture: SavedPlanSessionFixture) => Promise<Value>) {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "workspace-saved-plan-session-")));
    try {
        const fixture = await openFixture(directory);
        try {
            return await body(fixture);
        } finally {
            fixture.store.close();
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function openFixture(directory: string) {
    const projectRoot = join(directory, "project");
    await mkdir(projectRoot);
    const store = openOwnerCoordinationStore({ dbPath: join(directory, "owner.sqlite3") });
    try {
        const project = store.projects.register({ root: projectRoot });
        const sessionDir = getRunWieldSessionDir(projectRoot);
        await mkdir(sessionDir, { recursive: true });
        const piSessionId = crypto.randomUUID();
        const transcriptPath = join(sessionDir, `2026-01-01T00-00-00-000Z_${piSessionId}.jsonl`);
        await writeFile(
            transcriptPath,
            `${JSON.stringify({ type: "session", version: 3, id: piSessionId, cwd: projectRoot, timestamp: "2026-01-01T00:00:00.000Z" })}\n`,
        );
        const session = await store.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId,
            transcriptPath,
            transcriptCwd: projectRoot,
        });
        return { projectRoot, project, store, session, transcriptPath };
    } catch (error) {
        store.close();
        throw error;
    }
}
