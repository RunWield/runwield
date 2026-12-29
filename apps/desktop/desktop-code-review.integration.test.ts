import { deepEqual, equal, match, ok } from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { projectGit } from "@runwield/projects";
import { test } from "node:test";
import { git } from "../../test-support/git-test-fixture.ts";
import { prepareCodeReview, reviewImage, reviewReply, reviewTitle } from "../../test-support/desktop/code-review-fixture.ts";
import { makeSessionProcessFixture, waitForSession } from "../../test-support/desktop/session-process-fixture.ts";
import type { WorkspaceSessionClient } from "../workspace/client/session-client.ts";
import { launchDesktop } from "./testing/desktop-fixture.ts";

test("WS-DESKTOP-11: desktop Code Review stays in the same window through publication", { timeout: 60000 }, async () => {
    const fixture = await makeSessionProcessFixture();
    let desktop: Awaited<ReturnType<typeof launchDesktop>> | undefined;
    try {
        const { project, plan, plans } = await prepareCodeReview(fixture, {
            bash: "printf 'Review detail.\n' > detail.txt", path: "detail.txt",
        });
        desktop = await launchDesktop(fixture);
        const { application, page } = desktop;
        const reviewRequests: string[] = [];
        page.on("request", (request) => {
            if (/^(?:https?:\/\/(?:127\.0\.0\.1|localhost)[:/]|runwield:\/\/app\/api\/)/.test(request.url()))
                reviewRequests.push(request.url());
        });
        await application.evaluate(({ app, ipcMain }) => {
            const attempts = { windows: 0, links: 0 };
            Object.assign(globalThis, { codeReviewAttempts: attempts });
            app.on("browser-window-created", () => attempts.windows++);
            ipcMain.removeHandler("desktop:open-link");
            ipcMain.handle("desktop:open-link", () => { attempts.links++; });
        });
        const review = await enterCodeReview(page, plan.name);
        equal(await review.getByRole("button", { name: /Guided Review/i }).count(), 0);
        const initialFile = review.locator('.rw-review-file-tree [data-item-path="README.md"]');
        await initialFile.click();
        await initialFile.and(review.locator('[aria-selected="true"]')).waitFor();
        fixture.provider.enqueue({ text: reviewReply, hold: true });
        await review.getByRole("textbox", { name: "Message Engineer" }).fill("What changed?");
        await review.getByRole("button", { name: "Send to Engineer", exact: true }).click();
        await waitForSession(() => fixture.provider.requests.some(({ raw }) => raw.includes("What changed?")));
        const readmeFold = review.locator('[data-file-header-path="README.md"] [data-file-collapse-toggle]');
        const detail = review.locator('.rw-review-file-tree [data-item-path="detail.txt"]');
        const unified = review.getByRole("group", { name: "Diff layout" }).getByRole("button", { name: "Unified" });
        await readmeFold.click();
        await detail.click();
        await unified.click();
        fixture.provider.release();
        await review.getByText(reviewReply, { exact: true }).waitFor();
        await detail.and(review.locator('[aria-selected="true"]')).waitFor();
        equal(await unified.getAttribute("aria-pressed"), "true");
        equal(await readmeFold.getAttribute("data-file-collapse-toggle"), "collapsed");
        await page.getByRole("button", { name: "Review Code", exact: true }).waitFor();
        const before = await currentCodeReviewInteraction(page);
        const sentNote = "Send this note once when I leave the review.";
        const global = await openGlobalComment(page, review);
        await global.getByRole("textbox").fill(sentNote);
        await attachReviewPicture(page, global);
        await global.getByRole("button", { name: /^(Add|Comment)$/ }).click();
        await review.getByRole("button", { name: "Exclude attachments" }).click();
        fixture.provider.enqueue({ text: "The second discussion is complete.", hold: true });
        await review.getByRole("button", { name: "Send to Engineer", exact: true }).click();
        await waitForSession(() => fixture.provider.requests.some(({ raw }) => raw.includes(sentNote)));
        await review.getByText("1 attachments", { exact: true }).waitFor();
        await review.getByRole("button", { name: "Back to Session", exact: true }).click();
        await review.waitFor({ state: "hidden" });
        fixture.provider.release();
        await waitForSession(async () => {
            const interactionId = await currentCodeReviewInteraction(page);
            return Boolean(interactionId && interactionId !== before);
        });
        await page.getByRole("button", { name: "Review Code", exact: true }).click();
        await review.getByText("1 attachments", { exact: true }).waitFor();
        await review.getByText(reviewReply, { exact: true }).waitFor();
        await review.getByText("What changed?", { exact: true }).waitFor();
        await review.getByText("The second discussion is complete.", { exact: true }).waitFor();
        equal(await review.getByRole("button", { name: "Exclude annotations" }).count(), 0);
        equal(fixture.provider.requests.filter(({ raw }) => raw.includes(sentNote)).length, 1);
        fixture.provider.enqueue({ text: "I checked the attachment." });
        await review.getByRole("button", { name: "Send to Engineer", exact: true }).click();
        await review.getByText("I checked the attachment.", { exact: true }).waitFor();
        equal(await review.getByRole("button", { name: "Exclude attachments" }).count(), 0);
        equal(await review.getByText("1 attachments", { exact: true }).isVisible(), true);
        equal(await review.getByText("1 annotations", { exact: true }).isVisible(), true);
        fixture.provider.enqueue({ workRecord: { title: "Reviewed changes", summary: "Updated the README and published to main." } });
        await review.getByRole("button", { name: "Approve", exact: true }).click();
        await review.waitFor({ state: "hidden" });
        await waitForSession(async () => {
            const { state } = await plans.getById(plan.id);
            return state.status === "verified" && state.publication.status === "published";
        });
        match(await git(project.root, ["show", "main:README.md"]), /Implementation for review/);
        deepEqual(await application.evaluate(() => Reflect.get(globalThis, "codeReviewAttempts")), { windows: 0, links: 0 });
        deepEqual(reviewRequests, []);
        equal(page.url(), "runwield://app/");
        await showPlans(page);
        await page.getByRole("tab", { name: "Closed", exact: true }).click();
        await page.getByRole("button", { name: `Open ${plan.name} details` }).click();
        const publication = page.getByRole("list", { name: "Workflow stages" }).getByRole("listitem").filter({ hasText: "Publication" });
        await publication.and(page.locator('li[data-state="completed"]')).waitFor();
    } finally {
        try { await desktop?.close(); }
        finally { await fixture.cleanup(); }
    }
});


type DesktopPage = Awaited<ReturnType<typeof launchDesktop>>["page"];
type Locator = ReturnType<DesktopPage["locator"]>;

function currentCodeReviewInteraction(page: DesktopPage) {
    return page.evaluate(async () => {
        const desktop = globalThis as typeof globalThis & { runwieldSession: WorkspaceSessionClient };
        const view = Promise.withResolvers<string | undefined>();
        const unsubscribe = desktop.runwieldSession.observe((current) => view.resolve(current.codeReview?.interactionId));
        try { return await view.promise; }
        finally { unsubscribe(); }
    });
}

async function openGlobalComment(page: DesktopPage, review: Locator) {
    await review.getByRole("button", { name: "Global comment", exact: true }).click();
    return page.locator('[data-comment-popover="true"]');
}

async function attachReviewPicture(page: DesktopPage, composer: Locator) {
    await composer.getByRole("button", { name: "Attachments", exact: true }).click();
    await page.locator('input[type="file"][accept="image/*"]').setInputFiles({
        name: "review.png", mimeType: "image/png", buffer: Buffer.from(reviewImage, "base64"),
    });
    await page.locator("[data-pn-image-annotator-toolbar]").getByRole("button", { name: "Save", exact: true }).click();
    const thumbnail = composer.getByRole("img", { name: /review/ });
    await thumbnail.waitFor();
    await waitForSession(() => thumbnail.evaluate((img) => img instanceof HTMLImageElement && img.naturalWidth > 0));
}


async function showPlans(page: DesktopPage) {
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator(".project-list").getByRole("button", { name: "Plans", exact: true }).click();
}

async function enterCodeReview(page: DesktopPage, planName: string) {
    await showPlans(page);
    await page.getByRole("button", { name: `Open ${planName} details` }).click();
    await page.getByRole("complementary", { name: "Plan workflow" }).getByRole("button", { name: "Review Plan", exact: true }).click();
    const planReview = page.getByRole("region", { name: "Plan Review window" });
    await planReview.getByRole("heading", { name: reviewTitle, exact: true }).first().waitFor();
    await planReview.getByRole("button", { name: /Approve & Run/ }).click();
    await page.getByLabel("Open code review", { exact: true }).check({ force: true });
    await page.getByRole("button", { name: "Submit answer" }).click();
    const openReview = page.getByRole("button", { name: "Review Code", exact: true });
    await openReview.waitFor();
    equal(await page.getByRole("button", { name: "Submit answer" }).count(), 0);
    await openReview.click();
    const review = page.getByRole("region", { name: "Code Review window" });
    await review.getByText("README.md", { exact: true }).first().waitFor();
    return review;
}

test("Runtime loss keeps unsent Code Review annotations without replay", { timeout: 60000 }, async () => {
    const fixture = await makeSessionProcessFixture();
    let desktop: Awaited<ReturnType<typeof launchDesktop>> | undefined;
    try {
        const { plan } = await prepareCodeReview(fixture);
        desktop = await launchDesktop(fixture);
        const { page } = desktop;
        const review = await enterCodeReview(page, plan.name);
        const note = "Keep this review annotation if the runtime stops.";
        await review.getByRole("button", { name: "Global comment", exact: true }).click();
        const composer = page.locator('[data-comment-popover="true"]');
        await composer.getByRole("textbox").fill(note);
        await composer.getByRole("button", { name: /^(Add|Comment)$/ }).click();
        await review.getByRole("button", { name: "Send Feedback", exact: true }).waitFor();
        const requestsBeforeLoss = fixture.provider.requests.length;
        process.kill(desktop.runtimePid, "SIGKILL");
        await review.getByText("Runtime interrupted. Unsent review notes were kept.", { exact: true }).waitFor();
        equal(await review.getByRole("button", { name: "Send Feedback", exact: true }).isDisabled(), true);
        await review.getByRole("button", { name: "Back to Session", exact: true }).click();
        await page.getByRole("button", { name: "Restart runtime", exact: true }).click();
        await page.getByRole("button", { name: "Restart runtime", exact: true }).waitFor({ state: "hidden" });
        equal(fixture.provider.requests.length, requestsBeforeLoss);
        const savedDraft = await page.evaluate(() => Object.entries(localStorage).find(([key]) => key.startsWith("runwield-review-draft:"))?.[1]);
        match(savedDraft ?? "", /Keep this review annotation if the runtime stops/);
        await showPlans(page);
        await page.getByRole("button", { name: `Open ${plan.name} details` }).click();
        await page.getByRole("complementary", { name: "Plan workflow" }).getByRole("button", { name: /^(Resume|Recover)$/ }).click();
        await page.getByRole("button", { name: "Review Code", exact: true }).click();
        await review.getByRole("tab", { name: /^Annotations/ }).click();
        await review.getByText(note, { exact: true }).waitFor();
        equal(fixture.provider.requests.length, requestsBeforeLoss);
    } finally {
        try { await desktop?.close(); }
        finally { await fixture.cleanup(); }
    }
});


test("WS-DESKTOP-10: desktop renders captured content and restores file choices in a long diff", { timeout: 60000 }, async () => {
    const fixture = await makeSessionProcessFixture();
    let desktop: Awaited<ReturnType<typeof launchDesktop>> | undefined;
    try {
        const original = Array.from({ length: 70 }, (_, index) => `Fixture line ${index + 1}`).join("\n") + "\n";
        await writeFile(join(fixture.project, "partial.txt"), original);
        const square = "export function square(n: number) {\n    const squared = n * n;\n    return squared;\n}\n";
        const cube = "export function cube(n: number) {\n    const cubed = n * n * n;\n    return cubed;\n}\n";
        await writeFile(join(fixture.project, "syntax.ts"), `${square}\n${cube}`);
        await git(fixture.project, ["add", "partial.txt", "syntax.ts"]);
        await git(fixture.project, ["commit", "-m", "Add code review fixture sources"]);
        const { project, plan } = await prepareCodeReview(fixture);
        desktop = await launchDesktop(fixture);
        const { page } = desktop;
        // Keep the real worker and grammar. Delay the first request past a Session poll.
        await page.evaluate(() => {
            const BrowserWorker = globalThis.Worker;
            globalThis.Worker = class extends BrowserWorker {
                constructor(url: string | URL, options?: WorkerOptions) {
                    super(url, options);
                    if (!String(url).includes("semDiffWorker-")) return;
                    const send = this.postMessage.bind(this);
                    this.postMessage = (message) => { setTimeout(() => send(message), 600); };
                }
            };
        });
        const apiRequests: string[] = [];
        page.on("request", (request) => {
            if (new URL(request.url()).pathname.startsWith("/api/")) apiRequests.push(request.url());
        });
        const review = await enterCodeReview(page, plan.name);
        const tree = await projectGit.worktree(project, plan.id);
        ok(tree);
        const capturedPartial = original.replace("Fixture line 35", "Changed line 35");
        await writeFile(join(tree.path, "partial.txt"), capturedPartial);
        await writeFile(join(tree.path, "syntax.ts"), `${cube}\n${square}`);
        const files = Array.from({ length: 48 }, (_, index) => `z-${String(index).padStart(2, "0")}.txt`);
        await Promise.all(files.map((file) => writeFile(join(tree.path, file), original)));
        await review.getByRole("button", { name: "Refresh Review", exact: true }).click();
        const header = (file: string) => review.locator(`[data-file-header-path="${file}"]`);
        const partial = header("partial.txt");
        await partial.waitFor();
        await writeFile(join(tree.path, "partial.txt"), original.replace("Fixture line 35", "Live checkout line 35"));
        await partial.getByTestId("edit-session-start").click();
        await review.getByTestId("edit-session-hud").waitFor();
        await review.getByText("Fixture line 34", { exact: true }).last().waitFor();
        await review.getByText("Changed line 35", { exact: true }).last().waitFor();
        equal(await review.getByText("Live checkout line 35", { exact: true }).count(), 0);
        await review.getByTestId("edit-session-cancel").click();
        await writeFile(join(tree.path, "partial.txt"), capturedPartial);
        const fileRow = (file: string) => review.locator(`.rw-review-file-tree [data-item-path="${file}"]`);
        const goTo = (file: string) => fileRow(file).click();
        const selected = (file: string) => fileRow(file).and(review.locator('[aria-selected="true"]')).waitFor();
        await goTo("syntax.ts");
        await header("syntax.ts").getByRole("button", { name: /Semantic changes for syntax.ts:.*moved/ }).waitFor();
        await review.getByRole("button", { name: "Options", exact: true }).click();
        await page.getByRole("button", { name: "Settings", exact: true }).click();
        const settings = page.getByRole("dialog", { name: "Settings" });
        await settings.getByRole("button", { name: "Display", exact: true }).filter({ visible: true }).click();
        await settings.getByRole("button", { name: "Classic", exact: true }).click();
        await settings.getByRole("button", { name: "Close settings", exact: true }).click();
        const diffLayout = review.getByRole("group", { name: "Diff layout" });
        const fold = (file: string) => header(file).locator("[data-file-collapse-toggle]");
        await goTo("README.md");
        await fold("README.md").click();
        await diffLayout.getByRole("button", { name: "Unified" }).click();
        const readmeCollapsed = header("README.md").locator('[data-file-collapse-toggle="collapsed"]');
        await readmeCollapsed.waitFor();
        await review.getByRole("button", { name: "Back to Session", exact: true }).click();
        await review.waitFor({ state: "hidden" });
        await page.getByRole("button", { name: "Review Code", exact: true }).click();
        await readmeCollapsed.waitFor();
        await review.getByRole("button", { name: "Collapse all diffs" }).waitFor();
        const fileCommentButton = partial.getByRole("button", { name: "Comment on this file", exact: true });
        const fileComment = page.locator('[data-comment-popover="true"]');
        const openFileComment = async () => {
            await goTo("partial.txt");
            await fileCommentButton.click();
            return fileComment.getByRole("textbox");
        };
        const fileDraft = "A private draft on this comparison";
        await (await openFileComment()).fill(fileDraft);
        await attachReviewPicture(page, fileComment);
        await fileComment.getByTitle("Close", { exact: true }).click();
        await fileComment.waitFor({ state: "hidden" });
        equal(await (await openFileComment()).inputValue(), fileDraft);
        await fileComment.getByRole("img", { name: /review/ }).waitFor();
        await fileComment.getByTitle("Close", { exact: true }).click();
        await fileComment.waitFor({ state: "hidden" });
        const lineComment = page.getByPlaceholder("Leave feedback...", { exact: true });
        const openLineComment = async () => {
            await goTo("partial.txt");
            const diff = review.locator("diffs-container").filter({ has: page.locator('[data-file-header-path="partial.txt"]') });
            const gutter = diff.locator('[data-column-number="35"][data-line-type="change-addition"]');
            const pointer = { pointerType: "mouse", pointerId: 1, button: 0, bubbles: true, composed: true };
            await gutter.dispatchEvent("pointerdown", pointer);
            await gutter.dispatchEvent("pointerup", pointer);
            await lineComment.waitFor();
        };
        await openLineComment();
        const lineDraft = "Continue this line comment on the old comparison";
        await lineComment.fill(lineDraft);
        await page.keyboard.press("Escape");
        await lineComment.waitFor({ state: "hidden" });
        await openLineComment();
        equal(await lineComment.inputValue(), lineDraft);
        await page.keyboard.press("Escape");
        await lineComment.waitFor({ state: "hidden" });
        await writeFile(join(tree.path, "partial.txt"), capturedPartial + "New comparison bytes.\n");
        await review.getByRole("button", { name: "Refresh Review", exact: true }).click();
        await review.getByText("New comparison bytes.", { exact: true }).waitFor();
        equal(await (await openFileComment()).inputValue(), "");
        equal(await fileComment.getByRole("img", { name: /review/ }).count(), 0);
        await fileComment.getByTitle("Close", { exact: true }).click();
        await fileComment.waitFor({ state: "hidden" });
        await openLineComment();
        equal(await lineComment.inputValue(), "");
        await page.keyboard.press("Escape");
        await lineComment.waitFor({ state: "hidden" });
        const far = files.at(-2)!;
        await review.locator("[data-file-tree-virtualized-scroll]").evaluate((el) => { el.scrollTop = el.scrollHeight; });
        await goTo(far);
        await header(far).waitFor();
        await review.getByRole("button", { name: "Collapse all diffs" }).click();
        await review.getByRole("button", { name: "Expand all diffs" }).waitFor();
        await review.getByRole("button", { name: "Back to Session", exact: true }).click();
        await review.waitFor({ state: "hidden" });
        await page.getByRole("button", { name: "Review Code", exact: true }).click();
        await header(far).locator('[data-file-collapse-toggle="collapsed"]').waitFor();
        await goTo(far);
        await selected(far);
        const diffScroll = review.locator('.rw-code-review-retained-view .overflow-y-auto').first();
        await waitForSession(() => diffScroll.evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2));
        await diffScroll.hover();
        await page.mouse.wheel(0, -100_000);
        const selectedNearTop = review.locator('.rw-review-file-tree [aria-selected="true"]')
            .and(fileRow("partial.txt").or(fileRow("README.md")).or(fileRow("syntax.ts")));
        await selectedNearTop.waitFor();
        equal(await diffLayout.getByRole("button", { name: "Unified" }).getAttribute("aria-pressed"), "true");
        deepEqual(apiRequests, []);
    } finally {
        try { await desktop?.close(); }
        finally { await fixture.cleanup(); }
    }
});
