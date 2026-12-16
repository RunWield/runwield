import { truncateToWidth, type SelectListLayoutOptions } from "@earendil-works/pi-tui";
import type { PlanStatus, PlanSummary, PlanType } from "@runwield/plan-store";

const priority: Record<PlanStatus, number> = {
    failed: 0,
    implemented: 1,
    reviewed: 2,
    ready_for_work: 3,
    ready_for_decomposition: 4,
    draft: 5,
    approved: 6,
    in_progress: 7,
    verified: 8,
    user_verified: 8,
    closed_without_verification: 9,
    on_hold: 10,
};

const classification: Record<PlanType, string> = {
    epic: "Epic",
    sequence: "Sequence",
    change: "Planned Change",
};

function byTitle(a: PlanSummary, b: PlanSummary) {
    return a.title.localeCompare(b.title) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

function rank(plan: PlanSummary) {
    return plan.status && Object.hasOwn(priority, plan.status) ? priority[plan.status] : Infinity;
}

export function comparePlans(a: PlanSummary, b: PlanSummary) {
    return rank(a) - rank(b) || Number(a.type === "change") - Number(b.type === "change") || byTitle(a, b);
}

export function compareChildren(a: PlanSummary, b: PlanSummary) {
    return (a.order ?? Infinity) - (b.order ?? Infinity) || byTitle(a, b);
}

export function planPicker(plans: PlanSummary[]) {
    const options = plans.map(({ id, title, name, type, status }) => {
        const kind = type ? classification[type] : "";
        const state = status ? status[0].toUpperCase() + status.slice(1).replaceAll("_", " ") : "Unavailable";
        return { value: id, label: `${title}  ${kind}  ${state}`, title, kind, state, searchText: name };
    });
    const rows = new Map(options.map((row) => [row.value, row]));
    const kindWidth = Math.max(...options.map((row) => row.kind.length));
    const stateWidth = Math.max(...options.map((row) => row.state.length));
    const layout: SelectListLayoutOptions = {
        truncatePrimary({ item, maxWidth, text }) {
            const row = rows.get(item.value);
            if (!row) return truncateToWidth(text, maxWidth);
            const { title, kind, state } = row;
            const titleWidth = maxWidth - kindWidth - stateWidth - 4;
            if (titleWidth < 4) {
                // Keep the title identifiable even when three columns cannot fit.
                const space = maxWidth - stateWidth - 2;
                return space < 4
                    ? truncateToWidth(title, maxWidth)
                    : `${truncateToWidth(title, space, "...", true)}  ${state}`;
            }
            return `${truncateToWidth(title, titleWidth, "...", true)}  ${kind.padEnd(kindWidth)}  ${state}`;
        },
    };
    return { options, layout };
}
