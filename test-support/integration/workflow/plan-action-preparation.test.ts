import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { importCanonicalPlanFixture, withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import { test } from "node:test";
import { deepStrictEqual, rejects, strictEqual } from "node:assert/strict";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getRunWieldRuntimeDir } from "@runwield/project-runtime/legacy-paths";
import { getPlanRevisionForText } from "@runwield/plans/format";

import { resolveSavedPlan } from "@runwield/plans/checkout-plan-resolution";
import { defineCommittedGitFixture } from "../../git-test-fixture.ts";
import { enterProjectRuntime, resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { executePlanAction } from "@runwield/workflow/plan-actions";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";

const planId = "83468a46-d34e-4e3d-af27-c4924dc4ab88";
const body = "# Original Plan\n\nKeep this body. Résumé 世界 🧭\n";
const markdown = `---\nplanId: ${planId}\nclassification: PLANNED_CHANGE\nstatus: draft\ncreatedAt: "2020-01-01T00:00:00.000Z"\nexecutionReport: Original workflow evidence\n---\n${body}`;
const fixture = defineCommittedGitFixture({ "docs/plans/demo.md": markdown });

async function seedLegacyRuntime(root: string) {
    const directory = join(getRunWieldRuntimeDir(root), "debug");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "legacy.txt"), "Retain legacy evidence\n");
}

for (const legacy of [false, true]) {
    test(`unavailable action evidence grants no authorization and does not prepare runtime (legacy: ${legacy})`, async () => {
        const root = await fixture.checkout();
        try {
            if (legacy) await seedLegacyRuntime(root);
            const marker = resolveProjectRuntimeLayout(root).primary.layoutMarkerPath;
            deepStrictEqual(
                await loadPlanActionEvidence(root, planId),
                legacy
                    ? {
                          kind: "recovery_required",
                          message: "Workflow details pending. Load this Plan to prepare its workflow.",
                          entryIds: [],
                      }
                    : { kind: "invalid_action", message: "Plan not found." },
            );
            await rejects(stat(marker), { code: "ENOENT" });
            strictEqual(await readFile(join(root, "docs/plans/demo.md"), "utf8"), markdown);
            if (legacy) {
                strictEqual(
                    await readFile(join(getRunWieldRuntimeDir(root), "debug/legacy.txt"), "utf8"),
                    "Retain legacy evidence\n",
                );
                const prepared = await enterProjectRuntime(root);
                strictEqual((await stat(prepared.primary.layoutMarkerPath)).isFile(), true);
                strictEqual(
                    await readFile(join(prepared.primary.debugRoot, "legacy.txt"), "utf8"),
                    "Retain legacy evidence\n",
                );
                strictEqual(await readFile(join(root, "docs/plans/demo.md"), "utf8"), markdown);
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
}

test("lifecycle action prepares before checking revisions, then preserves the body and original age", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await seedLegacyRuntime(root);
            const request = {
                planId,
                expectedRevision: "stale",
                expectedStatus: "draft",
                expectedWorktree: { kind: "none" as const },
                action: "put_on_hold" as const,
                holdReason: "Wait for owner input",
            };
            const stale = await executePlanAction(root, request);
            strictEqual(stale.kind, "refresh_required");
            const prepared = await checkoutPlanDocuments.open(root).load("demo");
            strictEqual(prepared?.readAvailability?.kind, "ready");
            strictEqual(prepared?.attrs.executionReport, "Original workflow evidence");
            strictEqual(await readFile(join(root, "docs/plans/demo.md"), "utf8"), markdown);
            const changed = await executePlanAction(root, {
                ...request,
                expectedRevision: await getPlanRevisionForText(markdown),
            });
            strictEqual(changed.kind, "success");
            const held = await checkoutPlanDocuments.open(root).load("demo");
            strictEqual(held?.attrs.status, "on_hold");
            strictEqual(held?.attrs.createdAt, "2020-01-01T00:00:00.000Z");
            strictEqual(held?.body, body);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

for (const argument of ["demo", planId]) {
    test(`saved load leaves controller and runtime evidence untouched (${argument})`, async () => {
        const root = await realpath(await fixture.checkout());
        try {
            const path = join(root, "docs/plans/demo.md");
            strictEqual((await importCanonicalPlanFixture(root, path)).kind, "committed");
            await seedLegacyRuntime(root);
            const directory = join(getRunWieldRuntimeDir(root), "debug");
            await rm(path);
            const selected = await resolveSavedPlan(root, argument);
            strictEqual(selected.plan.attrs.planId, planId);
            strictEqual(selected.plan.body, body);
            strictEqual(selected.plan.attrs.createdAt, "2020-01-01T00:00:00.000Z");
            strictEqual(await readFile(join(directory, "legacy.txt"), "utf8"), "Retain legacy evidence\n");
            await rejects(stat(path), { code: "ENOENT" });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
}

test("blocked runtime preparation returns an action result without changing authority evidence", async () => {
    const root = await fixture.checkout();
    try {
        const layout = await enterProjectRuntime(root);
        const directory = layout.primary.deliveryEvidenceRoot;
        await mkdir(directory, { recursive: true });
        const receipt = join(directory, "unadopted.json");
        await writeFile(receipt, "Retain existing evidence\n");
        await writeFile(layout.primary.layoutMarkerPath, "{invalid");
        const result = await executePlanAction(root, {
            planId,
            expectedRevision: await getPlanRevisionForText(markdown),
            expectedStatus: "draft",
            expectedWorktree: { kind: "none" },
            action: "put_on_hold",
        });
        strictEqual(result.kind, "invalid_action");
        strictEqual(await readFile(join(root, "docs/plans/demo.md"), "utf8"), markdown);
        strictEqual(await readFile(receipt, "utf8"), "Retain existing evidence\n");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
