// @ts-nocheck: Browser tests install happy-dom globals around the real review surface.
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { act } from "react";
import { assertEquals, assertStringIncludes } from "../../../test-support/assertions.ts";
import { reviewFileContentApi } from "@runwield/browser-review/routes/api/review-file-handlers";
import { withReview } from "../../../test-support/browser-review/plan-review-dom.tsx";

for (const mode of ["standalone", "workspace"]) {
    for (const [label, href, file] of [
        ["PRD", "../../docs/prd/core.md#review", "docs/prd/core.md"],
        ["nested Plan PRD", "../../prd/core.md#review", "docs/prd/core.md"],
        ["source", "../../packages/workflow/review.ts#L1", "packages/workflow/review.ts"],
    ]) {
        test(`Saved Plan opens a ${label} link in ${mode} mode`, async () => {
            const cwd = await mkdtemp(join(tmpdir(), "review-saved-links-"));
            try {
                const target = join(cwd, file);
                await mkdir(dirname(target), { recursive: true });
                await writeFile(target, "Saved Plan link target\n");
                await withReview(
                    async ({ container }) => {
                        const previousFetch = globalThis.fetch;
                        let requested;
                        globalThis.fetch = (url, options) => {
                            if (!String(url).includes("content?")) return previousFetch(url, options);
                            requested = new URL(url, "http://localhost");
                            return new Promise(() => {});
                        };
                        await act(() => container.querySelector(`a[href="${href}"]`).click());
                        const response = await reviewFileContentApi(new Request(requested), { cwd });
                        const body = await response.json();
                        assertEquals(body.error, undefined);
                        assertEquals(body.filepath, file);
                        assertEquals(body.contents, "Saved Plan link target\n");
                    },
                    `# Saved Plan\n\n[Open ${label}](${href})\n`,
                    { mode, projectId: "project-1", planId: "saved-plan", planPath: "plan:saved-plan" },
                );
            } finally {
                await rm(cwd, { recursive: true });
            }
        });
    }
    test(`Plan Review opens a nested Plan's relative Epic link in ${mode} mode`, async () => {
        const cwd = await mkdtemp(join(tmpdir(), "review-links-"));
        try {
            await mkdir(join(cwd, "docs/plans/external-plan-store"), { recursive: true });
            await writeFile(join(cwd, "docs/plans/external-plan-store.md"), "# External Plan Store Epic\n");
            await withReview(
                async ({ container }) => {
                    const previousFetch = globalThis.fetch;
                    let requested;
                    globalThis.fetch = (url, options) => {
                        if (!String(url).includes("content?")) return previousFetch(url, options);
                        requested = new URL(url, "http://localhost");
                        // Inspect the request without mounting the code viewer's browser-only custom element.
                        return new Promise(() => {});
                    };
                    await act(() => container.querySelector('a[href="../external-plan-store.md"]').click());
                    assertEquals(requested.searchParams.get("base"), "docs/plans/external-plan-store");
                    assertEquals(
                        requested.pathname,
                        mode === "workspace" ? "/api/owner/projects/project-1/files/content" : "/api/file-content",
                    );
                    const response = await reviewFileContentApi(new Request(requested), { cwd });
                    const body = await response.json();
                    assertEquals(body.codeFile, true);
                    assertStringIncludes(body.contents, "External Plan Store Epic");
                },
                "# Child Plan\n\n[Epic](../external-plan-store.md)\n",
                {
                    mode,
                    projectId: "project-1",
                    planPath: "docs/plans/external-plan-store/plan-2.md",
                },
            );
        } finally {
            await rm(cwd, { recursive: true });
        }
    });
}
