// @ts-nocheck: browser tests install happy-dom globals around React.
import { test } from "node:test";
import { importTestBundle } from "../../test-support/import-test-bundle.ts";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { fileURLToPath as fromFileUrl } from "node:url";
import { build, stop } from "esbuild";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";

// Run the real island, including its document viewer, with the same React as the test root.
const bundle = await build({
    tsconfig: fromFileUrl(new URL("./tsconfig.json", import.meta.url)),
    stdin: {
        contents:
            'export { ArtifactReadSurface } from "@runwield/browser-review/react/ArtifactReadSurface"; export { PlanHomeSurface } from "./react/PlanHomeSurface.tsx";',
        resolveDir: fromFileUrl(new URL(".", import.meta.url)),
        sourcefile: "reader-test-entry.tsx",
    },
    bundle: true,
    write: false,
    format: "esm",
    banner: {
        js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(
            import.meta.url,
        )});`,
    },
    jsx: "automatic",
    loader: { ".css": "empty", ".png": "dataurl" },
    alias: {
        "@plannotator/ui": fromFileUrl(new URL("../../third_party/plannotator/packages/ui", import.meta.url)),
        "@plannotator/core": fromFileUrl(new URL("../../third_party/plannotator/packages/core", import.meta.url)),
    },
    plugins: [
        {
            name: "shared-react",
            setup(builder) {
                builder.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
                    path:
                        args.kind === "require-call"
                            ? fromFileUrl(import.meta.resolve(args.path))
                            : import.meta.resolve(args.path),
                    external: true,
                }));
            },
        },
    ],
});
stop();

/**
 * @typedef {Object} ReaderPayload
 * @property {string} mode
 * @property {string} token
 * @property {string} artifactKind
 * @property {string} markdown
 * @property {string} [launch]
 */
/**
 * @typedef {Object} ReaderBrowser
 * @property {HTMLDivElement} container
 * @property {Array<{path: string, method: string, token: string, body: string}>} requests
 * @property {() => number} closeAttempts
 * @property {() => Promise<void>} clickClose
 * @property {() => Promise<void>} waitForBlockedClose
 */
/**
 * @param {ReaderPayload} payload
 * @param {(reader: ReaderBrowser) => Promise<void>} check
 */
async function withReader(payload, check, { exitStatus = 200, home = false, storage = {}, response } = {}) {
    await withProcessGlobalTestLock(async () => {
        const browser = new Window({ url: "http://localhost/review" });
        const names = [
            "window",
            "document",
            "navigator",
            "location",
            "localStorage",
            "matchMedia",
            "HTMLElement",
            "customElements",
            "Element",
            "Node",
            "MutationObserver",
            "ResizeObserver",
            "IntersectionObserver",
            "getComputedStyle",
            "requestAnimationFrame",
            "cancelAnimationFrame",
            "addEventListener",
            "removeEventListener",
            "IS_REACT_ACT_ENVIRONMENT",
            "fetch",
            "close",
            "closed",
        ];
        const previous = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
        const requests = [];
        let attempts = 0;
        let root;
        const container = browser.document.createElement("div");
        browser.document.body.append(container);
        try {
            for (const name of names) {
                const value = name === "IS_REACT_ACT_ENVIRONMENT" ? true : browser[name];
                Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
            }
            globalThis.addEventListener = browser.addEventListener.bind(browser);
            globalThis.removeEventListener = browser.removeEventListener.bind(browser);
            for (const [key, value] of Object.entries(storage)) browser.localStorage.setItem(key, value);
            globalThis.closed = false;
            // Emulate a browser that refuses script-initiated closure of a user-opened tab.
            globalThis.close = () => {
                attempts++;
            };
            globalThis.fetch = (url, options) => {
                requests.push({
                    path: String(url),
                    method: options?.method || "GET",
                    token: options?.headers?.["x-runwield-review-token"] || "",
                    body: options?.body || "",
                });
                return Promise.resolve(
                    response?.() ??
                        new Response(exitStatus === 200 ? "" : "Read session could not stop.", {
                            status: exitStatus,
                        }),
                );
            };
            const { ArtifactReadSurface, PlanHomeSurface } = await importTestBundle(bundle.outputFiles[0].text);
            root = createRoot(container);
            await act(() =>
                root.render(
                    home ? (
                        <PlanHomeSurface payload={payload} presentation="workspace" />
                    ) : (
                        <ArtifactReadSurface payload={payload} contentsInitiallyOpen={false} />
                    ),
                ),
            );
            await check({
                container,
                requests,
                closeAttempts: () => attempts,
                async clickClose() {
                    const button = Array.from(container.querySelectorAll("button")).find(
                        (node) => node.textContent === "Close",
                    );
                    assert(button, "The reader must offer a Close button");
                    await act(async () => {
                        button.click();
                        await Promise.resolve();
                    });
                },
                async waitForBlockedClose() {
                    await act(async () => {
                        await new Promise((resolve) => setTimeout(resolve, 450));
                    });
                },
            });
        } finally {
            if (root) await act(() => root.unmount());
            await browser.happyDOM.close();
            for (const [name, descriptor] of previous) {
                if (descriptor) Object.defineProperty(globalThis, name, descriptor);
                else Reflect.deleteProperty(globalThis, name);
            }
        }
    });
}

const linkedDocument = {
    mode: "standalone",
    launch: "linked",
    token: "linked/token?",
    artifactKind: "document",
    markdown: "# Reference\n\nA linked document.",
};

test("linked reader Close leaves the document host running", async () => {
    await withReader(linkedDocument, async (reader) => {
        await reader.clickClose();
        await reader.waitForBlockedClose();
        assertEquals(
            reader.requests.filter((request) => request.path.startsWith("/api/review/exit")),
            [],
        );
        assertEquals(reader.closeAttempts(), 1);
    });
});

test("blocked linked reader Close gives honest manual guidance and a Document label", async () => {
    await withReader(linkedDocument, async (reader) => {
        assertEquals(reader.container.querySelector("h1")?.textContent, "Untitled Document");
        await reader.clickClose();
        await reader.waitForBlockedClose();
        const notice = reader.container.querySelector('[role="status"]');
        assert(notice, "A blocked tab close must show manual guidance");
        assertStringIncludes(notice.textContent, "Document view closed.");
        assertStringIncludes(notice.textContent, "Your browser blocked automatic tab closure.");
        assertStringIncludes(notice.textContent, "Close this tab manually.");
        assertStringIncludes(notice.textContent, "Other document links remain available.");
        assertEquals(notice.textContent.includes("read session has ended"), false);
    });
});

test("standalone reader Close still stops its read session", async () => {
    const { launch: _launch, ...standalone } = linkedDocument;
    await withReader(standalone, async (reader) => {
        await reader.clickClose();
        await reader.waitForBlockedClose();
        assertEquals(reader.requests, [
            {
                path: "/api/review/exit?token=linked%2Ftoken%3F",
                method: "POST",
                token: standalone.token,
                body: JSON.stringify({ reviewType: "plan" }),
            },
        ]);
        assertEquals(reader.closeAttempts(), 1);
        assertStringIncludes(reader.container.querySelector('[role="status"]')?.textContent, "read session has ended");
    });
});

test("standalone reader stays open when its read session cannot stop", async () => {
    const { launch: _launch, ...standalone } = linkedDocument;
    await withReader(
        standalone,
        async (reader) => {
            await reader.clickClose();
            await reader.waitForBlockedClose();
            assertEquals(reader.container.querySelector('[role="alert"]')?.textContent, "Read session could not stop.");
            assertEquals(reader.container.querySelector('[role="status"]'), null);
            assertEquals(reader.closeAttempts(), 0);
            const closeButton = Array.from(reader.container.querySelectorAll("button")).find(
                (node) => node.textContent === "Close",
            );
            assert(closeButton && !closeButton.disabled, "Close must remain available for retry");
        },
        { exitStatus: 503 },
    );
});

test("IDless Plan home shows pending workflow notice in the main document pane", async () => {
    const message = "Workflow details pending. Load this Plan to prepare its workflow.";
    await withReader(
        {
            markdown: "# Local notes\n\nReadable without an identity.",
            title: "local-notes",
            planName: "local-notes",
            planId: "",
            artifactOnly: true,
            workflow: { degradedMessage: message },
        },
        ({ container }) => {
            assertStringIncludes(container.querySelector("main .rw-artifact-notices")?.textContent, message);
            assertStringIncludes(container.querySelector("main")?.textContent, "Readable without an identity.");
            assertEquals(container.querySelectorAll("main .rw-artifact-notices p").length, 1);
            return Promise.resolve();
        },
        { home: true },
    );
});

test("Plan home saves an older draft with the observed body hash and revision", async () => {
    const planId = "imported-plan";
    const resource = "context.md";
    const documentUrl = `/api/owner/projects/project-id/plans/${planId}/documents`;
    const original = {
        planId,
        planName: "imported",
        resource,
        body: "# Original checkout\n",
        bodyHash: "observed-body-hash",
        revision: "observed-revision",
        writable: true,
        documents: [{ name: resource, role: "context" }],
    };
    const body = "# Restored draft\n";
    await withReader(
        { planId, documentUrl, packageDocument: original },
        async ({ container, requests }) => {
            assertStringIncludes(container.textContent, "A local unsaved draft is available for this Plan body.");
            const button = (label: string) =>
                [...container.querySelectorAll("button")].find((node) => node.textContent === label);
            const restore = button("Restore draft");
            assert(restore);
            await act(() => restore.click());
            const save = button("Save");
            assert(save && !save.disabled);
            await act(() => save.click());
            assertEquals(
                requests.map(({ path, method, body }) => ({ path, method, body: JSON.parse(body) })),
                [
                    {
                        path: `${documentUrl}/${resource}`,
                        method: "POST",
                        body: {
                            body,
                            expectedBodyHash: original.bodyHash,
                            expectedRevision: original.revision,
                            revision: original.revision,
                        },
                    },
                ],
            );
            assertStringIncludes(container.textContent, "Restored draft");
        },
        {
            home: true,
            storage: {
                [`runwield:workspace:${documentUrl}:plan:${planId}:${resource}:bodyDraft`]: JSON.stringify({
                    body,
                    baseBodyHash: original.revision,
                }),
            },
            response: () =>
                Response.json({ ...original, body, bodyHash: "saved-body-hash", revision: "saved-revision" }),
        },
    );
});

test("artifact reader presents document contents and notices without editing or review actions", async () => {
    await withReader(
        { ...linkedDocument, title: "Delivered change", notices: ["User verification was recorded."] },
        async ({ container, requests }) => {
            assertStringIncludes(container.querySelector("main")?.textContent, "A linked document.");
            assertStringIncludes(container.textContent, "User verification was recorded.");
            assertEquals(container.querySelector("h1")?.textContent, "Delivered change");
            assertEquals(container.querySelector('textarea, [contenteditable="true"]'), null);
            const buttons = [...container.querySelectorAll("button")];
            assertEquals(
                buttons.some((button) => /Approve|Feedback|Send Annotations/.test(button.textContent)),
                false,
            );
            const toggle = container.querySelector('button[aria-controls="artifact-contents"]');
            assert(toggle);
            await act(() => toggle.click());
            assertStringIncludes(container.querySelector("#artifact-contents")?.textContent, "Reference");
            assertEquals(container.querySelector('[role="tab"][title="Files"]'), null);
            assertEquals(requests, []);
        },
    );
});
