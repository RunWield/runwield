import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import type { AttachedReadResult } from "@runwield/connect";
import type { AttachedJsonObject } from "@runwield/workflow/attached-operations";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { EVIDENCE, readRecordBytes, runOperation, submitReview, withProject } from "./attached-test-fixture.ts";
import { attachedValidationFixture } from "./validation-test-fixture.ts";
import { toDelivery } from "./delivery-test-fixture.ts";

test("Attached Plan reads page the saved body and reject stale actions and changed documents", async () => {
    await withProject(async (root) => {
        const workflow = await submitReview(root);
        const planId = workflow.plan!.planId;
        const { plans } = openPlanStore(await projects.open(root));
        const body = "# Saved Plan\n\n世界 café 🛠\n".repeat(20);
        await plans.write({ id: planId, body });
        const envelope = {
            workflowId: workflow.workflowId,
            actionId: workflow.review!.actionId,
            evidence: EVIDENCE,
            resource: "body.md",
        };
        const first = await runOperation("read_plan", root, { ...envelope, maxBytes: 31 });
        assert(first.ok && "documentRevision" in first && first.planRevision);
        let text = first.content;
        let page = first;
        while (page.truncated) {
            const next: AttachedReadResult = await runOperation("read_plan", root, {
                ...envelope,
                maxBytes: 31,
                offsetBytes: page.nextOffsetBytes,
                documentRevision: first.documentRevision,
            });
            assert(next.ok && "documentRevision" in next);
            text += next.content;
            page = next;
        }
        assert.equal(text, body);
        const before = await readRecordBytes(root, workflow.workflowId);
        const invalidInputs: AttachedJsonObject[] = [
            { actionId: "stale-action" },
            { resource: "../private.md" },
            { offsetBytes: 15 },
        ];
        for (const invalid of invalidInputs) {
            const denied = await runOperation("read_plan", root, { ...envelope, ...invalid });
            assert(!denied.ok);
        }
        await plans.write({ id: planId, body: "# Newer content" });
        const stale = await runOperation("read_plan", root, {
            ...envelope,
            offsetBytes: first.nextOffsetBytes,
            documentRevision: first.documentRevision,
        });
        assert(!stale.ok);
        assert.equal(stale.rejection.code, "revision_conflict");
        assert.equal(await readRecordBytes(root, workflow.workflowId), before);
    });
});

test("a restricted host can read saved Plan and Work Record bodies through MCP", async () => {
    await withProject((root) =>
        withProject(async (other) => {
            const workflow = await submitReview(root);
            const project = await projects.open(root);
            const { plans, workRecords } = openPlanStore(project);
            const plan = await plans.write({
                id: workflow.plan!.planId,
                body: "# Canonical home Plan\n\nAdd the toggle.",
            });
            const record = await workRecords.write({
                name: "current",
                body: "# Canonical evidence",
                planIds: [plan.id],
            });
            const archived = await workRecords.write({ name: "historical", body: "# Canonical evidence" });
            await workRecords.archive(archived.id);
            const foreign = await openPlanStore(await projects.open(other)).workRecords.write({
                name: "unrelated",
                body: "# Canonical evidence",
            });
            const config = {
                root,
                workflowId: workflow.workflowId,
                actionId: workflow.review!.actionId,
                planPath: join(project.path, "plans", plan.name, "body.md"),
                recordPath: join(project.path, "work-records", record.name, "body.md"),
                recordId: record.id,
                archivedId: archived.id,
                foreignId: foreign.id,
                restrict: process.platform === "darwin",
            };
            const fixture = fileURLToPath(new URL("./document-host-fixture.ts", import.meta.url));
            const args = [fixture, "host", JSON.stringify(config)];
            const profile = `(version 1)(allow default)(deny file-read* (subpath ${JSON.stringify(await realpath(project.path))}))`;
            const before = await readRecordBytes(root, workflow.workflowId);
            for (let reconnect = 0; reconnect < 2; reconnect++) {
                const core = spawn(process.execPath, [fixture, "core", JSON.stringify(config)], {
                    cwd: root,
                    stdio: "pipe",
                });
                const host = config.restrict
                    ? spawn("/usr/bin/sandbox-exec", ["-p", profile, process.execPath, ...args], { stdio: "pipe" })
                    : spawn(process.execPath, args, { stdio: "pipe" });
                let stderr = "";
                for (const child of [core, host]) {
                    child.stderr.on("data", (data) => {
                        stderr += String(data);
                    });
                    child.stdin.on("error", () => {});
                }
                core.stdout.pipe(host.stdin);
                host.stdout.pipe(core.stdin);
                const timeout = setTimeout(() => {
                    host.kill();
                    core.kill();
                }, 15000);
                try {
                    const exit = await new Promise<number | null>((resolve) => host.once("exit", resolve));
                    assert.equal(exit, 0, stderr);
                    assert.match(stderr, /DOCUMENT_HOST_OK/);
                } finally {
                    clearTimeout(timeout);
                    host.kill();
                    core.kill();
                }
            }
            assert.equal(await readRecordBytes(root, workflow.workflowId), before);
            assert.deepEqual(await plans.get(plan.id), plan);
            assert.deepEqual(await workRecords.get(record.id), record);
        }),
    );
});

test("a Recorder can read archived Work Records without advancing delivery", async () => {
    const fixture = await attachedValidationFixture({ attrs: { humanReviewMode: "none" } });
    try {
        const { workRecords } = openPlanStore(await projects.open(fixture.root));
        const record = await workRecords.write({ name: "old", body: "# Earlier evidence" });
        await workRecords.archive(record.id);
        const result = await toDelivery(fixture);
        const action = result.workflow.nextAction;
        assert.equal(action.kind, "recorder");
        const before = await readRecordBytes(fixture.root, fixture.workflowId);
        const read = await runOperation("work_record_read", fixture.root, {
            workflowId: fixture.workflowId,
            actionId: action.actionId,
            evidence: EVIDENCE,
            recordId: record.id,
        });
        assert(read.ok && "documentRevision" in read);
        assert.equal(read.accessMode, "all");
        assert.equal(read.content, record.body);
        assert.equal(await readRecordBytes(fixture.root, fixture.workflowId), before);
    } finally {
        await fixture.close();
    }
});
