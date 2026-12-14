// @ts-nocheck: Browser tests install happy-dom globals around the real review surface.
import { test } from "node:test";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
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
        const { packageFixture, create } =
            await import("../../../test-support/integration/plans/testing/plan-package-fixture.ts");
        const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
        const { checkoutPlanDocuments } = await import("@runwield/plans/checkout-plan-documents");
        const { createOwnerWorkspaceApp } = await import("../server.ts");
        const { createReviewWorkspaceApp } = await import("@runwield/browser-review/server/review-server");
        const { openOwnerCoordinationStore } = await import("@runwield/owner-coordination");
        const fixture = await packageFixture();
        const parentContext = "# Sequence overview\n\nParent context.\n";
        const childContext =
            "# Child Plan\n\nChild context.\n\n[Context](context.md) and [Validation](validation.md).\n";
        const parentValidation = "# Parent validation\n";
        const childValidation = "# Child validation\n";
        const linkedFiles = { "context.md": parentContext, "validation.md": parentValidation };
        const sequenceDocuments = [
            {
                planId: "overview",
                planName: "sequence",
                plan: parentContext,
                frontmatter: { classification: "PROJECT", type: "sequence" },
            },
            {
                planId: "child",
                planName: "sequence/child",
                plan: childContext,
                frontmatter: { classification: "PLANNED_CHANGE" },
            },
        ];
        const payload = {
            ...packagePayload,
            mode,
            projectId: fixture.identity.projectId,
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
            const parent = await create(fixture.identity, {
                planId: "overview",
                name: "sequence",
                definition: { classification: "PROJECT", type: "sequence", status: "draft" },
                documents: linkedFiles,
            });
            await create(fixture.identity, {
                planId: "child",
                name: "sequence/child",
                parentPlanId: parent.metadata.planId,
                documents: { "context.md": childContext, "validation.md": childValidation },
            });
            const access = checkoutPlanAccess.captureReadContext({ preserveSelection: false });
            await access(fixture.root, async () => {
                for (const document of sequenceDocuments) {
                    document.revision = (await checkoutPlanDocuments.readPackageDocument(document.planId)).revision;
                }
            });
            let cookie;
            if (mode === "workspace") {
                ownerStore = openOwnerCoordinationStore({ dbPath: ":memory:" });
                assertEquals(ownerStore.projects.register({ root: fixture.root }).projectId, payload.projectId);
                const pairing = ownerStore.createPairingRequest();
                ownerStore.approvePairingRequest(pairing.code);
                const device = ownerStore.claimPairingRequest(pairing.proof);
                cookie = `rw_owner_device=${encodeURIComponent(device.credential)}`;
                ownerApp = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store: ownerStore });
            }
            const handler = (
                ownerApp ??
                createReviewWorkspaceApp({
                    cwd: fixture.root,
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
                    const openContext = async (expected) => {
                        const result = await open("Context");
                        assertEquals(result?.body.contents, expected);
                        assertEquals(result.path.startsWith("data:"), true);
                    };
                    const openValidation = async (revision, expected) => {
                        const result = await open("Validation");
                        const target = new URL(result.path, origin);
                        assertEquals(
                            target.pathname,
                            mode === "workspace"
                                ? `/api/owner/projects/${payload.projectId}/files/content`
                                : "/api/file-content",
                        );
                        const params = target.searchParams;
                        assertEquals(params.get("planId"), "child");
                        assertEquals(params.get("planRevision"), revision);
                        assertEquals(result.status, expected ? 200 : 409);
                        if (expected) assertEquals(result.body.contents, expected);
                        else assertStringIncludes(result.body.error, "Refresh the review");
                    };
                    await act(() => button("1. Child Plan").focus());
                    const originalRevision = sequenceDocuments[1].revision;
                    await openContext(childContext);
                    await openValidation(originalRevision, childValidation);

                    const revisedContext = childContext.replace("Child context.", "Refreshed child context.");
                    const refreshedRevision = await access(fixture.root, async () => {
                        const saved = await checkoutPlanUpdates.savePackageDocument(
                            "child",
                            "context.md",
                            originalRevision,
                            revisedContext,
                        );
                        const validated = await checkoutPlanUpdates.savePackageDocument(
                            "child",
                            "validation.md",
                            saved.revision,
                            "# Refreshed child validation\n",
                        );
                        return validated.revision;
                    });
                    await openContext(childContext);
                    await openValidation(originalRevision);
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
                    await openContext(revisedContext);
                    await openValidation(refreshedRevision, "# Refreshed child validation\n");
                },
                parentContext,
                { payload, conversation: () => snapshot },
            );
        } finally {
            await ownerApp?.close();
            ownerStore?.close();
            await fixture.cleanup();
        }
    });
}
