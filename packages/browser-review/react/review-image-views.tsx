import { useEffect, useMemo } from "react";
import type { AllFilesCodeViewProps } from "../../../third_party/plannotator/packages/review-editor/components/AllFilesCodeView.tsx";
import { ImageDiffPreview } from "../../../third_party/plannotator/packages/review-editor/components/ImageDiffPreview.tsx";
import { ImageViewMenu } from "../../../third_party/plannotator/packages/review-editor/components/image-diff/ImageViewMenu.tsx";
import { useSvgViews } from "../../../third_party/plannotator/packages/review-editor/components/image-diff/SvgViews.tsx";
import { loadImageSizes } from "../../../third_party/plannotator/packages/review-editor/components/image-diff/imageSizes.ts";
import { differencesSupported } from "../../../third_party/plannotator/packages/review-editor/components/image-diff/differences.ts";
import { isImagePreviewCandidate } from "@plannotator/shared/diff-paths.ts";

export function useReviewImageViews(
    files: AllFilesCodeViewProps["files"],
    snapshotId: string | undefined,
    compact: boolean,
    fetchImpl?: typeof fetch,
) {
    const hasImages = useMemo(
        () =>
            files.some(
                (file) =>
                    /\.svg$/i.test(file.path) ||
                    /\.svg$/i.test(file.oldPath ?? "") ||
                    isImagePreviewCandidate(file.patch, file.path, file.oldPath, true),
            ),
        [files],
    );
    useEffect(() => {
        if (!fetchImpl && snapshotId && hasImages) void loadImageSizes(snapshotId);
    }, [snapshotId, hasImages, fetchImpl]);
    const markdownPreview = useSvgViews(undefined, { files, enabled: Boolean(snapshotId), snapshotId, compact, fetchImpl });
    return useMemo(
        (): Pick<
            AllFilesCodeViewProps,
            "markdownPreview" | "renderImagePreview" | "renderImageViewControl" | "lfsImagePreviewAvailable"
        > => ({
            markdownPreview,
            lfsImagePreviewAvailable: Boolean(snapshotId),
            renderImagePreview: snapshotId
                ? ({ file, fallback, tooLargeFallback, onHeightChange, onPreviewChange }) => (
                      <ImageDiffPreview
                          key={`${snapshotId}:${file.path}`}
                          filePath={file.path}
                          status={file.status}
                          patch={file.patch}
                          snapshotId={snapshotId}
                          variant="all-files"
                          compact={compact}
                          fetchImpl={fetchImpl}
                          lfsSupported
                          fallback={fallback}
                          tooLargeFallback={tooLargeFallback}
                          onHeightChange={onHeightChange}
                          onPreviewChange={onPreviewChange}
                      />
                  )
                : undefined,
            renderImageViewControl: snapshotId
                ? ({ file, iconOnly, touch }) => (
                      <ImageViewMenu
                          filePath={file.path}
                          comparable={file.status !== "added" && file.status !== "deleted"}
                          differencesAvailable={differencesSupported()}
                          iconOnly={iconOnly}
                          touch={touch}
                      />
                  )
                : undefined,
        }),
        [markdownPreview, snapshotId, compact, fetchImpl],
    );
}
