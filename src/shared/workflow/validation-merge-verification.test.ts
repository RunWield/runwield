import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../testing/retained-plan-fixture.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertExists } from "../../testing/assertions.ts";
import { join } from "node:path";

import { buildPlanEventUpdates } from "@runwield/plans/lifecycle";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { defineCommittedGitFixture, git } from "../git-test-fixture.ts";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { planPublicationRecovery } from "@runwield/plans/publication-recovery";
import { verifyPostMergeCandidatePublished } from "./validation-merge-verification.ts";

const fixture = defineCommittedGitFixture({ "file.txt": "base\n" });

test("a stale legacy controller receipt cannot override the completed Plan committed on its target", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await seedPlan(root, "legacy", "# Completed legacy Plan\n", {
                planId: "legacy",
                status: "validated",
                targetBranch: "main",
                deliveryEvidence: {
                    version: 1,
                    mode: "worktree_merge",
                    executionCommit: "a".repeat(40),
                    targetBranch: "main",
                    targetHeadBeforeMerge: "b".repeat(40),
                },
            });
            await git(root, ["add", "docs/plans/legacy.md"]);
            await git(root, ["commit", "-m", "Legacy validated Plan delivered"]);
            const plan = await checkoutPlanDocuments.open(root).load("legacy");
            assertExists(plan);
            const document = { planName: "legacy", markdown: plan.markdown };
            assertEquals(await planPublicationRecovery.inspectRecorded(root, plan.attrs, document), {
                published: true,
                targetBranch: "main",
            });
            assertEquals(
                await planPublicationRecovery.inspectRecorded(root, plan.attrs, {
                    ...document,
                    markdown: `${plan.markdown}\nNew scope\n`,
                }),
                { published: false, targetBranch: "main" },
            );
            assertEquals(
                await planPublicationRecovery.inspectRecorded(
                    root,
                    { ...plan.attrs, validatedCommit: "a".repeat(40) },
                    document,
                ),
                { published: false, targetBranch: "main" },
            );
        });
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("legacy publication compares the committed Plan blob even when Git replaces it locally", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const path = "docs/plans/legacy.md";
            await seedPlan(root, "legacy", "# Original committed Plan\n", {
                planId: "legacy",
                status: "validated",
                targetBranch: "main",
            });
            await git(root, ["add", path]);
            await git(root, ["commit", "-m", "Record legacy publication"]);
            const original = await checkoutPlanDocuments.open(root).load("legacy");
            assertExists(original);
            const forged = original.markdown.replace("# Original committed Plan", "# Different local Plan");
            await fsWriteFile(join(root, path), forged);
            const replacement = await git(root, ["hash-object", "-w", path]);
            const committed = await git(root, ["rev-parse", `refs/heads/main:${path}`]);
            await git(root, ["replace", committed, replacement]);
            assertEquals(await git(root, ["show", `refs/heads/main:${path}`]), forged.trim());
            assertEquals(
                await planPublicationRecovery.inspectRecorded(root, original.attrs, {
                    planName: "legacy",
                    markdown: forged,
                }),
                { published: false, targetBranch: "main" },
            );
            assertEquals(
                await planPublicationRecovery.inspectRecorded(root, original.attrs, {
                    planName: "legacy",
                    markdown: original.markdown,
                }),
                { published: true, targetBranch: "main" },
            );
        });
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("legacy publication requires the exact local target ref", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const path = "docs/plans/legacy.md";
            await seedPlan(root, "legacy", "# Plan on a different branch\n", {
                planId: "legacy",
                status: "validated",
                targetBranch: "missing",
            });
            await git(root, ["add", path]);
            await git(root, ["commit", "-m", "Publish the Plan on a different branch"]);
            await git(root, ["update-ref", "refs/heads/refs/heads/missing", "HEAD"]);
            const document = await checkoutPlanDocuments.open(root).load("legacy");
            assertExists(document);
            assertEquals(await git(root, ["show", `refs/heads/missing:${path}`]), document.markdown.trim());
            const evidence = { planName: "legacy", markdown: document.markdown };
            assertEquals(await planPublicationRecovery.inspectRecorded(root, document.attrs, evidence), {
                published: false,
                targetBranch: "missing",
            });
            await git(root, ["update-ref", "refs/heads/missing", "HEAD"]);
            assertEquals(await planPublicationRecovery.inspectRecorded(root, document.attrs, evidence), {
                published: true,
                targetBranch: "missing",
            });
        });
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("an unavailable publication remote leaves continuation available without claiming success", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await git(root, ["remote", "add", "origin", `${root}/missing-remote.git`]);
            await git(root, ["switch", "-c", "pending"]);
            await fsWriteFile(`${root}/file.txt`, "pending\n");
            await git(root, ["commit", "-am", "not delivered"]);
            const commit = await git(root, ["rev-parse", "HEAD"]);
            await seedPlan(root, "pending", "# Pending\n", {
                status: "validated",
                targetBranch: "main",
                validatedCommit: commit,
            });
            const plan = await checkoutPlanDocuments.open(root).load("pending");
            assertExists(plan);
            assertEquals(await planPublicationRecovery.inspectRecorded(root, plan.attrs), {
                published: false,
                targetBranch: "main",
                unavailable: true,
            });
        });
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("a damaged Git directory cannot turn a validated Plan into non-Git completion", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "wld-completed-damaged-git-"));
    try {
        await withRetainedPlanFixture(root, async () => {
            await seedPlan(root, "done", "# Not published\n", { status: "validated", targetBranch: "release" });
            const plan = await checkoutPlanDocuments.open(root).load("done");
            assertExists(plan);
            await fsMkdir(`${root}/.git`);
            assertEquals(
                await planPublicationRecovery.inspectRecorded(root, plan.attrs, {
                    planName: "done",
                    markdown: plan.markdown,
                }),
                {
                    published: false,
                    targetBranch: "release",
                    unavailable: true,
                },
            );
        });
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("committed validation stamp survives runtime removal and proves only its actual target", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await git(root, ["branch", "release"]);
            const targetHeadBeforeMerge = await git(root, ["rev-parse", "release"]);
            await git(root, ["switch", "-c", "implementation"]);
            await fsWriteFile(`${root}/file.txt`, "implemented\n");
            await git(root, ["add", "file.txt"]);
            await git(root, ["commit", "-m", "implementation"]);
            const executionCommit = await git(root, ["rev-parse", "HEAD"]);
            const updates = buildPlanEventUpdates("validation_passed", "reviewed", {
                triageMeta: { classification: "PLANNED_CHANGE", status: "reviewed" },
                executionMode: "worktree",
                deliveryEvidence: {
                    version: 1,
                    mode: "worktree_merge",
                    executionCommit,
                    targetBranch: "release",
                    targetHeadBeforeMerge,
                },
            });
            await seedPlan(root, "done", "# Completed change\n", {
                ...updates,
                planId: "completed-stamp",
                classification: "PLANNED_CHANGE",
                complexity: "LOW",
                affectedPaths: [],
            });
            await git(root, ["add", "docs/plans/done.md"]);
            await git(root, ["commit", "-m", "Record validation"]);
            await fsRm(join(resolveProjectRuntimeLayout(root).primary.internalRoot, "controller"), {
                recursive: true,
            });
            const plan = await checkoutPlanDocuments.open(root).load("done");
            assertExists(plan);
            assertEquals(plan.attrs.validatedCommit, executionCommit);
            assertEquals(plan.attrs.deliveryEvidence, undefined);
            assertEquals(await planPublicationRecovery.inspectRecorded(root, plan.attrs), {
                published: false,
                targetBranch: "release",
            });
            await git(root, ["switch", "release"]);
            await git(root, ["merge", "--ff-only", "implementation"]);
            assertEquals(await planPublicationRecovery.inspectRecorded(root, plan.attrs), {
                published: true,
                targetBranch: "release",
            });
            assertEquals(await planPublicationRecovery.inspectRecorded(root, { ...plan.attrs, targetBranch: "main" }), {
                published: false,
                targetBranch: "main",
            });
            assertEquals(
                buildPlanEventUpdates("review_reopened", "validated", { triageMeta: plan.attrs }).validatedCommit,
                null,
            );
        });
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("publication stamp proves remote delivery without updating a stale local checkout", async () => {
    const root = await fixture.checkout();
    const remote = await fsMkdtemp(join(tmpdir(), "wld-completed-remote-"));
    try {
        await withRetainedPlanFixture(root, async () => {
            await git(root, ["init", "--bare", remote]);
            await git(root, ["remote", "add", "origin", remote]);
            await git(root, ["branch", "release"]);
            const localHead = await git(root, ["rev-parse", "release"]);
            await git(root, ["switch", "-c", "implementation"]);
            await fsWriteFile(`${root}/file.txt`, "delivered\n");
            await git(root, ["add", "file.txt"]);
            await git(root, ["commit", "-m", "delivered implementation"]);
            const validatedCommit = await git(root, ["rev-parse", "HEAD"]);
            await git(root, ["push", "origin", "HEAD:release"]);
            await git(root, ["switch", "release"]);
            await fsWriteFile(`${root}/file.txt`, "unsaved local edit\n");
            await seedPlan(root, "done", "# Published\n", {
                status: "validated",
                targetBranch: "release",
                validatedCommit,
            });
            const plan = await checkoutPlanDocuments.open(root).load("done");
            assertExists(plan);
            assertEquals(await planPublicationRecovery.inspectRecorded(root, plan.attrs), {
                published: true,
                targetBranch: "release",
            });
            assertEquals(await git(root, ["rev-parse", "HEAD"]), localHead);
            assertEquals(await fsReadFile(`${root}/file.txt`, "utf8"), "unsaved local edit\n");
        });
    } finally {
        await fsRm(root, { recursive: true });
        await fsRm(remote, { recursive: true });
    }
});

test("publication proof requires the exact candidate and metadata commits", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await git(root, ["switch", "-c", "runwield/worktree/demo"]);
            await fsWriteFile(`${root}/file.txt`, "work\n");
            await git(root, ["add", "file.txt"]);
            await git(root, ["commit", "-m", "candidate"]);
            const candidate = await git(root, ["rev-parse", "HEAD"]);
            await fsWriteFile(`${root}/plan.txt`, "verified\n");
            await git(root, ["add", "plan.txt"]);
            await git(root, ["commit", "-m", "metadata"]);
            const metadata = await git(root, ["rev-parse", "HEAD"]);
            await git(root, ["switch", "main"]);
            await git(root, ["merge", "--ff-only", "runwield/worktree/demo"]);

            const proven = await verifyPostMergeCandidatePublished({
                projectRoot: root,
                worktreeBranch: "runwield/worktree/demo",
                worktreeBaseBranch: "main",
                git: createGitPort(),
                executionCommit: candidate,
                metadataCommit: metadata,
                targetBranch: "main",
            });
            assertEquals(proven.merged, true);

            await git(root, ["switch", "-c", "not-published", `${candidate}^`]);
            await fsWriteFile(`${root}/lost.txt`, "lost\n");
            await git(root, ["add", "lost.txt"]);
            await git(root, ["commit", "-m", "not published"]);
            const missing = await git(root, ["rev-parse", "HEAD"]);
            const rejected = await verifyPostMergeCandidatePublished({
                projectRoot: root,
                worktreeBranch: "not-published",
                worktreeBaseBranch: "main",
                git: createGitPort(),
                executionCommit: missing,
                targetBranch: "main",
            });
            assertEquals(rejected.merged, false);
        });
    } finally {
        await fsRm(root, { recursive: true }).catch(() => {});
    }
});

test("committed reviewed metadata alone never proves delivery", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await seedPlan(root, "pending-review", "# Pending review", { status: "reviewed", targetBranch: "main" });
            await git(root, ["add", "docs/plans/pending-review.md"]);
            await git(root, ["commit", "-m", "Save review candidate"]);
            const plan = await checkoutPlanDocuments.open(root).load("pending-review");
            assertExists(plan);
            assertEquals(
                await planPublicationRecovery.inspectRecorded(root, plan.attrs, {
                    planName: "pending-review",
                    markdown: plan.markdown,
                }),
                { published: false, targetBranch: "main" },
            );
        });
    } finally {
        await fsRm(root, { recursive: true });
    }
});
