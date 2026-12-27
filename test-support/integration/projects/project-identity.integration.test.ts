import { test } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { ProjectChoiceRequiredError, projects } from "@runwield/projects";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import { openPlanStore } from "@runwield/plan-store";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";

const fixture = defineCommittedGitFixture();

test("a concurrent selection in a different client cannot silently redirect a Project choice", async () => {
    const [one, two, clone] = await Promise.all([fixture.checkout(), fixture.checkout(), fixture.checkout()]);
    try {
        const uri = "https://example.org/" + crypto.randomUUID() + ".git";
        for (const root of [one, two]) await projects.open(root);
        for (const root of [one, two, clone]) await git(root, ["remote", "add", "origin", uri]);
        const a = await projects.open(one);
        const b = await projects.open(two);
        const expectedMatches = [a.id, b.id];
        await rejects(projects.open(clone), ProjectChoiceRequiredError);
        const plan = await openPlanStore(a).plans.write({ name: "A", body: "first" });
        await openPlanStore(b).plans.write({ name: "B", body: "second" });
        await projects.open(clone, { choice: a.id, expectedMatches });
        await rejects(projects.open(clone, { choice: b.id, expectedMatches }), /different Project identity/);
        await rejects(projects.open(clone, { choice: "new", expectedMatches }), /different Project identity/);
        const reopened = await projects.open(clone);
        equal(reopened.id, a.id);
        deepEqual(
            (await openPlanStore(reopened).plans.list()).map((entry) => entry.id),
            [plan.id],
        );
    } finally {
        await Promise.all([one, two, clone].map((root) => rm(root, { recursive: true, force: true })));
    }
});

test("losing a marker after a move without a Git URI preserves the original Project", async () => {
    const root = await mkdtemp(join(getHomeDir(), "local-project-"));
    const initial = await projects.open(root);
    const plan = await openPlanStore(initial).plans.write({ name: "draft", body: "keep this" });
    equal(getRunWieldSessionDir(root), join(initial.path, "sessions"));
    await rm(join(root, ".wld", "project.json"));
    equal((await projects.open(root)).id, initial.id);
    await rm(join(root, ".wld", "project.json"));
    const moved = root + "-moved";
    await rename(root, moved);
    equal(projects.inspect(moved), undefined);
    await rejects(readFile(join(moved, ".wld", "project.json")), { code: "ENOENT" });
    const next = await projects.open(moved);
    equal(initial.id === next.id, false);
    equal(getRunWieldSessionDir(moved), join(next.path, "sessions"));
    deepEqual(await openPlanStore(next).plans.list(), []);
    equal((await openPlanStore(initial).plans.get(plan.id)).body, plan.body);
});
