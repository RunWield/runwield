import { deepEqual, equal, match, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env, execPath } from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { planBodyHash, approvalHash, openPlanStore } from "@runwield/plan-store";
import { openRegistry, projects, type Project } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { sessionImageAttachments } from "@runwield/session-runtime/host/image-attachments";
import {
    getRunWieldSessionDir,
    openNativeSessionFileStore,
    openPersistedRootSession,
} from "@runwield/session-runtime/persistence/host";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";

const cli = fileURLToPath(new URL("../../../apps/cli/cli.ts", import.meta.url));
const image = { base64: "aW1hZ2U=", mimeType: "image/png" };
const timestamp = "2026-01-01T00:00:00.000Z";

async function transcript(project: Project, id: string, planId?: string) {
    const sessions = openNativeSessionFileStore();
    try {
        sessions.ensureRuntimeProject({ root: project.root });
        const directory = getRunWieldSessionDir(project.root);
        await mkdir(directory, { recursive: true });
        const path = join(directory, "2026-01-01T00-00-00-000Z_" + id + ".jsonl");
        await writeFile(path, JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: project.root }) + "\n");
        const { sessionManager } = await openPersistedRootSession({
            cwd: project.root,
            sessionId: id,
            sessionPath: path,
        });
        const saved = await sessionImageAttachments.persist(image, sessionManager, project.root);
        ok(saved.ref);
        const session = await sessions.ensureSessionCatalogRecord({
            projectId: project.id,
            piSessionId: id,
            transcriptPath: path,
            transcriptCwd: project.root,
        });
        if (planId) await openRegistry(project).linkSession(planId, session.runwieldSessionId);
        return { id: session.runwieldSessionId, ref: saved.ref };
    } finally {
        sessions.close();
    }
}

for (const copyMarker of [true, false])
    test(`one Project copy opens ${copyMarker ? "with the original identity" : "by Git URI"} after the original machine disappears`, async () => {
        await withProcessGlobalTestLock(async () => {
            const original = getHomeDir();
            const temp = await mkdtemp(join(tmpdir(), "project-copy-"));
            const source = join(temp, "alice", "src");
            const clone = join(temp, "bob", "workspace", "client");
            const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
            try {
                await mkdir(source, { recursive: true });
                await mkdir(clone, { recursive: true });
                env.HOME = join(temp, "alice");
                git(source, "init", "-b", "main");
                git(
                    source,
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=a@example.org",
                    "commit",
                    "--allow-empty",
                    "-m",
                    "initial",
                );
                git(source, "remote", "add", "origin", "git@example.org:team/repo.git");
                git(clone, "clone", source, ".");
                git(clone, "remote", "set-url", "origin", "https://example.org/team/repo.git");
                const project = await projects.open(source);
                const { plans, workRecords } = openPlanStore(project);
                const draft = await plans.write({ name: "draft", body: "initial" });
                const digest = await plans.attach(draft.id, new Uint8Array([3, 2, 1]));
                const prior = await plans.write({ name: "done", body: "previous work" });
                await plans.archive(prior.id);
                const receipt = await workRecords.write({
                    name: "result",
                    body: "delivered\n",
                    planIds: [prior.id],
                    completionMode: "user_verified",
                });
                const begin = async (name: string) => {
                    const plan = await plans.write({ name, body: name });
                    await plans.approve(plan.id, approvalHash(plan.body));
                    const writer = await plans.lock(plan.id, "test");
                    await plans.start(writer);
                    await plans.unlock(writer);
                    return plans.get(plan.id);
                };
                const active = await begin("active");
                const pending = await begin("pending");
                const writer = await plans.lock(pending.id, "test");
                await plans.advance(writer, { type: "set_status", status: "implemented" });
                await plans.advance(writer, { type: "set_status", status: "reviewed" });
                await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
                await plans.unlock(writer);
                const awaiting = await plans.get(pending.id);
                const savedReceipt = await workRecords.get(receipt.id);
                const worktree = "worktrees/" + active.id;
                git(source, "worktree", "add", "--detach", join(project.path, worktree));
                await openRegistry(project).setWorktree(active.id, worktree);
                const stage = "staging/" + pending.id;
                await mkdir(join(project.path, stage), { recursive: true });
                for (const path of [worktree, stage])
                    await writeFile(join(project.path, path, "local.txt"), "unpublished");
                const first = await transcript(project, "one", active.id);
                const second = await transcript(project, "two", active.id);
                const solo = await transcript(project, "standalone");

                if (copyMarker) {
                    await mkdir(join(clone, ".wld"), { recursive: true });
                    await cp(join(source, ".wld", "project.json"), join(clone, ".wld", "project.json"));
                    git(clone, "remote", "remove", "origin");
                }
                env.HOME = join(temp, "bob");
                await cp(project.path, join(getHomeDir(), ".wld", "projects", project.id), { recursive: true });
                await rm(join(temp, "alice"), { recursive: true });
                const run = (...args: string[]) =>
                    execFileSync(execPath, ["--no-env-file", "--no-install", cli, ...args], {
                        cwd: clone,
                        env: { ...env, WLD_TEST_SANDBOX_HOME: getHomeDir() },
                        encoding: "utf8",
                        timeout: 15000,
                    });
                const listed = run("plans", "list");
                for (const plan of [active, pending, draft]) ok(listed.includes(plan.id), listed);
                ok(!listed.includes(prior.id));
                equal(run("wr", "read", receipt.id, "--stdout"), receipt.body);
                const moved = await projects.open(clone);
                equal(moved.id, project.id);
                match(await readFile(join(clone, ".wld", "project.json"), "utf8"), new RegExp(project.id));
                const store = openPlanStore(moved);
                deepEqual((await store.plans.get(active.id)).state, active.state);
                deepEqual((await store.plans.get(pending.id)).state, awaiting.state);
                equal((await store.plans.get(prior.id)).archived, true);
                deepEqual(await store.workRecords.get(receipt.id), savedReceipt);
                deepEqual(Array.from(await store.plans.attachment(draft.id, digest)), [3, 2, 1]);
                deepEqual(await openRegistry(moved).get(active.id), { worktree, sessions: [first.id, second.id] });
                const catalog = openNativeSessionFileStore();
                try {
                    const { sessions } = await catalog.listProjectSessions(moved.id, { catalog: false });
                    equal(sessions.length, 3);
                    for (const { id, ref } of [first, second, solo]) {
                        const entry = sessions.find((s) => s.runwieldSessionId === id);
                        ok(entry);
                        const opened = await openPersistedRootSession({
                            cwd: moved.root,
                            sessionId: entry.piSessionId,
                            sessionPath: entry.transcriptPath,
                        });
                        equal(opened.resolved.cwd, moved.root);
                        deepEqual(
                            await sessionImageAttachments.read(ref, {
                                cwd: moved.root,
                                sessionManager: opened.sessionManager,
                            }),
                            { ...image, ref },
                        );
                    }
                } finally {
                    catalog.close();
                }
                await store.plans.write({
                    id: draft.id,
                    expectedHash: planBodyHash((await store.plans.get(draft.id)).body),
                    body: "edited\n",
                });
                const created = await store.plans.write({ name: "new", body: "after move" });
                equal(run("plans", "read", draft.id, "--stdout"), "edited\n");
                ok(run("plans", "list").includes(created.id));
                for (const path of [worktree, stage])
                    equal(await readFile(join(moved.path, path, "local.txt"), "utf8"), "unpublished");
            } finally {
                env.HOME = original;
                await rm(temp, { recursive: true, force: true });
            }
        });
    });
