import { projects } from "@runwield/projects";
import { fauxAssistantMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
    stat as fsStat,
    symlink as fsSymlink,
    utimes as fsUtimes,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import process from "node:process";
import { assertEquals, assertRejects } from "../../assertions.ts";
import { join } from "node:path";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";
import {
    classifyRootSessionLocator,
    createRootSessionManager,
    getRootSessionBranchEntries,
    getRunWieldSessionDir,
    getRunWieldSessionsBaseDir,
    getRunWieldSessionMemoryBackupDir,
    listCatalogSafeRootSessionLocators,
    listPersistedRootSessions,
    openPersistedRootSession,
    readCatalogSafeRootSessionLocator,
    resolveCreatedRootSessionPath,
    sessionDirForRoot,
} from "@runwield/session-runtime/persistence/host";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";

test("root-session resolves a project symlink before considering registered ancestor projects", async () => {
    const root = await fsRealpath(await fsMkdtemp(join(tmpdir(), "root-session-symlink-")));
    const cwd = join(root, "web", "project");
    const alias = join(root, "legacy-web");
    await fsMkdir(cwd, { recursive: true });
    await fsSymlink(join(root, "web"), alias, process.platform === "win32" ? "junction" : "dir");
    const store = openLocalFileSessionStore({ baseDir: join(root, "sessions") });
    try {
        const project = store.ensureRuntimeProject({ root: cwd });
        store.ensureRuntimeProject({ root: join(root, "web") });
        store.ensureRuntimeProject({ root });
        for (const enteredRoot of [cwd, join(alias, "project")]) {
            const classified = await classifyRootSessionLocator({
                cwd: enteredRoot,
                ownerCoordinationStore: store,
            });
            assertEquals(classified.kind, "managed");
            assertEquals(classified.project, { projectId: project.projectId, cwd });
        }
        const nested = join(cwd, "nested");
        await fsMkdir(nested);
        const classified = await classifyRootSessionLocator({ cwd: nested, ownerCoordinationStore: store });
        assertEquals(classified.kind, "managed");
        assertEquals(classified.project?.projectId, project.projectId);
    } finally {
        store.close();
        await fsRm(root, { recursive: true });
    }
});

type SessionMessage = Parameters<SessionManager["appendMessage"]>[0];
type AssistantTranscriptFields = Pick<AssistantMessage, "role" | "timestamp" | "content">;
type SessionFixtureIdentity = Pick<SessionManager, "getSessionId">;

interface WritableSessionFixture extends SessionFixtureIdentity {
    _rewriteFile?: () => void;
}

interface DisposableSessionFixture extends SessionFixtureIdentity {
    dispose?: () => void | Promise<void>;
}

test("Windows root Session paths use native canonical casing", { skip: process.platform !== "win32" }, async () => {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-root-alias-"));
    try {
        const canonicalRoot = await fsRealpath(root);
        const expected = sessionDirForRoot(getRunWieldSessionsBaseDir(), canonicalRoot);
        assertEquals(getRunWieldSessionDir(root.toUpperCase()), expected);
        assertEquals(getRunWieldSessionDir(root.toLowerCase()), expected);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("root-session persists a new transcript without Pi's private rewrite method", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const home = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
        const cwd = join(home, "repo");
        process.env["HOME"] = home;
        await fsMkdir(cwd);
        try {
            const manager = await createRootSessionManager("new", cwd);
            for (const method of ["_rewriteFile", "_persist"]) {
                Object.defineProperty(manager, method, {
                    configurable: true,
                    value: () => {
                        throw new Error(`private ${method} must not be used`);
                    },
                });
            }
            const transcriptPath = await resolveCreatedRootSessionPath(cwd, manager);
            manager.appendModelChange("anthropic", "test-model");
            const lines = (await fsReadFile(transcriptPath, "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line));
            assertEquals(lines[0].id, manager.getSessionId());
            assertEquals(lines[1].type, "model_change");

            const reopened = await openPersistedRootSession({
                cwd,
                sessionId: manager.getSessionId(),
                sessionPath: transcriptPath,
            });
            Object.defineProperty(reopened.sessionManager, "_persist", {
                configurable: true,
                value: () => {
                    throw new Error("private persistence must not be used after reopen");
                },
            });
            reopened.sessionManager.appendModelChange("anthropic", "reopened-model");
            const reopenedLines = (await fsReadFile(transcriptPath, "utf8")).trim().split("\n");
            assertEquals(reopenedLines.length, 3);
        } finally {
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await fsRm(home, { recursive: true });
        }
    });
});

test("root-session opens a validated transcript stored under the Project session directory with a worktree cwd", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const home = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
        process.env["HOME"] = home;
        let manager;
        let opened;
        try {
            const { SessionManager } = await import("@earendil-works/pi-coding-agent");
            const projectRoot = join(home, `repo`);
            const worktreeRoot = join(home, `worktree`);
            await fsMkdir(projectRoot, { recursive: true });
            await fsMkdir(worktreeRoot, { recursive: true });
            await projects.open(worktreeRoot);
            const projectSessionDir = getRunWieldSessionDir(projectRoot);
            manager = SessionManager.create(worktreeRoot, projectSessionDir, { id: "worktree-header" });
            manager.appendMessage({
                role: "user",
                timestamp: Date.now(),
                content: [{ type: "text", text: "repair context" }],
            });
            const transcriptPath = manager.getSessionFile?.();
            if (!transcriptPath) throw new Error("Expected a persisted transcript path");
            // Existing fixture accesses Pi's private rewrite capability through a structural view.
            const writableManager = manager as SessionFixtureIdentity as WritableSessionFixture;
            if (typeof writableManager._rewriteFile === "function") writableManager._rewriteFile();

            await assertRejects(
                () =>
                    openPersistedRootSession({
                        cwd: worktreeRoot,
                        sessionId: "worktree-header",
                        sessionPath: transcriptPath,
                    }),
                Error,
                "outside the RunWield session directory",
            );

            await assertRejects(
                () =>
                    openPersistedRootSession({
                        cwd: worktreeRoot,
                        sessionId: "worktree-header",
                        sessionPath: transcriptPath,
                        sessionDir: projectSessionDir,
                    }),
                Error,
                "managed Project evidence",
            );

            await assertRejects(
                () =>
                    openPersistedRootSession({
                        cwd: projectRoot,
                        sessionId: "worktree-header",
                        sessionPath: transcriptPath,
                        sessionDir: projectSessionDir,
                        managedProjectRoot: projectRoot,
                        managedSegmentCwd: projectRoot,
                    }),
                Error,
                "Persisted session cwd does not match requested cwd",
            );

            opened = await openPersistedRootSession({
                cwd: worktreeRoot,
                sessionId: "worktree-header",
                sessionPath: transcriptPath,
                sessionDir: projectSessionDir,
                managedProjectRoot: projectRoot,
                managedSegmentCwd: worktreeRoot,
            });
            assertEquals(opened.resolved.cwd, await fsRealpath(worktreeRoot));
            assertEquals(opened.resolved.sessionDir, projectSessionDir);
            assertEquals(opened.resolved.sessionPath, transcriptPath);
            assertEquals(opened.sessionManager.getSessionId(), "worktree-header");
            assertEquals(getRootSessionBranchEntries(opened.sessionManager).length, 1);

            await assertRejects(
                () =>
                    openPersistedRootSession({
                        cwd: worktreeRoot,
                        sessionId: "wrong-session",
                        sessionPath: transcriptPath,
                        sessionDir: projectSessionDir,
                        managedProjectRoot: projectRoot,
                        managedSegmentCwd: worktreeRoot,
                    }),
                Error,
                "Persisted session not found",
            );
        } finally {
            await Promise.resolve((opened?.sessionManager as DisposableSessionFixture | undefined)?.dispose?.());
            await Promise.resolve((manager as DisposableSessionFixture | undefined)?.dispose?.());
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDirBestEffort(home);
        }
    });
});

test("root-session persisted helpers list open and guard cwd paths", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const home = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
        process.env["HOME"] = home;
        try {
            const { SessionManager } = await import("@earendil-works/pi-coding-agent");
            const cwd = join(home, `repo`);
            await fsMkdir(cwd, { recursive: true });
            const sessionDir = getRunWieldSessionDir(cwd);
            assertEquals(
                getRunWieldSessionMemoryBackupDir(cwd, "persisted-test"),
                join(sessionDir, `persisted-test_memory-backups`),
            );
            const manager = SessionManager.create(cwd, sessionDir, { id: "persisted-test" });
            manager.appendMessage({
                role: "user",
                timestamp: Date.now(),
                content: [{ type: "text", text: "hello" }],
            });
            // Preserve the legacy transcript fixture without filling in SDK-only message fields.
            manager.appendMessage({
                role: "assistant",
                timestamp: Date.now(),
                api: "test",
                provider: "test",
                model: "test",
                usage: {},
                cost: {},
                stopReason: "end_turn",
                content: [{ type: "text", text: "hi" }],
            } as AssistantTranscriptFields as SessionMessage);

            process.env["HOME"] = home;
            const sessions = await listPersistedRootSessions(cwd);
            assertEquals(sessions.length, 1);
            assertEquals(sessions[0].id, "persisted-test");

            let opened;
            for (let attempt = 0; attempt < 5; attempt++) {
                try {
                    process.env["HOME"] = home;
                    opened = await openPersistedRootSession({ cwd, sessionId: "persisted-test" });
                    break;
                } catch (error) {
                    if (!(error instanceof Error) || !error.message.includes("Persisted session not found")) {
                        throw error;
                    }
                    if (attempt === 4) throw error;
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
            }
            if (!opened) throw new Error("Expected persisted session to open");
            assertEquals(opened.resolved.sessionId, "persisted-test");
            assertEquals(opened.sessionManager.getSessionId(), "persisted-test");
            assertEquals(getRootSessionBranchEntries(opened.sessionManager).length, 2);

            await assertRejects(
                () =>
                    openPersistedRootSession({
                        cwd,
                        sessionId: "persisted-test",
                        sessionPath: join(home, `outside.jsonl`),
                    }),
                Error,
                "outside the RunWield session directory",
            );
        } finally {
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDirBestEffort(home);
        }
    });
});

test("root-session helpers create list and open through canonical cwd aliases", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const home = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
        process.env["HOME"] = home;
        try {
            const realCwd = join(home, `repo`);
            const linkedCwd = join(home, `repo-link`);
            await fsMkdir(realCwd, { recursive: true });
            await fsSymlink(realCwd, linkedCwd);
            const manager = await createRootSessionManager("new", linkedCwd);
            manager.appendMessage({ role: "user", timestamp: Date.now(), content: [{ type: "text", text: "hello" }] });
            // Preserve the legacy transcript fixture without filling in SDK-only message fields.
            manager.appendMessage({
                role: "assistant",
                timestamp: Date.now(),
                api: "test",
                provider: "test",
                model: "test",
                usage: {},
                cost: {},
                stopReason: "end_turn",
                content: [{ type: "text", text: "hi" }],
            } as AssistantTranscriptFields as SessionMessage);
            const sessionId = manager.getSessionId();

            const sessions = await listPersistedRootSessions(realCwd);
            assertEquals(
                sessions.some((session) => session.id === sessionId),
                true,
            );
            const opened = await openPersistedRootSession({ cwd: realCwd, sessionId });
            assertEquals(opened.sessionManager.getSessionId(), sessionId);
        } finally {
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDirBestEffort(home);
        }
    });
});

test("root-session helpers reopen Claude CLI entries in the existing RunWield JSONL", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const home = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
        process.env["HOME"] = home;
        try {
            const { SessionManager } = await import("@earendil-works/pi-coding-agent");
            const cwd = join(home, `repo`);
            await fsMkdir(cwd, { recursive: true });
            const sessionDir = getRunWieldSessionDir(cwd);
            const manager = SessionManager.create(cwd, sessionDir, { id: "claude-root" });
            manager.appendCustomEntry("runwield.execution_backend", { version: 1, backend: "claude-cli" });
            manager.appendMessage({ role: "user", timestamp: Date.now(), content: [{ type: "text", text: "hello" }] });
            manager.appendModelChange("claude-cli", "sonnet");
            manager.appendMessage({
                role: "assistant",
                timestamp: Date.now(),
                api: "anthropic-messages",
                provider: "claude-cli",
                model: "sonnet",
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop",
                content: [{ type: "text", text: "hi" }],
            });

            const opened = await openPersistedRootSession({ cwd, sessionId: "claude-root" });
            const serialized = JSON.stringify(getRootSessionBranchEntries(opened.sessionManager));
            assertEquals(opened.resolved.sessionId, "claude-root");
            assertEquals(serialized.includes("runwield.execution_backend"), true);
            assertEquals(serialized.includes("model_change"), true);
            assertEquals(serialized.includes("hi"), true);
        } finally {
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDirBestEffort(home);
        }
    });
});

test("catalog-safe root session locators read only header metadata and preserve transcript bytes", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const home = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
        process.env["HOME"] = home;
        try {
            const cwd = join(home, `repo`);
            await fsMkdir(cwd, { recursive: true });
            const sessionDir = getRunWieldSessionDir(cwd);
            await fsMkdir(sessionDir, { recursive: true });
            const sessionPath = join(sessionDir, `2026-01-01T00-00-00-000Z_pi-safe.jsonl`);
            const text =
                JSON.stringify({
                    type: "session",
                    version: 3,
                    id: "pi-safe",
                    timestamp: "2026-01-01T00:00:00.000Z",
                    cwd,
                }) +
                "\n" +
                JSON.stringify({ type: "message", message: { role: "user", content: "secret" } }) +
                "\n";
            await fsWriteFile(sessionPath, text);
            const before = await fsStat(sessionPath);

            const locator = await readCatalogSafeRootSessionLocator({ cwd, sessionPath });
            const listed = await listCatalogSafeRootSessionLocators(cwd);
            const after = await fsStat(sessionPath);

            assertEquals(locator.piSessionId, "pi-safe");
            assertEquals(locator.headerCwd, cwd);
            assertEquals(listed.locators.length, 1);
            assertEquals(listed.diagnostics, []);
            assertEquals(await fsReadFile(sessionPath, "utf8"), text);
            assertEquals(before.mtime?.getTime(), after.mtime?.getTime());
        } finally {
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDirBestEffort(home);
        }
    });
});

test("catalog-safe root session locator validates exact Pi filename structure", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const home = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
        process.env["HOME"] = home;
        try {
            const cwd = join(home, `repo`);
            await fsMkdir(cwd, { recursive: true });
            const sessionDir = getRunWieldSessionDir(cwd);
            await fsMkdir(sessionDir, { recursive: true });
            const substringPath = join(sessionDir, `2026-01-01T00-00-00-000Z_not-pi-safe.jsonl`);
            await fsWriteFile(
                substringPath,
                JSON.stringify({
                    type: "session",
                    version: 3,
                    id: "pi-safe",
                    timestamp: "2026-01-01T00:00:00.000Z",
                    cwd,
                }) + "\n",
            );
            await assertRejects(
                () => readCatalogSafeRootSessionLocator({ cwd, sessionPath: substringPath }),
                Error,
                "exactly match",
            );

            const timestampPath = join(sessionDir, `2026-01-02T00-00-00-000Z_pi-safe.jsonl`);
            await fsWriteFile(
                timestampPath,
                JSON.stringify({
                    type: "session",
                    version: 3,
                    id: "pi-safe",
                    timestamp: "2026-01-01T00:00:00.000Z",
                    cwd,
                }) + "\n",
            );
            await assertRejects(
                () => readCatalogSafeRootSessionLocator({ cwd, sessionPath: timestampPath }),
                Error,
                "timestamp does not match",
            );
        } finally {
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDirBestEffort(home);
        }
    });
});

test("catalog-safe root session locator rejects headers that exceed the catalog limit", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const home = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
        process.env["HOME"] = home;
        try {
            const cwd = join(home, `repo`);
            await fsMkdir(cwd, { recursive: true });
            const sessionDir = getRunWieldSessionDir(cwd);
            await fsMkdir(sessionDir, { recursive: true });
            const sessionPath = join(sessionDir, `2026-01-01T00-00-00-000Z_pi-long.jsonl`);
            await fsWriteFile(
                sessionPath,
                `{"type":"session","id":"pi-long","cwd":"${cwd}","padding":"${"x".repeat(256)}`,
            );
            await assertRejects(
                () => readCatalogSafeRootSessionLocator({ cwd, sessionPath, maxHeaderBytes: 128 }),
                Error,
                "exceeds catalog limit",
            );
        } finally {
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDirBestEffort(home);
        }
    });
});

test("catalog-safe root session locator list limits header reads to newest candidates", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const home = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
        process.env["HOME"] = home;
        try {
            const cwd = join(home, `repo`);
            await fsMkdir(cwd, { recursive: true });
            const sessionDir = getRunWieldSessionDir(cwd);
            await fsMkdir(sessionDir, { recursive: true });
            const oldMalformed = join(sessionDir, `malformed.jsonl`);
            await fsWriteFile(oldMalformed, "not-json\n");
            const oldTime = new Date(Date.UTC(2025, 0, 1));
            await fsUtimes(oldMalformed, oldTime, oldTime);
            for (let index = 0; index < 31; index++) {
                const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
                const id = `pi-${String(index).padStart(2, "0")}`;
                const sessionPath = join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
                await fsWriteFile(
                    sessionPath,
                    JSON.stringify({ type: "session", version: 3, id, timestamp, cwd }) + "\n",
                );
                const modified = new Date(Date.UTC(2026, 1, 1, 0, 0, index));
                await fsUtimes(sessionPath, modified, modified);
            }

            const listed = await listCatalogSafeRootSessionLocators(cwd, { recentLimit: 30 });

            assertEquals(listed.diagnostics, []);
            assertEquals(listed.locators.length, 30);
            assertEquals(
                listed.locators.some((locator) => locator.sessionPath === oldMalformed),
                false,
            );
        } finally {
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDirBestEffort(home);
        }
    });
});

test("catalog-safe root session locator rejects malformed or out-of-directory files", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const home = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
        process.env["HOME"] = home;
        try {
            const cwd = join(home, `repo`);
            await fsMkdir(cwd, { recursive: true });
            const sessionDir = getRunWieldSessionDir(cwd);
            await fsMkdir(sessionDir, { recursive: true });
            const malformed = join(sessionDir, `malformed.jsonl`);
            await fsWriteFile(malformed, "not-json\n");
            const listed = await listCatalogSafeRootSessionLocators(cwd);
            assertEquals(listed.locators, []);
            assertEquals(listed.diagnostics.length, 1);

            await assertRejects(
                () => readCatalogSafeRootSessionLocator({ cwd, sessionPath: join(home, `outside.jsonl`) }),
                Error,
                "outside the RunWield session directory",
            );

            const outsideTarget = join(home, `outside-target.jsonl`);
            await fsWriteFile(
                outsideTarget,
                JSON.stringify({ type: "session", version: 3, id: "outside-target", cwd }) + "\n",
            );
            const symlinkPath = join(sessionDir, `2026-01-01T00-00-00-000Z_outside-target.jsonl`);
            await fsSymlink(outsideTarget, symlinkPath);
            await assertRejects(
                () => readCatalogSafeRootSessionLocator({ cwd, sessionPath: symlinkPath }),
                Error,
                "resolves outside the RunWield session directory",
            );
        } finally {
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDirBestEffort(home);
        }
    });
});

/**
 * Retries temp-dir cleanup because Pi SessionManager can finish flushing session
 * files just after a test assertion on macOS, causing transient ENOTEMPTY.
 */
async function removeTempDirBestEffort(path: string) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            await fsRm(path, { recursive: true });
            return;
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
            if (attempt === 4) throw error;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
    }
}

test("root-session saves and reopens a long worktree path and rejects a sibling-prefix locator", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const home = await fsMkdtemp(join(tmpdir(), "root-long-path-"));
        process.env["HOME"] = home;
        try {
            const cwd = join(
                home,
                "deep-directory-name-".repeat(10),
                ".wld",
                "worktrees",
                "nested-project-path-".repeat(10),
                "follow-up-repaint",
            );
            await fsMkdir(cwd, { recursive: true });
            const manager = await createRootSessionManager("new", cwd);
            manager.appendMessage({
                role: "user",
                content: "Preserve the long worktree request.",
                timestamp: Date.now(),
            });
            manager.appendMessage(fauxAssistantMessage("Saved."));
            const path = await resolveCreatedRootSessionPath(cwd, manager);
            const opened = await openPersistedRootSession({
                cwd,
                sessionId: manager.getSessionId(),
                sessionPath: path,
            });
            assertEquals(
                JSON.stringify(getRootSessionBranchEntries(opened.sessionManager)).includes(
                    "Preserve the long worktree request.",
                ),
                true,
            );
            const sibling = `${getRunWieldSessionDir(cwd)}-other`;
            await fsMkdir(sibling, { recursive: true });
            const siblingPath = join(sibling, "copied.jsonl");
            await fsWriteFile(siblingPath, await fsReadFile(path));
            await assertRejects(
                () => openPersistedRootSession({ cwd, sessionId: manager.getSessionId(), sessionPath: siblingPath }),
                Error,
                "outside the RunWield session directory",
            );
        } finally {
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDirBestEffort(home);
        }
    });
});
