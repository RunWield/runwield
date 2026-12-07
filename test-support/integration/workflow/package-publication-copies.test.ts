import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { publicationCopiesForCheckout } from "@runwield/plans/publication-copies";
import { test } from "node:test";
import { deepEqual, equal, ok, rejects, throws } from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { create, read } from "../../../src/shared/testing/plan-package-fixture.ts";
import { git } from "../../../src/shared/git-test-fixture.ts";
import { openProjectPlanStore } from "@runwield/plans/store";
import { addEntry, findById, pruneEntry } from "@runwield/project-runtime/test-fixtures";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { ValidationHostShutdown } from "@runwield/workflow/host-contract";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { setTimeout as sleep } from "node:timers/promises";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";

interface PublicationMeasurement {
    event: string;
    eventId: string;
    attemptId: string;
    planId: string;
    planKind: string;
}

async function publicationMeasurements(root: string): Promise<PublicationMeasurement[]> {
    const path = workflowMetrics.projects.journalPath(root);
    try {
        const journal = await fs.readFile(path, "utf8");
        return journal
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line): PublicationMeasurement => JSON.parse(line))
            .filter(({ event }) => event === "publication_confirmed");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    }
}

async function assertMeasuredPackagePublication(
    fixture: Awaited<ReturnType<typeof import("./testing/package-publication-fixture.ts").publicationFixture>>,
) {
    const plan = await read(fixture.identity);
    const delivery = plan.metadata.workflow?.delivery;
    ok(delivery);
    const { attemptId } = delivery.source;
    const eventId = workflowMetrics.outcomes.eventId("publication_confirmed", attemptId);
    const metrics = await publicationMeasurements(fixture.root);
    equal(metrics.length, 1);
    const [metric] = metrics;
    equal(metric.eventId, eventId);
    equal(metric.attemptId, attemptId);
    equal(metric.planId, plan.metadata.planId);
    equal(metric.planKind, "PLANNED_CHANGE");
    const observation = await checkoutPlanPublication.retainedCompletion.readPackageCoverage(
        fixture.identity,
        delivery,
    );
    equal(observation?.eventId, eventId);
    equal(observation?.coverage, "complete");
    equal(observation?.attemptId, attemptId);
}

test("a saved host attempt exports sealed evidence after shutdown during proved publication cleanup", async () => {
    const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
    const fixture = await publicationFixture(true);
    try {
        setExactProjectCustomSetting("workflowMetrics", true, fixture.root);
        const currentPlanPath = join(fixture.p.path, "context.md");
        const approvedPlan = await fs.readFile(currentPlanPath, "utf8");
        const stopped = await fixture.drive("package_settlement");
        equal(stopped.code, 86, stopped.text);
        const attemptId = fixture.config.attemptId;
        ok(await findById(fixture.root, attemptId));
        const evidenceDirectory = join(
            resolveProjectRuntimeLayout(fixture.root).primary.deliveryEvidenceRoot,
            "one",
            encodeURIComponent(attemptId),
        );
        await rejects(fs.access(join(evidenceDirectory, "publication.md")));

        await fixture.scope(async () => {
            const workflow = await openCheckoutWorkflow({ cwd: fixture.root, planName: "one" });
            const attempt = await workflow.resumeAttempt({ attemptId });
            const registered = await findById(fixture.root, attemptId);
            await rejects(attempt.advanceHostValidation({ signal: AbortSignal.abort() }), ValidationHostShutdown);
            deepEqual(await findById(fixture.root, attemptId), registered);
            await rejects(fs.access(join(evidenceDirectory, "publication.md")));
        });

        const interrupted = await fixture.drive("abort_at_cleanup_receipt");
        equal(interrupted.code, 0, interrupted.text);
        const cleaned = await findById(fixture.root, attemptId);
        equal(cleaned?.publication?.phase, "cleanup_complete");
        await assertMeasuredPackagePublication(fixture);
        const publicationPath = join(evidenceDirectory, "publication.md");
        await rejects(fs.access(publicationPath));

        const editedPlan = "# Edited after publication and shutdown\n";
        await fs.writeFile(currentPlanPath, editedPlan);
        const planPath = join(evidenceDirectory, "plan.md");
        await fs.mkdir(planPath, { recursive: true });
        const advance = () =>
            fixture.scope(async () => {
                const workflow = await openCheckoutWorkflow({ cwd: fixture.root, planName: "one" });
                const attempt = await workflow.resumeAttempt({ attemptId });
                const result = await attempt.advanceHostValidation();
                ok(result.kind === "verified", JSON.stringify(result));
                equal(result.completionMode, "publication");
                return result;
            });
        const sealed = (await read(fixture.identity)).metadata.workflow?.delivery;
        ok(sealed);

        const obstructed = await advance();
        ok((await fs.stat(planPath)).isDirectory());
        deepEqual(await findById(fixture.root, attemptId), cleaned);
        const receipt = await fs.readFile(publicationPath, "utf8");
        ok(receipt.includes(sealed.publishedCommit));

        await fs.rmdir(planPath);
        deepEqual(await advance(), obstructed);
        equal(await findById(fixture.root, attemptId), null);
        equal(await fs.readFile(planPath, "utf8"), approvedPlan);
        await rejects(fs.access(join(evidenceDirectory, "work-record.md")));

        deepEqual(await advance(), obstructed);
        equal(await findById(fixture.root, attemptId), null);
        equal(await fs.readFile(publicationPath, "utf8"), receipt);
        equal(await fs.readFile(planPath, "utf8"), approvedPlan);
        equal(await fs.readFile(currentPlanPath, "utf8"), editedPlan);
        deepEqual((await read(fixture.identity)).metadata.workflow?.delivery, sealed);
        await assertMeasuredPackagePublication(fixture);
        equal(await git(fixture.remote, ["rev-parse", "main"]), sealed.publishedCommit);
    } finally {
        await fixture.cleanup();
    }
});

for (const { recording, resume } of [
    { recording: true, resume: false },
    { recording: true, resume: true },
    { recording: false, resume: false },
]) {
    test(`canonical publication cleanup retains ${recording ? "complete" : "disabled"} observation coverage (resumed: ${resume})`, async () => {
        const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
        const fixture = await publicationFixture();
        try {
            setExactProjectCustomSetting("workflowMetrics", recording, fixture.root);
            if (resume) {
                const stopped = await fixture.drive("cleanup_receipt");
                equal(stopped.code, 86, stopped.text);
                const entry = await findById(fixture.root, fixture.config.attemptId);
                equal(entry?.publication?.phase, "cleanup_complete");
                deepEqual(await publicationMeasurements(fixture.root), []);
            }
            const result = await fixture.drive();
            equal(result.code, 0, result.text);
            equal(await findById(fixture.root, fixture.config.attemptId), null);
            if (recording) {
                await assertMeasuredPackagePublication(fixture);
            } else {
                const { metadata } = await read(fixture.identity);
                equal(metadata.definition.status, "verified");
                const delivery = metadata.workflow?.delivery;
                ok(delivery);
                const observation = await checkoutPlanPublication.retainedCompletion.readPackageCoverage(
                    fixture.identity,
                    delivery,
                );
                equal(observation?.attemptId, fixture.config.attemptId);
                equal(observation?.coverage, "incomplete");
                equal(observation?.reason, "disabled");
                deepEqual(await publicationMeasurements(fixture.root), []);
            }
        } finally {
            await fixture.cleanup();
        }
    });
}

test("canonical coverage contends once and malformed evidence cannot create or replay an observation", async () => {
    const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
    const { openPublication } = await import("@runwield/workflow/publication-runtime");
    const fixture = await publicationFixture();
    try {
        setExactProjectCustomSetting("workflowMetrics", true, fixture.root);
        const stopped = await fixture.drive("package_settlement");
        equal(stopped.code, 86, stopped.text);
        const registered = (await findById(fixture.root, fixture.config.attemptId))?.publication;
        ok(registered);
        const attempt = await fixture.scope(async () => {
            const verified = await openPublication(fixture.root).resume(registered).verify();
            await checkoutPlanPublication.settle(fixture.root, verified);
            return verified;
        });
        const plan = await read(fixture.identity);
        const delivery = plan.metadata.workflow?.delivery;
        ok(delivery);

        const store = checkoutPlanPublication.retainedCompletion;
        const pending = {
            eventId: workflowMetrics.outcomes.eventId("publication_confirmed", attempt.attemptId),
            historyEpoch: "initial",
        };
        const settle = await fixture.scope(async () => {
            const contenders = await Promise.all([
                store.open(fixture.root, attempt),
                store.open(fixture.root, attempt),
            ]);
            const deadline = Date.now() + 5000;
            const results = await Promise.all(contenders.map((contender) => contender?.retain(pending, deadline)));
            const winners = results.filter((result) => result?.shouldObserve);
            equal(winners.length, 1);
            const settle = winners[0]?.settle;
            ok(settle);
            return settle;
        });

        const directory = join(dirname(dirname(plan.path)), "internal", "plan-packages", "publication-coverage");
        const files = await fs.readdir(directory);
        equal(files.length, 1);
        const receiptDirectory = join(directory, files[0]);
        deepEqual(await fs.readdir(receiptDirectory), ["pending.json"]);
        const claim = join(receiptDirectory, "pending.json");
        const terminal = join(receiptDirectory, "terminal.json");
        const incomplete = await store.readPackageCoverage(fixture.identity, delivery);
        equal(incomplete?.reason, "recording_unconfirmed");
        const deadline = Date.now() + 5000;
        await Promise.all([
            settle({ ...pending, coverage: "complete" }, deadline),
            settle({ ...pending, coverage: "incomplete", reason: "recording_failed" }, deadline),
        ]);
        const complete = await store.readPackageCoverage(fixture.identity, delivery);
        equal(complete?.coverage, "complete");
        await settle({ ...pending, coverage: "incomplete", reason: "disabled" }, deadline);
        deepEqual(await store.readPackageCoverage(fixture.identity, delivery), complete);

        await fs.writeFile(
            terminal,
            JSON.stringify({
                ...pending,
                attemptId: attempt.attemptId,
                coverage: "complete",
                reason: "private filesystem path",
            }),
        );
        deepEqual(await store.readPackageCoverage(fixture.identity, delivery), incomplete);

        await fs.writeFile(claim, JSON.stringify({ attemptId: attempt.attemptId, coverage: "invented" }));
        const resumed = await fixture.drive();
        equal(resumed.code, 0, resumed.text);
        equal(await findById(fixture.root, attempt.attemptId), null);
        deepEqual(await publicationMeasurements(fixture.root), []);
        deepEqual(await store.readPackageCoverage(fixture.identity, delivery), {
            attemptId: attempt.attemptId,
            eventId: pending.eventId,
            coverage: "incomplete",
            reason: "recording_unconfirmed",
        });
        const settled = (await read(fixture.identity)).metadata;
        equal(settled.definition.status, "verified");
        deepEqual(settled.workflow?.delivery, delivery);
    } finally {
        await fixture.cleanup();
    }
});

test("canonical coverage stalled after flush cannot delay prune or replace a newer delivery", async () => {
    const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
    const fixture = await publicationFixture();
    const marker = join(fixture.root, ".wld", "coverage-fixture");
    const waitForMarker = async (suffix: string) => {
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
            if (
                await fs.stat(`${marker}.${suffix}`).then(
                    () => true,
                    () => false,
                )
            )
                return;
            await sleep(25);
        }
        throw new Error(`Publication did not reach ${suffix} with the observation flush blocked`);
    };
    const readCoverage = checkoutPlanPublication.retainedCompletion.readPackageCoverage;
    const firstAttempt = fixture.config.attemptId;
    setExactProjectCustomSetting("workflowMetrics", true, fixture.root);
    const stalled = fixture.drive("stall_coverage_flush");
    try {
        await waitForMarker("flushed");
        await waitForMarker("pruned");
        equal(await findById(fixture.root, firstAttempt), null);
        const first = (await read(fixture.identity)).metadata.workflow;
        ok(first?.delivery);
        deepEqual(first.recordingSource, first.delivery.source);
        const incomplete = await readCoverage(fixture.identity, first.delivery);
        equal(incomplete?.coverage, "incomplete");
        equal(incomplete?.reason, "recording_unconfirmed");

        await fixture.implementNext("# Replacement delivery\n");
        const next = await fixture.drive();
        equal(next.code, 0, next.text);
        const replacement = await read(fixture.identity);
        const current = replacement.metadata.workflow?.delivery;
        ok(current);
        equal(current.source.attemptId, fixture.config.attemptId);
        ok(current.source.attemptId !== firstAttempt);
        const complete = await readCoverage(fixture.identity, current);
        equal(complete?.coverage, "complete");

        await fs.writeFile(`${marker}.release`, "");
        const resumed = await stalled;
        equal(resumed.code, 0, resumed.text);
        deepEqual((await read(fixture.identity)).metadata, replacement.metadata);
        deepEqual(await readCoverage(fixture.identity, current), complete);
        deepEqual(await readCoverage(fixture.identity, first.delivery), incomplete);
        deepEqual(
            (await publicationMeasurements(fixture.root)).map((metric) => metric.attemptId),
            [firstAttempt, current.source.attemptId],
        );
    } finally {
        await fs.writeFile(`${marker}.release`, "");
        await stalled;
        await fixture.cleanup();
    }
});

test("pruned publication can resume only with a matching retained delivery receipt", async () => {
    const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
    const { openPublication } = await import("@runwield/workflow/publication-runtime");
    const f = await publicationFixture(true);
    try {
        const stopped = await f.drive("candidate_receipt");
        equal(stopped.code, 86, stopped.text);
        const entry = await findById(f.root, f.config.attemptId);
        const candidate = entry?.publication;
        ok(candidate?.packageInput);
        const publication = openPublication(f.root);
        const reference = publication.attempt(candidate.attemptId);
        const now = new Date().toISOString();
        const claimedCleanup = {
            ...candidate,
            phase: "cleanup_complete" as const,
            copiesPrepared: true,
            planPaths: [],
            targetBaseCommit: candidate.targetHeadAtSeal,
            integrationCommit: candidate.validatedCommit,
            publicationMode: "local" as const,
            publishedCommit: candidate.validatedCommit,
            verifiedAt: now,
            cleanedAt: now,
        };
        await pruneEntry(f.root, candidate.attemptId);
        equal(await reference.load(), null);
        await f.scope(async () => {
            await rejects(publication.resume(claimedCleanup).verify(), /no matching delivery receipt/);
        });
        equal((await read(f.identity)).metadata.workflow?.delivery, undefined);
        ok((await fs.stat(candidate.executionCwd)).isDirectory());

        ok(entry);
        await addEntry(f.root, entry);
        const settled = await f.drive("package_settlement");
        equal(settled.code, 86, settled.text);
        const verified = await reference.load();
        ok(verified);
        await f.scope(async () => {
            const cleanup = await publication.resume(verified).cleanup();
            equal(cleanup.complete, true);
            equal(await reference.load(), null);
            deepEqual(await publication.resume(cleanup.attempt).verify(), cleanup.attempt);
            await rejects(
                publication.resume({ ...cleanup.attempt, publishedCommit: candidate.targetHeadAtSeal }).verify(),
                /Package publication no longer owns this execution/,
            );
        });
    } finally {
        await f.cleanup();
    }
});

test("copy preparation refuses foreign or stale publication records before changing the checkout", async () => {
    const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
    const { openPublication } = await import("@runwield/workflow/publication-runtime");
    const otherRoot = await fs.mkdtemp(join(tmpdir(), "foreign-publication-"));
    const f = await publicationFixture(true);
    try {
        equal((await f.drive("candidate_receipt")).code, 86);
        const publication = openPublication(f.root);
        const attempt = await publication.attempt(f.workflow.worktreeId!).load();
        ok(attempt?.packageInput);
        await rejects(openPublication(otherRoot).resume(attempt).commitCopies(), /different project/);
        await rejects(publication.resume({ ...attempt, executionCwd: f.root }).commitCopies(), /different project/);
        const current = await publication.resume(attempt).recordFailure({ kind: "interrupted", message: "Resume me." });
        await rejects(publication.resume(attempt).commitCopies(), /changed before its copies/);
        equal(await git(attempt.executionCwd, ["status", "--porcelain"]), "");
        equal(await git(attempt.executionCwd, ["rev-parse", "HEAD"]), attempt.validatedCommit);
        deepEqual(await publication.attempt(attempt.attemptId).load(), current);
    } finally {
        await f.cleanup();
        await fs.rm(otherRoot, { recursive: true });
    }
});

for (const plans of [false, true]) {
    test(`one copies commit composes prepared Work Record and Plan copies ${plans}`, async () => {
        const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
        const f = await publicationFixture(plans, [
            { kind: "work-record", path: "docs/work-records/prepared.md", text: "# Prepared record\n" },
        ]);
        try {
            const result = await f.drive();
            equal(result.code, 0, result.text);
            const history = await git(f.remote, ["log", "--format=%B", "main"]);
            equal(history.split("RunWield-Publication-Attempt:").length - 1, 1);
            equal(await git(f.remote, ["show", "main:docs/work-records/prepared.md"]), "# Prepared record");
            const receipt = (await read(f.identity)).metadata.workflow!.delivery!;
            const commits = (await git(f.remote, ["rev-list", `${receipt.validatedCommit}..main`])).split("\n");
            const copiesCommit = commits[commits.length - 1];
            const changed = (
                await git(f.remote, ["diff-tree", "--no-commit-id", "--name-only", "-r", copiesCommit])
            ).split("\n");
            equal(changed.length, plans ? 3 : 1);
            ok(changed.every((path) => path.startsWith("docs/")));
            equal(await git(f.remote, ["show", `${copiesCommit}^:code.txt`]), "code");
        } finally {
            await f.cleanup();
        }
    });
}

test("sealed copy policy and destination survive reused name, live edits and target advancement", async () => {
    const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
    const { renamePlanPackage } = await import("@runwield/plans/package-storage");
    const f = await publicationFixture(true);
    try {
        equal((await f.drive("candidate_receipt")).code, 86);
        const before = await read(f.identity);
        const source = before.metadata.workflow!.publication!;
        await renamePlanPackage(f.identity, before.metadata.planId, before.metadata.revision, "renamed");
        const replacement = await create(f.identity, { planId: "replacement", name: "one" });
        const renamed = await read(f.identity);
        await fs.writeFile(join(renamed.path, "context.md"), "# Preserve my new draft\n");
        f.config.packageSelection.deliveryCopies = {
            plans: false,
            workRecords: [{ kind: "work-record", path: "docs/work-records/new.md", text: "not sealed" }],
        };
        await fs.writeFile(join(f.root, "other.txt"), "another delivery\n");
        await git(f.root, ["add", "other.txt"]);
        await git(f.root, ["commit", "-m", "advance target"]);
        await git(f.root, ["push", "origin", "main"]);
        const result = await f.drive();
        equal(result.code, 0, result.text);
        equal(await git(f.remote, ["show", "main:docs/plans/one/context.md"]), "# A Plan\n\nProse — 世界");
        equal(await git(f.remote, ["ls-tree", "main", "--", "docs/plans/renamed", "docs/work-records/new.md"]), "");
        equal((await read(f.identity)).metadata.workflow?.delivery?.source.digest, source.digest);
        deepEqual((await read(f.identity, "replacement")).metadata, replacement.metadata);
        equal(await fs.readFile(join(renamed.path, "context.md"), "utf8"), "# Preserve my new draft\n");
        equal(
            (await git(f.remote, ["log", "--format=%B", "main"])).split("RunWield-Publication-Attempt:").length - 1,
            1,
        );
    } finally {
        await f.cleanup();
    }
});

for (const issue of ["escape", "duplicate", "target-collision"] as const) {
    test(`copy ${issue} refuses, preserves unrelated bytes and resumes after repair`, async () => {
        const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
        const f = await publicationFixture(true);
        try {
            if (issue === "escape")
                f.config.packageSelection.deliveryCopies!.workRecords = [
                    { kind: "work-record", path: "docs/work-records/../../escape.md", text: "unsafe" },
                ];
            if (issue === "duplicate")
                f.config.packageSelection.deliveryCopies!.workRecords = [1, 2].map(() => ({
                    kind: "work-record",
                    path: "docs/work-records/duplicate.md",
                    text: "duplicate",
                }));
            if (issue === "target-collision") {
                equal((await f.drive("candidate_receipt")).code, 86);
                await fs.mkdir(join(f.root, "docs/plans/one"), { recursive: true });
                await fs.writeFile(join(f.root, "docs/plans/one/context.md"), "# Unrelated target document\n");
                await git(f.root, ["add", "docs/plans/one/context.md"]);
                await git(f.root, ["commit", "-m", "independent target document"]);
                await git(f.root, ["push", "origin", "main"]);
            }
            await fs.writeFile(join(f.p.path, "context.md"), "# Surviving editor draft\n");
            // Seal only after exact reviewed bytes: edits made after a failed pre-seal policy check must be restored first.
            if (issue !== "target-collision")
                await fs.writeFile(join(f.p.path, "context.md"), "# A Plan\n\nProse — 世界\n");
            const refused = await f.drive();
            ok(refused.code !== 0, refused.text);
            equal((await read(f.identity)).metadata.definition.status, "reviewed");
            ok((await read(f.identity)).metadata.workflow?.attempt);
            if (issue === "target-collision") {
                equal(await git(f.remote, ["show", "main:docs/plans/one/context.md"]), "# Unrelated target document");
                await git(f.root, ["rm", "docs/plans/one/context.md"]);
                await git(f.root, ["commit", "-m", "move unrelated document away"]);
                await git(f.root, ["push", "origin", "main"]);
            } else f.config.packageSelection.deliveryCopies!.workRecords = [];
            const result = await f.drive();
            equal(result.code, 0, result.text);
            equal((await read(f.identity)).metadata.definition.status, "verified");
            equal(
                await fs.readFile(join(f.p.path, "context.md"), "utf8"),
                issue === "target-collision" ? "# Surviving editor draft\n" : "# A Plan\n\nProse — 世界\n",
            );
        } finally {
            await f.cleanup();
        }
    });
}

test("publication input variants reject mixed formats, malformed references and inexact payloads", async () => {
    const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
    const { assertPublicationAttempt } = await import("@runwield/workflow/publication");
    const { openPublication } = await import("@runwield/workflow/publication-runtime");
    const f = await publicationFixture(true);
    try {
        equal((await f.drive("artifact_receipt")).code, 86);
        const attempt = await openPublication(f.root).attempt(f.workflow.worktreeId!).load();
        ok(attempt?.packageInput);
        throws(() => assertPublicationAttempt({ ...attempt, deliveryMetadataVersion: 1 }), /Mixed/);
        throws(() => assertPublicationAttempt(JSON.parse(JSON.stringify({ ...attempt, packageInput: null }))));
        throws(
            () =>
                assertPublicationAttempt(
                    JSON.parse(JSON.stringify({ ...attempt, packageInput: undefined, copiesPrepared: true })),
                ),
            /Unknown/,
        );
        await rejects(
            openProjectPlanStore(f.identity.projectId, { admitted: f.identity }).publicationCopies.read({
                ...attempt.packageInput,
                digest: "0".repeat(64),
            }),
            /changed/,
        );
        await fs.writeFile(join(attempt.executionCwd, "docs/plans/one/context.md"), "# Wrong payload\n");
        await git(attempt.executionCwd, ["add", "docs/plans/one/context.md"]);
        await git(attempt.executionCwd, ["commit", "--amend", "--no-edit"]);
        equal(
            await publicationCopiesForCheckout(f.root).verifyCandidate(
                attempt,
                await git(attempt.executionCwd, ["rev-parse", "HEAD"]),
                attempt.executionCwd,
            ),
            null,
        );
    } finally {
        await f.cleanup();
    }
});

for (const scenario of ["changed", "unchanged", "externally-edited"] as const) {
    test(`successive copy-enabled deliveries preserve ${scenario} prior-copy ownership`, async () => {
        const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
        const f = await publicationFixture(true);
        const editor = `${f.root}-copy-editor`;
        try {
            const first = await f.drive();
            equal(first.code, 0, first.text);
            const firstReceipt = (await read(f.identity)).metadata.workflow!.delivery!;
            const text = scenario === "unchanged" ? "# A Plan\n\nProse — 世界\n" : "# Second reviewed Plan\n";
            await f.implementNext(text);
            ok(f.workflow.worktreeId !== firstReceipt.source.attemptId);
            equal((await f.drive("candidate_receipt")).code, 86);
            if (scenario === "externally-edited") {
                await git(f.root, ["clone", f.remote, editor]);
                await git(editor, ["config", "user.name", "Fixture"]);
                await git(editor, ["config", "user.email", "fixture@example.test"]);
                await fs.writeFile(join(editor, "docs/plans/one/context.md"), "# Someone edited the old copy\n");
                await git(editor, ["add", "docs/plans/one/context.md"]);
                await git(editor, ["commit", "-m", "edit prior delivery copy"]);
                await git(editor, ["push", "origin", "main"]);
                const target = await git(f.remote, ["rev-parse", "main"]);
                await rejects(
                    publicationCopiesForCheckout(f.root).assertTargetDestinations(
                        editor,
                        (await read(f.identity)).metadata.workflow!.publication!,
                        "HEAD",
                    ),
                    /ownership/,
                );
                const refused = await f.drive();
                ok(refused.code !== 0, refused.text);
                equal(await git(f.remote, ["rev-parse", "main"]), target);
                equal(await git(f.remote, ["show", "main:docs/plans/one/context.md"]), "# Someone edited the old copy");
                equal((await read(f.identity)).metadata.definition.status, "reviewed");
                await fs.writeFile(join(editor, "docs/plans/one/context.md"), "# A Plan\n\nProse — 世界\n");
                await git(editor, ["add", "docs/plans/one/context.md"]);
                await git(editor, ["commit", "-m", "restore exact prior copy"]);
                await git(editor, ["push", "origin", "main"]);
            }
            const second = await f.drive();
            equal(second.code, 0, second.text);
            equal(await git(f.remote, ["show", "main:code.txt"]), "second implementation");
            equal(await git(f.remote, ["show", "main:docs/plans/one/context.md"]), text.trim());
            const history = await git(f.remote, ["log", "--format=%B", "main"]);
            equal(history.split("RunWield-Publication-Attempt:").length - 1, scenario === "unchanged" ? 1 : 2);
            const current = await read(f.identity);
            equal(current.metadata.definition.status, "verified");
            equal(current.metadata.workflow?.attempt, undefined);
            ok(current.metadata.workflow?.delivery?.source.inputId !== firstReceipt.source.inputId);
            equal(await fs.readFile(join(current.path, "context.md"), "utf8"), text);
        } finally {
            await f.cleanup();
        }
    });
}

test("retained Markdown preserves BOM and CRLF bytes in copies and Recorder source", async () => {
    const { publicationFixture } = await import("./testing/package-publication-fixture.ts");
    const { captureForegroundProcess } = await import("@runwield/resources/process");
    const { decodePackageMarkdown } = await import("@runwield/plans/format");
    const { assertDeliveryCopies } = await import("@runwield/plans/publication-copies");
    throws(() => decodePackageMarkdown(new Uint8Array([0xff])));
    throws(() => assertDeliveryCopies([{ kind: "work-record", path: "docs/work-records/invalid.md", text: "\ud800" }]));
    const documents = {
        "context.md": "\ufeff# Byte-exact Plan\r\n\r\nProse — 世界\r\n",
        "validation.md": "\ufeff# Exact checks\r\n",
    };
    const f = await publicationFixture(true, [], undefined, false, documents);
    try {
        const published = await f.drive();
        equal(published.code, 0, published.text);
        for (const [name, text] of Object.entries(documents)) {
            const blob = await captureForegroundProcess("git", {
                cwd: f.remote,
                args: ["show", `main:docs/plans/one/${name}`],
            });
            equal(blob.code, 0);
            deepEqual(blob.stdout, new TextEncoder().encode(text));
        }
        await f.scope(async () =>
            equal((await checkoutWorkRecords.preparePublishedSource(f.root, "one"))?.body, documents["context.md"]),
        );
    } finally {
        await f.cleanup();
    }
});
