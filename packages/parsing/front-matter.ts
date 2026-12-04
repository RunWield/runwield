import jsYaml, { DEFAULT_SCHEMA, load, Type } from "js-yaml";
import { isAlias, isMap, isScalar, parseDocument, visit } from "yaml";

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

class PrecisionSensitiveScalar {
    constructor(
        readonly tag: string,
        readonly source: string,
    ) {}

    toString(): string {
        return this.source;
    }
}

// js-yaml exposes its resolvers so custom schemas can keep the same YAML syntax.
const types: { int: Type; float: Type; timestamp: Type } = Reflect.get(jsYaml, "types");
const comparisonSchema = DEFAULT_SCHEMA.extend({
    implicit: [
        new Type("tag:yaml.org,2002:int", {
            kind: "scalar",
            resolve: types.int.resolve,
            construct(source: string) {
                const value = Number(types.int.construct(source));
                return Number.isSafeInteger(value) ? value : new PrecisionSensitiveScalar("int", source);
            },
        }),
        new Type("tag:yaml.org,2002:float", {
            kind: "scalar",
            resolve: types.float.resolve,
            construct: (source: string) => new PrecisionSensitiveScalar("float", source),
        }),
        new Type("tag:yaml.org,2002:timestamp", {
            kind: "scalar",
            resolve: types.timestamp.resolve,
            construct: (source: string) => new PrecisionSensitiveScalar("timestamp", source),
        }),
    ],
});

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

function yamlBounds(text: string) {
    const headerEnd = text.indexOf("\n");
    if (headerEnd < 0 || !yamlHeaderLine.test(text.slice(0, headerEnd))) return null;
    let start = headerEnd + 1;
    while (start < text.length) {
        const newline = text.indexOf("\n", start);
        const end = newline < 0 ? text.length : newline;
        if (yamlFooterLine.test(text.slice(start, end))) {
            const bodyStart = newline < 0 ? end : end + 1;
            return { yamlStart: headerEnd + 1, yamlEnd: start, bodyStart };
        }
        if (newline < 0) break;
        start = newline + 1;
    }
    return null;
}

/** Split at the closing delimiter without attributing any body whitespace to the YAML. */
export function splitYamlFrontMatter(text: string) {
    const bounds = yamlBounds(text);
    if (!bounds) return null;
    return { frontMatterBlock: text.slice(0, bounds.bodyStart), body: text.slice(bounds.bodyStart) };
}

export function extractYaml<T = FrontMatterRecord>(text: string): FrontMatter<T> {
    const groups = yaml.exec(text)?.groups;
    if (!groups) throw new TypeError("Unexpected end of input");
    const { frontMatter = "", body = "" } = groups;
    return { frontMatter, body, attrs: (frontMatter ? load(frontMatter) : {}) as T };
}

function isComparableMapping(source: string): boolean {
    // The syntax tree retains properties that js-yaml discards when constructing a JS record.
    const document = parseDocument(source, { schema: "failsafe" });
    if (
        document.errors.length ||
        document.warnings.length ||
        !isMap(document.contents) ||
        document.directives?.docStart ||
        document.directives?.docEnd
    )
        return false;

    let comparable = true;
    const decline = () => {
        comparable = false;
        return visit.BREAK;
    };
    visit(document, {
        Node(_role, node) {
            if (isAlias(node) || node.tag !== undefined || node.anchor !== undefined) return decline();
        },
        Pair(_role, { key }) {
            if (
                !isScalar(key) ||
                typeof key.value !== "string" ||
                (key.type === "PLAIN" && (key.value === "<<" || typeof load(key.value) !== "string"))
            )
                return decline();
        },
    });
    return comparable;
}

/** Read exact YAML bytes and decline constructs that would lose information in a JS record. */
export function extractComparableYaml(text: string) {
    const bounds = yamlBounds(text);
    if (!bounds) return;
    const frontMatter = text.slice(bounds.yamlStart, bounds.yamlEnd);
    if (!isComparableMapping(frontMatter)) return;
    return {
        attrs: load(frontMatter, { schema: comparisonSchema }) as ComparableFrontMatter,
        body: text.slice(bounds.bodyStart),
    };
}

type ComparableValue = FrontMatterValue | PrecisionSensitiveScalar | readonly ComparableValue[] | ComparableFrontMatter;
interface ComparableFrontMatter {
    [key: string]: ComparableValue | undefined;
}
