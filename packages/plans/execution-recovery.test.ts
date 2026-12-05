import { addEntry } from "@runwield/project-runtime/test-fixtures";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { captureForegroundProcess } from "@runwield/resources/process";
import {
    inspectOperationReceipt,
    operationDigest,
    operationHash,
    planOperationReceiptDirectory,
    runReceiptedOperation,
} from "./operation-receipts.ts";
import type { TransitionJournalRecord } from "./transition-journal.ts";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { projects, type HomeProjectOwner } from "@runwield/projects";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import {
    capturePlanPackageInput,
    createPlanPackage,
    packageWorkflowRevision,
    readPlanPackage,
    updatePlanPackageMetadata,
} from "./package-storage.ts";

const repository = defineCommittedGitFixture();

async function reserve(owner: HomeProjectOwner, repositoryRoot: string, name: string) {
    const planId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const created = await createPlanPackage(owner, {
        planId,
        name,
        definition: { classification: "PLANNED_CHANGE", status: "failed" },
        documents: { "context.md": `# ${name}\n`, "validation.md": "" },
    });
    const input = await capturePlanPackageInput(owner, planId);
    await updatePlanPackageMetadata(owner, planId, created.metadata.revision, {
        workflow: {
            attempt: {
                personalOwner: owner.personalOwner.identity,
                repositoryId: owner.repositoryId,
                repositoryRoot,
                attemptId,
                input: { inputs: [input], definitionHash: "1".repeat(64) },
            },
        },
    });
    const plan = await readPlanPackage(owner, { planId });
    ok(plan.kind === "loaded");
    return { plan, planId, attemptId };
}

for (const receiptState of ["missing", "completed", "conflicting", "stale Plan"] as const)
    test(`the mounted store verifies historical recreation with ${receiptState === "stale Plan" ? "a newer Plan revision" : `a ${receiptState} receipt`}`, async () => {
        const fixture = await realpath(await mkdtemp(join(tmpdir(), "retained-recreation-")));
        const root = await realpath(await repository.checkout());
        const remoteHome = join(fixture, "remote-home");
        const replacementPath = join(fixture, "replacement");
        try {
            await mkdir(remoteHome);
            const local = await projects.checkout.admit(root);
            ok(local.kind === "existing");
            const owner = await projects.home.register({ ...local.identity, displayName: "Retained recreation" });
            const personalOwner = { kind: "managed-remote" as const, identity: owner.personalOwner.identity };
            const planName = "recreate";
            const { plan, planId, attemptId } = await reserve(owner, root, planName);
            const operationId = crypto.randomUUID();
            const replacementAttemptId = "a283f067";
            const branch = "replacement";
            const originalBranch = "discarded";
            const baseBranch = await git(root, ["branch", "--show-current"]);
            const baseCommit = await git(root, ["rev-parse", "HEAD"]);
            const baseTree = await git(root, ["rev-parse", "HEAD^{tree}"]);
            const expectedRevision = packageWorkflowRevision(plan);
            await git(root, ["worktree", "add", "-b", branch, replacementPath, baseCommit]);
            const runtime = await projects.launch.withContext(
                { executionAccountHome: remoteHome, personalOwner },
                async () => {
                    const admitted = await projects.checkout.admit(root);
                    ok(admitted.kind === "existing");
                    await addEntry(root, {
                        id: replacementAttemptId,
                        planId,
                        planName,
                        path: replacementPath,
                        branch,
                        baseBranch,
                        baseRef: baseBranch,
                        baseCommit,
                        baseTree,
                        status: "active",
                        createdAt: "2026-01-01T00:00:00Z",
                        updatedAt: "2026-01-01T00:00:00Z",
                    });
                    return resolveProjectRuntimeLayout(root).selected.transitionJournalsDir;
                },
            );
            const original = {
                id: attemptId,
                planId,
                planName,
                path: join(fixture, "discarded"),
                branch: originalBranch,
                baseBranch,
                baseCommit,
                status: "active" as const,
            };
            const replacement = { worktreeId: replacementAttemptId, path: replacementPath, branch, baseCommit };
            const record: TransitionJournalRecord = {
                version: 1,
                operation: "recovery_recreate",
                transitionId: operationId,
                state: "applying",
                planName,
                resources: [
                    { kind: "plan", id: planName },
                    { kind: "attempt", id: attemptId },
                ],
                intendedPostconditions: {
                    managedRecreation: { originalAttemptId: attemptId, replacementAttemptId, baseCommit, baseBranch },
                },
                beforeFacts: {
                    plan: { planId, revision: expectedRevision },
                    worktreeRegistry: [{ id: attemptId, entry: original }],
                },
                completedEffects: [
                    { effect: "recovery_recreate_prepared", proof: { worktreeId: attemptId } },
                    { effect: "recovery_discard_registry_settled", proof: { worktreeId: attemptId, retained: false } },
                    { effect: "recovery_recreate_git_worktree_created", proof: replacement },
                    { effect: "recovery_recreate_registry_settled", proof: replacement },
                ],
            };
            const path = join(runtime, `${operationId}.json`);
            const originalBytes = JSON.stringify(record);
            await mkdir(runtime, { recursive: true });
            await writeFile(path, originalBytes);
            const evaluate = `
            import { configureRemotePersonalResources } from "@runwield/resources/personal";
            import { executionRecoveryEvidence } from "@runwield/plans/execution-recovery-evidence";
            configureRemotePersonalResources(${JSON.stringify({
                globalRoot: join(owner.executionAccountHome, ".wld"),
                personalOwner,
            })});
            await executionRecoveryEvidence.reconcileRetainedRecreation(${JSON.stringify(root)}, ${JSON.stringify(planName)}, ${JSON.stringify(planId)});
        `;
            const run = () =>
                captureForegroundProcess(process.execPath, {
                    args: ["-e", evaluate],
                    cwd: new URL("../..", import.meta.url).pathname,
                    env: { ...process.env, HOME: remoteHome, WLD_TEST_SANDBOX_HOME: remoteHome },
                });
            const canonical = projects.home.inspect(owner.projectId, owner.repositoryId);
            const directory = planOperationReceiptDirectory(canonical);
            const receipt = {
                binding: {
                    projectId: owner.projectId,
                    repositoryId: owner.repositoryId,
                    ownerId: operationHash(owner.personalOwner.identity),
                },
                command: {
                    kind: "recover-execution",
                    operationId,
                    planId,
                    expectedRevision,
                    attemptId,
                    replacementAttemptId,
                    action: "recreate",
                    controllerRevision: null,
                },
            };
            const digest = operationDigest(JSON.stringify(receipt));
            const { workflow } = plan.metadata;
            ok(workflow?.attempt);
            if (receiptState === "completed") {
                const updated = await updatePlanPackageMetadata(canonical, planId, plan.metadata.revision, {
                    definition: { ...plan.metadata.definition, status: "ready_for_work" },
                    workflow: { ...workflow, attempt: { ...workflow.attempt, attemptId: replacementAttemptId } },
                });
                await runReceiptedOperation(directory, operationId, digest, planId, () =>
                    Promise.resolve({ revision: packageWorkflowRevision({ ...plan, metadata: updated }) }),
                );
                await git(replacementPath, ["commit", "--allow-empty", "-m", "Advance the replacement"]);
                const advanced = await git(replacementPath, ["rev-parse", "HEAD"]);
                ok(advanced !== baseCommit);
                const failed = await run();
                equal(failed.success, false);
                ok(new TextDecoder().decode(failed.stderr).includes("recorded execution branch and baseline"));
                equal(await readFile(path, "utf8"), originalBytes);
                equal(await git(replacementPath, ["rev-parse", "HEAD"]), advanced);
                equal(await git(replacementPath, ["branch", "--show-current"]), branch);
                const unchanged = await readPlanPackage(projects.home.inspect(owner.projectId, owner.repositoryId), {
                    planId,
                });
                ok(unchanged.kind === "loaded");
                deepEqual(unchanged.metadata, updated);
                await git(replacementPath, ["reset", "--hard", baseCommit]);
            }
            if (receiptState === "conflicting") {
                await runReceiptedOperation(directory, operationId, "0".repeat(64), planId, () =>
                    Promise.resolve({ revision: expectedRevision }),
                );
                const stopped = await run();
                equal(stopped.success, false);
                ok(new TextDecoder().decode(stopped.stderr).includes("already bound to a different request"));
                equal(await readFile(path, "utf8"), originalBytes);
                const unchanged = await readPlanPackage(projects.home.inspect(owner.projectId, owner.repositoryId), {
                    planId,
                });
                ok(unchanged.kind === "loaded");
                deepEqual(unchanged.metadata, plan.metadata);
                return;
            }

            if (receiptState === "stale Plan") {
                const changed = await updatePlanPackageMetadata(canonical, planId, plan.metadata.revision, {
                    definition: { ...plan.metadata.definition, status: "implemented" },
                });
                const stopped = await run();
                equal(stopped.success, false);
                ok(new TextDecoder().decode(stopped.stderr).includes("original reservation changed"));
                equal(await readFile(path, "utf8"), originalBytes);
                const unchanged = await readPlanPackage(projects.home.inspect(owner.projectId, owner.repositoryId), {
                    planId,
                });
                ok(unchanged.kind === "loaded");
                deepEqual(unchanged.metadata, changed);
                equal(inspectOperationReceipt(directory, operationId, planId, digest).status, "unavailable");
                return;
            }
            const recovered = await run();
            equal(recovered.success, true, new TextDecoder().decode(recovered.stderr));
            await rejects(readFile(path), { code: "ENOENT" });
            equal(await git(replacementPath, ["rev-parse", "HEAD"]), baseCommit);
            const disk = await readPlanPackage(projects.home.inspect(owner.projectId, owner.repositoryId), { planId });
            ok(disk.kind === "loaded");
            equal(disk.metadata.definition.status, "ready_for_work");
            deepEqual(disk.metadata.workflow?.attempt, { ...workflow.attempt, attemptId: replacementAttemptId });
            equal(disk.metadata.revision, plan.metadata.revision + 1);
            equal(
                inspectOperationReceipt(directory, operationId, planId, digest).revision,
                packageWorkflowRevision(disk),
            );
            const repeated = await run();
            equal(repeated.success, true, new TextDecoder().decode(repeated.stderr));
            const current = await readPlanPackage(projects.home.inspect(owner.projectId, owner.repositoryId), {
                planId,
            });
            ok(current.kind === "loaded");
            deepEqual(current.metadata, disk.metadata);
        } finally {
            await rm(root, { recursive: true, force: true });
            await rm(fixture, { recursive: true, force: true });
        }
    });
