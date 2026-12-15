import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertContainedPath } from "@runwield/resources/fs";
import { supportedImageExtensions } from "@runwield/resources/image-formats";
import { extname } from "node:path";

interface ImageReference {
    path: string;
}

export interface ReviewImageDecision {
    images?: readonly ImageReference[];
    globalAttachments?: readonly ImageReference[];
    documents?: readonly { globalAttachments?: readonly ImageReference[] }[];
}

export async function loadReviewFeedbackImagePaths(decision: ReviewImageDecision, cwd: string) {
    const candidates = [
        ...(decision.images ?? []),
        ...(decision.globalAttachments ?? []),
        ...(decision.documents ?? []).flatMap(({ globalAttachments }) => globalAttachments ?? []),
    ];
    const supported = new Set(supportedImageExtensions());
    const paths = new Set<string>();
    for (const image of candidates) {
        const path = resolve(cwd, image.path);
        if (!supported.has(extname(path).toLowerCase())) continue;
        const contained = await Promise.any([
            assertContainedPath(cwd, path),
            assertContainedPath(join(tmpdir(), "runwield-plan-review"), path),
        ]).then(
            () => true,
            () => false,
        );
        if (contained && (await stat(path).catch(() => undefined))?.isFile()) paths.add(path);
    }
    return [...paths];
}
