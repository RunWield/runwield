import { deepEqual, equal, match } from "node:assert/strict";
import { test } from "node:test";
import { git } from "../../test-support/git-test-fixture.ts";
import { prepareCodeReview, reviewReply, reviewTitle } from "../../test-support/desktop/code-review-fixture.ts";
import { makeSessionProcessFixture, waitForSession } from "../../test-support/desktop/session-process-fixture.ts";
import { launchDesktop } from "./testing/desktop-fixture.ts";

test("WS-DESKTOP-11: desktop Code Review stays in the same window through publication", { timeout: 60000 }, async () => {
    const fixture = await makeSessionProcessFixture();
    let desktop: Awaited<ReturnType<typeof launchDesktop>> | undefined;
    try {
        const { project, plan, plans } = await prepareCodeReview(fixture);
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
        equal(await page.getByRole("button", { name: "Submit answer" }).count(), 0);
        fixture.provider.enqueue({ text: reviewReply });
        await review.getByRole("textbox", { name: "Message Engineer" }).fill("What changed?");
        await review.getByRole("button", { name: "Send to Engineer", exact: true }).click();
        await review.getByText(reviewReply, { exact: true }).waitFor();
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
    await page.getByRole("button", { name: "Review Code", exact: true }).click();
    const review = page.getByRole("region", { name: "Code Review window" });
    await review.getByText("README.md", { exact: true }).first().waitFor();
    return review;
}

test("WS-DESKTOP-11: runtime loss keeps unsent Code Review annotations without replay", { timeout: 60000 }, async () => {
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
