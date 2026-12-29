// Adapt the pinned review dependencies to the Desktop browser and its security policy.
export function desktopSemanticSource(id: string, code: string): string | undefined {
    const path = id.replaceAll("\\", "/");
    if (/\/node_modules\/@pierre\/diffs\/dist\/utils\/(?:createUnsafeCSSStyleNode|hostTheme)\.js$/.test(path)) {
        return replace(code, 'const node = document.createElement("style");',
            'const node = document.createElement("style");\n\tnode.nonce = document.getElementById("runwield-style-nonce")?.nonce ?? "";', path);
    }
    if (path.endsWith("/review-editor/semDiff/createSemDiffWorker.ts")) {
        return replace(code, "./semDiffWorker.ts?worker&inline", "./semDiffWorker.ts?worker", path);
    }
    if (path.endsWith("/node_modules/@plannotator/sem-jiff/dist/runtime.js")) {
        return replace(code, /export async function resolveInNode\(file\) \{[\s\S]+?\n\}/,
            "export async function resolveInNode(file) { throw new Error(`Missing local grammar: ${file}`); }", path);
    }
    if (path.endsWith("/node_modules/web-tree-sitter/web-tree-sitter.js")) {
        const withoutFileReads = replace(code, /\} else if \(globalThis\.process\?\.versions\.node\) \{\s+const fs2 = await import\("fs\/promises"\);\s+binary2 = await fs2\.readFile\(input\);/, "", path);
        const withoutRequire = replace(withoutFileReads, /var ENVIRONMENT_IS_NODE = [^;]+;\s+if \(ENVIRONMENT_IS_NODE\) \{\s+const \{ createRequire \} = await import\("module"\);\s+var require = createRequire\(import\.meta\.url\);\s+\}/,
            "var ENVIRONMENT_IS_NODE = false;", path);
        return replace(withoutRequire, /if \(ENVIRONMENT_IS_NODE\) \{\s+var fs = require\("fs"\);[\s\S]+?\} else if \(ENVIRONMENT_IS_WEB \|\| ENVIRONMENT_IS_WORKER\)/,
            "if (ENVIRONMENT_IS_WEB || ENVIRONMENT_IS_WORKER)", path);
    }
}

function replace(code: string, pattern: string | RegExp, replacement: string, path: string) {
    const match = typeof pattern === "string" ? code.includes(pattern) : pattern.test(code);
    if (!match) throw new Error(`The pinned semantic worker source changed: ${path}`);
    return code.replace(pattern, replacement);
}
