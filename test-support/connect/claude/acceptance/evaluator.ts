import { createHash } from "node:crypto";
import { canonicalJson } from "@runwield/resources/canonical-json";
import { snapshotAttachedWorkflow, snapshotPlanEvidence } from "../../acceptance-plan-evidence.ts";
import { compactResult } from "../../../../apps/cli/cmd/attached/presentation.ts";
import type { AttachedOperationResult } from "@runwield/workflow/attached-operations";
import { isDeepStrictEqual } from "node:util";
import {
    PHASES,
    REQUIRED_HOST_RUNS,
    field,
    jsonMap,
    type AcceptanceEvidence,
    type AcceptanceSummary,
    type CheckResult,
    type Json,
    type JsonMap,
    type Phase,
    type Snapshot,
} from "./evidence.ts";

function rows(value: Json | undefined): JsonMap[] {
    return Array.isArray(value) ? value.map(jsonMap).filter((row): row is JsonMap => row !== null) : [];
}
function populated(value: Json | undefined): boolean {
    return typeof value === "string" && value.trim().length > 0;
}
function sameExecution(before: Json | undefined, after: Json | undefined) {
    return (
        populated(field(before, "executionId")) &&
        ["executionId", "executionMode", "executionCwd", "worktreeId", "worktreeBranch", "baselineTree"].every(
            (key) => field(before, key) === field(after, key),
        ) &&
        field(before, "triageMeta", "planId") === field(after, "triageMeta", "planId") &&
        field(before, "project", "id") === field(after, "project", "id")
    );
}

function sameState(left: Snapshot | undefined, right: Snapshot | undefined): boolean {
    return (
        !!left &&
        !!right &&
        !!left.git &&
        !!right.git &&
        left.ciRuns !== null &&
        right.ciRuns !== null &&
        !left.errors.length &&
        !right.errors.length &&
        JSON.stringify(left.files.map(({ path, sha256 }) => ({ path, sha256 }))) ===
            JSON.stringify(right.files.map(({ path, sha256 }) => ({ path, sha256 }))) &&
        JSON.stringify(left.git) === JSON.stringify(right.git) &&
        JSON.stringify(left.ciRuns) === JSON.stringify(right.ciRuns)
    );
}
function reaches(snapshot: Snapshot | undefined, receipt: Json | undefined): boolean {
    const target = field(receipt, "landingBranch"),
        published = field(receipt, "commit");
    if (!snapshot?.git || typeof target !== "string" || typeof published !== "string") return false;
    const tip = snapshot.git.refs[`refs/heads/${target}`];
    const queue = tip ? [tip] : [],
        seen = new Set<string>();
    while (queue.length) {
        const commit = queue.pop()!;
        if (commit === published) return true;
        if (seen.has(commit)) continue;
        seen.add(commit);
        queue.push(...(snapshot.git.parents[commit] ?? []));
    }
    return false;
}

/** Decide from durable artifacts and observed host/HTTP traffic, never from assistant claims. */
export function evaluateEvidence(evidence: AcceptanceEvidence): AcceptanceSummary {
    const errors = [...evidence.errors, ...evidence.privacy.errors];
    const snapshot = (phase: Phase) => evidence.snapshots[phase];
    const record = (phase: Phase) => snapshotAttachedWorkflow(snapshot(phase)?.files ?? []);
    const plans = new Map(
        PHASES.map((phase) => [
            phase,
            snapshotPlanEvidence(snapshot(phase)?.files ?? [], record(phase), snapshot(phase)?.captureRoot),
        ]),
    );
    const state = (phase: Phase) => plans.get(phase)?.state;
    const checkpoint = (phase: Phase) => plans.get(phase)?.validationCheckpoint;
    const ledger = (phase: Phase) => rows(field(checkpoint(phase), "ledger", "items"));
    const http = (phase: Phase, kind: string) =>
        evidence.http.filter((row) => row.phase === phase && row.kind === kind);
    const httpBasis: Partial<Record<Phase, Phase>> = {
        "plan-chat": "plan-review",
        "plan-change": "plan-chat",
        "plan-feedback": "plan-change",
        "plan-approved": "plan-restored",
        "code-chat": "code-review",
        "code-change": "code-chat",
        "code-approved": "code-change",
    };
    const successfulHttp = (phase: Phase, kind: string, endpoint: string) => {
        const basis = record(httpBasis[phase] ?? phase);
        const actionId = field(basis, "validation", "actionId") ?? field(basis, "review", "actionId");
        return (
            populated(actionId) &&
            http(phase, kind).some(
                (row) =>
                    row.actionId === actionId &&
                    row.method === "POST" &&
                    row.status === 200 &&
                    typeof row.url === "string" &&
                    row.url.includes(`/api/review/${endpoint}`),
            )
        );
    };
    const operations = (phase: Phase) =>
        Object.values(jsonMap(field(record(phase), "acceptedOperations")) ?? {})
            .map(jsonMap)
            .filter((row): row is JsonMap => !!row);
    const hasOperation = (phase: Phase, name: string) =>
        operations(phase).some(
            (row) => field(row, "result", "operation") === name && field(row, "result", "ok") === true,
        );
    const newOperation = (before: Phase, after: Phase, name: string) => {
        const old = jsonMap(field(record(before), "acceptedOperations")) ?? {};
        return Object.entries(jsonMap(field(record(after), "acceptedOperations")) ?? {}).some(
            ([id, row]) =>
                !(id in old) && field(row, "result", "operation") === name && field(row, "result", "ok") === true,
        );
    };
    const isCodeReview = (phase: Phase) =>
        field(record(phase), "validation", "request", "kind") === "decision" &&
        field(record(phase), "validation", "request", "interaction", "type") === "code_review";
    const command = (phase: Phase, verb: string) =>
        evidence.plugins.some(
            (row) =>
                row.phase === phase &&
                row.exitCode === 0 &&
                Array.isArray(row.args) &&
                row.args[0] === "plugin" &&
                row.args[1] === verb,
        );
    const checks: CheckResult[] = [];
    const check = (id: string, passed: boolean, ...pointers: string[]) =>
        checks.push({ id, outcome: passed ? "pass" : "fail", evidence: pointers });
    const phasePointers = (...phases: Phase[]) => phases.map((phase) => `snapshots/${phase}.json`);
    const completeSnapshots = PHASES.every((phase) => {
        const value = snapshot(phase);
        return value && value.git && value.ciRuns !== null && value.ciFinished !== null && value.errors.length === 0;
    });
    check(
        "evidence-readable",
        errors.length === 0 && completeSnapshots && REQUIRED_HOST_RUNS.every((run) => evidence.hostRuns.includes(run)),
        "run.json",
        "snapshots/",
        "logs/",
    );
    const readable = (...paths: string[]) => !errors.some((error) => paths.some((path) => error.startsWith(path)));
    const ordinarySuccess = (run: string) =>
        readable(`logs/claude/${run}.jsonl`) && evidence.hostResults.some((row) => row.run === run && row.success);
    const metadata = evidence.metadata;
    const version =
        typeof metadata.claudeVersion === "string" && /^\d+(?:\.\d+)+$/.test(metadata.claudeVersion)
            ? metadata.claudeVersion
            : null;
    const coreVersion =
        typeof metadata.coreVersion === "string" && /^[a-zA-Z0-9.+-]+$/.test(metadata.coreVersion)
            ? metadata.coreVersion
            : null;
    const coreCommit =
        typeof metadata.coreCommit === "string" && /^[a-f0-9]{40}$/.test(metadata.coreCommit)
            ? metadata.coreCommit
            : null;
    const sourceDigest =
        typeof metadata.coreSourceDigest === "string" && /^[a-f0-9]{64}$/.test(metadata.coreSourceDigest)
            ? metadata.coreSourceDigest
            : null;
    check(
        "core-source",
        !!sourceDigest &&
            metadata.coreSourceDigestAfter === sourceDigest &&
            metadata.coreCommitAfter === coreCommit &&
            typeof metadata.coreSourceDirty === "boolean",
        "run.json",
    );
    const contract =
        typeof metadata.adapterContract === "number" &&
        Number.isSafeInteger(metadata.adapterContract) &&
        metadata.adapterContract > 0
            ? metadata.adapterContract
            : null;
    const adapterVersion =
        typeof metadata.adapterVersion === "string" && /^\d+(?:\.\d+)+$/.test(metadata.adapterVersion)
            ? metadata.adapterVersion
            : null;
    const testDate =
        typeof metadata.testDate === "string" &&
        /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(metadata.testDate) &&
        !Number.isNaN(Date.parse(metadata.testDate))
            ? metadata.testDate
            : null;
    const permissions = metadata.permissions === "bypass-in-throwaway" ? metadata.permissions : null;
    check(
        "run-identity",
        !!version && !!coreVersion && !!coreCommit && !!contract && !!adapterVersion && !!testDate && !!permissions,
        "run.json",
    );

    check(
        "stale-adapter",
        !record("initial") &&
            !record("stale-adapter") &&
            sameState(snapshot("initial"), snapshot("stale-adapter")) &&
            evidence.tools.some((tool) => tool.run === "stale-adapter" && tool.operation === "activate") &&
            evidence.toolResults.some(
                (row) =>
                    row.run === "stale-adapter" &&
                    field(row.body, "ok") === false &&
                    field(row.body, "rejection", "code") === "incompatible_adapter" &&
                    evidence.tools.some(
                        (tool) => tool.run === row.run && tool.toolId === row.toolId && tool.operation === "activate",
                    ),
            ),
        ...phasePointers("initial", "stale-adapter"),
        "logs/claude/stale-adapter.jsonl",
        "logs/processes.jsonl",
    );
    check(
        "step-01-install",
        command("installed", "install") &&
            evidence.plugins.some(
                (row) =>
                    row.phase === "installed" &&
                    row.exitCode === 0 &&
                    Array.isArray(row.args) &&
                    row.args[0] === "plugin" &&
                    row.args[1] === "marketplace" &&
                    row.args[2] === "add",
            ),
        "logs/plugins.jsonl",
    );
    check(
        "inactive-before",
        ordinarySuccess("inactive-before") &&
            sameState(snapshot("installed"), snapshot("inactive-before")) &&
            !evidence.tools.some((tool) => tool.run === "inactive-before"),
        ...phasePointers("installed", "inactive-before"),
        "logs/claude/inactive-before.jsonl",
    );
    const initialFiles = snapshot("initial")?.files;
    check(
        "step-02-uninitialized-activation",
        !!initialFiles &&
            !initialFiles.some((file) => file.path.startsWith("fixture/.wld/") || file.path === "fixture/AGENTS.md") &&
            field(record("activated"), "state") === "triaging" &&
            hasOperation("activated", "activate"),
        ...phasePointers("initial", "activated"),
    );
    check(
        "step-03-explicit-request",
        populated(field(record("activated"), "request", "hostRequestId")) &&
            populated(field(record("activated"), "request", "text")) &&
            evidence.tools.some((tool) => tool.run === "request" && tool.operation === "activate"),
        ...phasePointers("activated"),
        "logs/claude/request.jsonl",
    );
    check(
        "step-04-triage",
        field(record("triaged"), "triageOutcome", "workKind") === "FEATURE" &&
            field(record("triaged"), "state") === "awaiting_planning" &&
            hasOperation("triaged", "triage_report"),
        ...phasePointers("triaged"),
    );
    check(
        "step-05-plan",
        field(record("plan-review"), "state") === "awaiting_review" &&
            !!state("plan-review") &&
            field(record("plan-review"), "review", "status") === "pending" &&
            (hasOperation("plan-review", "write_plan") || hasOperation("plan-review", "plan_written")),
        ...phasePointers("plan-review"),
    );
    const chatAnswered = (phase: Phase, section: string) =>
        rows(field(record(phase), section, "chat", "turns")).some(
            (turn) => populated(turn.turnId) && populated(turn.reply),
        ) &&
        successfulHttp(phase, "question", "deny") &&
        hasOperation(phase, "review_reply");
    const reviewRound = (phase: Phase) => field(record(phase), "review", "round");
    const originalRound = reviewRound("plan-review"),
        changedRound = reviewRound("plan-change"),
        feedbackRound = reviewRound("plan-feedback");
    check(
        "step-06-plan-review-and-chat",
        chatAnswered("plan-chat", "review") &&
            successfulHttp("plan-change", "change", "deny") &&
            successfulHttp("plan-feedback", "feedback", "deny") &&
            typeof originalRound === "number" &&
            typeof changedRound === "number" &&
            typeof feedbackRound === "number" &&
            originalRound < changedRound &&
            changedRound < feedbackRound,
        ...phasePointers("plan-review", "plan-chat", "plan-change", "plan-feedback"),
        "logs/http.jsonl",
    );
    check(
        "step-07-plan-approval",
        field(record("plan-restored"), "state") === "awaiting_review" &&
            field(record("plan-approved"), "state") === "plan_ready" &&
            successfulHttp("plan-approved", "approve", "decision") &&
            ["approved", "ready_for_work"].includes(String(field(state("plan-approved"), "status"))),
        ...phasePointers("plan-restored", "plan-approved"),
        "logs/http.jsonl",
    );
    const execution = field(record("implemented"), "execution");
    const implemented = plans.get("implemented");
    check(
        "step-08-isolated-execution",
        field(execution, "executionMode") === "worktree" &&
            !!implemented?.worktreePath &&
            field(execution, "executionCwd") === implemented.executionCwd &&
            field(execution, "worktreeId") === field(record("implemented"), "plan", "planId") &&
            field(execution, "worktreeBranch") === `wld/${String(field(record("implemented"), "plan", "planId"))}` &&
            populated(field(execution, "executionId")) &&
            field(execution, "executionId") === implemented.state?.executionId &&
            implemented.execution?.mode === "worktree" &&
            populated(implemented.execution.baselineTree) &&
            implemented.execution.baselineTree === field(execution, "baselineTree") &&
            hasOperation("implemented", "start_execution"),
        ...phasePointers("implemented"),
    );
    check(
        "step-09-implementation",
        field(record("implemented"), "state") === "implemented" &&
            hasOperation("implemented", "task_completed") &&
            state("implemented")?.status === "implemented" &&
            populated(implemented?.execution?.implementationCommit) &&
            implemented?.state?.executionId === field(record("implemented"), "execution", "executionId"),
        ...phasePointers("implemented"),
    );
    check(
        "disable",
        ordinarySuccess("disabled") &&
            command("disabled", "disable") &&
            sameState(snapshot("implemented"), snapshot("disabled")) &&
            !evidence.tools.some((tool) => tool.run === "disabled"),
        ...phasePointers("implemented", "disabled"),
        "logs/plugins.jsonl",
        "logs/claude/disabled.jsonl",
    );
    check(
        "uninstall",
        ordinarySuccess("uninstalled") &&
            command("uninstalled", "uninstall") &&
            sameState(snapshot("disabled"), snapshot("uninstalled")) &&
            !evidence.tools.some((tool) => tool.run === "uninstalled"),
        ...phasePointers("disabled", "uninstalled"),
        "logs/plugins.jsonl",
        "logs/claude/uninstalled.jsonl",
    );
    check(
        "reinstall",
        command("reinstalled", "install") && sameState(snapshot("uninstalled"), snapshot("reinstalled")),
        ...phasePointers("uninstalled", "reinstalled"),
        "logs/plugins.jsonl",
    );
    const started = snapshot("ci-started")?.ciRuns,
        killed = snapshot("ci-killed")?.ciRuns,
        resumed = snapshot("ci-resumed")?.ciRuns;
    check(
        "step-10-ci-and-resume",
        !!started?.length &&
            started.length === (snapshot("reinstalled")?.ciRuns?.length ?? -1) + 1 &&
            JSON.stringify(started) === JSON.stringify(killed) &&
            !!killed &&
            !!resumed &&
            resumed.length === killed.length + 1 &&
            started.every((run, index) => run === resumed[index]) &&
            !snapshot("ci-started")?.ciFinished?.includes(started.at(-1)!) &&
            !snapshot("ci-killed")?.ciFinished?.includes(started.at(-1)!) &&
            !!snapshot("ci-resumed")?.ciFinished?.includes(resumed.at(-1)!) &&
            evidence.processes.some(
                (row) =>
                    row.event === "ci-held" &&
                    row.phase === "ci-killed" &&
                    row.runId === snapshot("ci-started")?.hostRun &&
                    typeof row.ciPid === "number" &&
                    row.ciPid > 0 &&
                    String(row.ciPid) === started.at(-1),
            ) &&
            field(checkpoint("ci-resumed"), "step") === "review" &&
            field(checkpoint("ci-resumed"), "pending", "kind") === "reviewer",
        ...phasePointers("ci-started", "ci-killed", "ci-resumed"),
    );
    const opened = ledger("review-blocked"),
        resolved = ledger("code-review");
    check(
        "step-11-finding-repair-rereview",
        opened.length > 0 &&
            field(record("review-blocked"), "validation", "request", "kind") === "repair" &&
            newOperation("review-blocked", "code-review", "task_completed") &&
            isCodeReview("code-review") &&
            field(checkpoint("review-blocked"), "repair", "trigger") === "review" &&
            opened.every(
                (finding) =>
                    populated(finding.id) &&
                    finding.status !== "fix_confirmed" &&
                    resolved.some(
                        (fixed) =>
                            fixed.id === finding.id &&
                            fixed.status === "fix_confirmed" &&
                            typeof fixed.resolvedInRound === "number" &&
                            typeof finding.openedInRound === "number" &&
                            fixed.resolvedInRound > finding.openedInRound,
                    ),
            ) &&
            field(checkpoint("code-review"), "pending", "interaction", "type") === "code_review",
        ...phasePointers("review-blocked", "code-review"),
    );
    const beforeChangeCi = snapshot("code-review")?.ciRuns,
        afterChangeCi = snapshot("code-change")?.ciRuns;
    check(
        "step-12-code-review-and-chat",
        isCodeReview("code-chat") &&
            isCodeReview("code-change") &&
            chatAnswered("code-chat", "validation") &&
            successfulHttp("code-change", "change", "deny") &&
            field(record("code-change"), "validation", "actionId") !==
                field(record("code-review"), "validation", "actionId") &&
            !!beforeChangeCi &&
            !!afterChangeCi &&
            afterChangeCi.length === beforeChangeCi.length + 1 &&
            !!snapshot("code-change")?.ciFinished?.includes(afterChangeCi.at(-1)!) &&
            populated(field(checkpoint("code-review"), "tree")) &&
            populated(field(checkpoint("code-change"), "tree")) &&
            field(checkpoint("code-change"), "tree") !== field(checkpoint("code-review"), "tree") &&
            successfulHttp("code-approved", "approve", "decision"),
        ...phasePointers("code-review", "code-chat", "code-change", "code-approved"),
        "logs/http.jsonl",
    );
    const delivered = plans.get("delivered");
    const publication = delivered?.publication;
    check(
        "step-13-publication",
        field(record("delivered"), "state") === "closed" &&
            field(record("delivered"), "closure", "reason") === "delivered" &&
            delivered?.state?.status === "verified" &&
            field(delivered.state, "completion", "kind") === "runwield" &&
            field(delivered.state, "validation", "status") === "passed" &&
            publication?.status === "published" &&
            populated(delivered.execution?.implementationCommit) &&
            reaches(snapshot("delivered"), publication),
        ...phasePointers("delivered"),
    );
    const workRecord = delivered?.workRecord;
    const workRecordId = field(record("delivered"), "closure", "workRecord", "id");
    check(
        "step-14-work-record",
        populated(workRecordId) &&
            !!workRecord &&
            workRecord.id === workRecordId &&
            workRecord.archived === false &&
            workRecord.completionMode === "verified" &&
            Array.isArray(workRecord.planIds) &&
            workRecord.planIds.includes(field(record("delivered"), "plan", "planId") ?? null),
        ...phasePointers("delivered"),
    );
    const stoppedReview = evidence.http.some(
        (row) =>
            row.phase === "plan-killed" &&
            row.kind === "liveness" &&
            row.status === null &&
            row.errorCode === "ECONNREFUSED" &&
            evidence.http.some(
                (before) => before.phase === "plan-feedback" && before.status === 200 && before.url === row.url,
            ),
    );
    const killedProcess = (phase: Phase) =>
        evidence.processes.find(
            (row) =>
                row.phase === phase &&
                row.event === "exit" &&
                row.signal === "SIGKILL" &&
                row.runId === snapshot(phase)?.hostRun &&
                typeof row.pid === "number" &&
                row.pid > 0 &&
                typeof row.runId === "string" &&
                evidence.hostRuns.includes(row.runId) &&
                evidence.processes.some(
                    (start) => start.event === "start" && start.pid === row.pid && start.runId === row.runId,
                ),
        );
    const restoredProcess = (killedPhase: Phase, restoredPhase: Phase, operation: string) => {
        const killed = killedProcess(killedPhase),
            run = snapshot(restoredPhase)?.hostRun;
        return (
            !!killed &&
            typeof run === "string" &&
            run !== killed.runId &&
            evidence.hostRuns.includes(run) &&
            evidence.processes.some(
                (start) =>
                    start.event === "start" &&
                    start.phase === restoredPhase &&
                    start.runId === run &&
                    start.pid !== killed.pid,
            ) &&
            evidence.tools.some(
                (tool) =>
                    tool.run === run &&
                    tool.operation === operation &&
                    evidence.toolResults.some(
                        (result) =>
                            result.run === run &&
                            result.toolId === tool.toolId &&
                            field(result.body, "ok") === true &&
                            field(result.body, "workflow", "workflowId") === field(record("activated"), "workflowId"),
                    ),
            )
        );
    };
    check(
        "step-15-interruptions",
        stoppedReview &&
            restoredProcess("plan-killed", "plan-restored", "status") &&
            restoredProcess("ci-killed", "ci-resumed", "start_validation") &&
            field(record("plan-killed"), "state") === "awaiting_review" &&
            field(record("plan-killed"), "review", "status") === "pending",
        ...phasePointers("plan-killed", "plan-restored", "ci-killed", "ci-resumed"),
        "logs/http.jsonl",
        "logs/processes.jsonl",
    );
    check(
        "step-16-inactive-after",
        ordinarySuccess("inactive-after") &&
            sameState(snapshot("delivered"), snapshot("inactive-after")) &&
            !evidence.tools.some((tool) => tool.run === "inactive-after"),
        ...phasePointers("delivered", "inactive-after"),
        "logs/claude/inactive-after.jsonl",
    );
    const lifecyclePhases = [
        "plan-approved",
        "implemented",
        "ci-resumed",
        "review-blocked",
        "code-review",
        "code-change",
        "delivered",
    ] as const;
    const deliveredPlan = field(record("delivered"), "plan", "planId");
    check(
        "lifecycle-events",
        populated(deliveredPlan) &&
            lifecyclePhases.every(
                (phase) => field(record(phase), "plan", "planId") === deliveredPlan && !!state(phase),
            ) &&
            ["approved", "ready_for_work"].includes(String(state("plan-approved")?.status)) &&
            hasOperation("implemented", "start_execution") &&
            hasOperation("implemented", "task_completed") &&
            hasOperation("ci-resumed", "start_validation") &&
            field(checkpoint("ci-resumed"), "pending", "kind") === "reviewer" &&
            field(checkpoint("review-blocked"), "repair", "trigger") === "review" &&
            newOperation("review-blocked", "code-review", "review_complete") &&
            isCodeReview("code-review") &&
            state("delivered")?.status === "verified",
        ...phasePointers(...lifecyclePhases),
    );
    const branch = snapshot("initial")?.git?.branch;
    check(
        "invoking-branch",
        !!branch &&
            PHASES.every((phase) => snapshot(phase)?.git?.branch === branch) &&
            PHASES.slice(0, PHASES.indexOf("code-approved")).every(
                (phase) => snapshot(phase)?.git?.head === snapshot("initial")?.git?.head,
            ),
        "snapshots/",
    );

    const accepted = new Map<string, JsonMap>();
    const allReceipts: JsonMap[] = [];
    const hosts: JsonMap[] = [];
    let receiptsConsistent = true;
    const workflowId = field(record("activated"), "workflowId");
    check(
        "workflow-identity",
        populated(workflowId) &&
            PHASES.slice(PHASES.indexOf("activated")).every(
                (phase) => field(record(phase), "workflowId") === workflowId,
            ),
        "snapshots/",
    );
    for (const phase of PHASES) {
        const item = record(phase);
        if (!item) continue;
        const host = jsonMap(item.evidence);
        if (host) hosts.push(host);
        for (const [id, row] of Object.entries(jsonMap(item.acceptedOperations) ?? {})) {
            const operation = jsonMap(row);
            if (!operation) {
                receiptsConsistent = false;
                continue;
            }
            if (accepted.has(id) && !isDeepStrictEqual(accepted.get(id), operation)) receiptsConsistent = false;
            accepted.set(id, operation);
            allReceipts.push(operation);
        }
    }
    const firstRun = new Map<string, string | null>();
    const firstPhase = new Map<string, Phase>();
    for (const phase of PHASES)
        for (const id of Object.keys(jsonMap(field(record(phase), "acceptedOperations")) ?? {})) {
            if (!firstRun.has(id)) {
                firstRun.set(id, snapshot(phase)?.hostRun ?? null);
                firstPhase.set(id, phase);
            }
        }
    // Code changes are public review replies, but Core deliberately saves the
    // validation decision result. Do not treat other operation aliases as equal.
    const codeChangeMatch = (id: string, row: JsonMap) => {
        if (
            firstPhase.get(id) !== "code-change" ||
            !Object.hasOwn(jsonMap(field(record("code-change"), "acceptedOperations")) ?? {}, id) ||
            Object.hasOwn(jsonMap(field(record("code-chat"), "acceptedOperations")) ?? {}, id) ||
            field(row, "result", "ok") !== true ||
            field(row, "result", "operation") !== "validation_decision" ||
            !isCodeReview("code-chat")
        )
            return false;
        const attempt = field(record("code-chat"), "validation", "request", "identity", "attemptId");
        const action = field(row, "result", "workflow", "nextAction");
        const request = field(action, "request");
        if (
            !populated(attempt) ||
            field(action, "kind") !== "validation" ||
            field(request, "kind") !== "repair" ||
            field(request, "identity", "attemptId") !== attempt ||
            !sameExecution(field(record("code-chat"), "execution"), field(row, "result", "workflow", "execution")) ||
            field(row, "result", "workflow", "workflowId") !== workflowId ||
            field(row, "result", "workflow", "state") !== "validating"
        )
            return false;
        const sent = http("code-change", "change").some((row) => {
            try {
                const url = new URL(String(row.url));
                return (
                    row.actionId === field(record("code-chat"), "validation", "actionId") &&
                    row.method === "POST" &&
                    row.status === 200 &&
                    !row.errorCode &&
                    url.protocol === "http:" &&
                    url.hostname === "127.0.0.1" &&
                    !!url.searchParams.get("token") &&
                    url.pathname === "/api/review/deny" &&
                    field(row.request, "conversationTurn") === true
                );
            } catch {
                return false;
            }
        });
        const carrierEvidence = { ...jsonMap(field(record("code-chat"), "evidence")) };
        delete carrierEvidence.compatibility;
        return (
            sent &&
            evidence.tools.some((tool) => {
                const input = tool.input;
                const summary = field(input, "payload", "change", "summary");
                const revision = field(input, "expectedRevision");
                const sourceRevision = field(record("code-chat"), "revision");
                if (
                    tool.operationId !== id ||
                    tool.operation !== "review_reply" ||
                    tool.run !== firstRun.get(id) ||
                    tool.run !== snapshot("code-change")?.hostRun ||
                    !evidence.hostRuns.includes(tool.run) ||
                    field(input, "operationId") !== id ||
                    field(input, "workflowId") !== workflowId ||
                    !isDeepStrictEqual(row.evidence, carrierEvidence) ||
                    typeof revision !== "number" ||
                    typeof sourceRevision !== "number" ||
                    // The HTTP chat enqueue can add one revision after the checkpoint.
                    (revision !== sourceRevision && revision !== sourceRevision + 1) ||
                    field(row, "result", "workflow", "revision") !== revision + 2 ||
                    !populated(field(input, "payload", "turnId")) ||
                    typeof summary !== "string" ||
                    !summary.trim() ||
                    typeof field(request, "prompt") !== "string" ||
                    !String(field(request, "prompt")).includes(summary)
                )
                    return false;
                return evidence.toolResults.some((result) => {
                    if (
                        result.run !== tool.run ||
                        result.toolId !== tool.toolId ||
                        field(result.body, "operation") !== "review_reply" ||
                        field(result.body, "reviewReply", "turnId") !== field(input, "payload", "turnId") ||
                        field(result.body, "reviewReply", "text") !== field(input, "payload", "text")
                    )
                        return false;
                    const durable = structuredClone(jsonMap(result.body)!);
                    durable.operation = "validation_decision";
                    delete durable.reviewReply;
                    // The public carrier adds these fields after it saves the receipt.
                    delete durable.instructions;
                    delete durable.compatibility;
                    const receipt: AttachedOperationResult = JSON.parse(JSON.stringify(row.result));
                    const projected = JSON.parse(JSON.stringify(compactResult(receipt)));
                    return isDeepStrictEqual(durable, projected);
                });
            })
        );
    };
    const directMatch = (id: string, row: JsonMap) =>
        evidence.tools.some(
            (tool) =>
                tool.operationId === id &&
                tool.operation === field(row, "result", "operation") &&
                tool.run === firstRun.get(id) &&
                evidence.hostRuns.includes(tool.run) &&
                evidence.toolResults.some(
                    (result) =>
                        result.toolId === tool.toolId &&
                        result.run === tool.run &&
                        field(result.body, "ok") === true &&
                        field(result.body, "operation") === tool.operation &&
                        field(result.body, "workflow", "workflowId") === workflowId,
                ),
        );
    const interrupted = field(record("ci-killed"), "validation");
    const interruptedId = field(interrupted, "operationId");
    const recoveredMatch = (id: string, row: JsonMap) =>
        id === interruptedId &&
        evidence.tools.some(
            (tool) =>
                tool.operationId === id &&
                tool.operation === field(interrupted, "operation") &&
                tool.run === snapshot("ci-killed")?.hostRun,
        ) &&
        restoredProcess("ci-killed", "ci-resumed", "start_validation") &&
        isDeepStrictEqual(row.evidence, field(interrupted, "evidence")) &&
        [...accepted].some(
            ([recoveryId, recovery]) =>
                recoveryId !== id &&
                firstRun.get(recoveryId) === snapshot("ci-resumed")?.hostRun &&
                directMatch(recoveryId, recovery) &&
                isDeepStrictEqual(row.result, {
                    ...jsonMap(recovery.result),
                    operation: field(interrupted, "operation"),
                }),
        );
    // Only the exact successful HTTP approval can account for a browser-created receipt.
    // Its source identity binds the action to one attempt, generation, and reviewed candidate.
    const browserApprovalMatch = (id: string, row: JsonMap) => {
        const before = record("code-change"),
            after = record("code-approved");
        const identity = field(before, "validation", "request", "identity");
        const decisionKey = field(identity, "key");
        const attemptId = field(identity, "attemptId");
        const generation = field(identity, "generation");
        const result = row.result;
        const workflow = field(result, "workflow");
        const action = field(workflow, "nextAction");
        const revision = field(before, "revision");
        const priorCheckpoint = checkpoint("code-change");
        const approvedCheckpoint = checkpoint("code-approved");
        const answerDigest = createHash("sha256")
            .update(canonicalJson(JSON.stringify({ kind: "decision", identity, answer: { outcome: "approved" } })))
            .digest("hex");
        if (
            firstPhase.get(id) !== "code-approved" ||
            !populated(id) ||
            !populated(field(before, "validation", "actionId")) ||
            !isCodeReview("code-change") ||
            field(before, "state") !== "validating" ||
            !populated(attemptId) ||
            !populated(generation) ||
            !populated(decisionKey) ||
            field(identity, "kind") !== "decision" ||
            field(priorCheckpoint, "pending", "kind") !== "decision" ||
            field(priorCheckpoint, "pending", "interaction", "type") !== "code_review" ||
            !isDeepStrictEqual(field(priorCheckpoint, "pending", "identity"), identity) ||
            field(priorCheckpoint, "attemptId") !== attemptId ||
            !populated(field(priorCheckpoint, "generation")) ||
            field(approvedCheckpoint, "attemptId") !== attemptId ||
            field(approvedCheckpoint, "generation") !== field(priorCheckpoint, "generation") ||
            field(approvedCheckpoint, "response", "digest") !== answerDigest ||
            field(result, "ok") !== true ||
            field(result, "operation") !== "validation_decision" ||
            !isDeepStrictEqual(row.evidence, before?.evidence) ||
            field(workflow, "workflowId") !== workflowId ||
            field(after, "workflowId") !== workflowId ||
            field(workflow, "state") !== "validating" ||
            field(after, "state") !== "validating" ||
            typeof revision !== "number" ||
            field(workflow, "revision") !== revision + 2 ||
            field(after, "revision") !== revision + 2 ||
            !sameExecution(before?.execution, field(workflow, "execution")) ||
            !sameExecution(before?.execution, after?.execution) ||
            field(action, "kind") !== "recorder" ||
            field(action, "request", "kind") !== "recorder" ||
            field(action, "request", "identity", "attemptId") !== attemptId ||
            !isDeepStrictEqual(field(action, "request"), field(after, "validation", "request")) ||
            field(action, "actionId") !== field(after, "validation", "actionId") ||
            !populated(field(action, "actionId"))
        )
            return false;
        return http("code-approved", "approve").some((row) => {
            try {
                const url = new URL(String(row.url));
                const response = row.response;
                return (
                    row.method === "POST" &&
                    row.status === 200 &&
                    !row.errorCode &&
                    row.actionId === field(before, "validation", "actionId") &&
                    url.protocol === "http:" &&
                    url.hostname === "127.0.0.1" &&
                    !!url.searchParams.get("token") &&
                    url.pathname === "/api/review/decision" &&
                    typeof field(row.request, "reviewRevision") === "number" &&
                    field(row.request, "approved") === true &&
                    field(row.request, "conversationTurn") !== true &&
                    field(response, "ok") === true &&
                    field(response, "operationId") === id &&
                    field(response, "workflowId") === workflowId &&
                    field(response, "actionId") === row.actionId &&
                    field(response, "attemptId") === attemptId &&
                    field(response, "generation") === generation &&
                    field(response, "decisionKey") === decisionKey
                );
            } catch {
                return false;
            }
        });
    };
    const browserApprovals = [...accepted].filter(([id, row]) => browserApprovalMatch(id, row));
    const matched = [...accepted].filter(
        ([id, row]) =>
            directMatch(id, row) ||
            codeChangeMatch(id, row) ||
            recoveredMatch(id, row) ||
            browserApprovalMatch(id, row),
    );
    check(
        "operation-provenance",
        receiptsConsistent &&
            browserApprovals.length === 1 &&
            accepted.size > 0 &&
            matched.length === accepted.size &&
            typeof interruptedId === "string" &&
            !!jsonMap(field(record("ci-resumed"), "acceptedOperations", interruptedId)) &&
            firstRun.get(interruptedId) === snapshot("ci-resumed")?.hostRun,
        "snapshots/",
        "logs/claude/",
        "logs/http.jsonl",
    );
    const activationAssessment = field(record("activated"), "evidence", "compatibility", "status");
    const assessed = activationAssessment === "compatible" || activationAssessment === "untested_newer";
    check(
        "host-version",
        !!version &&
            hosts.length > 0 &&
            hosts.every(
                (host) =>
                    host.hostVersion === version &&
                    host.adapterContract === contract &&
                    host.coreVersion === coreVersion &&
                    host.adapterVersion === adapterVersion,
            ) &&
            allReceipts.every(
                (row) =>
                    field(row, "evidence", "hostVersion") === version &&
                    field(row, "evidence", "adapterContract") === contract &&
                    field(row, "evidence", "coreVersion") === coreVersion &&
                    field(row, "evidence", "adapterVersion") === adapterVersion,
            ) &&
            assessed,
        "run.json",
        "snapshots/",
    );
    check(
        "read-only-driver",
        readable("shim-argv.jsonl") &&
            evidence.shimArgv.length > 0 &&
            evidence.shimArgv.every(
                (args) =>
                    args.length >= 2 &&
                    args[0] === "attached" &&
                    (args[1] === "mcp" ? args.length === 2 : args[1] === "status"),
            ),
        "shim-argv.jsonl",
    );
    check(
        "no-core-model-calls",
        readable("sentinel-binaries.log", "proxy-sink.log") &&
            evidence.modelProcesses.length === 0 &&
            evidence.proxyHosts.length === 0,
        "sentinel-binaries.log",
        "proxy-sink.log",
    );
    check(
        "sentinel-absence",
        evidence.privacy.leaks.length === 0 && evidence.privacy.errors.length === 0,
        "runwield-home/",
        "fixture/",
        "fixture/git/",
    );
    const passed = checks.every((row) => row.outcome === "pass");
    return {
        schemaVersion: 1,
        outcome: passed ? "pass" : "fail",
        testDate,
        claudeVersion: version,
        coreVersion,
        coreCommit,
        coreSourceDigest: sourceDigest,
        coreSourceDirty: typeof metadata.coreSourceDirty === "boolean" ? metadata.coreSourceDirty : null,
        adapterContract: contract,
        adapterVersion,
        activationAssessment: typeof activationAssessment === "string" && assessed ? activationAssessment : null,
        permissions,
        checks,
        provenance: {
            acceptedOperations: accepted.size,
            matchedOperations: matched.length,
            httpRequests: evidence.http.length,
            shimCalls: evidence.shimArgv.length,
        },
        proposedMatrixEntry: passed
            ? {
                  version,
                  testDate,
                  coreVersion,
                  coreCommit,
                  coreSourceDigest: sourceDigest,
                  coreSourceDirty: metadata.coreSourceDirty,
                  adapterContract: contract,
                  evidenceSource: `test-support/connect/claude/acceptance/results/claude-code-${version}.json`,
                  capabilities: checks.filter((row) => row.id.startsWith("step-")).map((row) => row.id),
                  limits: [
                      "Claude Code FEATURE Preview only",
                      "MCP_TOOL_TIMEOUT=600000",
                      "No /runwield:init",
                      "No hooks or tool restrictions",
                      "Role boundaries are instructions, not enforcement",
                      "Headless permissions bypassed only in the throwaway world",
                  ],
              }
            : null,
    };
}
