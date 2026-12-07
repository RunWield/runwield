import { seedPlan } from "../../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../../src/shared/testing/retained-plan-fixture.ts";
import { readdir as fsReaddir, rmdir as fsRmdir } from "node:fs/promises";
import { readFile as fsReadFile } from "node:fs/promises";
import {
    writeFile as fsWriteFile,
    mkdir as fsMkdir,
    rename as fsRename,
    rm as fsRm,
    mkdtemp as fsMkdtemp,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { projects } from "@runwield/projects";
import { mergeFrontMatterText } from "@runwield/plans/format";
import { workRecords } from "@runwield/plans/work-records";

import { publishExecutionWorktreeIsolated } from "@runwield/workflow/isolated-publication";
import { defineGitFixture, git } from "../../../../src/shared/git-test-fixture.ts";
import { addEntry, updatePublication } from "@runwield/project-runtime/test-fixtures";
import { advancePublicationAttempt, type PublicationAttempt } from "@runwield/workflow/publication";
import { openPublication } from "@runwield/workflow/publication-runtime";

const repository = defineGitFixture((root) =>
    withRetainedPlanFixture(root, async () => {
        await fsMkdir(join(root, ".git", "info"), { recursive: true });
        await fsWriteFile(join(root, ".git", "info", "exclude"), "\n.wld/settings.json\n", { flag: "a" });
        await seedPlan(root, "demo", "# Demo\n", {
            planId: "plan-demo",
            classification: "PLANNED_CHANGE",
            status: "implemented",
            humanReviewMode: "none",
        });
        await git(root, ["add", "."]);
        await git(root, ["commit", "-m", "Plan"]);
    }),
);

export async function makePublicationOutcomeFixture(
    projectRoot: string,
    remote = false,
    { filteredWorkRecord = false }: { filteredWorkRecord?: boolean } = {},
) {
    const copy = await repository.checkout();
    async function moveContents(source: string, target: string): Promise<void> {
        await fsMkdir(target, { recursive: true });
        for await (const entry of await fsReaddir(source, { withFileTypes: true })) {
            if (entry.isDirectory()) await moveContents(join(source, entry.name), join(target, entry.name));
            else await fsRename(join(source, entry.name), join(target, entry.name));
        }
        await fsRmdir(source);
    }
    await moveContents(copy, projectRoot);
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "outcome-worktree-"));
    const executionCwd = join(worktreeRoot, "execution");
    const recordPath = "docs/work-records/demo.md";
    const recordId = "11111111-1111-4111-8111-111111111111";
    if (filteredWorkRecord) {
        await fsWriteFile(join(projectRoot, ".gitattributes"), `${recordPath} filter=records\n`);
        await fsWriteFile(
            join(projectRoot, ".git", "clean-record.sh"),
            `sed 's/^status: "approved"$/status: approved/'\n`,
        );
        await git(projectRoot, ["config", "--local", "extensions.worktreeConfig", "true"]);
        await git(projectRoot, ["config", "--worktree", "filter.records.clean", "sh ./.git/clean-record.sh"]);
        await git(projectRoot, ["add", ".gitattributes"]);
        await git(projectRoot, ["commit", "-m", "Configure Work Record cleanup"]);
    }
    const baseCommit = await git(projectRoot, ["rev-parse", "HEAD"]);
    if (remote) {
        const upstream = join(worktreeRoot, "remote.git");
        await git(projectRoot, ["clone", "--bare", ".", upstream]);
        await git(projectRoot, ["remote", "add", "origin", upstream]);
    }
    await git(projectRoot, ["worktree", "add", "-b", "worktree/demo", executionCwd]);
    const admitted = await projects.checkout.admit(executionCwd);
    if (admitted.kind !== "existing") throw new Error("The publication fixture's checkout could not be admitted.");
    await addEntry(projectRoot, {
        id: "attempt-demo",
        checkoutId: admitted.identity.checkoutId,
        planId: "plan-demo",
        planName: "demo",
        baseBranch: "main",
        baseRef: "refs/heads/main",
        baseCommit,
        branch: "worktree/demo",
        path: executionCwd,
        status: "completed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    });
    return {
        executionCwd,
        async confirm({ verify = true }: { verify?: boolean } = {}) {
            const validatedCommit = await git(executionCwd, ["rev-parse", "HEAD"]);
            const planPath = join(executionCwd, "docs/plans/demo.md");
            await fsWriteFile(
                planPath,
                mergeFrontMatterText(await fsReadFile(planPath, "utf8"), {
                    status: "reviewed",
                    ...(filteredWorkRecord ? { workRecord: { status: "generated", recordId, path: recordPath } } : {}),
                }),
            );
            if (filteredWorkRecord) {
                await fsMkdir(join(executionCwd, "docs/work-records"), { recursive: true });
                await fsWriteFile(
                    join(executionCwd, recordPath),
                    workRecords.documents.format(
                        {
                            kind: "work_record",
                            recordId,
                            status: "pending_verification",
                            scope: "planned_change",
                            origin: "internal",
                            completionMode: "verified",
                            createdAt: "2026-01-01T00:00:00.000Z",
                            provenance: { sourcePlans: ["plan-demo"] },
                        },
                        "# Demo\n\n## Summary\n\nDelivered a feature.\n",
                    ),
                );
            }
            await fsWriteFile(join(executionCwd, "feature.txt"), "delivered feature\n");
            await git(executionCwd, ["add", "."]);
            await git(executionCwd, ["commit", "-m", "Publication artifacts"]);
            const artifactCommit = await git(executionCwd, ["rev-parse", "HEAD"]);
            let attempt = await openPublication(projectRoot).attempt("attempt-demo").start({
                planName: "demo",
                targetBranch: "main",
                executionBranch: "worktree/demo",
                executionCwd,
                validatedCommit,
                targetHeadAtSeal: baseCommit,
            });
            const planPaths = ["docs/plans/demo.md"];
            attempt = await openPublication(projectRoot).resume(attempt).advance("artifacts_committed", {
                artifactCommit,
                planPaths,
            });
            await publishExecutionWorktreeIsolated({
                projectRoot,
                executionCwd,
                executionBranch: attempt.executionBranch,
                targetBranch: attempt.targetBranch,
                planName: attempt.planName,
                sealedExecutionCommit: artifactCommit,
                allowedPlanPaths: planPaths,
                publicationRoot: attempt.publicationRoot,
                onIntegrated: async (evidence) => {
                    attempt = await openPublication(projectRoot).resume(attempt).advance("target_integrated", evidence);
                },
                onPublished: async (evidence) => {
                    attempt = await openPublication(projectRoot).resume(attempt).advance("target_published", evidence);
                },
                onVerified: async () => {
                    if (verify) attempt = await openPublication(projectRoot).resume(attempt).verify();
                },
            });
            return attempt;
        },
        async interruptAfterCleanup(attempt: PublicationAttempt) {
            await git(projectRoot, ["worktree", "remove", executionCwd]);
            await git(projectRoot, ["branch", "-D", attempt.executionBranch]);
            await fsRm(attempt.publicationRoot, { recursive: true, force: true });
            const completed = advancePublicationAttempt(attempt, "cleanup_complete", {
                cleanedAt: new Date().toISOString(),
            });
            await updatePublication(projectRoot, attempt.attemptId, attempt, completed);
            return completed;
        },
        async dispose() {
            await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
        },
    };
}
