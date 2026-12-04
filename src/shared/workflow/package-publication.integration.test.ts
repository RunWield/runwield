import { recordPlanEvent } from "../testing/plan-state-fixture.ts";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { listFixturePlanHistory, readFixtureMilestone } from "../testing/plan-query-fixture.ts";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { equal, ok, rejects } from "node:assert/strict";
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
import { preparePublishedWorkRecordSource } from "../../plan-store/index.ts";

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
                        const source = await preparePublishedWorkRecordSource(f.root, "one");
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

for (const child of [false, true]) {
    test(`non-Git package validation retains in-place proof and Sequence completion ${child}`, async () => {
        const { tmpdir } = await import("node:os");
        const { rememberNonGitExecutionConsent } = await import("../non-git-execution-consent.ts");
        const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "package-in-place-")));
        try {
            const admitted = await projects.checkout.admit(root);
            ok(admitted.kind === "existing");
            const identity = admitted.identity;
            await rememberNonGitExecutionConsent("featurePlan", root);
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
                let result = await runValidationAttempt({
                    projectRoot: root,
                    planName: "one",
                    runtime: { kind: "host" },
                });
                if (result.kind === "host_request" && result.hostRequest?.kind === "recorder") {
                    result = await runValidationAttempt({
                        projectRoot: root,
                        planName: "one",
                        runtime: { kind: "host" },
                        hostResume: {
                            kind: "recorder",
                            identity: result.hostRequest.identity,
                            sections: JSON.stringify({
                                title: "In-place outcome",
                                summary: "Completed explicit non-Git work.",
                            }),
                        },
                    });
                }
                equal(result.kind, "verified", JSON.stringify(result));
                const settled = await read(identity);
                equal(settled.metadata.workflow?.delivery?.mode, "non_git_in_place");
                equal(settled.metadata.workflow?.delivery?.publishedCommit, "");
                equal(settled.metadata.definition.status, "verified");
                ok(workflow.packageAttemptId);
                equal((await attempt.readProgress()).attemptId, workflow.packageAttemptId);
                const reopened = await planWorkflow.resumeAttempt({ attemptId: workflow.packageAttemptId });
                equal((await reopened.readProgress()).status, "verified");
                if (child) {
                    const parent = await readPlanPackage(identity, { planId: "parent" });
                    ok(parent.kind === "loaded");
                    equal(parent.metadata.definition.status, "verified");
                    equal((await preparePublishedWorkRecordSource(root, "one"))?.planId, "parent");
                }
                await rejects(fs.access(join(root, "docs/plans/one.md")));
            });
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });
}
