import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";
import type { ChildFeaturePlanDescriptor } from "@runwield/plans/authoring";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { test } from "node:test";
import { equal, deepEqual, rejects } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { checkoutEpicDecomposition } from "@runwield/plans/checkout-epic-decomposition";
import { archivePlan, restoreArchivedPlan } from "@runwield/plans/testing/checkout-archive";

import { create, packageFixture, read } from "../../../src/shared/testing/plan-package-fixture.ts";
import { recoverPlanPackages, type PlanPackageBatchWrite } from "@runwield/plans/package-storage";

const child = (title: string, dependencies: string[] = []): ChildFeaturePlanDescriptor => ({
    title,
    summary: title,
    affectedPaths: ["src/"],
    dependencies,
    content: `# ${title}\n`,
    executionAgent: "engineer",
});

test("canonical family authoring resolves forward dependencies and commits parent readiness with all children", async () => {
    const fixture = await packageFixture();
    try {
        await seedPlan(fixture.root, "family", "# Family\n", {
            classification: "PROJECT",
            type: "epic",
            status: "approved",
        });
        const result = await checkoutEpicDecomposition.finalize(fixture.root, "family", [
            child("First", ["family/second"]),
            child("Second"),
        ]);
        equal(result.writeResults.length, 2);
        equal((await checkoutPlanDocuments.open(fixture.root).load("family"))?.attrs.status, "ready_for_work");
        deepEqual((await checkoutPlanDocuments.open(fixture.root).load("family/first"))?.attrs.dependencies, [
            "family/second",
        ]);
        const before = await checkoutPlanDocuments.open(fixture.root).load("family/first");
        await rejects(
            checkoutEpicDecomposition.materializeDrafts(
                fixture.root,
                "family",
                [child("First"), child("Third", ["missing"])],
                {
                    expectedRevisions: { "family/first": before!.revision },
                },
            ),
            /No canonical Plan/,
        );
        equal((await checkoutPlanDocuments.open(fixture.root).load("family/first"))?.revision, before?.revision);
        equal(await checkoutPlanDocuments.open(fixture.root).load("family/third"), null);
    } finally {
        await fixture.cleanup();
    }
});

test("interrupted family generation stays hidden and recovers forward without overwriting outside edits", async () => {
    const fixture = await packageFixture();
    try {
        await seedPlan(fixture.root, "family", "# Family\n", { classification: "PROJECT", status: "approved" });
        await checkoutEpicDecomposition.finalize(fixture.root, "family", [child("First"), child("Second")]);
        const home = join(fixture.identity.executionAccountHome, ".wld/projects", fixture.identity.projectId);
        const batchPath = join(home, "internal/plan-packages/batch.json");
        const batch: { phase: string; authoring: PlanPackageBatchWrite[] } = JSON.parse(
            await fs.readFile(batchPath, "utf8"),
        );
        batch.phase = "pending";
        await fs.writeFile(batchPath, JSON.stringify(batch));
        for (const write of batch.authoring) {
            const path = join(home, "plans", write.metadata.name);
            if (!write.before) await fs.rm(path, { recursive: true });
            else {
                await fs.writeFile(join(path, "plan.wld.json"), JSON.stringify(write.before.metadata, null, 2) + "\n");
            }
        }
        await rejects(checkoutPlanDocuments.open(fixture.root).list(), /pending|recover/i);
        const parentPath = join(home, "plans/family/context.md");
        await fs.writeFile(parentPath, "# Outside edit\n");
        await rejects(recoverPlanPackages(fixture.identity), /preserving both generations/);
        equal(await fs.readFile(parentPath, "utf8"), "# Outside edit\n");
        await fs.writeFile(parentPath, "# Family\n");
        const retried = await checkoutEpicDecomposition.finalize(fixture.root, "family");
        equal(retried.alreadyReady, true);
        deepEqual(retried.childNames, ["family/first", "family/second"]);
        deepEqual(retried.writeResults, []);
        equal((await checkoutPlanDocuments.open(fixture.root).list()).length, 3);
        equal((await checkoutPlanDocuments.open(fixture.root).load("family"))?.attrs.status, "ready_for_work");
        equal((await checkoutPlanDocuments.open(fixture.root).load("family/second"))?.markdown, "# Second\n");
    } finally {
        await fixture.cleanup();
    }
});

test("a new Sequence can author draft children with forward relations without finalizing an Epic", async () => {
    const fixture = await packageFixture();
    try {
        await seedPlan(fixture.root, "sequence", "# Sequence\n", { classification: "PROJECT", type: "sequence" });
        await checkoutEpicDecomposition.materializeDrafts(fixture.root, "sequence", [
            child("First", ["sequence/second"]),
            child("Second"),
        ]);
        equal((await checkoutPlanDocuments.open(fixture.root).load("sequence"))?.attrs.status, "draft");
        deepEqual((await checkoutPlanDocuments.open(fixture.root).load("sequence/first"))?.attrs.dependencies, [
            "sequence/second",
        ]);
        equal((await checkoutPlanDocuments.open(fixture.root).load("sequence/second"))?.attrs.parentPlan, "sequence");
    } finally {
        await fixture.cleanup();
    }
});

test("restored Epics and draft children remain active for decomposition, regeneration and dependencies", async () => {
    const fixture = await packageFixture();
    try {
        await seedPlan(fixture.root, "family", "# Family\n", {
            classification: "PROJECT",
            type: "epic",
            status: "approved",
        });
        await checkoutEpicDecomposition.materializeDrafts(fixture.root, "family", [child("First"), child("Second")]);
        for (const name of ["family", "family/first", "family/second"]) {
            await archivePlan(fixture.root, name, { force: true });
            await restoreArchivedPlan(fixture.root, name);
        }
        const before = (await checkoutPlanDocuments.open(fixture.root).load("family/first"))!;
        await checkoutEpicDecomposition.finalize(fixture.root, "family");
        equal((await checkoutPlanDocuments.open(fixture.root).load("family"))?.attrs.status, "ready_for_work");
        const updated = await checkoutEpicDecomposition.materializeDrafts(
            fixture.root,
            "family",
            [{ ...child("First", ["family/second"]), content: "# Regenerated\n" }],
            { expectedRevisions: { "family/first": before.revision } },
        );
        equal(updated[0].action, "updated");
        const after = (await checkoutPlanDocuments.open(fixture.root).load("family/first"))!;
        equal(after.attrs.planId, before.attrs.planId);
        equal(after.markdown, "# Regenerated\n");
        deepEqual(after.attrs.dependencies, ["family/second"]);
        await archivePlan(fixture.root, "family/second", { force: true });
        await rejects(
            checkoutEpicDecomposition.materializeDrafts(fixture.root, "family", [child("Third", ["family/second"])]),
            /No canonical Plan/,
        );
        equal(await checkoutPlanDocuments.open(fixture.root).load("family/third"), null);
    } finally {
        await fixture.cleanup();
    }
});

test("prose authoring preserves omitted typed facts and relationships while accepting explicit changes", async () => {
    const fixture = await packageFixture();
    try {
        for (const name of ["parent", "other", "dependency"]) {
            await authorCheckoutPlan(fixture.root, { planName: name, contextMarkdown: `# ${name}\n` });
        }
        await authorCheckoutPlan(fixture.root, {
            planName: "proposal",
            contextMarkdown: "# Proposal\n",
            validationMarkdown: "Keep checks\n",
            parentPlan: "parent",
            dependencies: ["dependency"],
            definition: {
                classification: "PROJECT",
                type: "sequence",
                summary: "Typed summary",
                targetBranch: "main",
                order: 3,
                frontend: true,
            },
        });
        const before = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        equal(before.attrs.summary, "Typed summary");
        await authorCheckoutPlan(fixture.root, {
            planName: "proposal",
            contextMarkdown: "# Revised prose\n",
            expectedRevision: before.revision,
            definition: { summary: undefined, targetBranch: undefined },
        });
        const after = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        for (const key of [
            "classification",
            "type",
            "summary",
            "targetBranch",
            "order",
            "frontend",
            "parentPlan",
            "dependencies",
        ] as const) {
            deepEqual(after.attrs[key], before.attrs[key], key);
        }
        equal(after.markdown, "# Revised prose\n");
        await rejects(
            authorCheckoutPlan(fixture.root, {
                planName: "proposal",
                contextMarkdown: "# Stale\n",
                expectedRevision: before.revision,
                definition: { summary: "Lost" },
                dependencies: [],
            }),
            /changed|stale|revision/i,
        );
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))?.revision, after.revision);
        await authorCheckoutPlan(fixture.root, {
            planName: "proposal",
            contextMarkdown: "# Explicit update\n",
            expectedRevision: after.revision,
            parentPlan: "other",
            dependencies: [],
            definition: { type: "epic", summary: "New summary", targetBranch: "release", order: 0, frontend: false },
        });
        const changed = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        equal(changed.attrs.classification, "PROJECT");
        equal(changed.attrs.type, "epic");
        equal(changed.attrs.summary, "New summary");
        equal(changed.attrs.targetBranch, "release");
        equal(changed.attrs.order, 0);
        equal(changed.attrs.frontend, false);
        equal(changed.attrs.parentPlan, "other");
        deepEqual(changed.attrs.dependencies, []);
    } finally {
        await fixture.cleanup();
    }
});

test("canonical finalization rejects a family without a linked planned change and rejects stale missing drafts", async () => {
    const fixture = await packageFixture();
    try {
        await seedPlan(fixture.root, "family", "# Family", {
            classification: "PROJECT",
            type: "epic",
            status: "ready_for_decomposition",
        });
        await authorCheckoutPlan(fixture.root, {
            planName: "nested-project",
            contextMarkdown: "# Nested project",
            parentPlan: "family",
            definition: { classification: "PROJECT", type: "sequence" },
        });
        const documents = checkoutPlanDocuments.open(fixture.root);
        await rejects(checkoutEpicDecomposition.finalize(fixture.root, "family"), /At least one child planned change/);
        equal((await documents.load("family"))?.attrs.status, "ready_for_decomposition");
        await rejects(
            checkoutEpicDecomposition.materializeDrafts(fixture.root, "family", [child("Missing")], {
                expectedRevisions: { "family/missing": "an earlier saved revision" },
            }),
            /changed on disk/,
        );
        equal(await documents.load("family/missing"), null);
    } finally {
        await fixture.cleanup();
    }
});

test("canonical decomposition cannot take a draft from another Epic at the same path", async () => {
    const fixture = await packageFixture();
    const { identity, root } = fixture;
    try {
        const first = await create(identity, {
            name: "a",
            planId: "epic-a",
            definition: { classification: "PROJECT", type: "epic", status: "approved" },
        });
        const second = await create(identity, {
            name: "b",
            planId: "epic-b",
            definition: { classification: "PROJECT", type: "epic", status: "ready_for_work" },
        });
        const foreign = await create(identity, {
            name: "a/collision",
            planId: "child-of-b",
            parentPlanId: second.metadata.planId,
            definition: { classification: "PLANNED_CHANGE", status: "draft", order: 7 },
            documents: {
                "context.md": "# Child that belongs to B\n",
                "validation.md": "Confirm B's original requirements.\n",
            },
        });
        const plans = checkoutPlanDocuments.open(root);
        const before = await Promise.all(
            [first, second, foreign].map(({ metadata }) => read(identity, metadata.planId)),
        );
        const proposals = [
            { ...child("New child"), order: 1 },
            { ...child("Collision"), order: 2 },
        ];
        await rejects(
            checkoutEpicDecomposition.finalize(root, "a", proposals),
            /a\/collision: it does not belong to Epic a/,
        );
        deepEqual(
            await Promise.all([first, second, foreign].map(({ metadata }) => read(identity, metadata.planId))),
            before,
        );
        equal(await plans.load("a/new-child"), null);
        equal((await plans.load("a"))?.attrs.status, "approved");
        deepEqual(
            (await plans.children("b")).map(({ name, attrs }) => [name, attrs.planId]),
            [["a/collision", "child-of-b"]],
        );
        equal((await plans.children("a")).length, 0);
    } finally {
        await fixture.cleanup();
    }
});
