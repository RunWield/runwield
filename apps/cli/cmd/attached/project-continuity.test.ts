import { test } from "node:test";
import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import { git } from "../../../../test-support/git-test-fixture.ts";
import {
    activateInput,
    pendingTriage,
    readRecordBytes,
    runOperation,
    spawnAttachedCli,
    submitReview,
    triageReportInput,
    withProject,
} from "./attached-test-fixture.ts";

test("a matching Git URI finds saved Attached workflows after the former checkout disappears", async () => {
    await withProject((root) =>
        withProject(async (clone) => {
            const uri = "https://example.invalid/project.git";
            await git(root, ["remote", "add", "origin", uri]);
            await git(clone, ["remote", "add", "origin", uri]);
            const workflow = await submitReview(root);
            const saved = await projects.open(root);
            const moved = `${root}-unavailable`;
            await rename(root, moved);
            try {
                const status = await spawnAttachedCli("status", clone, { workflowId: workflow.workflowId });
                assert.equal(status.code, 0, status.stderr);
                assert(status.result.ok, JSON.stringify(status.result));
                assert(!status.result.workflow.recovery);
                assert.equal(status.result.workflow.plan?.planId, workflow.plan?.planId);
                const opened = await projects.open(clone);
                assert.equal(opened.id, saved.id);
                const { plans } = openPlanStore(opened);
                assert.equal((await plans.get(workflow.plan!.planId)).name, "dark-mode-toggle");
                assert.equal((await plans.list()).length, 1);
            } finally {
                await rename(moved, root);
            }
        }),
    );
});

test("a different Project cannot advance the workflow even at its former checkout", async () => {
    await withProject((root) =>
        withProject(async (other) => {
            const triage = pendingTriage(await runOperation("activate", root, activateInput()));
            const saved = await projects.open(root);
            await git(other, ["remote", "add", "origin", "https://example.invalid/other.git"]);
            const displaced = `${root}-former`;
            const bytes = await readRecordBytes(root, triage.workflowId);
            await rename(root, displaced);
            await rename(other, root);
            try {
                const result = await runOperation("triage_report", root, triageReportInput(triage));
                assert(!result.ok);
                assert.equal(result.rejection.code, "project_moved");
                assert.notEqual((await projects.open(root)).id, saved.id);
                assert.equal(await readRecordBytes(displaced, triage.workflowId), bytes);
            } finally {
                await rename(root, other);
                await rename(displaced, root);
            }
        }),
    );
});

test("fresh-process retry preserves the original receipt after relocating the same Project", async () => {
    await withProject(async (root) => {
        const activation = await runOperation("activate", root, activateInput());
        const triage = pendingTriage(activation);
        const input = triageReportInput(triage);
        const accepted = await spawnAttachedCli("triage_report", root, input);
        assert(accepted.result.ok);
        const bytes = await readRecordBytes(root, triage.workflowId);
        const moved = `${root}-moved`;
        await rename(root, moved);
        try {
            const replay = await spawnAttachedCli("triage_report", moved, input);
            assert.deepEqual(replay.result, accepted.result);
            assert.equal(await readRecordBytes(moved, triage.workflowId), bytes);
        } finally {
            await rename(moved, root);
        }
    });
});
