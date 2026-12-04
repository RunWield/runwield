import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { recordPlanEvent } from "../testing/plan-state-fixture.ts";
import { ProjectStoreClient, type ProjectStoreBinding } from "@runwield/plans/project-store-wire";
import { authenticatedProjectStoreRequest } from "./project-store-request.ts";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { HostedSession } from "@runwield/session-runtime/host";
import { createPlanWrittenTool } from "../../tools/plan-written.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { equal, ok, rejects } from "node:assert/strict";
import { writeFile, readFile } from "node:fs/promises";
import { remoteBackgroundTaskLogDirectory } from "@runwield/session-runtime/background-tasks";
import { join } from "node:path";
import { stdinStream } from "../../testing/stdin-stream.ts";
import { processLines } from "./remote-runtime-lines.ts";
import { activateRemoteProjectOwner } from "./managed-project-owner.ts";
import type { RemoteInteractiveConfig } from "./entry.ts";
import {
    openPlanStoreForCheckout,
    readPlanRecordingContext,
    readRecordingPublication,
} from "../../plan-store/index.ts";
import {
    checkoutPlanAccess,
    PlanAccessMismatchError,
    type PlanExecutionContext,
} from "@runwield/plans/checkout-access";
import { captureForegroundProcess } from "@runwield/resources/process";
import { runValidationAttempt } from "../workflow/validation-supervisor.ts";
import { setExactProjectCustomSetting } from "../settings.ts";
import { retryWorkRecordForPlan } from "../work-records/auto-generation.ts";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";

const lines = processLines(stdinStream());
const input: Pick<RemoteInteractiveConfig, "cwd" | "resources" | "connection"> & {
    foreignAttempt?: PlanExecutionContext;
    evidencePort: number;
} = JSON.parse((await lines.read()).value || "{}");
await lines.cancel();
const clear = await activateRemoteProjectOwner(input);
try {
    const planningSession = new HostedSession({ id: "managed-planner", cwd: input.cwd });
    const body = "# In-place result\n";
    let reviewedPlanId: string | undefined;
    planningSession.setInteractionAdapter({
        requestInteraction(request) {
            equal(request.type, "plan_review");
            const id = request._meta?.planId;
            ok(typeof id === "string" && id.length > 0);
            reviewedPlanId = id;
            return { outcome: "canceled" };
        },
    });
    try {
        const submitted = await createPlanWrittenTool({ hostedSession: planningSession }).execute(
            "create-managed-plan",
            {
                planName: "in-place",
                contextMarkdown: body,
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
            undefined,
            undefined,
            {} as ExtensionToolContext,
        );
        ok(reviewedPlanId, JSON.stringify(submitted));
        const authored = await checkoutPlanDocuments.open(input.cwd).byId(reviewedPlanId);
        equal(authored.body, body);
        equal(authored.attrs.status, "draft");
    } finally {
        planningSession.dispose();
    }
    workflowExecutionPreferences.rememberNonGitConsent(input.cwd, "featurePlan");
    setExactProjectCustomSetting("verification_command", "test -f result.txt", input.cwd);
    setExactProjectCustomSetting("codereview", "none", input.cwd);
    await checkoutPlanAccess.withWorkflow(input.cwd, "in-place", async () => {
        for (const [event, currentStatus] of [
            ["review_approved", "draft"],
            ["readiness_passed", "approved"],
        ] as const)
            await recordPlanEvent({ cwd: input.cwd, planName: "in-place", event, currentStatus });
        const ready = await checkoutPlanDocuments.open(input.cwd).load("in-place");
        ok(ready);
        const workflow = await openCheckoutWorkflow({
            cwd: input.cwd,
            planName: "in-place",
            planId: ready.attrs.planId,
        });
        const attempt = await workflow.startOrResume({ executionCheckout: input.cwd });
        const execution = attempt.state;
        equal(execution.executionMode, "non_git_in_place");
        const progress = await workflow.readProgress();
        ok(execution.packageAttemptId);
        equal(progress?.attemptId, execution.packageAttemptId);
        equal((await attempt.readProgress()).attemptId, execution.packageAttemptId);
        await rejects(workflow.readProgress({ attemptId: "another-attempt" }), /recorded execution attempt changed/i);
        equal(progress?.validation, undefined);
        await rejects(
            recordPlanEvent({
                cwd: input.cwd,
                planName: "in-place",
                event: "validation_passed",
                currentStatus: "reviewed",
                details: { worktreeId: "another-attempt", executionMode: "non_git_in_place" },
            }),
        );
        await writeFile(join(input.cwd, "result.txt"), "Completed in place.\n");
        const savedAttempt = await checkoutPlanAccess.captureExecutionContext("in-place");
        ok(savedAttempt);
        await attempt.acceptCompletion({});
        const reconnect = await captureForegroundProcess(process.execPath, {
            cwd: input.cwd,
            args: [new URL("./managed-store-reconnect-client.ts", import.meta.url).pathname],
            stdinText: JSON.stringify({ ...input, savedAttempt, expectedPlanName: "in-place" }) + "\n",
        });
        equal(reconnect.code, 0, new TextDecoder().decode(reconnect.stderr));
        if (input.foreignAttempt) {
            const before = await checkoutPlanDocuments.open(input.cwd).load("in-place");
            let entered = false;
            await rejects(
                checkoutPlanAccess.resumeAttempt(
                    input.cwd,
                    input.foreignAttempt.packageSelection,
                    input.foreignAttempt.packageAttemptId,
                    () => {
                        entered = true;
                        return Promise.resolve();
                    },
                    "in-place",
                ),
                (error) => error instanceof PlanAccessMismatchError && /different owner/.test(error.message),
            );
            equal(entered, false);
            equal((await checkoutPlanDocuments.open(input.cwd).load("in-place"))?.revision, before?.revision);
        }
        let result = await runValidationAttempt({
            projectRoot: input.cwd,
            planName: "in-place",
            runtime: { kind: "host" },
        });
        equal(
            result.kind,
            "host_request",
            JSON.stringify(result) +
                (await readFile(
                    join(remoteBackgroundTaskLogDirectory()!, "debug/validation-errors.jsonl"),
                    "utf8",
                ).catch(() => "")),
        );
        ok(result.hostRequest?.kind === "recorder", JSON.stringify(result));
        const reviewed = await checkoutPlanDocuments.open(input.cwd).load("in-place");
        ok(reviewed?.attrs.planId);
        const endpoint = `http://127.0.0.1:${input.connection.port}`;
        const admission = await fetch(`${endpoint}/project-store/admit`, {
            method: "POST",
            headers: { Authorization: `Bearer ${input.connection.credential}` },
        });
        equal(admission.status, 200);
        const binding: ProjectStoreBinding = await admission.json();
        const owner = new ProjectStoreClient(
            authenticatedProjectStoreRequest(endpoint, input.connection.credential),
            binding,
        );
        await rejects(
            owner.execute({
                kind: "settle-in-place",
                planId: reviewed.attrs.planId,
                operationId: crypto.randomUUID(),
                expectedRevision: reviewed.revision,
                attemptId: "another-attempt",
            }),
            /409/,
        );
        await rejects(
            owner.execute({
                kind: "execution-checkpoint",
                planId: reviewed.attrs.planId,
                operationId: crypto.randomUUID(),
                expectedRevision: reviewed.revision,
                attemptId: "another-attempt",
                checkpoint: { event: "validation_passed", details: {} },
            }),
            /409/,
        );
        equal((await checkoutPlanDocuments.open(input.cwd).load("in-place"))?.revision, reviewed.revision);
        result = await runValidationAttempt({
            projectRoot: input.cwd,
            planName: "in-place",
            runtime: { kind: "host" },
            hostResume: {
                kind: "recorder",
                identity: result.hostRequest.identity,
                sections: JSON.stringify({ title: "In-place delivery", summary: "Completed managed non-Git work." }),
            },
        });
        equal(
            result.kind,
            "verified",
            JSON.stringify(result) +
                (await readFile(
                    join(remoteBackgroundTaskLogDirectory()!, "debug/validation-errors.jsonl"),
                    "utf8",
                ).catch(() => "")),
        );
        const completed = await checkoutPlanDocuments.open(input.cwd).load("in-place");
        equal(completed?.attrs.status, "verified");
        equal(completed?.attrs.executionMode, "non_git_in_place");
        equal(completed?.attrs.deliveryEvidence?.mode, "non_git_in_place");
        ok(!completed?.attrs.validatedCommit);
        ok(!completed?.attrs.validationCheckpoint);
        const recording = await readPlanRecordingContext(input.cwd, "in-place", false);
        ok(recording?.publishedReference);
        const published = await readRecordingPublication(input.cwd, "in-place", recording.publishedReference);
        equal(published.validatedCommit, "");
        equal(published.targetBranch, "");
        equal(published.copies.length, 0);
        const settledAgain = await owner.execute({
            kind: "settle-in-place",
            planId: reviewed.attrs.planId,
            operationId: crypto.randomUUID(),
            expectedRevision: reviewed.revision,
            attemptId: recording.publishedReference.attemptId,
        });
        ok("status" in settledAgain.result && settledAgain.result.status === "completed");
        equal(
            (await checkoutPlanDocuments.open(input.cwd).load("in-place"))?.attrs.verifiedAt,
            completed?.attrs.verifiedAt,
        );
        const recordId = completed?.attrs.workRecord?.recordId;
        ok(recordId);
        const indexEvidence = async (method: "DELETE" | "POST") => {
            const response = await fetch(`http://127.0.0.1:${input.evidencePort}`, {
                method,
                body: JSON.stringify({ binding, recordId }),
            });
            equal(response.status, 200, await response.clone().text());
            return await response.json();
        };
        equal(await indexEvidence("DELETE"), 1);
        const recovered = await checkoutWorkRecords.settleInPlace(
            input.cwd,
            "in-place",
            {
                run() {
                    throw new Error("Managed Work Record recovery must index on the personal owner.");
                },
            },
            { expectedPlanId: reviewed.attrs.planId },
        );
        equal(recovered?.recordId, recordId);
        equal(await indexEvidence("POST"), 1);
        const source = await checkoutWorkRecords.preparePublishedSource(input.cwd, "in-place");
        equal(source?.body, "# In-place result\n");
        equal(source?.attrs.status, "verified");
        const store = openPlanStoreForCheckout(input.cwd);
        ok(store);
        const records = await store.workRecords.list();
        equal(records.length, 1);
        equal(records[0].attrs.status, "approved");
        const record = await store.workRecords.read(records[0].attrs.recordId.toUpperCase());
        equal(record?.markdown, records[0].markdown);
        ok(record && !("path" in record));
        equal(await store.workRecords.read(crypto.randomUUID()), null);
        const retried = await retryWorkRecordForPlan({
            cwd: input.cwd,
            planName: "in-place",
            mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
            runRecorderStep: () => {
                throw new Error("Accepted Recorder sections must survive in-place completion.");
            },
        });
        equal(retried.recordId, records[0].attrs.recordId);
        console.log(
            JSON.stringify({ planId: completed?.attrs.planId, recordId: records[0].attrs.recordId, savedAttempt }),
        );
    });
} finally {
    clear();
}
