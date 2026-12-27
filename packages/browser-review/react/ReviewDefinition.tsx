import { useEffect, useRef, useState } from "react";
import type { CodeNavLocation, CodeNavRequest } from "@plannotator/shared/code-nav.ts";
import { oneDefinition } from "../../../third_party/plannotator/packages/review-editor/utils/definitionJump.ts";
import type { ReviewSource } from "./review-source.ts";

interface DefinitionTarget {
    location: CodeNavLocation;
    contents: string;
}

export function useReviewDefinition(source: ReviewSource | undefined, guideOpen: boolean) {
    const active = useRef<AbortController | null>(null);
    const [target, setTarget] = useState<DefinitionTarget | null>(null);
    const [choices, setChoices] = useState<{ locations: CodeNavLocation[]; side: CodeNavRequest["side"] } | null>(null);
    const [status, setStatus] = useState("");
    const back = () => {
        active.current?.abort();
        setTarget(null);
        setChoices(null);
        setStatus("");
    };
    useEffect(() => {
        back();
        if (!guideOpen) return;
        const cancelPending = () => {
            if (!active.current) return;
            active.current.abort();
            active.current = null;
            setStatus("");
        };
        document.addEventListener("pointerdown", cancelPending, true);
        document.addEventListener("keydown", cancelPending, true);
        return () => {
            active.current?.abort();
            active.current = null;
            document.removeEventListener("pointerdown", cancelPending, true);
            document.removeEventListener("keydown", cancelPending, true);
        };
    }, [source, guideOpen]);

    async function readTarget(location: CodeNavLocation, side: CodeNavRequest["side"], signal: AbortSignal) {
        const result = await source?.({ path: location.filePath, side }, signal);
        signal.throwIfAborted();
        const contents = side === "old" ? result?.oldContent : result?.newContent;
        if (typeof contents !== "string") throw new Error("The definition file is unavailable.");
        setTarget({ location, contents });
        setChoices(null);
    }

    async function navigate(work: (signal: AbortSignal) => Promise<void>) {
        active.current?.abort();
        const controller = new AbortController();
        active.current = controller;
        setStatus("Looking up definition…");
        try {
            await work(controller.signal);
            if (!controller.signal.aborted) setStatus("");
        } catch (error) {
            if (!controller.signal.aborted)
                setStatus(error instanceof Error ? error.message : "Definition lookup failed.");
        } finally {
            if (active.current === controller) active.current = null;
        }
    }

    const request =
        source && guideOpen
            ? (origin: CodeNavRequest) => {
                  setChoices(null);
                  void navigate(async (signal) => {
                      const result: { definitions: CodeNavLocation[] } = await source(
                          {
                              path: origin.filePath,
                              definition: origin.symbol,
                              side: origin.side,
                              ...(origin.language && { language: origin.language }),
                          },
                          signal,
                      );
                      signal.throwIfAborted();
                      const distinct = [
                          ...new Map(
                              result.definitions.map((entry) => [`${entry.filePath}:${entry.line}`, entry]),
                          ).values(),
                      ];
                      const match = oneDefinition(distinct, origin);
                      if (match) await readTarget(match, origin.side, signal);
                      else if (distinct.length > 1) setChoices({ locations: distinct, side: origin.side });
                      else throw new Error("No other definition found in the reviewed files.");
                  });
              }
            : undefined;

    return {
        target,
        choices,
        status,
        request,
        back,
        choose: (location: CodeNavLocation) => {
            if (choices) void navigate((signal) => readTarget(location, choices.side, signal));
        },
    };
}

export function ReviewDefinition({ definition }: { definition: ReturnType<typeof useReviewDefinition> }) {
    const { target, choices, status, choose, back } = definition;
    const lineRef = useRef<HTMLElement>(null);
    const backRef = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        if (!target) return;
        lineRef.current?.scrollIntoView({ block: "center" });
        backRef.current?.focus({ preventScroll: true });
    }, [target]);
    if (target) {
        const { line, filePath } = target.location;
        const lines = target.contents.split("\n");
        return (
            <section className="rw-review-definition" aria-label="Definition">
                <header>
                    <button ref={backRef} className="rw-toolbar-button" type="button" onClick={back}>
                        Back to guide
                    </button>
                    <strong>
                        {filePath}:{line}
                    </strong>
                </header>
                <pre tabIndex={0} aria-label={filePath}>
                    {lines.slice(0, line - 1).join("\n")}
                    {line > 1 && "\n"}
                    <mark ref={lineRef}>{lines[line - 1]}</mark>
                    {"\n"}
                    {lines.slice(line).join("\n")}
                </pre>
            </section>
        );
    }
    if (!choices && !status) return null;
    return (
        <section className="rw-review-definition-choices" aria-label="Definition lookup">
            {status && <p role="status">{status}</p>}
            {choices && (
                <ul>
                    {choices.locations.map((location) => (
                        <li key={`${location.filePath}:${location.line}`}>
                            <button className="rw-toolbar-button" type="button" onClick={() => choose(location)}>
                                {location.filePath}:{location.line} — {location.snippet}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            <button className="rw-toolbar-button" type="button" onClick={back}>
                Dismiss
            </button>
        </section>
    );
}
