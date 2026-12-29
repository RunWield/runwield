import { useEffect, useMemo } from "react";
import type { SEM_DIFF_RUNTIME_FILE, SEM_DIFF_WASM_FILES } from "@plannotator/sem-jiff/grammars";
import runtime from "@plannotator/sem-jiff/wasm/web-tree-sitter.wasm?url&no-inline";
import csharp from "@plannotator/sem-jiff/wasm/tree-sitter-c_sharp.wasm?url&no-inline";
import go from "@plannotator/sem-jiff/wasm/tree-sitter-go.wasm?url&no-inline";
import java from "@plannotator/sem-jiff/wasm/tree-sitter-java.wasm?url&no-inline";
import kotlin from "@plannotator/sem-jiff/wasm/tree-sitter-kotlin.wasm?url&no-inline";
import php from "@plannotator/sem-jiff/wasm/tree-sitter-php.wasm?url&no-inline";
import python from "@plannotator/sem-jiff/wasm/tree-sitter-python.wasm?url&no-inline";
import ruby from "@plannotator/sem-jiff/wasm/tree-sitter-ruby.wasm?url&no-inline";
import rust from "@plannotator/sem-jiff/wasm/tree-sitter-rust.wasm?url&no-inline";
import swift from "@plannotator/sem-jiff/wasm/tree-sitter-swift.wasm?url&no-inline";
import tsx from "@plannotator/sem-jiff/wasm/tree-sitter-tsx.wasm?url&no-inline";
import typescript from "@plannotator/sem-jiff/wasm/tree-sitter-typescript.wasm?url&no-inline";
import type { AllFilesCodeViewProps } from "../../../third_party/plannotator/packages/review-editor/components/AllFilesCodeView.tsx";
import { loadSemDiffWorker } from "../../../third_party/plannotator/packages/review-editor/semDiff/loadSemDiffWorker.ts";
import { createSemanticChoices } from "../../../third_party/plannotator/packages/review-editor/semDiff/semanticChoices.ts";
import { createSemDiffClient } from "../../../third_party/plannotator/packages/review-editor/semDiff/semDiffClient.ts";
import type { ReviewSource } from "./review-source.ts";

type ReviewSemanticProps = Pick<
    AllFilesCodeViewProps,
    "semDiffClient" | "semanticChoices" | "fetchFileContent" | "reviewSnapshotId" | "contextExpansionAvailable"
>;

// Vite emits URL references only. The worker fetches the runtime and the grammar for the file under review.
const grammars = {
    "tree-sitter-c_sharp.wasm": csharp,
    "tree-sitter-go.wasm": go,
    "tree-sitter-java.wasm": java,
    "tree-sitter-kotlin.wasm": kotlin,
    "tree-sitter-php.wasm": php,
    "tree-sitter-python.wasm": python,
    "tree-sitter-ruby.wasm": ruby,
    "tree-sitter-rust.wasm": rust,
    "tree-sitter-swift.wasm": swift,
    "tree-sitter-tsx.wasm": tsx,
    "tree-sitter-typescript.wasm": typescript,
} satisfies Record<Exclude<(typeof SEM_DIFF_WASM_FILES)[number], typeof SEM_DIFF_RUNTIME_FILE>, string>;

export function useReviewSemantic(source: ReviewSource | undefined, revision: number | string, assetOrigin?: string): ReviewSemanticProps {
    const semDiffClient = useMemo(
        () =>
            source && (assetOrigin || typeof globalThis.location !== "undefined")
                ? createSemDiffClient({
                      advert: { runtime, grammars },
                      origin: assetOrigin || globalThis.location.origin,
                      createWorker: loadSemDiffWorker,
                  })
                : null,
        [source, assetOrigin],
    );
    useEffect(() => () => semDiffClient?.dispose(), [semDiffClient]);

    const semanticChoices = useMemo(createSemanticChoices, [source, revision]);
    const fetchFileContent = useMemo<ReviewSemanticProps["fetchFileContent"]>(() => {
        if (!source) return undefined;
        return async (file, signal) => {
            try {
                const { oldContent, newContent } = await source(
                    { path: file.path, ...(file.oldPath && { oldPath: file.oldPath }) },
                    signal,
                );
                signal.throwIfAborted();
                if (
                    (oldContent !== null && typeof oldContent !== "string") ||
                    (newContent !== null && typeof newContent !== "string")
                )
                    return null;
                return { oldContent, newContent };
            } catch {
                signal.throwIfAborted();
                return null;
            }
        };
    }, [source]);

    return {
        semDiffClient,
        semanticChoices,
        fetchFileContent,
        // Refresh must discard full text and semantic results even when Git produced the same patch.
        reviewSnapshotId: source ? String(revision) : undefined,
        contextExpansionAvailable: Boolean(source),
    };
}
