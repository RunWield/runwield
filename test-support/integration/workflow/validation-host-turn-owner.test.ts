import { seedPlanState } from "../../../src/shared/testing/plan-state-fixture.ts";
import { test } from "node:test";
import { getCwd } from "../../../src/constants.ts";
import { spawnNativeProcess } from "@runwield/resources/process";
import { mkdir, mkdtemp, rm, writeFile as fsWriteFile, stat as fsStat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { agentRegistry } from "@runwield/agents";
import { assertEquals, assertExists, assertRejects } from "../../assertions.ts";
import { join } from "node:path";
import { getLockHostname } from "@runwield/resources/locks";
import { ok, rejects, throws } from "node:assert/strict";

import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { ValidationHostShutdown } from "@runwield/workflow/host-contract";
import { createValidationProgress, type ValidationWorkflowState } from "@runwield/workflow/state";
import { createHostTurnValidationPorts } from "@runwield/workflow/validation-host-composition";
import { validationAttempt } from "@runwield/workflow/validation-attempt";
import { complete, hostFixture, hostRequest } from "./testing/validation-host-fixture.ts";

import process from "node:process";

test("host workers keep separate validation state, check shutdown, and refuse interactive operations", () => {
    const projectRoot = getCwd();
    const controller = new AbortController();
    const worker = createHostTurnValidationPorts({ projectRoot, signal: controller.signal });
    worker.session.assertLive();
    throws(() => worker.localCI.run({ cwd: projectRoot }), /Host-turn CI is owned by the engine/);
    throws(() => worker.session.continueLastRepairTurn("Resume an interactive repair"), /unsupported host-turn wait/);

    const workflow: ValidationWorkflowState = { planName: "first", triageMeta: {}, executionAgent: "engineer" };
    const progress = createValidationProgress({ kind: "workflow", stage: "merge" });
    worker.session.setActiveWorkflow(workflow);
    worker.session.setCurrentProgress(progress);
    const second = createHostTurnValidationPorts({ projectRoot });
    assertEquals(worker.session.getActiveWorkflow(), workflow);
    assertEquals(worker.session.getCurrentProgress(), progress);
    assertEquals(second.session.getActiveWorkflow(), null);
    assertEquals(second.session.getCurrentProgress(), undefined);

    controller.abort();
    throws(() => worker.session.assertLive(), ValidationHostShutdown);
    second.session.assertLive();
});

test("an aborted host cannot claim validation through a resumed attempt", async () => {
    const fixture = await hostFixture();
    try {
        const workflow = await openCheckoutWorkflow({ cwd: fixture.root, planName: "p" });
        const attempt = await workflow.resumeAttempt();
        const checkpoint = await fixture.checkpointBytes();
        const evidence = await fixture.evidence();

        await rejects(attempt.advanceHostValidation({ signal: AbortSignal.abort() }), ValidationHostShutdown);

        assertEquals(await fixture.checkpointBytes(), checkpoint);
        assertEquals(await fixture.evidence(), evidence);
        assertEquals(await fixture.ciCount(), 0);
        hostRequest(await attempt.advanceHostValidation(), "repair");
        assertEquals(await fixture.ciCount(), 1);
    } finally {
        await fixture.close();
    }
});

test("a resumed repair claim separates the accepted report from its settled operation", async () => {
    const fixture = await hostFixture();
    const liveness = { kind: "host" as const };
    try {
        const repair = hostRequest(await fixture.turn(), "repair");
        const args = { projectRoot: fixture.root, planName: "p", hostResume: complete(repair) };
        await checkoutPlanAccess.withWorkflow(fixture.root, "p", async () => {
            const admission = await validationAttempt.resumeHostResponse(args, liveness);
            assertEquals(admission, { taskCompletionId: repair.repairGeneration });
            const ready = (await fixture.plan()).attrs.validationCheckpoint;
            assertEquals(ready?.state, "ready");
            assertEquals(ready?.repairCompletedOperationId, repair.repairGeneration);
            assertEquals(ready?.lastSettledOperationId, undefined);

            const restart = { projectRoot: fixture.root, planName: "p" };
            const claim = await validationAttempt.claim(restart, liveness);
            ok(claim.kind === "claimed");
            assertEquals(claim.pendingRepairCompletionId, repair.repairGeneration);
            const resumed = { ...restart, taskCompletionId: claim.pendingRepairCompletionId };
            assertEquals(claim.claimedFromState, "ready");
            assertEquals(claim.checkpoint.generation, repair.identity.generation);
            assertEquals(claim.checkpoint.ownerPid, process.pid);
            assertEquals((await validationAttempt.claim(resumed, liveness)).kind, "active");

            await validationAttempt.settle(
                resumed,
                claim,
                { kind: "paused", projectRoot: fixture.root, planName: "p" },
                liveness,
            );
            const settled = (await fixture.plan()).attrs.validationCheckpoint;
            assertEquals(settled?.state, "paused");
            assertEquals(settled?.ownerPid, undefined);
            assertEquals(settled?.lastSettledOperationId, repair.repairGeneration);
            assertEquals((await validationAttempt.claim(resumed, liveness)).kind, "settled_completion");
        });
        assertEquals(await fixture.ciCount(), 1);
    } finally {
        await fixture.close();
    }
});

test("host turns keep their presentation cache separate from the Session registry", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "runwield-host-turn-agent-"));
    const router = agentRegistry.ids.primary.ROUTER;
    const definitions = join(projectRoot, ".wld", "agents");
    const definition = join(definitions, `${router}.md`);
    try {
        await mkdir(definitions, { recursive: true });
        await fsWriteFile(definition, "---\nname: Session Router\n---\nRouter prompt.");
        await agentRegistry.get(router, projectRoot);

        await fsWriteFile(definition, "---\nname: Host Router\n---\nRouter prompt.");
        assertEquals(agentRegistry.displayName(router, projectRoot), "Session Router");
        assertEquals(
            createHostTurnValidationPorts({ projectRoot }).session.getAgentDisplayName(router, projectRoot),
            "Host Router",
        );

        await fsWriteFile(definition, "---\nname: Updated Router\n---\nRouter prompt.");
        await agentRegistry.get(router, projectRoot);
        assertEquals(agentRegistry.displayName(router, projectRoot), "Updated Router");
        assertEquals(
            createHostTurnValidationPorts({ projectRoot }).session.getAgentDisplayName(router, projectRoot),
            "Host Router",
        );
    } finally {
        await rm(projectRoot, { recursive: true, force: true });
    }
});

for (const state of ["awaiting_repair", "ready", "paused"] as const) {
    test(`a live validation owner retains a saved ${state} checkpoint`, async () => {
        const fixture = await hostFixture();
        try {
            const repair = hostRequest(await fixture.processTurn(), "repair");
            const plan = await fixture.plan();
            const pending = plan.attrs.validationCheckpoint;
            assertExists(pending);
            await seedPlanState(
                fixture.cwd,
                "p",
                {
                    validationCheckpoint: {
                        ...pending,
                        state,
                        ownerPid: process.pid,
                        ownerHostname: getLockHostname(),
                    },
                },
                plan.attrs,
                {
                    expectedRevision: plan.revision,
                    expectedControllerRevision: plan.controllerRevision,
                },
            );
            const checkpoint = await fixture.checkpointBytes();
            const evidence = await fixture.evidence();
            const active = await fixture.processTurn();
            assertEquals(active.kind, "paused");
            if (active.kind === "paused") assertEquals(active.recovery?.code, "validation_owner_active");
            const completion = await fixture.processTurn(complete(repair));
            assertEquals(completion.kind, "paused");
            if (completion.kind === "paused") assertEquals(completion.recovery?.code, "validation_owner_active");
            await assertRejects(() =>
                validationAttempt.recordRepairCompletion({
                    projectRoot: fixture.cwd,
                    planName: "p",
                    repairGeneration: repair.repairGeneration,
                    report: "Must not release the live owner.",
                }),
            );
            assertEquals(await fixture.checkpointBytes(), checkpoint);
            assertEquals(await fixture.ciCount(), 1);
            assertEquals(await fixture.evidence(), evidence);
        } finally {
            await fixture.close();
        }
    });
}

for (const changedOwnerField of ["ownerPid", "ownerHostname"] as const) {
    test(`validation settlement cannot release a changed ${changedOwnerField}`, async () => {
        const fixture = await hostFixture({ command: "sh slow-ci.sh" });
        const holder = spawnNativeProcess(process.execPath, {
            args: ["--eval", "await new Promise(resolve => setTimeout(resolve, 60000))"],
            stdout: "null",
            stderr: "null",
            cwd: getCwd(),
            stdin: "null",
        });
        let turn: ReturnType<typeof fixture.turn> | undefined;
        try {
            await fsWriteFile(
                join(fixture.cwd, "slow-ci.sh"),
                "printf ci\\n >> ci-count\ntouch ci-started\nwhile [ ! -f ci-release ]; do sleep 0.05; done\nexit 0\n",
            );
            turn = fixture.turn();
            const deadline = Date.now() + 30000;
            while (
                !(await fsStat(join(fixture.cwd, "ci-started")).then(
                    () => true,
                    () => false,
                ))
            ) {
                if (Date.now() > deadline) throw new Error("CI did not start.");
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            const plan = await fixture.plan();
            const checkpoint = plan.attrs.validationCheckpoint;
            assertExists(checkpoint);
            assertEquals(checkpoint.ownerPid, process.pid);
            const replacement = {
                ...checkpoint,
                ...(changedOwnerField === "ownerPid" ? { ownerPid: holder.pid } : { ownerHostname: "new-owner-host" }),
            };
            await seedPlanState(fixture.cwd, "p", { validationCheckpoint: replacement }, plan.attrs, {
                expectedRevision: plan.revision,
                expectedControllerRevision: plan.controllerRevision,
            });
            await fsWriteFile(join(fixture.cwd, "ci-release"), "release");
            hostRequest(await turn, "reviewer");
            const saved = (await fixture.plan()).attrs.validationCheckpoint;
            assertEquals(saved?.generation, replacement.generation);
            assertEquals(saved?.ownerPid, replacement.ownerPid);
            assertEquals(saved?.ownerHostname, replacement.ownerHostname);
            assertEquals(await fixture.ciCount(), 1);
        } finally {
            await fsWriteFile(join(fixture.cwd, "ci-release"), "release").catch(() => {});
            await turn?.catch(() => {});
            holder.kill();
            await holder.status;
            await fixture.close();
        }
    });
}
