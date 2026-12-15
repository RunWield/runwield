import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { FILE_SESSION_STORE_VERSION, listSessionManifestFiles, manifestPath } from "@runwield/session-files";
import { openRegistry, projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { withProcessGlobalTestLock } from "../../../test-support/process-global-lock.ts";
import { createHash } from "node:crypto";
import { openLocalFileSessionStore } from "./file-session-store-local.ts";
import { getRunWieldSessionDir, resolvePersistedRootSession } from "./local-root-session.ts";
import { readSessionImageAttachment, saveImageAttachment } from "./session-attachments.ts";
import { syncSessionPlanRegistry } from "./session-plan-registry.ts";
import { portableStorageCases } from "./portable-storage-cases.ts";

for (const testCase of portableStorageCases) test(testCase.name, testCase.run);

function manifest(runwieldSessionId: string, updatedAt: string) {
    return JSON.stringify({
        version: FILE_SESSION_STORE_VERSION,
        runwieldSessionId,
        updatedAt,
        projectId: "project",
    });
}

test("passive Session evidence prefers the primary manifest and selects the newest missing manifest", () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "session-evidence-"));
    try {
        const primary = manifestPath(sessionDir, "primary");
        const missing = manifestPath(sessionDir, "missing");
        mkdirSync(dirname(primary), { recursive: true });

        const primaryText = manifest("primary", "2026-01-01T00:00:00Z");
        const newestText = manifest("missing", "2026-01-02T00:00:00Z");
        writeFileSync(primary, primaryText);
        writeFileSync(join(sessionDir, "primary.jsonl.runwield.json"), manifest("primary", "2026-01-03T00:00:00Z"));
        writeFileSync(join(sessionDir, "first.jsonl.runwield.json"), manifest("missing", "2026-01-01T00:00:00Z"));
        writeFileSync(join(sessionDir, "second.jsonl.runwield.json"), newestText);
        // Copying an old descriptor can give it a newer filesystem timestamp.
        utimesSync(join(sessionDir, "first.jsonl.runwield.json"), 2000, 2000);
        utimesSync(join(sessionDir, "second.jsonl.runwield.json"), 1000, 1000);
        writeFileSync(join(sessionDir, "unreadable.jsonl.runwield.json"), "{");

        deepEqual(
            listSessionManifestFiles(sessionDir, true).map(({ path, projectId, text }) => [path, projectId, text]),
            [
                [primary, "project", primaryText],
                [missing, "project", newestText],
            ],
        );
        const replacement = manifest("missing", "2026-01-04T00:00:00Z");
        writeFileSync(join(sessionDir, "first.jsonl.runwield.json"), replacement);
        equal(listSessionManifestFiles(sessionDir, true).find((file) => file.path === missing)?.text, replacement);
        equal(existsSync(missing), false);
    } finally {
        rmSync(sessionDir, { recursive: true, force: true });
    }
});

test("a copied Project keeps its local Session, image, Plan link and writer lock", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = getHomeDir();
        const temp = mkdtempSync(join(tmpdir(), "copied-session-project-"));
        const oldHome = join(temp, "old-home");
        const newHome = join(temp, "new-home");
        const oldCheckout = join(temp, "old-checkout");
        const newCheckout = join(temp, "new-checkout");
        mkdirSync(oldCheckout);
        mkdirSync(oldHome);
        process.env["HOME"] = oldHome;
        try {
            const store = openLocalFileSessionStore();
            const identity = projects.openSync(oldCheckout);
            const fileName = "2026-01-01T00-00-00-000Z_first.jsonl";
            const timestamp = "2026-01-01T00:00:00.000Z";
            const bytes = Buffer.from(JSON.stringify({ type: "session", id: "first", version: 3, timestamp, cwd: identity.root }) + "\n");
            const image = { base64: "aW1hZ2U=", mimeType: "image/png" };
            const imageDirectory = "first_images";
            const digestHex = createHash("sha256").update(bytes).digest("hex");
            let sessionId: string;
            let imageRef: string;
            try {
                const project = store.ensureRuntimeProject({ root: oldCheckout });
                const sessionDir = getRunWieldSessionDir(oldCheckout);
                const transcriptPath = join(sessionDir, fileName);
                writeFileSync(transcriptPath, bytes);
                const savedImage = saveImageAttachment(image, join(sessionDir, imageDirectory));
                imageRef = savedImage.ref;
                const session = await store.ensureSessionCatalogRecord({
                    projectId: project.projectId,
                    piSessionId: "first",
                    transcriptPath,
                    transcriptCwd: identity.root,
                });
                sessionId = session.runwieldSessionId;
                const segment = store.getCurrentSessionSegment(sessionId)!;
                let proof = store.acquireSessionActivation({
                    runwieldSessionId: sessionId,
                    projectId: project.projectId,
                    ownerInstanceId: "first-writer",
                    ownerProcessKind: "test",
                    expectedCurrentSegmentId: segment.segmentId,
                });
                store.registerSessionArtifact(proof, {
                    kind: "report",
                    path: savedImage.path,
                    title: "Image",
                    registeredBy: "test",
                });
                store.stagePlanAssociation(proof, {
                    planId: "plan-1",
                    planName: "draft",
                    purpose: "planning",
                    segmentId: segment.segmentId,
                    segmentKind: "planning",
                    recordedAt: timestamp,
                });
                proof = store.changeSessionActivationPhase(proof, "hydrated");
                proof = store.changeSessionActivationPhase(proof, "checkpointing");
                store.publishGenerationAndRelease(proof, {
                    generation: 0,
                    byteLength: bytes.byteLength,
                    digestHex,
                    terminalEntryId: null,
                    currentSegmentId: segment.segmentId,
                });
                await syncSessionPlanRegistry(store, proof, 0);
                ok(readFileSync(manifestPath(sessionDir, sessionId), "utf8").includes(`"./${fileName}"`));
            } finally {
                store.close();
            }

            const destination = join(newHome, ".wld", "projects", identity.id);
            cpSync(identity.path, destination, { recursive: true });
            renameSync(oldCheckout, newCheckout);
            rmSync(oldHome, { recursive: true });
            process.env["HOME"] = newHome;
            const moved = projects.openSync(newCheckout);
            equal(moved.id, identity.id);
            const movedStore = openLocalFileSessionStore();
            const contender = openLocalFileSessionStore();
            try {
                const { sessions } = await movedStore.listProjectSessions(moved.id, { catalog: false });
                equal(sessions.length, 1);
                const [session] = sessions;
                const movedDir = join(moved.path, "sessions");
                equal(session.runwieldSessionId, sessionId);
                equal(session.transcriptPath, join(movedDir, fileName));
                deepEqual(readFileSync(session.transcriptPath), bytes);
                const resolved = await resolvePersistedRootSession({
                    cwd: moved.root,
                    sessionId: session.piSessionId,
                    sessionPath: session.transcriptPath,
                });
                equal(resolved.cwd, moved.root);
                deepEqual(readSessionImageAttachment(imageRef, join(movedDir, imageDirectory)), { ...image, ref: imageRef });
                equal(dirname(movedStore.listSessionArtifacts(sessionId, moved.id)[0].path), join(movedDir, imageDirectory));
                deepEqual(await openRegistry(moved).get("plan-1"), { sessions: [sessionId] });

                const options = {
                    runwieldSessionId: sessionId,
                    projectId: moved.id,
                    ownerInstanceId: "moved-writer",
                    ownerProcessKind: "test" as const,
                    expectedGeneration: 0,
                    expectedCurrentSegmentId: movedStore.getCurrentSessionSegment(sessionId)!.segmentId,
                };
                const proof = movedStore.acquireSessionActivation(options);
                throws(() => contender.acquireSessionActivation(options), /another RunWield surface/);
                movedStore.releaseUnchangedActivation(proof);
                const freshTranscript = join(movedDir, "2026-01-02T00-00-00-000Z_second.jsonl");
                writeFileSync(freshTranscript, JSON.stringify({
                    type: "session", id: "second", timestamp: "2026-01-02T00:00:00.000Z", cwd: moved.root,
                }) + "\n");
                const fresh = await movedStore.ensureSessionCatalogRecord({
                    projectId: moved.id,
                    piSessionId: "second",
                    transcriptPath: freshTranscript,
                    transcriptCwd: moved.root,
                });
                equal(fresh.projectId, moved.id);
            } finally {
                movedStore.close();
                contender.close();
            }
        } finally {
            process.env["HOME"] = previousHome;
            rmSync(temp, { recursive: true, force: true });
        }
    });
});
