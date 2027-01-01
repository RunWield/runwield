import { RunWieldButton } from "@runwield/design-system/components/react/RunWieldPrimitives";
import { useEffect, useId, useMemo, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Block } from "@plannotator/ui/types.ts";
import type { PlanQuestionAnswer, PlanQuestionBlock } from "./plan-questions.ts";

interface PlanQuestionBlocksProps {
    containerRef: RefObject<HTMLElement | null>;
    markdown: string;
    blocks: Block[];
    questions: PlanQuestionBlock[];
    answers: PlanQuestionAnswer[];
    busy?: boolean;
    sentAnswers?: PlanQuestionAnswer[];
    pendingAnswerCount: number;
    onSubmitAnswers?: () => void;
    onAnswer: (id: string, value: boolean | string) => void;
}
interface ErrorMount {
    question: PlanQuestionBlock;
    target: HTMLElement;
}

/**
 * Pins valid `wld-question` forms into a single attention tray above the Plan
 * document while hiding their raw source blocks. Invalid question fences stay
 * visible inline with their parse error right beneath them.
 */
export function PlanQuestionBlocks({
    containerRef,
    markdown,
    blocks,
    questions,
    answers,
    onAnswer,
    busy,
    sentAnswers,
    onSubmitAnswers,
    pendingAnswerCount,
}: PlanQuestionBlocksProps) {
    const [errorMounts, setErrorMounts] = useState<ErrorMount[]>([]);
    const validQuestions = useMemo(
        () => questions.filter((block) => !block.error && block.question && block.id),
        [questions],
    );
    const unansweredCount = useMemo(
        () =>
            validQuestions.filter((block) => {
                const entry = answers.find((answer) => answer.id === block.id);
                if (entry === undefined) return true;
                return typeof entry.value === "string" && entry.value.trim().length === 0;
            }).length,
        [validQuestions, answers],
    );

    useEffect(() => {
        const codeBlocks = blocks.filter((block) => block.type === "code" && block.language === "wld-question");
        const cleanups: (() => void)[] = [];
        const nextErrors: ErrorMount[] = [];
        questions.forEach((question) => {
            const startLine = markdown.slice(0, question.start).split("\n").length;
            const block = codeBlocks.find((candidate) => candidate.startLine === startLine);
            if (!block) return;
            const element = Array.from(
                containerRef.current?.querySelectorAll<HTMLElement>("[data-block-id]") || [],
            ).find((candidate) => candidate.dataset.blockId === block.id);
            const pre = element?.querySelector("pre");
            if (!element || !pre) return;
            if (question.error) {
                const target = document.createElement("div");
                element.append(target);
                nextErrors.push({ question, target });
                cleanups.push(() => {
                    target.remove();
                });
            } else {
                pre.hidden = true;
                element.classList.add("rw-plan-question-mounted");
                cleanups.push(() => {
                    pre.hidden = false;
                    element.classList.remove("rw-plan-question-mounted");
                });
            }
        });
        setErrorMounts(nextErrors);
        return () => cleanups.forEach((cleanup) => cleanup());
    }, [blocks, questions, containerRef, markdown]);

    const allAnswered = validQuestions.length > 0 && unansweredCount === 0;

    return (
        <>
            {validQuestions.length > 0 && (
                <section
                    className="rw-questions-tray"
                    aria-label="Open defaults"
                    data-all-answered={allAnswered ? "true" : "false"}
                    data-print-hide
                >
                    <div className="rw-questions-tray-header">
                        <span className="rw-questions-tray-title">Open defaults</span>
                        <span className="rw-questions-badge" role="status">
                            {allAnswered
                                ? "All confirmed"
                                : `${unansweredCount} unanswered · recommended defaults apply on approval`}
                        </span>
                    </div>
                    <div className="rw-questions-tray-grid">
                        {validQuestions.map((block) => (
                            <QuestionForm
                                key={block.id}
                                block={block}
                                value={answers.find((answer) => answer.id === block.id)?.value}
                                onAnswer={onAnswer}
                                busy={busy}
                                sent={sentAnswers?.some(
                                    (answer) =>
                                        answer.id === block.id &&
                                        answer.value === answers.find((candidate) => candidate.id === block.id)?.value,
                                )}
                                onSubmitAnswers={onSubmitAnswers}
                                pendingAnswerCount={pendingAnswerCount}
                            />
                        ))}
                    </div>
                </section>
            )}
            {errorMounts.map(({ question: block, target }, index) =>
                createPortal(
                    <p className="rw-question-error" role="note">
                        Plan Question: {block.error}
                    </p>,
                    target,
                    String(index),
                ),
            )}
        </>
    );
}

interface QuestionFormProps {
    block: PlanQuestionBlock;
    value?: boolean | string;
    onAnswer: PlanQuestionBlocksProps["onAnswer"];
    busy?: boolean;
    sent?: boolean;
    onSubmitAnswers?: PlanQuestionBlocksProps["onSubmitAnswers"];
    pendingAnswerCount: number;
}

function QuestionForm({ block, value, onAnswer, busy, sent, onSubmitAnswers, pendingAnswerCount }: QuestionFormProps) {
    const fieldId = useId();
    const question = block.question!;
    const id = block.id!;
    const choices =
        question.type === "yes_no"
            ? [
                  { value: true, label: "Yes" },
                  { value: false, label: "No" },
              ]
            : question.type === "multiple_choice"
              ? question.choices
              : [];
    const [otherSelected, setOtherSelected] = useState(false);
    const isOther =
        question.type === "multiple_choice" &&
        (otherSelected || (typeof value === "string" && !question.choices.some((choice) => choice.value === value)));
    return (
        <div className="rw-question-card" onPointerDown={(event) => event.stopPropagation()}>
            <fieldset className="rw-question-field">
                <legend>{question.prompt}</legend>
                {question.type === "text" ? (
                    <>
                        {question.default !== undefined && (
                            <p className="rw-question-help">Recommended: {question.default}</p>
                        )}
                        <textarea
                            aria-label={question.prompt}
                            placeholder={question.placeholder}
                            value={typeof value === "string" ? value : ""}
                            onChange={(event) => onAnswer(id, event.target.value)}
                        />
                    </>
                ) : (
                    <div className="rw-question-options">
                        {choices.map((choice) => (
                            <label className="rw-question-option" key={String(choice.value)}>
                                <input
                                    type="radio"
                                    name={`plan-question-${fieldId}`}
                                    checked={!isOther && value === choice.value}
                                    onChange={() => {
                                        setOtherSelected(false);
                                        onAnswer(id, choice.value);
                                    }}
                                />
                                <span>
                                    {choice.label || String(choice.value)}
                                    {question.default === choice.value && (
                                        <span className="rw-question-rec"> — Recommended</span>
                                    )}
                                </span>
                            </label>
                        ))}
                        {question.type === "multiple_choice" && (
                            <label className="rw-question-option">
                                <input
                                    type="radio"
                                    name={`plan-question-${fieldId}`}
                                    checked={isOther}
                                    onChange={() => {
                                        setOtherSelected(true);
                                        onAnswer(id, "");
                                    }}
                                />
                                <span>Other</span>
                            </label>
                        )}
                    </div>
                )}
                {question.type === "multiple_choice" && isOther && (
                    <textarea
                        className="rw-plan-question-other"
                        placeholder="Enter your answer"
                        aria-label={`Other answer: ${question.prompt}`}
                        value={typeof value === "string" && isOther ? value : ""}
                        onChange={(event) => onAnswer(id, event.target.value)}
                    />
                )}
            </fieldset>
            {sent ? (
                <p className="rw-question-help" role="status">
                    Answer sent
                </p>
            ) : onSubmitAnswers && value !== undefined && (typeof value !== "string" || value.trim()) ? (
                <RunWieldButton disabled={busy} onClick={onSubmitAnswers}>
                    {pendingAnswerCount === 1 ? "Submit Answer" : `Submit ${pendingAnswerCount} Answers`}
                </RunWieldButton>
            ) : null}
        </div>
    );
}
