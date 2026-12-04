import type { LoadedPlan } from "@runwield/plans/project-plan-catalog";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { readLocalHomeStore } from "@runwield/plans/local-plan-owner";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";
import { authenticatedProjectStoreRequest } from "../shared/remote/project-store-request.ts";
import { workRecords } from "@runwield/plans/work-records";
import { plans, type PlanFrontMatter } from "@runwield/plans";
import { openNativeFileLock } from "@runwield/resources/fs";
import {
    individualReviewDocumentRevision,
    inspectOperationReceipt,
    operationDigest,
    operationReceiptResultPath,
    planOperationReceiptDirectory,
    planReviewAnswerDigest,
    sequenceReviewDocumentRevision,
} from "@runwield/plans/operation-receipts";
import { withWorkRecordOwner, workRecordFiles } from "@runwield/plans/work-record-files";
import { parseProjectId, projects, type HomeProjectOwner } from "@runwield/projects";
import { constants, tmpdir } from "node:os";
import { test } from "node:test";
import { equal, deepEqual, ok, rejects, throws } from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { readFile, writeFile, unlink, mkdir, mkdtemp, rm, rename, symlink, stat, utimes } from "node:fs/promises";
import { PreparedProjectStore, saveChildFeaturePlans, savePlanProse } from "./index.ts";
import type { PlanWorktreeExpectation } from "@runwield/plans/lifecycle";
import {
    HISTORY_PAGE_CHARS,
    PROJECT_STORE_MAX_BYTES,
    PROJECT_STORE_REVIEW_ANSWER_HEADER,
    ProjectStoreClient,
    parseHistoryList,
    parseMilestoneDocuments,
    validateProjectStoreReply,
    validateProjectStoreRequest,
    type ProjectStoreBinding,
    type ProjectStoreReply,
    type ProjectStoreRequest,
} from "@runwield/plans/project-store-wire";
import { LaptopProjectStoreService } from "../shared/remote/project-store-service.ts";
import type {
    PulledPlanRevision,
    PushedPlanRevision,
    SharedPlan,
    UnsharePlanConfirmation,
    UnsharePlanResult,
} from "@runwield/plans/sharing";
import { PlanNotFoundError, StalePlanWriteError, type ProjectPlanDocument } from "@runwield/plans/store";
import type { composedRemoteFixture } from "../shared/remote/composed-store-fixture.ts";
import { withCollaborationServer } from "../cmd/plans/collaboration-command-test-fixture.ts";
import { withRetainedPlanFixture } from "../shared/testing/retained-plan-fixture.ts";
import { prepareSequenceReview } from "@runwield/plans/testing/retained-review";
import { create, packageFixture, read, startDriver, tree } from "../shared/testing/plan-package-fixture.ts";
import { recordPlanEvent } from "../shared/testing/plan-state-fixture.ts";
import { createExecutionStartPorts, startActiveExecutionWorkflow } from "../shared/workflow/execution-start.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

async function withOwnerPlanServer<Result>(serverUrl: string, run: () => Promise<Result>): Promise<Result> {
    const { setCustomSetting, setDefaultPlanServerUrl } = await import("../shared/settings.ts");
    const { getCustomSetting, PLAN_SERVER_URL_SETTING_KEY } = await import("@runwield/pi-ai/settings");
    const previous = getCustomSetting(PLAN_SERVER_URL_SETTING_KEY, "global");
    await setDefaultPlanServerUrl(serverUrl, "global");
    try {
        return await run();
    } finally {
        await setCustomSetting(PLAN_SERVER_URL_SETTING_KEY, previous, "global");
    }
}

test("a lost receipt is reconciled before a later local edit and original retries preserve that edit", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, { planName: "proposal", contextMarkdown: "# Before\n" });
        const before = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        const service = new PreparedProjectStore(fixture.root);
        const command = {
            kind: "save-prose" as const,
            planId: before.attrs.planId!,
            operationId: randomUUID(),
            expectedRevision: before.revision!,
            body: "# First\n",
        };
        const first = await service.execute(command);
        equal("status" in first.result && first.result.status, "completed");
        const directory = join(
            fixture.identity.executionAccountHome,
            ".wld",
            "projects",
            fixture.identity.projectId,
            "internal",
            "plan-packages",
        );
        const receiptPath = join(directory, "operations", `${command.operationId}.json`);
        const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
        // Arrange the qualified owner crash boundary: resource replaced, completion receipt not yet committed.
        await writeFile(
            receiptPath,
            JSON.stringify({ ...receipt, outcome: { operationId: command.operationId, status: "unstarted" } }),
        );
        await writeFile(
            join(directory, "operation-effect.json"),
            JSON.stringify({
                version: 1,
                receipt,
                path: before.path,
                beforeHash: hash("# Before\n"),
                after: "# First\n",
                afterHash: hash("# First\n"),
            }),
        );
        const afterFirst = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        await savePlanProse(fixture.root, "proposal", "# Later\n", afterFirst.revision!);
        deepEqual(await service.execute(command), first);
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.body, "# Later\n");
        await rejects(service.execute({ ...command, body: "# Different\n" }), /different request/);
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.body, "# Later\n");
    } finally {
        await fixture.cleanup();
    }
});

function connectPreparedStore(owner: LaptopProjectStoreService): ProjectStoreClient {
    return new ProjectStoreClient(
        (request) =>
            owner.handle(
                new Request("http://localhost/project-store", {
                    method: "POST",
                    body: request.body,
                    headers:
                        request.route === "/project-store" && request.retainReviewAnswer
                            ? { [PROJECT_STORE_REVIEW_ANSWER_HEADER]: "1" }
                            : undefined,
                }),
                () => true,
            ),
        owner.binding,
    );
}

test("the bound laptop catalog command preserves retained checkout results and diagnostics", async () => {
    const fixture = await packageFixture();
    try {
        const { projectId, repositoryId } = fixture.identity;
        const personalOwner = projects.home.find(projectId, repositoryId);
        ok(personalOwner);
        await authorCheckoutPlan(fixture.root, { planName: "canonical-only", contextMarkdown: "# Canonical\n" });
        const service = new LaptopProjectStoreService(fixture.root);
        const client = connectPreparedStore(service);
        const command = { kind: "plan-resource-catalog" as const };
        const canonical = await client.execute(command);
        ok("resourceCatalog" in canonical.result);
        deepEqual(
            canonical.result.resourceCatalog.resources.map(({ name }) => name),
            ["canonical-only"],
        );

        await withRetainedPlanFixture(fixture.root, async () => {
            const checkoutPlans = join(fixture.root, "docs", "plans");
            await mkdir(checkoutPlans, { recursive: true });
            const retainedId = "retained-plan-id";
            await writeFile(
                join(checkoutPlans, "retained.md"),
                `---\nplanId: ${retainedId}\nclassification: PLANNED_CHANGE\n---\n# Retained\n`,
            );
            await writeFile(join(checkoutPlans, "broken.md"), "---\nplanId: [\n---\n# Broken\n");
            const ownerRoot = projects.home.storeLocation(personalOwner);
            const checkoutBefore = await tree(fixture.root);
            const ownerBefore = await tree(ownerRoot);

            // The registered personal owner remains bound while the retained scope selects checkout documents.
            const reply = await projects.home.withOwner(personalOwner, () => client.execute(command));
            deepEqual(reply.binding, service.binding);
            ok("resourceCatalog" in reply.result);
            deepEqual(
                reply.result.resourceCatalog.resources.map(({ planId, body }) => [planId, body]),
                [[retainedId, "# Retained\n"]],
            );
            deepEqual(
                reply.result.resourceCatalog.diagnostics.map(({ name, kind }) => [name, kind]),
                [["broken", "malformed"]],
            );
            deepEqual(await tree(fixture.root), checkoutBefore);
            deepEqual(await tree(ownerRoot), ownerBefore);
        });
    } finally {
        await fixture.cleanup();
    }
});

test("child authoring replays its saved result after a lost reply and later child authoring", async () => {
    const fixture = await packageFixture();
    try {
        const owner = new LaptopProjectStoreService(fixture.root);
        const client = connectPreparedStore(owner);
        const disconnected = new ProjectStoreClient(async ({ body }) => {
            const response = await owner.handle(
                new Request("http://localhost/project-store", { method: "POST", body }),
                () => true,
            );
            equal(response.status, 200);
            return new Response(null, { status: 503 });
        }, owner.binding);
        await authorCheckoutPlan(fixture.root, {
            planName: "family",
            contextMarkdown: "# Family\n",
            definition: { classification: "PROJECT", type: "epic" },
        });
        const parent = await checkoutPlanDocuments.open(fixture.root).load("family");
        ok(parent?.attrs.planId && parent.revision);
        const child = {
            title: "Child",
            summary: "Original child summary",
            content: "# Original child\n",
            dependencies: [],
            order: 1,
            affectedPaths: ["child.ts"],
            executionAgent: "engineer" as const,
            collaborationRecommendation: "autonomous" as const,
        };
        const first = {
            kind: "author-children" as const,
            planId: parent.attrs.planId,
            expectedRevision: parent.revision,
            operationId: randomUUID(),
            children: [child],
            options: {},
            finalize: false,
        };
        const read = { kind: "read-children-result" as const, planId: first.planId, operationId: first.operationId };
        await rejects(client.execute(read));
        await rejects(disconnected.execute(first), /503/);
        const original = (await client.execute(read)).result;
        ok("children" in original);
        const saved = original.children[0];
        equal(original.children.length, 1);
        equal(saved.name, "family/child");
        equal(saved.path, (await checkoutPlanDocuments.open(fixture.root).load(saved.name))?.path);
        equal(saved.action, "created");
        equal(saved.metadata.summary, child.summary);
        const sidecar = join(
            planOperationReceiptDirectory(fixture.identity),
            "child-authoring-results",
            `${first.operationId}.json`,
        );
        deepEqual(JSON.parse(await readFile(sidecar, "utf8")), original.children);
        await rejects(client.execute({ ...read, planId: randomUUID() }));

        const afterFirst = await checkoutPlanDocuments.open(fixture.root).load("family");
        ok(afterFirst?.revision && afterFirst.revision !== first.expectedRevision);
        const laterChild = { ...child, summary: "New child summary", content: "# New child\n" };
        const later = await client.execute({
            ...first,
            expectedRevision: afterFirst.revision,
            operationId: randomUUID(),
            children: [laterChild],
        });
        ok("status" in later.result && later.result.status === "completed");
        const reconnected = connectPreparedStore(new LaptopProjectStoreService(fixture.root));
        const replay = (await reconnected.execute(first)).result;
        ok("status" in replay && replay.status === "completed");
        equal(replay.revision, afterFirst.revision);
        deepEqual((await reconnected.execute(read)).result, original);
        equal((await checkoutPlanDocuments.open(fixture.root).load(saved.name))?.body, laterChild.content);

        const historical = [
            {
                name: "family/03-child",
                path: join(
                    fixture.identity.executionAccountHome,
                    ".wld",
                    "projects",
                    fixture.identity.projectId,
                    "plans",
                    "family",
                    "03-child",
                    "context.md",
                ),
                title: "Historical child title",
                action: "updated",
                dependencies: ["family/02-previous"],
                metadata: {
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                    parentPlan: "family",
                    order: 3,
                    affectedPaths: ["old-child.ts"],
                    summary: "Historical child summary",
                    targetBranch: "release/historical",
                },
            },
        ];
        await writeFile(sidecar, JSON.stringify(historical));
        const reopened = connectPreparedStore(new LaptopProjectStoreService(fixture.root));
        deepEqual((await reopened.execute(read)).result, { children: historical });
    } finally {
        await fixture.cleanup();
    }
});

for (const wire of ["current", "legacy", "no worktree", "prepare execution", "legacy unsettled"] as const) {
    test(`a managed live review with ${wire} evidence replays its receipt after a newer Plan generation`, async () => {
        const fixture = await packageFixture();
        try {
            const summary = wire === "current" ? "Detailed Plan requirements. ".repeat(40_000) : undefined;
            await authorCheckoutPlan(fixture.root, {
                planName: "proposal",
                contextMarkdown: "# Before\n",
                ...(summary && { definition: { summary } }),
            });
            const before = await checkoutPlanDocuments.open(fixture.root).load("proposal");
            ok(before?.attrs.planId);
            const owner = new PreparedProjectStore(fixture.root);
            const client = connectPreparedStore(new LaptopProjectStoreService(fixture.root));
            if (summary) await rejects(client.execute({ kind: "plan-resource", planId: before.attrs.planId }), /413/);
            const capture = await owner.execute({
                kind: "capture-review",
                planId: before.attrs.planId,
                expectedRevision: before.revision,
            });
            ok("reviewInput" in capture.result);
            const command = {
                kind: "review-decision" as const,
                planId: before.attrs.planId,
                operationId: randomUUID(),
                expectedRevision: before.revision,
                sourceStatus: before.attrs.status,
                sourceMarkdown: before.markdown,
                controllerRevision:
                    wire === "current" || wire === "prepare execution" ? before.controllerRevision : null,
                ...(wire !== "no worktree" && { sourceWorktree: { kind: "none" as const } }),
                input: capture.result.reviewInput,
                decision: {
                    approved: true,
                    approvalAction: "later" as const,
                    plan: "# Reviewed\n",
                    feedback: "Original private feedback.",
                },
                classification: "PLANNED_CHANGE" as const,
                workKind: null,
            };
            const request = { binding: owner.binding, command };
            validateProjectStoreRequest(request);
            if (wire === "current") {
                const sourceWorktree = {
                    kind: "attempt",
                    id: randomUUID(),
                    planId: command.planId,
                    status: "active",
                    branch: "worktree/proposal",
                    baseBranch: "main",
                    baseRef: "refs/heads/main",
                    baseCommit: "a".repeat(40),
                } satisfies PlanWorktreeExpectation;
                validateProjectStoreRequest({ ...request, command: { ...command, sourceWorktree } });
                throws(
                    () =>
                        validateProjectStoreRequest({
                            ...request,
                            command: { ...command, sourceWorktree: { ...sourceWorktree, planId: randomUUID() } },
                        }),
                    /Invalid reviewed worktree evidence/,
                );
            }
            const lookup = {
                kind: "lookup-review-decision" as const,
                planId: command.planId,
                reviewOperationId: command.operationId,
                documentRevision: individualReviewDocumentRevision(
                    command.expectedRevision,
                    command.controllerRevision ?? undefined,
                    command.sourceWorktree,
                ),
                decisionDigest: planReviewAnswerDigest({
                    feedback: command.decision.feedback,
                    plan: command.decision.plan,
                    approvalAction: command.decision.approvalAction,
                    approved: command.decision.approved,
                }),
            };
            deepEqual((await client.execute(lookup)).result, { reviewCommitted: false });
            if (wire === "legacy unsettled") {
                const directory = planOperationReceiptDirectory(fixture.identity);
                const digest = operationDigest(JSON.stringify(request));
                for (const [folder, record] of [
                    [
                        "operations",
                        {
                            version: 1,
                            operationId: command.operationId,
                            planId: command.planId,
                            digest,
                            outcome: { operationId: command.operationId, status: "unstarted" },
                        },
                    ],
                    ["operation-identities", { digest }],
                ] as const) {
                    await mkdir(join(directory, folder), { recursive: true });
                    await writeFile(join(directory, folder, `${command.operationId}.json`), JSON.stringify(record));
                }
            }
            const first = await client.execute(
                command,
                undefined,
                wire === "prepare execution" ? "prepare_execution" : undefined,
            );
            validateProjectStoreReply(first, request);
            ok("status" in first.result && first.result.status === "completed" && first.result.revision);
            ok("reviewResult" in first.result && first.result.reviewResult?.approved);
            equal(first.result.reviewResult.planId, command.planId);
            deepEqual(first.result.reviewResult.planAttrs, { status: "approved", classification: "PLANNED_CHANGE" });
            equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))?.body, "# Reviewed\n");
            await savePlanProse(fixture.root, "proposal", "# External later edit\n", first.result.revision);
            const restarted = new LaptopProjectStoreService(fixture.root);
            const reconnected = new ProjectStoreClient(
                ({ body }) =>
                    restarted.handle(
                        new Request("http://localhost/project-store", { method: "POST", body }),
                        () => true,
                        false,
                    ),
                restarted.binding,
            );
            const reviewCommitted = wire !== "prepare execution" && wire !== "legacy unsettled";
            deepEqual((await reconnected.execute(lookup)).result, { reviewCommitted });
            const resumed = (await reconnected.execute({ ...lookup, kind: "resume-review-decision" })).result;
            deepEqual(
                resumed,
                reviewCommitted
                    ? {
                          reviewCommitted: true,
                          answer: {
                              kind: "individual",
                              result: first.result.reviewResult,
                              reference: {
                                  planId: lookup.planId,
                                  operationId: lookup.reviewOperationId,
                                  documentRevision: lookup.documentRevision,
                                  decisionDigest: lookup.decisionDigest,
                              },
                          },
                      }
                    : { reviewCommitted: false },
            );
            deepEqual(await client.execute(command), first);
            deepEqual((await reconnected.execute(lookup)).result, { reviewCommitted });
            if (wire === "current") {
                const lookupRequest = (binding: ProjectStoreBinding) =>
                    new Request("http://localhost/project-store", {
                        method: "POST",
                        body: JSON.stringify({ binding, command: lookup }),
                    });
                equal((await restarted.handle(lookupRequest(restarted.binding), () => false)).status, 403);
                equal(
                    (
                        await restarted.handle(
                            lookupRequest({ ...restarted.binding, projectId: parseProjectId(randomUUID())! }),
                            () => true,
                        )
                    ).status,
                    403,
                );
                for (const mismatch of [
                    { planId: randomUUID() },
                    { reviewOperationId: randomUUID() },
                    { documentRevision: hash("different display") },
                    { decisionDigest: planReviewAnswerDigest({ ...command.decision, feedback: "Changed feedback." }) },
                ]) {
                    deepEqual(
                        (await reconnected.execute({ ...lookup, ...mismatch, kind: "resume-review-decision" })).result,
                        {
                            reviewCommitted: false,
                        },
                    );
                }
                const directory = planOperationReceiptDirectory(fixture.identity);
                const receiptPath = join(directory, "operations", `${command.operationId}.json`);
                const committed = await readFile(receiptPath, "utf8");
                const receipt = JSON.parse(committed);
                const resultPath = operationReceiptResultPath(directory, command.operationId, "plan-review-results");
                const resultContents = await readFile(resultPath, "utf8");
                const savedResult = JSON.parse(resultContents);
                const contradicted = JSON.stringify({ ...savedResult, result: { approved: false } });
                await writeFile(resultPath, contradicted);
                deepEqual((await reconnected.execute(lookup)).result, { reviewCommitted: false });
                equal(await readFile(resultPath, "utf8"), contradicted);
                await writeFile(resultPath, resultContents);
                const pendingPath = join(directory, "operation-effect.json");
                for (const operationId of [randomUUID(), command.operationId]) {
                    const pending = JSON.stringify({ version: 1, receipt: { ...receipt, operationId } });
                    await writeFile(pendingPath, pending);
                    deepEqual((await reconnected.execute(lookup)).result, {
                        reviewCommitted: operationId !== command.operationId,
                    });
                    equal(await readFile(pendingPath, "utf8"), pending);
                    equal(await readFile(receiptPath, "utf8"), committed);
                }
                await unlink(pendingPath);
                const { reviewAnswerDigest: _proof, reviewResultDigest: _resultProof, ...olderReceipt } = receipt;
                for (const retained of [
                    olderReceipt,
                    { ...receipt, outcome: { operationId: command.operationId, status: "unstarted" } },
                ]) {
                    const contents = JSON.stringify(retained);
                    await writeFile(receiptPath, contents);
                    deepEqual((await reconnected.execute(lookup)).result, { reviewCommitted: false });
                    equal(await readFile(receiptPath, "utf8"), contents);
                }
                await writeFile(receiptPath, committed);
            }
            await rejects(owner.execute({ ...command, operationId: randomUUID() }), /changed|review/i);
            equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))?.body, "# External later edit\n");
        } finally {
            await fixture.cleanup();
        }
    });
}

test("a managed Sequence lookup confirms only a completed decision for the full displayed family", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, {
            planName: "sequence",
            contextMarkdown: "# Sequence\n",
            definition: { classification: "PROJECT", type: "sequence", targetBranch: "main" },
        });
        await saveChildFeaturePlans(fixture.root, "sequence", [
            {
                title: "First",
                summary: "First step",
                content: "# First\n",
                order: 1,
                dependencies: [],
                affectedPaths: ["first.ts"],
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
        ]);
        const documents = await prepareSequenceReview(fixture.root, "sequence");
        const parent = documents[0];
        ok(parent && documents.length === 2);
        const decision = {
            approved: true,
            approvalAction: "later" as const,
            documents: documents.map(({ planId, plan }) => ({ planId, plan })),
            feedback: "Sequence notes",
        };
        const command = {
            kind: "sequence-decision" as const,
            planId: parent.planId,
            operationId: randomUUID(),
            expectedRevision: parent.revision,
            documents,
            decision,
        };
        const lookup = {
            kind: "lookup-review-decision" as const,
            planId: parent.planId,
            reviewOperationId: command.operationId,
            documentRevision: sequenceReviewDocumentRevision(documents),
            decisionDigest: planReviewAnswerDigest(decision),
        };
        const client = connectPreparedStore(new LaptopProjectStoreService(fixture.root));
        deepEqual((await client.execute(lookup)).result, { reviewCommitted: false });
        const legacyOwner = new PreparedProjectStore(fixture.root);
        const legacyDecision = { approved: false, conversationTurn: true, documents: decision.documents };
        const legacyOperationId = randomUUID();
        const legacy = await legacyOwner.execute({
            ...command,
            operationId: legacyOperationId,
            decision: legacyDecision,
        });
        ok("status" in legacy.result && legacy.result.status === "completed");
        deepEqual(
            (
                await client.execute({
                    ...lookup,
                    reviewOperationId: legacyOperationId,
                    decisionDigest: planReviewAnswerDigest(legacyDecision),
                })
            ).result,
            { reviewCommitted: false },
        );
        const rejectedOperationId = randomUUID();
        const rejectedDecision = { ...decision, documents: decision.documents.slice(0, 1) };
        await client.execute({ ...command, operationId: rejectedOperationId, decision: rejectedDecision });
        deepEqual(
            (
                await client.execute({
                    ...lookup,
                    reviewOperationId: rejectedOperationId,
                    decisionDigest: planReviewAnswerDigest(rejectedDecision),
                })
            ).result,
            { reviewCommitted: false },
        );
        const { seedPlanController } = await import("../shared/testing/plan-state-fixture.ts");
        const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
        const child = documents[1];
        await checkoutPlanAccess.withWorkflow(fixture.root, child.planName, () =>
            seedPlanController(fixture.root, { planName: child.planName }, { updatedAt: "2026-12-02T15:00:00Z" }),
        );
        const snapshot = await client.execute({ kind: "sequence-snapshot", planId: parent.planId });
        ok("sequenceDocuments" in snapshot.result);
        ok(snapshot.result.sequenceDocuments[1].revision !== child.revision);
        equal(sequenceReviewDocumentRevision(snapshot.result.sequenceDocuments), lookup.documentRevision);
        for (const member of documents) {
            ok(member.packageInput);
            const { inputs, definitionHash } = member.packageInput;
            deepEqual(
                (
                    await client.execute({
                        kind: "check-review-source",
                        planId: member.planId,
                        expectedRevision: member.revision,
                        sourceStatus: member.frontmatter.status,
                        sourceMarkdown: member.plan,
                        controllerRevision: null,
                        sourceWorktree: { kind: "none" },
                        input: { inputs, definitionHash },
                    })
                ).result,
                { reviewSourceMatches: true },
            );
        }
        await client.execute(command);
        const reconnected = connectPreparedStore(new LaptopProjectStoreService(fixture.root));
        deepEqual((await reconnected.execute(lookup)).result, { reviewCommitted: true });
        const resumed = (await reconnected.execute({ ...lookup, kind: "resume-review-decision" })).result;
        ok("reviewCommitted" in resumed && resumed.reviewCommitted && resumed.answer?.kind === "sequence");
        const saved = (
            await reconnected.execute({
                kind: "read-sequence-result",
                planId: parent.planId,
                operationId: command.operationId,
            })
        ).result;
        ok("sequenceResult" in saved);
        deepEqual(resumed.answer.result, saved.sequenceResult);
        equal(resumed.answer.result.workflowOutcome?.outcome, "saved");
        const reviewPath = operationReceiptResultPath(
            planOperationReceiptDirectory(fixture.identity),
            command.operationId,
            "sequence-review-results",
        );
        const savedReview = await readFile(reviewPath, "utf8");
        const decoded = JSON.parse(savedReview);
        const contradicted = JSON.stringify({ ...decoded, result: { ...decoded.result, approved: false } });
        await writeFile(reviewPath, contradicted);
        deepEqual((await reconnected.execute({ ...lookup, kind: "resume-review-decision" })).result, {
            reviewCommitted: false,
        });
        equal(await readFile(reviewPath, "utf8"), contradicted);
        await writeFile(reviewPath, savedReview);
        deepEqual(
            (
                await reconnected.execute({
                    ...lookup,
                    documentRevision: sequenceReviewDocumentRevision(documents.slice(0, 1)),
                })
            ).result,
            { reviewCommitted: false },
        );
        deepEqual(
            (
                await reconnected.execute({
                    ...lookup,
                    decisionDigest: planReviewAnswerDigest({
                        ...decision,
                        documents: decision.documents.map((item, index) =>
                            index === 1 ? { ...item, feedback: "Different child feedback" } : item,
                        ),
                    }),
                })
            ).result,
            { reviewCommitted: false },
        );
        equal((await checkoutPlanDocuments.open(fixture.root).load("sequence/first"))?.attrs.status, "ready_for_work");
    } finally {
        await fixture.cleanup();
    }
});

test("an ordinary managed review approves its unchanged displayed source", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        try {
            ok(await fixture.run("managed-author"));
            deepEqual(JSON.parse(await fixture.run("managed-live-review")), { approved: true });
            equal((await checkoutPlanDocuments.open(fixture.root).load("repeatable"))?.attrs.status, "approved");
        } finally {
            await fixture.cleanup();
        }
    });
});

test("managed review checks the original retained generation, and can commit after a timestamp update", async () => {
    const { readPlanPackage, updatePlanPackageMetadata } = await import("@runwield/plans/package-storage");
    const { seedPlanController } = await import("../shared/testing/plan-state-fixture.ts");
    const { planReviewDocumentRevision, preparePlanReviewVersion } =
        await import("@runwield/plans/retained-plan-review");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, { planName: "proposal", contextMarkdown: "# Reviewed Plan\n" });
        const before = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        const planId = before.attrs.planId!;
        const client = connectPreparedStore(new LaptopProjectStoreService(fixture.root));
        const { result } = await client.execute({ kind: "capture-review", planId, expectedRevision: before.revision });
        ok("reviewInput" in result);
        ok(result.reviewInput.reviewDocumentsRevision);
        const decision = { approved: true, approvalAction: "later" } as const;
        const { displayedVersion } = await preparePlanReviewVersion(fixture.root, "proposal", before.path);
        const reviewDocumentRevision = planReviewDocumentRevision(displayedVersion);
        ok(reviewDocumentRevision);
        await checkoutPlanAccess.withWorkflow(fixture.root, "proposal", () =>
            seedPlanController(fixture.root, { planName: "proposal" }, { updatedAt: "2026-11-05T12:00:00Z" }),
        );
        const observed = await readPlanPackage(fixture.identity, { planId });
        ok(observed.kind === "loaded");
        const { definition, references, revision } = observed.metadata;
        const { classification, status, ...details } = definition;
        await updatePlanPackageMetadata(fixture.identity, planId, revision, {
            references: { ...references, sessionIds: [randomUUID()] },
            definition: { status, ...details, classification },
        });
        const current = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        const command = {
            kind: "review-decision",
            operationId: randomUUID(),
            planId,
            expectedRevision: before.revision,
            sourceStatus: before.attrs.status,
            sourceMarkdown: before.markdown,
            controllerRevision: before.controllerRevision,
            sourceWorktree: { kind: "none" },
            input: result.reviewInput,
            reviewDocumentRevision,
            decision,
            classification: "PLANNED_CHANGE",
            workKind: null,
        } as const;
        await rejects(
            client.execute({ ...command, operationId: randomUUID(), sourceMarkdown: "# Different reviewed text\n" }),
            /evidence changed/,
        );
        await rejects(
            client.execute({
                ...command,
                operationId: randomUUID(),
                expectedRevision: current.revision,
                controllerRevision: current.controllerRevision,
            }),
            /evidence changed/,
        );
        deepEqual(await checkoutPlanDocuments.open(fixture.root).load("proposal"), current);
        const committed = await client.execute(command);
        ok("reviewResult" in committed.result && committed.result.reviewResult?.approved);
        deepEqual(await client.execute(command), committed);
        deepEqual(
            (
                await client.execute({
                    kind: "lookup-review-decision",
                    planId,
                    reviewOperationId: command.operationId,
                    documentRevision: reviewDocumentRevision,
                    decisionDigest: planReviewAnswerDigest(decision),
                })
            ).result,
            { reviewCommitted: true },
        );
    } finally {
        await fixture.cleanup();
    }
});

test("old managed captures accept only owner-proven bookkeeping generations", async () => {
    const { capturePlanReviewInput } = await import("@runwield/plans/testing/retained-review");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const { seedPlanController } = await import("../shared/testing/plan-state-fixture.ts");
    const fixture = await packageFixture();
    try {
        for (const planName of ["unchanged", "bookkeeping", "staged", "substantive", "unproven"] as const) {
            await authorCheckoutPlan(fixture.root, { planName, contextMarkdown: "# Original\n" });
            const before = (await checkoutPlanDocuments.open(fixture.root).load(planName))!;
            // A local package capture has the historic input manifest without managed review evidence.
            const input = await capturePlanReviewInput(fixture.root, planName, before.revision);
            ok(input);
            const command = {
                kind: "review-decision",
                operationId: randomUUID(),
                planId: before.attrs.planId!,
                expectedRevision: before.revision,
                sourceStatus: before.attrs.status,
                sourceMarkdown: before.markdown,
                controllerRevision: null,
                input,
                decision: { approved: true, approvalAction: "later" },
                classification: "PLANNED_CHANGE",
                workKind: null,
            } as const;
            const client = connectPreparedStore(new LaptopProjectStoreService(fixture.root));
            if (planName !== "unchanged") {
                const timestamp = (updatedAt: string) =>
                    checkoutPlanAccess.withWorkflow(fixture.root, planName, () =>
                        seedPlanController(fixture.root, { planName }, { updatedAt }),
                    );
                await timestamp("2026-11-05T12:00:00Z");
                const metadataPath = join(dirname(before.path), "plan.wld.json");
                const previousMetadata = await readFile(metadataPath);
                if (planName === "substantive") {
                    await checkoutPlanAccess.withWorkflow(fixture.root, planName, () =>
                        seedPlanController(fixture.root, { planName }, { failureReason: "New controller evidence" }),
                    );
                }
                await timestamp("2026-11-05T13:00:00Z");
                if (planName === "staged") await writeFile(metadataPath, previousMetadata);
                if (planName === "unproven") {
                    const directory = planOperationReceiptDirectory(fixture.identity);
                    await unlink(join(directory, "review-continuity", `${command.planId}.json`));
                }
            }
            if (planName === "substantive" || planName === "unproven") {
                await rejects(client.execute(command), /evidence changed/);
                equal((await checkoutPlanDocuments.open(fixture.root).load(planName))?.attrs.status, "draft");
            } else {
                const committed = await client.execute(command);
                ok("reviewResult" in committed.result && committed.result.reviewResult?.approved);
            }
        }
    } finally {
        await fixture.cleanup();
    }
});

test("a legacy managed family digest survives key reorder requests for the child and parent", async () => {
    const { readPlanPackage, updatePlanPackageMetadata } = await import("@runwield/plans/package-storage");
    const { capturePlanReviewInput } = await import("@runwield/plans/testing/retained-review");
    const fixture = await packageFixture();
    try {
        const tickets = [{ url: "https://example.test/tickets/1", title: "Preserve this ticket" }];
        await authorCheckoutPlan(fixture.root, {
            planName: "family",
            contextMarkdown: "# Epic\n",
            definition: { classification: "PROJECT", type: "epic", tickets },
        });
        await authorCheckoutPlan(fixture.root, {
            planName: "family/child",
            parentPlan: "family",
            contextMarkdown: "# Child\n",
            definition: { title: "Child work", tickets },
        });
        const displayed = (await checkoutPlanDocuments.open(fixture.root).load("family/child"))!;
        const captured = await capturePlanReviewInput(fixture.root, "family/child", displayed.revision);
        ok(captured);
        equal(captured.inputs.length, 2);
        const family = await Promise.all(
            captured.inputs.map(({ planId }) => readPlanPackage(fixture.identity, { planId })),
        );
        if (!family.every((member) => member.kind === "loaded")) throw new Error("Review family is unavailable.");
        // Reproduce the old ordered serialization from the actual captured package metadata.
        const definitionHash = hash(
            JSON.stringify(
                family.map(({ metadata }) => {
                    const { status: _status, ...definition } = metadata.definition;
                    return {
                        planId: metadata.planId,
                        definition,
                        parentPlanId: metadata.parentPlanId,
                        dependencyPlanIds: metadata.dependencyPlanIds,
                    };
                }),
            ),
        );
        ok(definitionHash !== captured.definitionHash);
        for (const { metadata } of family) {
            const { status, classification, tickets, ...details } = metadata.definition;
            const reordered = {
                ...details,
                status,
                classification,
                tickets: tickets?.map(({ url, ...ticket }) => ({ ...ticket, url })),
            };
            ok(JSON.stringify(reordered) !== JSON.stringify(metadata.definition));
            const updated = await updatePlanPackageMetadata(fixture.identity, metadata.planId, metadata.revision, {
                definition: reordered,
                controller: { ...metadata.controller, updatedAt: "2026-11-05T14:00:00Z" },
            });
            equal(updated.revision, metadata.revision + 1);
            equal(JSON.stringify(updated.definition), JSON.stringify(metadata.definition));
        }
        const client = connectPreparedStore(new LaptopProjectStoreService(fixture.root));
        const source = {
            planId: displayed.attrs.planId!,
            expectedRevision: displayed.revision,
            sourceStatus: displayed.attrs.status,
            sourceMarkdown: displayed.markdown,
            controllerRevision: null,
            sourceWorktree: { kind: "none" },
            input: { inputs: captured.inputs, definitionHash },
        } as const;
        const checked = await client.execute({ ...source, kind: "check-review-source" });
        deepEqual(checked.result, { reviewSourceMatches: true });
        const refused = await client.execute({
            ...source,
            kind: "check-review-source",
            input: { ...source.input, definitionHash: "0".repeat(64) },
        });
        deepEqual(refused.result, { reviewSourceMatches: false });
        const committed = await client.execute({
            ...source,
            kind: "review-decision",
            operationId: randomUUID(),
            decision: { approved: true, approvalAction: "later" },
            classification: "PLANNED_CHANGE",
            workKind: null,
        });
        ok("reviewResult" in committed.result && committed.result.reviewResult?.approved);
    } finally {
        await fixture.cleanup();
    }
});

test("managed review rejects changed policy and workflow documents before recording an answer", async () => {
    const fixture = await packageFixture();
    try {
        const client = connectPreparedStore(new LaptopProjectStoreService(fixture.root));
        for (const planName of ["policy-example", "validation-example"] as const) {
            await authorCheckoutPlan(fixture.root, {
                planName,
                contextMarkdown: "# Proposal\n",
                validationMarkdown: "Run the original check.\n",
            });
            const displayed = (await checkoutPlanDocuments.open(fixture.root).load(planName))!;
            const planId = displayed.attrs.planId!;
            const raw = { planId, expectedRevision: displayed.revision };
            const { result } = await client.execute({ ...raw, kind: "capture-review" });
            ok("reviewInput" in result);
            const write = { ...raw, operationId: randomUUID() };
            if (planName === "policy-example") {
                await client.execute({
                    ...write,
                    kind: "save-definition",
                    changes: { executionAgent: "frontend-engineer" },
                });
            } else {
                await client.execute({
                    ...write,
                    kind: "save-document",
                    resource: "validation.md",
                    body: "Run a different check.\n",
                });
            }
            const afterWrite = await checkoutPlanDocuments.open(fixture.root).load(planName);
            await rejects(
                client.execute({
                    ...raw,
                    kind: "review-decision",
                    operationId: randomUUID(),
                    sourceStatus: displayed.attrs.status,
                    sourceMarkdown: displayed.markdown,
                    controllerRevision: displayed.controllerRevision,
                    sourceWorktree: { kind: "none" },
                    input: result.reviewInput,
                    decision: { approved: true, approvalAction: "later" },
                    classification: "PLANNED_CHANGE",
                    workKind: null,
                }),
                /evidence changed/,
            );
            deepEqual(await checkoutPlanDocuments.open(fixture.root).load(planName), afterWrite);
        }
    } finally {
        await fixture.cleanup();
    }
});

test("public managed review replays a legacy revision-only reply with the original approved policy", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        const requests: ProjectStoreRequest[] = [];
        let committedRevision: string | undefined;
        const proxy = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(request) {
                const path = new URL(request.url).pathname;
                const upstream = new Request(new URL(path, fixture.endpoint), request);
                if (path !== "/project-store") return await fetch(upstream);
                const payload: ProjectStoreRequest = await upstream.clone().json();
                if (payload.command.kind === "capture-review") {
                    const response = await fetch(upstream);
                    if (!response.ok) return response;
                    const reply: ProjectStoreReply = await response.json();
                    ok("reviewInput" in reply.result);
                    const { reviewDocumentsRevision: _capability, ...legacyInput } = reply.result.reviewInput;
                    return Response.json({ ...reply, result: { reviewInput: legacyInput } });
                }
                if (payload.command.kind !== "review-decision") return await fetch(upstream);
                equal(payload.command.reviewDocumentRevision, undefined);
                const response = await fetch(upstream);
                if (!response.ok) return response;
                requests.push(payload);
                const reply: ProjectStoreReply = await response.json();
                ok("status" in reply.result && reply.result.status === "completed" && reply.result.revision);
                if (requests.length === 1) {
                    committedRevision = reply.result.revision;
                    const { client } = await connectAuthoringOwner(fixture);
                    await client.execute({
                        kind: "save-definition",
                        operationId: randomUUID(),
                        planId: payload.command.planId,
                        expectedRevision: committedRevision,
                        changes: { executionAgent: "engineer", collaborationRecommendation: "autonomous" },
                    });
                    return new Response(null, { status: 503 });
                }
                const { reviewResult: _reviewResult, planId: _planId, ...legacyResult } = reply.result;
                return Response.json({ binding: reply.binding, result: legacyResult });
            },
        });
        try {
            const planId = await fixture.run("managed-author");
            const reviewed = JSON.parse(await fixture.run("managed-live-review-retry", proxy.port));
            const latest = await checkoutPlanDocuments.open(fixture.root).load("repeatable");
            ok(committedRevision && latest && latest.revision !== committedRevision);
            equal(latest.attrs.executionAgent, "engineer");
            equal(latest.attrs.collaborationRecommendation, "autonomous");
            equal(reviewed.approved, true);
            equal(reviewed.planId, planId);
            equal(reviewed.revision, committedRevision);
            equal(reviewed.planAttrs.executionAgent, "frontend-engineer");
            equal(reviewed.planAttrs.collaborationRecommendation, "pair");
            deepEqual(requests, [requests[0], requests[0]]);
        } finally {
            proxy.stop(true);
            await fixture.cleanup();
        }
    });
});

for (const scenario of [
    { wire: "current", update: "meaningful controller evidence", approved: false },
    { wire: "current", update: "controller timestamp only", approved: true },
    { wire: "legacy", update: "meaningful controller evidence", approved: false },
    { wire: "legacy", update: "controller timestamp only", approved: true },
] as const) {
    test(`a ${scenario.wire} managed review ${scenario.approved ? "can proceed" : "requires a refresh"} after changing ${scenario.update}`, async () => {
        const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
        const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
        const { seedPlanController } = await import("../shared/testing/plan-state-fixture.ts");
        const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
        await withProcessGlobalTestLock(async () => {
            const fixture = await composedRemoteFixture();
            let changedPlan: LoadedPlan | null = null;
            const proxy = Bun.serve({
                port: 0,
                hostname: "127.0.0.1",
                async fetch(request) {
                    const path = new URL(request.url).pathname;
                    if (path === "/project-store") {
                        const payload: ProjectStoreRequest = await request.clone().json();
                        const { command } = payload;
                        if (command.kind === "review-decision") {
                            const displayed = await checkoutPlanDocuments.open(fixture.root).load("repeatable");
                            ok(displayed);
                            equal(command.controllerRevision, displayed.controllerRevision);
                            equal(command.expectedRevision, displayed.revision);
                            deepEqual(command.sourceWorktree, { kind: "none" });
                            const updates =
                                scenario.update === "controller timestamp only"
                                    ? { updatedAt: "2026-11-05T12:00:00Z" }
                                    : { failureReason: "New Core evidence." };
                            await checkoutPlanAccess.withWorkflow(fixture.root, "repeatable", () =>
                                seedPlanController(fixture.root, { planName: "repeatable" }, updates),
                            );
                            changedPlan = await checkoutPlanDocuments.open(fixture.root).load("repeatable");
                            ok(changedPlan && changedPlan.controllerRevision !== command.controllerRevision);
                            equal(changedPlan.body, displayed.body);
                            equal(changedPlan.attrs.status, "draft");
                            if (scenario.wire === "legacy")
                                return await fetch(new URL(path, fixture.endpoint), {
                                    method: request.method,
                                    headers: { ...fixture.headers, "Content-Type": "application/json" },
                                    body: JSON.stringify({
                                        ...payload,
                                        command: {
                                            ...command,
                                            controllerRevision: null,
                                            reviewDocumentRevision: undefined,
                                        },
                                    }),
                                });
                        }
                    }
                    return await fetch(new Request(new URL(path, fixture.endpoint), request));
                },
            });
            try {
                ok(await fixture.run("managed-author"));
                deepEqual(JSON.parse(await fixture.run("managed-live-review", proxy.port)), {
                    approved: scenario.approved,
                    ...(!scenario.approved && { cancellationReason: "stale_plan_review" }),
                });
                ok(changedPlan);
                if (!scenario.approved) {
                    deepEqual(await checkoutPlanDocuments.open(fixture.root).load("repeatable"), changedPlan);
                    deepEqual(JSON.parse(await fixture.run("managed-live-review")), { approved: true });
                }
                equal((await checkoutPlanDocuments.open(fixture.root).load("repeatable"))?.attrs.status, "approved");
            } finally {
                proxy.stop(true);
                await fixture.cleanup();
            }
        });
    });
}

test("concurrent duplicates have one outcome while a stale competing write is refused", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, {
            planName: "proposal",
            contextMarkdown: "# Before\n",
            validationMarkdown: "# Initial validation\n",
        });
        const before = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        const service = new PreparedProjectStore(fixture.root);
        const command = {
            kind: "save-document" as const,
            resource: "validation.md",
            planId: before.attrs.planId!,
            operationId: randomUUID(),
            expectedRevision: before.revision!,
            body: "# First\n",
        };
        const [first, second] = await Promise.all([service.execute(command), service.execute(command)]);
        deepEqual(first, second);
        await rejects(service.execute({ ...command, operationId: randomUUID(), body: "# Lost\n" }), /[Ss]tale|changed/);
        const { result } = await service.execute({ kind: "read", planId: command.planId, resource: command.resource });
        ok("status" in first.result && first.result.status === "completed" && first.result.revision);
        ok("body" in result);
        equal(result.body, "# First\n");
        equal(first.result.revision, result.revision);
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.body, "# Before\n");
        const later = await savePlanProse(fixture.root, "proposal", "# Later\n", first.result.revision);
        ok(later !== first.result.revision);
        deepEqual(await service.execute(command), first);
    } finally {
        await fixture.cleanup();
    }
});

test("service mutation waits for another process holding the native Plan lock", async () => {
    const fixture = await packageFixture();
    let held: ReturnType<typeof startDriver> | undefined;
    try {
        await authorCheckoutPlan(fixture.root, { planName: "proposal", contextMarkdown: "# Before\n" });
        const before = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        held = startDriver({ identity: fixture.identity, command: "hold", planId: before.attrs.planId! });
        await held.ready();
        let settled = false;
        const mutation = new PreparedProjectStore(fixture.root)
            .execute({
                kind: "save-prose",
                planId: before.attrs.planId!,
                operationId: randomUUID(),
                expectedRevision: before.revision!,
                body: "# After\n",
            })
            .then((result) => {
                settled = true;
                return result;
            });
        await new Promise((resolve) => setTimeout(resolve, 80));
        equal(settled, false);
        held.child.kill("SIGKILL");
        await held.done;
        held = undefined;
        const outcome = (await mutation).result;
        equal("status" in outcome && outcome.status, "completed");
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.body, "# After\n");
    } finally {
        if (held) {
            held.child.kill("SIGKILL");
            await held.done;
        }
        await fixture.cleanup();
    }
});

test("definition and lifecycle commands preserve owner policy and reject protected patches", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, { planName: "proposal", contextMarkdown: "# Before\n" });
        const service = new PreparedProjectStore(fixture.root);
        let plan = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        await service.execute({
            kind: "save-definition",
            operationId: randomUUID(),
            planId: plan.attrs.planId!,
            expectedRevision: plan.revision!,
            changes: { summary: "Edited through owner" },
        });
        plan = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        equal(plan.attrs.summary, "Edited through owner");
        const changes = { summary: "Forbidden", status: "verified" };
        await rejects(
            service.execute({
                kind: "save-definition",
                operationId: randomUUID(),
                planId: plan.attrs.planId!,
                expectedRevision: plan.revision!,
                changes,
            }),
            /protected field/,
        );
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.revision, plan.revision);
        const event = {
            kind: "record-event" as const,
            operationId: randomUUID(),
            planId: plan.attrs.planId!,
            expectedRevision: plan.revision!,
            event: "review_approved" as const,
        };
        const outcome = await service.execute(event);
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.attrs.status, "approved");
        deepEqual(await service.execute(event), outcome);
        const approved = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        await rejects(
            service.execute({
                ...event,
                operationId: randomUUID(),
                expectedRevision: approved.revision!,
                event: "hold_reset_to_draft",
            }),
            /hold|transition|event/i,
        );
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.attrs.status, "approved");
    } finally {
        await fixture.cleanup();
    }
});

test("large Plans archive, restore, and replay over the unchanged managed reply limit", async () => {
    const fixture = await packageFixture();
    try {
        const service = new LaptopProjectStoreService(fixture.root);
        const client = connectPreparedStore(service);
        const body = `# Original Plan\n\n${"Plan history and requirements. ".repeat(38_000)}\n`;
        ok(Buffer.byteLength(body) > PROJECT_STORE_MAX_BYTES);
        const { planId, revision } = await new PreparedProjectStore(fixture.root).author({
            planName: "proposal",
            contextMarkdown: body,
        });
        await rejects(client.execute({ kind: "plan-resource", planId }), /refused \(413\)/);
        const event = {
            kind: "record-event" as const,
            operationId: randomUUID(),
            planId,
            expectedRevision: revision,
            event: "review_approved" as const,
        };
        const committedEvent = await client.execute(event);
        ok("status" in committedEvent.result && committedEvent.result.revision);
        deepEqual(Object.keys(committedEvent.result).sort(), ["operationId", "planId", "revision", "status"]);
        const approved = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        equal(approved.attrs.status, "approved");
        equal(approved.revision, committedEvent.result.revision);
        const archive = {
            kind: "archive-plan" as const,
            operationId: randomUUID(),
            planId,
            expectedRevision: committedEvent.result.revision,
            reason: "Owner decision",
            force: true,
            now: "2026-11-01T00:00:00.000Z",
        };
        await rejects(
            client.execute({ ...archive, operationId: randomUUID(), expectedRevision: revision }),
            (error) =>
                error instanceof StalePlanWriteError &&
                "revision" in committedEvent.result &&
                error.currentRevision === committedEvent.result.revision,
        );
        const directory = planOperationReceiptDirectory(fixture.identity);
        const obsoleteSnapshot = join(directory, "plan-lifecycle-documents", `${archive.operationId}.json`);
        await mkdir(obsoleteSnapshot, { recursive: true });
        const committedArchive = await client.execute(archive);
        ok("status" in committedArchive.result && committedArchive.result.revision);
        deepEqual(Object.keys(committedArchive.result).sort(), ["operationId", "planId", "revision", "status"]);
        await rejects(
            client.execute({ ...event, operationId: randomUUID(), expectedRevision: committedArchive.result.revision }),
            PlanNotFoundError,
        );
        await rejects(client.execute({ ...event, operationId: randomUUID(), planId: randomUUID() }), PlanNotFoundError);
        deepEqual(await client.execute(event), committedEvent);
        const history = await client.execute({ kind: "list-history", planId, offset: 0, snapshot: "" });
        ok("historyPage" in history.result);
        ok(
            parseHistoryList(history.result.historyPage.text, planId).milestones.some(
                ({ milestone }) => milestone === "archived",
            ),
        );
        // Older clients used a separate archived rename command before requesting restore.
        const rename = {
            kind: "rename-plan" as const,
            operationId: randomUUID(),
            planId,
            expectedRevision: committedArchive.result.revision,
            name: "renamed-proposal",
        };
        const committedRename = await client.execute(rename);
        ok("status" in committedRename.result && committedRename.result.revision);
        const restore = {
            kind: "restore-plan" as const,
            operationId: randomUUID(),
            planId,
            expectedRevision: committedRename.result.revision,
        };
        const restoreWithName = { ...restore, name: "unexpected" };
        throws(
            () => validateProjectStoreRequest({ binding: service.binding, command: restoreWithName }),
            /Unsupported store operation or fields/,
        );
        const committedRestore = await client.execute(restore);
        ok("status" in committedRestore.result && committedRestore.result.revision);
        deepEqual(Object.keys(committedRestore.result).sort(), ["operationId", "planId", "revision", "status"]);
        const restored = (await checkoutPlanDocuments.open(fixture.root).load(rename.name))!;
        equal(restored.body, body);
        equal(restored.revision, committedRestore.result.revision);
        ok(restored.attrs.restoredAt);

        await savePlanProse(fixture.root, rename.name, "# Later Plan\n", restored.revision);
        const reopened = connectPreparedStore(new LaptopProjectStoreService(fixture.root));
        deepEqual(await reopened.execute(event), committedEvent);
        deepEqual(await reopened.execute(archive), committedArchive);
        await rejects(reopened.execute({ ...archive, reason: "Different intent" }), /refused \(409\)/);
        deepEqual(await reopened.execute(rename), committedRename);
        deepEqual(await reopened.execute(restore), committedRestore);
        equal((await checkoutPlanDocuments.open(fixture.root).load(rename.name))!.body, "# Later Plan\n");
    } finally {
        await fixture.cleanup();
    }
});

test("a legacy lifecycle effect verifies its retained document before recovery and replays compactly", async () => {
    const fixture = await packageFixture();
    try {
        const service = new PreparedProjectStore(fixture.root);
        const { planId, revision } = await service.author({
            planName: "proposal",
            contextMarkdown: "# Original Plan\n",
        });
        const command = {
            kind: "record-event" as const,
            operationId: randomUUID(),
            planId,
            expectedRevision: revision,
            event: "review_approved" as const,
        };
        const metadataPath = join(
            dirname((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.path),
            "plan.wld.json",
        );
        const before = await readFile(metadataPath, "utf8");
        const reply = await service.execute(command);
        ok("status" in reply.result && reply.result.revision);
        const after = await readFile(metadataPath, "utf8");
        const directory = planOperationReceiptDirectory(fixture.identity);
        const receiptPath = join(directory, "operations", `${command.operationId}.json`);
        const snapshotPath = join(directory, "plan-lifecycle-documents", `${command.operationId}.json`);
        const doc = JSON.stringify({ planId, revision: reply.result.revision, body: "# Original Plan\n" });
        const { outcome, ...receipt } = JSON.parse(await readFile(receiptPath, "utf8"));
        delete outcome.planId;
        await mkdir(dirname(snapshotPath), { recursive: true });
        await writeFile(snapshotPath, `${doc} `);
        await writeFile(metadataPath, before);
        await writeFile(
            receiptPath,
            JSON.stringify({ ...receipt, outcome: { operationId: command.operationId, status: "unstarted" } }),
        );
        await writeFile(
            join(directory, "operation-effect.json"),
            JSON.stringify({
                version: 1,
                receipt: { ...receipt, lifecycleDocumentDigest: hash(doc), outcome },
                path: metadataPath,
                beforeHash: hash(before),
                after,
                afterHash: hash(after),
            }),
        );
        await rejects(service.execute(command), /Committed lifecycle document evidence changed/);
        equal(await readFile(metadataPath, "utf8"), before);
        await writeFile(snapshotPath, doc);
        deepEqual(await service.execute(command), reply);
        equal(await readFile(metadataPath, "utf8"), after);
        await unlink(snapshotPath);
        deepEqual(await service.execute(command), reply);
        validateProjectStoreReply(
            JSON.parse(JSON.stringify({ ...reply, result: { ...outcome, document: JSON.parse(doc) } })),
            { binding: reply.binding, command },
        );
    } finally {
        await fixture.cleanup();
    }
});

test("missing or corrupt receipts never turn a reserved identity into a new mutation", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, { planName: "proposal", contextMarkdown: "# Before\n" });
        const before = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        const service = new PreparedProjectStore(fixture.root);
        const command = {
            kind: "save-prose" as const,
            planId: before.attrs.planId!,
            operationId: randomUUID(),
            expectedRevision: before.revision!,
            body: "# First\n",
        };
        const first = await service.execute(command);
        const path = join(
            fixture.identity.executionAccountHome,
            ".wld",
            "projects",
            fixture.identity.projectId,
            "internal",
            "plan-packages",
            "operations",
            `${command.operationId}.json`,
        );
        const saved = await readFile(path, "utf8");
        await writeFile(path, "broken JSON");
        await rejects(service.execute(command));
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.body, "# First\n");
        await unlink(path);
        await rejects(service.execute(command), /evidence is unavailable/);
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.body, "# First\n");
        await writeFile(path, saved);
        deepEqual(await service.execute(command), first);
    } finally {
        await fixture.cleanup();
    }
});

test("a registered home-only Project authors and edits Plans without a source checkout", async () => {
    const owner = await projects.home.register({
        projectId: parseProjectId(randomUUID())!,
        repositoryId: randomUUID(),
        displayName: "Remote-only",
    });
    const service = new PreparedProjectStore(owner);
    const before = await service.author({ planName: "remote-only", contextMarkdown: "# Remote-only\n" });
    const request = {
        kind: "save-prose" as const,
        operationId: randomUUID(),
        planId: before.planId,
        expectedRevision: before.revision,
        body: "# Owner edit\n",
    };
    const outcome = await service.execute(request);
    equal("status" in outcome.result && outcome.result.status, "completed");
    const after = await service.execute({ kind: "read", planId: before.planId, resource: "context.md" });
    equal("body" in after.result && after.result.body, "# Owner edit\n");
    deepEqual(await new PreparedProjectStore(owner).execute(request), outcome);
    if (!("revision" in after.result)) throw new Error("Missing document revision");
    await service.execute({
        kind: "save-definition",
        operationId: randomUUID(),
        planId: before.planId,
        expectedRevision: after.result.revision!,
        changes: { summary: "Home-only definition" },
    });
    const definition = await service.execute({ kind: "read", planId: before.planId, resource: "context.md" });
    if (!("revision" in definition.result)) throw new Error("Missing document revision");
    await service.execute({
        kind: "record-event",
        event: "review_approved",
        operationId: randomUUID(),
        planId: before.planId,
        expectedRevision: definition.result.revision!,
    });
    const list = await service.execute({ kind: "list-history", planId: before.planId, offset: 0, snapshot: "" });
    ok("historyPage" in list.result);
    const { milestones } = parseHistoryList(list.result.historyPage.text, before.planId);
    const read = await service.execute({
        kind: "show-history",
        planId: before.planId,
        version: milestones[0].version,
        offset: 0,
        snapshot: "",
    });
    ok("historyPage" in read.result);
    equal(parseMilestoneDocuments(read.result.historyPage.text)["context.md"], "# Owner edit\n");
    await rejects(
        service.execute({ kind: "list-history", planId: "remote-only", offset: 0, snapshot: "" }),
        /requires an admitted Plan/,
    );
});

import { publicationFixture } from "../shared/workflow/testing/package-publication-fixture.ts";
import { git } from "../shared/git-test-fixture.ts";

test("home-owned snapshot publication retains frozen documents without touching the execution checkout", async () => {
    const fixture = await publicationFixture();
    let moved = false;
    let connection: Awaited<ReturnType<typeof connectOwner>> | undefined;
    try {
        const candidate = await git(fixture.workflow.executionCwd!, ["rev-parse", "HEAD"]);
        const registration = await projects.home.register({
            projectId: fixture.identity.projectId,
            repositoryId: fixture.identity.repositoryId,
            displayName: "Prepared owner",
        });
        connection = await connectOwner(registration);
        const service = connection.client;
        const initial = await service.execute({ kind: "read", planId: "plan-one", resource: "context.md" });
        ok("revision" in initial.result);
        await service.execute({
            kind: "freeze-publication-policy",
            operationId: randomUUID(),
            planId: "plan-one",
            expectedRevision: initial.result.revision!,
            attemptId: fixture.workflow.worktreeId!,
            policy: { plans: false, workRecords: false, autoGenerateRecords: false },
        });
        const before = await service.execute({ kind: "read", planId: "plan-one", resource: "context.md" });
        ok("revision" in before.result);
        await rename(fixture.root, `${fixture.root}-unavailable`);
        moved = true;
        const request = {
            kind: "seal-publication" as const,
            operationId: randomUUID(),
            planId: "plan-one",
            expectedRevision: before.result.revision!,
            attemptId: fixture.workflow.worktreeId!,
            validatedCommit: candidate,
            targetBranch: "main",
        };
        const sealed = await service.execute(request);
        ok("snapshotId" in sealed.result && sealed.result.snapshotId, JSON.stringify(sealed));
        ok(sealed.result.snapshotDigest);
        ok(sealed.result.attemptId);
        const unconfirmed = await service.execute({
            kind: "read-publication-reference",
            planId: "plan-one",
            planName: "one",
        });
        deepEqual(unconfirmed.result, { publicationReference: null });
        const read = await service.execute({
            kind: "read-frozen",
            planId: "plan-one",
            resource: "context.md",
            snapshotId: sealed.result.snapshotId,
            snapshotDigest: sealed.result.snapshotDigest,
            attemptId: sealed.result.attemptId,
        });
        equal("body" in read.result && read.result.body, "# A Plan\n\nProse — 世界\n");
        deepEqual(await service.execute(request), sealed);
        const current = await service.execute({ kind: "read", planId: "plan-one", resource: "context.md" });
        ok("revision" in current.result);
        const repeated = await service.execute({
            ...request,
            operationId: randomUUID(),
            expectedRevision: current.result.revision!,
        });
        ok("snapshotId" in repeated.result);
        equal(repeated.result.snapshotId, sealed.result.snapshotId);
    } finally {
        await connection?.close();
        if (moved) await rename(`${fixture.root}-unavailable`, fixture.root);
        await fixture.cleanup();
    }
});

test("retained delivery permits owner-side record persistence and index reconciliation without a checkout", async () => {
    const fixture = await publicationFixture();
    let moved = false;
    let connection: Awaited<ReturnType<typeof connectOwner>> | undefined;
    try {
        const delivered = await fixture.drive();
        equal(delivered.code, 0, delivered.text);
        const registration = await projects.home.register({
            projectId: fixture.identity.projectId,
            repositoryId: fixture.identity.repositoryId,
            displayName: "Record owner",
        });
        connection = await connectOwner(registration);
        const service = connection.client;
        const before = await service.execute({ kind: "read", planId: "plan-one", resource: "context.md" });
        ok("revision" in before.result);
        await rename(fixture.root, `${fixture.root}-unavailable`);
        moved = true;
        const request = {
            kind: "save-record" as const,
            operationId: randomUUID(),
            planId: "plan-one",
            expectedRevision: before.result.revision!,
            title: "Retained delivery",
            summary: "Owner record evidence.",
        };
        const saved = await service.execute(request);
        equal("status" in saved.result && saved.result.status, "completed");
        deepEqual(await service.execute(request), saved);
        const receiptPath = join(
            registration.executionAccountHome,
            ".wld",
            "projects",
            registration.projectId,
            "internal",
            "plan-packages",
            "operations",
            `${request.operationId}.json`,
        );
        const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
        receipt.outcome.status = "pending";
        await writeFile(receiptPath, JSON.stringify(receipt));
        deepEqual(await service.execute(request), saved);
        ok("recordId" in saved.result && saved.result.recordId);
        const readRequest = {
            kind: "read-record" as const,
            planId: "plan-one",
            recordId: saved.result.recordId,
        };
        const record = await service.execute(readRequest);
        ok("records" in record.result);
        equal(record.result.records.length, 1);
        const markdown = record.result.records[0]!.markdown;
        ok(markdown.includes("Owner record evidence."));
        const searchRequest = {
            kind: "search-records" as const,
            planId: "plan-one",
            query: "Owner record evidence",
            limit: 5,
        };
        const query = await service.execute(searchRequest);
        ok("records" in query.result);
        equal(query.result.records.length, 1);

        const duplicatePath = join(workRecordFiles.forOwner(registration).layout.records, "duplicate.md");
        const { attrs, body } = workRecords.documents.parse(markdown);
        // Introduce colliding durable evidence without changing the derived index.
        await writeFile(
            duplicatePath,
            workRecords.documents.format({ ...attrs, recordId: attrs.recordId.toUpperCase() }, body),
        );
        try {
            await rejects(service.execute(readRequest), /Project store request refused/);
            await rejects(service.execute(searchRequest), /Project store request refused/);
        } finally {
            await unlink(duplicatePath);
        }
        deepEqual(await service.execute(readRequest), record);
    } finally {
        await connection?.close();
        if (moved) await rename(`${fixture.root}-unavailable`, fixture.root);
        await fixture.cleanup();
    }
});

test("current publication lookup stops returning the old receipt after reopening and starting a new execution", async () => {
    const fixture = await publicationFixture();
    let connection: Awaited<ReturnType<typeof connectOwner>> | undefined;
    let nextCheckout: string | undefined;
    try {
        const delivered = await fixture.drive();
        equal(delivered.code, 0, delivered.text);
        const original = (await read(fixture.identity)).metadata.workflow?.delivery;
        ok(original);
        const register = () =>
            projects.home.register({
                projectId: fixture.identity.projectId,
                repositoryId: fixture.identity.repositoryId,
                displayName: "Publication owner",
            });
        connection = await connectOwner(await register());
        const managedRead = async () =>
            (
                await connection!.client.execute({
                    kind: "read-publication-reference",
                    planId: "plan-one",
                    planName: "one",
                })
            ).result;
        const localRead = () => checkoutPlanPublication.readReference(fixture.root, "one", "plan-one");
        deepEqual(await localRead(), original.source);
        deepEqual(await managedRead(), { publicationReference: original.source });

        await create(fixture.identity, { planId: "plan-other", name: "other" });
        for (const { planId, planName } of [
            { planId: "plan-one", planName: "other" },
            { planId: "plan-other", planName: "one" },
        ]) {
            await rejects(
                checkoutPlanPublication.readReference(fixture.root, planName, planId),
                /Plan identity or name changed/,
            );
            await rejects(connection.client.execute({ kind: "read-publication-reference", planId, planName }), {
                status: 409,
            });
        }
        deepEqual(await localRead(), original.source);
        deepEqual(await managedRead(), { publicationReference: original.source });

        await fixture.scope(() =>
            recordPlanEvent({
                cwd: fixture.root,
                planName: "one",
                event: "review_reopened",
                currentStatus: "verified",
            }),
        );
        equal(await localRead(), undefined);
        deepEqual(await managedRead(), { publicationReference: null });
        const reopened = (await read(fixture.identity)).metadata;
        equal(reopened.definition.status, "draft");
        equal(reopened.workflow?.attempt, undefined);
        deepEqual(reopened.workflow?.delivery, original);

        await fixture.scope(async () => {
            await recordPlanEvent({
                cwd: fixture.root,
                planName: "one",
                event: "review_approved",
                currentStatus: "draft",
            });
            await recordPlanEvent({
                cwd: fixture.root,
                planName: "one",
                event: "readiness_passed",
                currentStatus: "approved",
            });
            const plan = await checkoutPlanDocuments.open(fixture.root).load("one");
            ok(plan);
            const next = await startActiveExecutionWorkflow({
                cwd: fixture.root,
                planName: "one",
                currentStatus: "ready_for_work",
                triageMeta: plan.attrs,
                ports: createExecutionStartPorts(),
            });
            nextCheckout = next.executionCwd;
            ok(next.worktreeId && next.worktreeId !== original.source.attemptId);
        });
        equal(await localRead(), undefined);
        await connection.close();
        connection = await connectOwner(await register());
        deepEqual(await managedRead(), { publicationReference: null });
        const executing = (await read(fixture.identity)).metadata;
        equal(executing.definition.status, "in_progress");
        ok(executing.workflow?.attempt);
        deepEqual(executing.workflow?.delivery, original);
    } finally {
        await connection?.close();
        if (nextCheckout) await git(fixture.root, ["worktree", "remove", "--force", nextCheckout]);
        await fixture.cleanup();
    }
});

test("home-only admission refuses another account and a rebound repository", async () => {
    const owner = await projects.home.register({
        projectId: parseProjectId(randomUUID())!,
        repositoryId: randomUUID(),
        displayName: "Bound",
    });
    const service = new PreparedProjectStore(owner);
    const document = await service.author({ planName: "proposal", contextMarkdown: "# Bound owner\n" });
    const forged = { ...owner, personalOwner: { ...owner.personalOwner, identity: "/another-account" } };
    await rejects(
        Promise.resolve().then(() => new PreparedProjectStore(forged)),
        /authority changed/,
    );
    const path = join(owner.executionAccountHome, ".wld", "projects", owner.projectId, "project.wld.json");
    const original = await readFile(path, "utf8");
    const changed = JSON.parse(original);
    changed.repositories[0].remote = "ssh://different/repository";
    await writeFile(path, JSON.stringify(changed));
    try {
        await rejects(
            service.execute({
                kind: "save-prose",
                operationId: randomUUID(),
                planId: document.planId,
                expectedRevision: document.revision,
                body: "# Refused\n",
            }),
            /authority changed/,
        );
    } finally {
        await writeFile(path, original);
    }
    const retained = await service.execute({ kind: "read", planId: document.planId, resource: "context.md" });
    equal("body" in retained.result && retained.result.body, "# Bound owner\n");
});

import { updatePlanCollaborationMetadata } from "./index.ts";
import { getProjectSecretStoreLocation, putSecretRecord } from "../shared/collaboration/secrets.ts";
import { COLLABORATION_LOCK_BYPASS } from "@runwield/plans/collaboration-lock";

test("home-only collaboration uses owner credentials without returning them", async () => {
    const owner = await projects.home.register({
        projectId: parseProjectId(randomUUID())!,
        repositoryId: randomUUID(),
        displayName: "Shared",
    });
    const service = new PreparedProjectStore(owner);
    const document = await service.author({ planName: "shared", contextMarkdown: "# Shared\n" });
    const capability = "retained-owner-capability";
    let authenticated = false;
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            authenticated = request.headers.get("authorization") === `Bearer ${capability}`;
            return Response.json({
                space: {
                    spaceId: "space-one",
                    planId: document.planId,
                    createdAt: "now",
                    updatedAt: "later",
                    latestRevision: 3,
                },
            });
        },
    });
    try {
        await projects.home.withOwner(owner, async () => {
            const location = projects.home.storeLocation(owner);
            await updatePlanCollaborationMetadata(
                location,
                "shared",
                {
                    collaborationState: "remote_canonical",
                    collaborationServerUrl: `http://127.0.0.1:${server.port}`,
                    collaborationSpaceId: "space-one",
                    collaborationRevision: 3,
                },
                COLLABORATION_LOCK_BYPASS.share,
            );
            await putSecretRecord(await getProjectSecretStoreLocation(location), `${document.planId}:space-one`, {
                planId: document.planId,
                spaceId: "space-one",
                contentKey: "private-content-key",
                maintainerCapability: capability,
                updatedAt: "now",
            });
        });
        const reply = await service.execute({ kind: "read-collaboration", planId: document.planId });
        equal(authenticated, true);
        deepEqual(reply.result, { planId: document.planId, spaceId: "space-one", latestRevision: 3 });
        equal(JSON.stringify(reply).includes(capability), false);
    } finally {
        server.stop(true);
    }
});

test("the personal owner resumes the same managed share receipt after an uncertain remote create", async () => {
    const owner = await projects.home.register({
        projectId: parseProjectId(randomUUID())!,
        repositoryId: randomUUID(),
        displayName: "Share recovery",
    });
    const service = new PreparedProjectStore(owner);
    const document = await service.author({ planName: "shared", contextMarkdown: "# Shared\n" });
    let requests = 0;
    await withCollaborationServer(
        async ({ adapter, serverUrl }) => {
            const command = {
                kind: "collaboration",
                operationId: randomUUID(),
                intent: { action: "share", options: { target: document.planId, planServer: serverUrl } },
            } satisfies ProjectStoreRequest["command"];
            await rejects(service.execute(command), /Retry sharing this Plan/);
            const original = adapter.database.handle.prepare("SELECT id FROM shared_spaces").get();
            ok(original);

            const restarted = new PreparedProjectStore(owner);
            const recovered = await restarted.execute(command);
            equal("status" in recovered.result && recovered.result.status, "completed");
            deepEqual(await restarted.execute(command), recovered);
            const { result } = await restarted.execute({
                kind: "read-collaboration-result",
                operationId: command.operationId,
            });
            ok("collaborationResult" in result && result.collaborationResult.action === "share");
            equal(result.collaborationResult.value.spaceId, original.id);
            equal(requests, 2);
        },
        async (request, serve) => {
            const response = await serve(request);
            return ++requests === 1 ? new Response("Create reply lost", { status: 502 }) : response;
        },
    );
});

import { startRemoteControlService } from "../shared/remote/control.ts";
async function connectOwner(owner: HomeProjectOwner) {
    const build = { buildId: "a".repeat(64), protocol: 1 };
    const control = startRemoteControlService(build);
    const binding = control.registerProjectStore(owner);
    const endpoint = `http://127.0.0.1:${control.port}`;
    const headers = { Authorization: `Bearer ${control.credential}` };
    try {
        for (const action of ["handshake", "readiness"]) {
            const response = await fetch(`${endpoint}/${action}`, {
                method: "POST",
                headers,
                body: action === "handshake" ? JSON.stringify(build) : undefined,
            });
            equal(response.status, 200);
            await response.text();
        }
    } catch (error) {
        await control.close();
        throw error;
    }
    // This synthetic connection must send the same health messages as a remote Client.
    const health = setInterval(() => {
        void fetch(`${endpoint}/health`, { method: "POST", headers })
            .then((response) => response.text())
            .catch(() => {});
    }, 1000);
    return {
        client: new ProjectStoreClient(authenticatedProjectStoreRequest(endpoint, control.credential), binding),
        async close() {
            clearInterval(health);
            await control.close();
        },
    };
}

test("family QA retries recover the child effect and finish the exact parent artifact", async () => {
    const fixture = await packageFixture();
    try {
        const { saveChildFeaturePlans, reservePlanExecution, readPlanResource } = await import("./index.ts");
        const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
        const { recordPlanEvent } = await import("../shared/testing/plan-state-fixture.ts");
        await authorCheckoutPlan(fixture.root, {
            planName: "family",
            contextMarkdown: "# Family\n",
            definition: { classification: "PROJECT", type: "epic" },
        });
        await saveChildFeaturePlans(fixture.root, "family", [
            {
                title: "Child",
                summary: "A child",
                content: "# Child\n",
                dependencies: [],
                order: 1,
                affectedPaths: ["child.ts"],
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
        ]);
        await recordPlanEvent({
            cwd: fixture.root,
            planName: "family/child",
            event: "review_approved",
            currentStatus: "draft",
        });
        await recordPlanEvent({
            cwd: fixture.root,
            planName: "family/child",
            event: "readiness_passed",
            currentStatus: "approved",
        });
        await checkoutPlanAccess.withWorkflow(fixture.root, "family/child", () =>
            reservePlanExecution("family/child", { targetBranch: "main" }),
        );
        const parent = (await checkoutPlanDocuments.open(fixture.root).load("family"))!;
        const child = (await checkoutPlanDocuments.open(fixture.root).load("family/child"))!;
        const service = new PreparedProjectStore(fixture.root);
        const command = {
            kind: "append-epic-qa" as const,
            planId: parent.attrs.planId!,
            expectedRevision: parent.revision!,
            childPlanId: child.attrs.planId!,
            childRevision: child.revision!,
            operationId: randomUUID(),
            childHeading: "Child",
            checklistMarkdown: "Manual verification steps for family/child\n- [ ] Inspect the child.",
        };
        await service.execute(command);
        const document = await readPlanResource(
            fixture.root,
            { planId: parent.attrs.planId!, planName: "family" },
            "manual-qa.md",
        );
        const directory = join(
            fixture.identity.executionAccountHome,
            ".wld",
            "projects",
            fixture.identity.projectId,
            "internal",
            "plan-packages",
        );
        const receiptPath = join(directory, "operations", `${command.operationId}.json`);
        const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
        const pending = { ...receipt, outcome: { operationId: command.operationId, status: "pending" } };
        const childMetadataPath = join(child.path, "..", "plan.wld.json");
        const childMetadata = await readFile(childMetadataPath, "utf8");
        const childRevision = (await checkoutPlanDocuments.open(fixture.root).load("family/child"))!.controllerRevision;
        await unlink(join(parent.path, "..", "manual-qa.md"));
        await writeFile(receiptPath, JSON.stringify(pending));
        await writeFile(
            join(directory, "operation-effect.json"),
            JSON.stringify({
                version: 1,
                receipt: pending,
                path: childMetadataPath,
                identityPath: childMetadataPath,
                targetPlanId: child.attrs.planId,
                beforeHash: hash(childMetadata),
                after: childMetadata,
                afterHash: hash(childMetadata),
            }),
        );
        const recovered = await service.execute(command);
        equal("status" in recovered.result && recovered.result.status, "completed");
        equal(
            (await readPlanResource(fixture.root, { planId: parent.attrs.planId!, planName: "family" }, "manual-qa.md"))
                .body,
            document.body,
        );
        equal((await checkoutPlanDocuments.open(fixture.root).load("family/child"))!.controllerRevision, childRevision);
    } finally {
        await fixture.cleanup();
    }
});

test("non-Git recovery uses trusted execution inspection without a laptop checkout", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    await withProcessGlobalTestLock(async () => {
        const { mkdtemp, mkdir, chmod, rm } = await import("node:fs/promises");
        const { tmpdir } = await import("node:os");
        const { getHomeDir } = await import("../constants.ts");
        const temporary = await mkdtemp(join(tmpdir(), "managed-non-git-recovery-"));
        const root = join(temporary, "source");
        const remoteHome = join(temporary, "remote-home");
        const bin = join(temporary, "bin");
        for (const path of [root, remoteHome, bin]) await mkdir(path);
        const context = {
            executionAccountHome: remoteHome,
            personalOwner: { kind: "managed-remote" as const, identity: getHomeDir() },
        };
        const admitted = await projects.checkout.admit(root, { context });
        if (admitted.kind !== "existing") throw new Error("Non-Git execution identity was not admitted.");
        const owner = await projects.home.register({
            projectId: admitted.identity.projectId,
            repositoryId: admitted.identity.repositoryId,
            displayName: "Non-Git remote",
        });
        const configuration = {
            bun: process.execPath,
            cli: new URL("../cli.ts", import.meta.url).pathname,
            remoteHome,
        };
        await writeFile(
            join(bin, "ssh"),
            `#!/usr/bin/env python3
import json, os, subprocess, sys
config = json.loads(${JSON.stringify(JSON.stringify(configuration))})
request = json.loads(sys.stdin.readline())
env = dict(os.environ, HOME=config['remoteHome'], WLD_TEST_SANDBOX_HOME=config['remoteHome'], MNEMOTECA_DB_PATH=os.path.join(config['remoteHome'], 'mnemoteca.db'))
result = subprocess.run([config['bun'], config['cli'], '--remote-publication-proof'], input=json.dumps(request['proof']) + '\\n', text=True, env=env)
sys.exit(result.returncode)
`,
        );
        await chmod(join(bin, "ssh"), 0o700);
        const beforePath = process.env.PATH;
        process.env.PATH = `${bin}:${beforePath}`;
        try {
            const service = new PreparedProjectStore(
                owner,
                {
                    projectId: owner.projectId,
                    repositoryId: owner.repositoryId,
                    checkoutId: admitted.identity.checkoutId,
                    checkoutRoot: root,
                    repositoryRoot: root,
                    personalOwner: context.personalOwner,
                },
                { host: "fixture-host", cwd: root, remoteHome, executable: "/verified/runtime/wld" },
            );
            const plan = await service.author({ planName: "non-git", contextMarkdown: "# Non-Git recovery\n" });
            await service.execute({
                kind: "recover-execution",
                operationId: randomUUID(),
                planId: plan.planId,
                expectedRevision: plan.revision,
                attemptId: null,
                action: "non-git",
                controllerRevision: null,
            });
            const current = (await service.execute({ kind: "resolve-plan", reference: plan.planId })).result;
            if (!("plan" in current) || !current.plan) throw new Error("Recovered owner Plan is unavailable.");
            equal(current.plan.attrs.executionMode, "non_git_in_place");
            equal(current.plan.attrs.status, "draft");
            equal(Boolean(current.plan.attrs.verifiedAt), false);
            const git = await (
                await import("@runwield/resources/process")
            ).captureForegroundProcess("git", { cwd: root, args: ["init"] });
            equal(git.success, true);
            await rejects(
                service.execute({
                    kind: "recover-execution",
                    operationId: randomUUID(),
                    planId: plan.planId,
                    expectedRevision: current.plan.revision,
                    attemptId: null,
                    action: "non-git",
                    controllerRevision: null,
                }),
                /proof is unavailable/,
            );
            const after = (await service.execute({ kind: "resolve-plan", reference: plan.planId })).result;
            equal("plan" in after && after.plan?.revision, current.plan.revision);
        } finally {
            if (beforePath === undefined) delete process.env.PATH;
            else process.env.PATH = beforePath;
            await rm(temporary, { recursive: true, force: true });
        }
    });
});

test("managed milestone replay returns the first committed revision after later edits", async () => {
    const fixture = await packageFixture();
    try {
        await authorCheckoutPlan(fixture.root, { planName: "proposal", contextMarkdown: "# Approved\n" });
        const plan = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        const service = new PreparedProjectStore(fixture.root);
        const planId = plan.attrs.planId!;
        await service.execute({
            kind: "record-event",
            event: "review_approved",
            planId,
            operationId: randomUUID(),
            expectedRevision: plan.revision!,
        });
        const listed = (await service.execute({ kind: "list-history", reference: planId, offset: 0, snapshot: "" }))
            .result;
        if (!("historyPage" in listed)) throw new Error("Missing history.");
        const history = parseHistoryList(listed.historyPage.text);
        const version = history.milestones[0].version;
        const shown = (
            await service.execute({ kind: "show-history", reference: "proposal", version, offset: 0, snapshot: "" })
        ).result;
        equal("historyPage" in shown && parseMilestoneDocuments(shown.historyPage.text)["context.md"], "# Approved\n");
        const expectedRevision = await savePlanProse(fixture.root, "proposal", "# Changed\n", history.revision);
        const command = {
            kind: "restore-history" as const,
            version,
            operationId: randomUUID(),
            planId,
            expectedRevision,
        };
        const restored = await service.execute(command);
        if (!("revision" in restored.result) || !restored.result.revision) throw new Error("Missing restore outcome.");
        await savePlanProse(fixture.root, "proposal", "# Next\n", restored.result.revision);
        deepEqual(await service.execute(command), restored);
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))!.body, "# Next\n");
    } finally {
        await fixture.cleanup();
    }
});

/** Hold the actual owner response after its operation commits and before execution receives it. */
function observeOwnerResponse(
    endpoint: string,
    observe: (
        kind: string,
        response: Response,
        operationId: string | undefined,
        payload: ProjectStoreRequest,
        body: string,
    ) => Response | Promise<Response>,
) {
    return Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
            const path = new URL(request.url).pathname;
            const body = path === "/project-store" ? await request.clone().text() : undefined;
            const upstream = await fetch(new Request(new URL(path, endpoint), request));
            if (body === undefined) return upstream;
            const payload: ProjectStoreRequest = JSON.parse(body);
            const { command } = payload;
            return await observe(
                command.kind,
                upstream,
                "operationId" in command ? command.operationId : undefined,
                payload,
                body,
            );
        },
    });
}

interface HistoricalAuthoringInput {
    contextMarkdown: string;
    expectedRevision?: string;
    planName: string;
}

interface HistoricalAuthoringRequest {
    kind: "author-plan" | "create-plan";
    input: HistoricalAuthoringInput;
    operationId?: string;
    planId?: string;
}

interface LegacyAuthoringFixture extends HistoricalAuthoringRequest {
    kind: "author-plan";
    operationId: string;
    planId: string;
}

/** Serialize the authoring fixture fields in the alphabetic order used before the upgrade. */
function historicalAuthoringDigest(
    { ownerId, projectId, repositoryId }: ProjectStoreBinding,
    { input: { contextMarkdown, expectedRevision, planName }, kind, operationId, planId }: HistoricalAuthoringRequest,
): string {
    return hash(
        JSON.stringify({
            binding: { ownerId, projectId, repositoryId },
            command: { input: { contextMarkdown, expectedRevision, planName }, kind, operationId, planId },
        }),
    );
}

function completedAuthoring({ result }: ProjectStoreReply) {
    ok("status" in result && result.status === "completed" && result.planId && result.revision);
    return { planId: result.planId, revision: result.revision };
}

for (const interruptedAt of ["before-metadata", "before-receipt"] as const) {
    test(`owner authoring recovers its exact result after interruption ${interruptedAt}`, async () => {
        const fixture = await packageFixture();
        try {
            const owner = new PreparedProjectStore(fixture.root);
            const planName = "interrupted-authoring-result";
            const { planId, revision } = completedAuthoring(
                await owner.execute({
                    kind: "create-plan",
                    operationId: randomUUID(),
                    input: { planName, contextMarkdown: "# Initial draft\n" },
                }),
            );
            ok(plans.identity.isValid(planId));
            const active = await checkoutPlanDocuments.open(fixture.root).load(planName);
            ok(active);
            const metadataPath = join(dirname(active.path), "plan.wld.json");
            const validationPath = join(dirname(active.path), "validation.md");
            const originalMetadata = await readFile(metadataPath, "utf8");
            const originalValidation = await readFile(validationPath, "utf8");
            const command = {
                kind: "revise-plan" as const,
                operationId: randomUUID(),
                planId,
                expectedRevision: revision,
                input: { contextMarkdown: "# Committed revision\n", validationMarkdown: "# New verification\n" },
            };
            const outcome = await owner.execute(command);
            const query = {
                kind: "read-authoring-result" as const,
                authoringOperationId: command.operationId,
                planId,
                revision: completedAuthoring(outcome).revision,
                offset: 0,
                snapshot: "",
            };
            const committed = await owner.execute(query);
            ok("authoringPage" in committed.result && committed.result.authoringPage?.complete);
            const document: ProjectPlanDocument = JSON.parse(committed.result.authoringPage.text);
            equal(document.body, command.input.contextMarkdown);
            equal(document.revision, query.revision);
            const committedMetadata = await readFile(metadataPath, "utf8");
            const directory = planOperationReceiptDirectory(fixture.identity);
            const batchPath = join(directory, "batch.json");
            const receiptPath = join(directory, "operations", `${command.operationId}.json`);
            const batch = JSON.parse(await readFile(batchPath, "utf8"));
            const { authoringDocumentDigest, ...receipt } = JSON.parse(await readFile(receiptPath, "utf8"));
            equal(batch.operation.authoringDocumentDigest, authoringDocumentDigest);

            // Retain the actual pending journal and stage the files present at the interruption.
            await writeFile(batchPath, JSON.stringify({ ...batch, phase: "pending" }));
            await writeFile(
                receiptPath,
                JSON.stringify({ ...receipt, outcome: { operationId: command.operationId, status: "unstarted" } }),
            );
            const laterBody = "# Outside editor after publication\n";
            if (interruptedAt === "before-metadata") {
                await writeFile(validationPath, originalValidation);
                await writeFile(metadataPath, originalMetadata);
                equal(await readFile(active.path, "utf8"), command.input.contextMarkdown);
            } else {
                await writeFile(active.path, laterBody);
            }

            const restarted = new PreparedProjectStore(fixture.root);
            await rejects(restarted.execute(query), /no matching completed receipt/);
            deepEqual(await restarted.execute(command), outcome);
            equal(await readFile(metadataPath, "utf8"), committedMetadata);
            equal(await readFile(validationPath, "utf8"), command.input.validationMarkdown);
            deepEqual(await restarted.execute(query), committed);
            const current = await checkoutPlanDocuments.open(fixture.root).load(planName);
            if (interruptedAt === "before-metadata") {
                equal(current?.body, document.body);
                equal(current?.revision, document.revision);
            } else {
                equal(current?.body, laterBody);
                ok(current?.revision !== document.revision);
            }
        } finally {
            await fixture.cleanup();
        }
    });
}

test("checkout-backed authoring prepares the runtime only when an admitted request needs to write", async () => {
    const fixture = await packageFixture();
    try {
        const store = new PreparedProjectStore(fixture.root);
        const gitignore = join(fixture.root, ".gitignore");
        const invalidMarkdown = "---\nstatus: approved\n---\n# Draft\n";
        const create = {
            kind: "create-plan" as const,
            operationId: randomUUID(),
            input: { planName: "checkout-preparation", contextMarkdown: "# Draft\n" },
        };
        await rejects(
            store.execute({
                ...create,
                operationId: randomUUID(),
                input: { ...create.input, contextMarkdown: invalidMarkdown },
            }),
            /Live Plan documents contain Markdown only/,
        );
        await rejects(
            store.execute({
                kind: "revise-plan",
                operationId: randomUUID(),
                planId: randomUUID(),
                expectedRevision: "a".repeat(64),
                input: { contextMarkdown: invalidMarkdown },
            }),
            PlanNotFoundError,
        );
        await rejects(readFile(gitignore, "utf8"), { code: "ENOENT" });

        const created = await store.execute(create);
        const { planId, revision } = completedAuthoring(created);
        await unlink(gitignore);

        deepEqual(await new PreparedProjectStore(fixture.root).execute(create), created);
        await rejects(readFile(gitignore, "utf8"), { code: "ENOENT" });

        const revise = {
            kind: "revise-plan" as const,
            operationId: randomUUID(),
            planId,
            expectedRevision: revision,
            input: { contextMarkdown: "# Revised Plan\n" },
        };
        const revised = await store.execute(revise);
        equal(completedAuthoring(revised).planId, planId);
        await unlink(gitignore);
        deepEqual(await new PreparedProjectStore(fixture.root).execute(revise), revised);
        await rejects(readFile(gitignore, "utf8"), { code: "ENOENT" });
    } finally {
        await fixture.cleanup();
    }
});

test("an unstarted authoring request rechecks its original checkout alias after waiting for the catalog lock", async () => {
    const fixture = await packageFixture();
    const other = await packageFixture();
    const parent = await mkdtemp(join(tmpdir(), "wld-registered-checkout-"));
    try {
        const subdirectory = join(fixture.root, "registered");
        await mkdir(subdirectory);
        const alias = join(parent, "checkout");
        await symlink(subdirectory, alias, "junction");
        const store = new PreparedProjectStore(alias);
        const initial = {
            kind: "create-plan" as const,
            operationId: randomUUID(),
            input: { planName: "already-written", contextMarkdown: "# Written\n" },
        };
        const completed = await store.execute(initial);
        completedAuthoring(completed);

        const { planOperationReceiptDirectory } = await import("@runwield/plans/operation-receipts");
        const catalogPath = join(planOperationReceiptDirectory(fixture.identity), "locks", "catalog.lock");

        for (const target of [undefined, other.root]) {
            const create = {
                ...initial,
                operationId: randomUUID(),
                input: { planName: "must-not-write", contextMarkdown: "# Forbidden write\n" },
            };
            const lock = openNativeFileLock(catalogPath, false);
            const outcomes = await (async () => {
                try {
                    await lock.lock(true);
                    const denied = rejects(store.execute(create), /Project store authority changed/);
                    const replayed = store.execute(initial);
                    await unlink(alias);
                    if (target) await symlink(target, alias, "junction");
                    return { denied, replayed };
                } finally {
                    lock.close();
                }
            })();

            await outcomes.denied;
            deepEqual(await outcomes.replayed, completed);
            equal(await checkoutPlanDocuments.open(fixture.root).load(create.input.planName), null);
            equal(await checkoutPlanDocuments.open(other.root).load(create.input.planName), null);
            if (!target) await symlink(subdirectory, alias, "junction");
        }
    } finally {
        await rm(parent, { recursive: true, force: true });
        await other.cleanup();
        await fixture.cleanup();
    }
});

test("owner creation restores a missing guard for an unstarted receipt with the original Plan ID", async () => {
    const fixture = await packageFixture();
    try {
        const owner = new PreparedProjectStore(fixture.root);
        const command = {
            kind: "create-plan" as const,
            operationId: randomUUID(),
            input: { planName: "interrupted", contextMarkdown: "# Original Plan\n" },
        };
        const planId = randomUUID();
        const digest = historicalAuthoringDigest(owner.binding, command);
        const directory = join(
            fixture.identity.executionAccountHome,
            ".wld",
            "projects",
            fixture.identity.projectId,
            "internal",
            "plan-packages",
        );
        const receiptPath = join(directory, "operations", `${command.operationId}.json`);
        const guardPath = join(directory, "operation-identities", `${command.operationId}.json`);
        const interrupted = JSON.stringify({
            version: 1,
            operationId: command.operationId,
            digest,
            planId,
            outcome: { operationId: command.operationId, status: "unstarted" },
        });
        await mkdir(dirname(receiptPath), { recursive: true, mode: 0o700 });
        await writeFile(receiptPath, interrupted);
        await rejects(
            owner.execute({ ...command, input: { ...command.input, contextMarkdown: "# Changed request\n" } }),
            /different request/,
        );
        equal(await readFile(receiptPath, "utf8"), interrupted);
        await rejects(readFile(guardPath, "utf8"), { code: "ENOENT" });

        const completed = await new PreparedProjectStore(fixture.root).execute(command);
        equal(completedAuthoring(completed).planId, planId);
        equal((await checkoutPlanDocuments.open(fixture.root).load("interrupted"))?.attrs.planId, planId);
        const guard = await readFile(guardPath, "utf8");
        deepEqual(JSON.parse(guard), { digest });
        await unlink(guardPath);
        await rejects(owner.execute(command), /reservation evidence is unavailable/);
        await writeFile(guardPath, guard);

        const receipt = await readFile(receiptPath, "utf8");
        await unlink(receiptPath);
        await rejects(owner.execute(command), /operation evidence is unavailable/);
        await writeFile(receiptPath, receipt);
        deepEqual(await owner.execute(command), completed);
        equal(
            (await checkoutPlanDocuments.open(fixture.root).load("interrupted"))?.body,
            command.input.contextMarkdown,
        );
    } finally {
        await fixture.cleanup();
    }
});

async function connectAuthoringOwner(fixture: Awaited<ReturnType<typeof composedRemoteFixture>>) {
    const admission = await fetch(fixture.endpoint + "/project-store/admit", {
        method: "POST",
        headers: fixture.headers,
    });
    equal(admission.status, 200);
    const binding: ProjectStoreBinding = await admission.json();
    const client = new ProjectStoreClient(
        authenticatedProjectStoreRequest(fixture.endpoint, fixture.input.connection.credential),
        binding,
    );
    const send = <Command>(command: Command) =>
        fetch(fixture.endpoint + "/project-store", {
            method: "POST",
            headers: { ...fixture.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ binding, command }),
        });
    return { binding, client, send };
}

for (const approvalAction of ["run", "later"] as const) {
    test(`managed Sequence ${approvalAction} review and replay keep large private attachments on the owner`, async () => {
        const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
        const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
        const { operationReceiptResultPath } = await import("@runwield/plans/operation-receipts");
        await withProcessGlobalTestLock(async () => {
            const f = await composedRemoteFixture();
            const decisionReads: ProjectStoreRequest[] = [];
            const replies: string[] = [];
            const laterBody = "# Independently revised Sequence\n";
            let originalRevision: string | undefined;
            let laterRevision: string | undefined;
            const proxy = observeOwnerResponse(f.endpoint, async (kind, response, _operationId, request) => {
                if (kind === "read-sequence-result") {
                    decisionReads.push(request);
                    replies.push(await response.clone().text());
                    if (response.ok && replies.length === 1) {
                        const reply: ProjectStoreReply = JSON.parse(replies[0]);
                        ok("sequenceReview" in reply.result);
                        const { planId, revision } = reply.result.sequenceReview;
                        ok(planId && revision);
                        originalRevision = revision;
                        const { client } = await connectAuthoringOwner(f);
                        laterRevision = completedAuthoring(
                            await client.execute({
                                kind: "revise-plan",
                                planId,
                                operationId: randomUUID(),
                                expectedRevision: revision,
                                input: { contextMarkdown: laterBody },
                            }),
                        ).revision;
                        return new Response(null, { status: 503 });
                    }
                }
                return response;
            });
            try {
                const { binding, client, send } = await connectAuthoringOwner(f);
                const parentId = completedAuthoring(
                    await client.execute({
                        kind: "create-plan",
                        operationId: randomUUID(),
                        input: {
                            planName: "compact-sequence",
                            contextMarkdown: "# Compact Sequence\n",
                            definition: { classification: "PROJECT", type: "sequence" },
                        },
                    }),
                ).planId;
                await client.execute({
                    kind: "create-plan",
                    operationId: randomUUID(),
                    input: {
                        planName: "compact-sequence/child",
                        contextMarkdown: "# Reviewed child\n",
                        parentPlan: "compact-sequence",
                        definition: {
                            classification: "PLANNED_CHANGE",
                            order: 1,
                            executionAgent: "engineer",
                            collaborationRecommendation: "autonomous",
                        },
                    },
                });
                const image = join(f.root, "review.png");
                // The attachment transport recognizes the extension and retains the bytes without re-encoding the file.
                await writeFile(image, Buffer.alloc(900 * 1024, 1));
                const finished = await f.runRaw(
                    approvalAction === "later"
                        ? "managed-compact-sequence-save-later"
                        : "managed-compact-sequence-review",
                    proxy.port,
                    image,
                );
                equal(finished.code, 0, new TextDecoder().decode(finished.stderr));
                const replayed = JSON.parse(new TextDecoder().decode(finished.stdout));
                const current = (await client.execute({ kind: "read", planId: parentId, resource: "context.md" }))
                    .result;
                ok("body" in current && "revision" in current);
                ok(originalRevision && laterRevision && originalRevision !== laterRevision);
                equal(current.revision, laterRevision);
                equal(current.body, laterBody);
                const feedback = "Reviewed sequence notes. ".repeat(3_000).trimEnd();
                ok(Buffer.byteLength(feedback) > 64 * 1024);
                deepEqual(replayed, {
                    approved: true,
                    planId: parentId,
                    revision: originalRevision,
                    approvalAction,
                    feedback,
                });
                equal(decisionReads.length, 2);
                deepEqual(decisionReads[0], decisionReads[1]);
                deepEqual(replies, [replies[0], replies[0]]);
                const reply: ProjectStoreReply = JSON.parse(replies[0]);
                ok("sequenceReview" in reply.result);
                deepEqual(reply.result.sequenceReview, replayed);
                ok(Buffer.byteLength(replies[0]) < Buffer.byteLength(feedback) + 1024);
                const { command } = decisionReads[0];
                ok(command.kind === "read-sequence-result" && command.projection === "review");
                const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                ok(owner);
                const file = operationReceiptResultPath(
                    planOperationReceiptDirectory(owner),
                    command.operationId,
                    "sequence-review-results",
                );
                const saved = await readFile(file, "utf8");
                ok(Buffer.byteLength(saved) > PROJECT_STORE_MAX_BYTES);
                ok(JSON.parse(saved).result.workflowOutcome.images[0].base64.length > PROJECT_STORE_MAX_BYTES);
                const { projection: _projection, ...privateRead } = command;
                equal((await send(privateRead)).status, 413);
            } finally {
                proxy.stop(true);
                await f.cleanup();
            }
        });
    });
}

test("managed checked evidence rejects another Plan with the same package revision", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const mutations: ProjectStoreRequest[] = [];
        const proxy = observeOwnerResponse(f.endpoint, (kind, response, _operationId, request) => {
            if (
                kind === "save-definition" ||
                kind === "execution-checkpoint" ||
                kind === "save-epic-review" ||
                kind === "record-deviation"
            )
                mutations.push(request);
            return response;
        });
        try {
            const { binding, client } = await connectAuthoringOwner(f);
            const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
            const ownerState = () =>
                Promise.all([
                    tree(join(projects.home.storeLocation(owner), "plans")),
                    tree(join(planOperationReceiptDirectory(owner), "controller-evidence")),
                ]);
            const resource = async (planId: string) => {
                const { result } = await client.execute({ kind: "plan-resource", planId });
                ok("planResource" in result);
                return result.planResource;
            };
            const seed = async (planName: string) => {
                const { result: created } = await client.execute({
                    kind: "create-plan",
                    operationId: randomUUID(),
                    input: { planName, contextMarkdown: "# Same documents\n" },
                });
                ok("planId" in created && created.planId);
                const { planId } = created;
                for (const event of ["review_approved", "readiness_passed"] as const)
                    await client.execute({
                        kind: "record-event",
                        operationId: randomUUID(),
                        planId,
                        expectedRevision: (await resource(planId)).revision,
                        event,
                    });
                const { result: reservation } = await client.execute({
                    kind: "reserve-execution",
                    operationId: randomUUID(),
                    planId,
                    expectedRevision: (await resource(planId)).revision,
                    reservation: { targetBranch: "main" },
                });
                ok("attemptId" in reservation && reservation.attemptId);
                return { planId, attemptId: reservation.attemptId, before: await resource(planId) };
            };
            const expected = await seed("expected");
            const named = await seed("named");
            equal(expected.before.revision, named.before.revision);

            const savedDefinition: PlanFrontMatter = JSON.parse(
                await f.run("managed-save-definition", proxy.port, {
                    planId: expected.planId,
                    revision: expected.before.revision,
                    preferredName: expected.before.planName,
                }),
            );
            equal(savedDefinition.summary, "Displayed before confirmation");
            const displayed = await resource(expected.planId);
            equal(displayed.attrs.summary, savedDefinition.summary);
            deepEqual(await resource(named.planId), named.before);
            equal(mutations.length, 1);
            const definition = mutations[0]?.command;
            ok(definition?.kind === "save-definition");
            equal(definition.planId, expected.planId);
            equal(definition.expectedRevision, expected.before.revision);
            equal(definition.changes.summary, savedDefinition.summary);
            mutations.length = 0;

            const rename = async (planId: string, expectedRevision: string, name: string) => {
                await client.execute({
                    kind: "rename-plan",
                    operationId: randomUUID(),
                    planId,
                    expectedRevision,
                    name,
                });
            };
            await rename(expected.planId, displayed.revision, "moved");
            await rename(named.planId, named.before.revision, "expected");
            const moved = await resource(expected.planId);
            const reused = await resource(named.planId);
            equal(reused.planName, displayed.planName);
            equal(reused.revision, displayed.revision);

            const confirmed = {
                planId: expected.planId,
                revision: displayed.revision,
                preferredName: displayed.planName,
            };
            const unchanged = await ownerState();
            ok(Object.keys(unchanged[1]).length, "The fixture must have durable controller evidence.");
            for (const command of [
                "managed-save-definition",
                "managed-save-validation-checkpoint",
                "managed-save-epic-review",
                "managed-record-deviation",
            ]) {
                const refused = await f.runRaw(command, proxy.port, { ...confirmed, attemptId: named.attemptId });
                equal(refused.code, 1, command);
                ok(new TextDecoder().decode(refused.stderr).includes("The named Plan identity changed."), command);
                equal(mutations.length, 0, command);
                deepEqual(await ownerState(), unchanged, command);
            }
            deepEqual(await resource(expected.planId), moved);
            deepEqual(await resource(named.planId), reused);

            await f.run("managed-record-deviation", proxy.port, { ...confirmed, planId: named.planId });
            equal(mutations.length, 1);
            const [sent] = mutations;
            ok(sent.command.kind === "record-deviation");
            equal(sent.command.planId, named.planId);
            equal(sent.command.expectedRevision, displayed.revision);
            equal((await resource(named.planId)).attrs.planDeviations?.[0].id, "confirmed-managed-deviation");
            deepEqual(await resource(expected.planId), moved);
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

test("an implicit managed checkpoint replays its original attempt after replacement", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    const { packageWorkflowRevision, readPlanPackage, updatePlanPackageMetadata } =
        await import("@runwield/plans/package-storage");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const requests: ProjectStoreRequest[] = [];
        let lost: ProjectStoreReply | undefined;
        const proxy = observeOwnerResponse(f.endpoint, async (kind, response, _operationId, request) => {
            if (kind === "execution-checkpoint") {
                requests.push(request);
                if (response.ok && !lost) {
                    lost = await response.json();
                    return new Response(null, { status: 503 });
                }
            }
            return response;
        });
        try {
            const planId = plans.identity.parse(await f.run("managed-author"));
            ok(planId);
            const { binding, client } = await connectAuthoringOwner(f);
            const read = async () => {
                const { result } = await client.execute({ kind: "read", planId, resource: "context.md" });
                ok("revision" in result && result.revision);
                return result.revision;
            };
            for (const event of ["review_approved", "readiness_passed"] as const)
                await client.execute({
                    kind: "record-event",
                    operationId: randomUUID(),
                    planId,
                    expectedRevision: await read(),
                    event,
                });
            const { result: reservation } = await client.execute({
                kind: "reserve-execution",
                operationId: randomUUID(),
                planId,
                expectedRevision: await read(),
                reservation: { targetBranch: "main" },
            });
            ok("attemptId" in reservation && reservation.attemptId);
            const revision = await read();
            const retry = (expectedRevision = revision) =>
                f.runRaw("managed-lifecycle-implicit-checkpoint", proxy.port, { planId, revision: expectedRevision });
            const first = await retry();
            equal(first.code, 1, new TextDecoder().decode(first.stderr));
            ok(lost && "status" in lost.result && lost.result.status === "completed" && lost.result.revision);
            const committed = { planId, revision: lost.result.revision };
            const [original] = requests;
            ok(original.command.kind === "execution-checkpoint");
            equal(original.command.attemptId, reservation.attemptId);

            const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
            ok(owner);
            const replacementId = randomUUID();
            const currentRevision = await projects.home.withOwner(owner, async () => {
                const saved = await readPlanPackage(owner, { planId });
                ok(saved.kind === "loaded" && saved.metadata.workflow?.attempt);
                const metadata = await updatePlanPackageMetadata(owner, planId, saved.metadata.revision, {
                    workflow: {
                        ...saved.metadata.workflow,
                        attempt: { ...saved.metadata.workflow.attempt, attemptId: replacementId },
                    },
                });
                return packageWorkflowRevision({ ...saved, metadata });
            });
            const replay = await retry();
            equal(replay.code, 0, new TextDecoder().decode(replay.stderr));
            deepEqual(JSON.parse(new TextDecoder().decode(replay.stdout)), committed);
            deepEqual(requests, [original, original]);
            equal(await read(), currentRevision);

            const stale = await retry("a".repeat(64));
            equal(stale.code, 1);
            const unrelated = requests.at(-1)?.command;
            ok(unrelated?.kind === "execution-checkpoint");
            equal(unrelated.attemptId, replacementId);
            ok(unrelated.operationId !== original.command.operationId);
            equal(await read(), currentRevision);

            const journalDirectory = await f.run("managed-author-legacy-directory");
            const journals = new Bun.Glob("managed-operation-*.json");
            let wrongOwnerJournalWritten = false;
            for (const filename of journals.scanSync(journalDirectory)) {
                const path = join(journalDirectory, filename);
                const record: ProjectStoreRequest = JSON.parse(await readFile(path, "utf8"));
                if (!("operationId" in record.command) || record.command.operationId !== original.command.operationId)
                    continue;
                await writeFile(
                    path,
                    JSON.stringify({ ...record, binding: { ...record.binding, ownerId: "another-owner" } }),
                );
                wrongOwnerJournalWritten = true;
            }
            ok(wrongOwnerJournalWritten);
            const unbound = await retry();
            equal(unbound.code, 1);
            const wrongOwner = requests.at(-1)?.command;
            ok(wrongOwner?.kind === "execution-checkpoint");
            equal(wrongOwner.attemptId, replacementId);
            ok(wrongOwner.operationId !== original.command.operationId);
            equal(await read(), currentRevision);
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

test("a named managed checkpoint replays its exact receipt after recreating the attempt", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const requests: ProjectStoreRequest[] = [];
        const replies: ProjectStoreReply[] = [];
        const proxy = observeOwnerResponse(f.endpoint, async (kind, response, _operationId, request) => {
            if (kind !== "execution-checkpoint") return response;
            requests.push(request);
            if (!response.ok) return response;
            replies.push(await response.clone().json());
            return replies.length === 1 ? new Response(null, { status: 503 }) : response;
        });
        try {
            const seeded: { planId: string; attemptId: string } = JSON.parse(await f.run("managed-recovery-seed"));
            const { client } = await connectAuthoringOwner(f);
            const read = async () => {
                const { result } = await client.execute({ kind: "resolve-plan", reference: seeded.planId });
                ok("plan" in result && result.plan);
                return result.plan;
            };
            const before = await read();
            const payload = { ...seeded, revision: before.revision, preferredName: "recovery" };
            const retry = () => f.runRaw("managed-save-validation-checkpoint", proxy.port, payload);

            const first = await retry();
            equal(first.code, 1, new TextDecoder().decode(first.stderr));
            const [original] = requests;
            ok(original?.command.kind === "execution-checkpoint");
            const checkpoint = original.command.checkpoint.details.validationCheckpoint;
            equal(original.command.checkpoint.event, "validation_checkpoint_saved");
            equal(original.command.attemptId, seeded.attemptId);
            ok(checkpoint);
            const [committed] = replies;
            ok(committed && "status" in committed.result && committed.result.status === "completed");
            const saved = await read();
            equal(saved.revision, committed.result.revision);
            deepEqual(saved.attrs.validationCheckpoint, checkpoint);

            const recreated = JSON.parse(await f.run("managed-recovery-recreate", proxy.port));
            deepEqual(recreated, { confirmations: 1, executions: 1, errors: [] });
            const replacement = await read();
            const { result } = await client.execute({ kind: "read-execution", planId: seeded.planId });
            ok("execution" in result && result.execution);
            ok(result.execution.attemptId !== seeded.attemptId);
            equal(replacement.attrs.validationCheckpoint, null);

            const replay = await retry();
            equal(replay.code, 0, new TextDecoder().decode(replay.stderr));
            deepEqual(requests, [original, original]);
            deepEqual(replies, [committed, committed]);
            deepEqual(JSON.parse(new TextDecoder().decode(replay.stdout)), replacement.attrs);
            deepEqual(await read(), replacement);
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

test("managed CLI pull reuses the matching legacy checkout journal after a lost reply", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    let downloads = 0;
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const fixture = await composedRemoteFixture();
                const attempts: ProjectStoreRequest[] = [];
                const proxy = observeOwnerResponse(fixture.endpoint, (_kind, response, _id, request) => {
                    if (request.command.kind === "collaboration" && request.command.intent.action === "pull") {
                        attempts.push(request);
                        if (response.ok && attempts.length === 1) return new Response(null, { status: 503 });
                    }
                    return response;
                });
                let wrongServerRequests = 0;
                const wrongServer = Bun.serve({
                    hostname: "127.0.0.1",
                    port: 0,
                    fetch() {
                        wrongServerRequests++;
                        return new Response(null, { status: 404 });
                    },
                });
                try {
                    const planId = await fixture.run("managed-author");
                    await fixture.run("managed-share", undefined, { planServer: serverUrl });
                    const { binding, client } = await connectAuthoringOwner(fixture);
                    const { result } = await client.execute({ kind: "resolve-plan", reference: "repeatable" });
                    ok("plan" in result && result.plan?.attrs.collaborationSpaceId);
                    const spaceId = result.plan.attrs.collaborationSpaceId;
                    const directory = await fixture.run("managed-author-legacy-directory");
                    const retain = async (target: string, planServer: string, owner = binding) => {
                        const intent = {
                            action: "pull" as const,
                            options: { target, planServer, projectSecrets: false },
                        };
                        const command = { kind: "collaboration" as const, intent, operationId: randomUUID() };
                        const key = operationDigest(
                            JSON.stringify({ binding: owner, command: { kind: command.kind, intent } }),
                        );
                        const path = join(directory, `managed-operation-${key}.json`);
                        const request = { binding: owner, command };
                        await writeFile(path, JSON.stringify(request));
                        return { path, request };
                    };
                    const original = await retain("repeatable", `${serverUrl}/`);
                    const wrongPlan = await retain("another-plan", serverUrl);
                    const wrongOwner = await retain("repeatable", serverUrl, { ...binding, ownerId: "another-owner" });
                    const options = { planServer: wrongServer.url.origin };
                    const interrupted = await fixture.runRaw("managed-pull", proxy.port, options);
                    equal(interrupted.code, 1, new TextDecoder().decode(interrupted.stderr));
                    deepEqual(attempts, [original.request]);
                    const readsAtCommit = downloads;
                    ok(readsAtCommit > 0);
                    adapter.appendRevision(spaceId, adapter.getRevision(spaceId, 1).payloadCiphertext, 2);

                    const replay: PulledPlanRevision = JSON.parse(
                        await fixture.run("managed-pull", proxy.port, options),
                    );
                    equal(replay.planId, planId);
                    equal(replay.serverUrl, serverUrl);
                    equal(replay.revision, 1);
                    equal(replay.action, "up-to-date");
                    deepEqual(attempts, [original.request, original.request]);
                    equal(downloads, readsAtCommit);
                    equal(wrongServerRequests, 0);
                    await rejects(stat(original.path), { code: "ENOENT" });
                    deepEqual(
                        JSON.parse(
                            await readFile(
                                join(directory, "completed", `${original.request.command.operationId}.json`),
                                "utf8",
                            ),
                        ),
                        original.request,
                    );
                    for (const unrelated of [wrongPlan, wrongOwner]) {
                        deepEqual(JSON.parse(await readFile(unrelated.path, "utf8")), unrelated.request);
                    }

                    const wrongBinding = await retain("repeatable", wrongServer.url.origin);
                    const fresh: PulledPlanRevision = JSON.parse(
                        await fixture.run("managed-pull", proxy.port, options),
                    );
                    equal(fresh.planId, planId);
                    equal(fresh.serverUrl, serverUrl);
                    equal(fresh.revision, 2);
                    equal(fresh.action, "updated");
                    equal(attempts.length, 3);
                    const newCommand = attempts[2].command;
                    ok(newCommand.kind === "collaboration" && newCommand.intent.action === "pull");
                    equal(newCommand.intent.options.planServer, undefined);
                    ok(downloads > readsAtCommit);
                    equal(wrongServerRequests, 0);
                    deepEqual(JSON.parse(await readFile(wrongBinding.path, "utf8")), wrongBinding.request);

                    const equivalent = [
                        await retain("repeatable", serverUrl),
                        await retain("repeatable", `${serverUrl}/`),
                    ];
                    const continued: PulledPlanRevision = JSON.parse(
                        await fixture.run("managed-pull", proxy.port, options),
                    );
                    equal(continued.planId, planId);
                    equal(continued.revision, 2);
                    equal(attempts.length, 4);
                    const continuedCommand = attempts[3].command;
                    ok(continuedCommand.kind === "collaboration" && continuedCommand.intent.action === "pull");
                    equal(continuedCommand.intent.options.planServer, undefined);
                    for (const ambiguous of equivalent) {
                        deepEqual(JSON.parse(await readFile(ambiguous.path, "utf8")), ambiguous.request);
                    }
                    equal(wrongServerRequests, 0);
                } finally {
                    wrongServer.stop(true);
                    proxy.stop(true);
                    await fixture.cleanup();
                }
            },
            (request, serve) => {
                if (request.method === "GET") downloads++;
                return serve(request);
            },
        ),
    );
});

test("managed pull rejects divergent legacy server hints and recovers a matching link import", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    const { buildCollaborationUrl, openPlanServerConnection, MAINTAINER_SCOPE } =
        await import("@runwield/plans/plan-server");
    let downloads = 0;
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(
            async ({ serverUrl }) => {
                const planId = randomUUID();
                const connection = openPlanServerConnection(serverUrl);
                const prepared = await connection.prepareSharedSpace({
                    planId,
                    title: "Remote Plan",
                    metadata: { status: "draft" },
                    body: "# Review me",
                });
                const { spaceId } = await connection.replaySharedSpace(prepared.createPayload, randomUUID());
                const maintainerUrl = buildCollaborationUrl({
                    serverUrl,
                    spaceId,
                    role: MAINTAINER_SCOPE,
                    contentKey: prepared.contentKey,
                    bearerCapability: prepared.maintainerCapability,
                });
                const fixture = await composedRemoteFixture();
                const attempts: string[] = [];
                let wrongServerRequests = 0;
                const wrongServer = Bun.serve({
                    hostname: "127.0.0.1",
                    port: 0,
                    fetch() {
                        wrongServerRequests++;
                        return new Response(null, { status: 404 });
                    },
                });
                const proxy = observeOwnerResponse(fixture.endpoint, (_kind, response, _id, { command }) => {
                    if (command.kind === "collaboration" && command.intent.action === "pull" && response.ok) {
                        attempts.push(command.operationId);
                        if (attempts.length === 1) return new Response(null, { status: 503 });
                    }
                    return response;
                });
                try {
                    await fixture.run("managed-author");
                    const { client } = await connectAuthoringOwner(fixture);
                    // Older CLI requests carried a server override with no outer Plan ID or selection flag.
                    const legacyCommand = (target: string, planServer: string) => ({
                        kind: "collaboration" as const,
                        operationId: randomUUID(),
                        intent: { action: "pull" as const, options: { target, planServer } },
                    });
                    const wrongServerUrl = wrongServer.url.origin;
                    const beforeImport = downloads;
                    await rejects(client.execute(legacyCommand(maintainerUrl, wrongServerUrl)), /request refused/i);
                    equal(downloads, beforeImport);
                    equal(wrongServerRequests, 0);

                    const options = { defaultPlanServer: wrongServerUrl, maintainerUrl, preferredName: "link-import" };
                    const interrupted = await fixture.runRaw("managed-pull-link", proxy.port, options);
                    equal(interrupted.code, 1);
                    equal(attempts.length, 1, new TextDecoder().decode(interrupted.stderr));
                    const readsAtCommit = downloads;
                    ok(readsAtCommit > 0);
                    const replay: PulledPlanRevision = JSON.parse(
                        await fixture.run("managed-pull-link", proxy.port, options),
                    );
                    equal(replay.action, "created");
                    equal(replay.planId, planId);
                    equal(replay.planName, "link-import");
                    equal(replay.revision, 1);
                    deepEqual(attempts, [attempts[0], attempts[0]]);
                    equal(
                        downloads,
                        readsAtCommit,
                        "Recovery must return the saved result without repeating the import",
                    );

                    await rejects(client.execute(legacyCommand(replay.planName, wrongServerUrl)), /request refused/i);
                    equal(downloads, readsAtCommit);
                    equal(wrongServerRequests, 0);

                    const command = legacyCommand(replay.planName, `${serverUrl}/`);
                    const pulled = await client.execute(command);
                    const readsAtRefresh = downloads;
                    ok(readsAtRefresh > readsAtCommit);
                    deepEqual(await client.execute(command), pulled);
                    equal(downloads, readsAtRefresh);
                    const exact: PulledPlanRevision = JSON.parse(
                        await fixture.run("managed-pull-desktop", proxy.port, {
                            defaultPlanServer: wrongServerUrl,
                            planId,
                        }),
                    );
                    equal(exact.planId, planId);
                    equal(exact.spaceId, spaceId);
                    equal(exact.serverUrl, serverUrl);
                    equal(exact.action, "up-to-date");
                    ok(downloads > readsAtRefresh);
                    equal(wrongServerRequests, 0);
                } finally {
                    wrongServer.stop(true);
                    proxy.stop(true);
                    await fixture.cleanup();
                }
            },
            (request, serve) => {
                if (request.method === "GET") downloads++;
                return serve(request);
            },
        ),
    );
});

for (const preferredName of ["link-import", undefined]) {
    test(`managed link import resumes after saving the Plan before its credentials (${preferredName ? "named" : "unnamed"})`, async () => {
        const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
        const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
        const { getGlobalSecretStoreLocation, readSecretStore, secretRecordKey } =
            await import("../shared/collaboration/secrets.ts");
        const { collaborationSecretStoreLockPath } = await import("@runwield/project-runtime");
        const { listPlanPackages } = await import("@runwield/plans/package-storage");
        const {
            buildCollaborationUrl,
            createCollaborationClient,
            encryptJsonPayload,
            importContentKey,
            normalizeEncryptedCommentRecord,
            openPlanServerConnection,
            MAINTAINER_SCOPE,
            SYSTEM_COLLABORATION_FETCH,
        } = await import("@runwield/plans/plan-server");
        await withProcessGlobalTestLock(() =>
            withCollaborationServer(async ({ serverUrl, adapter }) => {
                const planId = randomUUID();
                const expectedName = preferredName ?? "remote-plan";
                const connection = openPlanServerConnection(serverUrl);
                const initialPayload = {
                    planId,
                    title: "Remote Plan",
                    metadata: { status: "draft" },
                    body: "# Recover this import\n",
                };
                const nextBody = "# New remote revision\n";
                const prepared = await connection.prepareSharedSpace(initialPayload);
                const { spaceId } = await connection.replaySharedSpace(prepared.createPayload, randomUUID());
                const contentKey = await importContentKey(prepared.contentKey);
                const reviewer = createCollaborationClient({
                    serverUrl,
                    bearerCapability: prepared.reviewerCapability,
                    fetch: SYSTEM_COLLABORATION_FETCH,
                });
                async function addComment(revision: number, body: string) {
                    const ciphertext = await encryptJsonPayload(
                        { schemaVersion: 1, type: "global_comment", displayName: "Review fixture", body },
                        contentKey,
                    );
                    const reply = await reviewer.appendComment(spaceId, revision, { ciphertext });
                    ok(reply && typeof reply === "object" && "comment" in reply);
                    return { id: normalizeEncryptedCommentRecord(reply.comment).id, body, readable: true };
                }
                const firstComment = await addComment(1, "Feedback on the original revision.");
                let secondComment: Awaited<ReturnType<typeof addComment>> | undefined;
                const maintainerUrl = buildCollaborationUrl({
                    serverUrl,
                    spaceId,
                    role: MAINTAINER_SCOPE,
                    contentKey: prepared.contentKey,
                    bearerCapability: prepared.maintainerCapability,
                });
                const fixture = await composedRemoteFixture();
                const attempts: string[] = [];
                let binding: ProjectStoreBinding | undefined;
                const proxy = observeOwnerResponse(fixture.endpoint, (_kind, response, _id, request) => {
                    if (request.command.kind === "collaboration" && request.command.intent.action === "pull") {
                        attempts.push(request.command.operationId);
                        binding = request.binding;
                    }
                    return response;
                });
                try {
                    await fixture.run("managed-author");
                    const options = { maintainerUrl, preferredName };
                    const store = getGlobalSecretStoreLocation();
                    const key = secretRecordKey(planId, spaceId);
                    const lock = collaborationSecretStoreLockPath(store.path);
                    const backup = `${lock}.${randomUUID()}`;
                    await mkdir(dirname(lock), { recursive: true });
                    const moved = await rename(lock, backup).then(
                        () => true,
                        (error: NodeJS.ErrnoException) => {
                            if (error.code !== "ENOENT") throw error;
                            return false;
                        },
                    );
                    try {
                        await mkdir(lock);
                        const interrupted = await fixture.runRaw("managed-pull-link", proxy.port, options);
                        equal(interrupted.code, 1);
                        equal(attempts.length, 1, new TextDecoder().decode(interrupted.stderr));
                        ok(binding);
                        const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                        ok(owner);
                        const catalog = await projects.home.withOwner(owner, () => listPlanPackages(owner));
                        const imported = catalog.packages.find((plan) => plan.metadata.planId === planId);
                        ok(imported);
                        equal(imported.metadata.name, expectedName);
                        equal(imported.metadata.controller.collaborationSpaceId, spaceId);
                        equal(imported.metadata.controller.collaborationRevision, 1);
                        equal((await readSecretStore(store)).records[key], undefined);
                        const resultPath = operationReceiptResultPath(
                            planOperationReceiptDirectory(owner),
                            attempts[0],
                            "collaboration-results",
                        );
                        await rejects(stat(resultPath), { code: "ENOENT" });
                        if (!preferredName) {
                            const ciphertext = await encryptJsonPayload(
                                { ...initialPayload, body: nextBody },
                                contentKey,
                            );
                            adapter.appendRevision(spaceId, ciphertext, 2);
                            secondComment = await addComment(2, "Feedback on the updated revision.");
                        }
                    } finally {
                        await rm(lock, { recursive: true, force: true });
                        if (moved) await rename(backup, lock);
                    }

                    const replay: PulledPlanRevision = JSON.parse(
                        await fixture.run("managed-pull-link", proxy.port, options),
                    );
                    equal(replay.action, "created");
                    equal(replay.planId, planId);
                    equal(replay.planName, expectedName);
                    equal(replay.revision, 1);
                    deepEqual(
                        replay.comments.map(({ id, body, readable }) => ({ id, body, readable })),
                        [firstComment],
                    );
                    deepEqual(attempts, [attempts[0], attempts[0]]);
                    const recovered = (await readSecretStore(store)).records[key];
                    ok(recovered?.maintainerCapability === prepared.maintainerCapability);
                    equal(recovered.serverUrl, serverUrl);

                    const repeated = await fixture.runRaw("managed-pull-link", proxy.port, options);
                    if (preferredName) {
                        equal(repeated.code, 1);
                        deepEqual((await readSecretStore(store)).records[key], recovered);
                    } else {
                        equal(repeated.code, 0, new TextDecoder().decode(repeated.stderr));
                        const refresh: PulledPlanRevision = JSON.parse(new TextDecoder().decode(repeated.stdout));
                        equal(refresh.action, "updated");
                        equal(refresh.planId, planId);
                        equal(refresh.planName, expectedName);
                        equal(refresh.revision, 2);
                        ok(secondComment);
                        deepEqual(
                            refresh.comments.map(({ id, body, readable }) => ({ id, body, readable })),
                            [secondComment],
                        );
                    }
                    equal(attempts.length, 3);
                    ok(attempts[2] !== attempts[0]);
                    ok(binding);
                    const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                    ok(owner);
                    const catalog = await projects.home.withOwner(owner, () => listPlanPackages(owner));
                    const matching = catalog.packages.filter((plan) => plan.metadata.planId === planId);
                    equal(matching.length, 1);
                    equal(matching[0].metadata.controller.collaborationRevision, preferredName ? 1 : 2);
                } finally {
                    proxy.stop(true);
                    await fixture.cleanup();
                }
            }),
        );
    });
}

test("Desktop resumes a managed CLI share from a linked checkout after losing the owner receipt and links", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(async ({ adapter, serverUrl }) => {
            const f = await composedRemoteFixture();
            const requests: ProjectStoreRequest[] = [];
            const linkRequests: string[] = [];
            let lostOwnerReply: ProjectStoreReply | undefined;
            let lostLinksReply: ProjectStoreReply | undefined;
            const proxy = observeOwnerResponse(f.endpoint, async (_kind, response, _id, request) => {
                const { command } = request;
                if (command.kind === "collaboration" && command.intent.action === "share") {
                    requests.push(request);
                    if (response.ok && !lostOwnerReply) {
                        lostOwnerReply = await response.json();
                        return new Response("Owner share reply lost", { status: 503 });
                    }
                }
                if (command.kind === "read-collaboration-result") {
                    linkRequests.push(command.operationId);
                    if (response.ok && !lostLinksReply) {
                        lostLinksReply = await response.json();
                        return new Response("Owner share links lost", { status: 503 });
                    }
                }
                return response;
            });
            try {
                const planId = await f.run("managed-author");
                const linked = await f.addLinkedCheckout();
                const first = await f.runRaw("managed-share", proxy.port, { planServer: serverUrl });
                const stderr = new TextDecoder().decode(first.stderr);
                equal(first.code, 1, stderr);
                ok(lostOwnerReply);
                equal("status" in lostOwnerReply.result && lostOwnerReply.result.status, "completed");
                equal(requests.length, 1);
                deepEqual(linkRequests, []);
                const { command } = requests[0];
                ok(command.kind === "collaboration" && command.intent.action === "share");

                const { client } = await connectAuthoringOwner(f);
                const { result } = await client.execute({
                    kind: "read-collaboration-result",
                    operationId: command.operationId,
                });
                ok("collaborationResult" in result && result.collaborationResult.action === "share");
                const original = result.collaborationResult.value;
                equal(original.planId, planId);
                ok(original.reviewerUrl && original.maintainerUrl);
                const readSpaces = () =>
                    adapter.database.handle
                        .prepare("SELECT id FROM shared_spaces")
                        .all()
                        .map(({ id }) => id);
                deepEqual(readSpaces(), [original.spaceId]);

                const alternateRequests: string[] = [];
                const resumed = await withCollaborationServer(
                    ({ adapter: alternate, serverUrl: alternateUrl }) =>
                        withOwnerPlanServer(alternateUrl, async () => {
                            const options = { planId, cwd: linked };
                            const conflicted = await f.runRaw("managed-share-desktop", proxy.port, {
                                ...options,
                                planServer: alternateUrl,
                            });
                            const conflictError = new TextDecoder().decode(conflicted.stderr);
                            equal(conflicted.code, 1, conflictError);
                            ok(conflictError.includes("different Plan Server"), conflictError);
                            deepEqual(requests.slice(1), [
                                { ...requests[0], shareAssertion: { planId, serverUrl: alternateUrl } },
                            ]);
                            deepEqual(linkRequests, []);

                            const second = await f.runRaw("managed-share-desktop", proxy.port, options);
                            equal(second.code, 1, new TextDecoder().decode(second.stderr));
                            ok(lostLinksReply);
                            deepEqual(lostLinksReply.result, result);
                            deepEqual(requests.slice(2), [requests[0]]);
                            deepEqual(linkRequests, [command.operationId]);
                            const retry: SharedPlan = JSON.parse(
                                await f.run("managed-share-desktop", proxy.port, {
                                    ...options,
                                    planServer: serverUrl + "/",
                                }),
                            );
                            deepEqual(alternate.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                            return retry;
                        }),
                    (request, serve) => {
                        alternateRequests.push(request.method);
                        return serve(request);
                    },
                );
                equal(resumed.planId, original.planId);
                equal(resumed.spaceId, original.spaceId);
                equal(resumed.serverUrl, serverUrl);
                deepEqual(resumed.links, {
                    reviewerUrl: original.reviewerUrl,
                    maintainerUrl: original.maintainerUrl,
                });
                deepEqual(alternateRequests, []);
                deepEqual(requests.slice(2), [requests[0], { ...requests[0], shareAssertion: { planId, serverUrl } }]);
                deepEqual(linkRequests, [command.operationId, command.operationId]);
                deepEqual(readSpaces(), [original.spaceId]);
            } finally {
                proxy.stop(true);
                await f.cleanup();
            }
        }),
    );
});

test("Desktop preserves the server of a managed CLI share interrupted before reaching the owner", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(async ({ adapter, serverUrl }) => {
            const fixture = await composedRemoteFixture();
            const requests: ProjectStoreRequest[] = [];
            const proxy = Bun.serve({
                port: 0,
                hostname: "127.0.0.1",
                async fetch(request) {
                    const path = new URL(request.url).pathname;
                    const upstream = new Request(new URL(path, fixture.endpoint), request);
                    if (path === "/project-store") {
                        const payload: ProjectStoreRequest = await upstream.clone().json();
                        if (payload.command.kind === "collaboration" && payload.command.intent.action === "share") {
                            requests.push(payload);
                            if (requests.length === 1) return new Response(null, { status: 503 });
                        }
                    }
                    return await fetch(upstream);
                },
            });
            try {
                const planId = await fixture.run("managed-author");
                const first = await fixture.runRaw("managed-share", proxy.port, { planServer: serverUrl });
                equal(first.code, 1, new TextDecoder().decode(first.stderr));
                equal(requests.length, 1);
                const [original] = requests;
                ok(original.command.kind === "collaboration" && original.command.intent.action === "share");
                equal(original.command.intent.options.planServer, serverUrl);

                let alternateRequests = 0;
                await withCollaborationServer(
                    async ({ adapter: alternate, serverUrl: alternateUrl }) => {
                        const conflicting = await fixture.runRaw("managed-share-desktop", proxy.port, {
                            planId,
                            planServer: alternateUrl,
                        });
                        const diagnostic = new TextDecoder().decode(conflicting.stderr);
                        equal(conflicting.code, 1, diagnostic);
                        ok(diagnostic.includes("different Plan Server"), diagnostic);
                        deepEqual(requests[1], { ...original, shareAssertion: { planId, serverUrl: alternateUrl } });
                        deepEqual(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                        deepEqual(alternate.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                    },
                    (request, serve) => {
                        alternateRequests++;
                        return serve(request);
                    },
                );
                equal(alternateRequests, 0);

                const resumed: SharedPlan = JSON.parse(
                    await fixture.run("managed-share-desktop", proxy.port, { planId }),
                );
                equal(resumed.planId, planId);
                equal(resumed.serverUrl, serverUrl);
                deepEqual(requests.slice(2), [original]);
                deepEqual(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), [
                    { id: resumed.spaceId },
                ]);
            } finally {
                proxy.stop(true);
                await fixture.cleanup();
            }
        }),
    );
});

function serveUnshareConfirmation(confirm: (details: UnsharePlanConfirmation) => boolean | Promise<boolean>) {
    return Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
            equal(request.method, "POST");
            const details: UnsharePlanConfirmation = await request.json();
            return new Response((await confirm(details)) ? "approve" : "decline");
        },
    });
}

test("managed Project unshare confirms the saved binding and checks it again before deleting", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    const { readPlanPackage } = await import("@runwield/plans/package-storage");
    let deletes = 0;
    let failDelete: 404 | 502 | undefined;
    let eraseSpace: (() => void) | undefined;
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const fixture = await composedRemoteFixture();
                const confirmations: UnsharePlanConfirmation[] = [];
                let decide = (_details: UnsharePlanConfirmation): boolean | Promise<boolean> => false;
                const confirmation = serveUnshareConfirmation((details) => {
                    confirmations.push(details);
                    return decide(details);
                });
                const confirmationUrl = confirmation.url.origin;
                try {
                    const planId = await fixture.run("managed-author");
                    const { binding, client } = await connectAuthoringOwner(fixture);
                    const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                    const share = async (): Promise<SharedPlan> =>
                        JSON.parse(
                            await fixture.run("managed-share-desktop", undefined, { planId, planServer: serverUrl }),
                        );
                    const shared = await share();
                    eraseSpace = () => adapter.deleteSharedSpace(shared.spaceId);
                    const before = await readPlanPackage(owner, { planId });
                    const expected = {
                        planId,
                        planName: "repeatable",
                        serverUrl,
                        spaceId: shared.spaceId,
                        revision: 1,
                        status: "open",
                        alreadyDeleted: false,
                    };
                    const options = {
                        planId,
                        confirmationUrl,
                        defaultPlanServer: confirmationUrl,
                    };
                    const cancelled = await fixture.run("managed-unshare-desktop", undefined, options);
                    deepEqual(JSON.parse(cancelled), { action: "cancelled", planId });
                    deepEqual(confirmations.splice(0), [expected]);
                    equal(deletes, 0);
                    deepEqual(await readPlanPackage(owner, { planId }), before);

                    decide = () => {
                        const remote = adapter.getRevision(shared.spaceId, 1);
                        adapter.appendRevision(shared.spaceId, remote.payloadCiphertext, 2);
                        return true;
                    };
                    const stale = await fixture.runRaw("managed-unshare-desktop", undefined, options);
                    equal(stale.code, 1);
                    deepEqual(confirmations.splice(0), [expected]);
                    equal(adapter.getSharedSpace(shared.spaceId).latestRevision, 2);
                    equal(deletes, 0);
                    deepEqual(await readPlanPackage(owner, { planId }), before);

                    decide = () => true;
                    failDelete = 502;
                    const ambiguous = await fixture.runRaw("managed-unshare-desktop", undefined, options);
                    equal(ambiguous.code, 1);
                    deepEqual(confirmations.splice(0), [{ ...expected, revision: 2 }]);
                    equal(adapter.getSharedSpace(shared.spaceId).latestRevision, 2);
                    equal(deletes, 1);
                    deepEqual(await readPlanPackage(owner, { planId }), before);

                    failDelete = 404;
                    decide = ({ alreadyDeleted }) => !alreadyDeleted;
                    const cleanupCancelled = await fixture.run("managed-unshare-desktop", undefined, options);
                    deepEqual(JSON.parse(cleanupCancelled), { action: "cancelled", planId });
                    deepEqual(confirmations.splice(0), [{ ...expected, status: "deleted", alreadyDeleted: true }]);
                    equal(deletes, 2);
                    deepEqual(await readPlanPackage(owner, { planId }), before);

                    failDelete = undefined;
                    let replacement: SharedPlan | undefined;
                    decide = async ({ alreadyDeleted }) => {
                        equal(alreadyDeleted, true);
                        const original = await client.execute({
                            kind: "collaboration",
                            operationId: randomUUID(),
                            intent: { action: "unshare", options: { target: planId, force: true } },
                        });
                        ok("status" in original.result && original.result.status === "completed");
                        replacement = await share();
                        return true;
                    };
                    const replaced = await fixture.runRaw("managed-unshare-desktop", undefined, options);
                    equal(replaced.code, 1);
                    deepEqual(confirmations, [{ ...expected, status: "deleted", alreadyDeleted: true }]);
                    ok(replacement && replacement.spaceId !== shared.spaceId);
                    equal(adapter.getSharedSpace(replacement.spaceId).latestRevision, 1);
                    equal(deletes, 2);
                    const saved = await readPlanPackage(owner, { planId });
                    ok(saved.kind === "loaded");
                    equal(saved.metadata.controller.collaborationSpaceId, replacement.spaceId);
                } finally {
                    confirmation.stop(true);
                    await fixture.cleanup();
                }
            },
            (request, serve) => {
                if (!new URL(request.url).pathname.endsWith("/lifecycle")) return serve(request);
                deletes++;
                if (failDelete === undefined) return serve(request);
                if (failDelete === 404) eraseSpace?.();
                return new Response("Shared Space has been deleted", { status: failDelete });
            },
        ),
    );
});

interface RecordedUnshareMutation {
    beforeAttrs: PlanFrontMatter;
    updates: { updatedAt: string };
    result: {
        action: "unshare";
        value: Omit<Extract<UnsharePlanResult, { action: "removed" }>, "action"> & {
            deletedSecretCount: number;
            localMetadataCleared: true;
        };
    };
}

for (const settlement of ["completed receipt", "retained mutation"] as const) {
    test(`managed Project unshare recovers the original ${settlement} after the reply is lost`, async () => {
        const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
        const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
        const { normalizeCollaborationFrontMatter } = await import("@runwield/plans/format");
        const { readPlanPackage } = await import("@runwield/plans/package-storage");
        let planServerRequests = 0;
        await withProcessGlobalTestLock(() =>
            withCollaborationServer(
                async ({ adapter, serverUrl }) => {
                    const fixture = await composedRemoteFixture();
                    const commands: ProjectStoreRequest["command"][] = [];
                    let inspectOwner: HomeProjectOwner | undefined;
                    let queuedCleanup: string | undefined;
                    const confirmations: UnsharePlanConfirmation[] = [];
                    const confirmation = serveUnshareConfirmation((details) => {
                        confirmations.push(details);
                        return true;
                    });
                    const proxy = observeOwnerResponse(fixture.endpoint, async (_kind, response, _id, { command }) => {
                        if (command.kind !== "collaboration" || command.intent.action !== "unshare") return response;
                        commands.push(command);
                        if (commands.length !== 1) return response;
                        ok(response.ok);
                        if (settlement === "retained mutation") {
                            const { planId } = command;
                            const confirmation = command.intent.options.confirmation;
                            ok(inspectOwner && planId && confirmation);
                            const directory = planOperationReceiptDirectory(inspectOwner);
                            const { mutation: effect }: { mutation?: RecordedUnshareMutation } = JSON.parse(
                                await readFile(
                                    operationReceiptResultPath(directory, command.operationId, "collaboration-effects"),
                                    "utf8",
                                ),
                            );
                            ok(effect?.result.action === "unshare");
                            const {
                                deletedSecretCount: _count,
                                localMetadataCleared: _cleared,
                                ...result
                            } = effect.result.value;
                            queuedCleanup = operationReceiptResultPath(
                                directory,
                                hash(planId),
                                "collaboration-unshare-cleanups",
                            );
                            await writeFile(
                                queuedCleanup,
                                JSON.stringify({
                                    result,
                                    binding: operationDigest(
                                        JSON.stringify(normalizeCollaborationFrontMatter(effect.beforeAttrs)),
                                    ),
                                    confirmation,
                                    updatedAt: effect.updates.updatedAt!,
                                    secrets: [],
                                }),
                            );
                            // Reopen the receipt at the point after clearing the metadata but before acknowledging the cleanup.
                            const path = join(directory, "operations", `${command.operationId}.json`);
                            const receipt = JSON.parse(await readFile(path, "utf8"));
                            await writeFile(
                                path,
                                JSON.stringify({
                                    ...receipt,
                                    outcome: { operationId: command.operationId, status: "pending" },
                                }),
                            );
                            await unlink(
                                operationReceiptResultPath(directory, command.operationId, "collaboration-results"),
                            );
                        }
                        return new Response("Owner unshare reply lost", { status: 503 });
                    });
                    try {
                        const planId = await fixture.run("managed-author");
                        const { binding } = await connectAuthoringOwner(fixture);
                        const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                        inspectOwner = owner;
                        const shared: SharedPlan = JSON.parse(
                            await fixture.run("managed-share-desktop", undefined, { planId, planServer: serverUrl }),
                        );
                        const options = { planId, confirmationUrl: confirmation.url.origin };
                        const interrupted = await fixture.runRaw("managed-unshare-desktop", proxy.port, options);
                        equal(interrupted.code, 1);
                        equal(confirmations.length, 1);
                        equal(commands.length, 1);
                        const [original] = commands;
                        ok(original.kind === "collaboration" && original.intent.action === "unshare");
                        equal(original.planId, planId);
                        ok(original.intent.options.confirmation);
                        deepEqual(original.intent.options, {
                            planId,
                            confirmation: original.intent.options.confirmation,
                            approved: confirmations[0],
                        });
                        deepEqual(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                        const after = await readPlanPackage(owner, { planId });
                        ok(after.kind === "loaded");
                        equal(after.metadata.controller.collaborationState, undefined);
                        const replacement: SharedPlan = JSON.parse(
                            await fixture.run("managed-share-desktop", undefined, { planId, planServer: serverUrl }),
                        );
                        ok(replacement.spaceId !== shared.spaceId);
                        const requestsAfterCommit = planServerRequests;
                        const result: UnsharePlanResult = JSON.parse(
                            await fixture.run("managed-unshare-desktop", proxy.port, options),
                        );
                        deepEqual(result, {
                            action: "removed",
                            planName: "repeatable",
                            planId,
                            serverUrl,
                            spaceId: shared.spaceId,
                            revision: 1,
                            alreadyDeleted: false,
                        });
                        deepEqual(commands, [original, original]);
                        equal(confirmations.length, 1);
                        equal(planServerRequests, requestsAfterCommit);
                        equal(adapter.getSharedSpace(replacement.spaceId).latestRevision, 1);
                        const saved = await readPlanPackage(owner, { planId });
                        ok(saved.kind === "loaded");
                        equal(saved.metadata.controller.collaborationSpaceId, replacement.spaceId);
                        if (settlement === "retained mutation") {
                            ok(queuedCleanup);
                            await rejects(() => stat(queuedCleanup!), { code: "ENOENT" });
                        }
                    } finally {
                        proxy.stop(true);
                        confirmation.stop(true);
                        await fixture.cleanup();
                    }
                },
                (request, serve) => {
                    planServerRequests++;
                    return serve(request);
                },
            ),
        );
    });
}

test("managed CLI unshare recovers a lost reply when retried by Plan name", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    const { parseCollaborationUrl } = await import("@runwield/plans/plan-server");
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(async ({ adapter, serverUrl }) => {
            const fixture = await composedRemoteFixture();
            const commands: ProjectStoreRequest["command"][] = [];
            const proxy = observeOwnerResponse(fixture.endpoint, (_kind, response, _id, { command }) => {
                if (command.kind !== "collaboration" || command.intent.action !== "unshare") return response;
                commands.push(command);
                if (commands.length !== 1) return response;
                ok(response.ok);
                return new Response("Owner unshare reply lost", { status: 503 });
            });
            try {
                const planId = await fixture.run("managed-author");
                const shared: SharedPlan = JSON.parse(
                    await fixture.run("managed-share-desktop", undefined, { planId, planServer: serverUrl }),
                );
                ok(shared.links?.maintainerUrl);
                const { bearerCapability, contentKey } = parseCollaborationUrl(shared.links.maintainerUrl);
                const interrupted = await fixture.runRaw("managed-unshare", proxy.port);
                equal(interrupted.code, 1);
                const prompt = new TextDecoder().decode(interrupted.stdout);
                ok(prompt.includes("Type yes to continue"));
                ok(prompt.includes(shared.spaceId));
                ok(!prompt.includes(bearerCapability) && !prompt.includes(contentKey));
                equal(commands.length, 1);
                const [original] = commands;
                ok(original.kind === "collaboration" && original.intent.action === "unshare");
                equal(original.planId, planId);
                equal(original.intent.options.planId, planId);
                equal(original.intent.options.target, undefined);
                equal(original.intent.options.force, undefined);
                ok(original.intent.options.confirmation);
                deepEqual(original.intent.options.approved, {
                    planId,
                    planName: "repeatable",
                    serverUrl,
                    spaceId: shared.spaceId,
                    revision: 1,
                    status: "open",
                    alreadyDeleted: false,
                });
                deepEqual(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);

                const resumed = await fixture.run("managed-unshare", proxy.port);
                ok(resumed.includes("Cleared local collaboration lock metadata"));
                ok(resumed.includes("Removed 1 local collaboration secret record(s)"));
                ok(!resumed.includes("Type yes to continue"));
                deepEqual(commands, [original, original]);
            } finally {
                proxy.stop(true);
                await fixture.cleanup();
            }
        }),
    );
});

test("managed CLI unshare replays a completed legacy name request without deleting a replacement share", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    let planServerRequests = 0;
    let refuseObservation = false;
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const fixture = await composedRemoteFixture();
                try {
                    const planId = await fixture.run("managed-author");
                    const { binding, client } = await connectAuthoringOwner(fixture);
                    const share = async (): Promise<SharedPlan> =>
                        JSON.parse(
                            await fixture.run("managed-share-desktop", undefined, { planId, planServer: serverUrl }),
                        );
                    const original = await share();
                    const intent = {
                        action: "unshare" as const,
                        options: { target: "repeatable", projectSecrets: false, force: true },
                    };
                    const effect = { kind: "collaboration" as const, intent };
                    const command = { ...effect, operationId: randomUUID() };
                    const directory = await fixture.run("managed-author-legacy-directory");
                    const legacyKey = operationDigest(JSON.stringify({ binding, command: effect }));
                    const journal = join(directory, `managed-operation-${legacyKey}.json`);
                    // The old runner saved the command before send and lost the reply after owner completion.
                    await writeFile(journal, JSON.stringify({ binding, command }));
                    const { result } = await client.execute(command);
                    ok("status" in result && result.status === "completed");
                    ok(!("unshareResultDigest" in result));
                    deepEqual(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                    const replacement = await share();
                    ok(replacement.spaceId !== original.spaceId);
                    const requestsAtReplay = planServerRequests;

                    const resumed = await fixture.run("managed-unshare", undefined, { forceUnshare: true });
                    ok(resumed.includes(`remote Shared Space ${original.spaceId} deleted`));
                    ok(!resumed.includes("Type yes to continue"));
                    equal(planServerRequests, requestsAtReplay);
                    equal(adapter.getSharedSpace(replacement.spaceId).latestRevision, 1);

                    const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                    const ownerDirectory = planOperationReceiptDirectory(owner);
                    for (const registered of [false, true]) {
                        const delayed = { ...command, operationId: randomUUID() };
                        await writeFile(journal, JSON.stringify({ binding, command: delayed }));
                        if (registered) {
                            refuseObservation = true;
                            await rejects(() => client.execute(delayed), /request refused/);
                            refuseObservation = false;
                            equal(
                                inspectOperationReceipt(ownerDirectory, delayed.operationId, owner.projectId).status,
                                "pending",
                            );
                            await rejects(
                                () =>
                                    stat(
                                        operationReceiptResultPath(
                                            ownerDirectory,
                                            delayed.operationId,
                                            "collaboration-effects",
                                        ),
                                    ),
                                { code: "ENOENT" },
                            );
                        }
                        const requestsBeforeRetirement = planServerRequests;
                        const unstarted = await fixture.runRaw("managed-unshare", undefined, { forceUnshare: true });
                        equal(unstarted.code, 1);
                        ok(new TextDecoder().decode(unstarted.stderr).includes("earlier unshare approval was retired"));
                        await rejects(() => stat(journal), { code: "ENOENT" });
                        await client.execute(delayed);
                        equal(planServerRequests, requestsBeforeRetirement);
                        equal(adapter.getSharedSpace(replacement.spaceId).latestRevision, 1);
                    }

                    const accepted = { ...command, operationId: randomUUID() };
                    await writeFile(journal, JSON.stringify({ binding, command: accepted }));
                    await client.execute(accepted);
                    const receiptPath = join(ownerDirectory, "operations", `${accepted.operationId}.json`);
                    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
                    await writeFile(
                        receiptPath,
                        JSON.stringify({
                            ...receipt,
                            outcome: { operationId: accepted.operationId, status: "pending" },
                        }),
                    );
                    await unlink(
                        operationReceiptResultPath(ownerDirectory, accepted.operationId, "collaboration-results"),
                    );
                    const current = await share();
                    const requestsBeforePublicRetry = planServerRequests;
                    let confirmations = 0;
                    const confirmation = serveUnshareConfirmation(() => {
                        confirmations++;
                        return false;
                    });
                    try {
                        const recovered: UnsharePlanResult = JSON.parse(
                            await fixture.run("managed-unshare-desktop", undefined, {
                                planId,
                                confirmationUrl: confirmation.url.origin,
                            }),
                        );
                        equal(recovered.action, "removed");
                        if (recovered.action !== "removed") throw new Error("Unshare recovery returned no removal.");
                        equal(recovered.spaceId, replacement.spaceId);
                        equal(confirmations, 0);
                        equal(planServerRequests, requestsBeforePublicRetry);
                        equal(adapter.getSharedSpace(current.spaceId).latestRevision, 1);
                        await rejects(() => stat(journal), { code: "ENOENT" });
                    } finally {
                        confirmation.stop(true);
                    }
                } finally {
                    await fixture.cleanup();
                }
            },
            (request, serve) => {
                planServerRequests++;
                if (refuseObservation && request.method === "GET") return new Response(null, { status: 503 });
                return serve(request);
            },
        ),
    );
});

test("recovering a successful owner receipt clears the original attempt before unshare and reshare", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        let attemptPath: string;
        let rememberedAttempt: string;
        let originalRequestId: string | null = null;
        let interrupted = false;
        await withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const f = await composedRemoteFixture();
                const { client, binding } = await connectAuthoringOwner(f);
                const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                const ownerDirectory = join(owner.executionAccountHome, ".wld");
                const planId = await f.run("managed-author");
                attemptPath = join(
                    ownerDirectory,
                    "plan-share-attempts",
                    `${hash(JSON.stringify([binding.projectId, planId]))}.json`,
                );
                const proxy = observeOwnerResponse(f.endpoint, async (_kind, response, _id, { command }) => {
                    if (
                        command.kind !== "collaboration" ||
                        command.intent.action !== "share" ||
                        !response.ok ||
                        interrupted
                    )
                        return response;
                    const receiptPath = join(
                        ownerDirectory,
                        "projects",
                        binding.projectId,
                        "internal",
                        "plan-packages",
                        "operations",
                        `${command.operationId}.json`,
                    );
                    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
                    // Reproduce interruption after the share result was retained and before the attempt was cleared.
                    await writeFile(attemptPath, rememberedAttempt, { mode: 0o600 });
                    await writeFile(
                        receiptPath,
                        JSON.stringify({
                            ...receipt,
                            outcome: { operationId: command.operationId, status: "pending" },
                        }),
                    );
                    interrupted = true;
                    return new Response("Owner stopped after retaining the result", { status: 503 });
                });
                try {
                    const options = { planServer: serverUrl, planId };
                    const first = await f.runRaw("managed-share-desktop", proxy.port, options);
                    equal(first.code, 1);
                    ok(interrupted);
                    const restored: SharedPlan = JSON.parse(await f.run("managed-share-desktop", proxy.port, options));
                    await rejects(stat(attemptPath), { code: "ENOENT" });

                    const unshared = await client.execute({
                        kind: "collaboration",
                        operationId: randomUUID(),
                        intent: { action: "unshare", options: { target: planId, force: true } },
                    });
                    ok("status" in unshared.result && unshared.result.status === "completed");
                    deepEqual(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);

                    const alternateRequests: (string | null)[] = [];
                    await withCollaborationServer(
                        async ({ serverUrl: alternateUrl }) => {
                            const shared: SharedPlan = JSON.parse(
                                await f.run("managed-share-desktop", undefined, { planServer: alternateUrl, planId }),
                            );
                            equal(shared.serverUrl, alternateUrl);
                            ok(shared.spaceId !== restored.spaceId);
                            equal(alternateRequests.length, 1);
                            ok(alternateRequests[0] && alternateRequests[0] !== originalRequestId);
                        },
                        (request, serve) => {
                            alternateRequests.push(request.headers.get("Idempotency-Key"));
                            return serve(request);
                        },
                    );
                } finally {
                    proxy.stop(true);
                    await f.cleanup();
                }
            },
            async (request, serve) => {
                const response = await serve(request);
                if (new URL(request.url).pathname === "/api/spaces/replay") {
                    equal(originalRequestId, null, "Owner recovery should use the retained share result.");
                    originalRequestId = request.headers.get("Idempotency-Key");
                    ok(originalRequestId && response.ok);
                    const attempt = JSON.parse(await readFile(attemptPath, "utf8"));
                    rememberedAttempt = JSON.stringify({ ...attempt, created: await response.clone().json() });
                }
                return response;
            },
        );
    });
});

test("managed sharing resumes after a server upgrade and settles a tombstone across a lost owner reply", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        let upgraded = false;
        let dropCreateReply = true;
        let dropOwnerReply = false;
        const serverRequests: string[] = [];
        await withCollaborationServer(
            ({ adapter, serverUrl }) =>
                withOwnerPlanServer(serverUrl, async () => {
                    const f = await composedRemoteFixture();
                    const ownerOperations: string[] = [];
                    const proxy = observeOwnerResponse(f.endpoint, (_kind, response, _id, { command }) => {
                        if (command.kind === "collaboration" && command.intent.action === "share") {
                            ownerOperations.push(command.operationId);
                            if (dropOwnerReply && response.ok) {
                                dropOwnerReply = false;
                                return new Response("Owner receipt lost", { status: 503 });
                            }
                        }
                        return response;
                    });
                    try {
                        const planId = await f.run("managed-author");
                        const options = { planId };
                        const retry = () => f.runRaw("managed-share-desktop", proxy.port, options);
                        const old = await retry();
                        equal(old.code, 1);
                        ok(new TextDecoder().decode(old.stderr).includes("Upgrade it and retry"));
                        deepEqual(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);

                        upgraded = true;
                        const lost = await retry();
                        equal(lost.code, 1);
                        const original = adapter.database.handle.prepare("SELECT id FROM shared_spaces").get() as {
                            id: string;
                        } | null;
                        ok(original);
                        const pendingRequests = serverRequests.length;
                        let alternateRequests = 0;
                        await withCollaborationServer(
                            async ({ serverUrl: alternateUrl }) => {
                                const conflict = await f.runRaw("managed-share-desktop", proxy.port, {
                                    ...options,
                                    planServer: alternateUrl,
                                });
                                const conflictError = new TextDecoder().decode(conflict.stderr);
                                equal(conflict.code, 1, conflictError);
                                ok(conflictError.includes("different Plan Server"), conflictError);
                            },
                            (request, serve) => {
                                alternateRequests++;
                                return serve(request);
                            },
                        );
                        equal(alternateRequests, 0);
                        equal(serverRequests.length, pendingRequests);
                        adapter.deleteSharedSpace(original.id);
                        dropOwnerReply = true;
                        const lostTombstone = await retry();
                        equal(lostTombstone.code, 1);
                        ok(new TextDecoder().decode(lostTombstone.stderr).includes("503"));
                        const tombstone = await retry();
                        equal(tombstone.code, 1);
                        ok(new TextDecoder().decode(tombstone.stderr).includes("previous share attempt was removed"));
                        deepEqual(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);
                        deepEqual(ownerOperations, Array(5).fill(ownerOperations[0]));
                        deepEqual(serverRequests, Array(3).fill(serverRequests[0]));

                        const tombstoneOperationId = ownerOperations[0];
                        ok(tombstoneOperationId);
                        const { client } = await connectAuthoringOwner(f);
                        const { result } = await client.execute({
                            kind: "read-collaboration-result",
                            operationId: tombstoneOperationId,
                        });
                        deepEqual(result, { collaborationResult: { action: "share-gone", value: { planId } } });

                        const shared: SharedPlan = JSON.parse(
                            await f.run("managed-share-desktop", proxy.port, options),
                        );
                        ok(shared.spaceId !== original.id);
                        ok(ownerOperations[5] !== ownerOperations[0]);
                        ok(serverRequests[3] !== serverRequests[0]);
                        deepEqual(adapter.database.handle.prepare("SELECT id FROM shared_spaces").all(), [
                            { id: shared.spaceId },
                        ]);
                    } finally {
                        proxy.stop(true);
                        await f.cleanup();
                    }
                }),
            async (request, serve) => {
                equal(new URL(request.url).pathname, "/api/spaces/replay");
                const requestId = request.headers.get("Idempotency-Key");
                ok(requestId);
                serverRequests.push(requestId);
                if (!upgraded) return new Response(null, { status: 404 });
                const response = await serve(request);
                if (dropCreateReply && response.ok) {
                    dropCreateReply = false;
                    return new Response("Create reply lost", { status: 502 });
                }
                return response;
            },
        );
    });
});

test("a managed CLI share refused before publication does not block Desktop from reopening the share", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(async ({ adapter, serverUrl }) => {
            const f = await composedRemoteFixture();
            try {
                const planId = await f.run("managed-author");
                const planServer = { planServer: serverUrl };
                const first = await f.run("managed-share", undefined, planServer);
                const repeat = await f.runRaw("managed-share", undefined, planServer);
                equal(repeat.code, 1);
                ok(new TextDecoder().decode(repeat.stderr).includes("Plan sharing was refused before publication."));

                const opened: SharedPlan = JSON.parse(
                    await f.run("managed-share-desktop", undefined, { ...planServer, planId }),
                );
                equal(opened.planId, planId);
                equal(opened.serverUrl, serverUrl);
                ok(opened.links?.reviewerUrl && opened.links.maintainerUrl);
                ok(first.split("\n").includes(opened.links.reviewerUrl));
                ok(first.split("\n").includes(opened.links.maintainerUrl));
                deepEqual(
                    adapter.database.handle
                        .prepare("SELECT id FROM shared_spaces")
                        .all()
                        .map(({ id }) => id),
                    [opened.spaceId],
                );
            } finally {
                await f.cleanup();
            }
        }),
    );
});

test("managed Plan creation keeps its committed document after lost write and result replies", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const writes: ProjectStoreRequest[] = [];
        const resultReads: ProjectStoreRequest[] = [];
        let lost: ProjectStoreReply | undefined;
        let committedDocument: ProjectPlanDocument | undefined;
        const laterBody = "# Independent edit after creation\n";
        const proxy = observeOwnerResponse(f.endpoint, async (kind, response, _operationId, payload) => {
            if (kind === "create-plan" || kind === "author-plan") writes.push(payload);
            if (kind === "create-plan" && response.ok && !lost) {
                lost = await response.json();
                ok(lost);
                const { planId, revision } = completedAuthoring(lost);
                const { client } = await connectAuthoringOwner(f);
                committedDocument = JSON.parse(await f.run("managed-author-read", undefined, planId));
                await client.execute({
                    kind: "revise-plan",
                    operationId: randomUUID(),
                    planId,
                    expectedRevision: revision,
                    input: { contextMarkdown: laterBody },
                });
                return new Response("lost write reply", { status: 503 });
            }
            if (kind === "read-authoring-result" && response.ok) {
                resultReads.push(payload);
                if (resultReads.length === 1) return new Response("lost authoring result", { status: 503 });
            }
            if (kind === "plan-resource") return new Response("unexpected current Plan read", { status: 503 });
            return response;
        });
        try {
            const first = await f.runRaw("managed-author-create", proxy.port);
            equal(first.code, 1, new TextDecoder().decode(first.stderr));
            ok(lost && committedDocument);
            const [request] = writes;
            const { command } = request;
            ok(command.kind === "create-plan");
            deepEqual(command, {
                kind: "create-plan",
                operationId: command.operationId,
                input: { planName: "repeatable", contextMarkdown: "# New Plan\n" },
            });
            const created = completedAuthoring(lost);
            ok(created.planId !== command.operationId);
            const { client, send } = await connectAuthoringOwner(f);
            const duplicates = await Promise.all([client.execute(command), client.execute(command)]);
            deepEqual(duplicates, [lost, lost]);
            equal((await send({ ...command, planId: randomUUID() })).status, 400);
            equal((await send({ ...command, input: { ...command.input, planId: randomUUID() } })).status, 400);
            equal((await send({ ...command, input: { ...command.input, contextMarkdown: "Changed" } })).status, 409);
            const readFailed = await f.runRaw("managed-author-create", proxy.port);
            equal(readFailed.code, 1, new TextDecoder().decode(readFailed.stderr));
            equal(resultReads.length, 1);
            const original: ProjectPlanDocument = JSON.parse(await f.run("managed-author-create", proxy.port));
            deepEqual(original, committedDocument);
            deepEqual(resultReads, [resultReads[0], resultReads[0]]);
            deepEqual(writes.slice(0, 3), [request, request, request]);
            const current = await client.execute({ kind: "plan-resource", planId: original.planId });
            ok("planResource" in current.result);
            equal(current.result.planResource.body, laterBody);
            ok(current.result.planResource.revision !== original.revision);

            const duplicate = await f.runRaw("managed-author-create", proxy.port);
            ok(duplicate.code !== 0);
            ok(new TextDecoder().decode(duplicate.stderr).includes("Plan already exists."));
            equal(await f.run("managed-author-rename"), original.planId);
            const next: ProjectPlanDocument = JSON.parse(await f.run("managed-author-create", proxy.port));
            ok(original.planId !== next.planId);
            equal(writes.length, 5);
            equal(new Set(writes.map(({ command }) => "operationId" in command && command.operationId)).size, 3);
            deepEqual(await client.execute(command), lost);
            const { result } = await client.execute({ kind: "list-plans" });
            ok("plans" in result);
            deepEqual(result.plans.map((plan) => [plan.name, plan.attrs.planId]).sort(), [
                ["renamed", original.planId],
                ["repeatable", next.planId],
            ]);
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

test("managed Plan creation rejects a corrupt saved result and replays a large document across result pages", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const contextMarkdown = "# Large original\n\n" + "Plan prose — 世界 💡\n".repeat(11_000);
        const draft = { planName: "large-authoring-result", contextMarkdown, definition: { title: "Original title" } };
        const draftPath = join(f.root, "authoring-input.json");
        const writes: string[] = [];
        const resultStatuses: number[] = [];
        const offsets: number[] = [];
        let currentReads = 0;
        let saved: { path: string; bytes: string; reply: ProjectStoreReply } | undefined;
        const proxy = observeOwnerResponse(f.endpoint, async (kind, response, operationId, { binding, command }) => {
            if (kind === "plan-resource") currentReads++;
            if (command.kind === "read-authoring-result") {
                resultStatuses.push(response.status);
                offsets.push(command.offset);
            }
            if (kind === "create-plan" && response.ok && operationId) {
                writes.push(operationId);
                if (!saved) {
                    const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                    const path = join(
                        planOperationReceiptDirectory(owner),
                        "plan-authoring-documents",
                        `${operationId}.json`,
                    );
                    const bytes = await readFile(path, "utf8");
                    saved = { path, bytes, reply: await response.clone().json() };
                    await writeFile(path, bytes.replace("Original title", "Tampered title"));
                }
            }
            return response;
        });
        try {
            ok(contextMarkdown.length > HISTORY_PAGE_CHARS);
            await writeFile(draftPath, JSON.stringify(draft));
            const first = await f.runRaw("managed-author-create", proxy.port, draftPath);
            equal(first.code, 1, new TextDecoder().decode(first.stderr));
            ok(saved);
            equal(currentReads, 0);
            equal(resultStatuses.length, 1);
            ok(resultStatuses[0] >= 400);
            await writeFile(saved.path, saved.bytes);

            const { client } = await connectAuthoringOwner(f);
            const { planId, revision } = completedAuthoring(saved.reply);
            const laterBody = "# Independent edit\n";
            await client.execute({
                kind: "revise-plan",
                operationId: randomUUID(),
                planId,
                expectedRevision: revision,
                input: { contextMarkdown: laterBody },
            });
            const replay: ProjectPlanDocument = JSON.parse(await f.run("managed-author-create", proxy.port, draftPath));
            deepEqual(replay, JSON.parse(saved.bytes));
            equal(replay.planId, planId);
            equal(replay.revision, revision);
            equal(replay.body, contextMarkdown);
            equal(replay.attrs.title, draft.definition.title);
            deepEqual(writes, [writes[0], writes[0]]);
            ok(offsets.length >= 3);
            equal(offsets[0], 0);
            equal(offsets[1], 0);
            equal(offsets[2], HISTORY_PAGE_CHARS);
            equal(currentReads, 0);
            const current = await client.execute({ kind: "read", planId, resource: "context.md" });
            ok("body" in current.result);
            equal(current.result.body, laterBody);
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

test("managed Plan revision requires an exact ID and revision and replays after edit, rename, and archive", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const requests: ProjectStoreRequest[] = [];
        let lost: ProjectStoreReply | undefined;
        const proxy = observeOwnerResponse(f.endpoint, async (kind, response, _operationId, payload) => {
            if (kind === "revise-plan" || kind === "author-plan") requests.push(payload);
            if (kind === "revise-plan" && response.ok && !lost) {
                lost = await response.json();
                return new Response(null, { status: 503 });
            }
            return response;
        });
        try {
            const planId = await f.run("managed-author");
            const { client, send } = await connectAuthoringOwner(f);
            const read = async () => {
                const { result } = await client.execute({ kind: "read", planId, resource: "context.md" });
                ok("body" in result && result.revision);
                return { body: result.body, revision: result.revision };
            };
            const before = await read();
            const contextMarkdown = "# Revised\n";
            const changes = { planId, expectedRevision: before.revision, contextMarkdown };
            const first = await f.runRaw("managed-author-revise", proxy.port, JSON.stringify(changes));
            equal(first.code, 1, new TextDecoder().decode(first.stderr));
            ok(lost);
            const [request] = requests;
            const { command } = request;
            ok(command.kind === "revise-plan");
            deepEqual(command, {
                kind: "revise-plan",
                operationId: command.operationId,
                planId,
                expectedRevision: before.revision,
                input: { contextMarkdown },
            });
            const originalOperationId = command.operationId;
            const revised = completedAuthoring(lost);
            equal(revised.planId, planId);
            deepEqual(await read(), { body: contextMarkdown, revision: revised.revision });
            const committedDocument: ProjectPlanDocument = JSON.parse(
                await f.run("managed-author-read", undefined, planId),
            );

            const { expectedRevision: _revision, ...withoutRevision } = command;
            const { planId: _planId, ...withoutPlanId } = command;
            equal((await send(withoutRevision)).status, 400);
            equal((await send(withoutPlanId)).status, 400);
            equal((await send({ ...command, input: { ...command.input, planName: "repeatable" } })).status, 400);
            // "repeatable" is syntactically valid as a legacy Plan ID, but only names this Plan.
            equal(
                (
                    await send({
                        ...command,
                        operationId: randomUUID(),
                        planId: "repeatable",
                        expectedRevision: revised.revision,
                    })
                ).status,
                404,
            );
            equal((await send({ ...command, operationId: randomUUID() })).status, 412);
            equal((await send({ ...command, input: { contextMarkdown: "# Different\n" } })).status, 409);

            const laterBody = "# Independent edit\n";
            const later = completedAuthoring(
                await client.execute({
                    kind: "revise-plan",
                    operationId: randomUUID(),
                    planId,
                    expectedRevision: revised.revision,
                    input: { contextMarkdown: laterBody },
                }),
            );
            deepEqual(await Promise.all([client.execute(command), client.execute(command)]), [lost, lost]);
            deepEqual(await read(), { body: laterBody, revision: later.revision });
            const wrongName = await f.runRaw(
                "managed-author-by-reference",
                proxy.port,
                JSON.stringify({ ...changes, planName: "another-name", expectedRevision: later.revision }),
            );
            equal(wrongName.code, 1);
            ok(new TextDecoder().decode(wrongName.stderr).includes("The bound Plan identity changed."));
            deepEqual(requests, [request]);
            const stale = await f.runRaw(
                "managed-author-revise",
                proxy.port,
                JSON.stringify({ ...changes, contextMarkdown: "# Competing change\n" }),
            );
            equal(stale.code, 1);
            ok(/revision|stale/i.test(new TextDecoder().decode(stale.stderr)));
            deepEqual(await read(), { body: laterBody, revision: later.revision });

            const renamed = await client.execute({
                kind: "rename-plan",
                operationId: randomUUID(),
                planId,
                expectedRevision: later.revision,
                name: "renamed-after-revision",
            });
            ok("status" in renamed.result && renamed.result.status === "completed" && renamed.result.revision);
            const archived = await client.execute({
                kind: "archive-plan",
                operationId: randomUUID(),
                planId,
                expectedRevision: renamed.result.revision,
                reason: "Test retained receipts",
                force: true,
                now: "",
            });
            ok("status" in archived.result && archived.result.status === "completed");
            const archivedPlan = await client.execute({ kind: "read-archive", reference: planId });
            ok("archived" in archivedPlan.result && archivedPlan.result.archived);
            equal(archivedPlan.result.archived.body, laterBody);
            equal(archivedPlan.result.archived.attrs.archiveReason, "Test retained receipts");
            equal(archivedPlan.result.archived.revision, archived.result.revision);
            const retry: ProjectPlanDocument = JSON.parse(
                await f.run("managed-author-revise", proxy.port, JSON.stringify(changes)),
            );
            deepEqual(retry, committedDocument);
            deepEqual(
                requests.filter(
                    ({ command }) => "operationId" in command && command.operationId === originalOperationId,
                ),
                [request, request],
            );
            deepEqual(await client.execute({ kind: "read-archive", reference: planId }), archivedPlan);

            const fresh = {
                ...command,
                operationId: randomUUID(),
                expectedRevision: later.revision,
                input: { contextMarkdown: "# Must stay archived\n" },
            };
            equal((await send(fresh)).status, 404);
            await rejects(client.execute(fresh), PlanNotFoundError);
            const archivedRevision = await f.runRaw(
                "managed-author-revise",
                proxy.port,
                JSON.stringify({
                    planId,
                    expectedRevision: fresh.expectedRevision,
                    contextMarkdown: fresh.input.contextMarkdown,
                }),
            );
            equal(archivedRevision.code, 1);
            ok(new TextDecoder().decode(archivedRevision.stderr).includes("PlanNotFoundError"));
            deepEqual(await client.execute(command), lost);
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

test("managed Project push retries an accepted revision and keeps the CLI reviewer link", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    const { readPlanPackage } = await import("@runwield/plans/package-storage");
    const { decryptJsonPayload, importContentKey, normalizeEncryptedPlanPayload, parseCollaborationUrl } =
        await import("@runwield/plans/plan-server");
    let requestsToSavedServer = 0;
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const fixture = await composedRemoteFixture();
                const accepted: ProjectStoreRequest[] = [];
                const proxy = observeOwnerResponse(fixture.endpoint, (_kind, response, _id, request) => {
                    const { command } = request;
                    if (command.kind === "collaboration" && command.intent.action === "push" && response.ok) {
                        accepted.push(request);
                        if (accepted.length === 1) return new Response(null, { status: 503 });
                    }
                    return response;
                });
                try {
                    const planId = await fixture.run("managed-author");
                    const { binding } = await connectAuthoringOwner(fixture);
                    const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                    const shared: SharedPlan = JSON.parse(
                        await fixture.run("managed-share-desktop", undefined, { planId, planServer: serverUrl }),
                    );
                    ok(shared.links?.maintainerUrl);
                    const { maintainerUrl, reviewerUrl } = shared.links;
                    const maintainer = parseCollaborationUrl(maintainerUrl);
                    const saved = await readPlanPackage(owner, { planId });
                    ok(saved.kind === "loaded");
                    const body = "# On the personal owner\n\nPublished from the managed application.\n";
                    const context = join(saved.path, "context.md");
                    await writeFile(context, body);

                    let wrongServerRequests = 0;
                    await withCollaborationServer(
                        ({ serverUrl: wrongUrl }) =>
                            withOwnerPlanServer(wrongUrl, async () => {
                                const options = { planId, defaultPlanServer: wrongUrl };
                                const beforePush = requestsToSavedServer;
                                for (const foreign of [{ planId: randomUUID() }, { projectId: randomUUID() }]) {
                                    const failure = await fixture.runRaw("managed-push-desktop", proxy.port, {
                                        ...options,
                                        ...foreign,
                                    });
                                    equal(failure.code, 1);
                                }
                                equal(requestsToSavedServer, beforePush);
                                const first = await fixture.runRaw("managed-push-desktop", proxy.port, options);
                                equal(first.code, 1, new TextDecoder().decode(first.stderr));
                                equal(accepted.length, 1, new TextDecoder().decode(first.stderr));
                                const [{ command }] = accepted;
                                ok(command.kind === "collaboration");
                                deepEqual(command, {
                                    kind: "collaboration",
                                    operationId: command.operationId,
                                    planId,
                                    intent: { action: "push", options: { planId } },
                                });
                                equal(adapter.getSharedSpace(shared.spaceId).latestRevision, 2);
                                const afterCommit = requestsToSavedServer;
                                ok(afterCommit > beforePush);
                                const pushed: PushedPlanRevision = JSON.parse(
                                    await fixture.run("managed-push-desktop", proxy.port, options),
                                );
                                deepEqual(pushed, {
                                    planId,
                                    planName: "repeatable",
                                    serverUrl,
                                    spaceId: shared.spaceId,
                                    previousRevision: 1,
                                    revision: 2,
                                });
                                deepEqual(accepted, [accepted[0], accepted[0]]);
                                equal(requestsToSavedServer, afterCommit);
                                const key = await importContentKey(maintainer.contentKey);
                                const revision = adapter.getRevision(shared.spaceId, 2);
                                const payload = normalizeEncryptedPlanPayload(
                                    await decryptJsonPayload(revision.payloadCiphertext, key),
                                );
                                equal(payload.planId, planId);
                                equal(payload.body, body);
                                const synced = await readPlanPackage(owner, { planId });
                                ok(synced.kind === "loaded");
                                equal(synced.metadata.controller.collaborationRevision, 2);

                                const unchanged = await fixture.runRaw("managed-push-desktop", proxy.port, options);
                                equal(unchanged.code, 1);
                                equal(adapter.getSharedSpace(shared.spaceId).latestRevision, 2);
                                await writeFile(context, "# A fresh application push\n");
                                const next: PushedPlanRevision = JSON.parse(
                                    await fixture.run("managed-push-desktop", proxy.port, options),
                                );
                                deepEqual(next, { ...pushed, previousRevision: 2, revision: 3 });
                                equal(accepted.length, 3);
                                const fresh = accepted[2].command;
                                ok(fresh.kind === "collaboration");
                                ok(fresh.operationId !== command.operationId);

                                await writeFile(context, "# A newer edit for the CLI\n");
                                const wrongCliServer = await fixture.runRaw("managed-push", undefined, {
                                    planServer: wrongUrl,
                                });
                                equal(wrongCliServer.code, 1);
                                equal(adapter.getSharedSpace(shared.spaceId).latestRevision, 3);
                                const cli = await fixture.run("managed-push", undefined, { planServer: serverUrl });
                                ok(cli.includes("revision 4"));
                                ok(cli.includes(reviewerUrl));
                                ok(!cli.includes(maintainer.bearerCapability));
                                equal(adapter.getSharedSpace(shared.spaceId).latestRevision, 4);
                                equal(wrongServerRequests, 0);
                            }),
                        (request, serve) => {
                            wrongServerRequests++;
                            return serve(request);
                        },
                    );
                } finally {
                    proxy.stop(true);
                    await fixture.cleanup();
                }
            },
            (request, serve) => {
                requestsToSavedServer++;
                return serve(request);
            },
        ),
    );
});

interface RecordedPushEffect {
    started: boolean;
    mutation?: { action: string; beforeBody: string };
}

test("managed Project push recovers sync fields without overwriting edits made after the append", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    const { readPlanPackage } = await import("@runwield/plans/package-storage");
    const { hashPlanBody } = await import("@runwield/plans/format");
    const { decryptJsonPayload, importContentKey, normalizeEncryptedPlanPayload, parseCollaborationUrl } =
        await import("@runwield/plans/plan-server");
    let afterAppend: (() => Promise<void>) | undefined;
    let requestsToPlanServer = 0;
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const fixture = await composedRemoteFixture();
                const commands: ProjectStoreRequest["command"][] = [];
                const proxy = observeOwnerResponse(fixture.endpoint, (_kind, response, _id, { command }) => {
                    if (command.kind === "collaboration" && command.intent.action === "push") commands.push(command);
                    return response;
                });
                try {
                    const planId = await fixture.run("managed-author");
                    const { binding } = await connectAuthoringOwner(fixture);
                    const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                    const shared: SharedPlan = JSON.parse(
                        await fixture.run("managed-share-desktop", undefined, { planId, planServer: serverUrl }),
                    );
                    ok(shared.links?.maintainerUrl);
                    const saved = await readPlanPackage(owner, { planId });
                    ok(saved.kind === "loaded");
                    const context = join(saved.path, "context.md");
                    const packageMetadata = join(saved.path, "plan.wld.json");
                    const heldMetadata = join(saved.path, "plan.wld.json.held");
                    const publishedBody = "# This version was sent to the Plan Server\n";
                    const laterBody = "# This edit arrived before local synchronization\n";
                    await writeFile(context, publishedBody);
                    afterAppend = async () => {
                        await writeFile(context, laterBody);
                        // Hold the metadata file until the owner has recorded the accepted append and failed to settle.
                        await rename(packageMetadata, heldMetadata);
                    };

                    const first = await fixture.runRaw("managed-push-desktop", proxy.port, { planId });
                    equal(first.code, 1, new TextDecoder().decode(first.stderr));
                    equal(afterAppend, undefined);
                    await rename(heldMetadata, packageMetadata);
                    equal(commands.length, 1);
                    const [command] = commands;
                    ok(command.kind === "collaboration");
                    const directory = planOperationReceiptDirectory(owner);
                    const effect = operationReceiptResultPath(directory, command.operationId, "collaboration-effects");
                    const accepted: RecordedPushEffect = JSON.parse(await readFile(effect, "utf8"));
                    equal(accepted.started, true);
                    equal(accepted.mutation?.action, "push");
                    equal(accepted.mutation?.beforeBody, publishedBody);
                    equal(inspectOperationReceipt(directory, command.operationId, owner.projectId).status, "pending");
                    const beforeRetry = await readPlanPackage(owner, { planId });
                    ok(beforeRetry.kind === "loaded");
                    equal(beforeRetry.metadata.controller.collaborationRevision, 1);
                    equal(
                        beforeRetry.metadata.controller.collaborationBodyHash,
                        saved.metadata.controller.collaborationBodyHash,
                    );
                    equal(await readFile(context, "utf8"), laterBody);
                    equal(adapter.getSharedSpace(shared.spaceId).latestRevision, 2);
                    const revision = adapter.getRevision(shared.spaceId, 2);
                    const { contentKey } = parseCollaborationUrl(shared.links.maintainerUrl);
                    const payload = normalizeEncryptedPlanPayload(
                        await decryptJsonPayload(revision.payloadCiphertext, await importContentKey(contentKey)),
                    );
                    equal(payload.body, publishedBody);
                    const requestsAtCommit = requestsToPlanServer;

                    const pushed: PushedPlanRevision = JSON.parse(
                        await fixture.run("managed-push-desktop", proxy.port, { planId }),
                    );
                    deepEqual(pushed, {
                        planId,
                        planName: "repeatable",
                        serverUrl,
                        spaceId: shared.spaceId,
                        previousRevision: 1,
                        revision: 2,
                    });
                    deepEqual(commands, [command, command]);
                    equal(requestsToPlanServer, requestsAtCommit);
                    equal(await readFile(context, "utf8"), laterBody);
                    const synced = await readPlanPackage(owner, { planId });
                    ok(synced.kind === "loaded");
                    equal(synced.metadata.controller.collaborationRevision, 2);
                    equal(synced.metadata.controller.collaborationBodyHash, await hashPlanBody(publishedBody));
                    equal(adapter.getSharedSpace(shared.spaceId).latestRevision, 2);
                } finally {
                    proxy.stop(true);
                    await fixture.cleanup();
                }
            },
            async (request, serve) => {
                requestsToPlanServer++;
                const response = await serve(request);
                if (
                    afterAppend &&
                    response.ok &&
                    request.method === "POST" &&
                    new URL(request.url).pathname.endsWith("/revisions")
                ) {
                    const edit = afterAppend;
                    afterAppend = undefined;
                    await edit();
                }
                return response;
            },
        ),
    );
});

async function retainLegacyPush(
    fixture: Awaited<ReturnType<typeof composedRemoteFixture>>,
    binding: ProjectStoreBinding,
    serverUrl: string,
) {
    const directory = await fixture.run("managed-author-legacy-directory");
    const { ownerId, projectId, repositoryId } = binding;
    const intent = { action: "push" as const, options: { planServer: serverUrl, target: "repeatable" } };
    const command = { kind: "collaboration" as const, operationId: randomUUID(), intent };
    const digest = hash(
        JSON.stringify({ binding: { ownerId, projectId, repositoryId }, command: { intent, kind: "collaboration" } }),
    );
    const path = join(directory, `managed-operation-${digest}.json`);
    await writeFile(path, JSON.stringify({ binding, command }));
    return { path, command };
}

test("managed Project push recovers a completed push retained by the older CLI", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    const { readPlanPackage } = await import("@runwield/plans/package-storage");
    let appends = 0;
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(
            async ({ adapter, serverUrl }) => {
                const fixture = await composedRemoteFixture();
                const replays: ProjectStoreRequest["command"][] = [];
                const proxy = observeOwnerResponse(fixture.endpoint, (_kind, response, _id, { command }) => {
                    if (command.kind === "collaboration" && command.intent.action === "push") replays.push(command);
                    return response;
                });
                try {
                    const planId = await fixture.run("managed-author");
                    const { binding, client } = await connectAuthoringOwner(fixture);
                    const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                    const shared: SharedPlan = JSON.parse(
                        await fixture.run("managed-share-desktop", undefined, { planId, planServer: serverUrl }),
                    );
                    const saved = await readPlanPackage(owner, { planId });
                    ok(saved.kind === "loaded");
                    const context = join(saved.path, "context.md");
                    const { command, path: retained } = await retainLegacyPush(fixture, binding, serverUrl);
                    // A CLI that does not send a Plan ID uses the historical refusal status and result shape.
                    await rejects(client.execute({ ...command, operationId: randomUUID() }), /request refused \(409\)/);
                    equal(appends, 0);
                    await writeFile(context, "# Edited before the old CLI push\n");
                    const { result } = await client.execute(command);
                    ok("status" in result && result.status === "completed");
                    ok(!("pushResultDigest" in result));
                    equal(appends, 1);
                    equal(adapter.getSharedSpace(shared.spaceId).latestRevision, 2);
                    const laterBody = "# Edited after the older push was accepted\n";
                    await writeFile(context, laterBody);
                    const laterPackage = await readPlanPackage(owner, { planId });

                    const pushed: PushedPlanRevision = JSON.parse(
                        await fixture.run("managed-push-desktop", proxy.port, { planId }),
                    );
                    deepEqual(pushed, {
                        planId,
                        planName: "repeatable",
                        serverUrl,
                        spaceId: shared.spaceId,
                        previousRevision: 1,
                        revision: 2,
                    });
                    deepEqual(replays, [command]);
                    equal(appends, 1);
                    equal(await readFile(context, "utf8"), laterBody);
                    deepEqual(await readPlanPackage(owner, { planId }), laterPackage);
                    await rejects(stat(retained), { code: "ENOENT" });
                } finally {
                    proxy.stop(true);
                    await fixture.cleanup();
                }
            },
            (request, serve) => {
                if (request.method === "POST" && new URL(request.url).pathname.endsWith("/revisions")) appends++;
                return serve(request);
            },
        ),
    );
});

for (const legacy of [false, true]) {
    test(`managed Project push can retry the original ${legacy ? "legacy " : ""}CLI name after the owner renames the Plan`, async () => {
        const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
        const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
        const { readPlanPackage, renamePlanPackage } = await import("@runwield/plans/package-storage");
        let requestsToSavedServer = 0;
        await withProcessGlobalTestLock(() =>
            withCollaborationServer(
                async ({ adapter, serverUrl }) => {
                    const fixture = await composedRemoteFixture();
                    const accepted: ProjectStoreRequest["command"][] = [];
                    const proxy = observeOwnerResponse(fixture.endpoint, (_kind, response, _id, { command }) => {
                        if (command.kind === "collaboration" && command.intent.action === "push" && response.ok) {
                            accepted.push(command);
                            if (accepted.length === 1) return new Response(null, { status: 503 });
                        }
                        return response;
                    });
                    try {
                        const planId = await fixture.run("managed-author");
                        const { binding } = await connectAuthoringOwner(fixture);
                        const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                        const shared: SharedPlan = JSON.parse(
                            await fixture.run("managed-share-desktop", undefined, { planId, planServer: serverUrl }),
                        );
                        ok(shared.links);
                        const { reviewerUrl } = shared.links;
                        const saved = await readPlanPackage(owner, { planId });
                        ok(saved.kind === "loaded");
                        await writeFile(join(saved.path, "context.md"), "# Edited before the CLI push\n");

                        const options = { planServer: serverUrl };
                        const retained = legacy ? await retainLegacyPush(fixture, binding, serverUrl) : undefined;
                        if (retained) {
                            const oldClient = new ProjectStoreClient(
                                authenticatedProjectStoreRequest(proxy.url.origin, fixture.input.connection.credential),
                                binding,
                            );
                            await rejects(oldClient.execute(retained.command), /request refused \(503\)/);
                            deepEqual(accepted, [retained.command]);
                        } else {
                            const lost = await fixture.runRaw("managed-push", proxy.port, options);
                            equal(lost.code, 1);
                            equal(accepted.length, 1, new TextDecoder().decode(lost.stderr));
                        }
                        equal(adapter.getSharedSpace(shared.spaceId).latestRevision, 2);
                        const requestsAtCommit = requestsToSavedServer;
                        const committed = await readPlanPackage(owner, { planId });
                        ok(committed.kind === "loaded");
                        await renamePlanPackage(owner, planId, committed.metadata.revision, "renamed-after-push");
                        equal((await readPlanPackage(owner, { name: "repeatable" })).kind, "missing");
                        const renamed = await readPlanPackage(owner, { planId });
                        ok(renamed.kind === "loaded");
                        equal(renamed.metadata.name, "renamed-after-push");

                        let wrongServerRequests = 0;
                        await withCollaborationServer(
                            async ({ serverUrl: wrongUrl }) => {
                                const wrong = await fixture.runRaw("managed-push", proxy.port, {
                                    planServer: wrongUrl,
                                });
                                equal(wrong.code, 1);
                                equal(requestsToSavedServer, requestsAtCommit);
                                equal(accepted.length, 1);
                                const cli = await fixture.run("managed-push", proxy.port, options);
                                ok(cli.includes("revision 2"));
                                ok(cli.includes(reviewerUrl));
                                deepEqual(accepted, [accepted[0], accepted[0]]);
                                equal(requestsToSavedServer, requestsAtCommit);
                                equal(wrongServerRequests, 0);
                                deepEqual(await readPlanPackage(owner, { planId }), renamed);
                                equal(adapter.getSharedSpace(shared.spaceId).latestRevision, 2);
                                if (retained) await rejects(stat(retained.path), { code: "ENOENT" });
                            },
                            (request, serve) => {
                                wrongServerRequests++;
                                return serve(request);
                            },
                        );
                    } finally {
                        proxy.stop(true);
                        await fixture.cleanup();
                    }
                },
                (request, serve) => {
                    requestsToSavedServer++;
                    return serve(request);
                },
            ),
        );
    });
}

test("managed legacy share retries use retained owner evidence and refuse a reused Plan label", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(() =>
        withCollaborationServer(async ({ adapter: privateServer, serverUrl: privateUrl }) => {
            const f = await composedRemoteFixture();
            const replays: ProjectStoreRequest[] = [];
            const proxy = observeOwnerResponse(f.endpoint, (_kind, response, _id, request) => {
                if (request.command.kind === "collaboration") replays.push(request);
                return response;
            });
            try {
                const originalId = await f.run("managed-author");
                const { client, binding } = await connectAuthoringOwner(f);
                const journalDirectory = await f.run("managed-author-legacy-directory");
                const retainShare = async (target: string) => {
                    const intent = { action: "share" as const, options: { target, planServer: privateUrl } };
                    const command = { kind: "collaboration" as const, operationId: randomUUID(), intent };
                    const { ownerId, projectId, repositoryId } = binding;
                    const key = hash(
                        JSON.stringify({
                            binding: { ownerId, projectId, repositoryId },
                            command: {
                                intent: { action: "share", options: { planServer: privateUrl, target } },
                                kind: "collaboration",
                            },
                        }),
                    );
                    const path = join(journalDirectory, `managed-operation-${key}.json`);
                    const body = JSON.stringify({ binding, command });
                    await writeFile(path, body);
                    return { path, body, command };
                };
                const { result: original } = await client.execute({ kind: "plan-resource", planId: originalId });
                ok("planResource" in original);
                const oldName = original.planResource.name;
                const ambiguous = await retainShare(oldName);
                await client.execute({
                    kind: "rename-plan",
                    operationId: randomUUID(),
                    planId: originalId,
                    expectedRevision: original.planResource.revision,
                    name: "renamed-original",
                });
                const create = async (planName: string) => {
                    const reply = await client.execute({
                        kind: "create-plan",
                        operationId: randomUUID(),
                        input: { planName, contextMarkdown: "# Replacement text\n" },
                    });
                    return completedAuthoring(reply).planId;
                };
                const replacement = await create(oldName);
                const unrelated = await create("unrelated");
                const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                const { operationReceiptResultPath, planOperationReceiptDirectory } =
                    await import("@runwield/plans/operation-receipts");
                const effect = operationReceiptResultPath(
                    planOperationReceiptDirectory(owner),
                    ambiguous.command.operationId,
                    "collaboration-effects",
                );
                await withCollaborationServer(async ({ serverUrl }) => {
                    const attempt = await f.runRaw("managed-share-desktop", proxy.port, {
                        planServer: serverUrl,
                        planId: replacement,
                    });
                    equal(attempt.code, 1);
                    ok(new TextDecoder().decode(attempt.stderr).includes("without durable identity"));
                    equal(await readFile(ambiguous.path, "utf8"), ambiguous.body);
                    deepEqual(replays, []);
                    deepEqual(privateServer.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);

                    const fresh: SharedPlan = JSON.parse(
                        await f.run("managed-share-desktop", proxy.port, { planServer: serverUrl, planId: unrelated }),
                    );
                    equal(fresh.planId, unrelated);
                    equal(fresh.serverUrl, serverUrl);
                    deepEqual(privateServer.database.handle.prepare("SELECT id FROM shared_spaces").all(), []);

                    await mkdir(dirname(effect), { recursive: true });
                    await writeFile(effect, JSON.stringify({ started: true }));
                    const uncertain = await f.runRaw("managed-share-desktop", proxy.port, {
                        defaultPlanServer: serverUrl,
                        planId: originalId,
                    });
                    equal(uncertain.code, 1);
                    ok(new TextDecoder().decode(uncertain.stderr).includes("may have published"));
                    equal(replays.length, 1);
                    equal(await readFile(ambiguous.path, "utf8"), ambiguous.body);
                    await unlink(effect);

                    const verified = await retainShare("renamed-original");
                    await client.execute(verified.command);
                    const { result } = await client.execute({
                        kind: "read-collaboration-result",
                        operationId: verified.command.operationId,
                    });
                    ok("collaborationResult" in result && result.collaborationResult.action === "share");
                    const originalShare = result.collaborationResult.value;
                    // Model historical storage whose label changed after the owner recorded the legacy outcome.
                    const { readPlanPackage, renamePlanPackage } = await import("@runwield/plans/package-storage");
                    const saved = await readPlanPackage(owner, { planId: originalId });
                    ok(saved.kind === "loaded");
                    await renamePlanPackage(owner, originalId, saved.metadata.revision, "relabelled-after-sharing");
                    await create("renamed-original");
                    const resumed: SharedPlan = JSON.parse(
                        await f.run("managed-share-desktop", proxy.port, {
                            defaultPlanServer: serverUrl,
                            planId: originalId,
                        }),
                    );
                    deepEqual(replays.at(-1), { binding, command: verified.command });
                    equal(resumed.serverUrl, privateUrl);
                    equal(resumed.spaceId, originalShare.spaceId);
                    equal(resumed.links?.reviewerUrl, originalShare.reviewerUrl);
                    equal(resumed.links?.maintainerUrl, originalShare.maintainerUrl);
                    deepEqual(privateServer.database.handle.prepare("SELECT id FROM shared_spaces").all(), [
                        { id: originalShare.spaceId },
                    ]);
                    await rejects(readFile(verified.path), { code: "ENOENT" });
                    equal(await readFile(ambiguous.path, "utf8"), ambiguous.body);
                });
            } finally {
                proxy.stop(true);
                await f.cleanup();
            }
        }),
    );
});

test("managed authoring delivers unsent legacy create and revise journals and replays their original receipts", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const deliveries: { body: string; reply: ProjectStoreReply }[] = [];
        const dropped = new Set<string>();
        const proxy = observeOwnerResponse(f.endpoint, async (kind, response, operationId, _payload, body) => {
            if (kind === "author-plan" && response.ok && operationId) {
                const reply: ProjectStoreReply = await response.clone().json();
                deliveries.push({ body, reply });
                if (!dropped.has(operationId)) {
                    dropped.add(operationId);
                    return new Response("lost legacy reply", { status: 503 });
                }
            }
            return response;
        });
        try {
            const { client, binding } = await connectAuthoringOwner(f);
            const journalDirectory = await f.run("managed-author-legacy-directory");
            await writeFile(join(journalDirectory, `managed-operation-${hash("unrelated")}.json`), "broken JSON");
            const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
            const ownerDirectory = join(
                owner.executionAccountHome,
                ".wld",
                "projects",
                owner.projectId,
                "internal",
                "plan-packages",
            );
            // The pre-upgrade client prepared a local journal before sending the request.
            const retain = async (command: LegacyAuthoringFixture) => {
                const { kind, operationId, planId, input } = command;
                const intent = input.expectedRevision === undefined ? { kind, input } : { kind, planId, input };
                const key = historicalAuthoringDigest(binding, intent);
                const body = JSON.stringify({ binding, command });
                const journalPath = join(journalDirectory, `managed-operation-${key}.json`);
                await writeFile(journalPath, body);
                const identityPath = join(ownerDirectory, "operation-identities", `${operationId}.json`);
                const digest = historicalAuthoringDigest(binding, command);
                const receiptPath = join(ownerDirectory, "operations", `${operationId}.json`);
                await rejects(readFile(identityPath, "utf8"), { code: "ENOENT" });
                await rejects(readFile(receiptPath, "utf8"), { code: "ENOENT" });
                return async () => {
                    equal(deliveries.length, 1);
                    const [delivery] = deliveries.splice(0);
                    equal(delivery.body, body);
                    const receipt = await readFile(receiptPath, "utf8");
                    const { authoringDocumentDigest, ...saved } = JSON.parse(receipt);
                    ok(/^[a-f0-9]{64}$/.test(authoringDocumentDigest));
                    deepEqual(saved, { version: 1, operationId, digest, planId, outcome: delivery.reply.result });
                    deepEqual(JSON.parse(await readFile(identityPath, "utf8")), { digest });
                    return { receipt, ...completedAuthoring(delivery.reply) };
                };
            };

            const planId = randomUUID();
            const verifyCreationDelivery = await retain({
                kind: "author-plan",
                operationId: randomUUID(),
                planId,
                input: { planName: "repeatable", contextMarkdown: "# New Plan\n" },
            });
            equal((await f.runRaw("managed-author", proxy.port)).code, 1);
            const created = await verifyCreationDelivery();
            equal(created.planId, planId);
            equal(await f.run("managed-author", proxy.port), planId);
            deepEqual(await verifyCreationDelivery(), created);

            const expectedRevision = created.revision;
            const contextMarkdown = "# From the older client\n";
            const verifyRevisionDelivery = await retain({
                kind: "author-plan",
                operationId: randomUUID(),
                planId,
                input: { contextMarkdown, expectedRevision, planName: "repeatable" },
            });
            const changes = JSON.stringify({ planId, contextMarkdown, expectedRevision });
            equal((await f.runRaw("managed-author-revise", proxy.port, changes)).code, 1);
            const revised = await verifyRevisionDelivery();
            equal(revised.planId, planId);
            const laterBody = "# Independent edit after the upgrade\n";
            const later = completedAuthoring(
                await client.execute({
                    kind: "revise-plan",
                    operationId: randomUUID(),
                    planId,
                    expectedRevision: revised.revision,
                    input: { contextMarkdown: laterBody },
                }),
            );
            const retry: ProjectPlanDocument = JSON.parse(await f.run("managed-author-revise", proxy.port, changes));
            equal(retry.planId, planId);
            equal(retry.body, contextMarkdown);
            equal(retry.revision, revised.revision);
            deepEqual(await verifyRevisionDelivery(), revised);
            const { result } = await client.execute({ kind: "read", planId, resource: "context.md" });
            ok("body" in result);
            equal(result.body, laterBody);
            equal(result.revision, later.revision);
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

test("saved legacy authoring receipts replay their original outcomes and preserve the historical document read", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const replayed = new Map<string, ProjectStoreReply>();
        const writes: ProjectStoreRequest[] = [];
        let failReadAtJournal: string | undefined;
        const heldThroughLiveRead: boolean[] = [];
        const proxy = observeOwnerResponse(f.endpoint, async (kind, response, operationId, request) => {
            if (kind === "author-plan" || kind === "create-plan" || kind === "revise-plan") writes.push(request);
            if (kind === "author-plan" && response.ok && operationId)
                replayed.set(operationId, await response.clone().json());
            if (kind === "plan-resource" && response.ok && failReadAtJournal) {
                const lock = openNativeFileLock(`${failReadAtJournal}.lock`, false);
                try {
                    heldThroughLiveRead.push(!lock.tryLockSync(true));
                } finally {
                    lock.close();
                }
                failReadAtJournal = undefined;
                return new Response("lost legacy live read", { status: 503 });
            }
            return response;
        });
        try {
            const { client, binding } = await connectAuthoringOwner(f);
            const journalDirectory = await f.run("managed-author-legacy-directory");
            const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
            const receiptDirectory = planOperationReceiptDirectory(owner);
            const retain = async (command: LegacyAuthoringFixture, revision: string) => {
                const { kind, operationId, planId, input } = command;
                const intent = input.expectedRevision === undefined ? { kind, input } : { kind, planId, input };
                const intentKey = historicalAuthoringDigest(binding, intent);
                const journalPath = join(journalDirectory, `managed-operation-${intentKey}.json`);
                const request = JSON.stringify({ binding, command });
                await writeFile(journalPath, request);
                // A completed pre-upgrade receipt had a revision without a saved document.
                const digest = historicalAuthoringDigest(binding, command);
                const outcome = { operationId, status: "completed", planId, revision };
                const receiptPath = join(receiptDirectory, "operations", `${operationId}.json`);
                const receipt = JSON.stringify({ version: 1, operationId, digest, planId, outcome });
                await writeFile(receiptPath, receipt);
                await writeFile(
                    join(receiptDirectory, "operation-identities", `${operationId}.json`),
                    JSON.stringify({ digest }),
                );
                return {
                    journalPath,
                    request,
                    async verify() {
                        deepEqual(replayed.get(operationId), { binding, result: outcome });
                        equal(await readFile(receiptPath, "utf8"), receipt);
                    },
                };
            };

            const input = { planName: "repeatable", contextMarkdown: "# New Plan\n" };
            const created = completedAuthoring(
                await client.execute({ kind: "create-plan", operationId: randomUUID(), input }),
            );
            const { planId } = created;
            const legacyCreation = await retain(
                { kind: "author-plan", operationId: randomUUID(), planId, input },
                created.revision,
            );
            const changes = { contextMarkdown: "# Old client revision\n", expectedRevision: created.revision };
            const revised = completedAuthoring(
                await client.execute({
                    kind: "revise-plan",
                    operationId: randomUUID(),
                    planId,
                    expectedRevision: changes.expectedRevision,
                    input: { contextMarkdown: changes.contextMarkdown },
                }),
            );
            const legacyRevision = await retain(
                {
                    kind: "author-plan",
                    operationId: randomUUID(),
                    planId,
                    input: { ...changes, planName: input.planName },
                },
                revised.revision,
            );
            const laterBody = "# Current independent edit\n";
            const latest = completedAuthoring(
                await client.execute({
                    kind: "revise-plan",
                    operationId: randomUUID(),
                    planId,
                    expectedRevision: revised.revision,
                    input: { contextMarkdown: laterBody },
                }),
            );

            failReadAtJournal = legacyCreation.journalPath;
            equal((await f.runRaw("managed-author-create", proxy.port)).code, 1);
            deepEqual(heldThroughLiveRead, [true]);
            equal(await readFile(legacyCreation.journalPath, "utf8"), legacyCreation.request);
            const creation: ProjectPlanDocument = JSON.parse(await f.run("managed-author-create", proxy.port));
            deepEqual(JSON.parse(await readFile(legacyCreation.journalPath, "utf8")), {
                ...JSON.parse(legacyCreation.request),
                acknowledged: true,
            });

            const payload = JSON.stringify({ planId, ...changes });
            failReadAtJournal = legacyRevision.journalPath;
            equal((await f.runRaw("managed-author-revise", proxy.port, payload)).code, 1);
            deepEqual(heldThroughLiveRead, [true, false]);
            equal(await readFile(legacyRevision.journalPath, "utf8"), legacyRevision.request);
            const revision: ProjectPlanDocument = JSON.parse(await f.run("managed-author-revise", proxy.port, payload));
            deepEqual(creation, revision);
            equal(revision.planId, planId);
            equal(revision.body, laterBody);
            equal(revision.revision, latest.revision);
            deepEqual(writes, [
                JSON.parse(legacyCreation.request),
                JSON.parse(legacyCreation.request),
                JSON.parse(legacyRevision.request),
                JSON.parse(legacyRevision.request),
            ]);
            await legacyCreation.verify();
            await legacyRevision.verify();
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

test("managed multi-file edit resumes a dropped successful response and preserves independent source edits", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        let dropped = false;
        const proxy = observeOwnerResponse(f.endpoint, (kind, r) => {
            if (kind === "edit-documents" && r.ok && !dropped) {
                dropped = true;
                return new Response(null, { status: 503 });
            }
            return r;
        });
        try {
            await f.run("managed-mixed-seed");
            const edit = async (port?: number) => JSON.parse(await f.run("managed-mixed-edit", port));
            equal((await edit(proxy.port)).isError, true);
            equal(dropped, true);
            const after = JSON.parse(await f.run("managed-mixed-inspect"));
            equal(after.body, "Updated Plan");
            equal(after.source, "Original source");
            const source = join(f.root, "source.txt");
            const retainedSource = join(f.root, "retained-source.txt");
            await rename(source, retainedSource);
            await writeFile(source, "Original source");
            equal((await edit()).isError, true);
            equal(await readFile(source, "utf8"), "Original source");
            await unlink(source);
            await symlink(retainedSource, source, "file");
            equal((await edit()).isError, true);
            equal(await readFile(retainedSource, "utf8"), "Original source");
            await unlink(source);
            await rename(retainedSource, source);
            await writeFile(source, "Independent edit");
            equal((await edit()).isError, true);
            equal(await readFile(source, "utf8"), "Independent edit");
            await writeFile(source, "Original source");
            equal((await edit()).isError, undefined);
            deepEqual(JSON.parse(await f.run("managed-mixed-inspect")), {
                body: "Updated Plan",
                revision: after.revision,
                source: "Updated source",
            });
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

async function markEarlierSourceMtime(path: string) {
    const before = await stat(path, { bigint: true });
    // macOS can move the birth time when utimes predates it.
    const historicTime = new Date(Number(before.birthtimeMs) + 1);
    await utimes(path, historicTime, historicTime);
    const marked = await stat(path, { bigint: true });
    equal(marked.birthtimeNs, before.birthtimeNs);
    return marked.mtimeNs;
}

test("a managed multi-file retry preserves independent changes to already settled source files", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const source = join(f.root, "source.txt");
        const cleared = join(f.root, "clear.txt");
        const conflict = join(f.root, "conflict.txt");
        let interfere = true;
        const proxy = observeOwnerResponse(f.endpoint, async (kind, response) => {
            if (kind === "edit-documents" && response.ok && interfere) {
                interfere = false;
                await writeFile(conflict, "Independent edit");
            }
            return response;
        });
        try {
            await f.run("managed-mixed-seed");
            await writeFile(cleared, "Remove me");
            await writeFile(conflict, "Before");
            const edit = async () => JSON.parse(await f.run("managed-mixed-batch-edit", proxy.port));
            equal((await edit()).isError, true);
            equal(interfere, false);
            const first = JSON.parse(await f.run("managed-mixed-inspect"));
            equal(first.body, "Updated Plan");
            equal(first.source, "Updated source");
            equal(await readFile(cleared, "utf8"), "");
            equal(await readFile(conflict, "utf8"), "Independent edit");

            // The bytes look like a completed prefix whose original suffix was never truncated.
            await writeFile(source, "Updated sourcee");
            await writeFile(conflict, "Before");
            equal((await edit()).isError, true);
            equal(await readFile(source, "utf8"), "Updated sourcee");
            equal(await readFile(conflict, "utf8"), "Before");

            await writeFile(source, "Updated source");
            await writeFile(cleared, "Remove me");
            equal((await edit()).isError, true);
            equal(await readFile(cleared, "utf8"), "Remove me");

            await writeFile(cleared, "");
            const sourceTime = await markEarlierSourceMtime(source);
            const clearedTime = await markEarlierSourceMtime(cleared);
            const settled = await edit();
            equal(settled.isError, undefined, JSON.stringify(settled));
            equal((await stat(source, { bigint: true })).mtimeNs, sourceTime);
            equal((await stat(cleared, { bigint: true })).mtimeNs, clearedTime);
            equal(await readFile(conflict, "utf8"), "After");
            deepEqual(JSON.parse(await f.run("managed-mixed-inspect")), first);
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

test("a managed multi-file retry preserves a partial source after a crash before its checkpoint", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const source = join(f.root, "source.txt");
        const cleared = join(f.root, "clear.txt");
        const later = join(f.root, "conflict.txt");
        try {
            await f.run("managed-mixed-seed");
            await writeFile(cleared, "Remove me");
            await writeFile(later, "Before");
            const before = JSON.parse(await f.run("managed-mixed-inspect"));
            const crash = await f.runRaw("managed-mixed-batch-edit", undefined, "before-checkpoint");
            equal(crash.code, 128 + constants.signals.SIGKILL, new TextDecoder().decode(crash.stderr));
            const interrupted = JSON.parse(await f.run("managed-mixed-inspect"));
            equal(interrupted.body, "Updated Plan");
            equal(interrupted.revision === before.revision, false);
            equal(interrupted.source, "Updginal source");
            const { mtimeNs } = await stat(source, { bigint: true });

            const retry = JSON.parse(await f.run("managed-mixed-batch-edit"));
            equal(retry.isError, true);
            equal(retry.content[0].text, "File changed before edit: " + source);
            equal((await stat(source, { bigint: true })).mtimeNs, mtimeNs);
            equal(await readFile(cleared, "utf8"), "Remove me");
            equal(await readFile(later, "utf8"), "Before");
            deepEqual(JSON.parse(await f.run("managed-mixed-inspect")), interrupted);

            await writeFile(source, before.source);
            const restored = JSON.parse(await f.run("managed-mixed-batch-edit"));
            equal(restored.isError, undefined, JSON.stringify(restored));
            deepEqual(JSON.parse(await f.run("managed-mixed-inspect")), { ...interrupted, source: "Updated source" });
            equal(await readFile(cleared, "utf8"), "");
            equal(await readFile(later, "utf8"), "After");
        } finally {
            await f.cleanup();
        }
    });
});

test("a managed multi-file retry syncs a truncated source and settles later edits", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const source = join(f.root, "source.txt");
        const cleared = join(f.root, "clear.txt");
        const later = join(f.root, "conflict.txt");
        try {
            await f.run("managed-mixed-seed");
            await writeFile(cleared, "Remove me");
            await writeFile(later, "Before");
            const failed = JSON.parse(await f.run("managed-mixed-batch-edit", undefined, "after-truncate"));
            equal(failed.isError, true);
            equal(failed.content[0].text, "Interrupted while syncing the truncated source file.");
            const first = JSON.parse(await f.run("managed-mixed-inspect"));
            equal(first.body, "Updated Plan");
            equal(first.source, "Updated source");
            equal(await readFile(cleared, "utf8"), "Remove me");
            equal(await readFile(later, "utf8"), "Before");

            const sourceTime = await markEarlierSourceMtime(source);
            // A failed sync must leave this file pending on the next attempt too.
            for (let attempt = 0; attempt < 2; attempt++) {
                const retryFailed = JSON.parse(await f.run("managed-mixed-batch-edit", undefined, "retry-sync"));
                equal(retryFailed.isError, true);
                equal(retryFailed.content[0].text, "Interrupted while syncing the settled source on retry.");
                equal((await stat(source, { bigint: true })).mtimeNs, sourceTime);
                equal(await readFile(cleared, "utf8"), "Remove me");
                equal(await readFile(later, "utf8"), "Before");
            }

            const settled = JSON.parse(await f.run("managed-mixed-batch-edit"));
            equal(settled.isError, undefined, JSON.stringify(settled));
            equal((await stat(source, { bigint: true })).mtimeNs, sourceTime);
            equal(await readFile(cleared, "utf8"), "");
            equal(await readFile(later, "utf8"), "After");
            deepEqual(JSON.parse(await f.run("managed-mixed-inspect")), first);
        } finally {
            await f.cleanup();
        }
    });
});

test("managed artifact retries replay unresolved receipts and fresh calls receive a new disposition", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    const { operationDigest } = await import("@runwield/plans/operation-receipts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        const requests: string[] = [];
        let dropReply = false;
        let lostRevision = "";
        const proxy = observeOwnerResponse(f.endpoint, async (kind, response, operationId) => {
            if (kind !== "save-epic-artifact" && kind !== "append-epic-qa") return response;
            if (operationId) requests.push(operationId);
            if (!dropReply || !response.ok) return response;
            dropReply = false;
            const reply: ProjectStoreReply = await response.json();
            if ("revision" in reply.result) lostRevision = reply.result.revision!;
            return new Response(null, { status: 503 });
        });
        try {
            const seeded: import("@runwield/plans/store").ProjectPlanDocument = JSON.parse(
                await f.run("managed-artifact-seed"),
            );
            const admission = await fetch(f.endpoint + "/project-store/admit", { method: "POST", headers: f.headers });
            equal(admission.status, 200);
            const client = new ProjectStoreClient(
                authenticatedProjectStoreRequest(f.endpoint, f.input.connection.credential),
                await admission.json(),
            );
            let currentRevision = seeded.revision;
            for (const revisionSource of ["explicit", "observed"]) {
                requests.length = 0;
                dropReply = true;
                lostRevision = "";
                const body = `# First ${revisionSource} report\n`;
                const later = `# Later ${revisionSource} report\n`;
                const revision = revisionSource === "explicit" ? currentRevision : undefined;
                const payload = JSON.stringify({ body, revision });
                const first = await f.runRaw("managed-artifact-save", proxy.port, payload);
                equal(first.code, 1);
                equal(dropReply, false);
                ok(lostRevision);
                const write = await client.execute({
                    kind: "save-epic-artifact",
                    planId: seeded.planId,
                    resource: "integration-report.md",
                    operationId: randomUUID(),
                    body: later,
                    expectedRevision: lostRevision,
                });
                ok("revision" in write.result && write.result.revision);
                currentRevision = write.result.revision;

                const retry: import("@runwield/plans/store").ProjectPlanArtifact = JSON.parse(
                    await f.run("managed-artifact-save", proxy.port, payload),
                );
                equal(retry.body, body);
                equal(retry.revision, lostRevision);
                equal(requests.length, 2);
                equal(requests[0], requests[1]);

                if (revisionSource === "explicit") {
                    const journals = new Bun.Glob("**/managed-operations/managed-operation-*.json");
                    let journalDirectory = "";
                    for await (const path of journals.scan({ cwd: f.remoteHome, absolute: true, dot: true })) {
                        if ((await readFile(path, "utf8")).includes(requests[0])) {
                            journalDirectory = dirname(path);
                            break;
                        }
                    }
                    ok(journalDirectory);
                    const legacyIntent = {
                        kind: "save-epic-artifact",
                        planId: seeded.planId,
                        expectedRevision: revision,
                        resource: "integration-report.md",
                        body,
                    };
                    const binding = client.binding;
                    const legacyKey = operationDigest(JSON.stringify({ binding, command: legacyIntent }));
                    await writeFile(
                        join(journalDirectory, `managed-operation-${legacyKey}.json`),
                        JSON.stringify({ binding, command: { ...legacyIntent, operationId: requests[0] } }),
                    );

                    const fresh = await f.runRaw("managed-artifact-save", proxy.port, payload);
                    ok(new TextDecoder().decode(fresh.stderr).includes("StalePlanWriteError"));
                    equal(fresh.code, 1);
                    ok(requests[2] && requests[2] !== requests[0]);
                }
                const stored = await client.execute({
                    kind: "read-documents",
                    planId: seeded.planId,
                    resource: "integration-report.md",
                });
                ok("documentView" in stored.result);
                equal(stored.result.documentView.body, later);
                equal(stored.result.documentView.revision, currentRevision);
            }

            await f.run("managed-artifact-prepare-qa");
            requests.length = 0;
            dropReply = true;
            equal((await f.runRaw("managed-artifact-qa", proxy.port)).code, 1);
            equal(dropReply, false);
            equal(await f.run("managed-artifact-qa", proxy.port), "recorded");
            equal(await f.run("managed-artifact-qa", proxy.port), "already_present");
            equal(requests.length, 3);
            equal(requests[0], requests[1]);
            ok(requests[2] && requests[2] !== requests[0]);
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

test("managed Work Record creation recovers a lost reply with the owner's exact record", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        let writeRequests = 0;
        let lost: ProjectStoreRequest | undefined;
        const proxy = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(request) {
                const path = new URL(request.url).pathname;
                const forward = () => fetch(new Request(new URL(path, f.endpoint), request));
                if (path === "/project-store") {
                    const payload: ProjectStoreRequest = await request.clone().json();
                    if (payload.command.kind === "create-project-work-record") writeRequests++;
                    if (!lost && payload.command.kind === "create-project-work-record") {
                        const reply = await forward();
                        if (reply.status === 200) {
                            lost = payload;
                            return new Response(null, { status: 502 });
                        }
                        return reply;
                    }
                }
                return await forward();
            },
        });
        try {
            const send = <Payload>(payload: Payload) =>
                fetch(f.endpoint + "/project-store", {
                    method: "POST",
                    headers: { ...f.headers, "Content-Type": "application/json" },
                    body: JSON.stringify(payload),
                });
            const admission = await fetch(f.endpoint + "/project-store/admit", { method: "POST", headers: f.headers });
            equal(admission.status, 200);
            const first = await f.runRaw("managed-create-project-record", proxy.port);
            equal(first.code, 1, new TextDecoder().decode(first.stderr));
            if (!lost || lost.command.kind !== "create-project-work-record")
                throw new Error(
                    `Expected an owner-confirmed creation with a lost reply. ${new TextDecoder().decode(first.stderr)}`,
                );
            const { binding, command } = lost;
            const read = async () => {
                const response = await send({ binding, command: { kind: "record-catalog" } });
                equal(response.status, 200);
                const { result }: ProjectStoreReply = await response.json();
                if (!("recordResources" in result)) throw new Error("Missing canonical Work Record catalog.");
                return result.recordResources.map((record) => record.attrs.recordId);
            };
            const beforeRetry = await read();
            equal(beforeRetry.length, 1);
            const journals = new Bun.Glob("**/managed-operations/managed-operation-*.json");
            let journalPath: string | undefined;
            let journal: string | undefined;
            for await (const path of journals.scan({ cwd: f.remoteHome, absolute: true, dot: true })) {
                const text = await readFile(path, "utf8");
                if (text.includes(command.operationId)) {
                    journalPath = path;
                    journal = text;
                    break;
                }
            }
            ok(journalPath && journal);
            const beforeRejectedRetries = writeRequests;
            for (const [retained, message] of [
                [{ binding: { ...binding, ownerId: "0".repeat(64) }, command }, /operation owner changed/],
                [
                    { binding, command: { ...command, input: { ...command.input, body: "Other work" } } },
                    /operation intent changed/,
                ],
                [{ binding, command: { ...command, operationId: "bad" } }, /Invalid operation identity/],
                [
                    { binding, command: { ...command, operationId: "bad" }, acknowledged: true },
                    /Invalid operation identity/,
                ],
                [{ binding, command, acknowledged: "false" }, /Invalid managed operation journal/],
            ] as const) {
                await writeFile(journalPath, JSON.stringify(retained));
                const rejected = await f.runRaw("managed-create-project-record", proxy.port);
                equal(rejected.code, 1);
                ok(message.test(new TextDecoder().decode(rejected.stderr)));
                equal(await readFile(journalPath, "utf8"), JSON.stringify(retained));
            }
            equal(writeRequests, beforeRejectedRetries);
            await writeFile(journalPath, journal);
            const createdId = await f.run("managed-create-project-record", proxy.port);
            equal(createdId, beforeRetry[0]);
            deepEqual(await read(), beforeRetry);
            equal(
                (await send({ binding, command: { ...command, input: { ...command.input, recordId: randomUUID() } } }))
                    .status,
                400,
            );
            equal(
                (
                    await send({
                        binding,
                        command: { ...command, input: { ...command.input, body: command.input.body + "\n" } },
                    })
                ).status,
                409,
            );
            const { recordAttrs } = await import("../shared/work-records/test-fixtures/package-records.ts");
            const serialized = workRecords.documents.format(recordAttrs(), command.input.body);
            equal(
                (
                    await send({
                        binding,
                        command: {
                            ...command,
                            operationId: randomUUID(),
                            input: { ...command.input, body: serialized },
                        },
                    })
                ).status,
                400,
            );
            equal((await send({ binding: { ...binding, ownerId: "0".repeat(64) }, command })).status, 403);
            equal(
                (await send({ binding, command: { kind: "repair-owner", operationId: command.operationId } })).status,
                409,
            );
            const repairId = randomUUID();
            equal((await send({ binding, command: { kind: "repair-owner", operationId: repairId } })).status, 200);
            equal((await send({ binding, command: { ...command, operationId: repairId } })).status, 409);

            const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
            const receiptPath = join(
                workRecordFiles.forOwner(owner).layout.internal,
                "creations",
                `${command.operationId}.json`,
            );
            const receipt: { markdown: string } = JSON.parse(await readFile(receiptPath, "utf8"));
            await unlink(receiptPath);
            equal((await send({ binding, command })).status, 409);
            await writeFile(receiptPath, JSON.stringify({ ...receipt, markdown: receipt.markdown + "\nAltered." }));
            equal((await send({ binding, command })).status, 409);
            deepEqual(await read(), beforeRetry);

            const second = await f.run("managed-create-project-record", proxy.port);
            equal(second === createdId, false);
            deepEqual((await read()).sort(), [createdId, second].sort());
        } finally {
            proxy.stop(true);
            await f.cleanup();
        }
    });
});

test("managed bulk document edits publish one generation only if every Plan still matches", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        try {
            equal(await f.run("managed-edit-documents"), "verified");
        } finally {
            await f.cleanup();
        }
    });
});

test("managed pruning changes laptop records and bound execution copies while manual SSH retains execution-account records", async () => {
    const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
    const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
    await withProcessGlobalTestLock(async () => {
        const f = await composedRemoteFixture();
        try {
            await f.run("manual-prune-seed");
            const admission = await fetch(f.endpoint + "/project-store/admit", { method: "POST", headers: f.headers });
            equal(admission.status, 200);
            const binding: import("@runwield/plans/project-store-wire").ProjectStoreBinding = await admission.json();
            const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
            const cwd = projects.home.storeLocation(owner);

            const { restoreWorkRecordDocument, listWorkRecords } = await import("@runwield/plans/work-record-store");
            const { recordAttrs, recordBody } = await import("../shared/work-records/test-fixtures/package-records.ts");
            const { retainWorkRecordLocation, workRecordDigest } = await import("@runwield/plans/work-record-store");
            const copy = join(f.root, "delivered-record.md");
            await projects.home.withOwner(owner, () =>
                readLocalHomeStore(
                    cwd,
                    async () => {
                        const record = await restoreWorkRecordDocument(cwd, recordAttrs(), recordBody);
                        await writeFile(copy, record.markdown);
                        await retainWorkRecordLocation(record.attrs.recordId, {
                            kind: "copy",
                            sourcePath: copy,
                            repositoryPath: "delivered-record.md",
                            repositoryId: binding.repositoryId,
                            digest: workRecordDigest(record.markdown),
                        });
                    },
                    () => {
                        throw new Error("Missing laptop store.");
                    },
                ),
            );
            const localRoot = await mkdtemp(join(tmpdir(), "laptop-prune-decoy-"));
            const decoy = join(localRoot, "delivered-record.md");
            const pendingBytes = await readFile(copy);
            await writeFile(decoy, pendingBytes);
            const executionCopy = join(f.root, "parked-execution-copy.md");
            let observed = false;
            const proxy = Bun.serve({
                port: 0,
                hostname: "127.0.0.1",
                async fetch(request) {
                    const path = new URL(request.url).pathname;
                    const forward = () => fetch(new Request(new URL(path, f.endpoint), request));
                    if (
                        path !== "/project-store" ||
                        (await request.clone().json()).command?.kind !== "confirm-retention"
                    )
                        return await forward();
                    // Both hosts name the same absolute path. Give each request its own file at that path.
                    await rename(copy, executionCopy);
                    await rename(decoy, copy);
                    try {
                        const response = await forward();
                        deepEqual(await readFile(copy), pendingBytes);
                        observed = response.ok;
                        return response;
                    } finally {
                        await rename(copy, decoy);
                        await rename(executionCopy, copy);
                    }
                },
            });
            let result: string;
            try {
                result = await f.run("managed-prune", proxy.port);
                equal(observed, true);
                deepEqual(await readFile(decoy), pendingBytes);
            } finally {
                proxy.stop(true);
                await rm(localRoot, { recursive: true, force: true });
            }

            equal(result.includes("Pruned 1 Work Record"), true, result);
            await rejects(readFile(copy), { code: "ENOENT" });
            await projects.home.withOwner(owner, async () => equal((await listWorkRecords(cwd)).length, 0));
            deepEqual(JSON.parse(await f.run("manual-prune-list")), ["aaaa1111-1111-4111-8111-111111111111"]);
        } finally {
            await f.cleanup();
        }
    });
});

test("a retained publication pins its declared predecessor before the Recorder writes output", async () => {
    const f = await packageFixture();
    try {
        const { create } = await import("../shared/testing/plan-package-fixture.ts");
        const { capturePlanPackageInput, retainPlanPackagePublication } =
            await import("@runwield/plans/package-storage");
        const { localConfirmRetention, localRetentionPreview } = await import("./retention.ts");
        const { recordAttrs, recordBody } = await import("../shared/work-records/test-fixtures/package-records.ts");
        const { restoreWorkRecordDocument } = await import("@runwield/plans/work-record-store");
        const predecessor = await withWorkRecordOwner(f.root, f.identity, () =>
            restoreWorkRecordDocument(f.root, recordAttrs({ provenance: { sourcePlans: ["other-plan"] } }), recordBody),
        );
        const plan = await create(f.identity, {
            definition: {
                classification: "PLANNED_CHANGE",
                status: "verified",
                supersedes: [predecessor.attrs.recordId.toUpperCase()],
            },
        });
        const planId = plan.metadata.planId;
        const attemptId = randomUUID();
        const member = {
            metadata: plan.metadata,
            controller: {},
            input: await capturePlanPackageInput(f.identity, planId),
        };
        const source = await retainPlanPackagePublication(f.identity, {
            planId,
            attemptId,
            validatedCommit: "abc123",
            targetBranch: "main",
            planCopies: false,
            copies: [],
            members: [member],
        });
        const immediate = { retentionDays: 0, keepLast: 0 };
        const policy = { plans: immediate, records: immediate };
        const [approved] = (await localRetentionPreview(f.root, () => Promise.resolve({ policy, pending: [] }))).records
            .due;
        const pending = () => Promise.resolve({ policy, pending: [{ planId, attemptId, source }] });
        deepEqual((await localRetentionPreview(f.root, pending)).records.due, []);
        equal((await localConfirmRetention(f.root, "records", approved.token, pending)).deleted, false);
    } finally {
        await f.cleanup();
    }
});

test(
    "prune retry resumes detached copies and preserves each saved version",
    { skip: process.platform === "win32" },
    async () => {
        const f = await packageFixture();
        try {
            const fs = await import("node:fs/promises");
            const { checkedProjectRuntimeLayout } = await import("@runwield/project-runtime/layout");
            const { restoreWorkRecordDocument } = await import("@runwield/plans/work-record-store");
            const { retainWorkRecordLocation } = await import("@runwield/plans/work-record-store");
            const { recordAttrs, recordBody } = await import("../shared/work-records/test-fixtures/package-records.ts");
            const { createWorkRecordMnemotecaFixture } =
                await import("../shared/work-records/test-fixtures/mnemoteca-port.ts");
            const { setCustomSetting } = await import("../shared/settings.ts");
            const { previewRecordRetention, confirmRetention } = await import("./index.ts");
            const { localConfirmRetention } = await import("./retention.ts");
            await setCustomSetting("workRecords", { retentionDays: 0, retentionKeepLast: 0 }, "project", f.root);
            const port = createWorkRecordMnemotecaFixture();
            const runtime = await checkedProjectRuntimeLayout(f.root);
            const directory = join(runtime.selected.internalRoot, "prune-copies");
            await fs.mkdir(directory, { recursive: true });
            const identityOf = async (path: string) => {
                const stat = await fs.stat(path, { bigint: true });
                return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
            };
            for (const scenario of ["approved", "edited", "two-saves", "moved-directory"] as const) {
                const filename = scenario + "/copy.md";
                const parent = join(f.root, scenario);
                await fs.mkdir(parent);
                const path = join(f.root, filename);
                const digest = await withWorkRecordOwner(f.root, f.identity, async () => {
                    const record = await restoreWorkRecordDocument(f.root, recordAttrs(), recordBody);
                    await fs.writeFile(path, record.markdown);
                    const digest = hash(record.markdown);
                    await retainWorkRecordLocation(record.attrs.recordId, {
                        kind: "copy",
                        sourcePath: path,
                        repositoryPath: filename,
                        repositoryId: f.identity.repositoryId,
                        digest,
                    });
                    return digest;
                });
                const [{ token }] = (await previewRecordRetention(f.root)).due;
                equal((await localConfirmRetention(f.root, "records", token, undefined, port)).deleted, true);
                const stageId = randomUUID();
                const stageName = "RunWield recovered copy " + stageId + ".md";
                const staged = join(parent, stageName);
                const journalKey = hash(JSON.stringify([f.identity.checkoutId, "records", token, filename, digest]));
                const journalPath = join(directory, journalKey + ".json");
                await fs.writeFile(
                    journalPath,
                    JSON.stringify({
                        path,
                        digest,
                        stageId,
                        parent: await identityOf(parent),
                        original: await identityOf(path),
                        settled: false,
                    }),
                );
                if (scenario !== "approved") {
                    const editor = join(f.root, "editor.tmp");
                    await fs.writeFile(editor, "First editor save.");
                    await fs.rename(editor, path);
                }
                await fs.rename(path, staged);
                if (scenario === "edited" && process.getuid?.() !== 0) {
                    await fs.chmod(parent, 0o555);
                    try {
                        await rejects(confirmRetention(f.root, "records", token, port), /Could not restore/);
                        equal(await fs.readFile(staged, "utf8"), "First editor save.");
                    } finally {
                        await fs.chmod(parent, 0o755);
                    }
                }
                if (scenario === "moved-directory") await fs.rename(parent, join(f.root, "relocated"));
                if (scenario === "two-saves") await fs.writeFile(path, "Second editor save.");
                await confirmRetention(f.root, "records", token, port);
                if (scenario !== "two-saves") await rejects(fs.stat(staged), { code: "ENOENT" });
                if (scenario === "approved") await rejects(fs.stat(path), { code: "ENOENT" });
                else if (scenario === "edited") equal(await fs.readFile(path, "utf8"), "First editor save.");
                else if (scenario === "moved-directory")
                    equal(await fs.readFile(join(f.root, "relocated", stageName), "utf8"), "First editor save.");
                else {
                    equal(await fs.readFile(path, "utf8"), "Second editor save.");
                    equal(await fs.readFile(staged, "utf8"), "First editor save.");
                }
                equal(JSON.parse(await fs.readFile(journalPath, "utf8")).settled, true);
            }
        } finally {
            await f.cleanup();
        }
    },
);

for (const lostAt of ["owner reply", "Plan Server reply"] as const)
    test(`managed CLI push retry after a lost ${lostAt} keeps the original Plan when its name is reused`, async () => {
        const { withProcessGlobalTestLock } = await import("../testing/process-global-lock.ts");
        const { composedRemoteFixture } = await import("../shared/remote/composed-store-fixture.ts");
        const { readPlanPackage, renamePlanPackage } = await import("@runwield/plans/package-storage");
        let lostAppend = false;
        await withProcessGlobalTestLock(() =>
            withCollaborationServer(
                async ({ adapter, serverUrl }) => {
                    const fixture = await composedRemoteFixture();
                    const accepted: ProjectStoreRequest["command"][] = [];
                    const proxy = observeOwnerResponse(fixture.endpoint, (_kind, response, _id, { command }) => {
                        if (command.kind === "collaboration" && command.intent.action === "push" && response.ok) {
                            accepted.push(command);
                            if (lostAt === "owner reply" && accepted.length === 1)
                                return new Response(null, { status: 503 });
                        }
                        return response;
                    });
                    try {
                        const planId = await fixture.run("managed-author");
                        const { binding, client } = await connectAuthoringOwner(fixture);
                        const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
                        const share = async (planId: string): Promise<SharedPlan> =>
                            JSON.parse(
                                await fixture.run("managed-share-desktop", undefined, {
                                    planId,
                                    planServer: serverUrl,
                                }),
                            );
                        const original = await share(planId);
                        const saved = await readPlanPackage(owner, { planId });
                        ok(saved.kind === "loaded");
                        await writeFile(join(saved.path, "context.md"), "# Original Plan edit\n");

                        const options = { planServer: serverUrl };
                        const lost = await fixture.runRaw("managed-push", proxy.port, options);
                        equal(lost.code, 1);
                        equal(accepted.length, lostAt === "owner reply" ? 1 : 0);
                        equal(adapter.getSharedSpace(original.spaceId).latestRevision, 2);
                        const committed = await readPlanPackage(owner, { planId });
                        ok(committed.kind === "loaded");
                        await renamePlanPackage(owner, planId, committed.metadata.revision, "renamed-after-push");

                        const { planId: replacementId } = completedAuthoring(
                            await client.execute({
                                kind: "create-plan",
                                operationId: randomUUID(),
                                input: { planName: "repeatable", contextMarkdown: "# Replacement Plan\n" },
                            }),
                        );
                        const replacement = await share(replacementId);
                        const replacementPackage = await readPlanPackage(owner, { planId: replacementId });
                        ok(replacementPackage.kind === "loaded");
                        await writeFile(join(replacementPackage.path, "context.md"), "# Replacement Plan edit\n");
                        const replacementBeforeRetry = await readPlanPackage(owner, { planId: replacementId });
                        const assertRetryPreservedPlans = async () => {
                            equal(adapter.getSharedSpace(original.spaceId).latestRevision, 2);
                            equal(adapter.getSharedSpace(replacement.spaceId).latestRevision, 1);
                            deepEqual(await readPlanPackage(owner, { planId: replacementId }), replacementBeforeRetry);
                        };

                        if (lostAt === "owner reply") {
                            const cli = await fixture.run("managed-push", proxy.port, options);
                            ok(cli.includes("revision 2"));
                            ok(original.links && cli.includes(original.links.reviewerUrl));
                            deepEqual(accepted, [accepted[0], accepted[0]]);
                            await assertRetryPreservedPlans();
                        } else {
                            for (let attempt = 0; attempt < 2; attempt++) {
                                const ambiguous = await fixture.runRaw("managed-push", proxy.port, options);
                                const diagnostic = new TextDecoder().decode(ambiguous.stderr);
                                equal(ambiguous.code, 1, diagnostic);
                                ok(diagnostic.includes("may have published"), diagnostic);
                                equal(accepted.length, 0);
                                await assertRetryPreservedPlans();
                            }
                        }
                        if (lostAt === "Plan Server reply") {
                            const pushed: PushedPlanRevision = JSON.parse(
                                await fixture.run("managed-push-desktop", proxy.port, { planId: replacementId }),
                            );
                            equal(pushed.planId, replacementId);
                            equal(pushed.revision, 2);
                            equal(adapter.getSharedSpace(original.spaceId).latestRevision, 2);
                        }
                    } finally {
                        proxy.stop(true);
                        await fixture.cleanup();
                    }
                },
                async (request, serve) => {
                    const response = await serve(request);
                    if (
                        lostAt === "Plan Server reply" &&
                        !lostAppend &&
                        response.ok &&
                        request.method === "POST" &&
                        new URL(request.url).pathname.endsWith("/revisions")
                    ) {
                        lostAppend = true;
                        return new Response(null, { status: 503 });
                    }
                    return response;
                },
            ),
        );
    });
