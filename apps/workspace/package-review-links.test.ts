import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { createReviewWorkspaceApp } from "@runwield/browser-review/server/review-server";
import { test } from "node:test";
import { equal, match } from "node:assert/strict";
import { join } from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

test("Sequence review permits file links from displayed Plans and refuses unrelated Plan IDs", async () => {
    const root = await mkdtemp(join(tmpdir(), "sequence-links-"));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const sequence = await plans.write({ name: "release", body: "# Release", type: "sequence" });
    const child = await plans.write({ name: "child", body: "Read [source](../notes.md).", parentId: sequence.id });
    const unrelated = await plans.write({ name: "private", body: "# Private" });
    await mkdir(join(root, "docs", "nested"), { recursive: true });
    await writeFile(join(root, "docs", "notes.md"), "# Release notes");
    const app = createReviewWorkspaceApp({
        cwd: root,
        token: "review-token",
        reviewType: "plan",
        reviewPayload: { planId: sequence.id, sequenceDocuments: [{ planId: child.id }] },
    });
    try {
        const request = (planId: string) =>
            new Request(
                `http://localhost/api/file-content?token=review-token&planId=${planId}&path=../notes.md&base=docs/nested`,
            );
        const response = await app.handler()(request(child.id));
        equal(response.status, 200);
        match(await response.text(), /Release notes/);
        equal((await app.handler()(request(unrelated.id))).status, 403);
    } finally {
        await app.cleanup();
        await rm(root, { recursive: true, force: true });
        await rm(project.path, { recursive: true, force: true });
    }
});
