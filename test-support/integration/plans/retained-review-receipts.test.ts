import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, open, readFile, readdir, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import {
    operationDigest,
    retainPlanReviewOperationResult,
    runReceiptedOperation,
} from "@runwield/plans/operation-receipts";
import { getPlanRevisionForText, injectFrontMatter, planDocumentMarkdown } from "@runwield/plans/format";
import { packageFixture } from "../../../src/shared/testing/plan-package-fixture.ts";

import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { applySharedPlanReviewDecision } from "@runwield/plans/testing/retained-review";

for (const change of [
    "original review source",
    "proven review write",
    "foreign edit",
    "edit during staged replacement",
] as const) {
    test(`retained review restart preserves ${change}`, async () => {
        const fixture = await packageFixture();
        const directory = await mkdtemp(join(tmpdir(), "retained-review-result-"));
        try {
            await withRetainedPlanFixture(fixture.root, async () => {
                const name = "retained-review";
                const planId = "retained-review-plan";
                await seedPlan(fixture.root, name, "# Original\n", {
                    planId,
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                });
                const source = await checkoutPlanDocuments.open(fixture.root).load(name);
                ok(source);
                const after = planDocumentMarkdown(
                    injectFrontMatter("# Reviewed\n", { ...source.attrs, status: "approved" }),
                );
                const revision = await getPlanRevisionForText(after);
                const operationId = randomUUID();
                const digest = operationDigest(JSON.stringify({ name, decision: "approved" }));
                const result = { approved: true, revision };
                await rejects(
                    runReceiptedOperation(directory, operationId, digest, planId, () => {
                        retainPlanReviewOperationResult(result, {
                            path: source.path,
                            planId,
                            planName: name,
                            beforeRevision: source.revision,
                            afterRevision: revision,
                            markdown: after,
                            controllerRevision: source.controllerRevision,
                            controllerState: {},
                        });
                        return Promise.reject(new Error("Interrupted after staging the retained review."));
                    }),
                    /Interrupted after staging/,
                );
                const outside = source.markdown.replace("Original", "Outside editing");
                const committed = change === "original review source" || change === "proven review write";
                if (change === "proven review write") await writeFile(source.path, after);
                if (change === "foreign edit") await writeFile(source.path, outside);
                const retry = () =>
                    runReceiptedOperation(directory, operationId, digest, planId, async () => {
                        const applied = await applySharedPlanReviewDecision({
                            cwd: fixture.root,
                            planName: name,
                            planPath: source.path,
                            planWithFrontMatter: source.markdown,
                            planRevision: source.revision,
                            originalAttrs: source.attrs,
                            retainedReplay: { required: true, refreshed: false },
                            decision: { approved: true, approvalAction: "later" },
                        });
                        deepEqual(applied, result);
                        return { revision };
                    });
                if (committed) equal((await retry()).status, "completed");
                else if (change === "foreign edit") await rejects(retry(), /Current edits were preserved/);
                else {
                    const probe = await open(source.path);
                    const files: Pick<FileHandle, "sync"> = Object.getPrototypeOf(probe);
                    await probe.close();
                    const sync = files.sync;
                    let edited = false;
                    try {
                        files.sync = async function (this: FileHandle) {
                            const names = await readdir(dirname(source.path));
                            if (
                                !edited &&
                                names.some(
                                    (name) => name.startsWith(`.${basename(source.path)}.`) && name.endsWith(".tmp"),
                                )
                            ) {
                                edited = true;
                                await writeFile(source.path, outside);
                            }
                            await sync.call(this);
                        };
                        await rejects(retry(), /changed before saving/);
                        equal(edited, true);
                    } finally {
                        files.sync = sync;
                    }
                }
                equal(await readFile(source.path, "utf8"), committed ? after : outside);
            });
        } finally {
            await Promise.all([fixture.cleanup(), rm(directory, { recursive: true, force: true })]);
        }
    });
}
