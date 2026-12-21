import { test } from "node:test";
import { assertEquals } from "../../../test-support/assertions.ts";
import { ReviewImageUploads } from "../routes/api/review-image-handlers.ts";
import { createReviewWorkspaceApp } from "./review-server.ts";
import { getCwd } from "@runwield/resources/home";

test("a PR review token can preview only its own uploaded pictures", async () => {
    const uploads = new ReviewImageUploads();
    const otherUploads = new ReviewImageUploads();
    const review = (token: string, imageUploads: ReviewImageUploads) =>
        createReviewWorkspaceApp({
            token,
            imageUploads,
            cwd: getCwd(),
            reviewType: "code",
            reviewPayload: { standaloneReview: { mode: "pr" } },
        }).handler();
    const firstReview = review("first", uploads);
    const otherReview = review("second", otherUploads);
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const form = new FormData();
    form.set("file", new File([bytes], "picture.png"));
    try {
        const response = await firstReview(
            new Request("http://localhost/api/upload?token=first", { method: "POST", body: form }),
        );
        assertEquals(response.status, 200);
        const { path } = (await response.json()) as { path: string };
        const url = new URL("http://localhost/api/image");
        url.searchParams.set("path", path);
        url.searchParams.set("token", "first");
        const own = await firstReview(new Request(url));
        assertEquals(own.status, 200);
        assertEquals(new Uint8Array(await own.arrayBuffer()), bytes);
        assertEquals((await otherReview(new Request(url))).status, 401);
        url.searchParams.set("token", "second");
        assertEquals((await otherReview(new Request(url))).status, 404);
        url.searchParams.set("token", "first");
        await uploads.close();
        assertEquals((await firstReview(new Request(url))).status, 404);
    } finally {
        await uploads.close();
        await otherUploads.close();
    }
});
