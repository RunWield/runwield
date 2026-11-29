import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    operationDigest,
    retainPlanReviewOperationResult,
    runReceiptedOperation,
} from "@runwield/plans/operation-receipts";
import { getPlanRevisionForText, injectFrontMatter, planDocumentMarkdown } from "@runwield/plans/format";
import { packageFixture } from "../shared/testing/plan-package-fixture.ts";
import { loadPlan } from "../shared/testing/plan-query-fixture.ts";
import { seedPlan } from "../shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../shared/testing/retained-plan-fixture.ts";
import { resumeRetainedReviewWrite } from "./review.ts";

for (const change of ["proven review write", "foreign edit"] as const) {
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
                const source = await loadPlan(fixture.root, name);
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
                const observed =
                    change === "proven review write" ? after : source.markdown.replace("Original", "Outside editing");
                await writeFile(source.path, observed);
                const retry = () =>
                    runReceiptedOperation(directory, operationId, digest, planId, async () => {
                        const applied = await resumeRetainedReviewWrite(fixture.root, {
                            cwd: fixture.root,
                            planName: name,
                            planPath: source.path,
                            planWithFrontMatter: source.markdown,
                            planRevision: source.revision,
                            originalAttrs: source.attrs,
                        });
                        deepEqual(applied, result);
                        return { revision };
                    });
                if (change === "proven review write") equal((await retry()).status, "completed");
                else await rejects(retry(), /Current edits were preserved/);
                equal(await readFile(source.path, "utf8"), observed);
            });
        } finally {
            await Promise.all([fixture.cleanup(), rm(directory, { recursive: true, force: true })]);
        }
    });
}
