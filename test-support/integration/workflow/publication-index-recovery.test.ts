import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { captureForegroundProcess } from "@runwield/resources/process";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { listWorkRecords } from "@runwield/plans/work-record-store";
import { readPublishedRecordMarkdown } from "@runwield/plans/published-sources";

import { workRecords } from "@runwield/plans/work-records";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { join } from "node:path";
import { parsePlanFrontMatter } from "@runwield/plans/format";

import { defineGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { publishExecutionWorktreeIsolated } from "@runwield/workflow/isolated-publication";
import { createWorkRecordMnemotecaFixture } from "../../../src/shared/work-records/test-fixtures/mnemoteca-port.ts";
import { createTestWorktreeAttempt } from "../../../src/shared/worktree-test-helpers.ts";
import { openPublication } from "@runwield/workflow/publication-runtime";
import { updatePublication } from "@runwield/project-runtime/test-fixtures";

const planId = "11111111-1111-4111-8111-111111111111";
const predecessorId = "22222222-2222-4222-8222-222222222222";
const successorId = "33333333-3333-4333-8333-333333333333";
const planPath = "docs/plans/demo.md";
const predecessorPath = "docs/work-records/old.md";
const successorPath = "docs/work-records/new.md";
const recordAttrs = {
    kind: "work_record" as const,
    scope: "planned_change" as const,
    origin: "internal" as const,
    completionMode: "verified" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
};
const repository = defineGitFixture(async (root) => {
    return await withRetainedPlanFixture(root, async () => {
        await seedPlan(root, "demo", "# Reviewed implementation\n", {
            planId,
            classification: "PLANNED_CHANGE",
            status: "reviewed",
        });
        await fsMkdir(join(root, "docs/work-records"), { recursive: true });
        await fsWriteFile(
            join(root, predecessorPath),
            workRecords.documents.format(
                {
                    ...recordAttrs,
                    recordId: predecessorId,
                    status: "approved",
                    provenance: { sourcePlans: ["44444444-4444-4444-8444-444444444444"] },
                },
                "# Old behavior\n\n## Summary\n\nOriginal behavior.\n",
            ),
        );
        await git(root, ["add", "."]);
        await git(root, ["commit", "-m", "Reviewed Plan and prior Work Record"]);
    });
});

test("remote delivery retains verification through index failure and recovers indexing from its recorded upstream", async () => {
    const root = await repository.checkout();
    return await withRetainedPlanFixture(root, async () => {
        const temporary = await fsMkdtemp(join(tmpdir(), "publication-index-recovery-"));
        const remote = join(temporary, "remote.git");
        const decoy = join(temporary, "unrelated.git");
        try {
            await git(root, ["init", "--bare", remote]);
            await git(root, ["init", "--bare", decoy]);
            await git(root, ["remote", "add", "origin", remote]);
            await git(root, ["push", "-u", "origin", "main"]);
            const primaryHead = await git(root, ["rev-parse", "HEAD"]);
            const primaryPlan = await fsReadFile(join(root, planPath), "utf8");
            const index = createWorkRecordMnemotecaFixture();
            await workRecordIndex.sync(
                root,
                workRecords.documents.parse(await fsReadFile(join(root, predecessorPath), "utf8")),
                {
                    mnemotecaPort: index,
                },
            );

            const entry = await createTestWorktreeAttempt({
                projectRoot: root,
                worktreeRoot: temporary,
                planName: "demo",
                planId,
            });
            const plan = await checkoutPlanDocuments.open(entry.path).load("demo");
            assert(plan);
            await seedPlan(
                entry.path,
                "demo",
                plan.body,
                {
                    ...plan.attrs,
                    workRecord: { status: "generated", recordId: successorId, path: successorPath },
                },
                { expectedRevision: plan.revision },
            );
            await fsWriteFile(
                join(entry.path, successorPath),
                workRecords.documents.format(
                    {
                        ...recordAttrs,
                        recordId: successorId,
                        status: "pending_verification",
                        supersedes: [predecessorId],
                        provenance: { sourcePlans: [planId] },
                    },
                    "# New behavior\n\n## Summary\n\nDelivered replacement behavior.\n",
                ),
            );
            await fsWriteFile(join(entry.path, "feature.txt"), "Reviewed implementation\n");
            await git(entry.path, ["add", "."]);
            await git(entry.path, ["commit", "-m", "Seal candidate and pending record"]);
            const artifactCommit = await git(entry.path, ["rev-parse", "HEAD"]);
            let attempt = await openPublication(root).attempt(entry.id).start({
                planName: "demo",
                targetBranch: "main",
                executionBranch: entry.branch,
                executionCwd: entry.path,
                validatedCommit: artifactCommit,
                targetHeadAtSeal: primaryHead,
            });
            attempt = await openPublication(root)
                .resume(attempt)
                .advance("artifacts_committed", {
                    artifactCommit,
                    planPaths: [planPath],
                });
            const delivered = await publishExecutionWorktreeIsolated({
                projectRoot: root,
                executionCwd: entry.path,
                executionBranch: entry.branch,
                targetBranch: "main",
                planName: "demo",
                sealedExecutionCommit: artifactCommit,
                allowedPlanPaths: [planPath],
                publicationRoot: attempt.publicationRoot,
                onIntegrated: async (evidence) => {
                    attempt = await openPublication(root).resume(attempt).advance("target_integrated", evidence);
                },
                onPublished: async (evidence) => {
                    attempt = await openPublication(root).resume(attempt).advance("target_published", evidence);
                },
                // A stopped process did not persist onVerified or index the delivery.
            });
            assertEquals(attempt.phase, "target_published");
            const unconfirmedPlan = await checkoutPlanDocuments.open(root).load("demo");
            assertEquals(unconfirmedPlan?.attrs.status, "reviewed");
            assertEquals(unconfirmedPlan?.attrs.worktreeId, entry.id);
            assertEquals(
                parsePlanFrontMatter(await git(remote, ["show", `main:${planPath}`])).attrs.status,
                "verified",
            );
            assertEquals(index.snapshot().length, 1);
            await assertRejects(() => git(root, ["cat-file", "-e", `${delivered.publicationCommit}^{commit}`]));
            const failed = await openPublication(root)
                .resume(attempt)
                .cleanup({
                    run: () => Promise.reject(new Error("Index service unavailable")),
                });
            assertEquals(failed.complete, false);
            assertEquals(failed.attempt.phase, "publication_verified");
            assertStringIncludes(failed.details.join("\n"), "Index service unavailable");
            const completedPlan = await checkoutPlanDocuments.open(root).load("demo");
            assertEquals(completedPlan?.attrs.status, "verified");
            assertEquals(completedPlan?.attrs.worktreeId, undefined);
            assertEquals(completedPlan?.attrs.worktreeStatus, undefined);
            assertEquals(completedPlan?.attrs.publicationReceipt?.publishedCommit, delivered.publicationCommit);
            assertEquals(await fsReadFile(join(root, planPath), "utf8"), primaryPlan);
            assertEquals(await git(root, ["rev-parse", "HEAD"]), primaryHead);

            // Recover with only persisted state and the recorded remote available.
            await fsRm(attempt.publicationRoot, { recursive: true });
            assertEquals(
                await git(root, ["rev-parse", `refs/runwield/deliveries/${encodeURIComponent(entry.id)}`]),
                delivered.publicationCommit,
            );
            const attached = await readPublishedRecordMarkdown(root, failed.attempt, successorPath);
            assert(attached);
            const publishedRecord = workRecords.documents.parse(attached);
            const sealedRecord = workRecords.documents.parse(
                await git(remote, ["show", `${artifactCommit}:${successorPath}`]),
            );
            assertEquals(publishedRecord.body.trimEnd(), sealedRecord.body);
            assertEquals(publishedRecord.attrs.status, "approved");
            await git(root, ["remote", "add", "decoy", decoy]);
            await git(root, ["config", "branch.main.remote", "decoy"]);
            await git(root, ["config", "branch.main.merge", "refs/heads/unrelated"]);
            const restarted = await openPublication(root).attempt(entry.id).load();
            assert(restarted);
            assertEquals(restarted.upstreamRemote, "origin");
            assertEquals(restarted.upstreamBranch, "main");
            const recovered = await openPublication(root).resume(restarted).cleanup(index);
            assertEquals(recovered.complete, true, recovered.details.join("\n"));
            assertEquals(await openPublication(root).attempt(entry.id).load(), null);
            const documents = index.snapshot();
            assertEquals(documents.length, 2);
            assert(
                documents
                    .find((document) => document.tags.includes(`work-record:${successorId}`))
                    ?.tags.includes("status:approved"),
            );
            assert(
                documents
                    .find((document) => document.tags.includes(`work-record:${predecessorId}`))
                    ?.tags.includes("status:superseded"),
            );
            assertEquals((await checkoutPlanDocuments.open(root).load("demo"))?.attrs.status, "verified");
            assertEquals(await fsReadFile(join(root, planPath), "utf8"), primaryPlan);
            assertEquals(await git(root, ["rev-parse", "HEAD"]), primaryHead);
            // A repeated cleanup retries the derived index without duplicating records.
            const repeated = await openPublication(root).resume(recovered.attempt).cleanup(index);
            assertEquals(repeated.complete, true);
            assertEquals(index.snapshot().length, 2);
            assertEquals(await readPublishedRecordMarkdown(root, repeated.attempt, successorPath), attached);
        } finally {
            await fsRm(root, { recursive: true });
            await fsRm(temporary, { recursive: true });
        }
    });
});

for (const mode of ["local", "remote"] as const) {
    test(`${mode} delayed publication indexing preserves a later supersession after the original Plan is removed`, async () => {
        const root = await repository.checkout();
        return await withRetainedPlanFixture(root, async () => {
            const temporary = await fsMkdtemp(join(tmpdir(), "publication-index-order-"));
            const index = createWorkRecordMnemotecaFixture();
            const laterId = "55555555-5555-4555-8555-555555555555";
            try {
                if (mode === "remote") {
                    const remote = join(temporary, "remote.git");
                    await git(root, ["init", "--bare", remote]);
                    await git(root, ["remote", "add", "origin", remote]);
                    await git(root, ["push", "-u", "origin", "main"]);
                }
                const publish = async (
                    name: string,
                    recordId: string,
                    supersedes: string[],
                    removeOriginalPlan = false,
                ) => {
                    if (mode === "remote") await git(root, ["fetch", "origin", "main"]);
                    const entry = await createTestWorktreeAttempt({
                        projectRoot: root,
                        worktreeRoot: temporary,
                        planName: name,
                        planId: name === "demo" ? planId : laterId,
                        baseRef: mode === "remote" ? "refs/remotes/origin/main" : "refs/heads/main",
                        baseBranch: "main",
                    });
                    const path = `docs/work-records/${name}.md`;
                    const existing = await checkoutPlanDocuments.open(entry.path).load(name);
                    await seedPlan(
                        entry.path,
                        name,
                        `# ${name}\n`,
                        {
                            planId: entry.planId,
                            classification: "PLANNED_CHANGE",
                            status: "reviewed",
                            workRecord: { status: "generated", recordId, path },
                        },
                        { expectedRevision: existing?.revision },
                    );
                    await fsWriteFile(
                        join(entry.path, path),
                        workRecords.documents.format(
                            {
                                ...recordAttrs,
                                recordId,
                                status: "pending_verification",
                                supersedes,
                                provenance: { sourcePlans: [entry.planId!] },
                            },
                            `# ${name}\n\n## Summary\n\n${name} behavior.\n`,
                        ),
                    );
                    if (removeOriginalPlan) await fsRm(join(entry.path, planPath));
                    await fsWriteFile(join(entry.path, `${name}.txt`), `${name} implementation\n`);
                    await git(entry.path, ["add", "."]);
                    await git(entry.path, ["commit", "-m", `Prepare ${name}`]);
                    const commit = await git(entry.path, ["rev-parse", "HEAD"]);
                    let attempt = await openPublication(root).attempt(entry.id).start({
                        planName: name,
                        targetBranch: "main",
                        executionBranch: entry.branch,
                        executionCwd: entry.path,
                        validatedCommit: commit,
                        targetHeadAtSeal: entry.baseCommit,
                    });
                    const paths = [`docs/plans/${name}.md`];
                    attempt = await openPublication(root).resume(attempt).advance("artifacts_committed", {
                        artifactCommit: commit,
                        planPaths: paths,
                    });
                    await publishExecutionWorktreeIsolated({
                        projectRoot: root,
                        executionCwd: entry.path,
                        executionBranch: entry.branch,
                        targetBranch: "main",
                        planName: name,
                        sealedExecutionCommit: commit,
                        allowedPlanPaths: paths,
                        publicationRoot: attempt.publicationRoot,
                        onIntegrated: async (evidence) => {
                            attempt = await openPublication(root)
                                .resume(attempt)
                                .advance("target_integrated", evidence);
                        },
                        onPublished: async (evidence) => {
                            attempt = await openPublication(root).resume(attempt).advance("target_published", evidence);
                        },
                    });
                    return attempt;
                };

                const first = await publish("demo", successorId, [predecessorId]);
                const delayed = await openPublication(root)
                    .resume(first)
                    .cleanup({
                        run: () => Promise.reject(new Error("First index attempt failed")),
                    });
                assertEquals(delayed.complete, false);
                const second = await publish("later", laterId, [successorId], true);
                const settled = await openPublication(root).resume(second).cleanup(index);
                assertEquals(settled.complete, true, settled.details.join("\n"));
                const earlierDocument = () =>
                    index.snapshot().find((item) => item.tags.includes(`work-record:${successorId}`));
                assert(earlierDocument()?.tags.includes("status:superseded"));
                const beforeRetry = earlierDocument();
                const restarted = await openPublication(root).attempt(first.attemptId).load();
                assert(restarted);
                const retried = await openPublication(root).resume(restarted).cleanup(index);
                assertEquals(retried.complete, true, retried.details.join("\n"));
                assertEquals(earlierDocument(), beforeRetry);
                assert(
                    index
                        .snapshot()
                        .find((item) => item.tags.includes(`work-record:${laterId}`))
                        ?.tags.includes("status:approved"),
                );
                // The retry still discovers its older predecessor from immutable Plan
                // linkage, but reads that predecessor's current canonical state.
                assert(
                    index
                        .snapshot()
                        .find((item) => item.tags.includes(`work-record:${predecessorId}`))
                        ?.tags.includes("status:superseded"),
                );
            } finally {
                await fsRm(root, { recursive: true });
                await fsRm(temporary, { recursive: true });
            }
        });
    });
}

for (const { enabledAtSeal, historical } of [
    { enabledAtSeal: false, historical: false },
    { enabledAtSeal: true, historical: false },
    { enabledAtSeal: true, historical: true },
    { enabledAtSeal: false, historical: true },
]) {
    const expectedAutomatic = historical ? !enabledAtSeal : enabledAtSeal;
    const caseName = historical
        ? `historical metadata with live preference: ${expectedAutomatic}`
        : `frozen preference: ${enabledAtSeal}`;
    test(`retained recording uses the original candidate policy after restart (${caseName})`, async () => {
        const root = await repository.checkout();
        const worktreeRoot = await fsMkdtemp(join(tmpdir(), "retained-recording-policy-"));
        try {
            await withRetainedPlanFixture(root, async () => {
                const entry = await createTestWorktreeAttempt({
                    projectRoot: root,
                    worktreeRoot,
                    planName: "demo",
                    planId,
                });
                const plan = await checkoutPlanDocuments.open(entry.path).load("demo");
                assert(plan);
                await seedPlan(
                    entry.path,
                    "demo",
                    plan.body,
                    { ...plan.attrs, status: "reviewed" },
                    { expectedRevision: plan.revision },
                );
                await fsWriteFile(join(entry.path, "feature.txt"), "Frozen candidate\n");
                setExactProjectCustomSetting("codereview", "none", root);
                await workflowExecutionPreferences.update(root, "project", {
                    key: "autoGenerateWorkRecords",
                    enabled: enabledAtSeal,
                });
                const driver = fileURLToPath(new URL("./testing/publication-process-driver.ts", import.meta.url));
                const configPath = join(worktreeRoot, "driver.json");
                const config = {
                    projectRoot: root,
                    attemptId: entry.id,
                    planName: "demo",
                    targetBranch: "main",
                    executionBranch: entry.branch,
                    executionCwd: entry.path,
                    retainedCheckoutInput: true,
                };
                const run = async (step: { crashAfter?: string; operation?: "validate" | "retry-record" }) => {
                    await fsWriteFile(configPath, JSON.stringify({ ...config, ...step }));
                    const result = await captureForegroundProcess(process.execPath, {
                        cwd: root,
                        args: [driver, configPath],
                    });
                    return {
                        code: result.code,
                        stdout: new TextDecoder().decode(result.stdout),
                        stderr: new TextDecoder().decode(result.stderr),
                    };
                };
                const stopped = await run({ crashAfter: "candidate_receipt" });
                assertEquals(stopped.code, 86, stopped.stderr);
                const sealed = await openPublication(root).attempt(entry.id).load();
                assert(sealed);
                assertEquals(sealed.phase, "candidate_sealed");
                assertEquals(sealed.retainedPublicationPolicy?.autoGenerateRecords, enabledAtSeal);
                if (historical) {
                    // Version 1 delivery metadata was already persisted before the policy field existed.
                    await updatePublication(root, entry.id, sealed, {
                        ...sealed,
                        retainedPublicationPolicy: undefined,
                    });
                    const old = await openPublication(root).attempt(entry.id).load();
                    assert(old);
                    assertEquals(old.deliveryMetadataVersion, 1);
                    assertEquals(Object.hasOwn(old, "retainedPublicationPolicy"), false);
                }
                await workflowExecutionPreferences.update(root, "project", {
                    key: "autoGenerateWorkRecords",
                    enabled: !enabledAtSeal,
                });
                const restarted = await run({ operation: "validate" });
                assertEquals(restarted.code, 0, restarted.stderr);
                assertStringIncludes(restarted.stdout, JSON.stringify({ requestedRecorder: expectedAutomatic }));
                assertEquals((await checkoutPlanDocuments.open(root).load("demo"))?.attrs.status, "verified");
                if (!expectedAutomatic) {
                    await workflowExecutionPreferences.update(root, "project", {
                        key: "autoGenerateWorkRecords",
                        enabled: false,
                    });
                    const existingIds = new Set((await listWorkRecords(root)).map((record) => record.attrs.recordId));
                    const retried = await run({ operation: "retry-record" });
                    assertEquals(retried.code, 0, retried.stderr);
                    const first = JSON.parse(retried.stdout.trim().split("\n").at(-1)!);
                    assertEquals(first.status, "generated");
                    assertEquals(first.recorderCalls, 1);
                    assert(typeof first.recordId === "string");
                    if (historical) {
                        const repeated = await run({ operation: "retry-record" });
                        assertEquals(repeated.code, 0, repeated.stderr);
                        const again = JSON.parse(repeated.stdout.trim().split("\n").at(-1)!);
                        assertEquals(again.status, "skipped");
                        assertEquals(again.reason, "existing_backlink");
                        assertEquals(again.recordId, first.recordId);
                        assertEquals(again.recorderCalls, 0);
                        assertEquals(
                            (await listWorkRecords(root))
                                .map((record) => record.attrs.recordId)
                                .filter((id) => !existingIds.has(id)),
                            [first.recordId],
                        );
                    }
                }
            });
        } finally {
            await fsRm(root, { recursive: true, force: true });
            await fsRm(worktreeRoot, { recursive: true, force: true });
        }
    });
}
