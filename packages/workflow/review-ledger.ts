/**
 * @module workflow/review-ledger
 * Mutable Review Issue Ledger for one semantic review attempt.
 *
 * The ledger is what makes review rounds converge instead of rediscovering the
 * implementation each time. Round one opens it; later rounds resolve items,
 * keep them open, and append newly discovered ones. Identities are stable for
 * the life of the attempt so the Reviewer, the repair agent, and the next round
 * all refer to the same finding.
 *
 * It is plain serializable data because it rides on the active execution
 * workflow record: validation exits whenever it pauses and is re-entered from
 * scratch, so anything held in a loop local is lost on every nudge.
 */

import type { EpicFindingDecision } from "@runwield/plan-lifecycle";
import type { ReviewIssueCounts } from "@runwield/plan-store";
import type { ReviewFinding } from "@runwield/tools";

export interface LedgerItem {
    id: string;
    openedInRound: number;
    resolvedInRound: number | null;
    title: string;
    requirement: string;
    evidence: string;
    status: "new" | "fix_claimed" | "fix_rejected" | "fix_confirmed" | EpicFindingDecision["decision"];
    ownerReason?: string;
    rejectionReason: string;
}
export interface ReviewLedger {
    items: LedgerItem[];
    sequence: number;
}

export function createLedger(): ReviewLedger {
    return { items: [], sequence: 0 };
}

/** Rehydrate a ledger carried across a validation pause, tolerating absent or malformed state. */
export function normalizeLedger(value: ReviewLedger | null | undefined): ReviewLedger {
    if (!value || typeof value !== "object") return createLedger();
    const items: LedgerItem[] = Array.isArray(value.items)
        ? value.items.flatMap((item: LedgerItem): LedgerItem[] => {
              if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id) return [];
              return [
                  {
                      id: item.id,
                      openedInRound: typeof item.openedInRound === "number" ? item.openedInRound : 1,
                      resolvedInRound: typeof item.resolvedInRound === "number" ? item.resolvedInRound : null,
                      title: typeof item.title === "string" ? item.title : "",
                      requirement: typeof item.requirement === "string" ? item.requirement : "",
                      evidence: typeof item.evidence === "string" ? item.evidence : "",
                      status:
                          typeof item.resolvedInRound === "number"
                              ? isOwnerClosed(item)
                                  ? item.status
                                  : "fix_confirmed"
                              : item.status === "fix_claimed" || item.status === "fix_rejected"
                                ? item.status
                                : "new",
                      ...(typeof item.ownerReason === "string" && { ownerReason: item.ownerReason }),
                      rejectionReason: typeof item.rejectionReason === "string" ? item.rejectionReason : "",
                  },
              ];
          })
        : [];
    const sequence =
        typeof value.sequence === "number" && value.sequence >= items.length ? value.sequence : items.length;
    return { items, sequence };
}

export function isOwnerClosed(item: LedgerItem): boolean {
    return item.status === "deferred" || item.status === "wont_fix";
}

export function applyOwnerDecisions(
    ledger: ReviewLedger,
    decisions: readonly EpicFindingDecision[],
    round: number,
): ReviewLedger {
    const byId = new Map(decisions.map((decision) => [decision.findingId, decision]));
    return {
        ...ledger,
        items: ledger.items.map((item) => {
            const decision = byId.get(item.id);
            if (item.resolvedInRound != null || !decision || decision.title !== item.title) return item;
            return {
                ...item,
                status: decision.decision,
                resolvedInRound: round,
                ownerReason: decision.reason,
                rejectionReason: "",
            };
        }),
    };
}

export function openItems(ledger: ReviewLedger): LedgerItem[] {
    return ledger.items.filter((item) => item.resolvedInRound == null);
}

function resolvedItems(ledger: ReviewLedger): LedgerItem[] {
    return ledger.items.filter((item) => item.resolvedInRound != null);
}

/** Accepted repair completion claims every supplied open issue is settled; only review confirms it. */
export function claimReviewFixes(ledger: ReviewLedger): ReviewLedger {
    return {
        ...ledger,
        items: ledger.items.map((item) =>
            item.resolvedInRound == null ? { ...item, status: "fix_claimed" } : { ...item },
        ),
    };
}

/**
 * Open ledger identities a review result failed to mention.
 *
 * The ledger only converges if every round returns a verdict on every open item.
 * An omission is not neutral: it would let an approval merge over a finding
 * nobody addressed, and it makes a re-reported issue arrive as a new identity
 * beside the original, so one defect becomes two and the count grows each round.
 *
 * @param {ReviewLedger} ledger
 * @param {ReviewFinding[] | undefined} findings
 * @returns {string[]}
 */
export function unaccountedOpenItems(ledger: ReviewLedger, findings: ReviewFinding[] | undefined): string[] {
    const mentioned = new Set(
        (findings || []).map((finding) => finding?.id).filter((id) => typeof id === "string" && id),
    );
    return openItems(ledger)
        .map((item) => item.id)
        .filter((id) => !mentioned.has(id));
}

interface RoundFindingsResult {
    ledger: ReviewLedger;
    resolvedCount: number;
    appendedCount: number;
    counts: ReviewIssueCounts;
}

/**
 * Apply one round's Reviewer result to the ledger.
 *
 * A finding carrying a known id updates that item; `resolved: true` closes it.
 * A finding without a known id is newly discovered and is appended with a fresh
 * identity. Items the Reviewer did not mention stay exactly as they were —
 * silence is not resolution.
 */
export function applyRoundFindings(
    ledger: ReviewLedger,
    findings: ReviewFinding[],
    round: number,
): RoundFindingsResult {
    const next: ReviewLedger = {
        items: ledger.items.map((item) => ({ ...item })),
        sequence: ledger.sequence,
    };
    const byId = new Map(next.items.map((item) => [item.id, item]));
    let resolvedCount = 0;
    let appendedCount = 0;
    let stillFailing = 0;
    let reopened = 0;
    const before = new Map(ledger.items.map((item) => [item.id, item]));
    const counted = new Set<string>();

    for (const finding of findings || []) {
        const existing = finding.id ? byId.get(finding.id) : undefined;
        if (existing) {
            if (isOwnerClosed(existing)) continue;
            const prior = before.get(existing.id);
            if (prior && !finding.resolved && !counted.has(existing.id)) {
                counted.add(existing.id);
                if (prior.resolvedInRound == null) stillFailing++;
                else reopened++;
            }
            if (finding.title) existing.title = finding.title;
            if (finding.requirement) existing.requirement = finding.requirement;
            if (finding.evidence) existing.evidence = finding.evidence;
            existing.status = finding.resolved ? "fix_confirmed" : "fix_rejected";
            existing.rejectionReason = finding.resolved ? "" : finding.rejectionReason || finding.evidence || "";
            if (finding.resolved && existing.resolvedInRound == null) {
                existing.resolvedInRound = round;
                resolvedCount++;
            } else if (!finding.resolved && existing.resolvedInRound != null) {
                // A later round may reopen an item it previously closed.
                existing.resolvedInRound = null;
            }
            continue;
        }
        // An unknown id means the Reviewer invented or mistyped one. Treat the
        // finding as new rather than dropping a real defect on the floor.
        if (finding.resolved) continue;
        const item: LedgerItem = {
            id: `R${round}-${++next.sequence}`,
            openedInRound: round,
            resolvedInRound: null,
            title: finding.title,
            requirement: finding.requirement || "",
            evidence: finding.evidence || "",
            status: "new",
            rejectionReason: "",
        };
        next.items.push(item);
        byId.set(item.id, item);
        appendedCount++;
    }

    const recurring = stillFailing + reopened;
    return {
        ledger: next,
        resolvedCount,
        appendedCount,
        counts: { newIssues: appendedCount, stillFailing, reopened, findings: appendedCount + recurring, recurring },
    };
}

/** Render open items for a Reviewer prompt or a repair packet. */
export function renderOpenItems(ledger: ReviewLedger): string {
    const items = openItems(ledger);
    if (items.length === 0) return "(none)";
    return items.map((item) => formatItem(item)).join("\n\n");
}

/**
 * Render resolved items so a later round can see what was already closed and by
 * which round, without re-litigating it.
 */
export function renderResolvedItems(ledger: ReviewLedger): string {
    const items = resolvedItems(ledger);
    if (items.length === 0) return "(none)";
    return items
        .map((item) => {
            const result = isOwnerClosed(item)
                ? `owner ${item.status === "deferred" ? "deferred" : "won't fix"}: ${item.ownerReason}`
                : `fix confirmed in round ${item.resolvedInRound}`;
            return `- ${item.id} — ${item.title} (${result})`;
        })
        .join("\n");
}

function formatItem(item: LedgerItem): string {
    const lines = [`${item.id} — ${item.title}`];
    lines.push(`  State: ${(item.status || "new").replaceAll("_", " ")}`);
    if (item.rejectionReason) lines.push(`  Fix rejected because: ${item.rejectionReason}`);
    if (item.requirement) lines.push(`  Plan requirement: ${item.requirement}`);
    if (item.evidence) lines.push(`  Evidence: ${item.evidence}`);
    lines.push(`  Opened in round ${item.openedInRound}`);
    return lines.join("\n");
}
