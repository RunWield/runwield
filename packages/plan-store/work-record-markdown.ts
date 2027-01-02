import { planTitle } from "./adapter.ts";

function withoutFrontMatter(body: string): string {
    return body.replace(/^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/, "");
}

export function workRecordTitle(body: string, name: string): string {
    return planTitle(withoutFrontMatter(body), name);
}

export function workRecordSummary(body: string): string {
    const markdown = withoutFrontMatter(body);
    const headings = [...markdown.matchAll(/^##[ \t]+(.+)$/gm)];
    for (const label of ["summary", "result"]) {
        const index = headings.findIndex((heading) => heading[1]!.trim().toLowerCase() === label);
        if (index < 0) continue;
        const heading = headings[index]!;
        return markdown.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim();
    }
    return markdown
        .trimStart()
        .replace(/^#[ \t]+[^\n]*(?:\n|$)/, "")
        .trim();
}
