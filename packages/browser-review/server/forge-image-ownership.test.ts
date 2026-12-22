import { test } from "node:test";
import { assertEquals } from "../../../test-support/assertions.ts";
import { startReviewWorkspaceServer } from "./review-server.ts";
import { getCwd } from "@runwield/resources/home";

test("a PR review token can preview only its own uploaded pictures", async () => {
    const review = (token: string) =>
        startReviewWorkspaceServer({
            token,
            cwd: getCwd(),
            reviewType: "code",
            reviewPayload: { standaloneReview: { mode: "pr" } },
        });
    const firstReview = review("first");
    const otherReview = review("second");
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const form = new FormData();
    form.set("file", new File([bytes], "picture.png"));
    try {
        const response = await fetch(`${firstReview.url}/api/upload?token=first`, { method: "POST", body: form });
        assertEquals(response.status, 200);
        const { path } = (await response.json()) as { path: string };
        const url = new URL(`${firstReview.url}/api/image`);
        url.searchParams.set("path", path);
        url.searchParams.set("token", "first");
        const own = await fetch(url);
        assertEquals(own.status, 200);
        assertEquals(new Uint8Array(await own.arrayBuffer()), bytes);
        const image = firstReview.forgeReview?.image(path);
        if (!image) throw new Error("Review did not store the uploaded picture.");
        assertEquals(await Bun.file(image.filePath).exists(), true);
        url.searchParams.set("token", "second");
        const foreign = new URL(url.pathname + url.search, otherReview.url);
        assertEquals((await fetch(foreign)).status, 404);
        await firstReview.stop();
        assertEquals(await Bun.file(image.filePath).exists(), false);
        assertEquals((await fetch(foreign)).status, 404);
    } finally {
        await firstReview.stop();
        await otherReview.stop();
    }
});
