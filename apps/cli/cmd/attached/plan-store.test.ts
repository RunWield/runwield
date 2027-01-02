import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyAttachedReviewDecision, openAttachedReviewRound, readAttachedAction } from "@runwield/connect";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { AttachedJsonObject, AttachedLifecycleOperationName } from "@runwield/workflow/attached-operations";

import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";
import { approveSemantic } from "./delivery-test-fixture.ts";
import { attachedValidationFixture } from "./validation-test-fixture.ts";
import { writeFile } from "node:fs/promises";
import { runOperation } from "./attached-test-fixture.ts";

const evidence = { host: "claude-code", hostVersion: "2.1.303", adapterVersion: "0.2.0", adapterContract: 1 };

test("Attached planning and browser approval use the saved Plan and its stable ID", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-connect-store-"));
    const run = (name: AttachedLifecycleOperationName, input: AttachedJsonObject) =>
        runOperation(name, root, { evidence, ...input });
    try {
        const activation = await run("activate", {
            operationId: "activate",
            payload: { requestText: "Add a dark mode toggle", hostRequestId: "request" },
        });
        assert(activation.ok && "workflow" in activation, JSON.stringify(activation));
        const { workflowId, nextAction: triage } = activation.workflow;
        assert.equal(triage.kind, "triage");
        const advance = (
            name: AttachedLifecycleOperationName,
            expectedRevision: number,
            payload: AttachedJsonObject,
            operationId = name,
        ) => run(name, { workflowId, operationId, expectedRevision, payload });
        const routed = await advance("triage_report", activation.workflow.revision, {
            actionId: triage.actionId,
            outcome: {
                routingIntent: "PLANNED_CHANGE",
                workKind: "FEATURE",
                complexity: "LOW",
                summary: "Add a theme",
            },
        });
        assert(routed.ok && "workflow" in routed, JSON.stringify(routed));
        const planner = routed.workflow.nextAction;
        assert.equal(planner.kind, "plan");
        const started = await advance("start_planning", routed.workflow.revision, { actionId: planner.actionId });
        assert(started.ok && "workflow" in started, JSON.stringify(started));
        const body = "# Dark mode\n\nAdd a toggle.";
        const written = await advance("write_plan", started.workflow.revision, {
            actionId: planner.actionId,
            name: "dark",
            mode: "review",
            body: body,
        });
        assert(written.ok && "workflow" in written, JSON.stringify(written));
        const planId = written.workflow.plan?.planId;
        assert(planId);
        const { plans } = openPlanStore(await projects.open(root));
        assert.equal((await plans.get(planId)).body, body);
        const opened = await openAttachedReviewRound(root, workflowId);
        assert.equal(opened.kind, "opened");
        assert.equal(opened.basis.planPath, `plan:${planId}`);
        const writer = await plans.lock(planId, "another client");
        try {
            await assert.rejects(
                applyAttachedReviewDecision(root, workflowId, opened.basis, {
                    approved: true,
                    approvalAction: "run",
                }),
                /in use/,
            );
        } finally {
            await plans.unlock(writer);
        }
        const refreshed = await openAttachedReviewRound(root, workflowId);
        assert.equal(refreshed.kind, "opened");
        await applyAttachedReviewDecision(root, workflowId, refreshed.basis, { approved: true, approvalAction: "run" });
        const approved = await plans.get(planId);
        assert.equal(approved.state.status, "ready_for_work");
        assert.equal(approved.state.approvedHash, opened.basis.displayedVersion.documentRevision);
        assert.equal((await plans.list()).length, 1);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

interface RankedRecords {
    accessMode: "all" | "current";
    records: {
        recordId: string;
        name: string;
        summary: string;
        completionMode?: string;
        planIds: string[];
        archived: boolean;
        supersededBy?: string;
        createdAt: string;
    }[];
    staleRecordIds: string[];
}

for (const host of [evidence, { ...evidence, host: "codex", hostVersion: "0.164.0-alpha.11.1" }]) {
    test(`CORE-WR-5: ${host.host} pages ranked Work Records within the current role's access`, async () => {
        const fixture = await attachedValidationFixture({ nonGit: true, attrs: { humanReviewMode: "none" } }, host);
        try {
            const { workRecords } = openPlanStore(await projects.open(fixture.root));
            const query = "pomegranate";
            const prior = await workRecords.write({
                name: "earlier",
                body: "Mentions a pomegranate among several other items.",
            });
            const summary = "A pomegranate — ripe and ready.\n\nA second paragraph with café notes.";
            const best = await workRecords.write({
                name: "z-first",
                body: `# Pomegranate\n\n## Summary\n${summary}\n\n## Notes\nExcluded notes.`,
                completionMode: "verified",
                planIds: [fixture.planId],
                proposals: [{ recordId: prior.id, reason: "Replaced" }],
            });
            await workRecords.decide(best.id, prior.id, "confirm");
            const current = await workRecords.write({
                name: "a-active",
                body: "A pomegranate grows in a garden somewhere.",
            });
            await workRecords.archive(best.id);
            await writeFile(join(fixture.cwd, "marker"), "pass");
            const validation = await fixture.call("start_validation", await fixture.status());
            assert(validation.ok && validation.workflow.nextAction.kind === "validation", JSON.stringify(validation));
            const read = (actionId: string, offsetBytes = 0, documentRevision?: string) =>
                readAttachedAction({
                    evidence: host,
                    projectRoot: fixture.root,
                    workflowId: fixture.workflowId,
                    actionId,
                    content: "work_record_search",
                    query,
                    maxBytes: 113,
                    offsetBytes,
                    documentRevision,
                });
            const collect = async (actionId: string): Promise<RankedRecords> => {
                let page = await read(actionId);
                assert(page.ok && "documentRevision" in page, JSON.stringify(page));
                assert(page.truncated);
                const revision = page.documentRevision;
                let text = page.content;
                while (page.truncated) {
                    page = await read(actionId, page.nextOffsetBytes, revision);
                    assert(page.ok && "documentRevision" in page, JSON.stringify(page));
                    assert.equal(page.documentRevision, revision);
                    text += page.content;
                }
                return JSON.parse(text);
            };
            const currentResults = await collect(validation.workflow.nextAction.actionId);
            assert.equal(currentResults.accessMode, "current");
            assert.deepEqual(
                currentResults.records.map(({ recordId }) => recordId),
                [current.id],
            );
            const reviewed = await approveSemantic(fixture, validation.workflow);
            assert(reviewed.ok && reviewed.workflow.nextAction.kind === "recorder", JSON.stringify(reviewed));
            const recorderId = reviewed.workflow.nextAction.actionId;
            const all = await collect(recorderId);
            assert.equal(all.accessMode, "all");
            assert.deepEqual(all.staleRecordIds, []);
            assert.equal(all.records[0].recordId, best.id);
            assert.deepEqual(all.records[0], {
                recordId: best.id,
                name: best.name,
                summary,
                completionMode: "verified",
                planIds: [fixture.planId],
                archived: true,
                createdAt: best.createdAt,
            });
            assert.equal(all.records.find(({ recordId }) => recordId === prior.id)?.supersededBy, best.id);
            const bin = join(fixture.root, "empty-bin");
            await mkdir(bin);
            await withProcessGlobalTestLock(async () => {
                const previous = process.env.PATH;
                process.env.PATH = bin;
                try {
                    const failure = await read(recorderId);
                    assert(!failure.ok, JSON.stringify(failure));
                    assert.match(failure.rejection.message, /requires mnemoteca/);
                } finally {
                    if (previous === undefined) delete process.env.PATH;
                    else process.env.PATH = previous;
                }
            });
        } finally {
            await fixture.close();
        }
    });
}
