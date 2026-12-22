import { readFile } from "node:fs/promises";
import { dirname, posix, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { listCiFiles } from "./ci-files.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dependencies = new Map([
    ["plan-lifecycle", new Set<string>()],
    ["projects", new Set(["resources"])],
    ["plan-store", new Set(["resources", "projects", "plan-lifecycle"])],
]);

// Browser code needs the status constants without the main entry's Node and Markdown imports.
const publicSubpaths = new Set(["@runwield/plan-lifecycle/status"]);

interface Violation {
    file: string;
    line: number;
    message: string;
}

function checkImport(file: string, specifier: string) {
    const local = specifier.startsWith(".");
    const target = local ? posix.join(posix.dirname(file), specifier) : specifier;
    const match = /^(?:@runwield|packages)\/([^/]+)(\/.*)?$/.exec(target);
    if (!match) return;
    const [, name, subpath] = match;
    const owner = /^packages\/([^/]+)\//.exec(file)?.[1];
    if (name === "plans" || name === "project-runtime")
        return `Removed package ${name}. Use the public Project or Plan Store API.`;
    if (name === owner && local) return;
    if (dependencies.has(name) && (local || subpath) && !publicSubpaths.has(specifier))
        return `Import @runwield/${name} through its public entry point.`;
    const allowed = owner && dependencies.get(owner);
    if (allowed && !allowed.has(name)) return `${owner} must not depend on ${name}.`;
}

export function inspectPlanStoreImports(file: string, source: string) {
    const violations: Violation[] = [];
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
        let path;
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) path = node.moduleSpecifier;
        if (
            ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        )
            path = node.arguments[0];
        if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) path = node.argument.literal;
        if (path && ts.isStringLiteralLike(path)) {
            const message = checkImport(file, path.text);
            if (message)
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(path.getStart(parsed)).line + 1,
                    message,
                });
        }
        ts.forEachChild(node, visit);
    }
    visit(parsed);
    return violations;
}

export async function checkPlanStoreProductionBoundary() {
    const violations: Violation[] = [];
    for (const file of await listCiFiles(root)) {
        if (!/^(?:packages|apps)\//.test(file) || !/\.(?:[cm]?[jt]sx?|astro)$/.test(file)) continue;
        const bytes = await readFile(resolve(root, file), "utf8");
        const source = file.endsWith(".astro")
            ? "\n" + (bytes.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "")
            : bytes;
        violations.push(...inspectPlanStoreImports(file, source));
    }
    return violations;
}

if (import.meta.main) {
    const violations = await checkPlanStoreProductionBoundary();
    for (const violation of violations) console.error(`${violation.file}:${violation.line}: ${violation.message}`);
    console.log(`Plan store boundary violations: ${violations.length}`);
    process.exitCode = violations.length ? 1 : 0;
}
