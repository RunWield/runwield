import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRegistry, projects } from "@runwield/projects";
import { filesystemStorage } from "./filesystem.ts";
import { approvalHash, openPlanStore, type PlanStore } from "./index.ts";

async function fixture() {
    const project = await projects.open(await mkdtemp(join(tmpdir(), "plan-cleanup-")));
    const reopen = () => openPlanStore(project).plans;
    return { project, plans: reopen(), reopen };
}

async function sequence(plans: PlanStore["plans"]) {
    const parent = await plans.write({ name: "sequence", body: "Overview", type: "sequence" });
    const child = await plans.write({ name: "feature", body: "Scope", parentId: parent.id });
    return { parent, child };
}

test("draft cleanup does not remove a family or break a dependent link, even from the archive", async () => {
    const { plans, reopen } = await fixture();
    const { parent, child } = await sequence(plans);
    const dependent = await plans.write({ name: "follow-up", body: "Follow up", dependencies: [child.id] });
    const archived = await plans.archive(dependent.id);
    await expect(plans.cleanup({ mode: "delete", id: parent.id })).rejects.toThrow("children or dependents");
    await expect(plans.cleanup({ mode: "delete", id: child.id })).rejects.toThrow("children or dependents");
    const saved = reopen();
    expect(await saved.getById(parent.id)).toEqual(parent);
    expect(await saved.getById(child.id)).toEqual(child);
    expect(await saved.getById(dependent.id)).toEqual(archived);
});

test("draft cleanup preserves unpublished work and refuses another writer without taking over", async () => {
    const { project, plans, reopen } = await fixture();
    const draft = await plans.write({ name: "feature", body: "Scope" });
    const owner = await plans.lock(draft.id, "Other Session");
    await expect(reopen().cleanup({ mode: "delete", id: draft.id })).rejects.toThrow("Other Session");
    expect(await plans.checkWriter(owner)).toEqual(draft);
    await plans.unlock(owner);
    const worktree = `worktrees/${draft.id}`;
    const file = join(project.path, worktree, "draft.txt");
    await mkdir(join(project.path, worktree), { recursive: true });
    await writeFile(file, "Work not published");
    await openRegistry(project).setWorktree(draft.id, worktree);
    await expect(reopen().cleanup({ mode: "delete", id: draft.id })).rejects.toThrow("unpublished work");
    expect(await reopen().getById(draft.id)).toEqual(draft);
    expect(await openRegistry(project).get(draft.id)).toMatchObject({ worktree });
    expect(await readFile(file, "utf8")).toBe("Work not published");
});

test("draft cleanup rechecks status after waiting for the deletion lock", async () => {
    const { project, plans, reopen } = await fixture();
    const draft = await plans.write({ name: "feature", body: "Scope" });
    const previewRead = Promise.withResolvers<void>();
    const finishApproval = Promise.withResolvers<void>();
    const storage = filesystemStorage(project);
    const cleanup = openPlanStore(project, () => ({
        ...storage,
        async runExclusive(key, operation) {
            if (key === draft.id) {
                previewRead.resolve();
                await finishApproval.promise;
            }
            return storage.runExclusive(key, operation);
        },
    })).plans.cleanup({ mode: "delete", id: draft.id });
    await Promise.race([previewRead.promise, cleanup]);
    try {
        await plans.approve(draft.id, approvalHash(draft.body));
    } finally {
        finishApproval.resolve();
    }
    await expect(cleanup).rejects.toThrow("active draft");
    expect(await reopen().getById(draft.id)).toMatchObject({ archived: false, state: { status: "approved" } });
});

test("family archive and restore carry only current children and keep their statuses", async () => {
    const { plans, reopen } = await fixture();
    const { parent, child } = await sequence(plans);
    const approved = await plans.approve(parent.id, approvalHash(parent.body));
    const formerChild = await plans.write({ name: "former-child", body: "Old scope", parentId: parent.id });
    await plans.approve(formerChild.id, approvalHash(formerChild.body));
    await plans.cleanup({ mode: "archive", id: formerChild.id });
    const receipt = await plans.cleanup({ mode: "archive", id: parent.id });
    expect(receipt.affectedIds).toEqual([parent.id, child.id]);
    expect(await reopen().list()).toEqual([]);
    expect(await reopen().getById(child.id)).toMatchObject({ parentId: parent.id, archived: true, state: child.state });
    await reopen().restore(parent.id);
    expect(await reopen().getById(parent.id)).toEqual(approved);
    expect(await reopen().getById(child.id)).toEqual(child);
    expect(await reopen().getById(formerChild.id)).toMatchObject({ parentId: undefined, archived: true });
});

test("child archive chooses an unused archive name and restore never overwrites an active Plan", async () => {
    const { plans, reopen } = await fixture();
    const { child } = await sequence(plans);
    const older = await plans.write({ name: child.name, body: "Older work" });
    await plans.archive(older.id);
    await plans.approve(child.id, approvalHash(child.body));
    await plans.cleanup({ mode: "archive", id: child.id });
    const saved = reopen();
    expect(await saved.getById(older.id)).toMatchObject({ name: child.name, archived: true, body: older.body });
    const archived = await saved.getById(child.id);
    expect(archived).toMatchObject({ name: `${child.name}-2`, parentId: undefined, archived: true });
    const conflict = await saved.write({ name: archived.name, body: "Active work" });
    await expect(saved.restore(child.id)).rejects.toThrow("already uses the name");
    expect(await reopen().getById(child.id)).toEqual(archived);
    expect(await reopen().getById(conflict.id)).toEqual(conflict);
});

test("Verify and Archive refuses a foreign family writer or unusable destination without recording completion", async () => {
    const { project, plans, reopen } = await fixture();
    const { parent, child } = await sequence(plans);
    const approved = await plans.approve(child.id, approvalHash(child.body));
    const approvedParent = await plans.approve(parent.id, approvalHash(parent.body));
    const verify = (id: string) =>
        reopen().cleanup({ mode: "verify_and_archive", id, userVerificationNote: "I checked it." });
    const childWriter = await plans.lock(child.id, "Child Session");
    await expect(verify(parent.id)).rejects.toThrow("Child Session");
    expect(await reopen().getById(parent.id)).toEqual(approvedParent);
    expect(await plans.checkWriter(childWriter)).toEqual(approved);
    await plans.unlock(childWriter);
    const parentWriter = await plans.lock(parent.id, "Parent Session");
    await expect(verify(child.id)).rejects.toThrow("Parent Session");
    await plans.unlock(parentWriter);
    const destination = join(project.path, "archive", "plans");
    await mkdir(destination, { recursive: true });
    await writeFile(join(destination, child.name), "Do not overwrite");
    await expect(verify(child.id)).rejects.toThrow("already exists");
    expect(await readFile(join(destination, child.name), "utf8")).toBe("Do not overwrite");
    expect(await reopen().getById(child.id)).toEqual(approved);
    expect(await reopen().list(true)).toEqual([]);
});

test("Verify and Archive preserves validation and publication evidence and cannot replace RunWield Verification", async () => {
    const { plans, reopen } = await fixture();
    const { parent, child } = await sequence(plans);
    const writer = await plans.lock(child.id, "Execution Session");
    await plans.approve(child.id, approvalHash(child.body), writer);
    await plans.start(writer);
    await plans.advance(writer, { type: "implement" });
    await plans.advance(writer, { type: "set_status", status: "reviewed" });
    await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
    const reviewed = await plans.advance(writer, {
        type: "publication",
        outcome: { status: "published", landingBranch: "main", commit: "recorded-commit" },
    });
    await plans.unlock(writer);
    const note = "I confirmed the published change works.";
    await plans.cleanup({ mode: "verify_and_archive", id: child.id, userVerificationNote: note });
    const archived = await reopen().getById(child.id);
    if (!archived.archivedAt) throw new Error("Missing archive timestamp.");
    expect(archived.state).toEqual({
        ...reviewed.state,
        status: "user_verified",
        completion: { kind: "user", at: archived.archivedAt, note },
    });
    await plans.restore(child.id);
    expect((await reopen().getById(child.id)).state).toEqual(archived.state);
    expect(await reopen().getById(parent.id)).toEqual(parent);

    const another = await plans.write({ name: "already-verified", body: "Scope" });
    const otherWriter = await plans.lock(another.id, "Execution Session");
    await plans.approve(another.id, approvalHash(another.body), otherWriter);
    await plans.start(otherWriter);
    await plans.advance(otherWriter, { type: "implement" });
    await plans.advance(otherWriter, { type: "set_status", status: "reviewed" });
    await plans.advance(otherWriter, { type: "validation", outcome: { status: "passed" } });
    await plans.advance(otherWriter, { type: "publication", outcome: { status: "in_place" } });
    const verified = await plans.advance(otherWriter, { type: "verify", at: "2026-12-20T12:00:00Z" });
    await plans.unlock(otherWriter);
    await expect(
        plans.cleanup({ mode: "verify_and_archive", id: another.id, userVerificationNote: note }),
    ).rejects.toThrow("verified");
    expect(await reopen().getById(another.id)).toEqual(verified);
    expect(await reopen().list(true)).toEqual([]);
});
