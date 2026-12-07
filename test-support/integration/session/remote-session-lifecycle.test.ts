import { runtimeSourceArgs } from "../../../src/testing/runtime-source-args.ts";
import { decodeTextStream } from "../../../src/testing/decode-text-stream.ts";
import { spawnNativeProcess, captureForegroundProcess } from "@runwield/resources/process";
import { getCwd, getHomeDir } from "../../../src/constants.ts";
import { test } from "node:test";
import { Buffer } from "node:buffer";
import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { ok as assert, notDeepStrictEqual as assertNotEquals } from "node:assert/strict";
import { assertEquals, assertRejects, assertThrows } from "../../../src/testing/assertions.ts";
import {
    customEntry,
    makeSessionFixture,
    within,
} from "../../../apps/cli/cmd/remote/testing/session-save-test-fixture.ts";
import { parseRemoteSessionTranscript, sessionDigest } from "@runwield/session-runtime/persistence/jsonl";
import { HostedSession } from "@runwield/session-runtime/host";
import { readCommittedRemoteLineage } from "@runwield/session-runtime/persistence/host";
import { captureTranscriptEvidence } from "@runwield/session-runtime/transcript";
import { withProcessGlobalTestLock } from "../../../src/testing/process-global-lock.ts";
import { dirname, join } from "node:path";
import { lockPath, manifestPath } from "@runwield/session-files";
import { writeJsonAtomically, writeTextAtomically } from "@runwield/resources/fs";
import { type FileSessionManifest } from "@runwield/session-runtime/persistence";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { SessionManager } from "@earendil-works/pi-coding-agent";

import process from "node:process";

function lines() {
    let pending = "";
    return new TransformStream<string, string>({
        transform(chunk, controller) {
            pending += chunk;
            for (let index = pending.indexOf("\n"); index >= 0; index = pending.indexOf("\n")) {
                controller.enqueue(pending.slice(0, index));
                pending = pending.slice(index + 1);
            }
        },
        flush(controller) {
            if (pending) controller.enqueue(pending);
        },
    });
}

interface ProcessReply {
    excluded?: boolean;
    reason?: string;
    pid?: number;
    operation?: string;
    saved?: string;
    monitoring?: boolean;
    excludedSamples?: number;
    idleSamples?: number;
    violations?: number;
    migrationRefused?: boolean;
    originalUnchanged?: boolean;
}
type SessionFixture = Awaited<ReturnType<typeof makeSessionFixture>>;
function processOptions(f: SessionFixture, mode: "contend" | "owner" | "monitor" | "migration-refusal") {
    const state = f.store.inspectSessionActivation(f.session.runwieldSessionId);
    return {
        args: runtimeSourceArgs([
            "run",
            "-A",
            "--node-modules-dir=manual",
            "--quiet",
            new URL("./remote-session-process-fixture.ts", import.meta.url).pathname,
            JSON.stringify({
                baseDir: f.baseDir,
                runwieldSessionId: f.session.runwieldSessionId,
                projectId: f.session.projectId,
                expectedGeneration: state.generation?.generation ?? null,
                mode,
                lockFile: lockPath(dirname(f.transcriptPath), f.session.runwieldSessionId),
                effectPath: join(f.remoteProject, "death-effect"),
            }),
        ]),
        cwd: getCwd(),
        env: { HOME: f.home, MNEMOTECA_DB_PATH: join(f.home, "memory.sqlite3") },
        stdin: "piped" as const,
        stdout: "piped" as const,
        stderr: "piped" as const,
    };
}
async function contender(f: SessionFixture): Promise<ProcessReply> {
    const output = await within(
        captureForegroundProcess(process.execPath, { ...processOptions(f, "contend"), cwd: getCwd() }),
    );
    assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
    return JSON.parse(new TextDecoder().decode(output.stdout));
}
function freshOwner(f: SessionFixture) {
    const state = f.store.inspectSessionActivation(f.session.runwieldSessionId);
    return f.store.createRemoteSessionOwner(
        f.store.acquireSessionActivation({
            runwieldSessionId: f.session.runwieldSessionId,
            projectId: f.session.projectId,
            ownerInstanceId: "fresh-laptop-owner",
            ownerProcessKind: "test",
            phase: "preparing",
            expectedGeneration: state.generation?.generation ?? null,
        }),
    );
}

test("legacy laptop bytes migrate durably before remote hydration is admitted", async () => {
    const legacy =
        JSON.stringify({
            type: "custom",
            timestamp: "2026-01-01T00:00:00.000Z",
            customType: "legacy-effect",
            data: { effect: "finished" },
        }) + "\n";
    const f = await makeSessionFixture({ version: 1, legacyContents: legacy });
    try {
        const migrated = f.owner.inspect().contents;
        assertNotEquals(migrated, f.initial);
        assertEquals(await fsReadFile(f.transcriptPath, "utf8"), migrated);
        const entries = parseRemoteSessionTranscript(migrated);
        assertEquals(entries[0].type === "session" && entries[0].version, 3);
        assert(entries[1].type !== "session" && entries[1].id);
        assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).activation?.phase, "preparing");
        assertEquals(f.owner.handle(f.request("hydrate", 0)).contents, migrated);
        f.owner.handle(f.request("checkpoint", 1));
        const fresh = freshOwner(f);
        assertEquals(
            fresh.handle({ operation: fresh.operation, sequence: 0, kind: "hydrate", contents: "" }).contents,
            migrated,
        );
        fresh.markUncertain();
    } finally {
        await f.close();
    }
});

test("an actual second OS process is excluded before saves and before generation publication", async () => {
    const f = await makeSessionFixture();
    try {
        assertEquals((await contender(f)).excluded, true);
        f.owner.handle(f.request("hydrate", 0));
        f.owner.handle(f.request("append", 1, customEntry()));
        assertEquals((await contender(f)).excluded, true);
        assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).generation, null);
        f.owner.handle(f.request("checkpoint", 2));
        assertEquals((await contender(f)).excluded, false);
    } finally {
        await f.close();
    }
});

test("remote rollover keeps native lock exclusion and rejects stale old payload after successor", async () => {
    await withProcessGlobalTestLock(async () => {
        const f = await makeSessionFixture({ homeSessions: true });
        const home = getHomeDir();
        process.env["HOME"] = f.home;
        const monitor = spawnNativeProcess(process.execPath, processOptions(f, "monitor"));
        const reader = monitor.stdout.pipeThrough(decodeTextStream()).pipeThrough(lines()).getReader();
        const errors = new Response(monitor.stderr).text();
        const enteredRollover = Promise.withResolvers<void>();
        const resumeRollover = Promise.withResolvers<void>();
        let rolling: ReturnType<typeof f.owner.rollover> | undefined;
        try {
            const ready = await within(reader.read());
            assert(ready.value);
            assertEquals(JSON.parse(ready.value).monitoring, true);
            f.owner.handle(f.request("hydrate", 0));
            f.owner.handle(f.request("append", 1, customEntry()));
            const segment = f.store.getCurrentSessionSegment(f.session.runwieldSessionId);
            assert(segment);
            const sessionManager = Object.assign(
                SessionManager.inMemory(
                    f.remoteProject,
                    undefined,
                    parseRemoteSessionTranscript(f.owner.inspect().contents),
                ),
                {
                    async dispose() {
                        enteredRollover.resolve();
                        await resumeRollover.promise;
                    },
                },
            );
            const hosted = new HostedSession({
                id: "laptop-owned-remote",
                cwd: f.remoteProject,
                managed: {
                    runwieldSessionId: f.session.runwieldSessionId,
                    projectId: f.session.projectId,
                    piSessionId: segment.piSessionId,
                    transcriptPath: segment.transcriptPath,
                    currentSegmentId: segment.segmentId,
                    generation: null,
                    acknowledgedGeneration: null,
                    acknowledgedEventId: null,
                    name: null,
                    activeAgent: null,
                    workflowContext: null,
                    tutorialContext: null,
                },
                sessionManager,
            });
            rolling = f.owner.rollover({
                hostedSession: hosted,
                transcriptCwd: f.cwd,
                kind: "semantic_repair",
                continuation: {
                    kind: "review-continue",
                    planName: "owned-plan",
                    maxCycles: 2,
                    nextCycle: 1,
                    lastFindingsText: "saved findings",
                },
            });
            await within(Promise.race([enteredRollover.promise, rolling]));
            // Keep rollover paused until another process has tested the real lock.
            assertEquals(await contender(f), {
                excluded: true,
                reason: "Session is open in another RunWield surface",
            });
            assertThrows(() => f.owner.handle(f.request("append", 2, customEntry("late", "effect-1"))), Error, "Stale");
            resumeRollover.resolve();
            const result = await within(rolling);
            const writer = monitor.stdin.getWriter();
            await writer.write(new Uint8Array([1]));
            await writer.close();
            writer.releaseLock();
            const sample = await within(reader.read());
            assert(sample.value);
            const observations: ProcessReply = JSON.parse(sample.value);
            assertEquals(observations.violations, 0);
            assertEquals((await within(monitor.status)).code, 0, await errors);
            const fresh = freshOwner(f);
            const successor = fresh.inspect().contents;
            assertEquals(
                f.store.getCurrentSessionSegment(f.session.runwieldSessionId)?.segmentId,
                result.successorSegmentId,
            );
            assertNotEquals(result.transcriptPath, f.transcriptPath);
            assertEquals((await contender(f)).excluded, true);
            assertThrows(() => fresh.handle(f.request("append", 2, customEntry("late", "effect-1"))), Error, "Stale");
            assertEquals(fresh.inspect().contents, successor);
            const predecessor = f.owner.inspect();
            assertEquals(predecessor.contents, f.initial + customEntry());
            assertEquals(predecessor.evidence.digestHex, sessionDigest(predecessor.contents));
            assertEquals(await fsReadFile(f.transcriptPath, "utf8"), predecessor.contents);
            fresh.markUncertain();
        } finally {
            resumeRollover.resolve();
            await rolling?.catch(() => undefined);
            try {
                monitor.kill("SIGKILL");
            } catch {
                /* Exited. */
            }
            await monitor.status;
            await reader.cancel();
            reader.releaseLock();
            await errors;
            process.env["HOME"] = home;
            await f.close();
        }
    });
});

test("owner OS-process death recovers exact laptop evidence and a fresh operation without effect replay", async () => {
    const f = await makeSessionFixture();
    f.owner.markUncertain();
    f.owner.recoverUncertain();
    const child = spawnNativeProcess(process.execPath, processOptions(f, "owner"));
    const reader = child.stdout.getReader();
    let stderr = "";
    const errors = new Response(child.stderr).text().then((text) => {
        stderr = text;
    });
    try {
        const first = await within(reader.read());
        assert(first.value, stderr);
        const reply: ProcessReply = JSON.parse(new TextDecoder().decode(first.value).trim());
        assertEquals(reply.pid, child.pid);
        assertEquals(await fsReadFile(join(f.remoteProject, "death-effect"), "utf8"), "effect\n");
        assertEquals((await contender(f)).excluded, true);
        child.kill("SIGKILL");
        await within(child.status);
        await errors;
        const state = f.store.inspectSessionActivation(f.session.runwieldSessionId);
        assert(state.activation);
        const saved = await fsReadFile(f.transcriptPath, "utf8");
        assertEquals(saved, reply.saved);
        const last = parseRemoteSessionTranscript(saved).at(-1);
        assert(last && last.type !== "session");
        f.store.recoverSessionControl({
            runwieldSessionId: f.session.runwieldSessionId,
            projectId: f.session.projectId,
            expectedFence: state.activation.fence,
            expectedGeneration: state.generation?.generation ?? null,
            expectedCurrentSegmentId: state.activation.currentSegmentId,
            ownerInstanceId: "recovery",
            ownerProcessKind: "test",
            transcriptEvidence: {
                byteLength: new TextEncoder().encode(saved).length,
                digestHex: sessionDigest(saved),
                terminalEntryId: last.id,
            },
        });
        const fresh = freshOwner(f);
        assertEquals(
            fresh.handle({ operation: fresh.operation, sequence: 0, kind: "hydrate", contents: "" }).contents,
            saved,
        );
        assertThrows(
            () =>
                fresh.handle({
                    operation: reply.operation ?? "missing",
                    sequence: 1,
                    kind: "append",
                    contents: customEntry("saved-before-death"),
                }),
            Error,
            "Stale",
        );
        fresh.handle({
            operation: fresh.operation,
            sequence: 1,
            kind: "append",
            contents: customEntry("fresh-effect", "saved-before-death"),
        });
        fresh.handle({ operation: fresh.operation, sequence: 2, kind: "checkpoint", contents: "" });
        assertEquals(parseRemoteSessionTranscript(fresh.inspect().contents).length, 3);
        assertEquals(await fsReadFile(join(f.remoteProject, "death-effect"), "utf8"), "effect\n");
    } finally {
        try {
            child.kill("SIGKILL");
        } catch {
            /* Exited. */
        }
        await child.status;
        await reader.cancel();
        reader.releaseLock();
        await errors;
        await f.close();
    }
});

for (const committedLegacy of [false, true]) {
    test(`laptop migration ${committedLegacy ? "committed" : "initial"} baseline recovers after remote save uncertainty`, async () => {
        const f = await makeSessionFixture({ version: 2, committedLegacy });
        try {
            const migrated = f.owner.inspect().contents;
            f.owner.handle(f.request("hydrate", 0));
            f.owner.handle(f.request("append", 1, customEntry()));
            f.owner.markUncertain();
            f.owner.recoverUncertain();
            const fresh = freshOwner(f);
            assertEquals(fresh.inspect().contents, migrated + customEntry());
            assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).activation?.phase, "preparing");
            fresh.markUncertain();
        } finally {
            await f.close();
        }
    });
}

for (const replaced of [false, true]) {
    for (const committedLegacy of [false, true]) {
        test(`interrupted migration ${replaced ? "after" : "before"} replacement reconciles ${committedLegacy ? "committed" : "initial"} evidence`, async () => {
            const f = await makeSessionFixture({ committedLegacy });
            const path = manifestPath(dirname(f.transcriptPath), f.session.runwieldSessionId);
            try {
                const before = await fsReadFile(f.transcriptPath, "utf8");
                const after = before.trimEnd() + " \n";
                // A durable crash snapshot with the real manifest, bytes and native lock.
                const manifest: FileSessionManifest = JSON.parse(await fsReadFile(path, "utf8"));
                manifest.activation.pendingMigration = {
                    beforeByteLength: new TextEncoder().encode(before).length,
                    beforeDigestHex: sessionDigest(before),
                    headerVersion: 3,
                    after: {
                        byteLength: new TextEncoder().encode(after).length,
                        digestHex: sessionDigest(after),
                        terminalEntryId: null,
                    },
                };
                writeJsonAtomically(path, manifest);
                if (replaced) writeTextAtomically(f.transcriptPath, after);
                f.store.close();
                const restarted = openFileSessionStore({ baseDir: f.baseDir });
                try {
                    const state = restarted.inspectSessionActivation(f.session.runwieldSessionId);
                    assertEquals(state.activation?.state, committedLegacy ? "idle" : "uninitialized");
                    assertEquals(state.generation?.generation ?? null, committedLegacy ? (replaced ? 1 : 0) : null);
                    const owner = restarted.createRemoteSessionOwner(
                        restarted.acquireSessionActivation({
                            runwieldSessionId: f.session.runwieldSessionId,
                            projectId: f.session.projectId,
                            ownerInstanceId: "migration-recovery",
                            ownerProcessKind: "test",
                            phase: "preparing",
                            expectedGeneration: state.generation?.generation ?? null,
                        }),
                    );
                    assertEquals(owner.inspect().contents, replaced ? after : before);
                    owner.markUncertain();
                    owner.recoverUncertain();
                } finally {
                    restarted.close();
                }
            } finally {
                await f.close();
            }
        });
    }
}

for (const tail of ["partial-json", "partial-utf8", "complete-without-newline"] as const) {
    test(`uncertain ${tail} recovery retains complete laptop entries without replay`, async () => {
        const f = await makeSessionFixture();
        try {
            f.owner.handle(f.request("hydrate", 0));
            f.owner.handle(f.request("append", 1, customEntry()));
            const partial = new TextEncoder().encode('{"type":"custom","data":"🌍');
            const fragment =
                tail === "complete-without-newline"
                    ? new TextEncoder().encode(customEntry("tail-entry", "effect-1").slice(0, -1))
                    : tail === "partial-utf8"
                      ? partial.slice(0, -2)
                      : new TextEncoder().encode('{"type":"custom","data":"cut');
            await fsWriteFile(f.transcriptPath, fragment, { flag: "a" });
            await fsWriteFile(join(f.remoteProject, "effect"), "finished once");
            f.owner.markUncertain();
            f.owner.recoverUncertain();
            const fresh = freshOwner(f);
            assertEquals(
                fresh.inspect().contents,
                f.initial +
                    customEntry() +
                    (tail === "complete-without-newline" ? customEntry("tail-entry", "effect-1") : ""),
            );
            assertEquals(await fsReadFile(join(f.remoteProject, "effect"), "utf8"), "finished once");
            fresh.markUncertain();
        } finally {
            await f.close();
        }
    });
}

test("cataloged byte-order mark remains visible without authorizing recovery or committed history", async () => {
    const f = await makeSessionFixture();
    try {
        const piSessionId = "legacy-bom";
        const transcriptPath = join(dirname(f.transcriptPath), `2026-01-01T00-00-00-000Z_${piSessionId}.jsonl`);
        const header = { ...parseRemoteSessionTranscript(f.initial)[0], id: piSessionId };
        const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(header) + "\n")]);
        await fsWriteFile(transcriptPath, bytes);
        const acquired = await f.store.ensureSessionCatalogRecordAndAcquire({
            locator: {
                projectId: f.session.projectId,
                piSessionId,
                transcriptPath,
                transcriptCwd: f.cwd,
                source: "imported",
            },
            activation: { ownerInstanceId: "legacy-writer", ownerProcessKind: "test", phase: "preparing" },
        });
        const runwieldSessionId = acquired.session.runwieldSessionId;
        assertEquals(f.store.getSessionById(runwieldSessionId)?.piSessionId, piSessionId);
        const uncertain = f.store.markSessionUncertain(acquired.proof);
        const evidence = { byteLength: bytes.byteLength, digestHex: sessionDigest(bytes), terminalEntryId: null };
        const recovery = {
            runwieldSessionId,
            projectId: f.session.projectId,
            ownerInstanceId: "recover-legacy",
            ownerProcessKind: "test" as const,
        };

        assertThrows(() => f.store.recoverNativeSession(recovery), SyntaxError, "byte-order mark");
        assertThrows(
            () =>
                f.store.recoverSessionControl({
                    ...recovery,
                    expectedFence: acquired.proof.fence,
                    expectedGeneration: null,
                    expectedCurrentSegmentId: acquired.segment.segmentId,
                    transcriptEvidence: evidence,
                }),
            SyntaxError,
            "byte-order mark",
        );
        assertEquals(f.store.inspectSessionActivation(runwieldSessionId), uncertain);
        assertEquals(await fsReadFile(transcriptPath), bytes);

        // A legacy generation may carry an exact digest for bytes that were incorrectly accepted.
        const manifest = f.store.readSessionManifest(runwieldSessionId, f.session.projectId);
        assert(manifest);
        manifest.generation = {
            ...evidence,
            runwieldSessionId,
            projectId: f.session.projectId,
            currentSegmentId: acquired.segment.segmentId,
            fence: acquired.proof.fence,
            operationId: acquired.proof.operationId,
            evidenceVersion: 1,
            digestAlgorithm: "sha256",
            generation: 0,
            committedAt: manifest.updatedAt,
        };
        assertThrows(() => readCommittedRemoteLineage(manifest), SyntaxError, "byte-order mark");
        await assertRejects(
            () => captureTranscriptEvidence({ transcriptPath, transcriptCwd: f.cwd }),
            SyntaxError,
            "byte-order mark",
        );
        assertEquals(await fsReadFile(transcriptPath), bytes);
    } finally {
        await f.close();
    }
});

test("uncertain recovery preserves malformed UTF-8 in an unterminated final record", async () => {
    const f = await makeSessionFixture();
    try {
        f.owner.handle(f.request("hydrate", 0));
        const malformed = Buffer.concat([Buffer.from(f.initial + '{"type":"custom","data":"'), Buffer.from([0xff])]);
        await fsWriteFile(f.transcriptPath, malformed);
        f.owner.markUncertain();
        assertThrows(() => f.owner.recoverUncertain(), TypeError);
        assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).generation, null);
        assertEquals(await fsReadFile(f.transcriptPath), malformed);
    } finally {
        await f.close();
    }
});

test("rollover after committed laptop migration uses authoritative proof rather than stale hosted generation", async () => {
    await withProcessGlobalTestLock(async () => {
        const f = await makeSessionFixture({ version: 2, committedLegacy: true, homeSessions: true });
        const home = getHomeDir();
        process.env["HOME"] = f.home;
        try {
            f.owner.handle(f.request("hydrate", 0));
            const segment = f.store.getCurrentSessionSegment(f.session.runwieldSessionId);
            assert(segment);
            const hosted = new HostedSession({
                id: "legacy-hosted",
                cwd: f.cwd,
                managed: {
                    runwieldSessionId: f.session.runwieldSessionId,
                    projectId: f.session.projectId,
                    piSessionId: segment.piSessionId,
                    transcriptPath: segment.transcriptPath,
                    currentSegmentId: segment.segmentId,
                    generation: 0,
                    acknowledgedGeneration: 0,
                    acknowledgedEventId: null,
                    name: null,
                    activeAgent: null,
                    workflowContext: null,
                    tutorialContext: null,
                },
                sessionManager: SessionManager.inMemory(
                    f.cwd,
                    undefined,
                    parseRemoteSessionTranscript(f.owner.inspect().contents),
                ),
            });
            const result = await f.owner.rollover({
                hostedSession: hosted,
                kind: "semantic_repair",
                continuation: {
                    kind: "review-continue",
                    planName: "legacy-plan",
                    maxCycles: 2,
                    nextCycle: 1,
                    lastFindingsText: "saved",
                },
            });
            assertEquals(result.generation, 2);
            assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).activation?.state, "idle");
            assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).generation?.generation, 2);
        } finally {
            process.env["HOME"] = home;
            await f.close();
        }
    });
});

test(
    "migration refuses storage-intent failure before changing any transcript bytes",
    { skip: (process.platform === "win32" ? "windows" : process.platform) !== "darwin" },
    async () => {
        const f = await makeSessionFixture();
        try {
            f.store.releaseUnchangedActivation(f.proof);
            const output = await within(
                captureForegroundProcess(process.execPath, {
                    ...processOptions(f, "migration-refusal"),
                    cwd: getCwd(),
                }),
            );
            assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
            const reply: ProcessReply = JSON.parse(new TextDecoder().decode(output.stdout));
            assertEquals(reply.migrationRefused, true);
            assertEquals(reply.originalUnchanged, true);
            assertEquals(await fsReadFile(f.transcriptPath, "utf8"), f.initial);
        } finally {
            await f.close();
        }
    },
);

for (const failure of ["missing-metadata", "missing-segment", "wrong-project"] as const) {
    test(`remote rollover ${failure} releases ownership and permits fresh recovery`, async () => {
        const f = await makeSessionFixture();
        try {
            f.owner.handle(f.request("hydrate", 0));
            f.owner.handle(f.request("append", 1, customEntry()));
            const segment = f.store.getCurrentSessionSegment(f.session.runwieldSessionId);
            assert(segment);
            const hosted = new HostedSession({
                id: "failed-rollover",
                cwd: f.remoteProject,
                managed:
                    failure === "missing-metadata"
                        ? undefined
                        : {
                              runwieldSessionId: f.session.runwieldSessionId,
                              projectId: failure === "wrong-project" ? "other-project" : f.session.projectId,
                              piSessionId: segment.piSessionId,
                              transcriptPath: segment.transcriptPath,
                              currentSegmentId: failure === "missing-segment" ? "missing" : segment.segmentId,
                              generation: null,
                              acknowledgedGeneration: null,
                              acknowledgedEventId: null,
                              name: null,
                              activeAgent: null,
                              workflowContext: null,
                              tutorialContext: null,
                          },
            });
            await assertRejects(() =>
                f.owner.rollover({
                    hostedSession: hosted,
                    transcriptCwd: f.cwd,
                    kind: "semantic_repair",
                    continuation: {
                        kind: "review-continue",
                        planName: "owned-plan",
                        maxCycles: 2,
                        nextCycle: 1,
                        lastFindingsText: "saved findings",
                    },
                }),
            );
            assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).activation?.state, "uncertain");
            f.owner.recoverUncertain();
            assertEquals((await contender(f)).excluded, false);
            const fresh = freshOwner(f);
            assertEquals(fresh.inspect().contents, f.initial + customEntry());
            fresh.markUncertain();
        } finally {
            await f.close();
        }
    });
}
