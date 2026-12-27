// @ts-nocheck: Browser tests install happy-dom globals around the real review surface.
import { test } from "node:test";
import { planBodyHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act } from "react";
import { assertEquals, assertStringIncludes } from "../../../test-support/assertions.ts";
import { withReview } from "../../../test-support/browser-review/plan-review-dom.tsx";

const plan =
    "---\nclassification: FEATURE\nsummary: Display metadata\n---\n\n# Review display\n\nKeep the Plan body visible.\n";

test("Plan Review starts wide with hidden front matter and can show and hide it", async () => {
    await withReview(async ({ container, button }) => {
        const article = () => container.querySelector('article[data-print-region="article"]');
        assertEquals(container.querySelector("[data-plan-width]").dataset.planWidth, "wide");
        assertStringIncludes(article().textContent, "Keep the Plan body visible.");
        assertEquals(article().textContent.includes("Display metadata"), false);
        assertEquals(button("Show front matter").getAttribute("aria-expanded"), "false");
        assertEquals(button("Show front matter").classList.contains("rw-review-toolbar-trigger"), true);
        assertEquals(Boolean(button("Show front matter").querySelector('svg[aria-hidden="true"]')), true);
        await act(() => button("Show front matter").click());
        assertStringIncludes(article().textContent, "Display metadata");
        assertEquals(button("Hide front matter").getAttribute("aria-expanded"), "true");
        await act(() => button("Hide front matter").click());
        assertEquals(article().textContent.includes("Display metadata"), false);
        assertStringIncludes(article().textContent, "Keep the Plan body visible.");
    }, plan);
});

test("desktop Plan Review keeps delivery and front matter inline", async () => {
    await withReview(
        ({ container, button }) => {
            const delivery = container.querySelector(".rw-plan-review-header-actions > .rw-plan-review-delivery");
            assertStringIncludes(delivery.textContent, "feature/login");
            assertEquals(delivery.parentElement.contains(button("Approve & Run")), true);
            assertEquals(
                button("Show front matter").matches(
                    ".rw-plan-review-mode-actions > .rw-icon-button.rw-review-toolbar-trigger",
                ),
                true,
            );
            assertEquals(button("Review tools"), undefined);
        },
        plan,
        { frontmatter: { delivery: { kind: "git", target: "feature/login", merge: "user" } } },
    );
});

test("compact Workspace review keeps delivery in the Workspace approval group", async () => {
    await withReview(
        async ({ browser, container }) => {
            await act(() => browser.happyDOM.setWindowSize({ width: 390, height: 844 }));
            const actions = browser.document.querySelector(
                "[data-workspace-header-actions] .rw-plan-review-header-actions",
            );
            assertStringIncludes(
                actions.querySelector(":scope > .rw-plan-review-delivery").textContent,
                "feature/login",
            );
            assertEquals(Boolean(actions.querySelector('button[aria-label="Execution options"]')), true);
            assertEquals(Boolean(actions.querySelector(".rw-approval-split-menu")), true);
            assertEquals(container.querySelector(".rw-plannotator-toolbar"), null);
        },
        plan,
        {
            presentation: "workspace",
            payload: { frontmatter: { delivery: { kind: "git", target: "feature/login", merge: "user" } } },
        },
    );
});

test("Edit keeps front matter available while its View card is hidden", async () => {
    await withReview(async ({ container, button }) => {
        await act(() => button("Edit").click());
        assertEquals(button("Show front matter"), undefined);
        const editor = container.querySelector('[role="textbox"]');
        assertStringIncludes(editor.textContent, "classification");
        assertStringIncludes(editor.textContent, "FEATURE");
        assertStringIncludes(editor.textContent, "Display metadata");
    }, plan);
});

test("Plan Review has no front matter control when the Plan has none", async () => {
    await withReview(({ container, button }) => {
        assertEquals(button("Show front matter"), undefined);
        assertEquals(button("Hide front matter"), undefined);
        assertStringIncludes(container.textContent, "Body without metadata.");
    }, "# Review display\n\nBody without metadata.\n");
});

const packagePayload = {
    documentRevision: "package-revision",
    planId: "overview",
    planName: "sequence",
    linkedFiles: {
        "context.md": "# Canonical overview\n\nHome context prose.\n",
        "validation.md": "# Validation\n\n[Context](context.md)\n",
    },
};

test("package review preserves Sequence tabs and grouped decisions after reading evidence", async () => {
    await withReview(
        async ({ browser, container, button, submitted }) => {
            const tab = () =>
                container.querySelector('[role="tab"][data-value="child"]') ||
                [...container.querySelectorAll('[role="tab"]')].find((node) => node.textContent.includes("Child Plan"));
            assertEquals(Boolean(tab()), true);
            await act(() => tab().focus());
            assertStringIncludes(container.querySelector('[role="tabpanel"]:not([hidden])').textContent, "Child body");
            assertStringIncludes(container.textContent, "Sequence and 1 Plans");
            const select = container.querySelector("#review-document");
            await act(() => {
                select.value = "validation.md";
                select.dispatchEvent(new browser.Event("change", { bubbles: true }));
            });
            await act(() => {
                select.value = "context.md";
                select.dispatchEvent(new browser.Event("change", { bubbles: true }));
            });
            assertEquals(tab().getAttribute("aria-selected"), "true");
            assertEquals(Boolean(button("Approve & Execute")), true);
            await act(() => button("Approve & Execute").click());
            assertEquals(
                submitted[0].documents.map((document) => document.planId),
                ["overview", "child"],
            );
        },
        packagePayload.linkedFiles["context.md"],
        {
            ...packagePayload,
            sequenceDocuments: [
                {
                    planId: "overview",
                    planName: "sequence",
                    plan: packagePayload.linkedFiles["context.md"],
                    frontmatter: { classification: "PROJECT" },
                },
                {
                    planId: "child",
                    planName: "sequence/child",
                    plan: "# Child Plan\n\nChild body\n",
                    frontmatter: { classification: "PLANNED_CHANGE" },
                },
            ],
        },
    );
});

test("R2-5: compact Sequence demo opens a listed file from a child tab", async () => {
    const nativeFetch = globalThis.fetch;
    const overview = "# Sequence overview\n\nReview the child Plan.\n";
    const path = "src/review.ts";
    const contents = "export const reviewReady = true;";
    await withReview(
        async ({ browser, container, button }) => {
            const fallbackFetch = globalThis.fetch;
            globalThis.fetch = (url, options) =>
                String(url).startsWith("data:") ? nativeFetch(url, options) : fallbackFetch(url, options);
            await act(() => browser.happyDOM.setWindowSize({ width: 390, height: 844 }));
            await act(() => button("1. Child Plan").click());
            await act(() => button("Review tools").click());
            await act(() => browser.document.querySelector('[title="Inspect files referenced by this Plan"]').click());
            const file = [...browser.document.querySelectorAll("button")].find(
                (entry) => entry.textContent.trim() === path,
            );
            await act(() => file.click());
            const viewer = browser.document.querySelector("diffs-container");
            assertStringIncludes(viewer?.shadowRoot?.textContent ?? container.textContent, contents);
        },
        overview,
        {
            mode: "dev",
            planId: "feature-fixture",
            affectedPaths: [path],
            linkedFiles: { [path]: contents },
            sequenceDocuments: [
                { planId: "overview", plan: overview, frontmatter: { classification: "PROJECT" } },
                { planId: "child", plan: "# Child Plan\n", frontmatter: { classification: "PLANNED_CHANGE" } },
            ],
        },
    );
});

test("package evidence links open canonical context in the shared reader without navigation", async () => {
    const nativeFetch = globalThis.fetch;
    await withReview(
        async ({ browser, container }) => {
            const select = container.querySelector("#review-document");
            await act(() => {
                select.value = "validation.md";
                select.dispatchEvent(new browser.Event("change", { bubbles: true }));
            });
            const fallbackFetch = globalThis.fetch;
            globalThis.fetch = (url, options) =>
                String(url).startsWith("data:") ? nativeFetch(url, options) : fallbackFetch(url, options);
            const link = [...container.querySelectorAll("a")].find(
                (node) => !node.closest("[hidden]") && node.textContent === "Context",
            );
            await act(async () => {
                link.click();
                await new Promise((resolve) => setTimeout(resolve, 50));
            });
            assertStringIncludes(
                [...browser.document.querySelectorAll("diffs-container")]
                    .map((node) => node.shadowRoot?.textContent || "")
                    .join(""),
                "Home context prose.",
            );
            assertEquals(browser.location.pathname, "/review");
        },
        packagePayload.linkedFiles["context.md"],
        packagePayload,
    );
});

for (const [surface, mode] of [
    ["Standalone", "workflow"],
    ["Workspace", "workspace"],
] as const) {
    test(`${surface} Sequence child links resolve their own documents before and after a review refresh`, async () => {
        const { createOwnerWorkspaceApp } = await import("../server.ts");
        const { createReviewWorkspaceApp } = await import("@runwield/browser-review/server/review-server");
        const { openOwnerCoordinationStore } = await import("@runwield/owner-coordination");
        const root = await mkdtemp(join(tmpdir(), "workspace-sequence-link-"));
        const parentContext = "# Sequence overview\n\nParent context.\n";
        const childContext = "# Child Plan\n\nChild context.\n\n[Verification evidence](checks.md).\n";
        const evidencePath = join(root, "checks.md");
        const originalEvidence = "# Repository verification evidence\n";
        await writeFile(evidencePath, originalEvidence);
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const sequence = await plans.write({ name: "sequence", type: "sequence", body: parentContext });
        const child = await plans.write({ name: "child", parentId: sequence.id, body: childContext });
        const linkedFiles = { "context.md": parentContext };
        const sequenceDocuments = [
            {
                planId: sequence.id,
                planName: "sequence",
                plan: parentContext,
                frontmatter: { classification: "PROJECT", type: "sequence" },
            },
            {
                planId: child.id,
                planName: child.name,
                plan: childContext,
                frontmatter: { classification: "PLANNED_CHANGE" },
            },
        ];
        const payload = {
            ...packagePayload,
            mode,
            projectId: project.id,
            planId: sequence.id,
            token: "sequence-links",
            linkedFiles,
            sequenceDocuments,
            savedConversation: true,
            reviewRevision: 0,
            reviewRevisionUrl: "/revision",
        };
        let snapshot = { revision: 0, reviewRevision: 0, pending: false, events: [], turns: [], sequenceDocuments };
        const nativeFetch = globalThis.fetch;
        const origin = "http://127.0.0.1:8787";
        let ownerApp;
        let ownerStore;
        try {
            for (const document of sequenceDocuments) {
                document.revision = (await plans.review(document.planId)).hash;
            }
            let cookie;
            if (mode === "workspace") {
                ownerStore = openOwnerCoordinationStore({ dbPath: ":memory:" });
                assertEquals(ownerStore.projects.register({ root: root }).projectId, payload.projectId);
                const pairing = ownerStore.createPairingRequest();
                ownerStore.approvePairingRequest(pairing.code);
                const device = ownerStore.claimPairingRequest(pairing.proof);
                cookie = `rw_owner_device=${encodeURIComponent(device.credential)}`;
                ownerApp = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store: ownerStore });
            }
            const handler = (
                ownerApp ??
                createReviewWorkspaceApp({
                    cwd: root,
                    token: payload.token,
                    reviewType: "plan",
                    reviewPayload: { ...payload, plan: parentContext },
                })
            ).handler();
            await withReview(
                async ({ container, button }) => {
                    const browserFetch = globalThis.fetch;
                    let pendingRead;
                    globalThis.fetch = async (url, options) => {
                        let response;
                        if (
                            String(url).startsWith("/api/file-content") ||
                            String(url).startsWith("/api/owner/projects/")
                        ) {
                            response = await handler(
                                new Request(new URL(url, origin), {
                                    ...options,
                                    headers: cookie ? { ...options?.headers, cookie } : options?.headers,
                                }),
                            );
                        } else if (String(url).startsWith("data:")) {
                            response = await nativeFetch(url, options);
                        } else {
                            return await browserFetch(url, options);
                        }
                        pendingRead?.resolve({
                            path: String(url),
                            status: response.status,
                            body: await response.json(),
                        });
                        // This test exercises link requests and the handler, independent of the file viewer's renderer.
                        return Response.json({ codeFile: false });
                    };
                    const panel = () => container.querySelector('[role="tabpanel"]:not([hidden])');
                    const open = async (label) => {
                        const link = [...panel().querySelectorAll("a")].find((node) => node.textContent === label);
                        pendingRead = Promise.withResolvers();
                        let result;
                        await act(async () => {
                            link.click();
                            result = await Promise.race([
                                pendingRead.promise,
                                new Promise((resolve) => setTimeout(resolve, 1500)),
                            ]);
                        });
                        return result;
                    };
                    const openEvidence = async (revision, expected) => {
                        const result = await open("Verification evidence");
                        const target = new URL(result.path, origin);
                        assertEquals(
                            target.pathname,
                            mode === "workspace"
                                ? `/api/owner/projects/${payload.projectId}/files/content`
                                : "/api/file-content",
                        );
                        const params = target.searchParams;
                        assertEquals(params.get("planId"), child.id);
                        assertEquals(params.get("planRevision"), revision);
                        assertEquals(result.status, 200);
                        assertEquals(result.body.contents, expected);
                    };
                    await act(() => button("1. Child Plan").focus());
                    const originalRevision = sequenceDocuments[1].revision;
                    assertStringIncludes(panel().textContent, "Child context.");
                    await openEvidence(originalRevision, originalEvidence);

                    const revisedContext = childContext.replace("Child context.", "Refreshed child context.");
                    await plans.write({ id: child.id, body: revisedContext, expectedHash: planBodyHash(child.body) });
                    const refreshedRevision = (await plans.review(child.id)).hash;
                    await writeFile(evidencePath, "# Refreshed repository verification evidence\n");
                    assertStringIncludes(panel().textContent, "Child context.");
                    snapshot = {
                        ...snapshot,
                        revision: 1,
                        reviewRevision: 1,
                        sequenceDocuments: [
                            sequenceDocuments[0],
                            { ...sequenceDocuments[1], plan: revisedContext, revision: refreshedRevision },
                        ],
                    };
                    await act(async () => {
                        await new Promise((resolve) => setTimeout(resolve, 800));
                    });
                    assertStringIncludes(panel().textContent, "Refreshed child context.");
                    await act(() => button("View").click());
                    await openEvidence(refreshedRevision, "# Refreshed repository verification evidence\n");
                },
                parentContext,
                { payload, conversation: () => snapshot },
            );
        } finally {
            await ownerApp?.close();
            ownerStore?.close();
            await rm(root, { recursive: true, force: true });
        }
    });
}
