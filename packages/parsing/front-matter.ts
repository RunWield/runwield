import { load } from "js-yaml";

export type FrontMatterValue =
    null | boolean | number | string | Date | readonly FrontMatterValue[] | FrontMatterRecord;
export interface FrontMatterRecord {
    [key: string]: FrontMatterValue | undefined;
}
export interface FrontMatter<T> {
    attrs: T;
    body: string;
    frontMatter: string;
}

// Preserve the existing Markdown delimiter grammar, including BOM, CRLF and explicit format labels.
function pattern(header: string, footer: string): RegExp {
    return new RegExp(
        `^\\ufeff?(?:${header})\\s*\\r?\\n\\s*(?:(?<frontMatter>.+?)\\s*\\r?\\n)?(?:${footer})\\s*(?:\\r?\\n(?<body>.+))?$`,
        "is",
    );
}
const yamlHeader = "---yaml|= yaml =|---";
const yamlFooter = "= yaml =|---";
const yaml = pattern(yamlHeader, yamlFooter);
const yamlHeaderLine = new RegExp(`^\\ufeff?(?:${yamlHeader})[^\\S\\r\\n]*\\r?$`, "i");
const yamlFooterLine = new RegExp(`^(?:${yamlFooter})[^\\S\\r\\n]*\\r?$`, "i");
const formats = [
    yaml,
    pattern("---toml|\\+\\+\\+|= toml =", "---|\\+\\+\\+|= toml ="),
    pattern("---json|= json =", "---|= json ="),
];

export function test(text: string): boolean {
    return formats.some((format) => format.test(text));
}

/** Split at the closing delimiter without attributing any body whitespace to the YAML. */
export function splitYamlFrontMatter(text: string) {
    const headerEnd = text.indexOf("\n");
    if (headerEnd < 0 || !yamlHeaderLine.test(text.slice(0, headerEnd))) return null;
    let start = headerEnd + 1;
    while (start < text.length) {
        const newline = text.indexOf("\n", start);
        const end = newline < 0 ? text.length : newline;
        if (yamlFooterLine.test(text.slice(start, end))) {
            const bodyStart = newline < 0 ? end : end + 1;
            return { frontMatterBlock: text.slice(0, bodyStart), body: text.slice(bodyStart) };
        }
        if (newline < 0) break;
        start = newline + 1;
    }
    return null;
}

export function extractYaml<T = FrontMatterRecord>(text: string): FrontMatter<T> {
    const groups = yaml.exec(text)?.groups;
    if (!groups) throw new TypeError("Unexpected end of input");
    const { frontMatter = "", body = "" } = groups;
    return { frontMatter, body, attrs: (frontMatter ? load(frontMatter) : {}) as T };
}
