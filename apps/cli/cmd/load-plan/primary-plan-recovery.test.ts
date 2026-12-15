import { test } from "node:test";
import { equal, rejects } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { packageFixture } from "../../../../test-support/integration/plans/testing/plan-package-fixture.ts";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { importPlans } from "@runwield/plans/plan-import";
import { resolveSavedPlan } from "@runwield/plans/checkout-plan-resolution";

async function savedFixture(status = "implemented") {
    const fixture = await packageFixture();
    const path = join(fixture.root, "docs/plans/active.md");
    const planId = "123e4567-e89b-12d3-a456-426614174000";
    const source = `---\nplanId: ${planId}\nclassification: PLANNED_CHANGE\nstatus: ${status}\n---\n# Saved requirements\n`;
    try {
        await fs.mkdir(join(fixture.root, "docs/plans"), { recursive: true });
        await fs.writeFile(path, source);
        equal((await importPlans(fixture.root, path)).kind, "committed");
        return { ...fixture, path, source, planId };
    } catch (error) {
        await fixture.cleanup();
        throw error;
    }
}

test("load-plan uses the package without recreating a missing primary file or reading execution prose", async () => {
    const fixture = await savedFixture();
    try {
        await git(fixture.root, ["add", "docs/plans/active.md"]);
        await git(fixture.root, ["commit", "-m", "Conflicting execution input"]);
        const execution = join(fixture.root, "execution");
        await git(fixture.root, ["worktree", "add", "-b", "execution", execution]);
        const executionPlan = join(execution, "docs/plans/active.md");
        await fs.writeFile(executionPlan, "# Execution copy\n");
        await fs.unlink(fixture.path);

        const { plan } = await resolveSavedPlan(fixture.root, "active");
        equal(plan.attrs.planId, fixture.planId);
        equal(plan.body, "# Saved requirements\n");
        await rejects(fs.lstat(fixture.path), { code: "ENOENT" });
        equal(await fs.readFile(executionPlan, "utf8"), "# Execution copy\n");
    } finally {
        await fixture.cleanup();
    }
});

test("load-plan leaves a malformed primary file untouched", async () => {
    const fixture = await savedFixture();
    try {
        const malformed = '---\nstatus: "unterminated\n---\n# Broken\n';
        await fs.writeFile(fixture.path, malformed);
        equal((await resolveSavedPlan(fixture.root, "active")).plan.body, "# Saved requirements\n");
        equal(await fs.readFile(fixture.path, "utf8"), malformed);
    } finally {
        await fixture.cleanup();
    }
});

test("load-plan resolves an active package by durable planId", async () => {
    const fixture = await savedFixture();
    try {
        const { plan } = await resolveSavedPlan(fixture.root, fixture.planId);
        equal(plan.planName, "active");
        equal(plan.attrs.planId, fixture.planId);
    } finally {
        await fixture.cleanup();
    }
});

test("load-plan shows the imported status without rewriting its source", async () => {
    const fixture = await savedFixture("ready_for_review");
    try {
        const { plan } = await resolveSavedPlan(fixture.root, "active");
        equal(plan.attrs.status, "implemented");
        equal(await fs.readFile(fixture.path, "utf8"), fixture.source);
    } finally {
        await fixture.cleanup();
    }
});
