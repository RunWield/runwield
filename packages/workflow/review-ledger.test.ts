import { deepEqual, match } from "node:assert/strict";
import { test } from "node:test";
import {
    applyOwnerDecisions,
    applyRoundFindings,
    createLedger,
    normalizeLedger,
    openItems,
    renderResolvedItems,
    unaccountedOpenItems,
} from "./review-ledger.ts";

const decision = {
    findingId: "R1-2",
    title: "Missing export",
    decision: "deferred" as const,
    reason: "Wait for the export redesign.",
    decidedAt: "2026-12-20T00:00:00Z",
};
const finding = {
    resolved: false,
    title: decision.title,
    requirement: "Export a report.",
    evidence: "No export action.",
};

function firstRound() {
    return applyRoundFindings(createLedger(), [{ ...finding, title: "Missing preview" }, finding], 1).ledger;
}

test("CORE-EPIC-4: an owner-deferred finding stays closed", () => {
    const applied = applyOwnerDecisions(firstRound(), [decision], 2);
    const reloaded = normalizeLedger(JSON.parse(JSON.stringify(applied)));
    deepEqual(unaccountedOpenItems(reloaded, []), ["R1-1"]);
    match(renderResolvedItems(reloaded), /R1-2.*Missing export.*deferred: Wait for the export redesign/);
    const next = applyRoundFindings(reloaded, [{ ...finding, id: "R1-2", title: "Changed title" }], 3);
    deepEqual(next.ledger, reloaded);
    deepEqual(next.counts, { newIssues: 0, stillFailing: 0, reopened: 0, findings: 0, recurring: 0 });
});

test("a reused ID with another title remains open", () => {
    const ledger = firstRound();
    deepEqual(applyOwnerDecisions(ledger, [{ ...decision, title: "A defect before reset" }], 2), ledger);
});

test("a reviewer can reopen a confirmed fix when the owner did not decide it", () => {
    const confirmed = applyRoundFindings(firstRound(), [{ ...finding, id: "R1-2", resolved: true }], 2).ledger;
    const reopened = applyRoundFindings(confirmed, [{ ...finding, id: "R1-2" }], 3);
    deepEqual(
        openItems(reopened.ledger).map(({ id, status }) => [id, status]),
        [
            ["R1-1", "new"],
            ["R1-2", "fix_rejected"],
        ],
    );
    deepEqual(reopened.counts, { newIssues: 0, stillFailing: 0, reopened: 1, findings: 1, recurring: 1 });
});
