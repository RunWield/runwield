import { sessionDirForRoot } from "@runwield/session-runtime/persistence/host";
import { collectProcessOutput } from "../../subprocess-output.ts";
import { runtimeSourceArgs } from "../../runtime-source-args.ts";
import { spawnNativeProcess } from "@runwield/resources/process";
import { getCwd } from "@runwield/resources/home";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { assertEquals, assertThrows } from "../../assertions.ts";
import { join } from "node:path";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";

test("the latest Plan review is readable across stores and rejects the wrong Project", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
    const projectRoot = join(root, "project");
    const baseDir = join(root, "sessions");
    await fsMkdir(projectRoot);
    const transcriptDir = sessionDirForRoot(baseDir, projectRoot);
    await fsMkdir(transcriptDir, { recursive: true });
    const transcriptPath = join(transcriptDir, "2026-01-01T00-00-00-000Z_pi-session.jsonl");
    await fsWriteFile(
        transcriptPath,
        `${JSON.stringify({
            type: "session",
            version: 3,
            id: "pi-session",
            timestamp: "2026-01-01T00:00:00.000Z",
            cwd: projectRoot,
        })}\n`,
    );
    const writer = openLocalFileSessionStore({ baseDir, now: () => "2026-01-02T00:00:00.000Z" });
    const reader = openLocalFileSessionStore({ baseDir });
    try {
        const project = writer.ensureRuntimeProject({ root: projectRoot });
        const session = await writer.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: "pi-session",
            transcriptPath,
            transcriptCwd: projectRoot,
        });
        assertEquals(reader.getLastPlanReview(session.runwieldSessionId, project.projectId), null);
        const segment = writer.getCurrentSessionSegment(session.runwieldSessionId);
        if (!segment) throw new Error("Session segment missing");
        const first = writer.recordLastPlanReview(segment, {
            planId: "plan-a",
            planName: "plan-a",
            planningAgentName: "planner",
        });
        assertEquals(first, {
            planId: "plan-a",
            planName: "plan-a",
            planningAgentName: "planner",
            requestedAt: "2026-01-02T00:00:00.000Z",
        });
        assertEquals(reader.getLastPlanReview(session.runwieldSessionId, project.projectId), first);
        assertThrows(() =>
            writer.recordLastPlanReview(
                { ...segment, projectId: "wrong-project" },
                {
                    planId: "bad",
                    planName: "bad",
                    planningAgentName: "planner",
                },
            ),
        );
        assertEquals(reader.getLastPlanReview(session.runwieldSessionId, project.projectId), first);
        const submission = {
            planId: first.planId,
            operationId: "3b8d1c45-b99e-4630-bb21-c4e8e75f4012",
            documentRevision: "a".repeat(64),
            decisionDigest: "b".repeat(64),
        };
        const submitted = writer.recordLastPlanReview(
            segment,
            { ...first, submission, workspaceSubmission: true },
            first,
        );
        const later = writer.recordLastPlanReview(segment, {
            planId: "other-plan",
            planName: "other-plan",
            planningAgentName: "other-planner",
        });
        assertEquals(reader.getLastPlanReview(session.runwieldSessionId, project.projectId), later);
        assertThrows(() => writer.recordLastPlanReview(segment, { ...first, submission }, later));
        assertEquals(reader.getLastPlanReview(session.runwieldSessionId, project.projectId), later);
        const handled = writer.recordLastPlanReview(
            segment,
            {
                ...submitted,
                handledOperationId: submission.operationId,
            },
            submitted,
        );
        assertEquals(writer.recordLastPlanReview(segment, { ...first, submission }, handled), handled);
        assertEquals(reader.getLastPlanReview(session.runwieldSessionId, project.projectId), handled);
        const second = writer.recordLastPlanReview(segment, {
            planId: "sequence-id",
            planName: "sequence-container",
            planningAgentName: "architect",
        });
        assertEquals(reader.getLastPlanReview(session.runwieldSessionId, project.projectId), second);
        reader.close();
        const reopened = openLocalFileSessionStore({ baseDir });
        try {
            assertEquals(reopened.getLastPlanReview(session.runwieldSessionId, project.projectId), second);
        } finally {
            reopened.close();
        }
    } finally {
        reader.close();
        writer.close();
        await fsRm(root, { recursive: true });
    }
});

test("a saved Plan review reference survives an abrupt process exit", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
    const projectRoot = join(root, "project");
    const baseDir = join(root, "sessions");
    const readyPath = join(root, "writer-ready.json");
    await fsMkdir(projectRoot);
    const transcriptDir = sessionDirForRoot(baseDir, projectRoot);
    await fsMkdir(transcriptDir, { recursive: true });
    const transcriptPath = join(transcriptDir, "2026-01-01T00-00-00-000Z_pi-session.jsonl");
    await fsWriteFile(
        transcriptPath,
        `${JSON.stringify({
            type: "session",
            version: 3,
            id: "pi-session",
            timestamp: "2026-01-01T00:00:00.000Z",
            cwd: projectRoot,
        })}\n`,
    );
    const script = `
        import { openLocalFileSessionStore } from ${JSON.stringify(import.meta.resolve("@runwield/session-runtime/persistence"))};
        const store = openLocalFileSessionStore({ baseDir: ${JSON.stringify(baseDir)} });
        const project = store.ensureRuntimeProject({ root: ${JSON.stringify(projectRoot)} });
        const session = await store.ensureSessionCatalogRecord({
            projectId: project.projectId, piSessionId: "pi-session",
            transcriptPath: ${JSON.stringify(transcriptPath)}, transcriptCwd: ${JSON.stringify(projectRoot)},
        });
        const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
        store.recordLastPlanReview(segment, {
            planId: "crash-plan-id", planName: "crash-plan", planningAgentName: "planner",
        });
        (await import("node:fs")).writeFileSync(${JSON.stringify(readyPath + ".tmp")}, JSON.stringify({
            sessionId: session.runwieldSessionId, projectId: project.projectId,
        }));
        (await import("node:fs")).renameSync(${JSON.stringify(`${readyPath}.tmp`)}, ${JSON.stringify(readyPath)});
        setInterval(() => {}, 1000);
    `;
    const worker = spawnNativeProcess(process.execPath, {
        args: runtimeSourceArgs(["eval", script]),
        stdout: "null",
        stderr: "piped",
        cwd: getCwd(),
        stdin: "null",
    });
    try {
        const deadline = Date.now() + 10_000;
        let ready = false;
        while (Date.now() < deadline) {
            try {
                await fsStat(readyPath);
                ready = true;
                break;
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (!ready) {
            try {
                worker.kill("SIGKILL");
            } catch {
                /* Worker already stopped. */
            }
            const result = await collectProcessOutput(worker);
            throw new Error(`Writer never recorded the review: ${new TextDecoder().decode(result.stderr)}`);
        }
        const { sessionId, projectId } = JSON.parse(await fsReadFile(readyPath, "utf8"));
        worker.kill("SIGKILL");
        await worker.status;
        const reopened = openLocalFileSessionStore({ baseDir });
        try {
            assertEquals(reopened.getLastPlanReview(sessionId, projectId)?.planId, "crash-plan-id");
        } finally {
            reopened.close();
        }
    } finally {
        try {
            worker.kill("SIGKILL");
        } catch {
            /* Worker already stopped. */
        }
        await fsRm(root, { recursive: true });
    }
});
