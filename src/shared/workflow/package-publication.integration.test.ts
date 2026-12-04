import process from "node:process";
import { runWorkRecordsCommand } from "../../cmd/wr/index.ts";
import { withProcessGlobalTestLock } from "../../testing/process-global-lock.ts";
import { getCwd } from "../../constants.ts";
import { applyWorkRecordSupersession } from "@runwield/plans/work-record-supersession";
import { inspectWorkRecordIndex } from "@runwield/plans/testing/work-record-index";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";
import { connectOwner } from "../remote/authenticated-plan-store-fixture.ts";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { readPublishedDeliverySources } from "@runwield/plans/published-sources";
import { listWorkRecords, restoreWorkRecordDocument } from "@runwield/plans/work-record-store";
import { retryWorkRecordForPlan } from "../work-records/auto-generation.ts";
import { createWorkRecordMnemotecaFixture } from "../work-records/test-fixtures/mnemoteca-port.ts";
import { recordPlanEvent, seedPlanState } from "../testing/plan-state-fixture.ts";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { listFixturePlanHistory, readFixtureMilestone } from "../testing/plan-query-fixture.ts";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { packageFixture, create, read } from "../testing/plan-package-fixture.ts";
import { loadPackageWorkflowPlan } from "@runwield/plans/lifecycle-metadata";
import { withPackageWorkflow } from "@runwield/plans/project-workflow-access";

import { createExecutionStartPorts, startActiveExecutionWorkflow } from "./execution-start.ts";
import { runValidationAttempt } from "./validation-supervisor.ts";
import { setExactProjectCustomSetting } from "../settings.ts";
import { git } from "../git-test-fixture.ts";
import { inspectWorktreeRegistry } from "@runwield/project-runtime/test-fixtures";
import { coverage } from "./testing/validation-host-fixture.ts";
import type { ValidationHostResume } from "@runwield/workflow/host-contract";
import { readPlanPackage, readPlanPackagePublication } from "@runwield/plans/package-storage";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { ensureRunWieldOwnedGitignoreBlock } from "@runwield/project-runtime/owned-paths";
import { publicationFixture } from "./testing/package-publication-fixture.ts";

for (const remote of [false, true])
    for (const plans of [false, true]) {
        test(`real package validation publishes ${remote ? "remote" : "local"} with Plan copies ${plans}`, async () => {
            const f = await packageFixture();
            const remotePath = `${f.root}-remote.git`;
            let execution = "";
            try {
                setExactProjectCustomSetting("verification_command", "test -f result.txt", f.root);
                setExactProjectCustomSetting("codereview", "none", f.root);
                await git(f.root, ["add", ".wld/settings.json"]);
                await git(f.root, ["commit", "-m", "verification"]);
                if (remote) {
                    await git(f.root, ["clone", "--bare", f.root, remotePath]);
                    await git(f.root, ["remote", "add", "origin", remotePath]);
                    await git(f.root, ["config", "branch.main.remote", "origin"]);
                    await git(f.root, ["config", "branch.main.merge", "refs/heads/main"]);
                }
                const p = await create(f.identity, {
                    definition: {
                        classification: "PLANNED_CHANGE",
                        status: "draft",
                        executionAgent: "engineer",
                        collaborationRecommendation: "autonomous",
                        targetBranch: "main",
                    },
                });
                await withPackageWorkflow(
                    f.root,
                    { identity: f.identity, planId: p.metadata.planId, expectedRevision: 1, deliveryCopies: { plans } },
                    async () => {
                        await recordPlanEvent({
                            cwd: f.root,
                            planName: "one",
                            event: "review_approved",
                            currentStatus: "draft",
                        });
                        await recordPlanEvent({
                            cwd: f.root,
                            planName: "one",
                            event: "readiness_passed",
                            currentStatus: "approved",
                        });
                        const workflow = await startActiveExecutionWorkflow({
                            cwd: f.root,
                            planName: "one",
                            currentStatus: "ready_for_work",
                            triageMeta: (await loadPackageWorkflowPlan("one")).attrs,
                            ports: createExecutionStartPorts(),
                        });
                        execution = workflow.executionCwd!;
                        await fs.writeFile(join(execution, "result.txt"), "delivered implementation\n");
                        const planWorkflow = await openCheckoutWorkflow({
                            cwd: f.root,
                            planName: "one",
                            planId: p.metadata.planId,
                        });
                        const attempt = await planWorkflow.resumeAttempt({
                            attemptId: workflow.packageAttemptId || workflow.worktreeId,
                        });
                        await attempt.acceptCompletion({});
                        await rejects(fs.access(join(execution, "docs/plans")));
                        let resume: ValidationHostResume | undefined;
                        let reviews = 0;
                        for (let turn = 0; turn < 8; turn++) {
                            const result = await runValidationAttempt({
                                projectRoot: f.root,
                                planName: "one",
                                runtime: { kind: "host" },
                                hostResume: resume,
                            });
                            if (result.kind === "verified") break;
                            ok(result.kind === "host_request", JSON.stringify(result));
                            const request = result.hostRequest;
                            if (request?.kind === "recorder") {
                                resume = {
                                    kind: "recorder",
                                    identity: request.identity,
                                    sections: JSON.stringify({
                                        title: "Published package",
                                        summary: "Delivered verified implementation.",
                                    }),
                                };
                                continue;
                            }
                            ok(request?.kind === "reviewer", JSON.stringify(request));
                            reviews++;
                            resume = {
                                kind: "reviewer",
                                identity: request.identity,
                                outcome: { approved: true },
                                coverage: coverage(request),
                            };
                        }
                        ok(
                            reviews >= 1,
                            `review count ${reviews}; ${JSON.stringify((await read(f.identity)).metadata)}`,
                        );
                        const settled = await read(f.identity);
                        equal(settled.metadata.definition.status, "verified");
                        equal(settled.metadata.workflow?.attempt, undefined);
                        ok(settled.metadata.workflow?.delivery);
                        equal((await inspectWorktreeRegistry(f.root)).entries.length, 0);
                        const receipt = settled.metadata.workflow.delivery;
                        const progress = await attempt.readProgress({ confirmDelivery: true });
                        equal(progress.attemptId, receipt.source.attemptId);
                        equal(progress.publication, "confirmed");
                        equal(progress.confirmedDelivery?.completionMode, "publication");
                        const reopened = await planWorkflow.resumeAttempt({ attemptId: receipt.source.attemptId });
                        equal((await reopened.readProgress()).attemptId, receipt.source.attemptId);
                        const manifest = await readPlanPackagePublication(f.identity, receipt.source);
                        equal(manifest.planCopies, plans);
                        const target = remote ? remotePath : f.root;
                        equal(await git(target, ["show", "main:result.txt"]), "delivered implementation");
                        const paths = await git(target, ["ls-tree", "-r", "--name-only", "main"]);
                        equal(paths.includes("docs/plans/one/context.md"), plans);
                        equal(paths.includes("plan.wld.json"), false);
                        equal(await fs.readFile(join(p.path, "context.md"), "utf8"), "# A Plan\n\nProse — 世界\n");
                        const delivered = (await listFixturePlanHistory(f.root, "one")).milestones.filter(
                            (entry) => entry.milestone === "delivered",
                        );
                        equal(delivered.length, 1);
                        equal(
                            (await readFixtureMilestone(f.root, "one", delivered[0].version))["context.md"],
                            "# A Plan\n\nProse — 世界\n",
                        );
                        const legacyBefore = await fs
                            .readFile(join(f.root, "docs/plans/one.md"), "utf8")
                            .catch(() => null);
                        equal(legacyBefore, null, `Unexpected checkout Plan before Recorder: ${legacyBefore}`);
                        const source = await checkoutWorkRecords.preparePublishedSource(f.root, "one");
                        equal(source?.attrs.status, "verified");
                        equal(source?.body, "# A Plan\n\nProse — 世界\n");
                        await rejects(fs.access(join(f.root, "docs/plans/one.md")));
                    },
                );
            } finally {
                if (execution) await git(f.root, ["worktree", "remove", "--force", execution]).catch(() => {});
                await fs.rm(remotePath, { recursive: true, force: true });
                await f.cleanup();
            }
        });
    }

async function finishInPlaceValidation(root: string, failRecording: boolean, planName = "one") {
    let result = await runValidationAttempt({ projectRoot: root, planName, runtime: { kind: "host" } });
    for (let report = 0; report < (failRecording ? 2 : 1); report++) {
        if (result.kind !== "host_request" || result.hostRequest?.kind !== "recorder") break;
        result = await runValidationAttempt({
            projectRoot: root,
            planName,
            runtime: { kind: "host" },
            hostResume: {
                kind: "recorder",
                identity: result.hostRequest.identity,
                sections: failRecording
                    ? "{}"
                    : JSON.stringify({
                          title: "In-place outcome",
                          summary: "Completed explicit non-Git work.",
                      }),
            },
        });
    }
    equal(result.kind, "verified", JSON.stringify(result));
}

async function verifyIndexRepairAndSupersession(root: string) {
    const [record] = await listWorkRecords(root);
    const recordId = record.attrs.recordId;
    const successorId = crypto.randomUUID();
    const successor = {
        kind: "work_record" as const,
        recordId: successorId,
        status: "approved" as const,
        scope: "quick_fix" as const,
        origin: "external" as const,
        completionMode: "verified" as const,
        createdAt: "2026-07-14T00:00:00.000Z",
    };
    await restoreWorkRecordDocument(root, successor, "# Replacement\n\n## Summary\n\nSupersedes the delivered record.");
    const indexOptions = { mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT };
    equal(await workRecordIndex.prune(root, recordId, indexOptions), undefined);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const repair = checkoutWorkRecords.settleInPlace(root, "one", {
        async run(args, options) {
            if (args[0] === "add" && args.includes(`work-record:${recordId}`)) {
                entered.resolve();
                await release.promise;
            }
            return await SYSTEM_WORK_RECORD_MNEMOTECA_PORT.run(args, options);
        },
    });
    await Promise.race([entered.promise, repair]);
    let writerFinished = false;
    const writer = applyWorkRecordSupersession(root, {
        successorRecordId: successorId,
        predecessorRecordIds: [recordId],
        mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
    }).finally(() => {
        writerFinished = true;
    });
    try {
        await Bun.sleep(100);
        equal(writerFinished, false);
        equal((await listWorkRecords(root)).find((item) => item.attrs.recordId === recordId)?.attrs.status, "approved");
    } finally {
        release.resolve();
        const [, superseded] = await Promise.all([repair, writer]);
        equal(superseded.indexWarning, undefined);
    }
    const exportPath = join(root, "record-index.jsonl");
    await inspectWorkRecordIndex.exportTo(root, exportPath, indexOptions);
    const indexed = (await fs.readFile(exportPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => {
            const entry: { metadata?: string } = JSON.parse(line);
            const metadata: { tags?: string[] } = entry.metadata ? JSON.parse(entry.metadata) : {};
            return metadata.tags ?? [];
        })
        .filter((tags) => tags.includes(`work-record:${recordId}`));
    equal(indexed.length, 1);
    deepEqual(indexed[0].filter((tag) => tag.startsWith("status:") || tag.startsWith("superseded:")).sort(), [
        "status:superseded",
        "superseded:true",
    ]);
    equal((await listWorkRecords(root)).find((item) => item.attrs.recordId === recordId)?.attrs.status, "superseded");
}

for (const [child, failRecording, historical] of [
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [true, true, false],
    [false, false, true],
]) {
    test(`non-Git package validation retains in-place proof (Sequence child: ${child}, Recorder fails: ${failRecording}, historical: ${historical})`, async () => {
        const { tmpdir } = await import("node:os");

        const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "package-in-place-")));
        try {
            const admitted = await projects.checkout.admit(root);
            ok(admitted.kind === "existing");
            const identity = admitted.identity;
            workflowExecutionPreferences.rememberNonGitConsent(root, "featurePlan");
            setExactProjectCustomSetting("verification_command", "test -f result.txt", root);
            setExactProjectCustomSetting("codereview", "none", root);
            if (child)
                await create(identity, {
                    planId: "parent",
                    name: "parent",
                    definition: { classification: "PROJECT", type: "sequence", status: "ready_for_work" },
                });
            const p = await create(identity, {
                ...(child ? { parentPlanId: "parent" } : {}),
                definition: {
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                },
            });
            await withPackageWorkflow(root, { identity, planId: p.metadata.planId, expectedRevision: 1 }, async () => {
                await recordPlanEvent({ cwd: root, planName: "one", event: "review_approved", currentStatus: "draft" });
                await recordPlanEvent({
                    cwd: root,
                    planName: "one",
                    event: "readiness_passed",
                    currentStatus: "approved",
                });
                const workflow = await startActiveExecutionWorkflow({
                    cwd: root,
                    planName: "one",
                    currentStatus: "ready_for_work",
                    triageMeta: (await loadPackageWorkflowPlan("one")).attrs,
                    ports: createExecutionStartPorts(),
                });
                equal(workflow.executionMode, "non_git_in_place");
                await fs.writeFile(join(root, "result.txt"), "in-place work\n");
                const planWorkflow = await openCheckoutWorkflow({
                    cwd: root,
                    planName: "one",
                    planId: p.metadata.planId,
                });
                const attempt = await planWorkflow.resumeAttempt({ attemptId: workflow.packageAttemptId });
                await attempt.acceptCompletion({});
                // This released package already had a recording seal when the host stopped.
                if (historical) {
                    await recordPlanEvent({
                        cwd: root,
                        planName: "one",
                        event: "mechanical_validation_passed",
                        currentStatus: "implemented",
                    });
                    await recordPlanEvent({
                        cwd: root,
                        planName: "one",
                        event: "semantic_review_passed",
                        currentStatus: "implemented",
                    });
                    const attemptId = workflow.packageAttemptId!;
                    const old = await checkoutPlanPublication.seal("one", attemptId, "", "", true, {
                        plans: false,
                        workRecords: false,
                        autoGenerateRecords: false,
                    });
                    const stored = await read(identity);
                    deepEqual(stored.metadata.workflow?.recordingPreparation, old);
                    equal(Object.hasOwn(stored.metadata.workflow!, "publicationPolicy"), false);
                    await workflowExecutionPreferences.update(root, "project", {
                        key: "autoGenerateWorkRecords",
                        enabled: true,
                    });
                }
                if (historical) {
                    const result = await runValidationAttempt({
                        projectRoot: root,
                        planName: "one",
                        runtime: { kind: "host" },
                    });
                    equal(result.kind, "verified", "The saved policy suppresses the Recorder.");
                } else await finishInPlaceValidation(root, failRecording);
                const settled = await read(identity);
                equal(settled.metadata.workflow?.delivery?.mode, "non_git_in_place");
                equal(settled.metadata.workflow?.delivery?.publishedCommit, "");
                equal(settled.metadata.definition.status, "verified");
                if (historical) {
                    const delivery = settled.metadata.workflow?.delivery?.source;
                    ok(delivery);
                    equal((await readPlanPackagePublication(identity, delivery)).autoGenerateRecords, false);
                    equal(Object.hasOwn(settled.metadata.workflow!, "publicationPolicy"), false);
                    const replay = await checkoutPlanPublication.prepareInPlace("one", {
                        plans: true,
                        workRecords: true,
                        autoGenerateRecords: true,
                    });
                    deepEqual(replay, { recordingPending: false });
                    deepEqual((await read(identity)).metadata, settled.metadata);

                    const other = await create(identity, { planId: "another-plan", name: "another" });
                    const owner = await projects.home.register({
                        projectId: identity.projectId,
                        repositoryId: identity.repositoryId,
                        displayName: "Non-Git publication replay",
                    });
                    const { client, close } = await connectOwner(owner);
                    try {
                        const revision = async (planId: string) => {
                            const { result } = await client.execute({ kind: "read", planId, resource: "context.md" });
                            ok("revision" in result && result.revision);
                            return result.revision;
                        };
                        const planId = p.metadata.planId;
                        const expectedRevision = await revision(planId);
                        const attemptId = delivery.attemptId;
                        equal(settled.metadata.workflow?.attempt, undefined);
                        const policy = { plans: true, workRecords: true, autoGenerateRecords: true };
                        const metadataPath = join(settled.path, "plan.wld.json");
                        const artifacts = join(
                            owner.executionAccountHome,
                            ".wld",
                            "projects",
                            owner.projectId,
                            "internal",
                            "plan-packages",
                            "publications",
                        );
                        const metadata = await fs.readFile(metadataPath);
                        const files = (await fs.readdir(artifacts)).sort();
                        const manifests = await Promise.all(files.map((file) => fs.readFile(join(artifacts, file))));
                        const records = await listWorkRecords(root);
                        equal(records.length, 0);
                        await client.execute({
                            kind: "freeze-publication-policy",
                            operationId: crypto.randomUUID(),
                            planId,
                            expectedRevision,
                            attemptId,
                            policy,
                        });
                        const seal = {
                            kind: "seal-publication" as const,
                            expectedRevision,
                            planId,
                            attemptId,
                            validatedCommit: "",
                            targetBranch: "",
                        };
                        for (const request of [seal, { ...seal, preparation: true, publicationPolicy: policy }]) {
                            const { result } = await client.execute({ ...request, operationId: crypto.randomUUID() });
                            ok("snapshotId" in result);
                            equal(result.snapshotId, delivery.inputId);
                            equal(result.snapshotDigest, delivery.digest);
                            equal(result.attemptId, attemptId);
                            equal(result.revision, expectedRevision);
                        }
                        await rejects(
                            client.execute({ ...seal, targetBranch: "main", operationId: crypto.randomUUID() }),
                            /Invalid publication input/,
                        );
                        for (const request of [
                            { ...seal, attemptId: crypto.randomUUID() },
                            {
                                ...seal,
                                planId: other.metadata.planId,
                                expectedRevision: await revision(other.metadata.planId),
                            },
                            { ...seal, validatedCommit: "a".repeat(40) },
                            { ...seal, validatedCommit: "a".repeat(40), targetBranch: "main" },
                        ]) {
                            const operationId = crypto.randomUUID();
                            await rejects(client.execute({ ...request, operationId }), { status: 409 });
                            const { result } = await client.execute({
                                kind: "reconcile",
                                planId: request.planId,
                                operationId,
                            });
                            deepEqual(result, { operationId, status: "unstarted" });
                        }
                        deepEqual(await fs.readFile(metadataPath), metadata);
                        deepEqual((await fs.readdir(artifacts)).sort(), files);
                        deepEqual(
                            await Promise.all(files.map((file) => fs.readFile(join(artifacts, file)))),
                            manifests,
                        );
                        deepEqual(await listWorkRecords(root), records);
                    } finally {
                        await close();
                    }
                }
                ok(workflow.packageAttemptId);
                equal((await attempt.readProgress()).attemptId, workflow.packageAttemptId);
                const reopened = await planWorkflow.resumeAttempt({ attemptId: workflow.packageAttemptId });
                equal((await reopened.readProgress()).status, "verified");
                if (failRecording) {
                    const reference = settled.metadata.workflow?.delivery?.source;
                    ok(reference);
                    const source = () =>
                        readPublishedDeliverySources(root, {
                            phase: "publication_verified",
                            packageInput: reference,
                            planName: "one",
                            planId: p.metadata.planId,
                        });
                    equal((await source()).workRecordOwner?.attrs.workRecord?.status, "failed");
                    const retried = await retryWorkRecordForPlan({
                        cwd: root,
                        planName: "one",
                        mnemotecaPort: createWorkRecordMnemotecaFixture(),
                        runRecorderStep: () =>
                            Promise.resolve({
                                title: "Recovered non-Git record",
                                summary: "Recorded again using the confirmed delivery.",
                            }),
                    });
                    equal(retried.status, "generated", JSON.stringify(retried));
                    const replayed = await reopened.advanceHostValidation();
                    equal(replayed.kind, "verified");
                    if (replayed.kind === "verified") equal(replayed.workRecord?.recordId, retried.recordId);
                    equal((await source()).workRecordOwner?.attrs.workRecord?.status, "failed");
                    equal((await listWorkRecords(root))[0].attrs.recordId, retried.recordId);
                    if (child) {
                        const other = await create(identity, {
                            planId: "second-child",
                            name: "second",
                            parentPlanId: "parent",
                            definition: {
                                classification: "PLANNED_CHANGE",
                                status: "draft",
                                executionAgent: "engineer",
                                collaborationRecommendation: "autonomous",
                            },
                        });
                        await withPackageWorkflow(
                            root,
                            { identity, planId: other.metadata.planId, expectedRevision: 1 },
                            async () => {
                                for (const [event, currentStatus] of [
                                    ["review_approved", "draft"],
                                    ["readiness_passed", "approved"],
                                ] as const) {
                                    await recordPlanEvent({ cwd: root, planName: "second", event, currentStatus });
                                }
                                const secondWorkflow = await openCheckoutWorkflow({
                                    cwd: root,
                                    planName: "second",
                                    planId: other.metadata.planId,
                                });
                                const second = await secondWorkflow.startOrResume({ executionCheckout: root });
                                await second.acceptCompletion({ executionReport: "Another child completed." });
                                await finishInPlaceValidation(root, false, "second");
                            },
                        );
                        const parent = await readPlanPackage(identity, { planId: "parent" });
                        ok(parent.kind === "loaded");
                        const newerRecordId = parent.metadata.workflow?.workRecord?.recordId;
                        ok(newerRecordId && newerRecordId !== retried.recordId);
                        const indexOptions = { mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT };
                        equal(await workRecordIndex.prune(root, newerRecordId, indexOptions), undefined);
                        const old = await reopened.advanceHostValidation();
                        equal(old.kind, "verified");
                        if (old.kind === "verified") {
                            equal(old.workRecord?.status, "failed");
                            equal(old.workRecord?.recordId, undefined);
                        }
                        equal((await inspectWorkRecordIndex.documentIds(root, newerRecordId, indexOptions)).length, 0);
                        equal(
                            (await checkoutWorkRecords.inspectPublishedSource(root, "one"))?.kind,
                            "conflicting-record",
                        );
                        await rejects(
                            checkoutWorkRecords.preparePublishedSource(root, "one"),
                            /links a different Work Record/,
                        );
                    }
                }
                if (!child && !failRecording && !historical) {
                    await verifyIndexRepairAndSupersession(root);
                    await recordPlanEvent({
                        cwd: root,
                        planName: "one",
                        event: "review_reopened",
                        currentStatus: "verified",
                    });
                    await recordPlanEvent({
                        cwd: root,
                        planName: "one",
                        event: "review_approved",
                        currentStatus: "draft",
                    });
                    await recordPlanEvent({
                        cwd: root,
                        planName: "one",
                        event: "readiness_passed",
                        currentStatus: "approved",
                    });
                    const second = await planWorkflow.startOrResume({ executionCheckout: root });
                    ok(second.state.packageAttemptId);
                    ok(second.state.packageAttemptId !== workflow.packageAttemptId);
                    await second.acceptCompletion({ executionReport: "Second non-Git implementation." });
                    await finishInPlaceValidation(root, false);
                    const delivered = await read(identity);
                    equal(delivered.metadata.workflow?.attempt, undefined);
                    equal(delivered.metadata.workflow?.delivery?.source.attemptId, second.state.packageAttemptId);
                    const receipt = delivered.metadata.workflow?.delivery?.source;
                    ok(receipt);
                    const { workRecordOwner } = await readPublishedDeliverySources(root, {
                        phase: "publication_verified",
                        packageInput: receipt,
                        planName: "one",
                        planId: p.metadata.planId,
                    });
                    const recordId = workRecordOwner?.attrs.workRecord?.recordId;
                    ok(recordId);
                    const indexOptions = { mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT };
                    equal(await workRecordIndex.prune(root, recordId, indexOptions), undefined);
                    await rejects(attempt.advanceHostValidation(), /recorded in-place attempt changed/i);
                    equal((await inspectWorkRecordIndex.documentIds(root, recordId, indexOptions)).length, 0);
                    const advanced = await second.advanceHostValidation();
                    equal(advanced.kind, "verified");
                    if (advanced.kind === "verified") equal(advanced.workRecord?.recordId, recordId);
                    equal((await inspectWorkRecordIndex.documentIds(root, recordId, indexOptions)).length, 1);
                }
                if (child) {
                    const parent = await readPlanPackage(identity, { planId: "parent" });
                    ok(parent.kind === "loaded");
                    equal(parent.metadata.definition.status, "verified");
                    if (!failRecording)
                        equal((await checkoutWorkRecords.preparePublishedSource(root, "one"))?.planId, "parent");
                }
                await rejects(fs.access(join(root, "docs/plans/one.md")));
            });
            const passive = await checkoutWorkRecords.settleInPlace(root, "one", createWorkRecordMnemotecaFixture(), {
                expectedPlanId: p.metadata.planId,
            });
            equal(passive?.status, historical ? undefined : child && failRecording ? "failed" : "generated");
            if (child && failRecording) {
                const parent = await readPlanPackage(identity, { planId: "parent" });
                const other = await readPlanPackage(identity, { planId: "second-child" });
                ok(parent.kind === "loaded" && other.kind === "loaded");
                const newerId = parent.metadata.workflow?.workRecord?.recordId;
                ok(newerId);
                const delivered = await read(identity);
                const records = await listWorkRecords(root);
                const output: string[] = [];
                const retryIndex = createWorkRecordMnemotecaFixture();
                await withProcessGlobalTestLock(async () => {
                    const cwd = getCwd();
                    const originalLog = console.log;
                    try {
                        process.chdir(root);
                        console.log = (...messages) => output.push(messages.map(String).join(" "));
                        await runWorkRecordsCommand(["retry", "one"], { mnemotecaPort: retryIndex });
                    } finally {
                        console.log = originalLog;
                        process.chdir(cwd);
                    }
                });
                const message = output.join("\n");
                ok(message.includes("links a different Work Record"), message);
                ok(!message.includes(newerId), message);
                deepEqual(retryIndex.commands(), []);
                deepEqual(await listWorkRecords(root), records);
                const afterParent = await readPlanPackage(identity, { planId: "parent" });
                const afterOther = await readPlanPackage(identity, { planId: "second-child" });
                ok(afterParent.kind === "loaded" && afterOther.kind === "loaded");
                deepEqual(afterParent.metadata, parent.metadata);
                deepEqual(afterOther.metadata, other.metadata);
                deepEqual((await read(identity)).metadata, delivered.metadata);
                equal(
                    (
                        await inspectWorkRecordIndex.documentIds(root, newerId, {
                            mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                        })
                    ).length,
                    0,
                );
            }
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });
}

test("canonical in-place settlement needs the exact checkout, Plan ID, and current delivery receipt", async () => {
    const { tmpdir } = await import("node:os");
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "package-unproved-in-place-")));
    const unrelated = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "package-other-in-place-")));
    try {
        const admitted = await projects.checkout.admit(root);
        const other = await projects.checkout.admit(unrelated);
        ok(admitted.kind === "existing" && other.kind === "existing");
        const { identity } = admitted;
        const recordId = crypto.randomUUID();
        const plan = await create(identity, {
            definition: { classification: "PLANNED_CHANGE", status: "verified" },
        });
        const index = createWorkRecordMnemotecaFixture();
        await withPackageWorkflow(root, { identity, planId: plan.metadata.planId, expectedRevision: 1 }, async () => {
            const current = await loadPackageWorkflowPlan("one");
            await seedPlanState(
                root,
                "one",
                {
                    deliveryEvidence: { version: 1, mode: "non_git_in_place" },
                    executionMode: "non_git_in_place",
                    workRecord: { status: "generated", recordId },
                },
                {},
                { expectedRevision: current.revision },
            );
            const record = await restoreWorkRecordDocument(
                root,
                {
                    kind: "work_record",
                    recordId,
                    status: "pending_verification",
                    scope: "planned_change",
                    completionMode: "verified",
                    origin: "internal",
                    provenance: { sourcePlans: [plan.metadata.planId] },
                    createdAt: "2026-07-14T00:00:00.000Z",
                },
                "# Pending canonical record\n\n## Summary\n\nNo confirmed receipt.",
            );
            const publicationPolicy = { plans: false, workRecords: false, autoGenerateRecords: true };
            await rejects(
                checkoutWorkRecords.settleInPlace(root, "one", index, {
                    expectedPlanId: "former-plan",
                    publicationPolicy,
                }),
                /belongs to another Plan/i,
            );
            await rejects(
                checkoutWorkRecords.settleInPlace(unrelated, "one", index, {
                    expectedPlanId: plan.metadata.planId,
                    publicationPolicy,
                }),
                /different Project|different checkout|another checkout/i,
            );
            await rejects(checkoutWorkRecords.settleInPlace(root, "one", index), /no matching current receipt/i);
            equal((await listWorkRecords(root))[0].markdown, record.markdown);
            equal(index.commands().length, 0);
        });
    } finally {
        await Promise.all([
            fs.rm(root, { recursive: true, force: true }),
            fs.rm(unrelated, { recursive: true, force: true }),
        ]);
    }
});

test("Git validation resumes an unacknowledged historical final without issuing a Recorder request", async () => {
    const fixture = await publicationFixture(true, [], undefined, true);
    try {
        const execution = fixture.workflow.executionCwd!;
        const attemptId = fixture.workflow.worktreeId!;
        await workflowExecutionPreferences.update(execution, "project", {
            key: "autoGenerateWorkRecords",
            enabled: true,
        });
        equal(workflowExecutionPreferences.read(execution).publication.autoGenerateRecords, true);
        await ensureRunWieldOwnedGitignoreBlock(execution);
        const candidate = await git(execution, ["rev-parse", "HEAD"]);
        const before = await read(fixture.identity);
        const metadataPath = join(before.path, "plan.wld.json");
        const metadata = await fs.readFile(metadataPath);
        const historical = await fixture.scope(() =>
            checkoutPlanPublication.seal("one", attemptId, candidate, "main", false, {
                plans: true,
                workRecords: false,
                autoGenerateRecords: false,
            }),
        );
        const original = await readPlanPackagePublication(fixture.identity, historical);
        equal(original.stage, undefined);
        equal(original.autoGenerateRecords, undefined, "An older final manifest predates the frozen setting field.");
        await fs.writeFile(metadataPath, metadata);
        const stopped = await read(fixture.identity);
        equal(stopped.metadata.workflow?.publication, undefined);
        equal(stopped.metadata.workflow?.recordingPreparation, undefined);
        equal(stopped.metadata.workflow?.publicationPolicy, undefined);

        await fixture.scope(async () => {
            const initial = await runValidationAttempt({
                projectRoot: fixture.root,
                planName: "one",
                runtime: { kind: "host" },
            });
            ok(initial.kind === "host_request" && initial.hostRequest?.kind === "decision", JSON.stringify(initial));
            const result = await runValidationAttempt({
                projectRoot: fixture.root,
                planName: "one",
                runtime: { kind: "host" },
                hostResume: {
                    kind: "decision",
                    identity: initial.hostRequest.identity,
                    answer: { outcome: "selected", value: "skip" },
                },
            });
            const recorderRequests = [initial, result].filter(
                (turn) => turn.kind === "host_request" && turn.hostRequest?.kind === "recorder",
            );
            equal(recorderRequests.length, 0, JSON.stringify(result));
            equal(result.kind, "verified", JSON.stringify(result));
            const settled = await read(fixture.identity);
            equal(settled.metadata.workflow?.attempt, undefined);
            deepEqual(settled.metadata.workflow?.publication, historical);
            deepEqual(settled.metadata.workflow?.delivery?.source, historical);
            deepEqual(await readPlanPackagePublication(fixture.identity, historical), original);
            equal((await listWorkRecords(fixture.root)).length, 0);
            const copiedPlan = original.copies.find((copy) => copy.kind === "plan" && copy.path.endsWith("context.md"));
            ok(copiedPlan);
            equal(await git(fixture.root, ["show", `main:${copiedPlan.path}`]), copiedPlan.text.trim());
            equal(await git(fixture.root, ["show", "main:code.txt"]), "code");

            const anotherCommit = await git(fixture.root, ["rev-parse", "HEAD"]);
            ok(anotherCommit !== candidate);
            await rejects(
                checkoutPlanPublication.prepareRecording("one", attemptId, anotherCommit, "main", {
                    plans: false,
                    workRecords: true,
                    autoGenerateRecords: true,
                }),
                /Sealed publication does not match this candidate/,
            );
            equal(
                await checkoutPlanPublication.prepareRecording("one", attemptId, candidate, "main", {
                    plans: false,
                    workRecords: true,
                    autoGenerateRecords: true,
                }),
                false,
            );
        });
    } finally {
        await fixture.cleanup();
    }
});
