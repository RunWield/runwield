import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { publicationCopiesForCheckout } from "@runwield/plans/publication-copies";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { equal, ok, rejects, deepEqual } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { recordPlanEvent } from "../../../src/shared/testing/plan-state-fixture.ts";
import { join } from "node:path";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { openProjectPlanStore } from "@runwield/plans/store";
import {
    findPlanPackagePublication,
    readPlanPackagePublication,
    retainPlanPackagePublication,
} from "@runwield/plans/package-storage";
import { publicationFixture } from "../../../src/shared/workflow/testing/package-publication-fixture.ts";
import { git } from "../../../src/shared/git-test-fixture.ts";
import { recordingFixture } from "../../../src/shared/workflow/testing/package-recording-fixture.ts";

for (const plans of [false, true]) {
    test(`recording retains independent execution policy with Plan copies ${plans}`, async () => {
        const fixture = await publicationFixture();
        try {
            const owner = await projects.home.register({
                projectId: fixture.identity.projectId,
                repositoryId: fixture.identity.repositoryId,
                displayName: "Execution policy",
            });
            const scope = <T>(run: () => Promise<T>) =>
                projects.home.withOwner(owner, () =>
                    checkoutPlanAccess.withWorkflow(projects.home.storeLocation(owner), "one", run),
                );
            const candidate = await git(fixture.workflow.executionCwd!, ["rev-parse", "HEAD"]);
            const attemptId = fixture.workflow.worktreeId!;
            await fixture.stageCandidate(candidate);
            const seal = () => scope(() => checkoutPlanPublication.seal("one", attemptId, candidate, "main", true));
            await rejects(seal(), /settings must be frozen/);
            const policy = { plans, workRecords: !plans, autoGenerateRecords: !plans };
            await rejects(
                scope(() => checkoutPlanPublication.freezePolicy("one", "another-attempt", policy)),
                /different execution attempt/,
            );
            await scope(() => checkoutPlanPublication.freezePolicy("one", attemptId, policy));
            await scope(() => checkoutPlanPublication.freezePolicy("one", attemptId, policy));
            await scope(() =>
                checkoutPlanPublication.freezePolicy("one", attemptId, {
                    plans: !plans,
                    workRecords: plans,
                    autoGenerateRecords: plans,
                }),
            );
            const reference = await seal();
            const manifest = await readPlanPackagePublication(owner, reference);
            const store = openProjectPlanStore(owner.projectId, { admitted: owner });
            const copies = await store.publicationCopies.read(reference);
            deepEqual(copies, manifest.copies);
            await projects.home.withOwner(owner, async () => {
                const checkoutCopies = publicationCopiesForCheckout(fixture.root);
                deepEqual(await checkoutCopies.read(reference), copies);
                await rejects(checkoutCopies.read({ ...reference, projectId: randomUUID() }), /another Project/);
            });
            await rejects(store.publicationCopies.read({ ...reference, digest: "0".repeat(64) }), /missing or changed/);
            await rejects(
                store.publicationCopies.read({ ...reference, personalOwner: "another-owner" }),
                /another owner or repository/,
            );
            await rejects(store.publicationCopies.read({ ...reference, projectId: randomUUID() }), /another Project/);
            equal(manifest.planCopies, plans);
            equal(manifest.workRecordCopies, !plans);
            equal(manifest.autoGenerateRecords, !plans);
            equal(
                copies.some((copy) => copy.kind === "plan"),
                plans,
            );
        } finally {
            await fixture.cleanup();
        }
    });
}

for (const stage of ["recording", "publication"] as const) {
    test(`home-owned Git recovery keeps historical ${stage} without freezing a new preference`, async () => {
        const selected = { plans: true, workRecords: false, autoGenerateRecords: false };
        const changed = { plans: false, workRecords: true, autoGenerateRecords: true };
        const fixture = await publicationFixture(true);
        try {
            const attemptId = fixture.workflow.worktreeId!;
            const candidate = await git(fixture.workflow.executionCwd!, ["rev-parse", "HEAD"]);
            const original = await fixture.scope(() =>
                checkoutPlanPublication.seal("one", attemptId, candidate, "main", stage === "recording", selected),
            );
            const owner = await projects.home.register({
                projectId: fixture.identity.projectId,
                repositoryId: fixture.identity.repositoryId,
                displayName: "Historical policy",
            });
            const scope = <T>(run: () => Promise<T>) =>
                projects.home.withOwner(owner, () =>
                    checkoutPlanAccess.withWorkflow(projects.home.storeLocation(owner), "one", run),
                );
            const { read } = await import("../../../src/shared/testing/plan-package-fixture.ts");
            const readManifest = (reference: typeof original) => readPlanPackagePublication(owner, reference);
            const before = await read(owner);
            equal(Object.hasOwn(before.metadata.workflow!, "publicationPolicy"), false);
            const frozen = await readManifest(original);
            equal(frozen.planCopies, selected.plans);
            if (stage === "recording") {
                equal(frozen.workRecordCopies, selected.workRecords);
                equal(frozen.autoGenerateRecords, selected.autoGenerateRecords);
            }
            equal(
                await scope(() =>
                    checkoutPlanPublication.prepareRecording("one", attemptId, candidate, "main", changed),
                ),
                stage === "recording",
            );
            const after = await read(owner);
            deepEqual(after.metadata, before.metadata);
            await rejects(
                scope(() =>
                    checkoutPlanPublication.prepareRecording("one", "stale-attempt", candidate, "main", changed),
                ),
                /different execution attempt|requires this attempt's validation/,
            );
            await rejects(
                scope(() =>
                    checkoutPlanPublication.prepareRecording("one", attemptId, candidate, "another-branch", changed),
                ),
                /another delivery attempt|Sealed publication does not match|does not match this attempt|settings must be frozen/,
            );
            const metadataPath = join(before.path, "plan.wld.json");
            const originalBytes = await readFile(metadataPath, "utf8");
            const mismatched = JSON.stringify({
                ...before.metadata,
                workflow: {
                    ...before.metadata.workflow,
                    [stage === "recording" ? "recordingPreparation" : "publication"]: {
                        ...original,
                        digest: "0".repeat(64),
                    },
                },
            });
            await writeFile(metadataPath, mismatched);
            try {
                await rejects(
                    scope(() => checkoutPlanPublication.prepareRecording("one", attemptId, candidate, "main", changed)),
                    /missing or changed/,
                );
                equal(await readFile(metadataPath, "utf8"), mismatched);
            } finally {
                await writeFile(metadataPath, originalBytes);
            }
            const sealed = await scope(() => checkoutPlanPublication.seal("one", attemptId, candidate, "main"));
            const manifest = await readManifest(sealed);
            equal(manifest.planCopies, selected.plans);
            if (stage === "publication") deepEqual(sealed, original);
            else {
                equal(manifest.workRecordCopies, selected.workRecords);
                equal(manifest.autoGenerateRecords, selected.autoGenerateRecords);
            }
            equal(Object.hasOwn((await read(owner)).metadata.workflow!, "publicationPolicy"), false);
        } finally {
            await fixture.cleanup();
        }
    });
}

for (const prepared of [false, true]) {
    test(`a historical final manifest survives a stop before the owner's Plan reference write (prepared: ${prepared})`, async () => {
        const fixture = await publicationFixture(true);
        try {
            const attemptId = fixture.workflow.worktreeId!;
            const candidate = await git(fixture.workflow.executionCwd!, ["rev-parse", "HEAD"]);
            const originalPolicy = { plans: true, workRecords: false, autoGenerateRecords: false };
            const changed = { plans: false, workRecords: true, autoGenerateRecords: true };
            const { read } = await import("../../../src/shared/testing/plan-package-fixture.ts");
            const preparation = prepared
                ? await fixture.scope(() =>
                      checkoutPlanPublication.seal("one", attemptId, candidate, "main", true, originalPolicy),
                  )
                : undefined;
            const pending = await read(fixture.identity);
            const metadataPath = join(pending.path, "plan.wld.json");
            const beforeCommit = await readFile(metadataPath);
            const final = await fixture.scope(() =>
                checkoutPlanPublication.seal("one", attemptId, candidate, "main", false, originalPolicy),
            );
            // Keep the actual immutable artifact and revert only the write that acknowledges it.
            await writeFile(metadataPath, beforeCommit);
            const stopped = await read(fixture.identity);
            deepEqual(stopped.metadata.workflow?.recordingPreparation, preparation);
            equal(stopped.metadata.workflow?.publication, undefined);
            equal(stopped.metadata.workflow?.publicationPolicy, undefined);
            const owner = await projects.home.register({
                projectId: fixture.identity.projectId,
                repositoryId: fixture.identity.repositoryId,
                displayName: "Stopped publication",
            });
            const folder = join(projects.home.storeLocation(owner), "internal", "plan-packages", "publications");
            const readArtifacts = async () =>
                await Promise.all((await readdir(folder)).sort().map((file) => readFile(join(folder, file), "utf8")));
            const artifacts = await readArtifacts();
            await fixture.scope(() => checkoutPlanPublication.freezePolicy("one", attemptId, changed));
            deepEqual((await read(owner)).metadata, stopped.metadata);
            const seal = (targetBranch: string, isPreparation: boolean) =>
                fixture.scope(() =>
                    checkoutPlanPublication.seal(
                        "one",
                        attemptId,
                        candidate,
                        targetBranch,
                        isPreparation,
                        undefined,
                        changed,
                    ),
                );
            await rejects(seal("another-branch", true), /Durable publication input does not match this attempt/);
            deepEqual((await read(owner)).metadata.workflow?.recordingPreparation, preparation);
            deepEqual(await seal("main", true), final);
            const resumed = await projects.home.withOwner(owner, () =>
                checkoutPlanAccess.withWorkflow(projects.home.storeLocation(owner), "one", () =>
                    checkoutPlanPublication.prepareRecording("one", attemptId, candidate, "main", changed),
                ),
            );
            equal(resumed, false, "The publication caller must skip the Recorder for a recovered final seal.");
            const recovered = await read(owner);
            deepEqual(recovered.metadata.workflow?.publication, final);
            deepEqual(recovered.metadata.workflow?.recordingPreparation, preparation);
            equal(recovered.metadata.workflow?.publicationPolicy, undefined);
            await rejects(seal("another-branch", false), /Durable publication input does not match this attempt/);
            deepEqual((await read(owner)).metadata, recovered.metadata);
            deepEqual(await readArtifacts(), artifacts);
        } finally {
            await fixture.cleanup();
        }
    });
}

const legacyPolicy = { plans: true, workRecords: false, autoGenerateRecords: false };
const currentPolicy = { plans: false, workRecords: true, autoGenerateRecords: true };

type PublicationFixture = Awaited<ReturnType<typeof publicationFixture>>;

async function advanceReviewedCandidate(fixture: PublicationFixture, attemptId: string) {
    const cwd = fixture.workflow.executionCwd!;
    const original = await git(cwd, ["rev-parse", "HEAD"]);
    await writeFile(join(cwd, "code.txt"), "updated implementation\n");
    await git(cwd, ["add", "code.txt"]);
    await git(cwd, ["commit", "-m", "Updated implementation"]);
    const candidate = await git(cwd, ["rev-parse", "HEAD"]);
    ok(/^[a-f0-9]{40}$/.test(candidate));
    ok(candidate !== original);
    await markCandidateReviewed(fixture, attemptId);
    return candidate;
}

async function markCandidateReviewed(fixture: PublicationFixture, attemptId: string) {
    await fixture.scope(async () => {
        await checkoutPlanPublication.restartValidation(fixture.root, "one", attemptId, "plan-one");
        await recordPlanEvent({
            cwd: fixture.root,
            planName: "one",
            event: "mechanical_validation_passed",
            currentStatus: "implemented",
        });
        await recordPlanEvent({
            cwd: fixture.root,
            planName: "one",
            event: "semantic_review_passed",
            currentStatus: "implemented",
        });
    });
}

for (const stage of ["recording", "final", "both"] as const) {
    test(`The checkout advances a reviewed candidate from historical ${stage} saved before acknowledgement`, async () => {
        const fixture = await publicationFixture(true);
        try {
            const { read } = await import("../../../src/shared/testing/plan-package-fixture.ts");
            const attemptId = fixture.workflow.worktreeId!;
            const firstCommit = await git(fixture.workflow.executionCwd!, ["rev-parse", "HEAD"]);
            const before = await read(fixture.identity);
            const metadataPath = join(before.path, "plan.wld.json");
            const metadataBeforeSeal = await readFile(metadataPath);
            const recording =
                stage !== "final"
                    ? await fixture.scope(() =>
                          checkoutPlanPublication.seal("one", attemptId, firstCommit, "main", true, legacyPolicy),
                      )
                    : undefined;
            const final =
                stage !== "recording"
                    ? await fixture.scope(() =>
                          checkoutPlanPublication.seal("one", attemptId, firstCommit, "main", false, legacyPolicy),
                      )
                    : undefined;
            const original = (final ?? recording)!;
            const originalManifest = await readPlanPackagePublication(fixture.identity, original);
            // Keep the immutable files and revert the acknowledgement, as after a process stop.
            await writeFile(metadataPath, metadataBeforeSeal);
            const candidate = await advanceReviewedCandidate(fixture, attemptId);

            const owner = fixture.identity;
            const artifacts = join(
                owner.executionAccountHome,
                ".wld",
                "projects",
                owner.projectId,
                "internal",
                "plan-packages",
                "publications",
            );
            const beforeBytes = await readFile(metadataPath);
            const originalFiles = (await readdir(artifacts)).sort();
            const originalBytes = await Promise.all(originalFiles.map((file) => readFile(join(artifacts, file))));
            const stopped = await read(owner);
            equal(stopped.metadata.workflow?.recordingPreparation, undefined);
            equal(stopped.metadata.workflow?.publication, undefined);
            equal(stopped.metadata.workflow?.publicationPolicy, undefined);

            const seal = (targetBranch: string, preparation: boolean) =>
                fixture.scope(() =>
                    checkoutPlanPublication.seal(
                        "one",
                        attemptId,
                        candidate,
                        targetBranch,
                        preparation,
                        undefined,
                        currentPolicy,
                    ),
                );
            await rejects(
                seal("another-branch", false),
                /different.*attempt|does not match this candidate|belongs to another delivery attempt/,
            );
            deepEqual(await readFile(metadataPath), beforeBytes);
            deepEqual((await readdir(artifacts)).sort(), originalFiles);
            deepEqual(await Promise.all(originalFiles.map((file) => readFile(join(artifacts, file)))), originalBytes);

            await fixture.stageCandidate(candidate);

            // When a final source exists, preparation must return a final reference and skip the Recorder.
            const published = await seal("main", final !== undefined);
            const manifest = await readPlanPackagePublication(owner, published);
            equal(manifest.stage, undefined);
            equal(manifest.validatedCommit, candidate);
            equal(manifest.targetBranch, "main");
            ok(published.inputId !== original.inputId);
            equal(manifest.planCopies, legacyPolicy.plans);
            equal(manifest.workRecordCopies, originalManifest.workRecordCopies);
            equal(manifest.autoGenerateRecords, originalManifest.autoGenerateRecords);
            deepEqual(manifest.members, originalManifest.members);
            deepEqual(manifest.copies, originalManifest.copies);
            equal(manifest.preparedRecord, undefined);
            const recovered = await read(owner);
            deepEqual(recovered.metadata.workflow?.recordingPreparation, stage === "recording" ? recording : undefined);
            deepEqual(recovered.metadata.workflow?.publication, published);
            equal(recovered.metadata.workflow?.publicationPolicy, undefined);
            deepEqual(await seal("main", false), published);
            equal((await readdir(artifacts)).length, originalFiles.length + 1);
            deepEqual(await Promise.all(originalFiles.map((file) => readFile(join(artifacts, file)))), originalBytes);
        } finally {
            await fixture.cleanup();
        }
    });
}

test("recording on an active reviewed candidate advances the prior final rather than replaying another commit", async () => {
    const fixture = await publicationFixture(true);
    try {
        const cwd = fixture.workflow.executionCwd!;
        const attemptId = fixture.workflow.worktreeId!;
        const originalCommit = await git(cwd, ["rev-parse", "HEAD"]);
        const selected = { plans: true, workRecords: false, autoGenerateRecords: false };
        const changed = { plans: false, workRecords: true, autoGenerateRecords: true };
        const previous = await fixture.scope(() =>
            checkoutPlanPublication.seal("one", attemptId, originalCommit, "main", false, selected),
        );
        const original = await readPlanPackagePublication(fixture.identity, previous);
        await writeFile(join(cwd, "code.txt"), "updated implementation\n");
        await git(cwd, ["add", "code.txt"]);
        await git(cwd, ["commit", "-m", "Updated implementation"]);
        const validatedCommit = await git(cwd, ["rev-parse", "HEAD"]);
        ok(validatedCommit !== originalCommit);

        await fixture.scope(async () => {
            await checkoutPlanPublication.restartValidation(fixture.root, "one", attemptId, "plan-one");
            await rejects(
                checkoutPlanPublication.prepareRecording("one", attemptId, validatedCommit, "main", changed),
                /requires validation and review/,
            );
            await recordPlanEvent({
                cwd: fixture.root,
                planName: "one",
                event: "mechanical_validation_passed",
                currentStatus: "implemented",
            });
            await recordPlanEvent({
                cwd: fixture.root,
                planName: "one",
                event: "semantic_review_passed",
                currentStatus: "implemented",
            });
            await rejects(
                checkoutPlanPublication.prepareRecording("one", attemptId, validatedCommit, "another-branch", changed),
                /Sealed publication does not match this candidate/,
            );
            await fixture.stageCandidate(validatedCommit);
            const advanced = await checkoutPlanPublication.seal(
                "one",
                attemptId,
                validatedCommit,
                "main",
                true,
                undefined,
                changed,
            );
            ok(advanced.inputId !== previous.inputId);
            const replacement = await readPlanPackagePublication(fixture.identity, advanced);
            equal(replacement.validatedCommit, validatedCommit);
            const { inputId: replacementId, validatedCommit: replacementCommit, ...replacementInput } = replacement;
            const { inputId: originalId, validatedCommit: retainedCommit, ...originalInput } = original;
            ok(replacementId !== originalId);
            ok(replacementCommit !== retainedCommit);
            deepEqual(replacementInput, originalInput);
            deepEqual(await checkoutPlanPublication.seal("one", attemptId, validatedCommit, "main"), advanced);
        });
        deepEqual(await readPlanPackagePublication(fixture.identity, previous), original);
    } finally {
        await fixture.cleanup();
    }
});

test("conflicting retained candidates leave the owner's Plan and immutable files unchanged", async () => {
    const fixture = await publicationFixture(true);
    try {
        const { read } = await import("../../../src/shared/testing/plan-package-fixture.ts");
        const attemptId = fixture.workflow.worktreeId!;
        const firstCommit = await git(fixture.workflow.executionCwd!, ["rev-parse", "HEAD"]);
        const original = await fixture.scope(() =>
            checkoutPlanPublication.seal("one", attemptId, firstCommit, "main", false, legacyPolicy),
        );
        const manifest = await readPlanPackagePublication(fixture.identity, original);
        const candidate = await advanceReviewedCandidate(fixture, attemptId);
        const conflicting = await retainPlanPackagePublication(fixture.identity, {
            ...manifest,
            validatedCommit: candidate,
            workRecordCopies: true,
        });
        const otherManifest = await readPlanPackagePublication(fixture.identity, conflicting);
        const metadataPath = join((await read(fixture.identity)).path, "plan.wld.json");
        const metadata = await readFile(metadataPath);
        await fixture.scope(async () => {
            await rejects(
                checkoutPlanPublication.freezePolicy("one", attemptId, currentPolicy),
                /Conflicting immutable publication inputs/,
            );
            await rejects(
                checkoutPlanPublication.sealWithPolicy("one", attemptId, candidate, "main", currentPolicy),
                /Conflicting immutable publication inputs/,
            );
        });
        deepEqual(await readFile(metadataPath), metadata);
        deepEqual(await readPlanPackagePublication(fixture.identity, original), manifest);
        deepEqual(await readPlanPackagePublication(fixture.identity, conflicting), otherManifest);
    } finally {
        await fixture.cleanup();
    }
});

test("Candidate advancement preserves the finished Recorder outcome and its single copy", async () => {
    const fixture = await recordingFixture({ plans: true, workRecords: true });
    try {
        const { read } = await import("../../../src/shared/testing/plan-package-fixture.ts");
        const stopped = await fixture.validate({ boundary: "manifest" });
        equal(stopped.code, 86, stopped.text);
        const recorderIds = await fixture.recorderIds();
        equal(recorderIds.length, 1);
        const [recordId] = recorderIds;
        const active = await read(fixture.identity);
        const { workflow } = active.metadata;
        ok(workflow?.attempt && workflow.recordingPreparation);
        const { attemptId } = workflow.attempt;
        const firstCommit = await git(fixture.workflow.executionCwd!, ["rev-parse", "HEAD"]);
        const firstSeal = await findPlanPackagePublication(fixture.identity, "plan-one", attemptId, firstCommit);
        ok(firstSeal);
        equal(workflow.publication, undefined);
        const original = await readPlanPackagePublication(fixture.identity, firstSeal);
        ok(original.preparedRecord);
        equal(original.recordingOutcome?.recordId, recordId);
        deepEqual(
            original.copies.filter((copy) => copy.kind === "work-record"),
            [original.preparedRecord],
        );
        equal(original.autoGenerateRecords, true);
        equal(original.workRecordCopies, true);

        // Model a historical crash that predates the standalone policy and left neither seal acknowledged.
        const { publicationPolicy, recordingPreparation, ...historicalWorkflow } = workflow;
        ok(publicationPolicy && recordingPreparation);
        await writeFile(
            join(active.path, "plan.wld.json"),
            JSON.stringify({ ...active.metadata, workflow: historicalWorkflow }),
        );
        const candidate = await advanceReviewedCandidate(fixture, attemptId);
        await fixture.stageCandidate(candidate);

        const owner = await projects.home.register({
            projectId: fixture.identity.projectId,
            repositoryId: fixture.identity.repositoryId,
            displayName: "Interrupted finished recording",
        });
        const artifacts = join(projects.home.storeLocation(owner), "internal", "plan-packages", "publications");
        const originalFiles = (await readdir(artifacts)).sort();
        const originalBytes = await Promise.all(originalFiles.map((file) => readFile(join(artifacts, file))));
        const changed = { plans: false, workRecords: false, autoGenerateRecords: false };
        const seal = () =>
            fixture.scope(() =>
                checkoutPlanPublication.seal("one", attemptId, candidate, "main", true, undefined, changed),
            );
        const next = await seal();
        ok(next.inputId !== firstSeal.inputId);
        const manifest = await readPlanPackagePublication(owner, next);
        equal(manifest.stage, undefined, "A final seal skips a new Recorder turn.");
        equal(manifest.validatedCommit, candidate);
        equal(manifest.targetBranch, "main");
        equal(manifest.recordingOutcome?.recordId, recordId);
        deepEqual(manifest.preparedRecord, original.preparedRecord);
        deepEqual(manifest.copies, original.copies);
        deepEqual(
            manifest.copies.filter((copy) => copy.kind === "work-record"),
            [original.preparedRecord],
        );
        equal(manifest.autoGenerateRecords, original.autoGenerateRecords);
        equal(manifest.workRecordCopies, original.workRecordCopies);
        equal(manifest.planCopies, original.planCopies);
        equal((await read(owner)).metadata.workflow?.publicationPolicy, undefined);
        deepEqual(await seal(), next);
        const recordingPending = await projects.home.withOwner(owner, () =>
            checkoutPlanAccess.withWorkflow(projects.home.storeLocation(owner), "one", () =>
                checkoutPlanPublication.prepareRecording("one", attemptId, candidate, "main", changed),
            ),
        );
        equal(recordingPending, false);
        deepEqual(await fixture.recorderIds(), recorderIds);
        equal((await readdir(artifacts)).length, originalFiles.length + 1);
        deepEqual(await Promise.all(originalFiles.map((file) => readFile(join(artifacts, file)))), originalBytes);
    } finally {
        await fixture.cleanup();
    }
});
