import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialState } from "@runwield/plan-lifecycle";
import type { Plan, WorkRecord } from "./adapter.ts";
import { filesystemStorage } from "./filesystem.ts";

function draft(id: string, name: string): Plan {
    return {
        id,
        name,
        kind: "plan",
        archived: false,
        body: "# Draft\n",
        type: "change",
        dependencies: [],
        initialSettings: {},
        state: initialState(),
    };
}

test("Plan folders expose names and IDs and move together when archived", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-plan-layout-"));
    try {
        const storage = filesystemStorage({ path: root, id: "test" });
        const parent: Plan = { ...draft("epic-id", "account-settings"), type: "epic" };
        const child: Plan = { ...draft("child-id", "change-email"), parentId: parent.id };
        const record: WorkRecord = {
            id: "record-id",
            createdAt: new Date().toISOString(),
            name: "change-email-results",
            kind: "work-record",
            archived: false,
            body: "# Results\n",
            planIds: [child.id],
        };
        await storage.save(parent);
        await storage.save(child);
        await storage.save(record);

        const parentPath = join(root, "plans", parent.name);
        const childPath = join(parentPath, "children", child.name);
        expect((await readdir(parentPath)).sort()).toEqual(["body.md", "children", "epic-id.json"]);
        expect((await readdir(childPath)).sort()).toEqual(["body.md", "child-id.json"]);
        expect(JSON.parse(await readFile(join(childPath, "child-id.json"), "utf8"))).not.toHaveProperty("body");
        expect((await readdir(join(root, "work-records", record.name))).sort()).toEqual(["body.md", "record-id.json"]);

        const renamed = join(root, "plans", "profile-settings");
        await rename(parentPath, renamed);
        await writeFile(join(renamed, "children", child.name, "body.md"), "# Edited in an editor\n");
        const reopened = filesystemStorage({ path: root, id: "test" });
        const active = await reopened.list("plan", false);
        const parentEntry = active.find((entry) => entry.id === parent.id);
        const childEntry = active.find((entry) => entry.id === child.id);
        if (!parentEntry || !childEntry) throw new Error("Expected the parent and child after rename");
        expect(parentEntry.name).toBe("profile-settings");
        expect(await reopened.read(childEntry)).toMatchObject({
            parentId: parent.id,
            body: "# Edited in an editor\n",
        });

        const capitalizedParent = { ...parent, name: "Profile-Settings" };
        await reopened.save(capitalizedParent, parentEntry);
        expect((await reopened.list("plan", false)).find((entry) => entry.id === parent.id)?.name).toBe(
            "Profile-Settings",
        );

        const archivedAt = new Date().toISOString();
        const archivedParent = { ...capitalizedParent, archived: true, archivedAt };
        await reopened.save(archivedParent, capitalizedParent);
        expect(await reopened.list("plan", false)).toEqual([]);
        expect((await reopened.list("plan", true)).map((entry) => entry.id)).toEqual([parent.id, child.id]);
        expect(await reopened.read(archivedParent)).toMatchObject({ archivedAt });
        const archivedChild = join(root, "archive", "plans", archivedParent.name, "children", child.name, "body.md");
        expect(await readFile(archivedChild, "utf8")).toBe("# Edited in an editor\n");

        await reopened.remove(archivedParent);
        expect(await reopened.list("plan", true)).toEqual([]);
        expect(await reopened.read(record)).toMatchObject({ id: record.id, planIds: [child.id], body: record.body });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("directory listings do not parse damaged metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-plan-index-"));
    try {
        const storage = filesystemStorage({ path: root, id: "test" });
        const plan = draft("plan-id", "broken-metadata");
        await storage.save(plan);
        await writeFile(join(root, "plans", plan.name, `${plan.id}.json`), "{");
        expect(await storage.list("plan", false)).toEqual([
            { id: plan.id, name: plan.name, kind: "plan", archived: false },
        ]);
        await expect(storage.read(plan)).rejects.toThrow(`Cannot read plan ${plan.id}`);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("a save based on an older body preserves newer external edits and existing metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-plan-external-edit-"));
    try {
        const storage = filesystemStorage({ path: root, id: "test" });
        const original = draft("plan-id", "fix-login");
        await storage.save(original);
        const directory = join(root, "plans", original.name);
        const bodyPath = join(directory, "body.md");
        const metadataPath = join(directory, `${original.id}.json`);
        const oldMetadata = await readFile(metadataPath, "utf8");
        await writeFile(bodyPath, "# User changes\n");
        const changed = { ...original, state: { ...original.state, status: "approved" as const } };
        await expect(storage.save(changed, original)).rejects.toThrow("The document changed before saving");
        expect(await readFile(bodyPath, "utf8")).toBe("# User changes\n");
        expect(await readFile(metadataPath, "utf8")).toBe(oldMetadata);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("a short Plan lock blocks the same key and leaves other keys available", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-plan-locks-"));
    try {
        const first = filesystemStorage({ path: root, id: "test" });
        const second = filesystemStorage({ path: root, id: "test" });
        const acquired = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const firstWrite = first.runExclusive("plan:first", async () => {
            acquired.resolve();
            await release.promise;
        });
        await acquired.promise;
        let sameKeyEntered = false;
        const sameKey = second.runExclusive("plan:first", () => {
            sameKeyEntered = true;
            return Promise.resolve();
        });
        try {
            await second.runExclusive("plan:second", () => {
                expect(sameKeyEntered).toBe(false);
                return Promise.resolve();
            });
        } finally {
            release.resolve();
            await Promise.all([firstWrite, sameKey]);
        }
        expect(sameKeyEntered).toBe(true);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
