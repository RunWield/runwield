/**
 * RunWield-written child blocks in an Epic body.
 *
 * A child's AI review records Integration Notes, and a child's confirmed
 * deviations are summarized, inside marked blocks of the Epic. RunWield writes
 * these blocks while the child's attempt runs, after the Epic input was frozen,
 * so reviewed-input checks must recognize them as RunWield's own writes.
 */

export type EpicProjectionKind = "integration-notes" | "child-plan-deviations";

interface EpicProjectionSection {
    heading: string;
    parentHeading: string;
    intro: string;
}

const SECTIONS: Record<EpicProjectionKind, EpicProjectionSection> = {
    "integration-notes": {
        heading: "### Integration Notes",
        parentHeading: "## Verification Plan",
        intro: "Left by the reviewers of individual children for the integration review. These are places to look, not requirements.",
    },
    "child-plan-deviations": {
        heading: "### Child Plan Deviations",
        parentHeading: "## Objective",
        intro: "User-confirmed replacements from child Plans. Each child Plan remains the authority for its deviations.",
    },
};

const BLOCK_PATTERN =
    /^<!-- runwield:(integration-notes|child-plan-deviations):start child="([^"]*)" -->\n\*\*[^\n]*\*\*\n\n([\s\S]*?)\n<!-- runwield:\1:end child="\2" -->$/gm;

function childMarker(kind: EpicProjectionKind, edge: "start" | "end", childPlanName: string): string {
    return `<!-- runwield:${kind}:${edge} child="${childPlanName.replaceAll('"', "&quot;")}" -->`;
}

/** Replace one child's block without changing other children or user-owned text. An empty list removes the block. */
export function withEpicChildBlock(
    markdown: string,
    kind: EpicProjectionKind,
    childPlanName: string,
    lines: string[],
): string {
    const section = SECTIONS[kind];
    const start = childMarker(kind, "start", childPlanName);
    const end = childMarker(kind, "end", childPlanName);
    const block = lines.length ? [start, `**${childPlanName}**`, "", ...lines, end].join("\n") : "";
    const startIndex = markdown.indexOf(start);
    const endIndex = markdown.indexOf(end);
    if (startIndex >= 0 && endIndex > startIndex) {
        return markdown.slice(0, startIndex) + block + markdown.slice(endIndex + end.length);
    }
    if (!block) return markdown;

    const bodyLines = markdown.replace(/\s+$/, "").split("\n");
    const headingIndex = bodyLines.findIndex((line) => line.trim() === section.heading);
    if (headingIndex >= 0) {
        let managedEnd: string | null = null;
        const after = bodyLines.slice(headingIndex + 1).findIndex((line) => {
            if (managedEnd) {
                if (line === managedEnd) managedEnd = null;
                return false;
            }
            if (line.startsWith(`<!-- runwield:${kind}:start child="`)) {
                managedEnd = line.replace(":start child=", ":end child=");
                return false;
            }
            return /^#{2,3}\s/.test(line);
        });
        const insertAt = after < 0 ? bodyLines.length : headingIndex + 1 + after;
        const before = bodyLines.slice(0, insertAt).join("\n").replace(/\s+$/, "");
        const rest = bodyLines.slice(insertAt).join("\n");
        return `${before}\n\n${block}\n${rest ? `\n${rest}\n` : ""}`;
    }

    const parentIndex = bodyLines.findIndex(
        (line) => line.trim().toLowerCase() === section.parentHeading.toLowerCase(),
    );
    const content = `${section.heading}\n\n${section.intro}\n\n${block}`;
    if (parentIndex < 0) return `${bodyLines.join("\n")}\n\n${content}\n`;
    const after = bodyLines.slice(parentIndex + 1).findIndex((line) => /^##\s/.test(line));
    const insertAt = after < 0 ? bodyLines.length : parentIndex + 1 + after;
    const before = bodyLines.slice(0, insertAt).join("\n").replace(/\s+$/, "");
    const rest = bodyLines.slice(insertAt).join("\n");
    return `${before}\n\n${content}\n${rest ? `\n${rest}\n` : ""}`;
}

interface EpicChildBlock {
    kind: EpicProjectionKind;
    childPlanName: string;
    lines: string[];
}

function epicChildBlocks(markdown: string): Map<string, EpicChildBlock> {
    const blocks = new Map<string, EpicChildBlock>();
    for (const [, marker = "", child = "", content = ""] of markdown.matchAll(BLOCK_PATTERN)) {
        const kind: EpicProjectionKind = marker === "integration-notes" ? marker : "child-plan-deviations";
        const childPlanName = child.replaceAll("&quot;", '"');
        blocks.set(`${kind}\n${childPlanName}`, { kind, childPlanName, lines: content.split("\n") });
    }
    return blocks;
}

/** True when RunWield's child block writes alone turn `retained` into `live`. */
export function differsOnlyByEpicProjections(retained: string, live: string): boolean {
    const liveBlocks = epicChildBlocks(live);
    let expected = retained;
    for (const block of liveBlocks.values())
        expected = withEpicChildBlock(expected, block.kind, block.childPlanName, block.lines);
    for (const [key, block] of epicChildBlocks(retained))
        if (!liveBlocks.has(key)) expected = withEpicChildBlock(expected, block.kind, block.childPlanName, []);
    return expected === live;
}
