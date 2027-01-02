import { Lexer, Tokenizer, type Token } from "marked";
import { planTitle } from "./adapter.ts";

function withoutFrontMatter(body: string): string {
    return body.replace(/^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/, "");
}

export function workRecordTitle(body: string, name: string): string {
    return planTitle(withoutFrontMatter(body), name);
}

// Marked counts CRLF as one character. Keep the line endings from the saved Markdown.
function sourceOffset(markdown: string, offset: number): number {
    for (const { index } of markdown.matchAll(/\r\n/g)) {
        if (index >= offset) break;
        offset++;
    }
    return offset;
}

export function workRecordSummary(body: string): string {
    const markdown = withoutFrontMatter(body);
    const normalized = markdown.replace(/\r\n?/g, "\n");
    const tokenizer = new Tokenizer();
    const headingsByToken = new Map<Token, { start: number; end: number; label: string }>();
    // Marked can consume source without emitting a token, such as a repeated link definition.
    for (const method of ["heading", "lheading"] as const) {
        const tokenize = tokenizer[method].bind(tokenizer);
        tokenizer[method] = (src) => {
            const token = tokenize(src);
            if (token?.depth === 2) {
                const start = normalized.length - src.length;
                headingsByToken.set(token, {
                    start,
                    end: start + token.raw.length,
                    label: token.text.trim().toLowerCase(),
                });
            }
            return token;
        };
    }
    const headings = Lexer.lex(normalized, { gfm: true, tokenizer }).flatMap((token) => {
        const heading = headingsByToken.get(token);
        return heading ? [heading] : [];
    });
    for (const label of ["summary", "result"]) {
        const index = headings.findIndex((heading) => heading.label === label);
        if (index < 0) continue;
        const heading = headings[index]!;
        const next = headings[index + 1];
        return markdown.slice(sourceOffset(markdown, heading.end), next && sourceOffset(markdown, next.start)).trim();
    }
    return markdown
        .trimStart()
        .replace(/^#[ \t]+[^\n]*(?:\n|$)/, "")
        .trim();
}
