import { test } from "node:test";
import { deepEqual, equal } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
    inspectPlanStoreImports,
    inspectPlanFormatGraph,
    inspectPlanFilesystemAccess,
} from "./check-plan-store-boundary.ts";

test("Plan boundary catches static imports, reexports, type queries and constructed dynamic imports", () => {
    const cases = [
        'import { readPlanPackage as hidden } from "@runwield/plans/package-storage";',
        'import { openShareAttemptJournal } from "@runwield/plans/share-attempt-journal";',
        'import { projectPlanDocuments } from "@runwield/plans/project-plan-documents";',
        'export * from "../plan-store/workflows.ts";',
        'type Hidden = import("@runwield/plans/package-storage").LoadedPlanPackage;',
        'await import("@runwield/plans/package-storage");',
        'require("../plan-store.js");',
        'const base = "@runwield/plans/"; await import(`${base}package-storage`);',
        'const target = "@runwield/plans/" + "package-storage"; await import(target);',
        'export { readPlanPackage as publicRead } from "@runwield/plans/package-storage";',
    ];
    for (const source of cases) equal(inspectPlanStoreImports("src/tools/example.ts", source).length, 1, source);
});

test("Plan boundary permits public operations, pure formatting and explicit private owner membership", () => {
    equal(
        inspectPlanStoreImports("src/tools/example.ts", 'import { openProjectPlanStore } from "@runwield/plans/store";')
            .length,
        0,
    );
    equal(
        inspectPlanStoreImports(
            "src/tools/example.ts",
            'import type { ProjectPlanStore } from "@runwield/plans/store";',
        ).length,
        0,
    );
    equal(
        inspectPlanStoreImports(
            "src/tools/example.ts",
            'import { parsePlanFrontMatter } from "@runwield/plans/format";',
        ).length,
        0,
    );
    equal(
        inspectPlanStoreImports(
            "packages/plans/checkout-lifecycle-events.ts",
            'import { updatePlanFrontMatter } from "@runwield/plans/checkout-plan-writes";',
        ).length,
        0,
    );
    equal(
        inspectPlanStoreImports("src/tools/example.ts", 'export * from "@runwield/plans/checkout-execution-documents";')
            .length,
        1,
    );
});

const epicDeliveryEntry = "@runwield/plans/checkout-epic-delivery";
const epicDeliveryMenu = "apps/cli/cmd/load-plan/plan-epic-flow.ts";
const epicIntegrationWorkflow = "packages/workflow/epic-integration.ts";

test("Epic delivery exposes the passive state read to the checkout menu", () => {
    const read = `import { readEpicDeliveryState } from "${epicDeliveryEntry}";`;
    equal(inspectPlanStoreImports(epicDeliveryMenu, read).length, 0);
    equal(inspectPlanStoreImports(epicDeliveryMenu, `export * from "${epicDeliveryEntry}";`).length, 1);
});

for (const operation of ["observeEpicDelivery", "readEpicIntegrationReview"]) {
    test(`Epic delivery reserves ${operation} for the integration workflow`, () => {
        const proof = `import { ${operation} } from "${epicDeliveryEntry}";`;
        equal(inspectPlanStoreImports(epicDeliveryMenu, proof).length, 1);
        equal(inspectPlanStoreImports(epicIntegrationWorkflow, proof).length, 0);
    });
}

test("checkout workflow preparation has one public Plans entry point", () => {
    const file = "src/tools/example.ts";
    const entry = "@runwield/plans/checkout-workflow-preparation";
    equal(inspectPlanStoreImports(file, `import { checkoutWorkflowPreparation } from "${entry}";`).length, 0);
    for (const source of [
        `export { checkoutWorkflowPreparation } from "${entry}";`,
        'import { checkoutWorkflowPreparation } from "../../packages/plans/checkout-workflow-preparation.ts";',
        'import { preparePlanWorkflow } from "../plan-store/preparation.ts";',
    ]) {
        equal(inspectPlanStoreImports(file, source).length, 1, source);
    }
});

test("only named checkout write adapters can import their assigned write operations", () => {
    const entry = "@runwield/plans/checkout-plan-writes";
    for (const [file, source] of [
        ["packages/plans/checkout-lifecycle-events.ts", `import { updatePlanFrontMatter } from "${entry}";`],
        ["packages/plans/agent-files.ts", `import { writePlanMarkdownWithRevisionLocked } from "${entry}";`],
    ]) {
        equal(inspectPlanStoreImports(file, source).length, 0, source);
    }
    for (const [file, source] of [
        ["packages/plans/agent-files.ts", `import { updateRetainedPlanFrontMatter } from "${entry}";`],
        ["apps/workspace/example.ts", `import { updatePlanFrontMatter } from "${entry}";`],
        ["src/plan-store/index.ts", `export { updatePlanFrontMatter } from "${entry}";`],
        ["packages/plans/checkout-lifecycle-events.ts", `await import("${entry}");`],
        [
            "packages/plans/checkout-transitions.ts",
            'import { writeObservedCheckoutMarkdown } from "./checkout-markdown.ts";',
        ],
    ]) {
        equal(inspectPlanStoreImports(file, source).length, 1, source);
    }
});

test("checkout transaction hosts only import their named effects and qualification stays private", () => {
    const entry = "@runwield/plans/checkout-transitions";
    const qualification = "@runwield/plans/testing/checkout-transitions";
    for (const [file, source] of [
        ["packages/workflow/execution-start.ts", `import { runExecutionPreparationTransition } from "${entry}";`],
        [
            "test-support/integration/workflow/state-transition.test.ts",
            `import { runPlanFrontMatterTransition } from "${qualification}";`,
        ],
    ]) {
        equal(inspectPlanStoreImports(file, source).length, 0, source);
    }
    for (const [file, source] of [
        ["packages/workflow/execution-start.ts", `import { runRecoveryTransition } from "${entry}";`],
        ["apps/workspace/browser/example.ts", `import { runExecutionPreparationTransition } from "${entry}";`],
        ["packages/workflow/execution-start.ts", `await import("${entry}");`],
        ["src/plan-store/index.ts", `export { runRecoveryTransition } from "${entry}";`],
        ["src/tools/example.ts", `import { runPlanFrontMatterTransition } from "${qualification}";`],
        [
            "src/tools/example.ts",
            'import { runPlanFrontMatterTransition } from "../../packages/plans/checkout-transitions.ts";',
        ],
    ]) {
        equal(inspectPlanStoreImports(file, source).length, 1, source);
    }
});

test("Plan journals expose the diagnostic location without recovery drivers", async () => {
    const entry = "@runwield/plans/transition-journal";
    equal(
        inspectPlanStoreImports("src/plan-store/doctor.ts", `import { getTransitionJournalDir } from "${entry}";`)
            .length,
        0,
    );
    for (const member of [
        "recoverOwnerReviewAnswer",
        "recoverAcceptedSequenceReview",
        "writeJournal",
        "removeJournal",
        "compensateSequenceMetadata",
        "runSequenceReviewTransition",
    ]) {
        const source = `import { ${member} } from "${entry}";`;
        equal(inspectPlanStoreImports("src/plan-store/doctor.ts", source).length, 1, source);
    }
    equal(
        inspectPlanStoreImports("src/tools/example.ts", `import { getTransitionJournalDir } from "${entry}";`).length,
        1,
    );
    equal(
        Object.keys(await import("@runwield/plans/transition-journal"))
            .sort()
            .join(","),
        "getTransitionJournalDir",
    );
});

test("applications import Plan catalog types through the package entry", () => {
    const app = "src/tools/example.ts";
    const entry = 'import type { ArchivedPlanDocument } from "@runwield/plans/project-plan-catalog";';
    const source = 'import type { ArchivedPlanDocument } from "../../packages/plans/project-plan-catalog.ts";';
    const internal = 'import type { ArchivedPlanDocument } from "./project-plan-catalog.ts";';
    equal(inspectPlanStoreImports(app, entry).length, 0);
    equal(inspectPlanStoreImports(app, source).length, 1);
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-documents.ts", internal).length, 0);
});

test("project Work Record and publication operations are restricted to their named adapters", async () => {
    const store = "packages/plans/checkout-plan-presentation.ts";
    const reads = "apps/cli/cmd/wr/index.ts";
    const collections = "@runwield/plans/project-store-collections";
    for (const [adapter, entry, member] of [[reads, collections, "workRecordCollections"]]) {
        const named = `import { ${member} as operation } from "${entry}";`;
        const relative = adapter.startsWith("packages/plans/")
            ? entry.replace("@runwield/plans/", "./") + ".ts"
            : entry.replace("@runwield/", adapter === reads ? "../../../../packages/" : "../../packages/") + ".ts";
        equal(inspectPlanStoreImports(adapter, named).length, 0, named);
        equal(
            inspectPlanStoreImports(adapter, named.replace(entry, relative)).length,
            adapter.startsWith("packages/plans/") ? 0 : 1,
            named,
        );
        equal(inspectPlanStoreImports(adapter, `await import("${entry}");`).length, 1, named);
        equal(inspectPlanStoreImports(adapter, `import.meta.resolve("${entry}");`).length, 1, named);
        equal(inspectPlanStoreImports(adapter, `import * as operations from "${entry}";`).length, 1, named);
        equal(inspectPlanStoreImports("src/tools/example.ts", named).length, 1, named);
        equal(
            inspectPlanStoreImports("src/plan-store/index.ts", `export { ${member} } from "${entry}";`).length,
            1,
            named,
        );
    }
    const collectionBinder = `import { bindProjectPlanStoreCollections } from "${collections}";`;
    equal(
        inspectPlanStoreImports(
            "packages/plans/project-plan-authoring.ts",
            collectionBinder.replace(collections, "./project-store-collections.ts"),
        ).length,
        0,
    );
    equal(inspectPlanStoreImports(store, collectionBinder).length, 1);
    equal(inspectPlanStoreImports(reads, collectionBinder).length, 1);
    equal(inspectPlanStoreImports(store, `import { workRecordCollections } from "${collections}";`).length, 1);
    equal(
        inspectPlanStoreImports(
            "src/tools/example.ts",
            'import { workRecordIndex } from "@runwield/plans/work-record-index";',
        ).length,
        0,
    );
    equal(
        inspectPlanStoreImports(
            "src/tools/example.ts",
            'import { inspectWorkRecordIndex } from "@runwield/plans/testing/work-record-index";',
        ).length,
        1,
    );
    const exported = Object.keys(await import("@runwield/plans/project-store-collections")).sort();
    equal(exported.join(","), "bindProjectPlanStoreCollections,workRecordCollections");
});

test("public Plan entries reject direct lifecycle writes and renamed reexports", () => {
    const cases = [
        'export { archivePlan as archive } from "./checkout-archive/operations.ts";',
        'export { archivePlan as archive } from "./barrel.ts";',
        'export { archivePlan as openProjectPlanStore } from "./barrel.ts";',
        'export { onboardExternalPlan } from "./barrel.ts";',
        'export * from "./barrel.ts";',
        'import { archivePlan } from "./barrel.ts"; export { archivePlan as archive };',
        'export { recordPlanEvent } from "@runwield/plans/checkout-lifecycle-events";',
    ];
    for (const file of ["packages/plans/store.ts", "packages/plans/checkout-plan-editing.ts"])
        for (const source of cases) equal(inspectPlanStoreImports(file, source).length > 0, true, source);
    equal(
        inspectPlanStoreImports(
            "packages/plans/checkout-plan-editing.ts",
            'export { onboardExternalPlan } from "./checkout-plan-mutations.ts";',
        ).length,
        0,
    );
});

test("the Plan facade rejects aliased or private owner exports", () => {
    const facade = "src/plan-store/index.ts";
    const forbidden = [
        'import { recordPlanEvent as event } from "@runwield/plans/checkout-lifecycle-events"; export { event as write };',
        'export { applyWorkflowPlanEvent as event } from "./project-lifecycle.ts";',
        'export { checkoutPlanArchive as archive } from "@runwield/plans/checkout-archive";',
        'export { archivePlanPackage } from "@runwield/plans/package-storage";',
        'export { restorePlanPackage } from "@runwield/plans/package-storage";',
        'export { archivePlanPackage as archive } from "@runwield/plans/package-storage";',
        'export { restorePlanPackage as restore } from "../../packages/plans/package-storage.ts";',
        'export { RetainedPlanReviewVersions as Retained } from "@runwield/plans/live-review";',
        'export type { SerializedPlanReviewVersion as Token } from "@runwield/plans/live-review";',
        'import type { SerializedPlanReviewVersion as Token } from "@runwield/plans/live-review"; export type { Token };',
        'export * as review from "@runwield/plans/live-review";',
        'export const driver = await import("@runwield/plans/live-review");',
        'export { inspectCollaborationOperationResult } from "@runwield/plans/collaboration-operation-receipts";',
    ];
    for (const source of forbidden) equal(inspectPlanStoreImports(facade, source).length > 0, true, source);
    equal(
        inspectPlanStoreImports(
            "apps/cli/cmd/load-plan/plan-hold.ts",
            'import { applyWorkflowPlanEvent as apply } from "../../../../src/plan-store/project-lifecycle.ts";',
        ).length,
        1,
    );
});

test("Project and checkout lifecycle callers use the public Plans entry point", async () => {
    const workflow = "src/shared/workflow/validation-context.ts";
    const runtime = "packages/session-runtime/runtime/workflows.ts";
    const facade = "src/plan-store/index.ts";
    for (const [file, source] of [
        [workflow, 'import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";'],
        [workflow, 'import type { WorkflowPlanEvent } from "@runwield/plans/project-lifecycle";'],
        [runtime, 'const { checkoutPlanLifecycle } = await import("@runwield/plans/project-lifecycle");'],
    ])
        equal(inspectPlanStoreImports(file, source).length, 0, source);
    for (const [file, source] of [
        [workflow, 'import { checkoutPlanLifecycle } from "../../../packages/plans/project-lifecycle.ts";'],
        [workflow, 'import { openProjectPlanLifecycle } from "../../plan-store/index.ts";'],
        [workflow, 'type Event = import("../../plan-store/project-lifecycle.ts").WorkflowPlanEvent;'],
        [runtime, 'const { applyWorkflowPlanEvent } = await import("../../../src/plan-store/project-lifecycle.ts");'],
        [facade, 'export { checkoutPlanLifecycle as lifecycle } from "@runwield/plans/project-lifecycle";'],
        [workflow, 'import { recordPlanEvent } from "@runwield/plans/checkout-lifecycle-events";'],
    ])
        equal(inspectPlanStoreImports(file, source).length, 1, source);
    const lifecycle = await import("@runwield/plans/project-lifecycle");
    equal(Object.keys(lifecycle).sort().join(","), "checkoutPlanLifecycle,openProjectPlanLifecycle");
    equal(
        Object.keys(lifecycle.checkoutPlanLifecycle).sort().join(","),
        "applyObservedEvent,applyObservedEventAndRead,applyWorkflowEvent,commitObservedEvent,observe,open",
    );
});

test("only the Plan store can use its filesystem drivers and retained evidence", () => {
    for (const entry of [
        "file-snapshots",
        "artifact-files",
        "publication-files",
        "project-plan-files",
        "package-storage",
        "checkout-locks",
        "checkout-plan-read",
        "workflow-controller",
        "lifecycle-metadata",
        "operation-receipts",
        "collaboration-operation-receipts",
    ]) {
        const source = `import * as driver from "@runwield/plans/${entry}";`;
        equal(inspectPlanStoreImports("packages/plans/package-storage.ts", source).length, 0, entry);
        equal(inspectPlanStoreImports("src/tools/example.ts", source).length, 1, entry);
        equal(inspectPlanStoreImports("packages/plans/index.ts", source).length, 1, entry);
    }
});

interface PlansPackageManifest {
    exports: Record<string, string>;
}

test("native lock and controller entry points expose only the operations their adapters use", async () => {
    deepEqual(Object.keys(await import("@runwield/plans/checkout-locks")).sort(), [
        "withOrderedTransitionResources",
        "withPlanCatalogLock",
        "withPlanLock",
    ]);
    deepEqual(Object.keys(await import("@runwield/plans/workflow-controller")).sort(), [
        "assertControllerDocumentAvailable",
        "controllerRecordPath",
        "inspectControllerDocumentWorktrees",
        "inspectControllerView",
        "listControllerDocumentWorktrees",
        "prepareControllerView",
        "readControllerRecord",
        "writeControllerState",
    ]);
    const manifest: PlansPackageManifest = JSON.parse(
        await readFile(new URL("../packages/plans/package.json", import.meta.url), "utf8"),
    );
    equal(Object.hasOwn(manifest.exports, "./checkout-rollback"), false);
    for (const source of [
        'import { restoreOwnPlanWrite } from "../../packages/plans/checkout-rollback.ts";',
        'import { restoreOwnControllerWrite, withControllerWriteTracking } from "../../packages/plans/workflow-controller.ts";',
        'import { transitionResourceKey, withCheckoutPlanLock, withCheckoutCatalogLock } from "../../packages/plans/checkout-locks.ts";',
    ]) {
        equal(inspectPlanStoreImports("src/tools/example.ts", source).length, 1, source);
    }
    equal(
        inspectPlanStoreImports(
            "packages/plans/individual-review.ts",
            'import { withOrderedTransitionResources } from "./checkout-locks.ts";',
        ).length,
        0,
    );
});

test("checkout execution reads only its two controller queries", () => {
    const facade = "packages/plans/checkout-execution.ts";
    const driver = 'from "./workflow-controller.ts";';
    equal(
        inspectPlanStoreImports(
            facade,
            `export { readControllerWorktree as readPlanExecution, listControllerDocumentWorktrees as listPlanExecutionDocuments } ${driver}`,
        ).length,
        0,
    );
    equal(inspectPlanStoreImports(facade, `export { writeControllerState } ${driver}`).length, 1);
});

test("checkout execution binding recovery has one Plans entry point", async () => {
    const consumer = "packages/workflow/validation-execution-context.ts";
    const entry = "@runwield/plans/checkout-execution";
    const grouped = `import { checkoutExecutionBindings, type CheckoutExecutionBindings } from "${entry}";`;
    equal(inspectPlanStoreImports(consumer, grouped).length, 0);
    for (const source of [
        grouped.replace("import", "export"),
        grouped.replace(entry, "../plans/checkout-execution.ts"),
        `import { restoreNonGit, reconcileWorktree } from "${entry}";`,
    ])
        equal(inspectPlanStoreImports(consumer, source).length, 1, source);
    const execution = await import("@runwield/plans/checkout-execution");
    deepEqual(Object.keys(execution).sort(), [
        "checkoutExecutionBindings",
        "listPlanExecutionDocuments",
        "readPlanExecution",
    ]);
    deepEqual(Object.keys(execution.checkoutExecutionBindings), ["restoreNonGit", "reconcileWorktree"]);
});

test("the application facade keeps child receipts and authoring private", () => {
    const facade = "src/plan-store/index.ts";
    const driver = 'from "@runwield/plans/operation-receipts";';
    for (const statement of [
        "export { readChildAuthoringResult }",
        "export { type SavedChildFeaturePlan, readChildAuthoringResult }",
        "export type { SavedChildFeaturePlan }",
    ])
        equal(inspectPlanStoreImports(facade, `${statement} ${driver}`).length > 0, true, statement);
    equal(inspectPlanStoreImports(facade, 'export type { SavedChildFeaturePlan } from "./children.ts";').length, 1);
});

test("only the designated Plan document adapters can import the canonical document driver", () => {
    const entry = "@runwield/plans/project-plan-documents";
    const driver = `import { projectPlanDocuments as documents } from "${entry}";`;
    for (const file of [
        "packages/plans/agent-files.ts",
        "packages/plans/registered-documents.ts",
        "packages/plans/checkout-plan-documents.ts",
        "packages/plans/checkout-plan-updates.ts",
    ])
        equal(inspectPlanStoreImports(file, driver).length, 0, file);
    equal(inspectPlanStoreImports("src/plan-store/documents.ts", driver).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/managed.ts", driver).length, 1);
    equal(
        inspectPlanStoreImports("packages/plans/checkout-plan-presentation.ts", `await import("${entry}");`).length,
        1,
    );
    equal(inspectPlanStoreImports("packages/plans/project-plan-authoring.ts", driver).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/index.ts", driver.replace("import", "export")).length, 1);
});

test("the package composes bound artifacts and legacy workflow callers use the named adapter", async () => {
    const entry = "@runwield/plans/workflow-epic-artifacts";
    const composition = "packages/plans/project-plan-authoring.ts";
    const binder = 'import { bindProjectPlanArtifacts } from "./project-plan-artifacts.ts";';
    const workflow = `import { workflowEpicArtifacts } from "${entry}";`;
    equal(inspectPlanStoreImports(composition, binder).length, 0);
    equal(inspectPlanStoreImports(composition, 'import * as artifacts from "./project-plan-artifacts.ts";').length, 1);
    const appBinder = binder.replace("./project-plan-artifacts.ts", "../../packages/plans/project-plan-artifacts.ts");
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-presentation.ts", appBinder).length, 1);
    equal(inspectPlanStoreImports("packages/session-runtime/qa-checklist-generated.ts", workflow).length, 0);
    equal(inspectPlanStoreImports("packages/session-runtime/qa-checklist-generated.ts", appBinder).length, 1);
    equal(inspectPlanStoreImports("apps/workspace/example.ts", workflow).length, 1);
    deepEqual(Object.keys(await import("@runwield/plans/workflow-epic-artifacts")), ["workflowEpicArtifacts"]);
});

test("Plan authoring adapters import only their named operations", async () => {
    const entry = "@runwield/plans/project-plan-authoring";
    const driver = `import { projectPlanAuthoring as authoring } from "${entry}";`;
    const legacy = `import { saveLocalPulledPlan } from "${entry}";`;
    const checkout = `import { authorCheckoutPlan } from "${entry}";`;
    const unbound = `import { saveCanonicalPlan, canonicalPlanAuthoring } from "${entry}";`;
    const binder = `import { bindProjectPlanStoreOperations as bind } from "${entry}";`;
    const hostFile = "src/plan-store/project-service.ts";
    const storeFile = "packages/plans/checkout-plan-store.ts";
    equal(inspectPlanStoreImports(hostFile, driver).length, 1);
    equal(inspectPlanStoreImports(hostFile, binder).length, 1);
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-presentation.ts", binder).length, 1);
    equal(inspectPlanStoreImports(storeFile, binder.replace(entry, "./project-plan-authoring.ts")).length, 0);
    equal(inspectPlanStoreImports(storeFile, driver).length, 1);
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-mutations.ts", legacy).length, 0);
    equal(inspectPlanStoreImports("test-support/integration/tools/plan-written.test.ts", checkout).length, 0);
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-import.ts", driver).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/project-service.ts", legacy).length, 1);
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-mutations.ts", unbound).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/project-service.ts", `await import("${entry}");`).length, 1);
    equal(inspectPlanStoreImports("packages/plans/index.ts", 'export * from "./project-plan-authoring.ts";').length, 1);
    const exports = await import("@runwield/plans/project-plan-authoring");
    deepEqual(Object.keys(exports).sort(), [
        "authorCheckoutPlan",
        "authoredPackageDefinition",
        "bindProjectPlanStoreOperations",
        "saveLocalPlan",
        "saveLocalPulledPlan",
    ]);
});

test("checkout Work Record delivery exposes only its grouped entry point", () => {
    const path = "packages/workflow/host-turn.ts";
    const entry = "@runwield/plans/checkout-work-records";
    equal(inspectPlanStoreImports(path, `import { checkoutWorkRecords } from "${entry}";`).length, 0);
    equal(inspectPlanStoreImports(path, `import * as records from "${entry}";`).length, 1);
    equal(
        inspectPlanStoreImports(path, 'import { checkoutWorkRecords } from "../plans/checkout-work-records.ts";')
            .length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            path,
            'import { preparePublishedWorkRecordSource } from "../plans/published-recording-source.ts";',
        ).length,
        1,
    );
    for (const source of [
        'import { settlePlanPublicationRecording } from "../../src/plan-store/index.ts";',
        'await import("../../src/plan-store/publication.ts");',
        'import { settlePreparedRecord } from "@runwield/plans/prepared-work-record";',
        'await import("@runwield/plans/prepared-work-record");',
        'import { readPlanPackagePublicationForCheckout } from "@runwield/plans/package-storage";',
    ])
        equal(inspectPlanStoreImports(path, source).length, 1, source);
});

test("Work Record recording contracts are public and the source writer stays inside Plans", () => {
    const consumer = "apps/workspace/src/records.ts";
    equal(
        inspectPlanStoreImports(
            consumer,
            'import { checkoutWorkRecords, type WorkRecordRecordingIntent, type WorkRecordBackfillPreview } from "@runwield/plans/checkout-work-records";',
        ).length,
        0,
    );
    equal(
        inspectPlanStoreImports(
            consumer,
            'import { generateWorkRecordForSource } from "../../../packages/plans/work-records/generation.ts";',
        ).length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            "packages/workflow/host-turn.ts",
            'import { evaluateWorkRecordSource } from "../plans/work-records/eligibility.ts";',
        ).length,
        1,
    );
});

test("local Plan owner operations are limited to their named adapters", () => {
    const entry = "@runwield/plans/local-plan-owner";
    const inspection = `import { inspectLocalHomeStore as inspect } from "${entry}";`;
    const mutation = `import { withLocalProjectAction as act } from "${entry}";`;
    const reads = "packages/plans/checkout-plan-documents.ts";
    const store = "packages/plans/checkout-plan-store.ts";
    for (const file of ["packages/plans/checkout-plan-import.ts", reads, "packages/plans/project-plan-authoring.ts"])
        equal(inspectPlanStoreImports(file, inspection).length, 0, file);
    equal(inspectPlanStoreImports(store, mutation).length, 0);
    equal(inspectPlanStoreImports("packages/plans/checkout-archive/operations.ts", mutation).length, 0);
    equal(inspectPlanStoreImports("packages/plans/work-record-store.ts", mutation).length, 0);
    equal(inspectPlanStoreImports(reads, mutation).length, 1);
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-import.ts", mutation).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/index.ts", mutation.replace("import", "export")).length, 1);
    equal(
        inspectPlanStoreImports(
            "packages/plans/checkout-plan-import.ts",
            inspection.replace(entry, "./local-plan-owner.ts"),
        ).length,
        0,
    );
    equal(inspectPlanStoreImports("packages/session-runtime/plan-written-tool.ts", inspection).length, 1);
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-import.ts", `await import("${entry}");`).length, 1);
    equal(inspectPlanStoreImports("packages/plans/index.ts", 'export * from "./local-plan-owner.ts";').length, 1);
});

test("the retained execution reader stays private to the Plan owner and independent of the application", () => {
    for (const module of ["checkout-controller", "execution-git-snapshot"]) {
        const reader = `packages/plans/${module}.ts`;
        const relativeImport = `await import("../../${reader}");`;
        equal(
            inspectPlanStoreImports("packages/plans/checkout-plan-resolution.ts", `await import("./${module}.ts");`)
                .length,
            0,
            module,
        );
        equal(inspectPlanStoreImports("src/tools/example.ts", relativeImport).length, 1, module);
        equal(inspectPlanStoreImports("src/tools/example.test.ts", relativeImport).length, 1, module);
        equal(inspectPlanStoreImports(reader, 'import "../../src/plan-store/index.ts";').length > 0, true, module);
        const graph = new Map([["packages/plans/index.ts", `export * from "./${module}.ts";`]]);
        equal(inspectPlanFormatGraph(graph).length, 1, module);
    }
});

test("tests in the Plan owner directory require exact driver qualification", () => {
    const specifier = 'await import("@runwield/plans/package-storage");';
    equal(inspectPlanStoreImports("src/plan-store/unqualified.test.ts", specifier).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/unqualified.integration.ts", specifier).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/testing/unqualified.ts", specifier).length, 1);
    equal(inspectPlanStoreImports("test-support/integration/plans/operations.test.ts", specifier).length, 0);
});

test("only collaboration operations and qualified fixtures can import the shared Plan lock bypass", () => {
    const entry = "@runwield/plans/collaboration-lock";
    const bypass = `import { COLLABORATION_LOCK_BYPASS as bypass } from "${entry}";`;
    const check = `import { assertSharedPlanWriteAllowed } from "${entry}";`;
    const review = "packages/browser-review/plan-review.ts";
    const workspace = "apps/workspace/server/plan-adapter.ts";
    const share = "packages/plans/collaboration/share.ts";
    equal(inspectPlanStoreImports(share, bypass).length, 0);
    equal(inspectPlanStoreImports("apps/cli/cmd/plans/collaboration-commands.integration.test.ts", bypass).length, 0);
    equal(inspectPlanStoreImports("packages/plans/collaboration-lock.test.ts", check).length, 0);
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-import.ts", check).length, 0);
    equal(inspectPlanStoreImports("packages/plans/project-plan-files.ts", check).length, 0);
    equal(inspectPlanStoreImports(review, check).length, 0);
    equal(
        inspectPlanStoreImports(
            workspace,
            `import { isSharedPlanLocked, SHARED_PLAN_LOCK_REPAIR, SharedPlanLockError } from "${entry}";`,
        ).length,
        0,
    );
    for (const file of [
        review,
        workspace,
        "packages/plans/checkout-plan-import.ts",
        "packages/plans/collaboration/sharing.ts",
        "src/plan-store/unqualified.test.ts",
        "src/tools/example.ts",
        "packages/plans/collaboration-lock.test.ts",
        "packages/plans/project-plan-files.ts",
    ]) {
        equal(inspectPlanStoreImports(file, bypass).length, 1, file);
    }
    equal(inspectPlanStoreImports("src/tools/example.ts", check).length, 1);
    for (const source of [
        `import * as lock from "${entry}";`,
        `await import("${entry}");`,
        `export { COLLABORATION_LOCK_BYPASS } from "${entry}";`,
    ]) {
        equal(inspectPlanStoreImports(review, source).length, 1, source);
        equal(inspectPlanStoreImports(share, source).length, 1, source);
    }
    equal(inspectPlanStoreImports(review, 'export * from "../plans/collaboration-lock.ts";').length, 1);
    equal(inspectPlanStoreImports(share, 'export * from "../../../packages/plans/collaboration-lock.ts";').length, 1);
});

test("the public Project Plan store excludes driver values", async () => {
    const file = "packages/plans/store.ts";
    for (const source of [
        'export * from "./package-storage.ts";',
        'export { PlanNotFoundError } from "./package-storage.ts";',
        'export { StalePlanWriteError as PlanNotFoundError } from "./store-errors.ts";',
        'export { readPlanPackage as openProjectPlanStore } from "./package-storage.ts";',
        'import { readPlanPackage } from "./package-storage.ts"; export { readPlanPackage };',
    ]) {
        equal(inspectPlanStoreImports(file, source).length, 1, source);
    }
    equal(inspectPlanStoreImports(file, 'export type { PackageWorkflowInput } from "./package-storage.ts";').length, 0);
    const errors = 'export { PlanNotFoundError, StalePlanBodyError, StalePlanWriteError } from "./store-errors.ts";';
    equal(inspectPlanStoreImports(file, errors).length, 0);
    const store = await import("@runwield/plans/store");
    equal(
        Object.keys(store).sort().join(","),
        "PlanNotFoundError,StalePlanBodyError,StalePlanWriteError,openProjectPlanStore",
    );
    equal("PlanNotFoundError" in (await import("@runwield/plans")), false);
});

test("only named checkout hosts can import the grouped checkout Plan store", async () => {
    const entry = "@runwield/plans/checkout-plan-store";
    const source = `import { checkoutPlanStore } from "${entry}";`;
    const host = "packages/plans/checkout-plan-presentation.ts";
    equal(inspectPlanStoreImports(host, source).length, 0);
    equal(inspectPlanStoreImports("apps/cli/cmd/plans/history.ts", source).length, 0);
    equal(inspectPlanStoreImports("apps/workspace/example.ts", source).length, 1);
    equal(inspectPlanStoreImports("packages/plans/store.ts", source).length, 1);
    equal(
        inspectPlanStoreImports(host, source.replace(entry, "../../packages/plans/checkout-plan-store.ts")).length,
        1,
    );
    equal(inspectPlanStoreImports(host, source.replace("import", "export")).length > 0, true);
    equal(inspectPlanStoreImports(host, `await import("${entry}");`).length, 1);
    deepEqual(Object.keys(await import("@runwield/plans/checkout-plan-store")), ["checkoutPlanStore"]);
});

test("only named submission hosts can import the scoped checkout Plan submission entry", async () => {
    const entry = "@runwield/plans/checkout-plan-submission";
    const source = `import { readPlanSubmissionRevision, withPlanSubmission, type PlanSubmissionDocument } from "${entry}";`;
    for (const host of [
        "packages/session-runtime/plan-written-tool.ts",
        "packages/connect/coordinator.ts",
        "test-support/integration/plans/checkout-plan-store.test.ts",
    ]) {
        equal(inspectPlanStoreImports(host, source).length, 0, host);
        equal(inspectPlanStoreImports(host, `await import("${entry}");`).length, 1, host);
    }
    for (const location of [
        "../plans/checkout-plan-submission.ts",
        "../../src/plan-store/authoring.ts",
        "../../src/plan-store/index.ts",
    ]) {
        equal(
            inspectPlanStoreImports("packages/session-runtime/plan-written-tool.ts", source.replace(entry, location))
                .length,
            1,
            location,
        );
    }
    for (const file of ["src/plan-store/index.ts", "packages/plans/index.ts"]) {
        equal(inspectPlanStoreImports(file, `export { withPlanSubmission } from "${entry}";`).length, 1, file);
    }
    equal(inspectPlanStoreImports("packages/workflow/checkout.ts", source).length, 1);
    equal(
        inspectPlanStoreImports(
            "packages/session-runtime/plan-written-tool.ts",
            'import { saveCheckoutSubmissionDefinition } from "@runwield/plans/checkout-plan-writes";',
        ).length,
        1,
    );
    deepEqual(Object.keys(await import("@runwield/plans/checkout-plan-submission")), [
        "readPlanSubmissionRevision",
        "withPlanSubmission",
    ]);
});

test("only the Plan store can bind a Project's Plan owner", async () => {
    const entry = "@runwield/plans/project-store-binding";
    const source = `import { bindProjectPlanStore } from "${entry}";`;
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-presentation.ts", source).length, 0);
    equal(inspectPlanStoreImports("src/tools/example.ts", source).length, 1);
    equal(inspectPlanStoreImports("packages/plans/index.ts", `export * from "${entry}";`).length, 1);
    const facade = "src/plan-store/index.ts";
    equal(inspectPlanStoreImports(facade, `export { bindProjectPlanStore } from "${entry}";`).length > 0, true);
    const workflow = "packages/workflow/workflow-project.ts";
    equal(inspectPlanStoreImports(workflow, `import { bindProjectWorkflowPlans } from "${entry}";`).length, 0);
    equal(inspectPlanStoreImports(workflow, source).length, 1);
    const binding = await import("@runwield/plans/project-store-binding");
    equal("projectPlanStoreBinding" in binding, false);
});

test("only named Plan adapters can prepare or clear a package workflow scope", () => {
    const entry = "@runwield/plans/project-workflow-scope";
    const workflow = "packages/plans/checkout-workflow-access.ts";
    const store = "packages/plans/checkout-plan-presentation.ts";
    const journal = "packages/plans/transition-journal.ts";
    const readers = `import { currentPackageProject } from "${entry}";`;
    equal(inspectPlanStoreImports(store, readers).length, 0);
    equal(inspectPlanStoreImports("src/tools/example.ts", readers).length, 1);
    for (const name of ["preparePackageWorkflow", "withoutPackageProject"]) {
        const source = `import { ${name} as admission } from "${entry}";`;
        equal(inspectPlanStoreImports(workflow, source).length, 0);
        equal(
            inspectPlanStoreImports("packages/plans/project-workflow-access.ts", source).length,
            name === "preparePackageWorkflow" ? 0 : 1,
        );
        equal(inspectPlanStoreImports(store, source).length, 1);
        equal(inspectPlanStoreImports(journal, source).length, name === "preparePackageWorkflow" ? 0 : 1);
    }
    equal(inspectPlanStoreImports(workflow, `await import("${entry}");`).length, 1);
    equal(inspectPlanStoreImports(store, `import * as scope from "${entry}";`).length, 1);
});

test("checkout access keeps loose bindings within their host adapters", () => {
    const checkoutAccess = "packages/plans/checkout-access.ts";
    const host = "@runwield/plans/checkout-access-host";
    const driver = "./checkout-workflow-access.ts";
    equal(inspectPlanStoreImports(checkoutAccess, `export { checkoutPlanAccess } from "${driver}";`).length, 0);
    equal(inspectPlanStoreImports(checkoutAccess, `export { retainLocalPlanAccess } from "${driver}";`).length, 1);
    const adapter = "packages/plans/checkout-plan-import.ts";
    const binding = `import { retainLocalPlanAccess } from "${host}";`;
    equal(inspectPlanStoreImports(adapter, binding).length, 0);
    equal(inspectPlanStoreImports("src/tools/example.ts", binding).length, 1);
    equal(inspectPlanStoreImports(adapter, `await import("${host}");`).length, 1);
});

test("Work Record authority and filesystem drivers are limited to named imports by their adapters", () => {
    const entry = "@runwield/plans/work-record-files";
    const source = `import { withWorkRecordOwner as enter, withoutWorkRecordOwner } from "${entry}";`;
    equal(inspectPlanStoreImports("packages/plans/project-workflow-scope.ts", source).length, 0);
    equal(inspectPlanStoreImports("test-support/integration/work-records/package-store.test.ts", source).length, 1);
    const requireOwner = `import { requireOwnedWorkRecordFiles as getFiles } from "${entry}";`;
    equal(inspectPlanStoreImports("packages/plans/project-store-collections.ts", requireOwner).length, 0);
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-presentation.ts", requireOwner).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/project-service.ts", requireOwner).length, 1);
    const driver = `import { workRecordFiles } from "${entry}";`;
    equal(inspectPlanStoreImports("src/plan-store/project-service.ts", driver).length, 1);
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-presentation.ts", driver).length, 1);
    const consumer = "src/tools/example.ts";
    for (const name of [
        "currentWorkRecordOwner",
        "ownedWorkRecordFiles",
        "requireOwnedWorkRecordFiles",
        "workRecordFiles",
        "workRecordOwnerLayout",
        "withWorkRecordMutation",
        "withWorkRecordOwner",
        "withoutWorkRecordOwner",
    ]) {
        equal(inspectPlanStoreImports(consumer, `import { ${name} as bypass } from "${entry}";`).length, 1, name);
    }
    equal(inspectPlanStoreImports(consumer, `import * as driver from "${entry}";`).length, 1);
    equal(inspectPlanStoreImports(consumer, `await import("${entry}");`).length, 1);
    equal(inspectPlanStoreImports(consumer, `export { workRecordFiles } from "${entry}";`).length, 1);
    equal(inspectPlanStoreImports(consumer, `type Result = import("${entry}").RecordingPreparation;`).length, 0);
    equal(
        inspectPlanStoreImports(
            consumer,
            'import { workRecordFiles } from "../../packages/plans/work-record-files.ts";',
        ).length,
        1,
    );
    const fixture = "test-support/integration/work-records/test-fixtures/package-record-process.ts";
    const mocked = `const { withWorkRecordOwner } = await import("${entry}");`;
    equal(inspectPlanStoreImports(fixture, mocked).length, 0);
    equal(inspectPlanStoreImports(fixture, `const { workRecordFiles } = await import("${entry}");`).length, 1);
    equal(inspectPlanStoreImports(fixture, `const driver = await import("${entry}");`).length, 1);
    equal(inspectPlanStoreImports(consumer, mocked).length, 1);
});

test("historical attempt data belongs to the Plans reader", () => {
    const entry = "@runwield/plans/managed-retained-execution";
    const caller = "packages/plans/managed-retained-execution-files.ts";
    equal(inspectPlanStoreImports(caller, `import type { RetainedManagedExecution } from "${entry}";`).length, 0);
    equal(inspectPlanStoreImports(caller, `import { withManagedRetainedExecution } from "${entry}";`).length, 1);
});

test("only Plan owners and exact qualifications can select the retained checkout", () => {
    const entry = "@runwield/plans/retained-checkout";
    for (const source of [
        `import { withRetainedCheckoutSource } from "${entry}";`,
        `const retained = await import("${entry}");`,
        `const retainedUrl = import.meta.resolve("${entry}");`,
        'export * from "../../packages/plans/retained-checkout.ts";',
    ]) {
        equal(inspectPlanStoreImports("src/tools/example.ts", source).length, 1, source);
        equal(inspectPlanStoreImports("src/tools/example.test.ts", source).length, 1, source);
    }
    for (const file of [
        "apps/cli/cmd/load-plan/plan-epic-flow.ts",
        "test-support/integration/workflow/planning-worktree-inspection.test.ts",
    ]) {
        equal(
            inspectPlanStoreImports(file, `import { TargetBranchSnapshotUnavailableError } from "${entry}";`).length,
            0,
        );
        equal(inspectPlanStoreImports(file, `import { readRetainedExecutionPlan } from "${entry}";`).length, 1);
        equal(inspectPlanStoreImports(file, `const driver = await import("${entry}");`).length, 1);
    }
    const host = "packages/workflow/validation-execution-context.ts";
    equal(inspectPlanStoreImports(host, `import { findMissingExecutionSnapshot } from "${entry}";`).length, 1);
    equal(
        inspectPlanStoreImports(
            host,
            'import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";',
        ).length,
        0,
    );
    const specifier = `import.meta.resolve("${entry}");`;
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-resolution.ts", specifier).length, 0);
    equal(
        inspectPlanStoreImports(
            "test-support/integration/project-runtime/project-runtime-read-denial.test.ts",
            specifier,
        ).length,
        0,
    );
    equal(
        inspectPlanStoreImports(
            "test-support/integration/plans/testing/retained-plan-fixture.ts",
            'import { bindProjectPlanStore } from "@runwield/plans/project-store-binding";',
        ).length,
        1,
    );
});

test("the Plans package cannot import application code, including type-only imports", () => {
    const file = "packages/plans/lifecycle.ts";
    const source = 'import type { ArchiveRetentionPolicy } from "../../packages/plans/collaboration/settings.ts";';
    equal(inspectPlanStoreImports(file, source).length, 1);
});

test("the public lifecycle and format APIs cannot hide environment I/O", () => {
    const graph = new Map([
        ["packages/plans/index.ts", 'export * from "./lifecycle.ts";'],
        ["packages/plans/lifecycle.ts", 'import { readFileSync } from "node:fs";'],
    ]);
    equal(inspectPlanFormatGraph(graph).length, 1);
});

test("Plan formatting cannot hide persistence behind its pure public facade", () => {
    const graph = new Map([
        ["packages/plans/format.ts", 'export * from "./format/implementation.ts";'],
        ["packages/plans/format/implementation.ts", 'import { loadPlan } from "../../../src/plan-store/index.ts";'],
    ]);
    equal(inspectPlanFormatGraph(graph).length, 1);
    graph.set(
        "packages/plans/format/implementation.ts",
        'import type { PlanFrontMatter } from "../../../src/plan-store/index.ts";',
    );
    equal(inspectPlanFormatGraph(graph).length, 0);
    graph.set("packages/plans/format/implementation.ts", 'import { readFile } from "node:fs/promises";');
    equal(inspectPlanFormatGraph(graph).length, 1);
    graph.set("packages/plans/format/implementation.ts", 'const dependency = "node:fs"; await import(dependency);');
    equal(inspectPlanFormatGraph(graph).length, 1);
});

test("test fixtures cannot become a second production persistence API", () => {
    equal(
        inspectPlanStoreImports(
            "src/tools/example.ts",
            'import { seedPlan } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";',
        ).length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            "src/plan-store/new-operation.ts",
            'import { seedPlan } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";',
        ).length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            "src/tools/new.test.ts",
            'import { seedPlan } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";',
        ).length,
        0,
    );
    equal(
        inspectPlanStoreImports("src/tools/new.test.ts", 'import { updatePlanFrontMatter } from "../plan-store.js";')
            .length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            "src/tools/fixture-proxy.ts",
            'export * from "../../test-support/integration/plans/testing/plan-state-fixture.ts";',
        ).length,
        1,
    );
});

test("direct filesystem Plan access is rejected through aliases and local path variables", () => {
    for (const source of [
        'import { readFile as read } from "node:fs/promises"; await read(planPath);',
        'import { rename as move } from "node:fs/promises"; await move(temporary, planPath);',
        'import fs from "node:fs/promises"; await fs.copyFile(temporary, planPath);',
        'import fs from "node:fs/promises"; const move = fs.rename; await move(temporary, planPath);',
        'import fs from "node:fs/promises"; await fs["link"](temporary, planPath);',
        'const fs = await import("node:fs/promises"); await fs.rename(temporary, planPath);',
        'const { rename: move } = require("node:fs"); move(temporary, planPath);',
        'import { readFile } from "node:fs/promises"; await readFile(join(cwd, receipt.lifecyclePlan.path));',
        'import { readFile } from "node:fs/promises"; await readFile(plan.path);',
        'import { readFile } from "node:fs/promises"; await readFile(join(dir, "plan.wld.json"));',
        "await Bun.write(planPath, content);",
        "await Deno.rename(temporary, planPath);",

        'import fs from "node:fs/promises"; await fs.writeFile(join(root, "docs/plans/p.md"), content);',
        'import { writeFile as write } from "node:fs/promises"; const target = join(root, PLANS_DIR_NAME, "p.md"); await write(target, content);',
    ])
        equal(inspectPlanFilesystemAccess("src/tools/example.ts", source).length, 1);
    equal(
        inspectPlanFilesystemAccess(
            "src/tools/example.ts",
            'import { readFile } from "node:fs/promises"; await readFile(reportPath);',
        ).length,
        0,
    );
});

test("the public Plan store omits historical checkout query exports", async () => {
    const store = {
        ...(await import("@runwield/plans/store")),
        ...(await import("@runwield/plans/checkout-plan-resolution")),
        ...(await import("@runwield/plans/registered-documents")),
    };
    for (const name of [
        "loadPlan",
        "listPlans",
        "listPlanDocuments",
        "findPlanById",
        "findPlanEvidenceById",
        "loadPlanStrict",
        "inspectPlanStrict",
        "loadPlanBodyById",
        "readPlanResourceCatalog",
        "listPlanResources",
        "resolvePlan",
        "findPlansByParent",
        "archivePlan",
        "recordPlanEvent",
        "listArchivedPlans",
        "loadArchivedPlan",
        "restoreArchivedPlan",
        "checkoutPlanLocations",
        "resolveWorkflowPlanLocation",
        "needsSessionPlanningWorktree",
        "recoverMissingExecutionWorktreesForPlanLoading",
        "deleteArchivedPlanUnit",
    ])
        equal(Object.hasOwn(store, name), false, name);
});

test("retention callers use the grouped Plans entry", () => {
    const caller = "apps/cli/cmd/plans/prune.ts";
    for (const source of [
        'import { projectRetention } from "../../../../packages/plans/retention.ts";',
        'import { selectArchivedPlansForPrune } from "../../../../packages/plans/retention/selection.ts";',
        'const driver = await import("../../../../src/plan-store/prune-effects.ts");',
        'import { confirmPruneRequest } from "../../../../src/plan-store/index.ts";',
        'import { getPlanArchiveRetentionPolicy } from "../../../../src/shared/settings.ts";',
        'import { deleteArchivedPlanUnit } from "../../../../src/plan-store.ts";',
    ]) {
        const [violation] = inspectPlanStoreImports(caller, source);
        equal(violation?.message.includes("@runwield/plans/retention"), true, source);
    }
    equal(inspectPlanStoreImports(caller, 'import { projectRetention } from "@runwield/plans/retention";').length, 0);
});

test("checkout archive callers use only named archive operations", () => {
    const caller = "apps/cli/cmd/plans/archive.ts";
    equal(
        inspectPlanStoreImports(caller, 'import { checkoutPlanArchive } from "@runwield/plans/checkout-archive";')
            .length,
        0,
    );
    for (const source of [
        'import { archivePlan } from "../../../../packages/plans/checkout-archive/operations.ts";',
        'import { archivePlan } from "@runwield/plans/testing/checkout-archive";',
        'import { runArchiveTransition } from "@runwield/plans/checkout-transitions";',
        'import * as archive from "@runwield/plans/checkout-archive";',
    ]) {
        equal(inspectPlanStoreImports(caller, source).length, 1, source);
    }
});

test("only qualification code can import Plan mutation fixtures through test support", () => {
    for (const source of [
        'import * as fixture from "../../test-support/integration/plans/testing/plan-query-fixture.ts";',
        'export * from "../../test-support/integration/plans/testing/plan-query-fixture.ts";',
        'const fixture = await import("../../test-support/integration/plans/testing/plan-query-fixture.ts");',
        'const fixture = module.require("../../test-support/integration/plans/testing/plan-query-fixture.js");',
        'const fixture = module["require"]("../../test-support/integration/plans/testing/plan-query-fixture.ts");',
        '/** @import { archivePlan } from "../../test-support/integration/plans/testing/plan-query-fixture.ts" */\nexport const check = 1;',
        'import fixture = require("../../test-support/integration/plans/testing/plan-query-fixture.ts");',
        'await import("../../test-support/integration/plans/testing/plan-query-fixture.ts?raw");',
    ]) {
        const violations = inspectPlanStoreImports("src/tools/example.ts", source);
        equal(violations.length, 1, source);
        equal(violations[0].message.includes("test-only Plan support"), true, source);
        equal(inspectPlanStoreImports("src/tools/example.test.ts", source).length, 0, source);
    }
    equal(
        inspectPlanStoreImports(
            "src/tools/example.test.ts",
            'import * as writes from "../plan-store/checkout-mutations.ts";',
        ).length,
        1,
    );
});

test("retained execution evidence can inspect Plan documents while writes stay under the Plan store", () => {
    const file = "packages/plans/storage-format/retained-execution.ts";
    const path = 'join(root, "docs", "plans", "p.md")';
    for (const operation of ["readFile", "writeFile"]) {
        const source = `import { ${operation} } from "node:fs/promises"; import { join } from "node:path"; ${operation}(${path}, "utf8");`;
        equal(inspectPlanFilesystemAccess(file, source).length, operation === "readFile" ? 0 : 1);
    }
});

test("checkout document readers use the admitted catalog and keep explicit file readers in the host", async () => {
    const consumer = "apps/workspace/example.ts";
    const entry = 'import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";';
    const files = 'import { checkoutPlanDocumentFiles } from "@runwield/plans/checkout-plan-document-files";';
    equal(inspectPlanStoreImports(consumer, entry).length, 0);
    equal(inspectPlanStoreImports(consumer, entry.replace("import", "export")).length, 1);
    const privatePath = entry.replace(
        "@runwield/plans/checkout-plan-documents",
        "../../packages/plans/checkout-plan-documents.ts",
    );
    equal(inspectPlanStoreImports(consumer, privatePath).length, 1);
    equal(inspectPlanStoreImports(consumer, files).length, 1);
    equal(inspectPlanStoreImports("packages/plans/maintenance.ts", files).length, 0);
    const { checkoutPlanDocuments } = await import("@runwield/plans/checkout-plan-documents");
    deepEqual(Object.keys(checkoutPlanDocuments), [
        "open",
        "readChildParent",
        "readPackageDocument",
        "readResource",
        "readDetail",
        "assertReadableResource",
        "readEditorDocument",
        "readLink",
        "readReviewPresentation",
    ]);
});

test("Plan action execution uses the Workflow entry instead of the Plan Store", () => {
    const file = "src/shared/workflow/consumer.ts";
    const entry = "@runwield/workflow/plan-actions";
    equal(inspectPlanStoreImports(file, `import { executePlanAction } from "${entry}";`).length, 0);
    for (const source of [
        'import { executePlanAction as applyAction } from "../../plan-store/index.ts";',
        'const { executePlanAction } = await import("../../plan-store/index.ts");',
        'import { executePlanAction } from "../../plan-store/plan-actions.ts";',
        'import { executePlanAction } from "../../../packages/workflow/plan-actions.ts";',
        `export { executePlanAction } from "${entry}";`,
    ]) {
        equal(inspectPlanStoreImports(file, source).find(({ message }) => message.includes(entry))?.line, 1, source);
    }
});

test("CLI and validation import Plan Doctor directly from the Plans entry point", () => {
    const entry = "@runwield/plans/maintenance";
    for (const [file, privatePath, retiredPath] of [
        [
            "apps/cli/cmd/plans/doctor.ts",
            "../../../../packages/plans/maintenance.ts",
            "../../../../src/plan-store/doctor.ts",
        ],
        ["packages/workflow/validation-attempt.ts", "../plans/maintenance.ts", "../../src/plan-store/doctor.ts"],
    ]) {
        equal(inspectPlanStoreImports(file, `import { planDoctor } from "${entry}";`).length, 0);
        equal(inspectPlanStoreImports(file, `export { planDoctor } from "${entry}";`).length, 1);
        equal(inspectPlanStoreImports(file, `import { planDoctor } from "${privatePath}";`).length, 1);
        equal(inspectPlanStoreImports(file, `import { runPlansDoctor } from "${retiredPath}";`).length, 1);
    }
    for (const owner of ["validation-supervisor", "validation-attempt"]) {
        equal(
            inspectPlanStoreImports(
                `packages/workflow/${owner}.ts`,
                'import { runPlansDoctorCommand } from "../../apps/cli/cmd/plans/doctor.ts";',
            ).length,
            1,
        );
    }
});

test("planning uses the grouped checkout target entry point", () => {
    const file = "apps/cli/cmd/plans/doctor.test.ts";
    const entry = "@runwield/plans/planning-target";
    equal(
        inspectPlanStoreImports(file, `import { checkoutPlanningTarget, type PlanningPlanAttributes } from "${entry}";`)
            .length,
        0,
    );
    for (const source of [
        `import { prepareExistingTargetSnapshot } from "${entry}";`,
        `export { checkoutPlanningTarget } from "${entry}";`,
        'import { checkoutPlanningTarget } from "../../../../packages/plans/planning-target.ts";',
    ]) {
        equal(inspectPlanStoreImports(file, source).length, 1, source);
    }
});

test("checkout planning exports only deliberate operations to hosts", () => {
    const file = "packages/workflow/attached/planning.ts";
    const entry = "@runwield/plans/checkout-planning";
    equal(
        inspectPlanStoreImports(
            file,
            `import { checkoutPlanning, type SessionPlanningRequest, type SiblingScopeRequest } from "${entry}";`,
        ).length,
        0,
    );
    for (const source of [
        `export { checkoutPlanning } from "${entry}";`,
        `import { preparePlanningWorktreeForPlan } from "${entry}";`,
        `import { reconcileSiblingScopes } from "${entry}";`,
        'import { reconcileSiblingScopes } from "../../plans/planning-sibling-scopes.ts";',
        'import { prepareEditedSiblingPlans } from "../../../src/plan-store/index.ts";',
        'import { prepareEditedSiblingPlans } from "../../../src/plan-store/sibling-scopes.ts";',
        'import { checkoutPlanning } from "../../plans/checkout-planning.ts";',
        'import { preparePlanningWorktreeForPlan } from "../../plans/planning-worktree.ts";',
        'import { bindPlanningDocument } from "../../plans/planning-source.ts";',
        'import { prepareRetainedPlanningFixture } from "@runwield/plans/testing/retained-planning";',
        'import { prepareSessionPlanningWorktree } from "../../../src/shared/workflow/session-planning-worktree.ts";',
    ]) {
        equal(inspectPlanStoreImports(file, source).length, 1, source);
    }
});

test("checkout planning can persist legacy routing through the private retained writer", () => {
    const source = 'import { updateRetainedPlanFrontMatter } from "./checkout-plan-writes.ts";';
    equal(inspectPlanStoreImports("packages/plans/checkout-planning.ts", source).length, 0);
    equal(inspectPlanStoreImports("packages/plans/unrelated.ts", source).length, 1);
});

test("Workspace consumers import moved checkout document types from the Plans owner", () => {
    const consumer = "apps/workspace/islands/PlanBodyEditor.tsx";
    const oldEntry = "../../../src/plan-store/index.ts";
    for (const source of [
        `import type { PlanBodyResource as Body } from "${oldEntry}";`,
        `import { type PlanBodyResource, readPlanDocuments } from "${oldEntry}";`,
        `type Body = import("${oldEntry}").PlanBodyResource;`,
        `export type { PlanBodyResource as Body } from "${oldEntry}";`,
        `import { readPlanMenuDocument } from "${oldEntry}";`,
        `import { readPlanDocuments, PlanDocumentIdentity } from "${oldEntry}";`,
        `export { savePlanProse } from "${oldEntry}";`,
        `const { readPlanSessionArtifact } = await import("${oldEntry}");`,
        `import * as resources from "../../../src/plan-store/resources.ts";`,
        `type Registration = import("../../../src/plan-store/session-artifacts.ts").RegisteredPlanSessionProject;`,
    ]) {
        equal(inspectPlanStoreImports(consumer, source).length, 1, source);
    }
    const ownerType = 'import type { PlanBodyResource } from "@runwield/plans/checkout-plan-documents";';
    equal(inspectPlanStoreImports(consumer, ownerType).length, 0);
    const artifactEntry = 'import { planSessionArtifacts } from "@runwield/plans/session-artifacts";';
    equal(inspectPlanStoreImports(consumer, artifactEntry).length, 0);
    equal(inspectPlanStoreImports(consumer, artifactEntry.replace("import", "export")).length, 1);
    equal(
        inspectPlanStoreImports(
            consumer,
            artifactEntry.replace("@runwield/plans/session-artifacts", "../../../packages/plans/session-artifacts.ts"),
        ).length,
        1,
    );
});

test("private Session review restoration is qualified by caller and operation", () => {
    const connection = "packages/session-runtime/live/connection.ts";
    const source = 'import { restorePlanReviewVersion } from "@runwield/plans/retained-plan-review";';
    equal(inspectPlanStoreImports(connection, source).length, 0);
    equal(inspectPlanStoreImports("apps/workspace/server/session-continuation.ts", source).length, 1);
    equal(
        inspectPlanStoreImports(
            connection,
            'import { retainedPlanReviewVersions } from "@runwield/plans/retained-plan-review";',
        ).length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            "src/plan-store/index.ts",
            'export { restorePlanReviewVersion as restore } from "@runwield/plans/retained-plan-review";',
        ).length,
        1,
    );
});

test("Plan review presentation uses the owner entry and keeps raw source private", () => {
    const browserHost = "apps/workspace/server/session-continuation.ts";
    const entry = "@runwield/plans/retained-plan-review";
    equal(
        inspectPlanStoreImports(
            browserHost,
            `import { refreshPlanReviewVersion, createPlanReviewSubmission } from "${entry}";`,
        ).length,
        0,
    );
    equal(
        inspectPlanStoreImports(browserHost, `const { preparePlanReviewVersion } = await import("${entry}");`).length,
        0,
    );
    const authorityFault =
        'import { withUnavailableSequenceApprovalAuthority } from "@runwield/plans/testing/retained-review";';
    equal(inspectPlanStoreImports("apps/cli/cmd/attached/sequence-review.test.ts", authorityFault).length, 0);
    equal(inspectPlanStoreImports(browserHost, authorityFault).length, 1);
    for (const source of [
        `import * as review from "${entry}";`,
        `import { getPlanReviewOperationReference, preparePlanReviewVersion } from "${entry}";`,
        'import { preparePlanReviewDocument } from "../../../packages/plans/review-snapshots.ts";',
        'import { capturePlanReviewInput } from "@runwield/plans/testing/retained-review";',
    ]) {
        equal(inspectPlanStoreImports(browserHost, source).length, 1, source);
    }
    equal(
        inspectPlanStoreImports(
            "packages/plans/native-review-display.ts",
            'import { loadPlanActionEvidence } from "@runwield/workflow/plan-actions";',
        ).length,
        1,
    );
});

test("checked checkout Plan updates expose only the named operation group", async () => {
    const consumer = "src/shared/workflow/example.ts";
    const entry = "@runwield/plans/checkout-plan-updates";
    const grouped = `import { checkoutPlanUpdates, type PlanWritePrecondition } from "${entry}";`;
    equal(inspectPlanStoreImports(consumer, grouped).length, 0);
    for (const source of [
        grouped.replace("import", "export"),
        grouped.replace(entry, "../../../packages/plans/checkout-plan-updates.ts"),
        `import { updatePlanFrontMatter } from "${entry}";`,
    ])
        equal(inspectPlanStoreImports(consumer, source).length, 1, source);
    const { checkoutPlanUpdates } = await import("@runwield/plans/checkout-plan-updates");
    deepEqual(Object.keys(checkoutPlanUpdates), [
        "saveDefinition",
        "saveProse",
        "savePackageDocument",
        "saveValidationCheckpoint",
        "saveEpicIntegrationReview",
        "recordDeviation",
    ]);
});

test("retained execution document evidence has one Plans entry point", async () => {
    const consumer = "packages/workflow/publication-revalidation.ts";
    const entry = "@runwield/plans/checkout-execution-documents";
    const grouped = `import { checkoutExecutionDocuments, type ExecutionPlanFileResult } from "${entry}";`;
    equal(inspectPlanStoreImports(consumer, grouped).length, 0);
    for (const source of [
        grouped.replace("import", "export"),
        grouped.replace(entry, "../plans/checkout-execution-documents.ts"),
        `import { recoverSealedFormatting } from "${entry}";`,
        'import { matchesSealedRecordingEvidence } from "../plans/checkout-retained-document-evidence.ts";',
        'import { checkoutPlanDocumentFiles } from "@runwield/plans/checkout-plan-document-files";',
    ])
        equal(inspectPlanStoreImports(consumer, source).length, 1, source);
    const { checkoutExecutionDocuments } = await import("@runwield/plans/checkout-execution-documents");
    deepEqual(Object.keys(checkoutExecutionDocuments), [
        "inspect",
        "materialize",
        "resolveIndependentBase",
        "prepare",
        "restore",
        "prepareSetupLifecycleEvidence",
        "matchesSetupLifecycleEvidence",
        "matchesSealedRecordingEvidence",
        "recoverSealedFormatting",
    ]);
});

test("checkout implementation settlement and its types have one Plans entry point", () => {
    const consumer = "packages/workflow/implementation-checkpoint.ts";
    const entry = "@runwield/plans/checkout-implementation";
    const grouped = `import { checkoutImplementation, type CheckoutImplementationExecution, type CheckoutImplementationRequest, type CheckoutImplementationSettlement, type CommittedImplementationCheckpoint } from "${entry}";`;
    equal(inspectPlanStoreImports(consumer, grouped).length, 0);
    for (const source of [
        grouped.replace(entry, "../plans/checkout-implementation.ts"),
        `import { settleImplementation } from "${entry}";`,
        `export * from "${entry}";`,
    ])
        equal(inspectPlanStoreImports(consumer, source).length, 1, source);
});

test("checkout Plan publication has one owner entry point", async () => {
    const consumer = "src/shared/workflow/example.ts";
    const entry = "@runwield/plans/checkout-publication";
    const grouped = `import { checkoutPlanPublication } from "${entry}";`;
    equal(inspectPlanStoreImports(consumer, grouped).length, 0);
    for (const source of [
        grouped.replace("import", "export"),
        grouped.replace(entry, "../../../packages/plans/checkout-publication.ts"),
        `import { sealPackagePublication } from "${entry}";`,
    ])
        equal(inspectPlanStoreImports(consumer, source).length, 1, source);
    equal(
        inspectPlanStoreImports(
            "packages/workflow/publication-machine.ts",
            'import { readControllerRecord } from "@runwield/plans/workflow-controller";',
        ).length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            "packages/workflow/publication-machine.ts",
            'import { openRetainedPublicationCompletion } from "../plans/retained-publication-completion.ts";',
        ).length,
        1,
    );
    const { checkoutPlanPublication } = await import("@runwield/plans/checkout-publication");
    deepEqual(Object.keys(checkoutPlanPublication), [
        "withScope",
        "withReviewedCandidate",
        "readReference",
        "recoverRecordingPreparation",
        "prepareGeneratedArtifacts",
        "restartValidation",
        "observeReviewedCandidate",
        "freezePolicy",
        "seal",
        "sealWithPolicy",
        "assertOwner",
        "withCleanup",
        "assertCleanupOwner",
        "settle",
        "settleImported",
        "prepareRecording",
        "prepareInPlace",
        "settleInPlace",
        "retainedCompletion",
    ]);
});

test("only Workflow checkout adapters resolve the Plan binding", () => {
    const entry = "@runwield/plans/checkout-workflow-reference";
    const source = `import { resolveCheckoutWorkflowReference, type CheckoutWorkflowReference } from "${entry}";`;
    for (const adapter of ["packages/workflow/checkout.ts", "packages/workflow/checkout-progress.ts"]) {
        equal(inspectPlanStoreImports(adapter, source).length, 0);
        equal(inspectPlanStoreImports(adapter, `await import("${entry}");`).length, 1);
        equal(inspectPlanStoreImports(adapter, `import { otherOperation } from "${entry}";`).length, 1);
    }
    equal(inspectPlanStoreImports("packages/workflow/progress.ts", source).length, 1);
    equal(inspectPlanStoreImports("packages/session-runtime/plan-execution.ts", source).length, 1);
});

test("checkout Plan review exposes decisions and approval checks through one Plans entry point", async () => {
    const consumer = "apps/workspace/server/session-continuation.ts";
    const entry = "@runwield/plans/checkout-plan-review";
    const grouped = `import { checkoutPlanReview, checkoutPlanApproval, RetainedPlanReviewWriteInterruptedError, type AcceptedPlanReview } from "${entry}";`;
    equal(inspectPlanStoreImports(consumer, grouped).length, 0);
    for (const surface of [entry, "@runwield/plans/retained-plan-review"]) {
        const typeImport = `import type { PlanReviewOperationReference, ReviewDecision } from "${surface}";`;
        equal(inspectPlanStoreImports(consumer, typeImport).length, 0, surface);
        equal(inspectPlanStoreImports(consumer, typeImport.replace("import type", "import")).length, 1, surface);
        equal(inspectPlanStoreImports(consumer, `const { ReviewDecision } = await import("${surface}");`).length, 1);
    }
    equal(
        inspectPlanStoreImports(consumer, `import { checkoutPlanReview, type ReviewDecision } from "${entry}";`).length,
        0,
    );
    for (const [surface, type] of [
        [entry, "ReadySequenceMember"],
        [entry, "NativeSequenceHandoff"],
        [entry, "ApprovedExecutionReceipt"],
        ["@runwield/plans/workflow-observations", "ExpectedPlanActionEvidence"],
        ["@runwield/plans/review-markdown", "ReviewDocumentSource"],
    ]) {
        const typeImport = `import type { ${type} } from "${surface}";`;
        equal(inspectPlanStoreImports(consumer, typeImport).length, 0, surface);
        equal(inspectPlanStoreImports(consumer, typeImport.replace("import type", "import")).length, 1, surface);
    }
    for (const source of [
        grouped.replace(entry, "../../../packages/plans/checkout-plan-review.ts"),
        grouped.replace("import", "export"),
        `import { applyProjectPlanReviewEvent } from "${entry}";`,
        'import { commitSequenceReview } from "../../../packages/plans/sequence-review.ts";',
        'import { applySharedPlanReviewDecision } from "../../../packages/plans/individual-review.ts";',
        'import { finishAcceptedIndividualPlanReadiness } from "../../../packages/plans/approval-readiness.ts";',
        'import { recoverPlanReviewResult } from "../../../src/plan-store/lifecycle-review.ts";',
        'import { applySharedPlanReviewDecision } from "@runwield/plans/testing/retained-review";',
    ])
        equal(inspectPlanStoreImports(consumer, source).length, 1, source);

    equal(
        inspectPlanStoreImports("src/plan-store/index.ts", `export { checkoutPlanReview } from "${entry}";`).length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            "packages/plans/approval-readiness.ts",
            'import { readApprovedExecutionEvidence } from "@runwield/workflow/plan-actions";',
        ).length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            "packages/plans/testing/retained-review.ts",
            'import { checkoutPlanAccess } from "../../../src/plan-store/index.ts";',
        ).length,
        1,
    );
    const manifest: PlansPackageManifest = JSON.parse(
        await readFile(new URL("../packages/plans/package.json", import.meta.url), "utf8"),
    );
    for (const driver of ["approval-readiness", "individual-review", "sequence-review"])
        equal(Object.hasOwn(manifest.exports, `./${driver}`), false, driver);

    const { checkoutPlanReview, checkoutPlanApproval } = await import("@runwield/plans/checkout-plan-review");
    deepEqual(Object.keys(checkoutPlanReview), [
        "accept",
        "converse",
        "applyProject",
        "applySequence",
        "recoverNativeSequenceHandoff",
        "prepareNativeSequenceHandoff",
        "prepareAttached",
        "parseAnswerReference",
        "recoverAccepted",
        "recoverSubmitted",
        "recoverResult",
        "hasCommittedAnswer",
    ]);
    deepEqual(Object.keys(checkoutPlanApproval), [
        "finishReadiness",
        "finishRetainedExecutionStart",
        "establishRetainedInPlaceAttempt",
        "isRetainedExecutionCurrent",
        "isSequenceApprovalCurrent",
        "readSequenceHandoff",
        "readSequenceApprovalByReference",
        "withSequenceExecutionApproval",
        "readExecutionEvidence",
        "controllerEvidenceFor",
    ]);
});

test("Epic draft materialization and finalization use the Plans entry point", () => {
    const file = "packages/session-runtime/slicer.ts";
    const entry = "@runwield/plans/checkout-epic-decomposition";
    equal(inspectPlanStoreImports(file, `import { checkoutEpicDecomposition } from "${entry}";`).length, 0);
    for (const source of [
        `export { checkoutEpicDecomposition } from "${entry}";`,
        `import { authorPackageChildren } from "${entry}";`,
        'import { checkoutEpicDecomposition } from "../plans/checkout-epic-decomposition.ts";',
        'import { decompositionChildren } from "../plans/decomposition-children.ts";',
        'import { saveChildFeaturePlans } from "../../src/plan-store/index.ts";',
        'import { saveChildFeaturePlans } from "../../src/plan-store/children.ts";',
        'import { runEpicDecompositionFinalizeTransition } from "@runwield/plans/checkout-transitions";',
    ]) {
        equal(inspectPlanStoreImports(file, source).length, 1, source);
    }
});

test("extracted checkout operations require their owning entry points", () => {
    const host = "apps/cli/cmd/plans/example.ts";
    const entry = "@runwield/plans/checkout-plan-sharing";
    equal(inspectPlanStoreImports(host, `import { pullPlanForRevision } from "${entry}";`).length, 0);
    for (const source of [
        `import * as sharing from "${entry}";`,
        `export { pullPlanForRevision } from "${entry}";`,
        'import { executeOwnedPlanPull } from "../../../../packages/plans/collaboration/pull.ts";',
        'import { openPlanSharing } from "../../../../src/plan-store/index.ts";',
        'import { getSecretRecord } from "@runwield/plans/testing/collaboration-secrets";',
    ])
        equal(inspectPlanStoreImports(host, source).length, 1, source);
});

test("package import qualification uses an exact testing entry and caller", () => {
    const source = 'import { importPlanPackages } from "@runwield/plans/testing/plan-import";';
    const fixture = "test-support/integration/plans/plan-package-import.test.ts";
    equal(inspectPlanStoreImports(fixture, source).length, 0);
    equal(inspectPlanStoreImports("test-support/integration/plans/new.test.ts", source).length, 1);
    equal(inspectPlanStoreImports("apps/cli/cmd/plans/import.ts", source).length, 1);
    equal(
        inspectPlanStoreImports(
            fixture,
            source.replace("@runwield/plans/testing/plan-import", "../../../packages/plans/import-packages.ts"),
        ).length,
        1,
    );
});
