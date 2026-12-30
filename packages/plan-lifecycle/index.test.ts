import { describe, expect, test } from "bun:test";
import { approvalHash, blockingDependencies, initialState, isComplete, transition } from "./index.ts";

const body = "# Plan\n\nSupport both platforms.\n";
const approvedHash = approvalHash(body);
const at = "2026-12-15T15:59:00.000Z";

function approvedPlan() {
    return transition(initialState(), { type: "approve", body, reviewedHash: approvedHash });
}

function implementedPlan() {
    const started = transition(approvedPlan(), { type: "start", body, dependencies: [] });
    return transition(started, { type: "set_status", status: "implemented" });
}

describe("Plan lifecycle", () => {
    test("replanning preserves the attempt and requires fresh approval and validation, while reset retires it", () => {
        const execution = { mode: "worktree" as const, baseBranch: "main", baseCommit: "base", baselineTree: "tree" };
        const started = transition(approvedPlan(), {
            type: "start",
            body,
            dependencies: [],
            execution,
            executionId: "first",
        });
        const implemented = transition(started, { type: "implement", commit: "code" });
        const checked = transition(implemented, { type: "validation", outcome: { status: "passed" } });
        const draft = transition(checked, { type: "return_to_planning" });
        expect(draft.approvedHash).toBeNull();
        expect(draft.validation.status).toBe("pending");
        const revised = body + "Updated scope.";
        const approved = transition(draft, { type: "approve", body: revised, reviewedHash: approvalHash(revised) });
        const resumed = transition(approved, { type: "start", body: revised, dependencies: [], executionId: "second" });
        expect(resumed.executionId).toBe("first");
        expect(resumed.execution).toEqual(implemented.execution);

        const pending = transition(checked, { type: "begin_execution_reset", executionId: "second" });
        expect(() => transition(pending, { type: "set_status", status: "implemented" })).toThrow("unfinished");
        expect(() => transition(pending, { type: "reset_to_draft" })).toThrow();
        const closed = transition(pending, { type: "set_status", status: "closed_without_verification" });
        expect(closed.executionResetPending).toBeUndefined();
        const reset = transition(pending, { type: "finish_execution_reset" });
        expect(reset).toEqual({ ...initialState(), executionId: "second", execution });
    });

    test("implementation hook adjustments belong to the execution that recorded them", () => {
        const execution = { mode: "worktree" as const, baseBranch: "main", baseCommit: "base", baselineTree: "tree" };
        const started = transition(approvedPlan(), {
            type: "start",
            body,
            dependencies: [],
            execution,
            executionId: "first",
        });
        const hookAdjustment = {
            site: "implementation_checkpoint" as const,
            files: ["source.txt"],
            expectedTree: "expected",
            committedTree: "adjusted",
        };
        const implemented = transition(started, { type: "implement", commit: "code", hookAdjustment });
        expect(implemented.execution).toEqual({
            ...execution,
            implementationCommit: "code",
            implementationHookAdjustment: hookAdjustment,
        });
        expect(transition(implemented, { type: "begin_execution_reset", executionId: "second" }).execution).toEqual(
            execution,
        );
        expect(transition(started, { type: "implement", commit: "legacy" }).execution).toStrictEqual({
            ...execution,
            implementationCommit: "legacy",
        });
    });

    test("CORE-PUB-27: startup setup evidence survives start and clears on execution reset", () => {
        const execution = { mode: "worktree" as const, baseBranch: "main", baseCommit: "base", baselineTree: "tree" };
        const setupHookAdjustment = {
            site: "setup" as const,
            files: ["lock.txt"],
            expectedTree: "tree",
            committedTree: "adjusted",
        };
        const started = transition(approvedPlan(), {
            type: "start",
            body,
            dependencies: [],
            executionId: "first",
            execution: { ...execution, setupHookAdjustment },
        });
        expect(started.execution).toEqual({ ...execution, setupHookAdjustment });
        expect(transition(started, { type: "begin_execution_reset", executionId: "second" }).execution).toEqual(
            execution,
        );
    });

    test("restarting a missing worktree attempt keeps approval and clears old evidence", () => {
        const baseline = {
            mode: "worktree" as const,
            baseBranch: "main",
            baseCommit: "base",
            baselineTree: "tree",
            targetCommit: "target",
            landingBranch: "landing",
        };
        const approved = approvedPlan();
        const revised = body + "Keep this accepted change.";
        const started = transition(
            transition(approved, {
                type: "accept_deviation",
                body: revised,
                reviewedHash: approvalHash(revised),
                reason: "Owner approved.",
            }),
            {
                type: "start",
                body: revised,
                dependencies: [],
                execution: baseline,
                executionId: "old",
            },
        );
        const previous = {
            ...started,
            status: "failed" as const,
            approvedDelivery: { kind: "git" as const, target: "main", merge: "user" as const },
            progress: "Old report",
            execution: {
                ...baseline,
                setupHookAdjustment: {
                    site: "setup" as const,
                    files: ["lock.txt"],
                    expectedTree: "tree",
                    committedTree: "setup-tree",
                },
                implementationCommit: "implementation",
                implementationHookAdjustment: {
                    site: "implementation_checkpoint" as const,
                    files: ["source.txt"],
                    expectedTree: "candidate",
                    committedTree: "adjusted",
                },
            },
            validation: { status: "passed" as const },
            publication: { status: "failed" as const, reason: "Old publication attempt" },
        };
        const restart = { type: "restart_execution" as const, executionId: "new", startCommit: "implementation" };
        expect(transition(previous, restart)).toEqual({
            ...previous,
            progress: null,
            executionId: "new",
            execution: baseline,
            worktreeRecreationPending: { startCommit: "implementation" },
            validation: { status: "pending" },
            publication: { status: "pending" },
        });
        expect(() => transition(approved, restart)).toThrow("cannot restart");
        expect(() => transition({ ...previous, execution: { mode: "non_git_in_place" } }, restart)).toThrow(
            "cannot restart",
        );
        expect(() =>
            transition(transition(previous, { type: "begin_execution_reset", executionId: "reset" }), restart),
        ).toThrow("unfinished");
        expect(() =>
            transition(
                {
                    ...previous,
                    publication: { status: "published", landingBranch: "landing", commit: "implementation" },
                },
                restart,
            ),
        ).toThrow("cannot restart");
        expect(() => transition({ ...previous, publication: { status: "in_place" } }, restart)).toThrow(
            "cannot restart",
        );
        expect(() => transition(previous, { ...restart, executionId: "old" })).toThrow("cannot restart");
        expect(() => transition({ ...previous, status: "implemented" }, restart)).toThrow("Cannot start");
    });

    test("checks dependencies and approval before starting or resuming execution", () => {
        const approved = approvedPlan();
        const dependencies = [
            { id: "a", status: "verified" },
            { id: "b", status: "user_verified" },
            { id: "c", status: "reviewed" },
            { id: "d", status: null },
            { id: "e", status: "closed_without_verification" },
        ] as const;
        expect(blockingDependencies(dependencies)).toEqual(dependencies.slice(2));
        expect(() => transition(approved, { type: "start", body, dependencies })).toThrow(
            "c (reviewed), d (missing), e (closed_without_verification)",
        );
        expect(() =>
            transition(approved, { type: "start", body: "Changed", dependencies: dependencies.slice(0, 2) }),
        ).toThrow("changed after approval");
        const running = transition(approved, {
            type: "start",
            body: body.replaceAll("\n", "\r\n"),
            dependencies: dependencies.slice(0, 2),
        });
        expect(running.status).toBe("in_progress");
        expect(running.approvedHash).toBe(approvedHash);
        expect(approved.status).toBe("approved");

        const held = transition(running, { type: "set_status", status: "on_hold" });
        expect(() => transition(held, { type: "start", body, dependencies })).toThrow("incomplete");
        expect(() => transition(held, { type: "set_status", status: "in_progress" })).toThrow("Cannot change");
        expect(transition(held, { type: "start", body, dependencies: [] })).toEqual(running);
    });

    test("requires execution, review, validation, and publication for RunWield verification", () => {
        const draft = initialState();
        expect(() => transition(draft, { type: "set_status", status: "approved" })).toThrow("Cannot change");
        expect(() => transition(draft, { type: "set_status", status: "in_progress" })).toThrow("Cannot change");
        expect(() => transition(draft, { type: "set_status", status: "implemented" })).toThrow("Cannot change");
        expect(() => transition(approvedPlan(), { type: "set_status", status: "reviewed" })).toThrow("Cannot change");
        const implemented = implementedPlan();
        const reviewed = transition(implemented, { type: "set_status", status: "reviewed" });
        expect(() => transition(reviewed, { type: "set_status", status: "verified" })).toThrow("Cannot change");
        expect(() => transition(reviewed, { type: "set_status", status: "user_verified" })).toThrow("Cannot change");
        const delivery = { status: "published", landingBranch: "epic", commit: "abc123" } as const;
        expect(() => transition(implemented, { type: "publication", outcome: delivery })).toThrow("pass validation");
        expect(() => transition(reviewed, { type: "publication", outcome: delivery })).toThrow("pass validation");
        const validatedBeforeReview = transition(implemented, { type: "validation", outcome: { status: "passed" } });
        expect(() => transition(validatedBeforeReview, { type: "publication", outcome: delivery })).toThrow("review");
        const validated = transition(reviewed, { type: "validation", outcome: { status: "passed" } });
        expect(validated.publication).toEqual({ status: "pending" });
        const failed = transition(validated, {
            type: "publication",
            outcome: { status: "failed", reason: "Landing branch moved." },
        });
        expect(failed.validation).toEqual({ status: "passed" });
        expect(isComplete(failed.status)).toBe(false);
        expect(() => transition(failed, { type: "verify", at })).toThrow("complete publication");

        expect(() => transition(failed, { type: "publication", outcome: { ...delivery, landingBranch: "" } })).toThrow(
            "landing branch and commit",
        );
        const published = transition(failed, { type: "publication", outcome: delivery });
        const verified = transition(published, { type: "verify", at });
        expect(verified.status).toBe("verified");
        expect(isComplete(verified.status)).toBe(true);
        expect(verified.completion).toEqual({ kind: "runwield", at });
        expect(verified.publication).toEqual(delivery);
        expect(verified.approvedHash).toBe(approvedHash);
        expect(transition(verified, { type: "verify", at })).toBe(verified);
    });

    test("records in-place completion separately from a user's verification note", () => {
        const implemented = implementedPlan();
        const checked = transition(implemented, { type: "validation", outcome: { status: "passed" } });
        const reviewed = transition(checked, { type: "set_status", status: "reviewed" });
        const published = transition(reviewed, { type: "publication", outcome: { status: "in_place" } });
        const verified = transition(published, { type: "verify", at });
        expect(verified.completion?.kind).toBe("runwield");

        const draft = initialState();
        expect(() => transition(draft, { type: "user_verify", at, note: " " })).toThrow("note is required");
        const note = "Checked the delivered change in production.";
        const userVerified = transition(draft, { type: "user_verify", at, note });
        expect(userVerified).toEqual({ ...draft, status: "user_verified", completion: { kind: "user", at, note } });
        expect(isComplete(userVerified.status)).toBe(true);
    });

    test("applies a decision only to the body reviewed and retains the previous approval on decline", () => {
        const running = transition(approvedPlan(), { type: "start", body, dependencies: [] });
        const changed = "# Plan\n\nSupport one platform.\n";
        const reviewedHash = approvalHash(changed);
        expect(() => transition(running, { type: "approve", body: changed, reviewedHash })).toThrow(
            "Confirm the Plan deviation",
        );
        const newerBody = changed + "Update the compatibility guide.\n";
        expect(() =>
            transition(running, { type: "accept_deviation", body: newerBody, reviewedHash, reason: "Scope change" }),
        ).toThrow("changed after review");

        const declined = transition(running, { type: "decline_deviation", body: changed, reviewedHash });
        expect(declined.status).toBe("on_hold");
        expect(declined.approvedHash).toBe(approvedHash);
        expect(declined.deviations).toEqual([]);
        expect(() => transition(declined, { type: "start", body: changed, dependencies: [] })).toThrow(
            "changed after approval",
        );

        const event = { type: "accept_deviation", body: changed, reviewedHash, reason: "Scope change" } as const;
        const accepted = transition(declined, event);
        expect(accepted.approvedHash).toBe(reviewedHash);
        expect(accepted.deviations).toEqual([
            { previousHash: approvedHash, acceptedHash: reviewedHash, reason: "Scope change" },
        ]);
        expect(transition(accepted, event)).toBe(accepted);
        expect(transition(accepted, { type: "start", body: changed, dependencies: [] }).status).toBe("in_progress");
    });
});

describe("Plan approval hash", () => {
    test("preserves approval across line endings, wrapping, and table padding", () => {
        const original =
            "# Requirements\n\nSupport both platforms.\n\n| Platform | Version |\n| --- | --- |\n| Linux | 6 |\n";
        const formatted =
            "# Requirements\r\n\r\nSupport both\r\nplatforms.\r\n\r\n|Platform|Version|\r\n|---|---|\r\n|Linux|6|\r\n";
        expect(approvalHash(formatted)).toBe(approvalHash(original));
        expect(approvalHash("  Support both platforms.  ")).toBe(approvalHash("Support both platforms."));
    });

    test("preserves approval when the bullet marker or list spacing changes", () => {
        expect(approvalHash("* Read the report.\n* Review the results.")).toBe(
            approvalHash("- Read the report.\n\n- Review the results."),
        );
    });

    test("detects changed requirements, list structure, links, and code whitespace", () => {
        expect(approvalHash("Support both platforms.")).not.toBe(approvalHash("Support one platform."));
        expect(approvalHash("- First result\n  - Check output\n- Second result")).not.toBe(
            approvalHash("- First result\n- Check output\n- Second result"),
        );
        expect(approvalHash("[Help](./old.md)")).not.toBe(approvalHash("[Help](./new.md)"));
        expect(approvalHash("End this line.  \nStart a new line.")).not.toBe(
            approvalHash("End this line.\nStart a new line."),
        );
        expect(approvalHash("`a  b`")).not.toBe(approvalHash("`a b`"));
        expect(approvalHash("```py\nif ready:\n    run()\n```")).not.toBe(approvalHash("```py\nif ready:\nrun()\n```"));
    });
});

test("finding decisions replace by ID, survive resets, and cannot change on a closed Plan", () => {
    const deferred = {
        findingId: "R1-1",
        title: "Repeated event",
        decision: "deferred" as const,
        reason: "Fix with event migration.",
        decidedAt: at,
    };
    const second = { ...deferred, findingId: "R1-2", title: "Missing event detail" };
    const approved = approvedPlan();
    expect(approved.findingDecisions).toEqual([]);
    const first = transition(approved, { type: "decide_findings", decisions: [deferred, second] });
    const declined = { ...deferred, decision: "wont_fix" as const, reason: "Accept the behavior." };
    const updated = transition(first, { type: "decide_findings", decisions: [declined] });
    expect(updated.findingDecisions).toEqual([declined, second]);
    expect(() => transition(updated, { type: "decide_findings", decisions: [{ ...second, reason: " " }] })).toThrow(
        /reason/,
    );
    const held = transition(updated, { type: "set_status", status: "on_hold" });
    expect(transition(held, { type: "reset_to_draft" }).findingDecisions).toEqual([declined, second]);
    const closed = transition(updated, { type: "set_status", status: "closed_without_verification" });
    expect(() => transition(closed, { type: "decide_findings", decisions: [deferred] })).toThrow(/closed Plan/);
});
