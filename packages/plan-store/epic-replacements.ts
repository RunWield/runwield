import { diffChars, diffWordsWithSpace } from "diff";
import { planBodyHash, type Plan } from "./adapter.ts";
import { wrappedRequirementMatches } from "./requirement-quote.ts";

interface AcceptedReplacement {
    reviewedHash: string;
    supersededRequirement?: string;
    replacementRequirement?: string;
}

function unchangedSpans(previousBody: string, body: string, start: number, end: number) {
    const suffix = previousBody.length - end;
    const unchanged = [{ start: 0, end: start, offset: 0 }];
    let before = start;
    let after = start;
    const oldText = previousBody.slice(start, end);
    const newText = body.slice(start, body.length - suffix);
    // Prefer an insertion between whole tokens over one that splits a shared prefix inside a word.
    const words = newText.length > oldText.length ? diffWordsWithSpace(oldText, newText) : undefined;
    const changes = words && !words.some(({ removed }) => removed) ? words : diffChars(oldText, newText);
    for (const { value, added, removed } of [
        ...changes,
        { value: previousBody.slice(end), added: false, removed: false },
    ]) {
        if (!added && !removed) {
            const last = unchanged[unchanged.length - 1];
            if (last.end === before && last.offset + (last.end - last.start) === after) last.end += value.length;
            else unchanged.push({ start: before, end: before + value.length, offset: after });
        }
        if (!added) before += value.length;
        if (!removed) after += value.length;
    }
    return unchanged;
}

function singleInsertion(previousBody: string, body: string, start: number, end: number) {
    const length = body.length - previousBody.length;
    if (length <= 0) return;
    // Shared text can make several insertion points valid within the edited range.
    let latest = start;
    while (latest < end && previousBody[latest] === body[latest]) latest++;
    let earliest = end;
    while (earliest > start && previousBody[earliest - 1] === body[earliest + length - 1]) earliest--;
    if (earliest <= latest) return { earliest, latest, length };
}

function requirementCovers(body: string, quote: string, offset: number, length: number) {
    const exact = body.lastIndexOf(quote, offset);
    if (exact !== -1 && exact + quote.length >= offset + length) return true;
    for (const match of wrappedRequirementMatches(body, quote) ?? []) {
        if (match.index > offset) break;
        if (match.index + match[1].length >= offset + length) return true;
    }
    return false;
}

export function epicReplacementLocations(plan: Plan, previousBody: string, body: string, change: AcceptedReplacement) {
    const { supersededRequirement: oldQuote, replacementRequirement: newQuote } = change;
    const position = oldQuote ? previousBody.indexOf(oldQuote) : -1;
    const quoted =
        oldQuote &&
        newQuote &&
        position !== -1 &&
        previousBody.indexOf(oldQuote, position + 1) === -1 &&
        previousBody.slice(0, position) + newQuote + previousBody.slice(position + oldQuote.length) === body;
    const offsets: Record<number, number> = {};
    const locations = plan.epicReplacementLocations;
    if (locations?.bodyHash === planBodyHash(previousBody) && Object.keys(locations.offsets).length) {
        // An intact copy gives stronger location evidence than a diff that can split it across an insertion.
        const intact = quoted ? -1 : body.indexOf(previousBody);
        const start = quoted ? position : 0;
        const end = quoted ? position + oldQuote.length : previousBody.length;
        const unchanged =
            intact !== -1 && body.indexOf(previousBody, intact + 1) === -1
                ? [{ start: 0, end: previousBody.length, offset: intact }]
                : unchangedSpans(previousBody, body, start, end);
        const insertion = intact !== -1 ? undefined : singleInsertion(previousBody, body, start, end);
        for (const [index, offset] of Object.entries(locations.offsets)) {
            const entry = plan.state.deviations[Number(index)];
            const text = entry?.replacementRequirement;
            if (!text || entry.previousHash === change.reviewedHash) continue;
            // An exact reversal at the tracked location cancels the edit even if its text survives as a substring.
            if (quoted && offset === position && oldQuote === text && newQuote === entry.supersededRequirement)
                continue;
            const span = unchanged.find(({ start, end }) => start <= offset && offset + text.length <= end);
            let mapped: number;
            if (span) mapped = span.offset + offset - span.start;
            else if (insertion) {
                // Recover a split span only if every intact alignment puts it at the same offset.
                const fitsBefore = offset + text.length <= insertion.latest;
                const fitsAfter = offset >= insertion.earliest;
                if (fitsBefore === fitsAfter) continue;
                mapped = fitsBefore ? offset : offset + insertion.length;
            } else continue;
            // A wider edit can restore the original while leaving the replacement inside it.
            const original = entry.supersededRequirement;
            if (
                original &&
                requirementCovers(body, original, mapped, text.length) &&
                !requirementCovers(previousBody, original, offset, text.length)
            )
                continue;
            offsets[Number(index)] = mapped;
        }
    }
    if (quoted) offsets[plan.state.deviations.length] = position;
    return { bodyHash: planBodyHash(body), offsets };
}

export function effectiveEpicReplacementOffsets(plan: Plan) {
    const locations = plan.epicReplacementLocations;
    if (locations?.bodyHash === planBodyHash(plan.body)) return locations.offsets;
}
