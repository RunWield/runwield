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

// XML 1.0 permits these character ranges in both source text and references.
const invalidXmlCharacter = new RegExp(String.raw`[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]`, "u");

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
    const attribute = /\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/gy;
    let cursor = 0;
    while (cursor < text.length) {
        const match = attribute.exec(text);
        if (!match || attributes.has(match[1])) throw new Error("Invalid XML attributes.");
        attributes.set(match[1], decode(match[2] ?? match[3]));
        cursor = attribute.lastIndex;
    }
    return attributes;
}

function parseJUnit(xml: string): JUnitTestCase[] {
    if (invalidXmlCharacter.test(xml)) throw new Error("Invalid character in XML.");
    // Keep XML syntax here. In particular, markup in a failure message or log is not a test case.
    const token =
        /<!--[^]*?-->|<\?[^]*?\?>|<!\[CDATA\[[^]*?\]\]>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:[^<>'"]|"[^"<]*"|'[^'<]*')*)>|([^<]+)/gy;
    const cases: JUnitTestCase[] = [];
    const stack: Element[] = [];
    let root = false;
    let cursor = 0;
    while (cursor < xml.length) {
        const match = token.exec(xml);
        if (!match) throw new Error("Invalid XML markup.");
        cursor = token.lastIndex;
        const [raw, closing, opening, attributes, text] = match;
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
            const values = readAttributes((selfClosing ? attributes.slice(0, -1) : attributes).trimEnd());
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
            if (!parent && text.trim()) throw new Error("Unexpected text outside JUnit root.");
            if (text.includes("]]>")) throw new Error("Unexpected ]]> in XML text.");
            decode(text);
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
            const cases = parseJUnit(await readFile(path, "utf8"));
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
