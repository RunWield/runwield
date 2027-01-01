import { useEffect, useMemo, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Annotation, Block } from "@plannotator/ui/types.ts";
import { RunWieldButton } from "@runwield/design-system/components/react/RunWieldPrimitives";
import {
    findExecutionSections,
    findSectionForBlockId,
    slugifySectionHeading,
    type ExecutionSectionSpec,
} from "./plan-sections.ts";

interface PlanExecutionSectionsProps {
    containerRef: RefObject<HTMLElement | null>;
    blocks: Block[];
    annotations: Annotation[];
    selectedAnnotationId: string | null;
    activeSection: string | null;
}

interface SectionMount {
    section: ExecutionSectionSpec;
    headerTarget: HTMLElement;
    headingNode: HTMLElement;
}

function containsAnyBlockId(element: Element, blockIds: Set<string>): boolean {
    if (element instanceof HTMLElement && element.dataset.blockId && blockIds.has(element.dataset.blockId)) {
        return true;
    }
    const nested = element.querySelectorAll("[data-block-id]");
    for (const node of nested) {
        if (node instanceof HTMLElement && node.dataset.blockId && blockIds.has(node.dataset.blockId)) {
            return true;
        }
    }
    return false;
}

function ChevronIcon() {
    return (
        <svg className="rw-exec-chevron" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path
                d="M7 4.5L13 10L7 15.5"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

/**
 * Collapses canonical Execution Contract sections (Expected Change Surface,
 * Reuse Opportunities, Implementation Steps, Verification Plan) in place over
 * the rendered Viewer article while keeping Overview sections and print output open.
 */
export function PlanExecutionSections({
    containerRef,
    blocks,
    annotations,
    selectedAnnotationId,
    activeSection,
}: PlanExecutionSectionsProps) {
    const sections = useMemo(() => findExecutionSections(blocks, annotations), [blocks, annotations]);
    const sectionKey = useMemo(
        () => sections.map((section) => `${section.id}:${section.headingBlockId}`).join("|"),
        [sections],
    );
    const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
    const [barMount, setBarMount] = useState<HTMLElement | null>(null);
    const [sectionMounts, setSectionMounts] = useState<SectionMount[]>([]);

    const levelOneOrTwoIds = useMemo(
        () => new Set(blocks.filter((b) => b.type === "heading" && (b.level === 1 || b.level === 2)).map((b) => b.id)),
        [blocks],
    );

    // Auto-expand when the user selects an annotation inside a collapsed section.
    useEffect(() => {
        if (!selectedAnnotationId) return;
        const selected = annotations.find((item) => item.id === selectedAnnotationId);
        const targetSectionId = findSectionForBlockId(sections, selected?.blockId);
        if (!targetSectionId) return;
        setExpandedIds((prev) => {
            if (prev.has(targetSectionId)) return prev;
            const next = new Set(prev);
            next.add(targetSectionId);
            return next;
        });
    }, [selectedAnnotationId, annotations, sections]);

    // Auto-expand when the user jumps to a TOC heading inside a collapsed section.
    useEffect(() => {
        if (!activeSection) return;
        const slug = slugifySectionHeading(activeSection);
        const match = sections.find(
            (section) =>
                section.id === activeSection || section.id === slug || section.headingBlockId === activeSection,
        );
        if (!match) return;
        setExpandedIds((prev) => {
            if (prev.has(match.id)) return prev;
            const next = new Set(prev);
            next.add(match.id);
            return next;
        });
    }, [activeSection, sections]);

    // Mount disclosure headers once per Plan structure so toggling preserves focus.
    useEffect(() => {
        const container = containerRef.current;
        if (!container || sections.length === 0) {
            setBarMount(null);
            setSectionMounts([]);
            return;
        }

        const cleanups: Array<() => void> = [];
        const mounts: SectionMount[] = [];
        let createdBar: HTMLElement | null = null;

        sections.forEach((section, index) => {
            const headingNode = Array.from(container.querySelectorAll<HTMLElement>("[data-block-id]")).find(
                (el) => el.dataset.blockId === section.headingBlockId,
            );
            if (!headingNode || !headingNode.parentElement) return;
            const parent = headingNode.parentElement;

            if (index === 0) {
                const bar = document.createElement("div");
                bar.className = "rw-exec-bar-mount";
                parent.insertBefore(bar, headingNode);
                createdBar = bar;
                cleanups.push(() => bar.remove());
            }

            const headerTarget = document.createElement("div");
            headerTarget.className = "rw-exec-header-mount";
            parent.insertBefore(headerTarget, headingNode);
            const previousHidden = headingNode.hidden;
            headingNode.hidden = true;
            cleanups.push(() => {
                headingNode.hidden = previousHidden;
                headerTarget.remove();
            });

            mounts.push({ section, headerTarget, headingNode });
        });

        setBarMount(createdBar);
        setSectionMounts(mounts);

        return () => {
            cleanups.forEach((cleanup) => cleanup());
        };
    }, [containerRef, sectionKey]);

    // Toggle body sibling visibility in place without recreating disclosure mounts.
    useEffect(() => {
        if (sectionMounts.length === 0) return;
        const cleanups: Array<() => void> = [];
        for (const { section, headingNode } of sectionMounts) {
            const isOpen = expandedIds.has(section.id);
            let sibling = headingNode.nextElementSibling;
            while (sibling) {
                if (containsAnyBlockId(sibling, levelOneOrTwoIds)) break;
                if (sibling instanceof HTMLElement && !sibling.classList.contains("rw-exec-header-mount")) {
                    const el = sibling;
                    const prevHidden = el.hidden;
                    const prevCollapsed = el.dataset.rwExecCollapsed;
                    el.hidden = !isOpen;
                    if (isOpen) {
                        delete el.dataset.rwExecCollapsed;
                    } else {
                        el.dataset.rwExecCollapsed = "true";
                    }
                    cleanups.push(() => {
                        el.hidden = prevHidden;
                        if (prevCollapsed === undefined) delete el.dataset.rwExecCollapsed;
                        else el.dataset.rwExecCollapsed = prevCollapsed;
                    });
                }
                sibling = sibling.nextElementSibling;
            }
        }
        return () => {
            cleanups.forEach((cleanup) => cleanup());
        };
    }, [sectionMounts, expandedIds, levelOneOrTwoIds]);

    if (sections.length === 0) return null;

    const allExpanded = sections.every((section) => expandedIds.has(section.id));

    function toggleSection(id: string) {
        setExpandedIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    }

    function toggleAll() {
        if (allExpanded) {
            setExpandedIds(new Set());
        } else {
            setExpandedIds(new Set(sections.map((section) => section.id)));
        }
    }

    return (
        <>
            {barMount &&
                createPortal(
                    <div className="rw-exec-collapse-bar" data-print-hide>
                        <span>
                            <strong>Execution Contract</strong> — collapsed by default for quick intent review
                        </span>
                        <RunWieldButton type="button" onClick={toggleAll}>
                            {allExpanded ? "Collapse execution" : "Expand all execution"}
                        </RunWieldButton>
                    </div>,
                    barMount,
                )}
            {sectionMounts.map(({ headerTarget, section: mountSection }) => {
                const current = sections.find((item) => item.id === mountSection.id) ?? mountSection;
                const isOpen = expandedIds.has(current.id);
                return createPortal(
                    <button
                        type="button"
                        className="rw-exec-disclosure"
                        aria-expanded={isOpen}
                        data-exec-section={current.id}
                        data-print-hide
                        onClick={() => toggleSection(current.id)}
                    >
                        <ChevronIcon />
                        <span>{current.title}</span>
                        <span className="rw-exec-meta">
                            <span className="rw-exec-pill">{current.countLabel}</span>
                            {current.annotationCount > 0 && (
                                <span className="rw-exec-pill rw-exec-pill-accent">
                                    {current.annotationCount} {current.annotationCount === 1 ? "note" : "notes"}
                                </span>
                            )}
                        </span>
                    </button>,
                    headerTarget,
                    current.id,
                );
            })}
        </>
    );
}
