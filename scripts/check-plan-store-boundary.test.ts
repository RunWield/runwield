import { test } from "node:test";
import { deepEqual, equal } from "node:assert/strict";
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
            "src/plan-store/events.ts",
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

test("only named checkout write adapters can import their assigned write operations", () => {
    const entry = "@runwield/plans/checkout-plan-writes";
    for (const [file, source] of [
        ["src/plan-store/events.ts", `import { updatePlanFrontMatter } from "${entry}";`],
        ["src/plan-store/agent-files.ts", `import { writePlanMarkdownWithRevisionLocked } from "${entry}";`],
    ]) {
        equal(inspectPlanStoreImports(file, source).length, 0, source);
    }
    for (const [file, source] of [
        ["src/plan-store/agent-files.ts", `import { updateRetainedPlanFrontMatter } from "${entry}";`],
        ["src/ui/workspace/example.ts", `import { updatePlanFrontMatter } from "${entry}";`],
        ["src/plan-store/index.ts", `export { updatePlanFrontMatter } from "${entry}";`],
        ["src/plan-store/events.ts", `await import("${entry}");`],
        [
            "src/plan-store/transitions.ts",
            'import { writeObservedCheckoutMarkdown } from "../../packages/plans/checkout-markdown.ts";',
        ],
    ]) {
        equal(inspectPlanStoreImports(file, source).length, 1, source);
    }
});

test("managed wire messages can only import named data types from private Plan storage", () => {
    const messages = "packages/plans/project-store/messages.ts";
    const source = 'import type { OperationOutcome } from "../operation-receipts.ts";';
    equal(inspectPlanStoreImports(messages, source).length, 0);
    equal(inspectPlanStoreImports("packages/plans/project-store/client.ts", source).length, 1);
    for (const invalid of [
        'import { OperationOutcome } from "../operation-receipts.ts";',
        'import type { OperationOutcome, runReceiptedOperation } from "../operation-receipts.ts";',
        'type Receipt = typeof import("../operation-receipts.ts").runReceiptedOperation;',
        'await import("../operation-receipts.ts");',
    ]) {
        equal(inspectPlanStoreImports(messages, invalid).length, 1, invalid);
    }
});

test("CLI and UI cannot import managed SSH wire types", () => {
    const entry = "@runwield/plans/project-store-wire";
    equal(
        inspectPlanStoreImports(
            "src/cmd/plans/index.ts",
            'import type { ProjectStoreReply } from "../../../packages/plans/project-store/messages.ts";',
        ).length,
        1,
    );
    equal(
        inspectPlanStoreImports("src/cmd/plans/index.ts", `import type { ProjectStoreReply } from "${entry}";`).length,
        1,
    );
    equal(
        inspectPlanStoreImports("src/ui/tui/example.ts", `type Reply = import("${entry}").ProjectStoreReply;`).length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            "src/shared/remote/project-store-service.ts",
            `import type { ProjectStoreReply } from "${entry}";`,
        ).length,
        0,
    );
});

test("applications import Plan catalog types through the package entry", () => {
    const app = "src/tools/example.ts";
    const entry = 'import type { ArchivedPlanDocument } from "@runwield/plans/project-plan-catalog";';
    const source = 'import type { ArchivedPlanDocument } from "../../packages/plans/project-plan-catalog.ts";';
    const internal = 'import type { ArchivedPlanDocument } from "./project-plan-catalog.ts";';
    equal(inspectPlanStoreImports(app, entry).length, 0);
    equal(inspectPlanStoreImports(app, source).length, 1);
    equal(inspectPlanStoreImports("packages/plans/managed-plan-catalog.ts", internal).length, 0);
});

test("managed catalog reads and history restores stay behind their store adapters", () => {
    const catalog = 'import { readManagedResourceCatalog } from "@runwield/plans/managed-plan-catalog";';
    const restore = 'import { restoreManagedPlanMilestone } from "@runwield/plans/managed-plan-history";';
    equal(inspectPlanStoreImports("packages/plans/checkout-plan-documents.ts", catalog).length, 0);
    equal(inspectPlanStoreImports("src/cmd/plan/list.ts", catalog).length, 1);
    equal(inspectPlanStoreImports("packages/plans/local-history.ts", restore).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/project-plans.ts", restore).length, 1);
    equal(inspectPlanStoreImports("src/cmd/plan/restore.ts", restore).length, 1);
});

test("managed Plan authoring and retry helpers are available only to named adapters", () => {
    const authoring = "@runwield/plans/managed-plan-authoring";
    const client = "@runwield/plans/managed-plan-client";
    const adapter = "src/plan-store/project-plans.ts";
    const create = `import { createManagedPlanDocument } from "${authoring}";`;
    equal(
        inspectPlanStoreImports(
            "packages/plans/project-plan-authoring.ts",
            'import { createManagedPlanDocument } from "./managed-plan-authoring.ts";',
        ).length,
        0,
    );
    equal(inspectPlanStoreImports(adapter, create).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/access.ts", create).length, 1);
    equal(
        inspectPlanStoreImports(
            adapter,
            'import { createManagedPlanDocument } from "../../packages/plans/managed-plan-authoring.ts";',
        ).length,
        1,
    );
    equal(
        inspectPlanStoreImports("src/plan-store/index.ts", `export { createManagedPlanDocument } from "${authoring}";`)
            .length,
        1,
    );
    const retry = `import { executeManagedMutation as execute } from "${client}";`;
    equal(inspectPlanStoreImports("packages/plans/managed-work-records.ts", retry).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/managed.ts", retry).length, 1);
    equal(inspectPlanStoreImports(adapter, retry).length, 1);
    equal(inspectPlanStoreImports("src/tools/example.ts", `await import("${client}");`).length, 1);
});

test("project Work Record and publication operations are restricted to their named adapters", async () => {
    const store = "src/plan-store/project-plans.ts";
    const recording = "packages/plans/work-record-store.ts";
    const publishedSource = "packages/plans/published-sources.ts";
    const reads = "src/cmd/wr/index.ts";
    const search = "packages/plans/work-records/search.ts";
    const managed = "@runwield/plans/managed-work-records";
    const collections = "@runwield/plans/project-store-collections";
    const copies = "@runwield/plans/managed-publication";
    for (const [adapter, entry, member] of [
        [reads, collections, "workRecordCollections"],
        [recording, managed, "listManagedWorkRecords"],
        [search, managed, "searchManagedWorkRecords"],
        [publishedSource, copies, "readManagedDeliveredPublication"],
    ]) {
        const named = `import { ${member} as operation } from "${entry}";`;
        const relative = adapter.startsWith("packages/plans/")
            ? entry.replace("@runwield/plans/", search === adapter ? "../" : "./") + ".ts"
            : entry.replace("@runwield/", adapter === reads ? "../../../packages/" : "../../packages/") + ".ts";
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
    const create = `import { createManagedProjectWorkRecord } from "${managed}";`;
    equal(inspectPlanStoreImports("packages/plans/project-store-collections.ts", create).length, 0);
    equal(inspectPlanStoreImports(recording, create).length, 1);
    equal(inspectPlanStoreImports(store, create).length, 1);
    equal(inspectPlanStoreImports(store, `import { readManagedPublication } from "${copies}";`).length, 1);
    const managedRead = `import { readManagedPublication } from "./managed-publication.ts";`;
    equal(inspectPlanStoreImports("packages/plans/publication-input.ts", managedRead).length, 0);
    equal(inspectPlanStoreImports("packages/plans/publication-copies.ts", managedRead).length, 1);
    equal(
        inspectPlanStoreImports("src/plan-store/publication.ts", `import { readManagedPublication } from "${copies}";`)
            .length,
        1,
    );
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

test("direct lifecycle writes cannot be reexported through the Plan store", () => {
    const surface = "src/plan-store/index.ts";
    equal(
        inspectPlanStoreImports(surface, 'export { archivePlan as archive } from "./checkout-mutations.ts";').length,
        1,
    );
    equal(inspectPlanStoreImports(surface, 'export * from "./checkout-mutations.ts";').length, 1);
    equal(inspectPlanStoreImports(surface, 'export { recordPlanEvent } from "./events.ts";').length, 1);
    equal(
        inspectPlanStoreImports(surface, 'export { serializePlanReviewVersion } from "./lifecycle-review.ts";').length,
        1,
    );
    equal(
        inspectPlanStoreImports(surface, 'export { applyAttachedPlanReview } from "./project-lifecycle.ts";').length,
        1,
    );
    equal(inspectPlanStoreImports(surface, 'export { listPlanDocuments } from "./checkout-mutations.ts";').length, 0);
    equal(
        inspectPlanStoreImports(surface, 'export { openProjectPlanLifecycle } from "./project-lifecycle.ts";').length,
        0,
    );
});

test("the Plan facade rejects aliased or private owner exports", () => {
    const facade = "src/plan-store/index.ts";
    const forbidden = [
        'import { recordPlanEvent as event } from "./events.ts"; export { event as write };',
        'export { applyWorkflowPlanEvent as event } from "./project-lifecycle.ts";',
        'export { archiveSavedPlan as archive } from "./archiving.ts";',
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
            "src/cmd/load-plan/plan-hold.ts",
            'import { applyWorkflowPlanEvent as apply } from "../../plan-store/project-lifecycle.ts";',
        ).length,
        1,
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
        "checkout-rollback",
        "checkout-plan-read",
        "workflow-controller",
        "transition-journal",
        "lifecycle-metadata",
        "individual-review",
        "managed-plan-review",
        "sequence-review",
        "operation-receipts",
        "collaboration-operation-receipts",
    ]) {
        const source = `import * as driver from "@runwield/plans/${entry}";`;
        equal(inspectPlanStoreImports("packages/plans/package-storage.ts", source).length, 0, entry);
        equal(inspectPlanStoreImports("src/tools/example.ts", source).length, 1, entry);
        equal(inspectPlanStoreImports("packages/plans/index.ts", source).length, 1, entry);
    }
});

test("checkout execution exposes only its two controller queries", () => {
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

test("the application facade keeps child receipts private and exposes the child authoring result type", () => {
    const facade = "src/plan-store/index.ts";
    const driver = 'from "@runwield/plans/operation-receipts";';
    for (const statement of [
        "export { readChildAuthoringResult }",
        "export { type SavedChildFeaturePlan, readChildAuthoringResult }",
        "export type { SavedChildFeaturePlan }",
    ])
        equal(inspectPlanStoreImports(facade, `${statement} ${driver}`).length, 1, statement);
    equal(inspectPlanStoreImports(facade, 'export type { SavedChildFeaturePlan } from "./children.ts";').length, 0);
});

test("only the designated Plan document adapters can import the canonical document driver", () => {
    const entry = "@runwield/plans/project-plan-documents";
    const driver = `import { projectPlanDocuments as documents } from "${entry}";`;
    for (const file of ["agent-files.ts", "documents.ts", "registered-documents.ts", "project-service.ts"])
        equal(inspectPlanStoreImports(`src/plan-store/${file}`, driver).length, 0, file);
    equal(inspectPlanStoreImports("src/plan-store/managed.ts", driver).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/project-plans.ts", `await import("${entry}");`).length, 1);
    const documentEdit = `import type { PreparedPlanDocumentEdit as Edit } from "${entry}";`;
    equal(inspectPlanStoreImports("src/plan-store/managed.ts", documentEdit).length, 1);
    equal(inspectPlanStoreImports("packages/plans/managed-plan-documents.ts", documentEdit).length, 0);
    equal(inspectPlanStoreImports("packages/plans/managed-plan-documents.ts", driver).length, 1);
    equal(inspectPlanStoreImports("packages/plans/project-plan-authoring.ts", driver).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/index.ts", driver.replace("import", "export")).length, 1);
});

test("managed Plan document operations are restricted to named adapters", () => {
    const entry = "@runwield/plans/managed-plan-documents";
    const read = `import { readManagedDocument } from "${entry}";`;
    const save = `import { saveManagedPlanBody } from "${entry}";`;
    equal(inspectPlanStoreImports("src/plan-store/documents.ts", read).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/resources.ts", read).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/resources.ts", save).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/checkout-mutations.ts", save).length, 0);
    equal(inspectPlanStoreImports("packages/plans/project-plan-authoring.ts", save).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/project-plans.ts", save).length, 1);
    equal(inspectPlanStoreImports("src/ui/workspace/example.ts", read).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/index.ts", save.replace("import", "export")).length, 1);
});

test("the package composes bound artifacts and legacy workflow callers use the named adapter", async () => {
    const entry = "@runwield/plans/workflow-epic-artifacts";
    const composition = "packages/plans/project-plan-authoring.ts";
    const binder = 'import { bindProjectPlanArtifacts } from "./project-plan-artifacts.ts";';
    const workflow = `import { workflowEpicArtifacts } from "${entry}";`;
    equal(inspectPlanStoreImports(composition, binder).length, 0);
    equal(inspectPlanStoreImports(composition, 'import * as artifacts from "./project-plan-artifacts.ts";').length, 1);
    const appBinder = binder.replace("./project-plan-artifacts.ts", "../../packages/plans/project-plan-artifacts.ts");
    equal(inspectPlanStoreImports("src/plan-store/project-plans.ts", appBinder).length, 1);
    equal(inspectPlanStoreImports("src/tools/qa-checklist-generated.ts", workflow).length, 0);
    equal(inspectPlanStoreImports("src/tools/qa-checklist-generated.ts", appBinder).length, 1);
    equal(inspectPlanStoreImports("src/ui/workspace/example.ts", workflow).length, 1);
    deepEqual(Object.keys(await import("@runwield/plans/workflow-epic-artifacts")), ["workflowEpicArtifacts"]);
});

test("Plan authoring adapters import only their named operations", async () => {
    const entry = "@runwield/plans/project-plan-authoring";
    const driver = `import { projectPlanAuthoring as authoring } from "${entry}";`;
    const legacy = `import { saveLocalPlan, saveLocalPulledPlan } from "${entry}";`;
    const checkout = `import { authorCheckoutPlan } from "${entry}";`;
    const unbound = `import { saveCanonicalPlan, canonicalPlanAuthoring } from "${entry}";`;
    const binder = `import { bindProjectPlanStoreOperations as bind } from "${entry}";`;
    const hostFile = "src/plan-store/project-service.ts";
    const storeFile = "src/plan-store/project-plans.ts";
    equal(inspectPlanStoreImports(hostFile, driver).length, 0);
    equal(inspectPlanStoreImports(hostFile, binder).length, 1);
    equal(inspectPlanStoreImports(storeFile, binder).length, 0);
    equal(
        inspectPlanStoreImports(storeFile, binder.replace(entry, "../../packages/plans/project-plan-authoring.ts"))
            .length,
        1,
    );
    equal(inspectPlanStoreImports(storeFile, driver).length, 1);
    equal(inspectPlanStoreImports("src/plan-store.ts", legacy).length, 0);
    equal(inspectPlanStoreImports("src/tools/plan-written.test.ts", checkout).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/access.ts", driver).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/project-service.ts", legacy).length, 1);
    equal(inspectPlanStoreImports("src/plan-store.ts", unbound).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/project-service.ts", `await import("${entry}");`).length, 1);
    equal(inspectPlanStoreImports("packages/plans/index.ts", 'export * from "./project-plan-authoring.ts";').length, 1);
    const { projectPlanAuthoring: ssh, ...exports } = await import("@runwield/plans/project-plan-authoring");
    deepEqual(Object.keys(ssh), ["forOwner"]);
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
});

test("Work Record preview types are public and writer adapters stay with the Recorder host", () => {
    const preview = "@runwield/plans/checkout-work-records";
    const host = "@runwield/plans/work-record-recording-host";
    const consumer = "apps/workspace/src/records.ts";
    const writer = "src/shared/work-records/generation.ts";
    equal(
        inspectPlanStoreImports(
            consumer,
            `import { checkoutWorkRecords, type WorkRecordBackfillPreview } from "${preview}";`,
        ).length,
        0,
    );
    equal(inspectPlanStoreImports(consumer, `import { workRecordRecordingHost } from "${host}";`).length, 1);
    equal(inspectPlanStoreImports(writer, `import { workRecordRecordingHost } from "${host}";`).length, 0);
    equal(inspectPlanStoreImports(writer, `export { workRecordRecordingHost } from "${host}";`).length, 1);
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
    const store = "src/plan-store/project-plans.ts";
    for (const file of ["src/plan-store/access.ts", reads, "packages/plans/project-plan-authoring.ts"])
        equal(inspectPlanStoreImports(file, inspection).length, 0, file);
    equal(inspectPlanStoreImports(store, mutation).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/archiving.ts", mutation).length, 0);
    equal(inspectPlanStoreImports("packages/plans/work-record-store.ts", mutation).length, 0);
    equal(inspectPlanStoreImports(reads, mutation).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/access.ts", mutation).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/index.ts", mutation.replace("import", "export")).length, 1);
    equal(
        inspectPlanStoreImports(
            "src/plan-store/access.ts",
            inspection.replace(entry, "../../packages/plans/local-plan-owner.ts"),
        ).length,
        1,
    );
    equal(inspectPlanStoreImports("src/tools/plan-written.ts", inspection).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/access.ts", `await import("${entry}");`).length, 1);
    equal(inspectPlanStoreImports("packages/plans/index.ts", 'export * from "./local-plan-owner.ts";').length, 1);
});

test("the retained execution reader stays private to the Plan owner and independent of the application", () => {
    for (const module of ["retained-execution", "checkout-controller", "execution-git-snapshot"]) {
        const reader = `packages/plans/${module}.ts`;
        const relativeImport = `await import("../../${reader}");`;
        equal(inspectPlanStoreImports("src/plan-store/legacy.ts", relativeImport).length, 0, module);
        equal(inspectPlanStoreImports("src/tools/example.ts", relativeImport).length, 1, module);
        equal(inspectPlanStoreImports("src/tools/example.test.ts", relativeImport).length, 1, module);
        equal(inspectPlanStoreImports(reader, 'import "../../src/plan-store/index.ts";').length, 1, module);
        const graph = new Map([["packages/plans/index.ts", `export * from "./${module}.ts";`]]);
        equal(inspectPlanFormatGraph(graph).length, 1, module);
    }
});

test("tests in the Plan owner directory require exact driver qualification", () => {
    const specifier = 'await import("@runwield/plans/package-storage");';
    equal(inspectPlanStoreImports("src/plan-store/unqualified.test.ts", specifier).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/unqualified.integration.ts", specifier).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/testing/unqualified.ts", specifier).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/operations.test.ts", specifier).length, 0);
});

test("only collaboration operations and qualified fixtures can import the shared Plan lock bypass", () => {
    const entry = "@runwield/plans/collaboration-lock";
    const bypass = `import { COLLABORATION_LOCK_BYPASS as bypass } from "${entry}";`;
    const check = `import { assertSharedPlanWriteAllowed } from "${entry}";`;
    const review = "src/ui/review/plan-review.ts";
    const workspace = "src/ui/workspace/server/plan-adapter.ts";
    const share = "src/plan-store/collaboration/share.ts";
    equal(inspectPlanStoreImports(share, bypass).length, 0);
    equal(inspectPlanStoreImports("src/cmd/plans/collaboration-commands.integration.test.ts", bypass).length, 0);
    equal(inspectPlanStoreImports("packages/plans/collaboration-lock.test.ts", check).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/access.ts", check).length, 0);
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
        "src/plan-store/access.ts",
        "src/plan-store/collaboration/sharing.ts",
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
        'export * from "../../../packages/plans/collaboration-lock.ts";',
    ]) {
        equal(inspectPlanStoreImports(review, source).length, 1, source);
        equal(inspectPlanStoreImports(share, source).length, 1, source);
    }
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

test("only the Plan store can bind a Project's Plan owner", async () => {
    const entry = "@runwield/plans/project-store-binding";
    const source = `import { bindProjectPlanStore } from "${entry}";`;
    equal(inspectPlanStoreImports("src/plan-store/project-plans.ts", source).length, 0);
    equal(inspectPlanStoreImports("src/tools/example.ts", source).length, 1);
    equal(inspectPlanStoreImports("packages/plans/index.ts", `export * from "${entry}";`).length, 1);
    const facade = "src/plan-store/index.ts";
    equal(inspectPlanStoreImports(facade, `export { bindProjectPlanStore } from "${entry}";`).length, 1);
    const workflow = "packages/workflow/workflow-project.ts";
    equal(inspectPlanStoreImports(workflow, `import { bindProjectWorkflowPlans } from "${entry}";`).length, 0);
    equal(inspectPlanStoreImports(workflow, source).length, 1);
    const binding = await import("@runwield/plans/project-store-binding");
    equal("projectPlanStoreBinding" in binding, false);
    const rawManagedBinding =
        'import { captureManagedCheckoutBinding } from "../../packages/plans/managed-project-binding.ts";';
    equal(inspectPlanStoreImports("src/tools/example.ts", rawManagedBinding).length, 1);
});

test("only named Plan adapters can prepare or clear a package workflow scope", () => {
    const entry = "@runwield/plans/project-workflow-scope";
    const workflow = "packages/plans/checkout-workflow-access.ts";
    const store = "src/plan-store/project-plans.ts";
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
    const adapter = "src/plan-store/access.ts";
    const binding = `import { retainLocalPlanAccess } from "${host}";`;
    equal(inspectPlanStoreImports(adapter, binding).length, 0);
    equal(inspectPlanStoreImports("src/tools/example.ts", binding).length, 1);
    equal(inspectPlanStoreImports(adapter, `await import("${host}");`).length, 1);
});

test("Work Record authority and filesystem drivers are limited to named imports by their adapters", () => {
    const entry = "@runwield/plans/work-record-files";
    const source = `import { withWorkRecordOwner as enter, withoutWorkRecordOwner } from "${entry}";`;
    equal(inspectPlanStoreImports("packages/plans/project-workflow-scope.ts", source).length, 0);
    equal(inspectPlanStoreImports("src/shared/work-records/package-store.test.ts", source).length, 1);
    const requireOwner = `import { requireOwnedWorkRecordFiles as getFiles } from "${entry}";`;
    equal(inspectPlanStoreImports("packages/plans/project-store-collections.ts", requireOwner).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/project-plans.ts", requireOwner).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/project-service.ts", requireOwner).length, 1);
    const driver = `import { workRecordFiles } from "${entry}";`;
    equal(inspectPlanStoreImports("src/plan-store/project-service.ts", driver).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/project-plans.ts", driver).length, 1);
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
    const fixture = "src/shared/work-records/test-fixtures/package-record-process.ts";
    const mocked = `const { withWorkRecordOwner } = await import("${entry}");`;
    equal(inspectPlanStoreImports(fixture, mocked).length, 0);
    equal(inspectPlanStoreImports(fixture, `const { workRecordFiles } = await import("${entry}");`).length, 1);
    equal(inspectPlanStoreImports(fixture, `const driver = await import("${entry}");`).length, 1);
    equal(inspectPlanStoreImports(consumer, mocked).length, 1);
});

test("only the managed SSH bootstrap can configure the Plan store connection", () => {
    const paths = [
        'await import("@runwield/plans/managed-store-host");',
        'export * from "../../packages/plans/managed-store-host.ts";',
        'import("@runwield/plans/managed-project-connection");',
        'import("@runwield/plans/managed-operation");',
        'import("../shared/remote/managed-project-owner.ts");',
    ];
    for (const source of paths) {
        equal(inspectPlanStoreImports("src/tools/example.ts", source).length, 1, source);
        equal(inspectPlanStoreImports("src/cmd/example.ts", source).length, 1, source);
    }
    const setup = 'import { configureManagedPlanStore } from "@runwield/plans/managed-store-host";';
    equal(inspectPlanStoreImports("src/shared/remote/managed-project-owner.ts", setup).length, 0);
    equal(inspectPlanStoreImports("src/shared/remote/managed-project-owner.ts", paths[0]).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/managed.ts", paths[0]).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/managed.ts", paths[2]).length, 0);
});

test("only the authenticated Project service can supply recovery evidence for a managed Plan", () => {
    const host = "@runwield/plans/managed-store-host";
    const service = "src/plan-store/project-service.ts";
    const recover = `import { withManagedExecutionRecovery } from "${host}";`;
    const adopt = `import { adoptManagedExecutionReplacement } from "${host}";`;
    equal(inspectPlanStoreImports(service, recover).length, 0);
    equal(inspectPlanStoreImports(service, adopt).length, 0);
    equal(
        inspectPlanStoreImports(
            service,
            `import { withManagedExecutionRecovery, adoptManagedExecutionReplacement } from "${host}";`,
        ).length,
        0,
    );
    for (const file of [
        "src/shared/remote/managed-project-owner.ts",
        "src/plan-store/managed.ts",
        "src/tools/example.ts",
        "packages/plans/index.ts",
    ]) {
        equal(inspectPlanStoreImports(file, recover).length, 1, file);
        equal(inspectPlanStoreImports(file, adopt).length, 1, file);
    }
    for (const source of [
        `import { configureManagedPlanStore as recover } from "${host}";`,
        `import { withManagedExecutionRecovery, configureManagedPlanStore } from "${host}";`,
        `import * as managed from "${host}";`,
        `const managed = await import("${host}");`,
        `export { withManagedExecutionRecovery } from "${host}";`,
        'import { withManagedExecutionRecovery } from "../../packages/plans/execution-recovery.ts";',
        'import { adoptManagedExecutionReplacement } from "../../packages/plans/managed-execution-adoption.ts";',
    ]) {
        equal(inspectPlanStoreImports(service, source).length, 1, source);
    }
});

test("the managed Plan driver cannot access connection configuration", async () => {
    const driver = await import("@runwield/plans/managed-project-connection");
    equal("configureManagedPlanStore" in driver, false);
    const privateState = 'import * as connection from "../../packages/plans/managed-project-connection-state.ts";';
    for (const source of [
        privateState,
        'import { configureManagedPlanStore } from "../../packages/plans/managed-project-connection-state.ts";',
        'await import("@runwield/plans/managed-project-connection-state");',
        'import * as host from "@runwield/plans/managed-store-host";',
    ]) {
        equal(inspectPlanStoreImports("src/plan-store/managed.ts", source).length, 1, source);
    }
    const state = 'export { configureManagedPlanStore } from "./managed-project-connection-state.ts";';
    equal(inspectPlanStoreImports("packages/plans/managed-store-host.ts", state).length, 0);
    equal(inspectPlanStoreImports("packages/plans/managed-operation.ts", state).length, 1);
    equal(inspectPlanStoreImports("packages/plans/managed-project-connection.ts", state).length, 1);
    const mixedState =
        'import { managedPersonalStoreActive, configureManagedPlanStore } from "./managed-project-connection-state.ts";';
    equal(inspectPlanStoreImports("packages/plans/managed-project-connection.ts", mixedState).length, 1);
    const stateNamespace = 'export * from "./managed-project-connection-state.ts";';
    equal(inspectPlanStoreImports("packages/plans/managed-project-connection.ts", stateNamespace).length, 1);
    equal(inspectPlanStoreImports("packages/plans/managed-store-host.ts", stateNamespace).length, 1);
    const driverReads = 'export { managedExecutionRoot } from "./managed-project-connection-state.ts";';
    equal(inspectPlanStoreImports("packages/plans/managed-project-connection.ts", driverReads).length, 0);
    const active = 'import { managedPersonalStoreActive } from "./managed-project-connection-state.ts";';
    equal(inspectPlanStoreImports("packages/plans/managed-project-connection.ts", active).length, 0);
    equal(inspectPlanStoreImports("packages/plans/managed-operation.ts", active).length, 1);
});

test("Plan adapters read managed routing directly from the Plans connection", () => {
    const entry = "@runwield/plans/managed-project-connection";
    const active = `import { managedPlanStoreActive } from "${entry}";`;
    const personal = `import { managedPersonalStoreActive } from "${entry}";`;
    equal(inspectPlanStoreImports("src/plan-store/project-plans.ts", active).length, 0);
    equal(inspectPlanStoreImports("src/plan-store/recording.ts", personal).length, 0);
    equal(inspectPlanStoreImports("src/tools/example.ts", active).length, 1);
    equal(inspectPlanStoreImports("src/tools/example.ts", personal).length, 1);
});

test("only the managed Plan adapter can enter a managed selection", () => {
    const entry = "@runwield/plans/managed-plan-scope";
    const enter = `import { withManagedPlanSelection } from "${entry}";`;
    const observe = `import { currentManagedPlanSelection } from "${entry}";`;
    equal(inspectPlanStoreImports("src/plan-store/managed.ts", enter).length, 0);
    equal(inspectPlanStoreImports("packages/plans/checkout-workflow-access.ts", observe).length, 0);
    for (const source of [enter, `const scope = await import("${entry}");`, `export * from "${entry}";`])
        equal(inspectPlanStoreImports("packages/plans/checkout-workflow-access.ts", source).length, 1, source);
    for (const file of ["packages/plans/index.ts", "src/plan-store/index.ts", "src/tools/example.ts"])
        equal(
            inspectPlanStoreImports(file, observe).some((issue) =>
                issue.message.startsWith("Managed Plan selection is private"),
            ),
            true,
            file,
        );
});

test("Project store binding can detect retained execution without accessing its record", async () => {
    const connection = await import("@runwield/plans/managed-project-connection");
    equal(connection.managedRetainedExecutionActive(), false);
    equal("currentManagedRetainedExecution" in connection, false);
    equal("withManagedRetainedExecution" in connection, false);
    const entry = "@runwield/plans/managed-retained-execution";
    const run = `import { withManagedRetainedExecution } from "${entry}";`;
    equal(inspectPlanStoreImports("packages/plans/managed-plan-scope.ts", run).length, 0);
    const publication = "packages/workflow/publication-machine.ts";
    for (const recordType of [
        `import type { RetainedManagedExecution } from "${entry}";`,
        `import { type RetainedManagedExecution } from "${entry}";`,
        `import { type RetainedManagedExecution as Record } from "${entry}";`,
    ])
        equal(inspectPlanStoreImports(publication, recordType).length, 0, recordType);
    for (const value of [
        `import { RetainedManagedExecution } from "${entry}";`,
        `import { type RetainedManagedExecution, currentManagedRetainedExecution } from "${entry}";`,
        `import { type RetainedManagedExecution as Shape, RetainedManagedExecution as Value } from "${entry}";`,
    ])
        equal(inspectPlanStoreImports(publication, value).length, 1, value);
    for (const file of [
        "packages/plans/index.ts",
        "packages/plans/managed-project-connection.ts",
        "packages/plans/project-store-binding.ts",
        "src/plan-store/retained-managed-execution.ts",
        publication,
    ]) {
        equal(inspectPlanStoreImports(file, run).length, 1, file);
        equal(inspectPlanStoreImports(file, `const retained = await import("${entry}");`).length, 1, file);
    }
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
    for (const [file, operation] of [
        ["src/shared/workflow/execution-worktree-rescue.ts", "findMissingExecutionSnapshot"],
        ["src/cmd/load-plan/plan-epic-flow.ts", "TargetBranchSnapshotUnavailableError"],
        ["src/shared/workflow/epic-branch.ts", "TargetBranchSnapshotUnavailableError"],
        ["src/shared/workflow/planning-target.ts", "TargetBranchSnapshotUnavailableError"],
        ["src/shared/workflow/planning-worktree-inspection.test.ts", "TargetBranchSnapshotUnavailableError"],
    ]) {
        equal(inspectPlanStoreImports(file, `import { ${operation} } from "${entry}";`).length, 0);
        const unrelated =
            operation === "findMissingExecutionSnapshot"
                ? "TargetBranchSnapshotUnavailableError"
                : "findMissingExecutionSnapshot";
        equal(inspectPlanStoreImports(file, `import { ${unrelated} } from "${entry}";`).length, 1);
        equal(inspectPlanStoreImports(file, `import { readRetainedExecutionPlan } from "${entry}";`).length, 1);
        equal(inspectPlanStoreImports(file, `const driver = await import("${entry}");`).length, 1);
    }
    const specifier = `import.meta.resolve("${entry}");`;
    equal(inspectPlanStoreImports("src/plan-store/managed.ts", specifier).length, 0);
    equal(inspectPlanStoreImports("src/shared/project-runtime-read-denial.test.ts", specifier).length, 0);
    equal(
        inspectPlanStoreImports(
            "src/shared/testing/retained-plan-fixture.ts",
            'import { bindProjectPlanStore } from "@runwield/plans/project-store-binding";',
        ).length,
        1,
    );
});

test("the Plans package cannot import application code, including type-only imports", () => {
    const file = "packages/plans/lifecycle.ts";
    const source = 'import type { ArchiveRetentionPolicy } from "../../src/shared/settings.ts";';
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
            'import { seedPlan } from "../shared/testing/plan-state-fixture.ts";',
        ).length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            "src/plan-store/new-operation.ts",
            'import { seedPlan } from "../shared/testing/plan-state-fixture.ts";',
        ).length,
        1,
    );
    equal(
        inspectPlanStoreImports(
            "src/tools/new.test.ts",
            'import { seedPlan } from "../shared/testing/plan-state-fixture.ts";',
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
            'export * from "../shared/testing/plan-state-fixture.ts";',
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
    const store = await import("../src/plan-store/index.ts");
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

test("only qualification code can import Plan mutation fixtures through test support", () => {
    for (const source of [
        'import * as fixture from "../shared/testing/plan-query-fixture.ts";',
        'export * from "../shared/testing/plan-query-fixture.ts";',
        'const fixture = await import("../shared/testing/plan-query-fixture.ts");',
        'const fixture = module.require("../shared/testing/plan-query-fixture.js");',
        'const fixture = module["require"]("../shared/testing/plan-query-fixture.ts");',
        '/** @import { archivePlan } from "../shared/testing/plan-query-fixture.ts" */\nexport const check = 1;',
        'import fixture = require("../shared/testing/plan-query-fixture.ts");',
        'await import("../shared/testing/plan-query-fixture.ts?raw");',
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
    const consumer = "src/ui/workspace/example.ts";
    const entry = 'import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";';
    const files = 'import { checkoutPlanDocumentFiles } from "@runwield/plans/checkout-plan-document-files";';
    equal(inspectPlanStoreImports(consumer, entry).length, 0);
    equal(inspectPlanStoreImports(consumer, entry.replace("import", "export")).length, 1);
    const privatePath = entry.replace(
        "@runwield/plans/checkout-plan-documents",
        "../../../packages/plans/checkout-plan-documents.ts",
    );
    equal(inspectPlanStoreImports(consumer, privatePath).length, 1);
    equal(inspectPlanStoreImports(consumer, files).length, 1);
    equal(inspectPlanStoreImports("src/plan-store/doctor.ts", files).length, 0);
    const { checkoutPlanDocuments } = await import("@runwield/plans/checkout-plan-documents");
    deepEqual(Object.keys(checkoutPlanDocuments), ["open"]);
});

test("Workspace consumers import moved checkout document types from the Plans owner", () => {
    const consumer = "src/ui/workspace/islands/PlanBodyEditor.tsx";
    const oldEntry = "../../../plan-store/index.ts";
    for (const source of [
        `import type { PlanBodyResource as Body } from "${oldEntry}";`,
        `import { type PlanBodyResource, readPlanDocuments } from "${oldEntry}";`,
        `type Body = import("${oldEntry}").PlanBodyResource;`,
        `export type { PlanBodyResource as Body } from "${oldEntry}";`,
        `import { readPlanMenuDocument } from "${oldEntry}";`,
    ]) {
        equal(inspectPlanStoreImports(consumer, source).length, 1, source);
    }
    const ownerType = 'import type { PlanBodyResource } from "@runwield/plans/checkout-plan-documents";';
    equal(inspectPlanStoreImports(consumer, ownerType).length, 0);
    equal(inspectPlanStoreImports(consumer, `import { readPlanDocuments } from "${oldEntry}";`).length, 0);
});

test("private Session review restoration is qualified by caller and operation", () => {
    const connection = "packages/session-runtime/live/connection.ts";
    const source = 'import { restorePlanReviewVersion } from "@runwield/plans/retained-plan-review";';
    equal(inspectPlanStoreImports(connection, source).length, 0);
    equal(inspectPlanStoreImports("src/ui/workspace/server/session-continuation.ts", source).length, 1);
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
    const browserHost = "src/ui/workspace/server/session-continuation.ts";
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
    for (const source of [
        `import * as review from "${entry}";`,
        `import { getPlanReviewOperationReference, preparePlanReviewVersion } from "${entry}";`,
        'import { preparePlanReviewDocument } from "../../../../packages/plans/review-snapshots.ts";',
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
        `import { recordManagedHumanReview } from "@runwield/plans/managed-checkout-plan-updates";`,
    ])
        equal(inspectPlanStoreImports(consumer, source).length, 1, source);
    const managedReview = 'import { recordManagedHumanReview } from "@runwield/plans/managed-checkout-plan-updates";';
    equal(inspectPlanStoreImports("src/plan-store/transitions.ts", managedReview).length, 0);
    equal(
        inspectPlanStoreImports(
            "src/plan-store/transitions.ts",
            managedReview.replace("recordManagedHumanReview", "saveManagedEpicReview"),
        ).length,
        1,
    );

    const { checkoutPlanUpdates } = await import("@runwield/plans/checkout-plan-updates");
    deepEqual(Object.keys(checkoutPlanUpdates), [
        "saveDefinition",
        "saveValidationCheckpoint",
        "saveEpicIntegrationReview",
        "recordDeviation",
    ]);
});

test("retained execution document evidence has one Plans entry point", async () => {
    const consumer = "packages/workflow/publication-revalidation.ts";
    const entry = "@runwield/plans/checkout-execution-documents";
    const grouped = `import { checkoutExecutionDocuments } from "${entry}";`;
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
        "prepare",
        "restore",
        "prepareSetupLifecycleEvidence",
        "matchesSetupLifecycleEvidence",
        "matchesSealedRecordingEvidence",
        "recoverSealedFormatting",
    ]);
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
        'import { sealManagedPublication } from "@runwield/plans/managed-publication";',
    ])
        equal(inspectPlanStoreImports(consumer, source).length, 1, source);
    const { checkoutPlanPublication } = await import("@runwield/plans/checkout-publication");
    deepEqual(Object.keys(checkoutPlanPublication), [
        "withScope",
        "withReviewedCandidate",
        "readReference",
        "recoverRecordingPreparation",
        "prepareGeneratedArtifacts",
        "restartValidation",
        "observeReviewedCandidate",
        "stageReviewedCandidate",
        "freezePolicy",
        "seal",
        "sealWithPolicy",
        "assertOwner",
        "settle",
        "prepareRecording",
        "prepareInPlace",
        "settleInPlace",
    ]);
});

test("only the Workflow checkout entry resolves the Plan binding", () => {
    const entry = "@runwield/plans/checkout-workflow-reference";
    const source = `import { resolveCheckoutWorkflowReference, type CheckoutWorkflowReference } from "${entry}";`;
    equal(inspectPlanStoreImports("packages/workflow/checkout.ts", source).length, 0);
    equal(inspectPlanStoreImports("src/cmd/load-plan/plan-execution.ts", source).length, 1);
    equal(inspectPlanStoreImports("packages/workflow/checkout.ts", `await import("${entry}");`).length, 1);
});
