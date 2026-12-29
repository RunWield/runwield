import { mkdtemp as fsMkdtemp, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";
import { formatCodeReviewAnnotations, runCodeReview } from "./code-review.ts";
import type { BrowserPort } from "@runwield/resources/browser";
import { createScriptedReviewBrowser } from "../../test-support/browser-review/scripted-review-browser.ts";

test("runCodeReview serves the real review surface and loads submitted image bytes", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-code-review-"));
    const imagePath = join(projectRoot, "review.png");
    await fsWriteFile(imagePath, new Uint8Array([137, 80, 78, 71]));
    const scriptedBrowser = createScriptedReviewBrowser("feedback", {
        approved: false,
        feedback: "Use the attached reference.",
        annotations: [
            {
                filePath: "src/a.js",
                lineStart: 1,
                text: "Compare with the fixture.",
                images: [{ path: imagePath, name: "review" }],
            },
        ],
    });
    try {
        let reviewUrl = "";
        const result = await runCodeReview({
            planName: "image-review-plan",
            diffText: "diff --git a/src/a.js b/src/a.js\n+change",
            executionCwd: projectRoot,
            browser: scriptedBrowser.browser,
            onSurfaceReady: (surface) => (reviewUrl = surface.url),
        });

        assertEquals(result.feedback, "Use the attached reference.");
        assertEquals(result.approved, false);
        assertEquals(result.exit, false);
        assertEquals(result.annotations.length, 1);
        assertEquals(result.annotations[0].filePath, "src/a.js");
        assertEquals(result.annotations[0].lineStart, 1);
        assertEquals(result.annotations[0].text, "Compare with the fixture.");
        assertEquals(result.images, [{ base64: "iVBORw==", mimeType: "image/png", name: "review" }]);
        assertEquals(scriptedBrowser.urls.length, 1);
        assertStringIncludes(scriptedBrowser.urls[0], "/review/code?token=");
        assertEquals(reviewUrl, scriptedBrowser.urls[0]);
    } finally {
        await fsRm(projectRoot, { recursive: true });
    }
});

test("runCodeReview does not repeat an annotation marked as included in feedback", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-code-review-marked-"));
    const feedback = "Use the attached reference. Compare with the fixture.";
    const scriptedBrowser = createScriptedReviewBrowser("feedback", {
        approved: false,
        feedback,
        annotations: [{ filePath: "src/a.js", lineStart: 1, text: "Compare with the fixture.", includedInFeedback: true }],
    });
    try {
        const result = await runCodeReview({
            planName: "marked-review",
            diffText: "diff --git a/src/a.js b/src/a.js\n+change",
            executionCwd: projectRoot,
            browser: scriptedBrowser.browser,
        });

        assertEquals(result.feedback, feedback);
        assertEquals(result.annotations.length, 1);
        assertEquals(formatCodeReviewAnnotations(result.annotations), "");
    } finally {
        await fsRm(projectRoot, { recursive: true });
    }
});

test("runCodeReview cancellation stops the real review server", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-code-review-cancel-"));
    const controller = new AbortController();
    let markOpened: () => void = () => {};
    const opened = new Promise<void>((resolveOpened) => (markOpened = resolveOpened));
    const browser: BrowserPort = {
        open: (_url: string) => {
            markOpened();
            return Promise.resolve(true);
        },
    };
    try {
        const pending = runCodeReview({
            planName: "cancel-review",
            diffText: "diff",
            executionCwd: projectRoot,
            signal: controller.signal,
            browser,
        });
        await opened;
        controller.abort();

        assertEquals(await pending, {
            approved: false,
            feedback: "",
            annotations: [],
            exit: true,
            canceled: true,
        });
    } finally {
        await fsRm(projectRoot, { recursive: true });
    }
});
