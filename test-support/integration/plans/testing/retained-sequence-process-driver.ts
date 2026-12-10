import sync, { type PathLike } from "node:fs";
import fs from "node:fs/promises";
import { mock } from "bun:test";
import type { SequenceReviewDocument, SerializedPlanReviewVersion } from "@runwield/plans/live-review";
import type { ControllerRecord } from "@runwield/plans/controller-state";

export interface RetainedSequenceFaultRequest {
    cwd: string;
    boundary:
        | "first-write"
        | "accepted"
        | "editor-race"
        | "controller-race"
        | "receipted-accepted"
        | "receipted-committed"
        | "native-approval-authority"
        | "before-native-approval-authority";
    serialized?: SerializedPlanReviewVersion;
    controllerMember?: "parent" | "first-child";
}

export interface RetainedSequenceFaultObservation {
    approved: boolean;
    recoveryRequired: boolean;
    pending: number;
}

async function main() {
    const { cwd, boundary, serialized, controllerMember }: RetainedSequenceFaultRequest = JSON.parse(process.argv[2]);
    const native = boundary === "native-approval-authority" || boundary === "before-native-approval-authority";
    const receipted = native || boundary === "receipted-accepted" || boundary === "receipted-committed";
    let documents: SequenceReviewDocument[] = [];
    let controllerPath: string | undefined;
    const originalRenameSync = sync.renameSync;
    const originalRename = fs.rename;

    // Intercept the real file replacement before loading the checkout writer.
    mock.module("node:fs", () => ({
        ...sync,
        default: sync,
        renameSync(from: PathLike, to: PathLike) {
            const authority = native && String(to).includes("/sequence-approvals/");
            if (authority && boundary === "before-native-approval-authority") process.exit(86);
            originalRenameSync(from, to);
            if (authority) process.exit(86);
            if (boundary === "first-write" && String(to) === documents[0]?.planPath) process.exit(86);
            if (String(to) !== documents.at(-1)?.planPath) return;
            if (boundary === "editor-race") sync.appendFileSync(documents[0].planPath, "\nConcurrent editor text.\n");
            if (controllerPath) {
                const controller: ControllerRecord = JSON.parse(sync.readFileSync(controllerPath, "utf8"));
                controller.revision += 1;
                controller.state.validationPhase = "delivery";
                sync.writeFileSync(controllerPath, JSON.stringify(controller));
            }
        },
    }));
    fs.rename = async (from, to) => {
        const journal =
            (boundary === "accepted" || (receipted && !native)) && String(to).endsWith(".json")
                ? await fs.readFile(from, "utf8")
                : "";
        const stopsAfterAcceptance =
            journal.includes('"effect": "sequence_review_accepted"') &&
            (boundary !== "receipted-committed" || journal.includes('"state": "committed"'));
        await originalRename(from, to);
        if (stopsAfterAcceptance) process.exit(86);
    };

    const { projects } = await import("@runwield/projects");
    const { getHomeDir } = await import("@runwield/resources/home");
    const { withRetainedPlanFixture } = await import("./retained-plan-fixture.ts");
    const { applySequenceReviewDecision } = await import("./plan-query-fixture.ts");
    const { prepareSequenceReview } = await import("@runwield/plans/testing/retained-review");

    async function execute() {
        return await withRetainedPlanFixture(cwd, async () => {
            documents = await prepareSequenceReview(cwd, "sequence");
            if (boundary === "controller-race") {
                const { planFixtureControllerPath } = await import("./plan-state-fixture.ts");
                controllerPath = planFixtureControllerPath(cwd, documents[controllerMember === "first-child" ? 1 : 0]);
            }
            const edits = documents.map(({ planId, plan }) => ({
                planId,
                plan,
                ...(receipted && planId === documents[1].planId && { feedback: "Retained child feedback." }),
            }));
            if (receipted) {
                const { checkoutPlanReview } = await import("@runwield/plans/checkout-plan-review");
                const { restorePlanReviewVersion } = await import("@runwield/plans/retained-plan-review");
                if (!serialized) throw new Error("The retained review version is unavailable.");
                const displayedVersion = restorePlanReviewVersion(serialized, "retained-restart-test");
                if (!displayedVersion) throw new Error("The retained review Session version could not be restored.");
                const result = await checkoutPlanReview.applySequence(cwd, displayedVersion, {
                    approved: true,
                    approvalAction: "run",
                    documents: edits,
                });
                throw new Error(`The retained commit did not reach its accepted checkpoint. ${JSON.stringify(result)}`);
            }
            const { SessionManager } = await import("@earendil-works/pi-coding-agent");
            const { HostedSession } = await import("@runwield/session-runtime/host");
            const { workflowEvents } = await import("@runwield/workflow/events");
            type HostedManager = NonNullable<ConstructorParameters<typeof HostedSession>[0]["sessionManager"]>;
            const hostedSession = new HostedSession({
                id: crypto.randomUUID(),
                cwd,
                sessionManager: SessionManager.inMemory(cwd) as HostedManager,
            });
            hostedSession.setRootAgentSession({ dispose() {} });
            hostedSession.beginTurn("review");
            const result = await applySequenceReviewDecision({
                cwd,
                documents,
                hostedSession,
                toolCallId: "retained-fault-test",
                decision: { approved: true, approvalAction: "run", documents: edits },
            });
            console.log(
                JSON.stringify({
                    approved: result.approved,
                    recoveryRequired: Boolean(result.recoveryRequired),
                    pending: workflowEvents(hostedSession).pending().length,
                } satisfies RetainedSequenceFaultObservation),
            );
        });
    }

    if (receipted) {
        await projects.launch.withContext(
            {
                executionAccountHome: getHomeDir(),
                personalOwner: { kind: "managed-remote", identity: "retained-restart-owner" },
            },
            execute,
        );
    } else {
        await execute();
    }
}

await main();
