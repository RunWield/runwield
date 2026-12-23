import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export interface JUnitTestCase {
    name: string;
    className: string;
    status: "passed" | "failed" | "skipped";
}

interface JUnitResults {
    testCases: JUnitTestCase[];
    errors: string[];
    filesRead: number;
    staleFiles: number;
}

interface Element {
    name: string;
    testCase?: JUnitTestCase;
}

const entities = new Map([
    ["amp", "&"],
    ["lt", "<"],
    ["gt", ">"],
    ["quot", '"'],
    ["apos", "'"],
]);

// XML 1.0 defines its own name and whitespace classes. JavaScript's \w and \s do not match them.
const nameStart = String.raw`:A-Z_a-z\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u02ff\u0370-\u037d\u037f-\u1fff\u200c-\u200d\u2070-\u218f\u2c00-\u2fef\u3001-\ud7ff\uf900-\ufdcf\ufdf0-\ufffd\u{10000}-\u{effff}`;
const xmlName = String.raw`[${nameStart}][${nameStart}.0-9\u00b7\u0300-\u036f\u203f-\u2040-]*`;
const xmlSpace = String.raw`[ \t\n\r]`;
const xmlEquals = `${xmlSpace}*=${xmlSpace}*`;
const invalidXmlCharacter = new RegExp(String.raw`[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]`, "u");
const xmlDeclaration = new RegExp(
    String.raw`^<\?xml${xmlSpace}+version${xmlEquals}(["'])1\.0\1` +
        String.raw`(?:${xmlSpace}+encoding${xmlEquals}(["'])[A-Za-z][A-Za-z0-9._-]*\2)?` +
        String.raw`(?:${xmlSpace}+standalone${xmlEquals}(["'])(?:yes|no)\3)?${xmlSpace}*\?>$`,
);
const xmlAttribute = new RegExp(String.raw`${xmlSpace}+(?:(${xmlName})${xmlEquals}(?:"([^"<]*)"|'([^'<]*)')|$)`, "uy");
// Consume every token in order so log text and CDATA cannot be mistaken for test cases.
const xmlToken = new RegExp(
    String.raw`<!--[^]*?-->|<!\[CDATA\[[^]*?\]\]>|<\?(${xmlName})(?:${xmlSpace}[^]*?)?\?>` +
        String.raw`|</(${xmlName})${xmlSpace}*>|<(${xmlName})(?=${xmlSpace}|[/>])((?:[^<>'"]|"[^"<]*"|'[^'<]*')*)>|([^<]+)`,
    "uy",
);

function decode(value: string): string {
    return value.replace(/&(?:([a-z]+|#[0-9]+|#x[0-9a-fA-F]+);)?/g, (_, reference?: string) => {
        if (!reference) throw new Error("Incomplete XML entity.");
        const predefined = entities.get(reference);
        if (predefined !== undefined) return predefined;
        if (reference.startsWith("#")) {
            const hex = reference.startsWith("#x");
            const code = Number.parseInt(reference.slice(hex ? 2 : 1), hex ? 16 : 10);
            if (code <= 0x10ffff) {
                const character = String.fromCodePoint(code);
                if (!invalidXmlCharacter.test(character)) return character;
            }
        }
        throw new Error(`Invalid XML entity: &${reference};`);
    });
}

function readAttributes(text: string): Map<string, string> {
    const attributes = new Map<string, string>();
    xmlAttribute.lastIndex = 0;
    while (xmlAttribute.lastIndex < text.length) {
        const match = xmlAttribute.exec(text);
        if (!match) throw new Error("Invalid XML attributes.");
        const [, name, doubleQuoted, singleQuoted] = match;
        if (name === undefined) break;
        if (attributes.has(name)) throw new Error(`Duplicate XML attribute: ${name}.`);
        attributes.set(name, decode((doubleQuoted ?? singleQuoted).replace(/\r\n|[\t\n\r]/g, " ")));
    }
    return attributes;
}

function parseJUnit(xml: string): JUnitTestCase[] {
    if (invalidXmlCharacter.test(xml)) throw new Error("Invalid character in XML.");
    const cases: JUnitTestCase[] = [];
    const stack: Element[] = [];
    let root = false;
    xmlToken.lastIndex = 0;
    while (xmlToken.lastIndex < xml.length) {
        const match = xmlToken.exec(xml);
        if (!match) throw new Error("Invalid or unsupported XML markup.");
        const [raw, instruction, closing, opening, attributes, text] = match;
        const parent = stack.at(-1);
        if (closing) {
            if (stack.pop()?.name !== closing) throw new Error(`Unexpected XML closing tag: ${closing}.`);
        } else if (opening) {
            if (!parent) {
                if (root || (opening !== "testsuite" && opening !== "testsuites")) {
                    throw new Error("Expected one JUnit testsuite or testsuites root.");
                }
                root = true;
            }
            const selfClosing = attributes.endsWith("/");
            const values = readAttributes(selfClosing ? attributes.slice(0, -1) : attributes);
            const element: Element = { name: opening };
            if (opening === "testcase") {
                const name = values.get("name");
                if (name === undefined) throw new Error("JUnit testcase has no name.");
                element.testCase = { name, className: values.get("classname") ?? "", status: "passed" };
                cases.push(element.testCase);
            }
            if (parent?.testCase) {
                if (opening === "failure" || opening === "error") parent.testCase.status = "failed";
                else if (opening === "skipped" && parent.testCase.status === "passed")
                    parent.testCase.status = "skipped";
            }
            if (!selfClosing) stack.push(element);
        } else if (text !== undefined) {
            if (!parent && /[^ \t\n\r]/.test(text)) throw new Error("Unexpected text outside JUnit root.");
            if (text.includes("]]>")) throw new Error("Unexpected ]]> in XML text.");
            decode(text);
        } else if (
            instruction?.toLowerCase() === "xml" &&
            (xmlToken.lastIndex !== raw.length || !xmlDeclaration.test(raw))
        ) {
            throw new Error("Invalid or unsupported XML declaration.");
        } else if (raw.startsWith("<!--")) {
            const content = raw.slice(4, -3);
            if (content.includes("--") || content.endsWith("-")) throw new Error("Invalid XML comment.");
        } else if (!parent && raw.startsWith("<![CDATA[")) {
            throw new Error("Unexpected CDATA outside JUnit root.");
        }
    }
    if (!root || stack.length) throw new Error("Incomplete JUnit XML.");
    return cases;
}

/** Read JUnit files and report unreadable or invalid files without losing other results. */
export async function readJUnitResults(paths: readonly string[], runStartedAt = -Infinity): Promise<JUnitResults> {
    const results: JUnitResults = { testCases: [], errors: [], filesRead: 0, staleFiles: 0 };
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    async function readPath(path: string): Promise<void> {
        try {
            const info = await stat(path);
            if (info.isDirectory()) {
                const entries = await readdir(path, { withFileTypes: true });
                for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
                    if (entry.isDirectory() || (entry.isFile() && /\.xml$/i.test(entry.name))) {
                        await readPath(join(path, entry.name));
                    }
                }
                return;
            }
            if (!info.isFile()) throw new Error("Expected a regular file or directory.");
            if (info.mtimeMs <= runStartedAt) {
                results.staleFiles++;
                return;
            }
            const cases = parseJUnit(utf8.decode(await readFile(path)));
            for (const testCase of cases) results.testCases.push(testCase);
            results.filesRead++;
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
            results.errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    for (const path of paths) await readPath(path);
    return results;
}
