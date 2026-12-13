import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { makeValidationCheckpoint } from "@runwield/workflow/state";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { withPackageWorkflow } from "@runwield/plans/project-workflow-access";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";
import { plans } from "@runwield/plans";
import { assertPlanFixtureInput, capturePlanFixtureInput } from "./testing/plan-state-fixture.ts";
import { test } from "node:test";
import { equal, ok, rejects } from "node:assert/strict";
import { operatePlanFile } from "@runwield/plans/agent-files";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { openProjectPlanStore } from "@runwield/plans/store";
import { listFixturePlanHistory, readFixtureMilestone, restoreFixtureMilestone } from "./testing/plan-query-fixture.ts";
import { recordPlanEvent, seedPlanState } from "./testing/plan-state-fixture.ts";
import { create as createPackageFixture, driver, packageFixture, tree } from "./testing/plan-package-fixture.ts";

test("competing authoring commands preserve one complete context and validation generation", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, {
            planName: "proposal",
            contextMarkdown: "# Original\n",
            validationMarkdown: "Original checks\n",
        });
        const before = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        const results = await Promise.allSettled(
            ["A", "B"].map((generation) =>
                authorCheckoutPlan(fixture.root, {
                    planName: "proposal",
                    expectedRevision: before.revision,
                    contextMarkdown: `# ${generation}\n`,
                    validationMarkdown: `${generation} checks\n`,
                }),
            ),
        );
        equal(results.filter((result) => result.status === "fulfilled").length, 1);
        equal(results.filter((result) => result.status === "rejected").length, 1);
        const saved = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        const validation = await checkoutPlanAccess.withWorkflow(fixture.root, "proposal", () =>
            checkoutPlanDocuments.readPackageDocument(saved.attrs.planId!, "validation.md"),
        );
        equal(validation.body, `${saved.markdown.slice(2).trim()} checks\n`);
        equal(saved.attrs.status, "draft");
    } finally {
        await fixture.cleanup();
    }
});

test("definition commands reject protected lifecycle fields without changing the Plan", async () => {
    const fixture = await packageFixture();
    try {
        const counterfeitIdentity = { summary: "Counterfeit", planId: "foreign-id" };
        await rejects(
            authorCheckoutPlan(fixture.root, {
                planName: "proposal",
                contextMarkdown: "# Proposal\n",
                definition: counterfeitIdentity,
            }),
            /protected field: planId/,
        );
        equal(await checkoutPlanDocuments.open(fixture.root).load("proposal"), null);
        await authorCheckoutPlan(fixture.root, { planName: "proposal", contextMarkdown: "# Proposal\n" });
        const before = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        const invalidDefinition = { summary: "Unexpected summary", status: "verified" };
        await rejects(
            checkoutPlanUpdates.saveDefinition(fixture.root, "proposal", invalidDefinition, {
                expectedRevision: before.revision,
            }),
            /protected field: status/,
        );
        const after = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        equal(after.revision, before.revision);
        equal(after.attrs.status, "draft");
        equal(after.markdown, before.markdown);
    } finally {
        await fixture.cleanup();
    }
});

test("checked named updates reject the wrong package even at identical revisions", async () => {
    const fixture = await packageFixture();
    try {
        await createPackageFixture(fixture.identity, { planId: "expected-plan", name: "expected" });
        await createPackageFixture(fixture.identity, { planId: "named-plan", name: "named" });
        const documents = checkoutPlanDocuments.open(fixture.root);
        const expected = await documents.load("expected");
        const named = await documents.load("named");
        ok(expected && named);
        equal(expected.attrs.planId, "expected-plan");
        equal(named.attrs.planId, "named-plan");
        equal(expected.revision, named.revision);
        const checked = { expectedRevision: expected.revision, expectedPlanId: expected.attrs.planId };
        const checkpoint = makeValidationCheckpoint({
            attemptId: "validation-attempt",
            generation: "generation-one",
            status: "implemented",
            phase: "mechanical",
            state: "ready",
        });
        const review = { round: 1, ledger: { sequence: 0, items: [] }, checkedCommit: "a".repeat(40) };

        await rejects(
            checkoutPlanUpdates.saveDefinition(fixture.root, "named", { summary: "Wrong Plan" }, checked),
            /does not match the requested Plan name/,
        );
        await checkoutPlanAccess.withWorkflow(fixture.root, "expected", async () => {
            await rejects(
                checkoutPlanUpdates.saveValidationCheckpoint(fixture.root, "named", checkpoint, checked),
                /bound Plan identity or name changed/,
            );
            await rejects(
                checkoutPlanUpdates.saveEpicIntegrationReview(fixture.root, "named", review, checked),
                /bound Plan identity or name changed/,
            );
            await rejects(
                checkoutPlanUpdates.recordDeviation(
                    fixture.root,
                    "named",
                    {
                        id: "confirmed-update",
                        supersededRequirement: "Old requirement",
                        replacementRequirement: "Replacement",
                        approvedAt: "2026-12-04T00:00:00.000Z",
                    },
                    { expectedPlanId: expected.attrs.planId, expectedRevision: expected.revision },
                ),
                /confirmed Plan identity changed/,
            );
        });
        for (const [name, before] of [
            ["expected", expected],
            ["named", named],
        ] as const) {
            const current = await documents.load(name);
            equal(current?.revision, before.revision);
            equal(current?.attrs.validationCheckpoint, undefined);
            equal(current?.attrs.epicIntegrationReview, undefined);
            equal(current?.attrs.planDeviations, undefined);
            equal(current?.attrs.summary, before.attrs.summary);
        }

        await checkoutPlanUpdates.saveDefinition(fixture.root, "expected", { summary: "Checked definition" }, checked);
        equal((await documents.load("expected"))?.attrs.summary, "Checked definition");
        equal((await documents.load("named"))?.revision, named.revision);
    } finally {
        await fixture.cleanup();
    }
});

test("Plan file commands preserve exact whitespace and reject a stale edit through the owner interface", async () => {
    const fixture = await packageFixture();
    try {
        await rejects(
            operatePlanFile(fixture.root, { path: "docs/plans/raw.md", mode: "write", content: "# Raw file\n" }),
            /canonical Plans with plan_written/,
        );
        equal(await checkoutPlanDocuments.open(fixture.root).load("raw"), null);
        await rejects(access(join(fixture.root, "docs", "plans", "raw.md")), { code: "ENOENT" });
        await authorCheckoutPlan(fixture.root, {
            planName: "proposal",
            contextMarkdown: "# Proposal\n\n  exact text  \n",
        });
        const before = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        await operatePlanFile(fixture.root, {
            path: before.path,
            mode: "edit",
            oldText: "  exact text  ",
            newText: "  new text  ",
        });
        await rejects(
            operatePlanFile(fixture.root, {
                path: before.path,
                mode: "edit",
                oldText: "  exact text  ",
                newText: "lost",
            }),
            /not found/,
        );
        equal(
            (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.markdown,
            "# Proposal\n\n  new text  \n",
        );
    } finally {
        await fixture.cleanup();
    }
});

import { type PlanAccess } from "@runwield/plans/checkout-access";

test("serialized Plan access resumes through owner validation and rejects a different repository", async () => {
    const first = await packageFixture();
    const other = await packageFixture();
    try {
        await authorCheckoutPlan(first.root, { planName: "proposal", contextMarkdown: "# Proposal\n" });
        const access = (await checkoutPlanAccess.select(first.root, "proposal"))!;
        const restored: PlanAccess = JSON.parse(JSON.stringify(access));
        equal(
            await checkoutPlanAccess.withAccess(
                first.root,
                restored,
                async () => (await checkoutPlanDocuments.open(first.root).load("proposal"))!.markdown,
            ),
            "# Proposal\n",
        );
        await rejects(
            checkoutPlanAccess.withAccess(other.root, restored, async () => {}),
            /launch owner and repository/,
        );
        const before = (await checkoutPlanDocuments.open(first.root).load("proposal"))!;
        await authorCheckoutPlan(first.root, {
            planName: "proposal",
            expectedRevision: before.revision,
            contextMarkdown: "# Changed\n",
        });
        await rejects(
            checkoutPlanAccess.withAccess(first.root, restored, async () => {}),
            /selection changed/,
        );
    } finally {
        await first.cleanup();
        await other.cleanup();
    }
});

test("authoring and definition writes reopen readiness when the reviewed target or dependency changes", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, { planName: "dependency", contextMarkdown: "# Dependency" });
        for (const writer of ["author", "definition"] as const) {
            for (const field of ["branch", "dependency"] as const) {
                const name = writer + "-" + field;
                const plan = { planName: name, contextMarkdown: "# Unchanged", definition: { targetBranch: "main" } };
                await authorCheckoutPlan(fixture.root, plan);
                await recordPlanEvent({
                    cwd: fixture.root,
                    planName: name,
                    event: "review_approved",
                    currentStatus: "draft",
                });
                await recordPlanEvent({
                    cwd: fixture.root,
                    planName: name,
                    event: "readiness_passed",
                    currentStatus: "approved",
                });
                const current = () =>
                    checkoutPlanDocuments
                        .open(fixture.root)
                        .load(name)
                        .then((p) => p!);
                const expectedRevision = (await current()).revision;
                if (writer === "author") {
                    await authorCheckoutPlan(fixture.root, { ...plan, expectedRevision });
                    equal((await current()).attrs.status, "ready_for_work");
                    await authorCheckoutPlan(fixture.root, {
                        ...plan,
                        ...(field === "branch"
                            ? { definition: { targetBranch: "next" } }
                            : { dependencies: ["dependency"] }),
                        expectedRevision: (await current()).revision,
                    });
                } else {
                    await checkoutPlanUpdates.saveDefinition(
                        fixture.root,
                        name,
                        field === "branch" ? { targetBranch: "next" } : { dependencies: ["dependency"] },
                        { expectedRevision },
                    );
                }
                equal((await current()).attrs.status, "draft");
                if (field === "branch") equal((await current()).attrs.targetBranch, "next");
                else deepEqual((await current()).attrs.dependencies, ["dependency"]);
            }
        }
    } finally {
        await fixture.cleanup();
    }
});

test("review capture uses a canonical definition digest and accepts previously persisted digests", async () => {
    const fixture = await packageFixture();
    try {
        const parentPlanId = "11111111-1111-4111-8111-111111111111";
        await createPackageFixture(fixture.identity, {
            planId: parentPlanId,
            name: "epic",
            definition: {
                classification: "PROJECT",
                status: "approved",
                type: "epic",
                title: "Epic",
                epicCompletionMode: "done_enough",
                epicDoneEnoughAt: "2026-01-02T00:00:00.000Z",
                epicDoneEnoughSummary: "Parent settled",
            },
        });
        const planId = "22222222-2222-4222-8222-222222222222";
        await createPackageFixture(fixture.identity, {
            planId,
            name: "child",
            parentPlanId,
            definition: { status: "draft", targetBranch: "main", classification: "PLANNED_CHANGE" },
        });

        await checkoutPlanAccess.withWorkflow(fixture.root, "child", async () => {
            const input = await capturePlanFixtureInput("child");
            deepEqual(
                input.inputs.map(({ planId }) => planId),
                [planId, parentPlanId],
            );
            equal(input.definitionHash, "ed14534c2dd9d97434e9c255a9ff9d44ca407d666197ca8dcacc8daef6ad80f5");
            const previousHash = "d424b5368fadb73a6531649d6c586c67daff92225ede6f9764ebe5e8b2b92948";
            await assertPlanFixtureInput("child", { ...input, definitionHash: previousHash });
            const legacyHash = "f2a1e790c0aacd973c261a8b3f34a94ed7bbdacf0b83556a853580f2a6c3ed18";
            await assertPlanFixtureInput("child", { ...input, definitionHash: legacyHash });
            await rejects(
                () => assertPlanFixtureInput("child", { ...input, definitionHash: `0${legacyHash.slice(1)}` }),
                /Required Plan definition or membership changed/,
            );
        });
    } finally {
        await fixture.cleanup();
    }
});

test("a confirmed Plan deviation keeps the reviewed child definition and earlier digests valid", async () => {
    const fixture = await packageFixture();
    try {
        const parentPlanId = "11111111-1111-4111-8111-111111111111";
        await createPackageFixture(fixture.identity, {
            planId: parentPlanId,
            name: "epic",
            definition: { classification: "PROJECT", status: "approved", type: "epic", title: "Epic" },
        });
        await createPackageFixture(fixture.identity, {
            planId: "22222222-2222-4222-8222-222222222222",
            name: "child",
            parentPlanId,
            definition: { status: "ready_for_work", targetBranch: "main", classification: "PLANNED_CHANGE" },
        });
        const documents = checkoutPlanDocuments.open(fixture.root);
        const recordDeviation = async (id: string) => {
            const child = (await documents.load("child"))!;
            await checkoutPlanUpdates.recordDeviation(
                fixture.root,
                "child",
                {
                    id,
                    supersededRequirement: `Old requirement ${id}`,
                    replacementRequirement: `Replacement ${id}`,
                    approvedAt: "2026-12-04T00:00:00.000Z",
                },
                { expectedPlanId: child.attrs.planId, expectedRevision: child.revision },
            );
        };

        await checkoutPlanAccess.withWorkflow(fixture.root, "child", async () => {
            const readiness = await capturePlanFixtureInput("child");
            await recordDeviation("first-deviation");
            await assertPlanFixtureInput("child", readiness);
            // Earlier releases hashed the deviations recorded before the review.
            const reviewedWithFirstDeviation = "28ded6fec866499840e6f669e3bf9177dd5e85f46c13bb852fdd7be906767967";
            await recordDeviation("second-deviation");
            await assertPlanFixtureInput("child", { ...readiness, definitionHash: reviewedWithFirstDeviation });
            await seedPlanState(fixture.root, "child", { targetBranch: "another" }, {});
            await rejects(
                () => assertPlanFixtureInput("child", readiness),
                /Required Plan definition or membership changed/,
            );
        });
    } finally {
        await fixture.cleanup();
    }
});

test("execution reservation binds the target once and resumes frozen documents after live edits", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, { planName: "proposal", contextMarkdown: "# Reviewed\n" });
        const passiveAccess = await checkoutPlanAccess.select(fixture.root, "proposal");
        ok(passiveAccess);
        const original = await checkoutPlanDocuments.open(fixture.root).load("proposal");
        let entered = false;
        await rejects(
            checkoutPlanAccess.resumeAttempt(fixture.root, passiveAccess, undefined, () => {
                entered = true;
                return Promise.resolve();
            }),
            /no recorded attempt ID/,
        );
        equal(entered, false);
        equal(
            (await checkoutPlanAccess.readAdmittedDocument(fixture.root, passiveAccess, "proposal")).includes(
                "# Reviewed",
            ),
            true,
        );
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))?.revision, original?.revision);
        await recordPlanEvent({
            cwd: fixture.root,
            planName: "proposal",
            event: "review_approved",
            currentStatus: "draft",
        });
        await recordPlanEvent({
            cwd: fixture.root,
            planName: "proposal",
            event: "readiness_passed",
            currentStatus: "approved",
        });
        const context = await checkoutPlanAccess.withWorkflow(fixture.root, "proposal", async () => {
            const attempts = await Promise.all(
                ["attempt-a", "attempt-b"].map((suggestedAttemptId) =>
                    checkoutWorkflowPreparation.reserveExecution("proposal", {
                        targetBranch: "main",
                        suggestedAttemptId,
                    }),
                ),
            );
            equal(attempts[0], attempts[1]);
            const reserved = (await checkoutPlanAccess.captureExecutionContext("proposal"))!;
            equal(
                await checkoutWorkflowPreparation.reserveExecution("proposal", {
                    targetBranch: "another-target",
                    suggestedAttemptId: "another-attempt",
                }),
                reserved.packageAttemptId,
            );
            const afterRetry = (await checkoutPlanAccess.captureExecutionContext("proposal"))!;
            deepEqual(afterRetry.packageInput, reserved.packageInput);
            return afterRetry;
        });
        const live = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        equal(live.attrs.targetBranch, "main");
        await authorCheckoutPlan(fixture.root, {
            planName: "proposal",
            expectedRevision: live.revision,
            contextMarkdown: "# Edited later\n",
        });
        await rejects(
            checkoutPlanAccess.readAdmittedDocument(fixture.root, passiveAccess, "proposal"),
            /selection changed/i,
        );
        const restored: PlanAccess = JSON.parse(JSON.stringify(context.packageSelection));
        const beforeRejectedResume = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        await rejects(
            checkoutPlanAccess.resumeAttempt(
                fixture.root,
                restored,
                "another-attempt",
                () => Promise.reject(new Error("must not execute")),
                "proposal",
            ),
            /attempt binding changed/,
        );
        equal(
            (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.revision,
            beforeRejectedResume.revision,
        );
        await checkoutPlanAccess.resumeAttempt(
            fixture.root,
            restored,
            context.packageAttemptId,
            async () => {
                const frozen = (await checkoutWorkflowPreparation.readFrozenExecutionDocuments(
                    "proposal",
                    context.packageInput,
                ))!;
                equal(frozen.approvedMarkdown, "# Reviewed\n");
                ok(frozen.planBody.includes("# Reviewed"));
                ok(!frozen.planBody.includes("# Edited later"));
                await rejects(
                    checkoutWorkflowPreparation.readFrozenExecutionDocuments("proposal", {
                        ...context.packageInput!,
                        definitionHash: "altered",
                    }),
                    /recorded attempt/,
                );
            },
            "proposal",
        );
    } finally {
        await fixture.cleanup();
    }
});

test("public prose and definition writes enforce revisions while long-lived reads refresh", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, { planName: "proposal", contextMarkdown: "# Original\n" });
        const before = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        const readContext = await checkoutPlanAccess.withWorkflow(fixture.root, "proposal", () =>
            Promise.resolve(checkoutPlanAccess.captureReadContext()),
        );
        await checkoutPlanUpdates.saveDefinition(
            fixture.root,
            "proposal",
            { summary: "New title" },
            { expectedRevision: before.revision },
        );
        await rejects(
            checkoutPlanUpdates.saveProse(fixture.root, "proposal", "# Lost update\n", before.revision),
            /changed|stale|revision/i,
        );
        const current = await readContext(fixture.root, () =>
            checkoutPlanDocuments.open(fixture.root).load("proposal"),
        );
        equal(current!.attrs.summary, "New title");
        await checkoutPlanUpdates.saveProse(fixture.root, "proposal", "# Current prose\n", current!.revision);
        const after = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        equal(after.markdown, "# Current prose\n");
        equal(after.attrs.status, "draft");
        equal(after.attrs.summary, "New title");
        await rejects(
            checkoutPlanUpdates.saveDefinition(
                fixture.root,
                "proposal",
                { summary: "Lost title" },
                { expectedRevision: current!.revision },
            ),
            /changed|stale|revision/i,
        );
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.revision, after.revision);
    } finally {
        await fixture.cleanup();
    }
});

test("simultaneous first creation serializes catalog discovery and keeps complete distinct Plans", async () => {
    const fixture = await packageFixture();
    try {
        const raced = await Promise.allSettled(
            ["A", "B"].map((value) =>
                authorCheckoutPlan(fixture.root, {
                    planName: "first",
                    contextMarkdown: `# ${value}\n`,
                    validationMarkdown: `${value} checks\n`,
                }),
            ),
        );
        equal(raced.filter((entry) => entry.status === "fulfilled").length, 1);
        equal(raced.filter((entry) => entry.status === "rejected").length, 1);
        const first = (await checkoutPlanDocuments.open(fixture.root).load("first"))!;
        const validation = await checkoutPlanAccess.withWorkflow(fixture.root, "first", () =>
            checkoutPlanDocuments.readPackageDocument(first.attrs.planId!, "validation.md"),
        );
        equal(validation.body, `${first.body.slice(2).trim()} checks\n`);
        await Promise.all(
            ["second", "third"].map((name) =>
                authorCheckoutPlan(fixture.root, { planName: name, contextMarkdown: `# ${name}\n` }),
            ),
        );
        equal((await checkoutPlanDocuments.open(fixture.root).load("second"))!.body, "# second\n");
        equal((await checkoutPlanDocuments.open(fixture.root).load("third"))!.body, "# third\n");
    } finally {
        await fixture.cleanup();
    }
});

import { renamePlan } from "@runwield/plans/checkout-plan-rename";

test("rename preserves identity and refuses a stale definition without replacing another Plan", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, { planName: "old", contextMarkdown: "# Original\n" });
        const before = (await checkoutPlanDocuments.open(fixture.root).load("old"))!;
        await renamePlan(fixture.root, before.attrs.planId!, "new", before.revision);
        equal(await checkoutPlanDocuments.open(fixture.root).load("old"), null);
        await rejects(
            authorCheckoutPlan(fixture.root, {
                planName: "old",
                expectedRevision: before.revision,
                contextMarkdown: "# Stale edit",
            }),
            /changed|stale|revision/i,
        );
        equal(await checkoutPlanDocuments.open(fixture.root).load("old"), null);
        const renamed = await checkoutPlanDocuments.open(fixture.root).byId(before.attrs.planId!);
        equal(renamed.name, "new");
        equal(renamed.body, before.body);
        await rejects(renamePlan(fixture.root, "new", "lost", before.revision), /changed|stale|revision/i);
        equal((await checkoutPlanDocuments.open(fixture.root).byId(before.attrs.planId!)).name, "new");
    } finally {
        await fixture.cleanup();
    }
});

import { mkdir, mkdtemp, rm, writeFile, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { deepEqual, notEqual } from "node:assert/strict";

test("history list and show leave an admitted local Project with no Plans untouched", async () => {
    const fixture = await packageFixture();
    try {
        const { executionAccountHome, projectId } = fixture.identity;
        const store = join(executionAccountHome, ".wld", "projects", projectId);
        const before = await tree(store);
        const { history } = openProjectPlanStore(projectId, { admitted: fixture.identity });
        const missing = plans.identity.parse("missing");
        ok(missing);
        await rejects(history.list(missing), /requires an admitted Plan/);
        deepEqual(await tree(store), before);
        await rejects(history.read(missing, "version"), /requires an admitted Plan/);
        deepEqual(await tree(store), before);
    } finally {
        await fixture.cleanup();
    }
});

test("non-Git history freezes the approved package and restores its membership against a whole-package revision", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "plan-history-"));
    try {
        await authorCheckoutPlan(cwd, {
            planName: "proposal",
            contextMarkdown: "# Original\n",
            validationMarkdown: "Original checks\n",
        });
        const plan = (await checkoutPlanDocuments.open(cwd).load("proposal"))!;
        const folder = dirname(plan.path);
        const id = plan.attrs.planId!;
        equal((await listFixturePlanHistory(cwd, id)).milestones.length, 0);
        await writeFile(join(folder, "manual-qa.md"), "\ufeffOriginal QA\n");
        await recordPlanEvent({ cwd, planName: "proposal", event: "review_approved", currentStatus: "draft" });
        const history = await listFixturePlanHistory(cwd, "proposal");
        deepEqual(
            history.milestones.map((entry) => entry.milestone),
            ["approved"],
        );
        const version = history.milestones[0].version;
        await writeFile(join(folder, "validation.md"), "Live checks");
        await rejects(restoreFixtureMilestone(cwd, id, version, history.revision), /[Ss]tale|changed/);
        equal(await readFile(join(folder, "validation.md"), "utf8"), "Live checks");
        await writeFile(join(folder, "integration-report.md"), "Later report");
        await rm(join(folder, "manual-qa.md"));
        const frozen = await readFixtureMilestone(cwd, id, version);
        equal(frozen["manual-qa.md"], "\ufeffOriginal QA\n");
        equal(frozen["validation.md"], "Original checks\n");
        const before = await listFixturePlanHistory(cwd, id);
        const revision = await restoreFixtureMilestone(cwd, id, version, before.revision);
        notEqual(revision, before.revision);
        equal((await checkoutPlanDocuments.open(cwd).load("proposal"))!.attrs.status, "draft");
        equal(await readFile(join(folder, "manual-qa.md"), "utf8"), "\ufeffOriginal QA\n");
        await rejects(access(join(folder, "integration-report.md")), /ENOENT/);
        await recordPlanEvent({ cwd, planName: "proposal", event: "review_approved", currentStatus: "draft" });
        await recordPlanEvent({
            cwd,
            planName: "proposal",
            event: "manual_user_verified",
            currentStatus: "approved",
            details: { userVerificationNote: "Accepted by owner" },
        });
        const milestones = (await listFixturePlanHistory(cwd, id)).milestones;
        deepEqual(
            milestones.map((entry) => entry.milestone),
            ["approved", "approved", "closed"],
        );
        equal(milestones[2].reason, "Accepted by owner");
        notEqual(milestones[0].version, milestones[1].version);
        await recordPlanEvent({ cwd, planName: "proposal", event: "review_reopened", currentStatus: "user_verified" });
        const reopened = (await checkoutPlanDocuments.open(cwd).load("proposal"))!;
        await restoreFixtureMilestone(cwd, id, milestones[2].version, reopened.revision!);
        const restored = (await checkoutPlanDocuments.open(cwd).load("proposal"))!;
        equal(restored.attrs.status, "draft");
        equal(restored.attrs.userVerifiedAt, reopened.attrs.userVerifiedAt);
        equal(restored.attrs.publicationReceipt, reopened.attrs.publicationReceipt);
        equal(restored.attrs.worktreeId, reopened.attrs.worktreeId);
        await seedPlanState(cwd, "proposal", {
            collaborationState: "remote_canonical",
            collaborationServerUrl: "https://example.test",
            collaborationSpaceId: "space",
        });
        const shared = await listFixturePlanHistory(cwd, id);
        await rejects(restoreFixtureMilestone(cwd, id, version, shared.revision), /shared Plan is remote-canonical/);
        equal((await listFixturePlanHistory(cwd, id)).revision, shared.revision);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("an interrupted restore preserves an intervening edit and resumes one complete generation", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, {
            planName: "proposal",
            contextMarkdown: "# Approved\n",
            validationMarkdown: "Checks\n",
        });
        await recordPlanEvent({
            cwd: fixture.root,
            planName: "proposal",
            event: "review_approved",
            currentStatus: "draft",
        });
        const { planId, milestones } = await listFixturePlanHistory(fixture.root, "proposal");
        const folder = dirname((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.path);
        await writeFile(join(folder, "context.md"), "# Before restore\n");
        await writeFile(join(folder, "validation.md"), "Before checks\n");
        const before = await listFixturePlanHistory(fixture.root, planId);
        const revision = await restoreFixtureMilestone(fixture.root, planId, milestones[0].version, before.revision);
        const batchPath = join(
            fixture.identity.executionAccountHome,
            ".wld",
            "projects",
            fixture.identity.projectId,
            "internal",
            "plan-packages",
            "batch.json",
        );
        const batch = JSON.parse(await readFile(batchPath, "utf8"));
        // Reopen the durable restore intent after one document landed and an editor changed another.
        await writeFile(batchPath, JSON.stringify({ ...batch, phase: "pending" }));
        await writeFile(
            join(folder, "plan.wld.json"),
            JSON.stringify(batch.authoring[0].before.metadata, null, 2) + "\n",
        );
        await writeFile(join(folder, "validation.md"), "External work\n");
        await rejects(listFixturePlanHistory(fixture.root, planId), /changed during authoring/);
        equal(await readFile(join(folder, "validation.md"), "utf8"), "External work\n");
        equal(await readFile(join(folder, "context.md"), "utf8"), "# Approved\n");
        await writeFile(join(folder, "validation.md"), "Before checks\n");
        equal((await listFixturePlanHistory(fixture.root, planId)).revision, revision);
        equal(await readFile(join(folder, "validation.md"), "utf8"), "Checks\n");
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))?.attrs.status, "draft");
    } finally {
        await fixture.cleanup();
    }
});

test("history keeps catalog recovery and its result under one lock", async () => {
    const fixture = await packageFixture();
    try {
        const plan = await createPackageFixture(fixture.identity);
        await recordPlanEvent({
            cwd: fixture.root,
            planName: plan.metadata.name,
            event: "review_approved",
            currentStatus: "draft",
        });
        const id = plans.identity.parse(plan.metadata.planId)!;
        const { history } = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const before = await history.list(id);
        for (const name of ["first-rename", "second-rename"]) {
            const stopped = await driver({ identity: fixture.identity, command: "rename", boundary: "intent", name });
            equal(stopped.code, 86, stopped.output + stopped.errors);
            const result = await driver({
                identity: fixture.identity,
                command: "history",
                boundary: "history-after-recovery",
            });
            equal(result.code, 0, result.output + result.errors);
            const read = JSON.parse(result.output.trim().split("\n").at(-1)!).result;
            ok(read.recoveredHistoryScans > 0);
            equal(read.readKeptRecoveryCatalog, true);
            equal(read.readHeldExclusiveCatalog, true);
            equal(read.releasedRecoveryCatalog, true);
            deepEqual(read.history.milestones, before.milestones);
            equal((await checkoutPlanDocuments.open(fixture.root).load(name))?.attrs.planId, id);
        }
    } finally {
        await fixture.cleanup();
    }
});

test("Epic publication keeps only the Markdown retained by its integration gate", async () => {
    const fixture = await packageFixture();
    try {
        for (const name of ["legacy", "current"]) {
            await authorCheckoutPlan(fixture.root, {
                planName: name,
                contextMarkdown: "# Integrated\n",
                definition: { classification: "PROJECT", type: "epic" },
            });
            await seedPlanState(fixture.root, name, { status: name === "legacy" ? "reviewed" : "implemented" });
            if (name === "current")
                await recordPlanEvent({
                    cwd: fixture.root,
                    planName: name,
                    event: "epic_integration_passed",
                    details: { integrationCommit: "abc" },
                });
            const live = (await checkoutPlanDocuments.open(fixture.root).load(name))!;
            await writeFile(join(dirname(live.path), "context.md"), "# Later edit\n");
            await recordPlanEvent({ cwd: fixture.root, planName: name, event: "epic_publication_confirmed" });
            equal((await checkoutPlanDocuments.open(fixture.root).load(name))?.attrs.status, "verified");
            const history = await listFixturePlanHistory(fixture.root, name);
            if (name === "legacy") deepEqual(history.milestones, []);
            else {
                deepEqual(
                    history.milestones.map((entry) => entry.milestone),
                    ["delivered"],
                );
                equal(
                    (await readFixtureMilestone(fixture.root, name, history.milestones[0].version))["context.md"],
                    "# Integrated\n",
                );
            }
        }
    } finally {
        await fixture.cleanup();
    }
});

test("another review can reconcile the journal only after its live owner releases the Plan", async () => {
    const { create, startDriver } = await import("./testing/plan-package-fixture.ts");
    const { planPackageJournalDirectory } = await import("@runwield/plans/package-storage");
    const fs = await import("node:fs/promises");
    const f = await packageFixture();
    try {
        const plan = await create(f.identity);
        const { runPackagePlanReviewDecisionTransition } = await import("@runwield/plans/testing/checkout-transitions");
        const contender = startDriver(
            {
                identity: f.identity,
                command: "review",
                barrier: join(f.root, "start-contender"),
            },
            new URL("./testing/review-contention.ts", import.meta.url),
        );
        try {
            await contender.ready();
            const result = await withPackageWorkflow(
                f.root,
                { identity: f.identity, planId: plan.metadata.planId, expectedRevision: plan.metadata.revision },
                () =>
                    runPackagePlanReviewDecisionTransition({
                        projectRoot: f.root,
                        planName: plan.metadata.name,
                        approved: true,
                        decide: async () => {
                            const directory = planPackageJournalDirectory(f.identity);
                            const [owned] = await fs.readdir(directory);
                            const journal = await fs.readFile(join(directory, owned!), "utf8");
                            await fs.writeFile(join(f.root, "start-contender"), "");
                            await contender.ready("waiting for lock");
                            equal(await fs.readFile(join(directory, owned!), "utf8"), journal);
                        },
                    }),
            );
            equal(result.status, "committed");
            const second = await contender.done;
            equal(second.code, 0, second.output + second.errors);
            equal(JSON.parse(second.output.trim().split("\n").at(-1)!).result.status, "committed");
            deepEqual(await fs.readdir(planPackageJournalDirectory(f.identity)), []);
        } finally {
            if (contender.child.exitCode === null) contender.child.kill();
        }
    } finally {
        await f.cleanup();
    }
});

test("history reads existing milestone bytes and rejects tampering for a Windows-reserved legacy Plan ID", async () => {
    const fixture = await packageFixture();
    try {
        const plan = await createPackageFixture(fixture.identity, { planId: "con", name: "proposal" });
        const milestone = {
            version: "ad740786-547b-4659-bada-d0192a695cc5",
            milestone: "approved",
            at: "2026-11-01T00:00:00.000Z",
            reason: "Approved",
            digest: "dabfdc17b23c0b3f5c144813f7e307bf07ef9776ad06399756a61b62a0c183ac",
        };
        const frozen = {
            "context.md": "# Historical Plan\r\n",
            "validation.md": "Checks\n",
            "manual-qa.md": "\ufeffQA\n",
        };
        // Fixed names and digest from the original on-disk layout keep this fixture independent of the writer.
        const folder = join(
            dirname(dirname(plan.path)),
            "history",
            "~1143da2bc54c495c4be31d3868785d39ffdfd56df5668f0645d8f14d47647952",
            milestone.version,
        );
        await mkdir(folder, { recursive: true });
        for (const [name, text] of Object.entries(frozen)) await writeFile(join(folder, name), text);
        await writeFile(join(folder, "plan.wld.json"), JSON.stringify(plan.metadata));
        await writeFile(join(plan.path, "plan.wld.json"), JSON.stringify({ ...plan.metadata, history: [milestone] }));
        // A copied store can have a complete history without the source machine's lock files.
        const store = dirname(dirname(plan.path));
        await rm(join(store, "internal", "plan-packages", "locks"), { recursive: true });
        const before = await tree(store);
        const { history } = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const planId = plan.metadata.planId;
        ok(plans.identity.isValid(planId));
        deepEqual((await history.list(planId)).milestones, [milestone]);
        deepEqual(await history.read(planId, milestone.version), frozen);
        deepEqual(await tree(store), before);
        await writeFile(join(folder, "manual-qa.md"), "QA\n");
        await rejects(history.read(planId, milestone.version), /Frozen milestone documents changed/);
    } finally {
        await fixture.cleanup();
    }
});
