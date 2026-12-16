import { projects } from "@runwield/projects";
import { openPlanStore, approvalHash } from "@runwield/plan-store";
import { test } from "node:test";
import { strictEqual, deepStrictEqual, ok } from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { createOwnerWorkspaceApp } from "./server.ts";
async function tree(root: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
        const path = join(root, entry.name);
        if (entry.isDirectory()) {
            result[`${entry.name}/`] = "directory";
            for (const [name, bytes] of Object.entries(await tree(path))) result[`${entry.name}/${name}`] = bytes;
        } else if (entry.isSymbolicLink()) result[entry.name] = `symlink:${await readlink(path)}`;
        else result[entry.name] = (await readFile(path)).toString("base64");
    }
    return result;
}

async function workspace(root: string) {
    const dir = await mkdtemp(join(tmpdir(), "workspace-passive-"));
    const store = openOwnerCoordinationStore({ dbPath: join(dir, "owner.sqlite3") });
    const project = store.projects.register({ root, displayName: "Compass Project" });
    const pairing = store.createPairingRequest({ codeFactory: () => "READ12", proofFactory: () => "proof" });
    store.approvePairingRequest(pairing.code);
    const claimed = store.claimPairingRequest(pairing.proof, {
        credentialFactory: () => "reader",
        csrfFactory: () => "csrf",
    });
    const app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: "http://127.0.0.1:8787", store });
    return {
        app,
        store,
        project,
        async get(path: string, expectedStatus = 200) {
            const response = await app.handler()(
                new Request(`http://127.0.0.1:8787${path}`, {
                    headers: { cookie: `rw_owner_device=${claimed.credential}; rw_owner_csrf=csrf` },
                }),
            );
            strictEqual(
                response.status,
                expectedStatus,
                `${path}: ${response.status} ${response.status === expectedStatus ? "" : await response.clone().text()}`,
            );
            return response;
        },
        async close() {
            await app.close();
            store.close();
            await rm(dir, { recursive: true, force: true });
        },
    };
}

interface ProjectBoardColumn {
    cards: { planId: string }[];
}

interface ProjectBoardResponse {
    readOnly: boolean;
    board: { columns: ProjectBoardColumn[] };
}

test("empty and moved Projects resolve by ID without changing files during reads", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "passive-move-"));
    const root = join(dir, "checkout"),
        moved = join(dir, "moved");
    await mkdir(root);
    const owner = await workspace(root);
    t.after(async () => {
        await owner.close();
        await rm(dir, { recursive: true, force: true });
    });
    const project = await projects.open(root);
    const base = `/api/owner/projects/${owner.project.projectId}/plans`;
    const snapshot = async () => [await tree(root), await tree(project.path)];
    const empty = await snapshot();
    const blank: ProjectBoardResponse = await (await owner.get(base)).json();
    strictEqual(blank.readOnly, true);
    deepStrictEqual(
        blank.board.columns.flatMap((column) => column.cards),
        [],
    );
    deepStrictEqual(await snapshot(), empty);
    const { plans, workRecords } = openPlanStore(project);
    const plan = await plans.write({ name: "proposal", body: "# Registered proposal" });
    const record = await workRecords.write({ name: "decision", body: "# Decision", planIds: [plan.id] });
    const before: ProjectBoardResponse = await (await owner.get(base)).json();
    deepStrictEqual(
        before.board.columns.flatMap((column) => column.cards.map((card) => card.planId)),
        [plan.id],
    );
    await rename(root, moved);
    await owner.get(base, 404);
    owner.store.projects.relink({ projectId: project.id, newRoot: moved });
    deepStrictEqual(await (await owner.get(base)).json(), before);
    const reopened = await projects.open(moved);
    strictEqual(reopened.id, project.id);
    strictEqual((await openPlanStore(reopened).workRecords.get(record.id)).body, record.body);
    owner.store.projects.setStatus(project.id, "inactive");
    await owner.get(base, 404);
    owner.store.projects.setStatus(project.id, "active");
    deepStrictEqual(await (await owner.get(base)).json(), before);
});

test("Board, detail, progress, sidebar and search read current saved work without changing either folder", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "passive-read-"));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "ordinary", body: "# Registered compass" });
    const writer = await plans.lock(draft.id, "implementation");
    await plans.approve(draft.id, approvalHash(draft.body), writer);
    await plans.advance(writer, { type: "set_status", status: "ready_for_work" });
    await plans.start(writer, undefined, { mode: "non_git_in_place" });
    await plans.advance(writer, { type: "progress", description: "Finished implementation" });
    await plans.advance(writer, { type: "implement" });
    await plans.unlock(writer);
    await mkdir(join(root, "docs/plans"), { recursive: true });
    await writeFile(join(root, "docs/plans/ordinary.md"), "# Obsolete compass");
    const owner = await workspace(root);
    t.after(async () => {
        await owner.close();
        await rm(root, { recursive: true, force: true });
    });
    const base = `/api/owner/projects/${project.id}/plans`;
    for (const title of ["Registered compass", "Updated compass"]) {
        if (title.startsWith("Updated"))
            await writeFile(join(project.path, "plans", "ordinary", "body.md"), "# " + title);
        const before = await tree(project.path),
            checkout = await tree(root);
        const detail = await (await owner.get(base + "/" + draft.id)).json();
        strictEqual(detail.plan.status, "implemented");
        strictEqual(detail.plan.markdown, "# " + title);
        const board = await (await owner.get(base)).json();
        ok(JSON.stringify(board).includes(title));
        await owner.get("/api/owner/dashboard");
        await owner.get("/api/owner/sidebar");
        await owner.app.workspaceSearch.refresh();
        const found = await (await owner.get("/api/owner/search?q=compass")).json();
        strictEqual(found.results.length, 1);
        strictEqual(found.results[0].title, title);
        const progress = await (await owner.get(base + "/" + draft.id + "/progress")).json();
        strictEqual(progress.plan.status, "implemented");
        deepStrictEqual(await tree(project.path), before);
        deepStrictEqual(await tree(root), checkout);
    }
});
