// @ts-nocheck: browser tests install happy-dom globals around the real React surface.
import { importTestBundle } from "../../../test-support/import-test-bundle.ts";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../../test-support/assertions.ts";
import { Window } from "happy-dom";
import { act } from "react";
import { build, stop } from "esbuild";
import { fileURLToPath } from "node:url";

const requireBanner = `import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const nodeRequire = createRequire(${JSON.stringify(import.meta.url)});
const require = (id) => nodeRequire(id.startsWith("file:") ? fileURLToPath(id) : id);`;

async function withCodeReview(verify, overrides = {}) {
    const bundle = await build({
        entryPoints: [fileURLToPath(new URL("./CodeReviewSurface.tsx", import.meta.url))],
        banner: {
            js: requireBanner,
        },
        define: { "import.meta.env": "{}" },
        bundle: true,
        write: false,
        format: "esm",
        jsx: "automatic",
        loader: { ".css": "empty", ".png": "dataurl", ".wasm": "empty" },
        alias: {
            "@plannotator/shared": fileURLToPath(
                new URL("../../../third_party/plannotator/packages/shared", import.meta.url),
            ),
            "@plannotator/core": fileURLToPath(
                new URL("../../../third_party/plannotator/packages/core", import.meta.url),
            ),
            "@plannotator/ui": fileURLToPath(new URL("../../../third_party/plannotator/packages/ui", import.meta.url)),
            "@plannotator/guide-viewer": fileURLToPath(
                new URL("../../../third_party/plannotator/packages/guide-viewer", import.meta.url),
            ),
        },
        plugins: [
            {
                name: "shared-react",
                setup(builder) {
                    builder.onResolve({ filter: /\?worker&inline$/ }, (args) => ({
                        path: args.path,
                        namespace: "browser-worker",
                    }));
                    builder.onLoad({ filter: /.*/, namespace: "browser-worker" }, () => ({
                        contents: "export default Worker;",
                        loader: "js",
                    }));
                    builder.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
                        path: import.meta.resolve(args.path),
                        external: true,
                    }));
                },
            },
        ],
    });
    stop();
    const browser = new Window({ url: "http://localhost/review" });
    const names = [
        "addEventListener",
        "removeEventListener",
        "window",
        "document",
        "navigator",
        "location",
        "localStorage",
        "sessionStorage",
        "matchMedia",
        "getComputedStyle",
        "HTMLButtonElement",
        "HTMLInputElement",
        "HTMLTextAreaElement",
        "HTMLTemplateElement",
        "HTMLStyleElement",
        "HTMLDivElement",
        "HTMLPreElement",
        "SVGElement",
        "SVGSVGElement",
        "Document",
        "DocumentFragment",
        "ShadowRoot",
        "CSSStyleSheet",
        "NodeFilter",
        "customElements",
        "HTMLElement",
        "Element",
        "Node",
        "Text",
        "Range",
        "MouseEvent",
        "CustomEvent",
        "MutationObserver",
        "ResizeObserver",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "IS_REACT_ACT_ENVIRONMENT",
        "fetch",
    ];
    // happy-dom has no FontFaceSet; components wait on fonts.ready before measuring.
    browser.document.fonts = Object.assign(new browser.EventTarget(), { ready: Promise.resolve() });
    const previous = new Map(names.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    let root;
    const submitted = [];
    let revision = 0;
    let heldReply;
    let releaseReply;
    let emptyPolls = 0;
    const patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
    try {
        // Bind window methods without changing the DOM constructors used by custom elements.
        for (const name of names) {
            const value =
                name === "IS_REACT_ACT_ENVIRONMENT"
                    ? true
                    : typeof browser[name] === "function" && /^[a-z]/.test(name)
                      ? browser[name].bind(browser)
                      : browser[name];
            Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
        }
        globalThis.fetch = (url, options) => {
            const response = overrides.network?.(url, options);
            if (response) return Promise.resolve(response);
            if (options?.method === "POST") {
                const body = JSON.parse(options.body);
                submitted.push({ url: String(url), ...(body.response?._meta || body) });
                revision++;
                return Promise.resolve(Response.json({ ok: true }));
            }
            if (String(url) === "/conversation") {
                return Promise.resolve(
                    Response.json({
                        revision,
                        reviewRevision: revision,
                        rawPatch: patch,
                        events: [],
                        error:
                            overrides.failConversation && revision === 1 ? "Turn failed. Retry the turn." : undefined,
                    }),
                );
            }
            if (String(url) === "/operation") {
                const response = () =>
                    Response.json({
                        status: "running",
                        events: revision
                            ? [
                                  {
                                      type: "assistant_text_delta",
                                      messageId: `reply-${revision}`,
                                      delta: "A Set removes duplicate paths.",
                                  },
                              ]
                            : [],
                        liveInteraction:
                            revision && emptyPolls-- > 0
                                ? null
                                : {
                                      interactionId: `review-${revision}`,
                                      request: {
                                          type: "code_review",
                                          codeReview: {
                                              rawPatch: (revision && overrides.revisedRawPatch) || patch,
                                              documentRevision: `displayed-code-${overrides.revisedRawPatch ? revision : 0}`,
                                              conversationEvents: [],
                                          },
                                      },
                                  },
                    });
                return revision && heldReply ? heldReply.then(response) : Promise.resolve(response());
            }
            return Promise.resolve(Response.json({ available: false, providers: [] }));
        };
        const { CodeReviewSurface } = await importTestBundle(bundle.outputFiles[0].text);
        const container = browser.document.createElement("div");
        browser.document.body.append(container);
        const { createRoot } = await import("react-dom/client");
        const reload = async () => {
            if (root) await act(() => root.unmount());
            root = createRoot(container);
            await act(
                async () =>
                    await root.render(
                        <CodeReviewSurface
                            payload={{
                                mode: "workspace",
                                token: "fixture",
                                rawPatch: patch,
                                documentRevision: "displayed-code-0",
                                gitRef: "old-head",
                                operationStatusUrl: "/operation",
                                interactionId: "review-0",
                                interactionAnswerUrl: "/interactions/review-0/answer",
                                interactionAnswerBaseUrl: "/interactions",
                                agentLabel: "Engineer",
                                guidedReview: { mode: "manual" },
                                guidedReviewFixture: {
                                    schemaVersion: "1.0",
                                    title: "Retained guide",
                                    sections: [],
                                    everythingElse: [],
                                },
                                ...overrides,
                            }}
                        />,
                    ),
            );
        };
        await reload();
        const button = (text) =>
            [...container.querySelectorAll("button")].find(
                (node) => node.textContent.trim() === text || node.getAttribute("aria-label") === text,
            );
        const enter = async (input, text) => {
            await act(() => {
                const prototype =
                    input.tagName === "INPUT"
                        ? browser.HTMLInputElement.prototype
                        : browser.HTMLTextAreaElement.prototype;
                Object.getOwnPropertyDescriptor(prototype, "value").set.call(input, text);
                input.dispatchEvent(new browser.Event("input", { bubbles: true }));
            });
        };
        const addNote = async (text, image = false) => {
            await act(() => button("Global comment").click());
            await enter(browser.document.querySelector('textarea[placeholder="Add a global comment..."]'), text);
            if (image) {
                await act(() => browser.document.querySelector('button[aria-label="Attachments"]').click());
                const path = browser.document.querySelector('input[placeholder="Paste path or URL..."]');
                await enter(path, "/tmp/review-image.png");
                await act(() =>
                    path.dispatchEvent(new browser.KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
                );
                await act(() => browser.document.querySelector('button[aria-label="Attachments"]').click());
            }
            await act(() =>
                [...browser.document.querySelectorAll("button")]
                    .find((node) => node.textContent.trim() === "Add")
                    .click(),
            );
        };
        const send = async (message = "") => {
            if (message) await enter(container.querySelector('textarea[aria-label="Message Engineer"]'), message);
            await act(() => button("Send to Engineer").click());
        };
        const holdReply = () => {
            heldReply = new Promise((resolve) => {
                releaseReply = resolve;
            });
        };
        const resumeReply = async (skipPoll = false) => {
            emptyPolls = skipPoll ? 1 : 0;
            await act(() => releaseReply());
        };
        await verify({ browser, container, button, submitted, enter, addNote, send, holdReply, resumeReply, reload });
        await act(() => root.unmount());
        root = null;
    } finally {
        if (root) await act(() => root.unmount());
        for (const [key, descriptor] of previous) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
        }
        await browser.happyDOM.close();
    }
}

test("Code Review opens chat and has no feedback or attach action with chat enabled", async () => {
    await withCodeReview(async ({ container, button, addNote }) => {
        assertEquals(
            container.querySelector('button[role="tab"][title="Engineer"]').getAttribute("aria-selected"),
            "true",
        );
        assertEquals(Boolean(container.querySelector('textarea[aria-label="Message Engineer"]')), true);
        await addNote("Check duplicate paths");
        await act(() => container.querySelector('button[role="tab"][title="Annotations"]').click());
        assertEquals(button("Send Annotations"), undefined);
        assertEquals(container.textContent.includes("Add to Engineer chat"), false);
        assertEquals(Boolean(button("OKApprove")), true);
    });
});

test("Code Review includes queued annotations without a separate attach action", async () => {
    await withCodeReview(async ({ container, submitted, addNote, send }) => {
        await addNote("Check duplicate paths");
        assertStringIncludes(container.querySelector('[aria-label="Review Queue"]').textContent, "1 annotations");
        await send();
        assertStringIncludes(submitted[0].feedback, "Check duplicate paths");
        assertEquals(submitted[0].annotations[0].text, "Check duplicate paths");
        assertEquals(submitted[0].conversationTurn, true);
        assertStringIncludes(container.textContent, "A Set removes duplicate paths.");
        assertEquals(container.querySelector('[aria-label="Review Queue"]'), null);
        await send("Thanks");
        assertEquals(submitted[1].url, "/interactions/review-1/answer");
    });
});

test("excluding annotations affects one send and keeps the note for the next send", async () => {
    await withCodeReview(async ({ container, button, submitted, addNote, send }) => {
        await addNote("Keep this note queued");
        await act(() => button("Exclude annotations").click());
        await send("Why a Set?");
        assertEquals(submitted[0].feedback.includes("Keep this note queued"), false);
        assertEquals(submitted[0].annotations, []);
        assertEquals(Boolean(button("Exclude annotations")), true);
        await send();
        assertStringIncludes(submitted[1].feedback, "Keep this note queued");
        assertEquals(container.querySelector('[aria-label="Review Queue"]'), null);
    });
});

for (const excluded of ["annotations", "attachments", null]) {
    test(`Code Review independently queues images and notes: exclude ${excluded || "neither"}`, async () => {
        await withCodeReview(async ({ container, button, submitted, addNote, send }) => {
            await addNote("Image note", true);
            assertStringIncludes(container.querySelector('[aria-label="Review Queue"]').textContent, "1 attachments");
            if (excluded) await act(() => button(`Exclude ${excluded}`).click());
            await send("Please inspect");
            assertEquals(submitted[0].feedback.includes("Image note"), excluded !== "annotations");
            assertEquals(submitted[0].feedback.includes("/tmp/review-image.png"), excluded !== "attachments");
            assertEquals(submitted[0].annotations[0].images?.length || 0, excluded === "attachments" ? 0 : 1);
            if (excluded) {
                assertEquals(Boolean(button(`Exclude ${excluded}`)), true);
                await send();
                assertEquals(submitted[1].feedback.includes("Image note"), excluded === "annotations");
                assertEquals(submitted[1].feedback.includes("/tmp/review-image.png"), excluded === "attachments");
            }
            assertEquals(container.querySelector('[aria-label="Review Queue"]'), null);
        });
    });
}

const proseGuide = {
    title: "Guide",
    sections: [{ title: "The guide chapter", blocks: [{ type: "prose", markdown: "Original guide prose" }] }],
};

async function saveProseComment({ browser, container, enter }, picture) {
    const block = container.querySelector('[data-guide-prose-comments="0"]');
    const paragraph = block.querySelector("p");
    const range = browser.document.createRange();
    range.setStart(paragraph.firstChild, 0);
    range.setEnd(paragraph.firstChild, paragraph.textContent.length);
    browser.getSelection().removeAllRanges();
    browser.getSelection().addRange(range);
    assertEquals(browser.getSelection().toString(), "Original guide prose");
    await act(() => block.dispatchEvent(new browser.MouseEvent("mouseup", { bubbles: true, cancelable: true })));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const popover = browser.document.querySelector("[data-comment-popover]");
    await enter(popover.querySelector("textarea"), "Check the guide text");
    if (picture) {
        await act(() => popover.querySelector('button[aria-label="Attachments"]').click());
        const path = browser.document.querySelector('input[placeholder="Paste path or URL..."]');
        await enter(path, picture);
        await act(() => path.dispatchEvent(new browser.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
        await act(() => popover.querySelector('button[aria-label="Attachments"]').click());
    }
    await act(() => [...popover.querySelectorAll("button")].find((node) => node.textContent.trim() === "Save").click());
}

test("Guided Review details open during generation and remain available before and after success", async () => {
    await withCodeReview(
        async ({ container, button }) => {
            const toolbar = container.querySelector('[aria-label="Diff view options"]');
            const show = () => button("Show Guided Review details");
            const hide = () => button("Hide Guided Review details");
            const disclosure = "Starts an extra LLM call";
            assertEquals(toolbar.textContent.includes(disclosure), false);
            assertEquals(show().disabled, false);
            await act(() => show().click());
            assertEquals(toolbar.querySelector(".rw-review-status-panel")?.textContent, disclosure);
            await act(() => hide().click());
            assertEquals(toolbar.textContent.includes(disclosure), false);

            await act(() => button("Generate guided review").click());
            assertStringIncludes(toolbar.textContent, "running · guide");
            assertEquals(hide().disabled, false);
            await act(() => hide().click());
            assertEquals(toolbar.textContent.includes("running · guide"), false);
            await act(() => show().click());
            assertStringIncludes(toolbar.textContent, "running · guide");

            for (let attempt = 0; attempt < 80 && !button("Back to diff"); attempt++) {
                await act(() => new Promise((resolve) => setTimeout(resolve, 25)));
            }
            assertEquals(Boolean(button("Back to diff")), true);
            assertEquals(toolbar.textContent.includes("done · guide"), false);
            await act(() => show().click());
            assertStringIncludes(toolbar.textContent, "done · guide");
            await act(() => hide().click());
            assertEquals(toolbar.textContent.includes("done · guide"), false);
        },
        { mode: "dev", guidedReviewFixture: undefined, devGuideResult: proseGuide },
    );
});

test("excluding a guide prose comment sends its picture without the quote or chapter", async () => {
    await withCodeReview(
        async (fixture) => {
            const { button, submitted, send } = fixture;
            await act(() => button("Guided Review ready").click());
            await saveProseComment(fixture, "/tmp/guide-picture.png");
            await act(() => button("Exclude annotations").click());
            await send();
            assertEquals(submitted[0].annotations[0].guideProse, undefined);
            assertStringIncludes(submitted[0].feedback, "guide-picture.png");
            assertEquals(submitted[0].feedback.includes("Original guide prose"), false);
            assertEquals(submitted[0].feedback.includes("The guide chapter"), false);
            await send();
            assertEquals(submitted[1].annotations[0].guideProse.originalText, "Original guide prose");
            assertEquals(submitted[1].annotations[0].guideProse.chapter, "The guide chapter");
            assertStringIncludes(submitted[1].feedback, "Check the guide text");
            assertEquals(submitted[1].feedback.includes("guide-picture.png"), false);
        },
        { guidedReviewFixture: proseGuide },
    );
});

test("reloading a guide preserves the saved quote, chapter, draft text, and picture reference", async () => {
    await withCodeReview(
        async (fixture) => {
            const { button, submitted, send, reload, container } = fixture;
            await act(() => button("Guided Review ready").click());
            await saveProseComment(fixture, "/tmp/reload-picture.png");
            await reload();
            await act(() => button("Guided Review ready").click());
            assertEquals(
                container.querySelector('[data-guide-prose-comments="0"] mark')?.textContent,
                "Original guide prose",
            );
            await send();
            const [note] = submitted[0].annotations;
            assertEquals(note.guideProse.originalText, "Original guide prose");
            assertEquals(note.guideProse.chapter, "The guide chapter");
            assertEquals(note.text, "Check the guide text");
            assertEquals(note.images[0].path, "/tmp/reload-picture.png");
        },
        { guidedReviewFixture: proseGuide },
    );
});

test("a failed regeneration keeps new comments on the old guide that is still visible", async () => {
    const result = Promise.withResolvers();
    const started = Promise.withResolvers();
    const nextJob = { id: "replacement", status: "running", provider: "guide" };
    await withCodeReview(
        async (fixture) => {
            const { button, send, submitted, container } = fixture;
            await act(() => button("Guided Review ready").click());
            await send("Change the value");
            await act(() => button("Regenerate").click());
            await started.promise;
            await saveProseComment(fixture);
            const mark = () => container.querySelector('[data-guide-prose-comments="0"] mark')?.textContent;
            assertEquals(mark(), "Original guide prose");
            await act(async () => {
                result.resolve(Response.json({ jobs: [{ ...nextJob, status: "failed", error: "Provider refused" }] }));
                await new Promise((resolve) => setTimeout(resolve, 800));
            });
            assertStringIncludes(container.textContent, "Provider refused");
            assertStringIncludes(
                container.querySelector('[aria-label="Guided Review details"]').textContent,
                "Provider refused",
            );
            assertEquals(mark(), "Original guide prose");
            await send();
            assertEquals(submitted[1].annotations[0].guideIdentity, "displayed-code-0:original");
        },
        {
            guideAvailable: true,
            guidedReviewFixture: proseGuide,
            devGuideJob: { id: "original", status: "done", provider: "guide" },
            revisedRawPatch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+revised\n",
            network: (url, options) => {
                if (url.startsWith("/api/agents/capabilities")) return Response.json({ available: true });
                if (!url.startsWith("/api/agents/jobs")) return;
                if (options?.method !== "POST") return result.promise;
                started.resolve();
                return Response.json({ job: nextJob });
            },
        },
    );
});

test("Code Review keeps feedback submission when chat is disabled", async () => {
    await withCodeReview(
        async ({ button, addNote, submitted }) => {
            await addNote("No chat feedback");
            await act(() => button("Send Annotations").click());
            assertEquals(submitted[0].approved, false);
            assertEquals(submitted[0].conversationTurn, undefined);
            assertStringIncludes(submitted[0].feedback, "No chat feedback");
        },
        { operationStatusUrl: undefined, interactionAnswerBaseUrl: undefined },
    );
});

test("an unchanged reopened patch keeps viewed files and the current guide", async () => {
    await withCodeReview(async ({ container, button, send }) => {
        await act(() => container.querySelector("button[data-file-header-viewed]").click());
        await act(() => button("Guided Review ready").click());
        assertStringIncludes(container.textContent, "Retained guide");
        await send("Why a Set?");
        assertStringIncludes(container.textContent, "A Set removes duplicate paths.");
        assertStringIncludes(container.textContent, "Retained guide");
        assertEquals(container.textContent.includes("Earlier revision"), false);
        await act(() => button("Files").click());
        assertEquals(container.querySelector("button[data-file-header-viewed]").getAttribute("aria-pressed"), "true");
        await act(() => button("Collapse annotations sidebar").click());
        assertEquals(container.querySelector('textarea[aria-label="Message Engineer"]'), null);
        await act(() => button("Annotations").click());
        assertEquals(
            container.querySelector('button[role="tab"][title="Engineer"]').getAttribute("aria-selected"),
            "true",
        );
    });
});

test("Code Review keeps a collapsed chat closed when a delayed unchanged round reopens", async () => {
    await withCodeReview(async ({ container, button, send, submitted, holdReply, resumeReply }) => {
        holdReply();
        await send("Why a Set?");
        assertStringIncludes(container.textContent, "Engineer is reviewing");
        await act(() => button("Collapse annotations sidebar").click());
        const now = Date.now;
        try {
            // A real agent response can take hours. Elapsed wall time must not end the wait.
            Date.now = () => now() + 3_600_000;
            await resumeReply(true);
            await act(() => new Promise((resolve) => setTimeout(resolve, 850)));
        } finally {
            Date.now = now;
        }
        assertEquals(container.querySelector('textarea[aria-label="Message Engineer"]'), null);
        await act(() => button("Annotations").click());
        assertStringIncludes(container.textContent, "A Set removes duplicate paths.");
        assertEquals(container.querySelector('[role="alert"]'), null);
        assertEquals(container.querySelector('textarea[aria-label="Message Engineer"]').disabled, false);
        await send("Continue the review");
        assertEquals(submitted[1].url, "/interactions/review-1/answer");
    });
});

test("a changed reopened patch makes the retained guide stale and clears viewed files", async () => {
    await withCodeReview(
        async ({ container, button, send, submitted }) => {
            await act(() => container.querySelector("button[data-file-header-viewed]").click());
            await act(() => button("Guided Review ready").click());
            await send("Change the value");
            assertEquals(submitted[0].documentRevision, "displayed-code-0");
            assertStringIncludes(container.textContent, "Earlier revision");
            await act(() => button("Files").click());
            assertEquals(
                container.querySelector("button[data-file-header-viewed]").getAttribute("aria-pressed"),
                "false",
            );
            await send("Explain the updated value");
            assertEquals(submitted[1].documentRevision, "displayed-code-1");
        },
        { revisedRawPatch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+revised\n" },
    );
});

test("standalone Code Review releases failed chat and can retry at the rearmed revision", async () => {
    await withCodeReview(
        async ({ container, send, submitted }) => {
            await send("Explain this patch");
            assertStringIncludes(container.textContent, "Turn failed. Retry the turn.");
            assertEquals(container.querySelector('textarea[aria-label="Message Engineer"]').disabled, false);
            await send("Try again");
            assertEquals(submitted[0].reviewRevision, 0);
            assertEquals(submitted[1].reviewRevision, 1);
            assertStringIncludes(container.textContent, "Code Review is ready to continue.");
        },
        {
            conversationStatusUrl: "/conversation",
            interactionAnswerUrl: undefined,
            interactionAnswerBaseUrl: undefined,
            failConversation: true,
        },
    );
});
