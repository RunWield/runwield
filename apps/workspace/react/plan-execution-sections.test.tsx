// @ts-nocheck: Browser tests install happy-dom globals around the real review surface.
import { test } from "node:test";
import { act } from "react";
import { assertEquals, assertStringIncludes } from "../../../test-support/assertions.ts";
import { withReview } from "../../../test-support/browser-review/plan-review-dom.tsx";

const canonicalPlan = [
    "# Sample Plan",
    "",
    "## Context",
    "",
    "Context stays visible.",
    "",
    "## Objective",
    "",
    "Objective stays visible.",
    "",
    "## Approach",
    "",
    "Approach stays visible.",
    "",
    "## Edge Cases & Considerations",
    "",
    "- Edge case stays visible.",
    "",
    "## Expected Change Surface",
    "",
    "- `a.ts` — change A",
    "- `b.ts` — change B",
    "",
    "## Reuse Opportunities",
    "",
    "- `helper.ts` — reuse helper",
    "",
    "## Implementation Steps",
    "",
    "- Step one outcome.",
    "- Step two outcome.",
    "",
    "## Verification Plan",
    "",
    "- Check one passes.",
    "",
    "### Scenarios",
    "",
    "- **S-1** Given X, when Y, then Z.",
].join("\n");

test("canonical Execution sections start collapsed with 18px chevron and counts, then toggle cleanly", async () => {
    await withReview(async ({ container, button }) => {
        const disclosures = [...container.querySelectorAll(".rw-exec-disclosure")];
        assertEquals(disclosures.length, 4);
        assertEquals(
            disclosures.every((el) => el.getAttribute("aria-expanded") === "false"),
            true,
        );
        assertEquals(
            disclosures.every((el) => Boolean(el.querySelector("svg.rw-exec-chevron"))),
            true,
        );
        assertStringIncludes(disclosures[0].textContent, "Expected Change Surface");
        assertStringIncludes(disclosures[0].textContent, "2 boundaries");
        assertStringIncludes(disclosures[2].textContent, "2 steps");

        // Overview content stays visible while Execution body elements are hidden.
        const collapsed = container.querySelectorAll('[data-rw-exec-collapsed="true"]');
        assertEquals(collapsed.length > 0, true);
        assertEquals(
            [...collapsed].every((el) => el.hidden === true),
            true,
        );

        // Expand one section.
        await act(() => disclosures[2].click());
        assertEquals(disclosures[2].getAttribute("aria-expanded"), "true");
        assertEquals(disclosures[0].getAttribute("aria-expanded"), "false");

        // Expand all / collapse all toggle.
        await act(() => button("Expand all execution").click());
        assertEquals(
            disclosures.every((el) => el.getAttribute("aria-expanded") === "true"),
            true,
        );
        assertEquals(container.querySelectorAll('[data-rw-exec-collapsed="true"]').length, 0);

        await act(() => button("Collapse execution").click());
        assertEquals(
            disclosures.every((el) => el.getAttribute("aria-expanded") === "false"),
            true,
        );
    }, canonicalPlan);
});

test("placeholder Approval Confirmation collapses between Execution sections while real supersedes stay visible", async () => {
    const withPlaceholder = [
        "# Sample Plan",
        "",
        "## Implementation Steps",
        "",
        "- Step one outcome.",
        "",
        "## Approval Confirmation",
        "",
        "No `supersedes` Work Record IDs are proposed for this Plan.",
        "",
        "## Verification Plan",
        "",
        "- Check one passes.",
    ].join("\n");

    await withReview(({ container }) => {
        const disclosures = [...container.querySelectorAll(".rw-exec-disclosure")];
        assertEquals(disclosures.length, 3);
        assertStringIncludes(disclosures[1].textContent, "Approval Confirmation");
        assertStringIncludes(disclosures[1].textContent, "0 supersedes");
        assertEquals(disclosures[1].getAttribute("aria-expanded"), "false");
    }, withPlaceholder);

    const withRealSupersedes = [
        "# Sample Plan",
        "",
        "## Approval Confirmation",
        "",
        "- `WR-123` — materially replaces the old auth flow.",
        "",
        "## Implementation Steps",
        "",
        "- Step one outcome.",
    ].join("\n");

    await withReview(({ container }) => {
        const disclosures = [...container.querySelectorAll(".rw-exec-disclosure")];
        assertEquals(disclosures.length, 1);
        assertStringIncludes(disclosures[0].textContent, "Implementation Steps");
        assertStringIncludes(container.textContent, "WR-123");
    }, withRealSupersedes);
});
