import type { Block } from "@plannotator/ui/types.ts";

export interface ExecutionSectionLabel {
    singular: string;
    plural: string;
}

export const EXECUTION_SECTION_HEADINGS: Readonly<Record<string, ExecutionSectionLabel>> = {
    "expected change surface": { singular: "boundary", plural: "boundaries" },
    "reuse opportunities": { singular: "helper", plural: "helpers" },
    "implementation steps": { singular: "step", plural: "steps" },
    "verification plan": { singular: "check", plural: "checks" },
};

export interface ExecutionSectionSpec {
    id: string;
    headingBlockId: string;
    title: string;
    bodyBlockIds: string[];
    itemCount: number;
    countLabel: string;
    annotationCount: number;
}

function normalizeHeading(text: string): string {
    return text.replace(/\s+/g, " ").trim().toLowerCase();
}

export function slugifySectionHeading(text: string): string {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .trim()
        .replace(/\s+/g, "-");
}

function formatCountLabel(count: number, label: ExecutionSectionLabel): string {
    return `${count} ${count === 1 ? label.singular : label.plural}`;
}

function isNoSupersedesConfirmation(bodyBlocks: readonly Block[]): boolean {
    const nonEmpty = bodyBlocks.filter((item) => item.content.trim().length > 0);
    if (nonEmpty.length === 0) return true;
    if (nonEmpty.length > 1 || nonEmpty.some((item) => item.type === "list-item")) return false;
    const text = nonEmpty[0].content.replace(/[`*_]/g, "").replace(/\s+/g, " ").trim();
    return /^(?:none|n\/a|not applicable)\.?$/i.test(text) || /\bno\s+supersedes\b/i.test(text);
}

export function findExecutionSections(
    blocks: readonly Block[],
    annotations: ReadonlyArray<{ blockId?: string }> = [],
): ExecutionSectionSpec[] {
    const sections: ExecutionSectionSpec[] = [];
    for (let i = 0; i < blocks.length; i += 1) {
        const block = blocks[i];
        if (block.type !== "heading" || block.level !== 2) continue;
        const normalized = normalizeHeading(block.content);
        const isApprovalConfirmation = normalized === "approval confirmation";
        const label = Object.hasOwn(EXECUTION_SECTION_HEADINGS, normalized)
            ? EXECUTION_SECTION_HEADINGS[normalized]
            : undefined;
        if (!label && !isApprovalConfirmation) continue;

        const bodyBlocks: Block[] = [];
        let j = i + 1;
        while (j < blocks.length) {
            const candidate = blocks[j];
            if (candidate.type === "heading" && (candidate.level === 1 || candidate.level === 2)) break;
            bodyBlocks.push(candidate);
            j += 1;
        }

        if (isApprovalConfirmation && !isNoSupersedesConfirmation(bodyBlocks)) continue;

        const bodyBlockIds = bodyBlocks.map((item) => item.id);
        const listItems = bodyBlocks.filter((item) => item.type === "list-item").length;
        const fallbackCount = bodyBlocks.filter((item) => item.content.trim().length > 0).length;
        const itemCount = isApprovalConfirmation ? 0 : listItems > 0 ? listItems : fallbackCount;
        const idSet = new Set([block.id, ...bodyBlockIds]);
        const annotationCount = annotations.filter((note) => note.blockId && idSet.has(note.blockId)).length;

        sections.push({
            id: slugifySectionHeading(block.content),
            headingBlockId: block.id,
            title: block.content.trim(),
            bodyBlockIds,
            itemCount,
            countLabel: isApprovalConfirmation ? "0 supersedes" : formatCountLabel(itemCount, label!),
            annotationCount,
        });
    }
    return sections;
}

export function findSectionForBlockId(
    sections: readonly ExecutionSectionSpec[],
    blockId: string | null | undefined,
): string | null {
    if (!blockId) return null;
    for (const section of sections) {
        if (section.headingBlockId === blockId || section.bodyBlockIds.includes(blockId)) {
            return section.id;
        }
    }
    return null;
}
