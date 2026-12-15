import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { PlanNotFoundError, StalePlanWriteError } from "@runwield/plans/store";
import { seedPlan, seedPlanAttemptReference } from "./testing/plan-state-fixture.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { join } from "node:path";

import { moveCheckoutEpicArtifacts } from "@runwield/plans/artifact-files";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { workflowEpicArtifacts } from "@runwield/plans/workflow-epic-artifacts";
import { packageFixture, read } from "./testing/plan-package-fixture.ts";
import { plans } from "@runwield/plans";
import { withRetainedPlanFixture } from "./testing/retained-plan-fixture.ts";

async function withEpicFixture(run: (root: string) => Promise<void>, epicId?: string, childId?: string) {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "epic-artifacts-"));
    try {
        await withRetainedPlanFixture(projectRoot, async () => {
            await seedPlan(projectRoot, "epic", "# Epic", {
                planId: epicId,
                classification: "PROJECT",
                status: "ready_for_work",
                summary: "Epic",
            });
            await seedPlan(projectRoot, "epic/01-one", "# One", {
                planId: childId,
                classification: "PLANNED_CHANGE",
                status: "reviewed",
                parentPlan: "epic",
                summary: "One",
            });
            await run(projectRoot);
        });
    } finally {
        await fsRm(projectRoot, { recursive: true });
    }
}

test("Manual QA append preserves user edits on duplicate", async () => {
    await withEpicFixture(async (projectRoot) => {
        const artifacts = await workflowEpicArtifacts(projectRoot, "epic");
        const args = {
            childHeading: "01 — One",
            checklistMarkdown: "Manual verification steps for epic/01-one\n\n- [ ] Check one",
        };
        await artifacts.appendManualQaSection("epic/01-one", args);
        const artifactPath = join(projectRoot, "docs", "plans", "epic", "manual-qa.md");
        const checked = (await fsReadFile(artifactPath, "utf8")).replace("- [ ] Check one", "- [x] Check one");
        await fsWriteFile(artifactPath, checked);

        const result = await artifacts.appendManualQaSection("epic/01-one", {
            ...args,
            checklistMarkdown: "Manual verification steps for epic/01-one\n\n- [ ] Replacement",
        });

        const after = await fsReadFile(artifactPath, "utf8");
        assertEquals(result.status, "already_present");
        assertStringIncludes(after, "- [x] Check one");
        assertEquals(after.includes("- [ ] Replacement"), false);
    });
});

test("Manual QA append validates the checklist shape", async () => {
    await withEpicFixture(async (projectRoot) => {
        const artifacts = await workflowEpicArtifacts(projectRoot, "epic");
        await assertRejects(
            () =>
                artifacts.appendManualQaSection("epic/01-one", {
                    childHeading: "01 — One",
                    checklistMarkdown: "Wrong heading\n\n- [ ] Check one",
                }),
            Error,
            "Manual QA checklist must start",
        );
        await assertRejects(
            () =>
                artifacts.appendManualQaSection("epic/01-one", {
                    childHeading: "01 — One",
                    checklistMarkdown: "Manual verification steps for epic/01-one\n\n- [x] Already checked",
                }),
            Error,
            "1 to 6 unchecked",
        );
    });
});

test("Epic Artifact moves to archive and back without becoming a Plan", async () => {
    await withEpicFixture(async (projectRoot) => {
        const artifactPath = join(projectRoot, "docs", "plans", "epic", "manual-qa.md");
        await fsMkdir(join(projectRoot, "docs", "plans", "epic"), { recursive: true });
        await fsWriteFile(artifactPath, "# QA\n\n- [ ] Check\n");

        const archived = await moveCheckoutEpicArtifacts(projectRoot, "epic", true);
        assertEquals(archived.length, 1);
        assertEquals(
            await fsReadFile(join(projectRoot, "docs", "plans", "archived", "epic", "manual-qa.md"), "utf8"),
            "# QA\n\n- [ ] Check\n",
        );
        assertEquals(await checkoutPlanDocuments.open(projectRoot).load("epic/manual-qa"), null);

        const restored = await moveCheckoutEpicArtifacts(projectRoot, "epic", false);
        assertEquals(restored.length, 1);
        assertEquals(await fsReadFile(artifactPath, "utf8"), "# QA\n\n- [ ] Check\n");
    });
});

test("project-bound artifact access uses the Epic ID and its current revision", async () => {
    const fixture = await packageFixture();
    const other = await packageFixture();
    try {
        const store = checkoutPlanStore.open(fixture.root)!;
        const foreign = checkoutPlanStore.open(other.root)!;
        const epic = await store.create({
            planName: "epic",
            contextMarkdown: "# Epic",
            definition: { classification: "PROJECT" },
        });
        const namedAlias = await foreign.create({
            planName: epic.planId,
            contextMarkdown: "# Different Epic",
            definition: { classification: "PROJECT" },
        });
        assertEquals(await store.artifacts.read(epic.planId, "integration-report.md"), null);
        await assertRejects(() => foreign.artifacts.read(epic.planId, "integration-report.md"), Error);

        const first = await store.artifacts.save(
            epic.planId,
            "integration-report.md",
            "\ufeff# First report\n",
            epic.revision,
        );
        assertEquals(first.relativePath, `plans/${epic.planId}/integration-report.md`);
        assertEquals(
            first,
            await checkoutPlanStore.open(fixture.root)!.artifacts.read(epic.planId, "integration-report.md"),
        );
        assertEquals(first.body, "\ufeff# First report\n");

        const revised = await store.artifacts.save(
            epic.planId,
            "integration-report.md",
            "# Revised report",
            first.revision,
        );
        await assertRejects(
            () => store.artifacts.save(epic.planId, "integration-report.md", "# Stale report", first.revision),
            StalePlanWriteError,
        );
        assertEquals(await store.artifacts.read(epic.planId, "integration-report.md"), revised);
        assertEquals(await foreign.artifacts.read(namedAlias.planId, "integration-report.md"), null);

        const editedEpic = await store.editBody(epic.planId, {
            body: "# Updated Epic context",
            expectedRevision: revised.revision,
        });
        const reportAfterContextEdit = await store.artifacts.read(epic.planId, "integration-report.md");
        assertEquals(reportAfterContextEdit, { ...revised, revision: editedEpic.revision });
        await assertRejects(
            () => store.artifacts.save(epic.planId, "integration-report.md", "# Stale report", revised.revision),
            StalePlanWriteError,
        );
        assertEquals(await store.artifacts.read(epic.planId, "integration-report.md"), reportAfterContextEdit);

        await checkoutPlanLifecycle.open(fixture.root)!.archive(epic.planId, {
            expectedRevision: editedEpic.revision,
            force: true,
        });
        const planReadError = await assertRejects(() => store.read(epic.planId), PlanNotFoundError);
        const artifactReadError = await assertRejects(
            () => store.artifacts.read(epic.planId, "integration-report.md"),
            PlanNotFoundError,
        );
        const artifactSaveError = await assertRejects(
            () => store.artifacts.save(epic.planId, "integration-report.md", "# Archived report"),
            PlanNotFoundError,
        );
        assertEquals(planReadError.constructor, PlanNotFoundError);
        assertEquals(artifactReadError.constructor, PlanNotFoundError);
        assertEquals(artifactSaveError.constructor, PlanNotFoundError);
    } finally {
        await Promise.all([fixture.cleanup(), other.cleanup()]);
    }
});

test("artifact revisions ignore an edit to a conflicting checkout report", async () => {
    const fixture = await packageFixture();
    try {
        const store = checkoutPlanStore.open(fixture.root)!;
        const epic = await store.create({
            planName: "epic",
            contextMarkdown: "# Epic",
            definition: { classification: "PROJECT" },
        });
        const { artifacts } = store;
        const saved = await artifacts.save(epic.planId, "integration-report.md", "\ufeff# First report\n");
        const checkout = join(fixture.root, "docs/plans/epic");
        await fsMkdir(checkout, { recursive: true });
        const physicalPath = join(checkout, "integration-report.md");
        await fsWriteFile(physicalPath, "# Checkout edit\n");
        assertEquals(await artifacts.read(epic.planId, "integration-report.md"), saved);
        const updated = await artifacts.save(epic.planId, "integration-report.md", "# Store edit\n", saved.revision);
        await assertRejects(
            () => artifacts.save(epic.planId, "integration-report.md", "# Stale report", saved.revision),
            StalePlanWriteError,
        );
        assertEquals(await artifacts.read(epic.planId, "integration-report.md"), updated);
        assertEquals(await fsReadFile(physicalPath, "utf8"), "# Checkout edit\n");
    } finally {
        await fixture.cleanup();
    }
});

test("bound Manual QA uses exact Plan IDs and leaves absent artifacts untouched on lookup", async () => {
    const fixture = await packageFixture();
    const epicId = plans.identity.parse("retained.epic")!;
    const childId = plans.identity.parse("01-retained.child")!;
    const childAlias = plans.identity.parse("retained.child")!;
    try {
        const { root, identity } = fixture;
        await seedPlan(root, "epic", "# Epic", { planId: epicId, classification: "PROJECT" });
        await seedPlan(root, "epic/01-one", "# One", {
            planId: childId,
            classification: "PLANNED_CHANGE",
            parentPlan: "epic",
        });
        await seedPlanAttemptReference(root, "epic/01-one", "recorded-attempt");
        const { artifacts } = checkoutPlanStore.open(root)!;
        const relativePath = `plans/${epicId}/manual-qa.md`;
        const before = await read(identity, epicId);
        assertEquals(await artifacts.findManualQaSection(epicId, childId), { exists: false, relativePath });
        await assertRejects(() => artifacts.findManualQaSection(epicId, childAlias), PlanNotFoundError);
        assertEquals(await read(identity, epicId), before);
        const section = {
            childHeading: "01 — One",
            checklistMarkdown: "Manual verification steps for epic/01-one\n\n- [ ] Verify",
        };
        assertEquals(await artifacts.appendManualQaSection(epicId, childId, section), {
            status: "recorded",
            relativePath,
        });
        assertEquals(await artifacts.findManualQaSection(epicId, childId), { exists: true, relativePath });
        assertEquals(await artifacts.appendManualQaSection(epicId, childId, section), {
            status: "already_present",
            relativePath,
        });
    } finally {
        await fixture.cleanup();
    }
});

test("retained QA does not write to an Epic that reused the selected name", async () => {
    await withEpicFixture(async (root) => {
        const artifacts = await workflowEpicArtifacts(root, "epic");
        await fsWriteFile(
            join(root, "docs", "plans", "epic.md"),
            plans.documents.create("# Replacement Epic", { planId: "epic.replacement", classification: "PROJECT" }),
        );

        await assertRejects(
            () =>
                artifacts.appendManualQaSection("epic/01-one", {
                    childHeading: "Check",
                    checklistMarkdown: "Manual verification steps for epic/01-one\n\n- [ ] Verify",
                }),
            Error,
            "changed before QA preparation",
        );
        await assertRejects(
            () => fsReadFile(join(root, "docs", "plans", "epic", "manual-qa.md"), "utf8"),
            Error,
            "ENOENT",
        );
    }, "epic.original");
});
