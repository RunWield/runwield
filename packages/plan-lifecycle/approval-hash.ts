import { createHash } from "node:crypto";
import { Lexer, type MarkedToken, type Token } from "marked";

type Markdown = string | number | boolean | null | Markdown[];

export function normalizeTokens(tokens: Token[]): Markdown[] {
    const normalized: Markdown[] = [];
    for (const token of tokens) {
        const part = normalizeToken(token as MarkedToken);
        if (part === null) continue;
        const previous = normalized.at(-1);
        if (typeof part === "string" && typeof previous === "string") {
            normalized[normalized.length - 1] = previous + part;
        } else {
            normalized.push(part);
        }
    }
    return normalized;
}

function normalizeParagraph(tokens: Token[]): Markdown[] {
    const parts = normalizeTokens(tokens);
    const first = parts[0];
    if (typeof first === "string") parts[0] = first.replace(/^ +/, "");
    const last = parts.at(-1);
    if (typeof last === "string") parts[parts.length - 1] = last.replace(/ +$/, "");
    return ["paragraph", parts];
}

function normalizeToken(token: MarkedToken): Markdown {
    switch (token.type) {
        case "space":
        case "def":
            return null;
        case "paragraph":
            return normalizeParagraph(token.tokens);
        case "blockquote":
        case "strong":
        case "em":
        case "del":
            return [token.type, normalizeTokens(token.tokens)];
        case "heading":
            return [token.type, token.depth, normalizeTokens(token.tokens)];
        case "list":
            return [token.type, token.ordered, token.start, normalizeTokens(token.items)];
        case "list_item":
            return [token.type, normalizeTokens(token.tokens)];
        case "checkbox":
            return [token.type, token.checked];
        case "table":
            return [
                token.type,
                token.header.map((cell) => normalizeTokens(cell.tokens)),
                token.rows.map((row) => row.map((cell) => normalizeTokens(cell.tokens))),
            ];
        case "link":
        case "image":
            return [token.type, token.href, token.title ?? null, normalizeTokens(token.tokens)];
        case "code":
            return [token.type, token.lang ?? "", token.text];
        case "codespan":
        case "html":
            return [token.type, token.text];
        case "text":
            if (token.tokens) return normalizeParagraph(token.tokens);
            return token.escaped ? ["raw_text", token.text] : token.text.replace(/[ \t\n]+/g, " ");
        case "escape":
            return token.text;
        case "br":
        case "hr":
            return [token.type];
    }
}

export function approvalHash(body: string): string {
    const tokens = Lexer.lex(body, { gfm: true });
    return createHash("sha256")
        .update(JSON.stringify(normalizeTokens(tokens)))
        .digest("hex");
}
