export interface PlanQuestionAnswer {
    id: string;
    value: string | boolean;
}

interface QuestionChoice {
    value: string;
    label: string;
}

interface QuestionFields {
    id: string;
    prompt: string;
}

type PlanQuestion = QuestionFields &
    (
        | { type: "yes_no"; default?: boolean }
        | { type: "text"; default?: string; placeholder?: string }
        | { type: "multiple_choice"; choices: QuestionChoice[]; default?: string }
    );

export interface PlanQuestionBlock {
    start: number;
    end: number;
    id?: string;
    question?: PlanQuestion;
    error?: string;
}

interface QuestionInput {
    id?: string;
    prompt?: string;
    type?: string;
    default?: boolean | string;
    placeholder?: string;
    choices?: QuestionChoice[];
}

function readQuestion(input: QuestionInput | null): PlanQuestion | undefined {
    if (
        !input ||
        typeof input.id !== "string" ||
        !input.id.trim() ||
        typeof input.prompt !== "string" ||
        !input.prompt.trim()
    )
        return undefined;
    const fields = { id: input.id, prompt: input.prompt };
    if (input.type === "yes_no" && (input.default === undefined || typeof input.default === "boolean")) {
        return { ...fields, type: input.type, default: input.default };
    }
    if (input.default !== undefined && typeof input.default !== "string") return undefined;
    if (input.type === "text") {
        return {
            ...fields,
            type: input.type,
            default: input.default,
            placeholder: typeof input.placeholder === "string" ? input.placeholder : undefined,
        };
    }
    if (
        input.type !== "multiple_choice" ||
        !Array.isArray(input.choices) ||
        input.choices.length < 2 ||
        input.choices.some(
            (choice) =>
                !choice ||
                typeof choice.value !== "string" ||
                !choice.value.trim() ||
                typeof choice.label !== "string" ||
                !choice.label.trim(),
        )
    )
        return undefined;
    const values = new Set(input.choices.map((choice) => choice.value));
    if (values.size !== input.choices.length || (input.default !== undefined && !values.has(input.default)))
        return undefined;
    return {
        ...fields,
        type: input.type,
        choices: input.choices,
        default: input.default,
    };
}

export function parsePlanQuestions(markdown: string): PlanQuestionBlock[] {
    const blocks: PlanQuestionBlock[] = [];
    const ids = new Set<string>();
    const fences = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/gm;
    for (let match = fences.exec(markdown); match; match = fences.exec(markdown)) {
        const [header, marker, language] = match;
        const close = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*\\r?$`, "gm");
        close.lastIndex = fences.lastIndex;
        const ending = close.exec(markdown);
        if (!ending) break;
        fences.lastIndex = close.lastIndex;
        if (language.trim() !== "wld-question") continue;
        const range = {
            start: match.index,
            end: ending.index + ending[0].trimEnd().length,
        };
        try {
            const input: QuestionInput | null = JSON.parse(markdown.slice(match.index + header.length, ending.index));
            const question = readQuestion(input);
            if (!question) {
                blocks.push({
                    ...range,
                    error:
                        typeof input?.id !== "string" || !input.id.trim()
                            ? "Question needs an id."
                            : "The question must specify a valid id, prompt, type, and answer options.",
                });
            } else if (ids.has(question.id)) {
                blocks.push({
                    ...range,
                    id: question.id,
                    error: "Duplicate question ID.",
                });
            } else {
                ids.add(question.id);
                blocks.push({ ...range, id: question.id, question });
            }
        } catch {
            blocks.push({ ...range, error: "The question must contain valid JSON." });
        }
    }
    return blocks;
}

function answerText(question: PlanQuestion, value: PlanQuestionAnswer["value"] | undefined) {
    if (question.type === "yes_no") return typeof value === "boolean" ? (value ? "Yes" : "No") : undefined;
    if (typeof value !== "string" || !value.trim()) return undefined;
    return question.type === "multiple_choice"
        ? (question.choices.find((choice) => choice.value === value)?.label ?? value.trim())
        : value.trim();
}

export function formatPlanQuestionAnswers(
    blocks: readonly PlanQuestionBlock[],
    answers: readonly PlanQuestionAnswer[],
) {
    const byId = new Map(answers.map(({ id, value }) => [id, value]));
    const lines = blocks.flatMap(({ question }) => {
        if (!question) return [];
        const answer = answerText(question, byId.get(question.id));
        return answer ? [`- ${question.id}: ${question.prompt} — ${answer}`] : [];
    });
    return lines.length ? ["### Question answers", "", ...lines].join("\n") : "";
}

export function settlePlanQuestions(markdown: string, answers: readonly PlanQuestionAnswer[]): string {
    const byId = new Map(answers.map(({ id, value }) => [id, value]));
    let settled = markdown;
    for (const { start, end, question } of parsePlanQuestions(markdown).reverse()) {
        if (!question) continue;
        const answer = answerText(question, byId.get(question.id));
        const recommended = answerText(question, question.default);
        const chosen = answer
            ? `${answer} (answered in review)`
            : recommended
              ? `${recommended} (recommended; not answered in review)`
              : "Not answered. Engineer decides.";
        settled = settled.slice(0, start) + `**${question.prompt}**\n\n${chosen}` + settled.slice(end);
    }
    return settled;
}
