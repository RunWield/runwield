import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { captureWorktreeTree } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { finishPlanPublication, publishValidatedPlan } from "@runwield/workflow/publication";
import { git } from "../../git-test-fixture.ts";
import { runtimeSourceArgs } from "../../runtime-source-args.ts";
import { hostFixture } from "./testing/validation-host-fixture.ts";

async function publicationFixture(t: TestContext) {
    const fixture = await hostFixture({ autoMerge: true });
    t.after(() => fixture.dispose());
    const { plans } = fixture.store;
    const writer = await plans.lock(fixture.planId, "review");
    try {
        await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
        await plans.advance(writer, { type: "set_status", status: "reviewed" });
    } finally {
        await plans.unlock(writer);
    }
    return fixture;
}

async function deliveryProcess(root: string, id: string, mode: "local" | "remote", action: "effect" | "finish") {
    const script = fileURLToPath(new URL("./testing/saved-publication-process.ts", import.meta.url));
    const outcome = await captureForegroundProcess(process.execPath, {
        cwd: root,
        args: runtimeSourceArgs(["run", script, root, id, mode, action]),
    });
    assert.equal(outcome.code, 0, new TextDecoder().decode(outcome.stderr));
    const stdout = new TextDecoder().decode(outcome.stdout);
    const result = stdout.split("\n").find((line) => line.startsWith("PUBLICATION="));
    assert.ok(result, stdout);
    const receipt: { commit: string } = JSON.parse(result.slice("PUBLICATION=".length));
    return receipt.commit;
}

for (const mode of ["local", "remote"] as const) {
    test(`${mode} publication reconciles a completed ref update after its original process exits`, async (t) => {
        const { root, project, planId, attemptId } = await publicationFixture(t);
        const remote = await mkdtemp(join(tmpdir(), "runwield-publication-remote-"));
        t.after(() => rm(remote, { recursive: true, force: true }));
        const before = await git(root, ["rev-parse", "main"]);
        if (mode === "remote") {
            await git(root, ["clone", "--bare", ".", remote]);
            await git(root, ["remote", "add", "origin", remote]);
            await writeFile(join(root, "implementation.ts"), "unrelated unstaged work\n");
        }

        const delivered = await deliveryProcess(root, planId, mode, "effect");
        assert.notEqual(delivered, before);
        const { plans } = openPlanStore(project);
        const waiting = await plans.get(planId);
        assert.equal(waiting.state.status, "reviewed");
        assert.equal(waiting.state.publication.status, "pending");
        const writer = await plans.lock(planId, "early verification");
        try {
            await assert.rejects(
                finishPlanPublication(project, writer, attemptId, approvalHash(waiting.body)),
                /Confirm publication/,
            );
        } finally {
            await plans.unlock(writer);
        }
        assert.equal(await deliveryProcess(root, planId, mode, "finish"), delivered);
        const branch = await git(mode === "remote" ? remote : root, ["rev-parse", "main"]);
        assert.equal(branch, delivered);
        assert.equal((await plans.get(planId)).state.status, "verified");
        if (mode === "remote") {
            assert.equal(await git(root, ["rev-parse", "main"]), before);
            assert.equal(await readFile(join(root, "implementation.ts"), "utf8"), "unrelated unstaged work\n");
        }
    });
}

test("local publication keeps a dirty target and staged candidate available for retry", async (t) => {
    const { root, cwd, project, planId, attemptId, store } = await publicationFixture(t);
    const { plans } = store;
    const plan = await plans.get(planId);
    const writer = await plans.lock(planId, "publication");
    const expectedTree = await captureWorktreeTree(cwd);
    const approval = approvalHash(plan.body);
    const original = await git(root, ["rev-parse", "main"]);
    await writeFile(join(root, "implementation.ts"), "dirty checkout\n");
    await assert.rejects(
        publishValidatedPlan(project, writer, attemptId, approval, { expectedTree }),
        /landing checkout.*local edits/i,
    );
    assert.equal(await git(root, ["rev-parse", "main"]), original);
    assert.equal(await readFile(join(root, "implementation.ts"), "utf8"), "dirty checkout\n");
    assert.equal(await readFile(join(cwd, "implementation.ts"), "utf8"), "export const value = 1; // implemented\n");
    assert.equal((await plans.get(planId)).state.publication.status, "failed");
    await git(root, ["restore", "implementation.ts"]);
    await publishValidatedPlan(project, writer, attemptId, approval, { expectedTree });
    const verified = await finishPlanPublication(project, writer, attemptId, approval);
    assert.equal(verified.state.status, "verified");
    assert.equal(await git(root, ["show", "main:implementation.ts"]), "export const value = 1; // implemented");
    await plans.unlock(writer);
});
