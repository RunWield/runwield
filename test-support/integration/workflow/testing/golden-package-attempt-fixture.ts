import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { recordPlanEvent, seedPlanController } from "../../plans/testing/plan-state-fixture.ts";

interface SeededProjectFile {
    path: string;
    text: string;
}

export interface GoldenSeedPackageAttemptAction {
    type: "seedPackageAttempt";
    planName: string;
    status: "in_progress" | "implemented" | "reviewed";
    files?: SeededProjectFile[];
    interruptedCiRepair?: boolean;
}

/** Arrange a saved attempt through the real workflow before the TUI opens the Plan. */
export async function seedGoldenPackageAttempt(
    root: string,
    { planName, status, files, interruptedCiRepair }: GoldenSeedPackageAttemptAction,
    git: (args: string[], cwd: string) => Promise<string>,
): Promise<string> {
    return await checkoutPlanAccess.withWorkflow(root, planName, async () => {
        const plan = await checkoutPlanDocuments.open(root).load(planName);
        if (!plan) throw new Error(`Expected a saved Plan named ${planName}.`);
        const workflow = await startActiveExecutionWorkflow({
            cwd: root,
            planName,
            currentStatus: "ready_for_work",
            triageMeta: plan.attrs,
        });
        const { executionCwd, packageAttemptId: attemptId } = workflow;
        if (!attemptId || !executionCwd || executionCwd === root)
            throw new Error(`Expected a saved Git worktree attempt for ${planName}.`);

        if (files?.length) {
            for (const file of files) {
                const path = join(executionCwd, file.path);
                await mkdir(dirname(path), { recursive: true });
                await writeFile(path, file.text);
            }
            await git(["add", "--", ...files.map((file) => file.path)], executionCwd);
            await git(["commit", "-m", `Seed ${planName} implementation`], executionCwd);
        }
        if (status === "in_progress") return attemptId;

        const attempt = await (await openCheckoutWorkflow({ cwd: root, planName })).resumeAttempt({ attemptId });
        await attempt.acceptCompletion({});
        if (status === "reviewed") {
            await recordPlanEvent({
                cwd: root,
                planName,
                event: "mechanical_validation_passed",
                currentStatus: "implemented",
            });
            await recordPlanEvent({
                cwd: root,
                planName,
                event: "semantic_review_passed",
                currentStatus: "implemented",
            });
        }
        if (interruptedCiRepair) {
            await seedPlanController(
                root,
                { planName, planId: plan.attrs.planId },
                {
                    validationCheckpoint: {
                        version: 1,
                        attemptId,
                        generation: `golden-${planName}-remembered-phase`,
                        expectedStatus: "implemented",
                        nextPhase: "mechanical",
                        state: "awaiting_repair",
                        repairKind: "ci",
                        repairGeneration: `golden-${planName}-lost-ci-repair`,
                        ownerPid: 1,
                        ownerHostname: "golden-lost-host",
                        updatedAt: new Date().toISOString(),
                    },
                },
            );
        }
        return attemptId;
    });
}
