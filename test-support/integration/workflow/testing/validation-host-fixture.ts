import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { setCustomSetting, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { projects } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import type {
    HostTurnValidationResult,
    ValidationHostRequest,
    ValidationHostResume,
} from "@runwield/workflow/host-contract";
import { parseDiffFiles } from "@runwield/workflow/review";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { defineGitFixture, git } from "../../../git-test-fixture.ts";
import { bunRunArgs } from "../../../runtime-source-args.ts";
import { runHostValidation } from "./run-host-validation.ts";

const base = defineGitFixture(async (cwd) => {
    await writeFile(join(cwd, ".gitignore"), ".wld/\nmarker\nci-count\n");
    await writeFile(join(cwd, "implementation.ts"), "export const value = 0;\n");
    await writeFile(join(cwd, "verify.sh"), "#!/bin/sh\nprintf 'ci\\n' >> ci-count\ntest -f marker\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "Base"]);
});

interface HostFixtureOptions {
    nonGit?: boolean;
    command?: string | null;
    setupCommand?: string;
    codeReview?: "none" | "ask" | "always";
    planMarkdown?: string;
    autoMerge?: boolean;
    recordMetrics?: boolean;
}

export async function hostFixture(options: HostFixtureOptions = {}) {
    const folder = options.nonGit ? await mkdtemp(join(tmpdir(), "host-validation-")) : await base.checkout();
    const project = await projects.open(folder);
    const root = project.root;
    const store = openPlanStore(project);
    const plan = await store.plans.write({
        name: "host",
        body: options.planMarkdown ?? "# Host delivery\n\nSet the implementation value to 1.\n",
    });
    const approved = await store.plans.approve(plan.id, approvalHash(plan.body));
    if (options.recordMetrics) await setCustomSetting("workflowMetrics", true, "project", root);
    setExactProjectCustomSetting("codereview", options.codeReview ?? "always", root);
    if (options.setupCommand !== undefined)
        setExactProjectCustomSetting("worktree_setup_command", options.setupCommand, root);
    if (options.command !== null)
        await workflowValidationCommand.save(root, options.command ?? "sh verify.sh", "exact-project");
    if (options.nonGit) workflowExecutionPreferences.rememberNonGitConsent(root, "featurePlan");
    if (options.autoMerge)
        await workflowExecutionPreferences.update(root, "project", {
            key: "autoMergePlansIntoTargetBranch",
            enabled: true,
        });
    const workflow = await openCheckoutWorkflow({ cwd: root, planId: approved.id, planName: approved.name });
    const attempt = await workflow.startOrResume();
    const cwd = attempt.state.executionCwd!;
    await writeFile(join(cwd, "implementation.ts"), "export const value = 1; // implemented\n");
    if (options.nonGit) await writeFile(join(cwd, "verify.sh"), "printf 'ci\\n' >> ci-count; test -f marker\n");
    await attempt.acceptCompletion({ executionReport: "Set the value to one." });
    await attempt.release();
    const ref = { projectRoot: root, planName: plan.name };
    return {
        root,
        project,
        store,
        planId: plan.id,
        planName: plan.name,
        attemptId: attempt.state.executionId!,
        cwd,
        turn: (resume?: ValidationHostResume) => runHostValidation({ ...ref, resume }),
        async processTurn(resume?: ValidationHostResume) {
            const path = fileURLToPath(new URL("./validation-host-process.ts", import.meta.url));
            const result = await captureForegroundProcess(process.execPath, {
                cwd: root,
                args: bunRunArgs(path, JSON.stringify({ ...ref, resume })),
            });
            const stdout = new TextDecoder().decode(result.stdout);
            assert.equal(result.code, 0, stdout + new TextDecoder().decode(result.stderr));
            const line = stdout.split("\n").find((entry) => entry.startsWith("HOST_RESULT="));
            assert.ok(line, stdout);
            return JSON.parse(line.slice("HOST_RESULT=".length)) as HostTurnValidationResult;
        },
        async dispose() {
            if (!options.nonGit) await git(root, ["worktree", "remove", "--force", cwd]).catch(() => {});
            await rm(folder, { recursive: true, force: true });
        },
    };
}

export type HostFixture = Awaited<ReturnType<typeof hostFixture>>;

export function hostRequest<K extends ValidationHostRequest["kind"]>(
    result: HostTurnValidationResult,
    kind: K,
): Extract<ValidationHostRequest, { kind: K }> {
    assert.equal(result.kind, "host_request", JSON.stringify(result));
    assert.equal(result.request.kind, kind);
    return result.request as Extract<ValidationHostRequest, { kind: K }>;
}

export function coverage(request: Extract<ValidationHostRequest, { kind: "reviewer" }>) {
    return parseDiffFiles(request.requiredScope === "full" ? request.fullDiff : request.repairDiff).map((file) => ({
        scope: request.requiredScope,
        path: file.path,
        start: 0,
        end: file.byteLength,
    }));
}

export function complete(request: Extract<ValidationHostRequest, { kind: "repair" }>): ValidationHostResume {
    return { kind: "task_completed", identity: request.identity, report: "Fixed the finding." };
}
