import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { convertToTsx, ExtractedScriptType, type Range as AstroRange } from "@astrojs/astro2tsx";
import ts from "typescript";

type ExportTarget = string | null | ExportTarget[] | ExportMap;
interface ExportMap {
    [key: string]: ExportTarget;
}

interface PackageManifest {
    name: string;
    exports?: ExportTarget;
    main?: string;
    module?: string;
    types?: string;
    wld?: { metricsExporter?: { entry: string } };
}

interface PackageBoundary {
    name: string;
    directory: string;
    entries: Map<string, string[]>;
    pluginEntry?: string;
}

interface PackageDiagnostic {
    file: string;
    line: number;
    message: string;
}

interface ModuleResolver {
    options: ts.CompilerOptions;
    cache: ts.ModuleResolutionCache;
    typeReferenceCache: ts.TypeReferenceDirectiveResolutionCache;
}

interface SourcePiece {
    text: string;
    offset: number;
}

interface ModuleReference {
    specifier: string;
    offset: number;
    reexport: boolean;
    typeOnly?: boolean;
    typeDirective?: ts.FileReference;
    deferredImport?: boolean;
    browser?: boolean;
}

interface ResolvedImport {
    named?: PackageBoundary;
    entries: string[];
    direct?: string;
    actual?: string;
}

interface ModuleDependency {
    importer: string;
    target: string;
    line: number;
    typeOnly?: boolean;
    browser?: boolean;
}

// Add each package here once its code and tests can run without importing root src/.
const INDEPENDENT_PACKAGES = new Set([
    "@runwield/connect",
    "@runwield/tools",
    "@runwield/agents",
    "@runwield/projects",
    "@runwield/project-runtime",
    "@runwield/plans",
    "@runwield/pi-ai",
    "@runwield/bundled-assets",
    "@runwield/parsing",
    "@runwield/resources",
    "@runwield/session-files",
    "@runwield/session-runtime",
    "@runwield/workflow",
    "@runwield/workflow-presentation",
    "@runwield/plan-document-format",
    "@runwield/plan-storage-format",
    "@runwield/workflow-metrics-journal",
    "@runwield/workflow-publication-format",
    "@runwield/langfuse-exporter",
]);

// Keep the lookup path so the boundary check can inspect it as well as the real path.
const TYPE_REFERENCE_HOST: ts.ModuleResolutionHost = { ...ts.sys, realpath: undefined };

const EXTRACTED_DOMAIN_PACKAGES = new Set([
    "@runwield/acp",
    "@runwield/tools",
    "@runwield/agents",
    "@runwield/projects",
    "@runwield/project-runtime",
    "@runwield/pi-ai",
    "@runwield/plans",
    "@runwield/plan-document-format",
    "@runwield/plan-storage-format",
    "@runwield/session-runtime",
    "@runwield/workflow",
    "@runwield/workflow-metrics-journal",
    "@runwield/workflow-publication-format",
]);

export const PACKAGE_SOURCE_PATTERN = /\.(?:[cm]?[jt]sx?|astro|html)$/;

function asExportTargets(target: ExportTarget): string[] {
    if (target === null) return [];
    if (typeof target === "string") return target.startsWith("./") ? [target] : [];
    return Object.values(target).flatMap(asExportTargets);
}

function packageEntries(manifest: PackageManifest): Map<string, string[]> {
    const exports = manifest.exports;
    if (exports === undefined) {
        const targets = [manifest.main, manifest.module, manifest.types].flatMap((field) =>
            field ? [field.startsWith("./") ? field : `./${field}`] : [],
        );
        return new Map([[".", targets]]);
    }
    if (exports && typeof exports !== "string" && !Array.isArray(exports)) {
        const entries = Object.entries(exports).filter(([key]) => key === "." || key.startsWith("./"));
        if (entries.length) return new Map(entries.map(([key, target]) => [key, asExportTargets(target)]));
    }
    return new Map([[".", asExportTargets(exports)]]);
}

function wildcardMatch(pattern: string, value: string): string | undefined {
    const wildcard = pattern.indexOf("*");
    if (wildcard === -1) return undefined;
    const prefix = pattern.slice(0, wildcard);
    const suffix = pattern.slice(wildcard + 1);
    if (!value.startsWith(prefix) || !value.endsWith(suffix) || value.length <= prefix.length + suffix.length) return;
    return value.slice(prefix.length, value.length - suffix.length);
}

function entryForSubpath(boundary: PackageBoundary, subpath: string): string[] {
    const exact = boundary.entries.get(subpath);
    if (exact) return exact;
    const pattern = [...boundary.entries.keys()]
        .filter((entry) => wildcardMatch(entry, subpath) !== undefined)
        .sort((left, right) => right.indexOf("*") - left.indexOf("*") || right.length - left.length)[0];
    if (!pattern) return [];
    const match = wildcardMatch(pattern, subpath)!;
    return boundary.entries.get(pattern)!.map((target) => target.replaceAll("*", match));
}

function contains(directory: string, file: string): boolean {
    const path = relative(directory, file);
    return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function isPublicFile(boundary: PackageBoundary, target: string): boolean {
    if (boundary.pluginEntry === target) return true;
    const path = `./${relative(boundary.directory, target).split(sep).join("/")}`;
    for (const [entry, targets] of boundary.entries) {
        for (const targetPattern of targets) {
            if (targetPattern === path) return true;
            const match = wildcardMatch(targetPattern, path);
            if (match && entryForSubpath(boundary, entry.replace("*", match)).includes(path)) return true;
        }
    }
    return false;
}

function moduleSpecifier(node: ts.Node): ts.Node | undefined {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isJSDocImportTag(node))
        return node.moduleSpecifier;
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
        return node.moduleReference.expression;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    if (
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === "require") ||
        (ts.isPropertyAccessExpression(callee) &&
            ts.isIdentifier(callee.expression) &&
            callee.expression.text === "module" &&
            callee.name.text === "require")
    )
        return node.arguments[0];
}

/** A module URL resolved for another loader, such as a child process. */
function resolvedModuleSpecifier(node: ts.Node): ts.Expression | undefined {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    const { expression, name } = node.expression;
    if (
        name.text === "resolve" &&
        ts.isMetaProperty(expression) &&
        expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
        expression.name.text === "meta"
    )
        return node.arguments[0];
}

/** Find a directly forwarded binding or module load. Calls that construct application values stop the lookup. */
function forwardedValue(expression: ts.Expression): ts.Expression {
    while (
        ts.isAwaitExpression(expression) ||
        ts.isParenthesizedExpression(expression) ||
        ts.isPropertyAccessExpression(expression) ||
        ts.isElementAccessExpression(expression) ||
        ts.isAsExpression(expression) ||
        ts.isTypeAssertionExpression(expression) ||
        ts.isSatisfiesExpression(expression) ||
        ts.isNonNullExpression(expression)
    )
        expression = expression.expression;
    return expression;
}

function importBindingNames(binding: ts.BindingName): ts.Identifier[] {
    if (ts.isIdentifier(binding)) return [binding];
    return binding.elements.flatMap((item) => (ts.isBindingElement(item) ? importBindingNames(item.name) : []));
}

/** Pair exports of local import bindings with their original module, regardless of declaration order. */
function localReexports(
    statements: ts.NodeArray<ts.Statement>,
    tree: ts.SourceFile,
    offset: number,
): ModuleReference[] {
    const imports = new Map<string, string>();
    const aliases = new Map<string, string>();
    const exported: ts.ModuleExportName[] = [];
    for (const statement of statements) {
        if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
            const source = statement.moduleSpecifier.text;
            const clause = statement.importClause;
            if (clause?.name) imports.set(clause.name.text, source);
            const bindings = clause?.namedBindings;
            if (bindings && ts.isNamespaceImport(bindings)) imports.set(bindings.name.text, source);
            if (bindings && ts.isNamedImports(bindings)) {
                for (const { name } of bindings.elements) imports.set(name.text, source);
            }
        } else if (ts.isVariableStatement(statement)) {
            const exportedHere = statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
            for (const { name, initializer } of statement.declarationList.declarations) {
                if (!initializer) continue;
                const value = forwardedValue(initializer);
                const source = moduleSpecifier(value);
                if (source && ts.isStringLiteralLike(source)) {
                    for (const binding of importBindingNames(name)) {
                        imports.set(binding.text, source.text);
                        if (exportedHere) exported.push(binding);
                    }
                } else if (statement.declarationList.flags & ts.NodeFlags.Const && ts.isIdentifier(value)) {
                    for (const binding of importBindingNames(name)) {
                        aliases.set(binding.text, value.text);
                        if (exportedHere) exported.push(binding);
                    }
                }
            }
        } else if (ts.isImportEqualsDeclaration(statement)) {
            const source = moduleSpecifier(statement);
            if (source && ts.isStringLiteralLike(source)) imports.set(statement.name.text, source.text);
        } else if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause) {
            if (ts.isNamedExports(statement.exportClause)) {
                for (const item of statement.exportClause.elements) exported.push(item.propertyName ?? item.name);
            }
        } else if (ts.isExportAssignment(statement)) {
            const value = forwardedValue(statement.expression);
            if (ts.isIdentifier(value)) exported.push(value);
        }
    }
    return exported.flatMap((name) => {
        let binding = name.text;
        const seen = new Set<string>();
        while (aliases.has(binding) && !seen.has(binding)) {
            seen.add(binding);
            binding = aliases.get(binding)!;
        }
        const specifier = imports.get(binding);
        // The import already contributes the dependency. This reference only checks re-export policy.
        return specifier ? [{ specifier, offset: offset + name.getStart(tree), reexport: true, typeOnly: true }] : [];
    });
}

function isTypeOnlyReference(node: ts.Node): boolean {
    if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        return !!(
            clause?.isTypeOnly ||
            (!clause?.name &&
                bindings &&
                ts.isNamedImports(bindings) &&
                bindings.elements.length &&
                bindings.elements.every((binding) => binding.isTypeOnly))
        );
    }
    if (ts.isExportDeclaration(node)) {
        const clause = node.exportClause;
        return (
            node.isTypeOnly ||
            !!(
                clause &&
                ts.isNamedExports(clause) &&
                clause.elements.length &&
                clause.elements.every((item) => item.isTypeOnly)
            )
        );
    }
    return (
        ts.isImportTypeNode(node) ||
        ts.isJSDocImportTag(node) ||
        (ts.isImportEqualsDeclaration(node) && node.isTypeOnly)
    );
}

function astroBrowserReferences(tree: ts.SourceFile, body: AstroRange): ModuleReference[] {
    const hydrated = new Set<string>();
    const references: ModuleReference[] = [];
    function visit(node: ts.Node): void {
        if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.getStart(tree) >= body.start) {
            const { properties } = node.attributes;
            if (
                properties.some(
                    (attribute) =>
                        ts.isJsxAttribute(attribute) &&
                        ts.isJsxNamespacedName(attribute.name) &&
                        attribute.name.namespace.text === "client",
                )
            ) {
                let binding = node.tagName;
                while (ts.isPropertyAccessExpression(binding)) binding = binding.expression;
                if (ts.isIdentifier(binding)) hydrated.add(binding.text);
            }
            // Astro resolves a source import when src is the script's sole attribute.
            if (ts.isIdentifier(node.tagName) && node.tagName.text === "script" && properties.length === 1) {
                const [attribute] = properties;
                if (ts.isJsxAttribute(attribute) && ts.isIdentifier(attribute.name) && attribute.name.text === "src") {
                    const value = attribute.initializer;
                    if (value && ts.isStringLiteral(value)) {
                        references.push({
                            specifier: value.text,
                            offset: value.getStart(tree),
                            reexport: false,
                            browser: true,
                        });
                    }
                }
            }
        }
        ts.forEachChild(node, visit);
    }
    for (const statement of tree.statements) {
        if (statement.end > body.start && statement.getStart(tree) < body.end) visit(statement);
    }
    for (const statement of tree.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
        const clause = statement.importClause;
        const bindings = clause?.namedBindings;
        const names = clause?.name ? [clause.name.text] : [];
        if (bindings && ts.isNamespaceImport(bindings)) names.push(bindings.name.text);
        if (bindings && ts.isNamedImports(bindings)) {
            for (const binding of bindings.elements) if (!binding.isTypeOnly) names.push(binding.name.text);
        }
        if (!clause?.isTypeOnly && names.some((name) => hydrated.has(name))) {
            references.push({
                specifier: statement.moduleSpecifier.text,
                offset: statement.moduleSpecifier.getStart(tree),
                reexport: false,
                browser: true,
            });
        }
    }
    return references;
}

function typescriptModuleReferences(file: string, piece: SourcePiece, astroBody?: AstroRange): ModuleReference[] {
    const tree = ts.createSourceFile(file, piece.text, ts.ScriptTarget.Latest, true);
    const references: ModuleReference[] = [
        ...tree.referencedFiles.map(({ fileName, pos }) => ({
            specifier: physicalImport(fileName, file) === undefined ? `./${fileName}` : fileName,
            offset: piece.offset + pos,
            reexport: false,
            typeOnly: true,
        })),
        ...tree.typeReferenceDirectives.map((typeDirective) => ({
            specifier: typeDirective.fileName,
            offset: piece.offset + typeDirective.pos,
            reexport: false,
            typeOnly: true,
            typeDirective,
        })),
    ];
    function visit(node: ts.Node): void {
        if (ts.isSourceFile(node) || ts.isModuleBlock(node)) {
            references.push(...localReexports(node.statements, tree, piece.offset));
        }
        const specifier = moduleSpecifier(node) ?? resolvedModuleSpecifier(node);
        if (specifier && ts.isStringLiteralLike(specifier))
            references.push({
                specifier: specifier.text,
                offset: piece.offset + specifier.getStart(tree),
                typeOnly: isTypeOnlyReference(node),
                deferredImport:
                    ts.isCallExpression(node) &&
                    node.expression.kind === ts.SyntaxKind.ImportKeyword &&
                    ts.findAncestor(node, ts.isFunctionDeclaration) !== undefined,
                reexport:
                    ts.isExportDeclaration(node) ||
                    (ts.isImportEqualsDeclaration(node) &&
                        (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0),
            });
        ts.forEachChild(node, visit);
        if ("jsDoc" in node) {
            const documentation = node as ts.Node & { jsDoc?: readonly ts.JSDoc[] };
            documentation.jsDoc?.forEach(visit);
        }
    }
    visit(tree);
    if (astroBody) references.push(...astroBrowserReferences(tree, astroBody));
    return references;
}

function sourceModuleReferences(file: string, source: string): ModuleReference[] {
    if (file.endsWith(".astro")) {
        const { code, mappings, scripts, body } = convertToTsx(source, { filename: file });
        const references = new Map<string, ModuleReference>();
        for (const reference of typescriptModuleReferences(`${file}.tsx`, { text: code, offset: 0 }, body)) {
            const { offset } = reference;
            const mapping = mappings.find(
                ([virtualStart, virtualLength, , originalLength]) =>
                    offset >= virtualStart && offset < virtualStart + Math.min(virtualLength, originalLength),
            );
            // Astro adds declarations for its generated component. Only mapped imports came from the file.
            if (!mapping) continue;
            const [virtualStart, , originalStart] = mapping;
            references.set(`${offset}:${reference.specifier}`, {
                ...reference,
                offset: originalStart + offset - virtualStart,
            });
        }
        const imports = [...references.values()];
        for (const script of scripts) {
            if (script.type === ExtractedScriptType.Json) continue;
            imports.push(
                ...typescriptModuleReferences(`${file}.ts`, {
                    text: script.content,
                    offset: script.position.start,
                }).map((reference) => ({ ...reference, browser: true })),
            );
        }
        return imports;
    }
    if (file.endsWith(".html")) {
        return [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/dgi)].flatMap((match) => {
            const range = match.indices?.[1];
            return range
                ? typescriptModuleReferences(`${file}.ts`, { text: source.slice(...range), offset: range[0] })
                : [];
        });
    }
    return typescriptModuleReferences(file, { text: source, offset: 0 });
}

function physicalImport(specifier: string, importer: string): string | undefined {
    if (specifier.startsWith("file:")) {
        try {
            return fileURLToPath(specifier);
        } catch {
            return undefined;
        }
    }
    if (isAbsolute(specifier)) return resolve(specifier);
    if (/^\.\.?([\\/]|$)/.test(specifier)) return resolve(dirname(importer), specifier);
}

function checkRootSourceDependencies(
    root: string,
    rootSource: string,
    boundary: PackageBoundary,
    startingFiles: readonly string[],
    dependencies: ReadonlyMap<string, ModuleDependency[]>,
    shouldFollow: (target: string) => boolean = () => true,
    sourceLabel = "root src/",
): PackageDiagnostic[] {
    const diagnostics: PackageDiagnostic[] = [];
    const queue = [...startingFiles];
    const parents = new Map<string, string | undefined>(startingFiles.map((file) => [file, undefined]));
    for (const importer of queue) {
        for (const edge of dependencies.get(importer) ?? []) {
            if (contains(rootSource, edge.target)) {
                const path = [edge.target];
                for (let file: string | undefined = importer; file !== undefined; file = parents.get(file)) {
                    path.push(file);
                }
                diagnostics.push({
                    file: relative(root, importer),
                    line: edge.line,
                    message: `${boundary.name} depends on ${sourceLabel}: ${path
                        .reverse()
                        .map((file) => relative(root, file))
                        .join(" -> ")}.`,
                });
            } else if (!parents.has(edge.target) && dependencies.has(edge.target) && shouldFollow(edge.target)) {
                parents.set(edge.target, importer);
                queue.push(edge.target);
            }
        }
    }
    return diagnostics;
}

function isTestFile(file: string): boolean {
    return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
}

/** These two subprocesses exercise interrupted transfers in the remote qualification suite. */
function mayUseWorktreeFixtures(file: string): boolean {
    return (
        isTestFile(file) ||
        file.split(/[\\/]/).includes("testing") ||
        file.startsWith("test-support/") ||
        file.endsWith("-test-helpers.ts") ||
        file === "src/shared/remote/remote-runtime-test-client.ts" ||
        file === "src/shared/remote/managed-store-client.ts" ||
        file === "src/shared/remote/composed-store-process.ts"
    );
}

function checkPackageCycles(
    root: string,
    boundary: PackageBoundary,
    dependencies: ReadonlyMap<PackageBoundary, Map<PackageBoundary, ModuleDependency>>,
): PackageDiagnostic[] {
    const visited = new Set<PackageBoundary>();
    const path = new Set<PackageBoundary>();
    function visit(owner: PackageBoundary): PackageDiagnostic | undefined {
        visited.add(owner);
        path.add(owner);
        for (const [target, edge] of dependencies.get(owner) ?? []) {
            if (path.has(target)) {
                const names = [...path, target].map(({ name }) => name).join(" -> ");
                return {
                    file: relative(root, edge.importer),
                    line: edge.line,
                    message: `Package dependency cycle from ${boundary.name}: ${names}.`,
                };
            }
            if (!visited.has(target)) {
                const cycle = visit(target);
                if (cycle) return cycle;
            }
        }
        path.delete(owner);
    }
    const cycle = visit(boundary);
    return cycle ? [cycle] : [];
}

/** Discover package ownership and public entry points from first-party manifests. */
export async function createPackageBoundaryLint(repoRoot: string, files: readonly string[]) {
    const root = await realpath(repoRoot);
    const rootSource = join(root, "src");
    const apps = join(root, "apps");
    const retiredWorkflowDirectory = join(rootSource, "shared", "workflow");
    const packageSources = join(root, "packages");
    const ownerCoordination = join(packageSources, "owner-coordination");
    const workspace = join(apps, "workspace");
    const browserReview = join(packageSources, "browser-review");
    const workspaceBrowserDirectories = [workspace, browserReview].flatMap((owner) =>
        ["browser", "islands", "react", "static"].map((directory) => join(owner, directory)),
    );
    const workspaceReactRenderer = join(workspace, "integrations", "react-client.ts");
    const workspaceBrowserEntries = new Set<string>();
    const workspaceNativeImports = new Map<string, PackageDiagnostic[]>();
    const packages: PackageBoundary[] = await Promise.all(
        files
            .filter(
                (file) =>
                    /^packages\/(?:[^/]+\/)+package\.json$/.test(file) && !file.split("/").includes("node_modules"),
            )
            .map(async (file) => {
                const directory = resolve(root, dirname(file));
                const manifest: PackageManifest = JSON.parse(await readFile(join(root, file), "utf8"));
                const pluginEntry = manifest.wld?.metricsExporter?.entry;
                return {
                    name: manifest.name,
                    directory,
                    entries: packageEntries(manifest),
                    pluginEntry: pluginEntry && resolve(directory, pluginEntry),
                };
            }),
    );
    const byName = new Map(packages.map((boundary) => [boundary.name, boundary]));
    const nearestFirst = [...packages].sort((left, right) => right.directory.length - left.directory.length);
    const packageAt = (file: string) => nearestFirst.find((boundary) => contains(boundary.directory, file));
    const retiredHttpServerPaths = new Set(
        ["http-server", "http-server.ts", "http-server.js"].map((file) => join(root, "src", "shared", file)),
    );
    const retiredMcpTurnPaths = new Set(
        [
            "bridged-tools/mcp-bridge",
            "bridged-tools/prompt",
            "bridged-tools/tool-timeout",
            "backends/claude-cli/mcp-bridge",
        ].flatMap((file) =>
            ["", ".ts", ".js"].map((extension) => join(rootSource, "shared", "session", file + extension)),
        ),
    );
    const retiredNativeCapabilityPaths = new Set(
        [
            "extensions/helper-binary-exec",
            ...["mnemoteca", "cymbal", "ketch"].flatMap((helper) => [
                `extensions/${helper}`,
                `extensions/${helper}/index`,
                `extensions/${helper}/tools`,
            ]),
            "shared/session/backends/claude-cli/capability-tools",
        ].flatMap((file) => ["", ".ts", ".js"].map((extension) => join(rootSource, file + extension))),
    );
    const retiredNativePiHookPaths = new Set(
        [
            "shared/session/codemode",
            "extensions/codemode/worker",
            "extensions/re-anchor",
            "extensions/re-anchor/index",
            "extensions/snip",
            "extensions/snip/index",
            "extensions/snip/leading-simple-command",
        ].flatMap((file) => ["", ".ts", ".js"].map((extension) => join(rootSource, file + extension))),
    );
    const nativeAgentTurnsEntry = "@runwield/session-runtime/host/native-agent-turns";
    const nativeSessionEntry = "@runwield/session-runtime/host/native-session";
    const nativeFileShellEntry = "@runwield/session-runtime/host/native-file-shell-tools";
    const nativePlanSubmissionEntry = "@runwield/session-runtime/host/plan-submission";
    const nativeToolNames = [
        "artifact-written",
        "background-task",
        "create-image",
        "delegate-agent",
        "multi-file-edit",
        "plan-deviation",
        "see-image",
        "set-session-name",
        "task-completed",
        "triage-report",
        "work-record-read",
        "work-record-search",
    ];
    const relocatedHostFiles = [
        {
            paths: ["shared/session/session"],
            entry: nativeSessionEntry,
            ownerPath: "packages/session-runtime/native-session.ts",
        },
        ...nativeToolNames.map((tool) => ({
            paths: [`tools/${tool === "multi-file-edit" ? "multi_file_edit" : tool}`],
            entry: ["artifact-written", "create-image"].includes(tool)
                ? nativeSessionEntry
                : `@runwield/session-runtime/host/native-tools/${tool}`,
            ownerPath: `packages/session-runtime/native-tools/${tool}.ts`,
        })),
        {
            paths: ["shared/image-generation"],
            entry: "@runwield/session-runtime/host/native-images",
            ownerPath: "packages/session-runtime/native-images.ts",
        },
        {
            paths: ["shared/image-generation-settings"],
            entry: "@runwield/session-runtime/host/native-images/settings",
            ownerPath: "packages/session-runtime/native-images/settings.ts",
        },
        {
            paths: ["shared/image-generation/codex-executable"],
            entry: "@runwield/session-runtime/host/native-images/codex-executable",
            ownerPath: "packages/session-runtime/native-images/codex-executable.ts",
        },
        {
            paths: ["plan-store/agent-files"],
            entry: "@runwield/plans/agent-files",
            ownerPath: "packages/plans/agent-files.ts",
        },
        {
            paths: ["shared/work-records/result-format"],
            entry: "@runwield/plans/work-record-result-format",
            ownerPath: "packages/plans/work-record-result-format.ts",
        },
        {
            paths: ["shared/session/agent-handler"],
            entry: "@runwield/session-runtime/host/active-agent",
            ownerPath: "packages/session-runtime/active-agent.ts",
        },
        {
            paths: ["shared/workflow/usage-reporting"],
            entry: "@runwield/workflow/usage-reporting",
            ownerPath: "packages/workflow/usage-reporting.ts",
        },
        {
            paths: ["shared/workflow/workflow-presentation"],
            entry: "@runwield/workflow-presentation",
            ownerPath: "packages/workflow-presentation/workflow-presentation.ts",
        },
        {
            paths: ["shared/workflow/validation-progress-presentation"],
            entry: "@runwield/workflow-presentation/validation-progress",
            ownerPath: "packages/workflow-presentation/validation-progress-presentation.ts",
        },
        {
            paths: ["shared/workflow/planning-agent", "shared/workflow/plan-executor"],
            entry: "@runwield/session-runtime/host/interactive-workflow",
            ownerPath: "packages/session-runtime/interactive-workflow.ts",
        },
        {
            paths: ["shared/workflow/validation", "shared/workflow/validation-session-adapter"],
            entry: "@runwield/session-runtime/host/validation",
            ownerPath: "packages/session-runtime/interactive-validation.ts",
        },
        {
            paths: ["shared/workflow/epic-continuation"],
            entry: "@runwield/session-runtime/host/epic-continuation",
            ownerPath: "packages/session-runtime/interactive-epic-continuation.ts",
        },
        {
            paths: [
                "tools/plan-written",
                "shared/workflow/sequence-review-handoff",
                "shared/workflow/planned-verification-command",
            ],
            entry: nativePlanSubmissionEntry,
            ownerPath: "packages/session-runtime/plan-written-tool.ts",
        },
        {
            paths: ["read", "grep", "edit", "docs-file-tools", "bash"].map((tool) => `tools/${tool}`),
            entry: nativeFileShellEntry,
            ownerPath: "packages/session-runtime/native-file-shell-tools.ts",
        },
        {
            paths: ["tools/user-interview"],
            entry: "@runwield/session-runtime/host/user-interview",
            ownerPath: "packages/session-runtime/user-interview-tool.ts",
        },
        {
            paths: ["shared/bash-command-policy"],
            entry: "@runwield/parsing/bash-command-policy",
            ownerPath: "packages/parsing/bash-command-policy.ts",
        },
        {
            paths: ["shared/windows-bash"],
            entry: "@runwield/resources/windows-bash",
            ownerPath: "packages/resources/windows-bash.ts",
        },
        {
            paths: ["shared/package-install"],
            entry: "@runwield/resources/runtime-install",
            ownerPath: "packages/resources/runtime-install.ts",
        },
        {
            paths: ["shared/runtime-preflight"],
            entry: "@runwield/resources/runtime-binaries",
            ownerPath: "packages/resources/runtime-binaries.ts",
        },
        {
            paths: ["shared/extensions/wld-extension-manifest"],
            entry: "@runwield/pi-ai/package-resources",
            ownerPath: "packages/pi-ai/package-resources.ts",
        },
    ];
    const retiredWorkflowHostGuidance = [
        {
            paths: ["shared/session/root-workflow-turn"],
            message:
                "Root workflow turns are private to Session Runtime. Use @runwield/session-runtime/host/interactive-workflow to launch a workflow.",
        },
        {
            paths: ["shared/session/agent-switching"],
            message:
                "Import active Agent switching from @runwield/session-runtime/host/active-agent. Root workflow turns are private to Session Runtime.",
        },
        {
            paths: ["shared/workflow/workflow"],
            message:
                "Use @runwield/session-runtime/host/interactive-workflow for native workflow turns or @runwield/session-runtime/host/workflow-results for transcript readers.",
        },
        {
            paths: ["shared/workflow/orchestrator"],
            message:
                "Use @runwield/session-runtime/host/interactive-workflow for interactive routing, @runwield/session-runtime/host/workflow-results for transcript readers, or @runwield/session-runtime/host/validation for runMechanicalValidation.",
        },
        {
            paths: ["shared/workflow/validation-helpers"],
            message:
                "Use @runwield/session-runtime/host/validation for validation, @runwield/session-runtime/host/work-records for supersession, or apps/tui/work-record-supersession.ts for the direct TUI prompt.",
        },
    ];
    const retiredWorkflowHostPaths = new Map(
        retiredWorkflowHostGuidance.flatMap(({ paths, message }) =>
            paths.flatMap((file) => ["", ".ts", ".js"].map((ext) => [join(rootSource, file + ext), message])),
        ),
    );
    const retiredHostPaths = new Map(
        relocatedHostFiles.flatMap(({ paths, entry }) =>
            paths.flatMap((file) => ["", ".ts", ".js"].map((extension) => [join(rootSource, file + extension), entry])),
        ),
    );
    const hostPackageEntries = new Map(
        relocatedHostFiles.map(({ ownerPath, entry }) => [join(root, ownerPath), entry]),
    );
    const retiredClaudeCliPaths = new Set(
        [
            "external-cli-conversation",
            ...["command", "execution-session", "failure", "process", "stream-parser"].map(
                (file) => "backends/claude-cli/" + file,
            ),
        ].flatMap((file) =>
            ["", ".ts", ".js"].map((extension) => join(rootSource, "shared", "session", file + extension)),
        ),
    );
    const retiredWorkflowPromptPaths = new Set(
        ["workflow-prompts", "engineer-plan-projection"].flatMap((file) =>
            ["", ".ts", ".js"].map((extension) => join(rootSource, "shared", "workflow", file + extension)),
        ),
    );
    const session = byName.get("@runwield/session-runtime");
    const savedPlanReviewFiles = new Set(
        session &&
            [
                "direct-plan-review.ts",
                "plan-execution.ts",
                "plan-review-recovery.ts",
                "saved-plan-review.ts",
                "runtime/saved-plan-review.ts",
            ].map((file) => join(session.directory, file)),
    );
    const runtimeWorkflows = session && join(session.directory, "runtime", "workflows.ts");
    const loadPlanCommand = join(apps, "cli", "cmd", "load-plan");
    const liveHostFiles = new Set(
        session && ["host.ts", "connection.ts", "resume-list.ts"].map((file) => join(session.directory, "live", file)),
    );
    const remoteSaveFiles = new Set(
        session &&
            ["save.ts", "root-session.ts", "session-save-bridge.ts", "session-save-worker.ts"].map((file) =>
                join(session.directory, "remote", file),
            ),
    );
    const mcpHostFile = session && join(session.directory, "mcp", "host.ts");
    const claudeCliDirectory = session && join(session.directory, "claude-cli");
    const isClaudeCliFile = (file: string) => Boolean(claudeCliDirectory && contains(claudeCliDirectory, file));
    const mcpTurnDirectory = session && join(session.directory, "mcp", "turn");
    const isMcpTurnFile = (file: string) => Boolean(mcpTurnDirectory && contains(mcpTurnDirectory, file));
    const nativeRequestGuardEntry = session && join(session.directory, "native-request-guards.ts");
    const nativeRequestGuardFiles = new Set(
        session && [
            join(session.directory, "native-request-guards.ts"),
            join(session.directory, "native-request-guards", "early-steering.ts"),
            join(session.directory, "native-request-guards", "runaway-loop-guard.ts"),
        ],
    );
    const nativePromptCompactionEntry = session && join(session.directory, "native-prompt-compaction.ts");
    const nativeSystemPromptFiles = new Set(
        session && [join(session.directory, "native-system-prompt.ts"), join(session.directory, "remote", "memory.ts")],
    );
    const nativeCapabilityDirectory = session && join(session.directory, "native-capabilities");
    const nativeCapabilityEntries = new Set(
        session && ["native-capability-tools.ts", "native-memory.ts"].map((file) => join(session.directory, file)),
    );
    const isNativeCapabilityFile = (file: string) =>
        nativeCapabilityEntries.has(file) ||
        Boolean(nativeCapabilityDirectory && contains(nativeCapabilityDirectory, file));
    const nativePiHookEntry = session && join(session.directory, "native-pi-hooks.ts");
    const nativePiHookDirectory = session && join(session.directory, "native-pi-hooks");
    const isNativePiHookFile = (file: string) =>
        file === nativePiHookEntry || Boolean(nativePiHookDirectory && contains(nativePiHookDirectory, file));
    const nativeFileShellEntryFile = session && join(session.directory, "native-file-shell-tools.ts");
    const nativeFileShellDirectory = session && join(session.directory, "native-file-shell-tools");
    const isNativeFileShellFile = (file: string) =>
        file === nativeFileShellEntryFile ||
        Boolean(nativeFileShellDirectory && contains(nativeFileShellDirectory, file));
    const nativePlanSubmissionFile = session && join(session.directory, "plan-written-tool.ts");
    const nativePlanSubmissionDirectory = session && join(session.directory, "plan-written-tool");
    const isNativePlanSubmissionFile = (file: string) =>
        file === nativePlanSubmissionFile ||
        Boolean(nativePlanSubmissionDirectory && contains(nativePlanSubmissionDirectory, file));
    const userInterviewEntry = session && join(session.directory, "user-interview-tool.ts");
    const nativeAgentTurnsFile = session && join(session.directory, "native-agent-turns.ts");
    const nativeSessionFile = session && join(session.directory, "native-session.ts");
    const nativeCompositionPaths = session
        ? ["native-session.ts", "native-tools", "native-images.ts", "native-images"].map((file) =>
              join(session.directory, file),
          )
        : [];
    const isNativeCompositionFile = (file: string) =>
        nativeCompositionPaths.some((path) => path === file || contains(path, file));
    const nativeAgentTurnSupportFiles = new Set(
        session && ["native-pi-prompt.ts", "execution-backend.ts"].map((file) => join(session.directory, file)),
    );
    const sessionRolloverFile = session && join(session.directory, "segment-rollover.ts");
    const nativeRecorderFiles = new Set(
        session && ["agent-workflow-step.ts", "work-record-recorder.ts"].map((file) => join(session.directory, file)),
    );
    const pi = byName.get("@runwield/pi-ai");
    const nativePlanReviewFiles = new Set(
        session && ["plan-review.ts", "plan-review-conversation.ts"].map((file) => join(session.directory, file)),
    );
    const nativeEpicGateFiles = new Set(
        session &&
            ["runtime/epic-gate.ts", "review-complete-tool.ts", "validation-reviewer.ts"].map((file) =>
                join(session.directory, file),
            ),
    );
    const nativeCommandFile = session && join(session.directory, "native-commands.ts");
    const nativeCommandDirectory = session && join(session.directory, "native-commands");
    const nativeSettingsFiles = new Set(
        pi && ["settings.ts", "remote-settings.ts", "package-resources.ts"].map((file) => join(pi.directory, file)),
    );
    const isNativeCommandFile = (path: string) =>
        path === nativeCommandFile || Boolean(nativeCommandDirectory && contains(nativeCommandDirectory, path));
    const sessionRecoveryFiles = new Set(
        session &&
            ["execution-workflow-recovery.ts", "workflow-context-recovery.ts"].map((file) =>
                join(session.directory, file),
            ),
    );
    const workflow = byName.get("@runwield/workflow");
    const workflowCheckout = workflow && join(workflow.directory, "checkout.ts");
    const workflowSegmentHandoff = workflow && join(workflow.directory, "segment-handoff.ts");
    const workflowMetricsFiles = new Set(
        workflow && ["metrics.ts", "outcome-observations.ts"].map((file) => join(workflow.directory, file)),
    );
    const workflowJournal = byName.get("@runwield/workflow-metrics-journal");
    const checkoutTransitionMetric = workflowJournal && join(workflowJournal.directory, "checkout-transition.ts");
    const workflowPreferences = workflow && join(workflow.directory, "execution-preferences.ts");
    const workflowPlanActions = workflow && join(workflow.directory, "plan-actions.ts");
    const workflowValidationContext = workflow && join(workflow.directory, "validation-execution-context.ts");
    const workflowSetup = workflow && join(workflow.directory, "execution-setup.ts");
    const workflowStart = workflow && join(workflow.directory, "execution-start.ts");
    const nativeExecutionSetup = new Set([
        workflowSetup,
        workflowStart,
        session && join(session.directory, "execution-setup.ts"),
    ]);
    const workflowValidationComposition = workflow && join(workflow.directory, "validation-host-composition.ts");
    const workflowValidationRecovery = workflow && join(workflow.directory, "validation-recovery.ts");
    const workflowValidationExecution = new Set(
        workflow &&
            [
                "epic-continuation.ts",
                "epic-integration.ts",
                "host-turn.ts",
                "isolated-publication.ts",
                "project-context-publication.ts",
                "publication-lifecycle.ts",
                "review-settings.ts",
                "validation-context.ts",
                "validation-engine.ts",
                "validation-human-review.ts",
                "validation-mechanical.ts",
                "validation-merge-repair.ts",
                "validation-publication.ts",
                "validation-semantic.ts",
                "validation-state-errors.ts",
                "validation-supervisor.ts",
                "validation-types.ts",
            ].map((file) => join(workflow.directory, file)),
    );
    const plans = byName.get("@runwield/plans");
    const checkoutEpicDelivery = plans && join(plans.directory, "checkout-epic-delivery.ts");
    const projectRuntime = byName.get("@runwield/project-runtime");
    const executionEvidenceFiles = new Set([
        ...(plans
            ? ["execution-recovery-evidence.ts", "execution-recovery-journal.ts"].map((file) =>
                  join(plans.directory, file),
              )
            : []),
        ...(projectRuntime ? [join(projectRuntime.directory, "recovery-checkout-evidence.ts")] : []),
    ]);
    const mechanicalValidation = new Set([
        session && join(session.directory, "mechanical-validation.ts"),
        workflow && join(workflow.directory, "validation-command.ts"),
    ]);
    const fileDependencies = new Map<string, ModuleDependency[]>();
    const configPaths = new Set(
        files.filter((file) => /(?:^|\/)tsconfig\.json$/.test(file)).map((file) => resolve(root, file)),
    );
    const resolvers = new Map<string, ModuleResolver>();
    function resolverFor(file: string): ModuleResolver {
        let directory = dirname(file);
        while (
            directory !== root &&
            dirname(directory) !== directory &&
            !configPaths.has(join(directory, "tsconfig.json"))
        ) {
            directory = dirname(directory);
        }
        const existing = resolvers.get(directory);
        if (existing) return existing;
        const config = ts.getParsedCommandLineOfConfigFile(
            join(directory, "tsconfig.json"),
            {},
            {
                ...ts.sys,
                onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
                    throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
                },
            },
        );
        const options = config?.options ?? {};
        const cache = ts.createModuleResolutionCache(directory, (path) => path, options);
        const typeReferenceCache = ts.createTypeReferenceDirectiveResolutionCache(
            directory,
            (path) => path,
            options,
            cache.getPackageJsonInfoCache(),
        );
        const resolver = { options, cache, typeReferenceCache };
        resolvers.set(directory, resolver);
        return resolver;
    }

    function resolveImport({ specifier, typeDirective }: ModuleReference, importer: string): ResolvedImport {
        const { options, cache, typeReferenceCache } = resolverFor(importer);
        if (typeDirective) {
            const mode =
                typeDirective.resolutionMode ?? ts.getImpliedNodeFormatForFile(importer, cache, ts.sys, options);
            const { resolvedTypeReferenceDirective } = ts.resolveTypeReferenceDirective(
                specifier,
                importer,
                options,
                TYPE_REFERENCE_HOST,
                undefined,
                typeReferenceCache,
                mode,
            );
            const resolved = resolvedTypeReferenceDirective?.resolvedFileName;
            return {
                entries: [],
                direct: resolved,
                actual: resolved && canonicalPath(resolved),
            };
        }
        const path = specifier.startsWith("#") ? specifier : specifier.replace(/[?#].*$/, "");
        const [first, second] = path.split("/");
        const packageName = first.startsWith("@") ? `${first}/${second}` : first;
        const named = byName.get(packageName);
        const subpath = path === packageName ? "." : `.${path.slice(packageName.length)}`;
        const entries = named ? entryForSubpath(named, subpath) : [];
        const direct = physicalImport(path, importer);
        const loaded = ts.resolveModuleName(direct ?? path, importer, options, ts.sys, cache).resolvedModule;
        const physical = loaded?.resolvedFileName ?? direct;
        const actual = physical ? canonicalPath(physical) : undefined;
        return { named, entries, direct, actual };
    }

    function canonicalPath(file: string): string {
        return ts.sys.realpath?.(file) ?? file;
    }

    function lint(source: string, file: string): PackageDiagnostic[] {
        const importer = resolve(root, file);
        const owner = packageAt(importer);
        const astro = file.endsWith(".astro");
        if (
            !isTestFile(file) &&
            ((astro && (contains(workspace, importer) || contains(browserReview, importer))) ||
                importer === workspaceReactRenderer ||
                workspaceBrowserDirectories.some((directory) => contains(directory, importer)))
        ) {
            workspaceBrowserEntries.add(importer);
        }
        const references = sourceModuleReferences(file, source);
        const diagnostics: PackageDiagnostic[] = [];
        const retiredWorkflowMessage =
            "Use the owning package or application outside the retired src/shared/workflow directory.";
        if (contains(retiredWorkflowDirectory, importer))
            diagnostics.push({ file, line: 1, message: retiredWorkflowMessage });
        if (importer === nativeAgentTurnsFile) {
            const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
            for (const statement of tree.statements) {
                if (
                    ts.isImportDeclaration(statement) ||
                    ts.isExportDeclaration(statement) ||
                    ts.isFunctionDeclaration(statement) ||
                    ts.isInterfaceDeclaration(statement) ||
                    ts.isTypeAliasDeclaration(statement)
                )
                    continue;
                const { line } = tree.getLineAndCharacterOfPosition(statement.getStart(tree));
                diagnostics.push({
                    file,
                    line: line + 1,
                    message:
                        "Native Agent turn entry allows only imports, re-exports, functions, and types at module scope.",
                });
            }
        }
        const nativeImports: PackageDiagnostic[] = [];
        const edges = new Map<string, ModuleDependency>();
        for (const reference of references.sort((left, right) => left.offset - right.offset)) {
            const { specifier, reexport, offset, typeOnly } = reference;
            const browser = !astro || reference.browser === true;
            const { named, entries, direct, actual } = resolveImport(reference, importer);
            const line = source.slice(0, offset).split("\n").length;
            const target = actual ? packageAt(actual) : undefined;
            const applicationReexport = reexport && (contains(rootSource, importer) || contains(apps, importer));
            if ((direct && retiredHttpServerPaths.has(direct)) || (actual && retiredHttpServerPaths.has(actual))) {
                diagnostics.push({
                    file,
                    line,
                    message: "Import the HTTP server from @runwield/resources/http-server.",
                });
            }
            if ((direct && retiredMcpTurnPaths.has(direct)) || (actual && retiredMcpTurnPaths.has(actual))) {
                diagnostics.push({
                    file,
                    line,
                    message: "Import the Session MCP turn from @runwield/session-runtime/mcp/turn.",
                });
            }
            if (
                (direct && retiredNativeCapabilityPaths.has(direct)) ||
                (actual && retiredNativeCapabilityPaths.has(actual))
            ) {
                diagnostics.push({
                    file,
                    line,
                    message: "Use the Session Runtime native capability or Memory host entry.",
                });
            }
            if ((direct && retiredNativePiHookPaths.has(direct)) || (actual && retiredNativePiHookPaths.has(actual))) {
                diagnostics.push({
                    file,
                    line,
                    message: "Use the Session Runtime native Pi hooks host entry.",
                });
            }
            const workflowHostGuidance =
                (direct && retiredWorkflowHostPaths.get(direct)) || (actual && retiredWorkflowHostPaths.get(actual));
            if (workflowHostGuidance) diagnostics.push({ file, line, message: workflowHostGuidance });
            const retiredHostPath =
                (direct && retiredHostPaths.get(direct)) || (actual && retiredHostPaths.get(actual));
            const hostPackageEntry = actual && hostPackageEntries.get(actual);
            if (
                retiredHostPath ||
                (hostPackageEntry && owner !== target && specifier.replace(/[?#].*$/, "") !== hostPackageEntry)
            ) {
                diagnostics.push({ file, line, message: `Import from ${retiredHostPath || hostPackageEntry}.` });
            }
            if (
                (direct && retiredWorkflowPromptPaths.has(direct)) ||
                (actual && retiredWorkflowPromptPaths.has(actual))
            ) {
                diagnostics.push({
                    file,
                    line,
                    message: "Import Workflow prompts from @runwield/workflow/prompts.",
                });
            }
            if (
                !retiredHostPath &&
                !workflowHostGuidance &&
                !(direct && retiredWorkflowPromptPaths.has(direct)) &&
                !(actual && retiredWorkflowPromptPaths.has(actual)) &&
                [direct, actual].some((path) => path && contains(retiredWorkflowDirectory, path))
            ) {
                diagnostics.push({ file, line, message: retiredWorkflowMessage });
            }
            if (
                workflowJournal &&
                owner !== workflowJournal &&
                (target === workflowJournal || named === workflowJournal)
            ) {
                const allowed =
                    owner?.name === "@runwield/workflow"
                        ? specifier === "@runwield/workflow-metrics-journal/workflow"
                        : owner?.name === "@runwield/plans" &&
                          specifier === "@runwield/workflow-metrics-journal/checkout-transition";
                if (!allowed)
                    diagnostics.push({
                        file,
                        line,
                        message: "Workflow journal internals are private to Workflow and the Plans checkout recorder.",
                    });
            }
            if (
                workflowJournal &&
                owner === workflowJournal &&
                [plans, session, workflow].some(
                    (ownerPackage) => ownerPackage && (target === ownerPackage || named === ownerPackage),
                )
            ) {
                diagnostics.push({
                    file,
                    line,
                    message: "Workflow journal recording cannot depend on Plans, Workflow, or Session Runtime.",
                });
            }

            if (importer === workflowSegmentHandoff && (target === session || named === session) && session) {
                diagnostics.push({
                    file,
                    line,
                    message: "Workflow segment handoffs cannot import Session Runtime.",
                });
            }
            if (
                importer === runtimeWorkflows &&
                ((actual && contains(loadPlanCommand, actual)) || (direct && contains(loadPlanCommand, direct)))
            ) {
                diagnostics.push({
                    file,
                    line,
                    message: "Session workflows cannot import the load-plan command.",
                });
            }
            if (
                owner?.name === "@runwield/session-runtime" &&
                ((actual && contains(ownerCoordination, actual)) || (direct && contains(ownerCoordination, direct)))
            ) {
                diagnostics.push({
                    file,
                    line,
                    message: "Session Runtime must use its persistence contracts without importing owner coordination.",
                });
            }
            if ((direct && retiredClaudeCliPaths.has(direct)) || (actual && retiredClaudeCliPaths.has(actual))) {
                diagnostics.push({
                    file,
                    line,
                    message: "Import native Claude CLI execution from @runwield/session-runtime/host/claude-cli.",
                });
            }
            if (
                typeOnly &&
                (isClaudeCliFile(importer) || isNativePiHookFile(importer)) &&
                ((actual && contains(rootSource, actual)) || (direct && contains(rootSource, direct)))
            ) {
                const label = isClaudeCliFile(importer) ? "Native Claude CLI execution" : "Built-in Pi hooks";
                diagnostics.push({ file, line, message: `${label} cannot import root src/.` });
            }
            if (
                owner?.name === "@runwield/session-runtime" &&
                contains(join(owner.directory, "live"), importer) &&
                ((actual && contains(rootSource, actual)) || (direct && contains(rootSource, direct)))
            ) {
                diagnostics.push({
                    file,
                    line,
                    message: "Session live transport and availability cannot import root src/.",
                });
            }
            if (
                (specifier.split(/[?#]/)[0] === "@runwield/project-runtime/test-fixtures" ||
                    (target?.name === "@runwield/project-runtime" &&
                        actual === join(target.directory, "test-fixtures.ts"))) &&
                !mayUseWorktreeFixtures(file)
            ) {
                diagnostics.push({
                    file,
                    line,
                    message: "Worktree test fixtures are available only to qualification and test code.",
                });
            }
            if (
                (specifier.split(/[?#]/)[0] === "@runwield/session-runtime/persistence/testing" ||
                    (target?.name === "@runwield/session-runtime" &&
                        actual === join(target.directory, "persistence", "testing.ts"))) &&
                file !== "scripts/check-portable-json.ts" &&
                !mayUseWorktreeFixtures(file)
            ) {
                diagnostics.push({
                    file,
                    line,
                    message: "Session persistence test helpers are available only to qualification and test code.",
                });
            }
            const reported = new Set<PackageBoundary>();
            const checkImport = (boundary: PackageBoundary, isPublic: boolean) => {
                if (boundary === owner || reported.has(boundary)) return;
                if (!isPublic) {
                    const manifest = relative(root, join(boundary.directory, "package.json"));
                    diagnostics.push({
                        file,
                        line,
                        message: `Private import "${specifier}" from ${boundary.name}. Use an entry point declared in ${manifest}.`,
                    });
                } else if (applicationReexport && EXTRACTED_DOMAIN_PACKAGES.has(boundary.name)) {
                    diagnostics.push({
                        file,
                        line,
                        message: `Application code re-exports "${specifier}". Consumers must import ${boundary.name} directly.`,
                    });
                } else return;
                reported.add(boundary);
            };
            if (named) checkImport(named, entries.length > 0);
            if (target && target !== named && actual) {
                checkImport(
                    target,
                    isPublicFile(target, actual) || (direct !== undefined && isPublicFile(target, direct)),
                );
            }

            const destinations = named ? entries.map((entry) => canonicalPath(resolve(named.directory, entry))) : [];
            for (const destination of destinations) {
                const entryOwner = packageAt(destination);
                if (entryOwner && entryOwner !== named) checkImport(entryOwner, isPublicFile(entryOwner, destination));
            }
            if (direct && contains(rootSource, direct) && (!actual || !contains(rootSource, actual))) {
                destinations.push(direct);
            }
            if (actual) destinations.push(actual);
            if (
                contains(packageSources, importer) &&
                ((direct && contains(apps, direct)) || destinations.some((destination) => contains(apps, destination)))
            ) {
                diagnostics.push({ file, line, message: "Packages cannot import apps/." });
            }
            if (
                nativeAgentTurnsFile &&
                destinations.includes(nativeAgentTurnsFile) &&
                specifier !== nativeAgentTurnsEntry
            ) {
                diagnostics.push({ file, line, message: `Import from ${nativeAgentTurnsEntry}.` });
            }
            if (
                nativeSessionFile &&
                nativeEpicGateFiles.has(importer) &&
                destinations.includes(nativeSessionFile) &&
                specifier !== nativeSessionEntry
            ) {
                diagnostics.push({ file, line, message: `Import from ${nativeSessionEntry}.` });
            }
            if (
                importer === nativeAgentTurnsFile &&
                destinations.some(isNativeCompositionFile) &&
                !typeOnly &&
                (!reference.deferredImport || specifier !== nativeSessionEntry)
            ) {
                diagnostics.push({
                    file,
                    line,
                    message: "Native Agent turns load Session composition on invocation.",
                });
            }
            if (browser && !typeOnly) {
                const path = specifier.split(/[?#]/)[0];
                if (
                    path === "@runwield/session-runtime/live/host" ||
                    destinations.some((destination) => liveHostFiles.has(destination))
                ) {
                    nativeImports.push({
                        file,
                        line,
                        message:
                            "Workspace browser code uses the browser-safe Session live projection and messages entries.",
                    });
                }
                if (
                    path === "@runwield/session-runtime/remote/save" ||
                    destinations.some((destination) => remoteSaveFiles.has(destination))
                ) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Managed SSH Session saves are available only to native hosts.",
                    });
                }
                if (
                    path === "@runwield/session-runtime/mcp/host" ||
                    destinations.some((destination) => destination === mcpHostFile)
                ) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Session MCP admission is available only to native hosts.",
                    });
                }
                if (path === "@runwield/session-runtime/host/claude-cli" || destinations.some(isClaudeCliFile)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Claude CLI execution is available only to native Session hosts.",
                    });
                }
                if (path === "@runwield/session-runtime/mcp/turn" || destinations.some(isMcpTurnFile)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Session MCP turns are available only to native hosts.",
                    });
                }
                if (
                    path === "@runwield/session-runtime/transcript/host" ||
                    destinations.some((destination) => destination === sessionRolloverFile)
                ) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Session transcript rollover is available only to native hosts.",
                    });
                }
                if (destinations.some((destination) => nativeRequestGuardFiles.has(destination))) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Pi request guards are available only to native Session hosts.",
                    });
                }
                if (destinations.some((destination) => destination === nativePromptCompactionEntry)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Pi prompt compaction is available only to native Session hosts.",
                    });
                }
                if (destinations.some((destination) => nativeSystemPromptFiles.has(destination))) {
                    nativeImports.push({
                        file,
                        line,
                        message:
                            "System prompt assembly and the remote Memory client are available only to native hosts.",
                    });
                }
                if (destinations.some(isNativeCapabilityFile)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Helper tools and Memory execution are available only to native Session hosts.",
                    });
                }
                if (destinations.some(isNativePiHookFile)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Built-in Pi hooks are available only to native Session hosts.",
                    });
                }
                if (destinations.some(isNativeFileShellFile)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "File and Bash tool bindings are available only to native Session hosts.",
                    });
                }
                if (
                    path === nativeAgentTurnsEntry ||
                    (nativeAgentTurnsFile && destinations.includes(nativeAgentTurnsFile))
                ) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Native Agent turns are available only to native Session hosts.",
                    });
                }
                if (destinations.some(isNativeCompositionFile)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Native Session composition is available only to native Session hosts.",
                    });
                }
                if (destinations.some(isNativePlanSubmissionFile)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "The Plan submission tool is available only to native Session hosts.",
                    });
                }
                if (destinations.some((destination) => destination === userInterviewEntry)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "The interview tool binding is available only to native Session hosts.",
                    });
                }
                if (destinations.some((destination) => nativeRecorderFiles.has(destination))) {
                    nativeImports.push({
                        file,
                        line,
                        message:
                            "Native Recorder turns and isolated Workflow tool reports are available only to native hosts.",
                    });
                }
                if (
                    destinations.some(
                        (destination) => isNativeCommandFile(destination) || nativeSettingsFiles.has(destination),
                    )
                ) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Session command discovery and resource settings are available only to native hosts.",
                    });
                }
                if (destinations.some((destination) => mechanicalValidation.has(destination))) {
                    nativeImports.push({
                        file,
                        line,
                        message:
                            "Mechanical Validation commands and their Session host are available only to native hosts.",
                    });
                }
                if (destinations.some((destination) => destination === workflowPlanActions)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Workflow Plan actions are available only to native hosts.",
                    });
                }
                if (
                    destinations.some(
                        (destination) => nativeEpicGateFiles.has(destination) || destination === checkoutEpicDelivery,
                    )
                ) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Epic delivery evidence and live gate composition are available only to native hosts.",
                    });
                }
                if (destinations.some((destination) => destination === workflowValidationContext)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Workflow validation execution context is available only to native hosts.",
                    });
                }
                if (destinations.some((destination) => nativeExecutionSetup.has(destination))) {
                    nativeImports.push({
                        file,
                        line,
                        message:
                            "Checkout execution preparation and its Session interactions are available only to native hosts.",
                    });
                }
                if (
                    destinations.some(
                        (destination) =>
                            workflowMetricsFiles.has(destination) || destination === checkoutTransitionMetric,
                    )
                ) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Workflow metrics storage is available only to native hosts.",
                    });
                }
                if (
                    workflow &&
                    destinations.some(
                        (destination) =>
                            workflowValidationExecution.has(destination) ||
                            ["validation-attempt.ts", "validation-lifecycle.ts"].some(
                                (entry) => destination === join(workflow.directory, entry),
                            ),
                    )
                ) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Workflow validation ownership is available only to native hosts.",
                    });
                }
                if (destinations.some((destination) => destination === workflowValidationRecovery)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Workflow validation recovery is available only to native hosts.",
                    });
                }
                if (destinations.some((destination) => destination === workflowPreferences)) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Workflow execution preferences are available only to native hosts.",
                    });
                }
                if (destinations.some((destination) => executionEvidenceFiles.has(destination))) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Execution recovery evidence is available only to native hosts.",
                    });
                }
                if (
                    path === "@runwield/session-runtime/workflow-recovery" ||
                    path === "@runwield/workflow/checkout" ||
                    destinations.some(
                        (destination) =>
                            sessionRecoveryFiles.has(destination) ||
                            destination === workflowCheckout ||
                            destination === workflowSegmentHandoff,
                    )
                ) {
                    nativeImports.push({
                        file,
                        line,
                        message: "Checkout Workflow recovery is available only to native hosts.",
                    });
                }
            }
            for (const destination of destinations) {
                const existing = edges.get(destination);
                if (!existing || (existing.typeOnly && !typeOnly) || (!existing.browser && browser && !typeOnly)) {
                    edges.set(destination, {
                        importer,
                        target: destination,
                        line,
                        typeOnly,
                        browser,
                    });
                }
            }
        }
        workspaceNativeImports.set(importer, nativeImports);
        fileDependencies.set(importer, [...edges.values()]);
        return diagnostics;
    }

    function checkWorkspaceBrowserImports(): PackageDiagnostic[] {
        const diagnostics: PackageDiagnostic[] = [];
        const visited = new Set(workspaceBrowserEntries);
        for (const importer of visited) {
            diagnostics.push(...(workspaceNativeImports.get(importer) ?? []));
            for (const edge of fileDependencies.get(importer) ?? []) {
                const { target } = edge;
                if (
                    edge.browser &&
                    !edge.typeOnly &&
                    !liveHostFiles.has(target) &&
                    !remoteSaveFiles.has(target) &&
                    target !== mcpHostFile &&
                    !isMcpTurnFile(target) &&
                    !isClaudeCliFile(target) &&
                    target !== workflowSegmentHandoff &&
                    !executionEvidenceFiles.has(target) &&
                    !isNativeCommandFile(target) &&
                    !nativeSettingsFiles.has(target) &&
                    !nativeSystemPromptFiles.has(target) &&
                    !isNativeCapabilityFile(target) &&
                    !isNativePiHookFile(target) &&
                    !isNativeFileShellFile(target) &&
                    target !== nativeAgentTurnsFile &&
                    !isNativeCompositionFile(target) &&
                    target !== workflowPreferences &&
                    !mechanicalValidation.has(target) &&
                    !nativeExecutionSetup.has(target) &&
                    fileDependencies.has(target)
                ) {
                    visited.add(target);
                }
            }
        }
        return diagnostics;
    }

    function packageDependencies(
        owner: PackageBoundary,
        files: readonly string[],
    ): Map<PackageBoundary, ModuleDependency> {
        const outgoing = new Map<PackageBoundary, ModuleDependency>();
        const queue = files.filter((file) =>
            INDEPENDENT_PACKAGES.has(owner.name) ? !isTestFile(file) : isPublicFile(owner, file),
        );
        const visited = new Set(queue);
        for (const importer of queue) {
            for (const edge of fileDependencies.get(importer) ?? []) {
                const target = packageAt(edge.target);
                if (target && target !== owner) {
                    if (!outgoing.has(target)) outgoing.set(target, edge);
                } else if (
                    !contains(rootSource, edge.target) &&
                    !visited.has(edge.target) &&
                    fileDependencies.has(edge.target)
                ) {
                    visited.add(edge.target);
                    queue.push(edge.target);
                }
            }
        }
        return outgoing;
    }

    function checkIndependence(): PackageDiagnostic[] {
        const filesByOwner = new Map<PackageBoundary, string[]>(packages.map((boundary) => [boundary, []]));
        for (const file of fileDependencies.keys()) {
            const owner = packageAt(file);
            if (owner) filesByOwner.get(owner)?.push(file);
        }
        const graph = new Map(
            packages.map((boundary) => [boundary, packageDependencies(boundary, filesByOwner.get(boundary) ?? [])]),
        );
        const diagnostics = packages.flatMap((boundary) => {
            const files = filesByOwner.get(boundary) ?? [];
            if (boundary.name === "@runwield/session-runtime") {
                const persistence = join(boundary.directory, "persistence");
                const attemptAndCheckpointOwners = [
                    join(boundary.directory, "request-attempts.ts"),
                    join(boundary.directory, "pair-checkpoints.ts"),
                ];
                // These existing modules still refer to native host code. Follow every other dependency
                // so a new helper cannot route request attempts or Pair journals back through root src/.
                const nativeHostDependencies = new Set([
                    join(boundary.directory, "hosted-session.ts"),
                    join(root, "packages", "workflow", "state.ts"),
                ]);
                // Recovery consumes established host contracts. The checkout start and publication
                // mutation graphs still have their own application adapters.
                // Review uses the established Session host contracts and workflow owners.
                const reviewHostContracts = new Set([
                    ...nativeHostDependencies,
                    ...["host.ts", "persistence.ts", "runtime/types.ts", "session-runtime.ts"].map((file) =>
                        join(boundary.directory, file),
                    ),
                ]);
                const recoveryHostContracts = new Set([
                    ...nativeHostDependencies,
                    ...(workflow
                        ? [join(workflow.directory, "checkout.ts"), join(workflow.directory, "publication-runtime.ts")]
                        : []),
                ]);
                const productionFiles = new Set(files.filter((file) => isPublicFile(boundary, file)));
                for (const file of productionFiles) {
                    for (const { target } of fileDependencies.get(file) ?? []) {
                        if (fileDependencies.has(target) && !contains(rootSource, target)) productionFiles.add(target);
                    }
                }
                // The SSH wire shares type contracts with the Session export and Workflow format.
                // Follow executable imports to keep the native worker and bridge independent.
                const runtimeDependencies = new Map(
                    [...fileDependencies].map(([file, edges]) => [file, edges.filter((edge) => !edge.typeOnly)]),
                );
                // A type reference to an existing host contract does not load its managed implementation.
                const nativeBuilderDependencies = new Map(
                    [...fileDependencies].map(([file, edges]) => [
                        file,
                        edges.filter(({ target, typeOnly }) => !typeOnly || !nativeHostDependencies.has(target)),
                    ]),
                );
                const sshDirectory = join(boundary.directory, "remote");
                const sshEntries = files.filter(
                    (file) => file === join(boundary.directory, "remote.ts") || contains(sshDirectory, file),
                );
                const leanSessionEntries = [
                    ...sshEntries,
                    ...["contract.ts", "events.ts", "interactions.ts", "live/messages.ts", "live/projection.ts"].map(
                        (file) => join(boundary.directory, file),
                    ),
                ];
                return [
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter(
                            (file) =>
                                file === join(boundary.directory, "persistence.ts") || contains(persistence, file),
                        ),
                        fileDependencies,
                    ),
                    ...checkRootSourceDependencies(root, rootSource, boundary, sshEntries, runtimeDependencies),
                    ...[
                        { directory: rootSource, label: "root src/" },
                        { directory: apps, label: "apps/" },
                    ].flatMap(({ directory, label }) =>
                        checkRootSourceDependencies(
                            root,
                            directory,
                            boundary,
                            files.filter((file) => savedPlanReviewFiles.has(file)),
                            fileDependencies,
                            (target) => contains(boundary.directory, target) && !reviewHostContracts.has(target),
                            label,
                        ),
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => isMcpTurnFile(file) || isClaudeCliFile(file)),
                        runtimeDependencies,
                    ),
                    ...[
                        { directory: mcpTurnDirectory, label: "native Session MCP turn code" },
                        { directory: claudeCliDirectory, label: "native Claude CLI execution" },
                    ].flatMap(({ directory, label }) =>
                        directory
                            ? checkRootSourceDependencies(
                                  root,
                                  directory,
                                  boundary,
                                  leanSessionEntries,
                                  runtimeDependencies,
                                  () => true,
                                  label,
                              )
                            : [],
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => file === join(boundary.directory, "image-attachments.ts")),
                        fileDependencies,
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => contains(join(boundary.directory, "mcp"), file) && !isMcpTurnFile(file)),
                        fileDependencies,
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => file === nativeRequestGuardEntry),
                        runtimeDependencies,
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter(isNativeCapabilityFile),
                        fileDependencies,
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => isNativePiHookFile(file) && !isTestFile(file)),
                        runtimeDependencies,
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter(isNativeFileShellFile),
                        fileDependencies,
                    ),
                    ...[nativeFileShellEntryFile, nativeFileShellDirectory].flatMap((target) =>
                        target
                            ? checkRootSourceDependencies(
                                  root,
                                  target,
                                  boundary,
                                  leanSessionEntries,
                                  runtimeDependencies,
                                  () => true,
                                  "native file and Bash tool bindings",
                              )
                            : [],
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => file === userInterviewEntry),
                        fileDependencies,
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => file === nativeAgentTurnsFile || isNativeCompositionFile(file)),
                        nativeBuilderDependencies,
                        (target) => !nativeAgentTurnSupportFiles.has(target),
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => nativeAgentTurnSupportFiles.has(file)),
                        nativeBuilderDependencies,
                    ),
                    ...(nativeAgentTurnsFile
                        ? checkRootSourceDependencies(
                              root,
                              nativeAgentTurnsFile,
                              boundary,
                              leanSessionEntries,
                              runtimeDependencies,
                              () => true,
                              "native Agent turns",
                          )
                        : []),
                    ...nativeCompositionPaths.flatMap((target) =>
                        checkRootSourceDependencies(
                            root,
                            target,
                            boundary,
                            leanSessionEntries,
                            runtimeDependencies,
                            () => true,
                            "native Session composition",
                        ),
                    ),
                    ...(userInterviewEntry
                        ? checkRootSourceDependencies(
                              root,
                              userInterviewEntry,
                              boundary,
                              leanSessionEntries,
                              runtimeDependencies,
                              () => true,
                              "native Session interview execution",
                          )
                        : []),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter(isNativePlanSubmissionFile),
                        fileDependencies,
                    ),
                    ...[nativePlanSubmissionFile, nativePlanSubmissionDirectory].flatMap((target) =>
                        target
                            ? checkRootSourceDependencies(
                                  root,
                                  target,
                                  boundary,
                                  leanSessionEntries,
                                  runtimeDependencies,
                                  () => true,
                                  "native Plan submission",
                              )
                            : [],
                    ),
                    ...[nativePiHookEntry, nativePiHookDirectory].flatMap((target) =>
                        target
                            ? checkRootSourceDependencies(
                                  root,
                                  target,
                                  boundary,
                                  leanSessionEntries,
                                  runtimeDependencies,
                                  () => true,
                                  "built-in native Pi hooks",
                              )
                            : [],
                    ),
                    ...(nativeCapabilityDirectory
                        ? [nativeCapabilityDirectory, ...nativeCapabilityEntries].flatMap((target) =>
                              checkRootSourceDependencies(
                                  root,
                                  target,
                                  boundary,
                                  files.filter((file) => remoteSaveFiles.has(file)),
                                  runtimeDependencies,
                                  () => true,
                                  "native Session capability execution",
                              ),
                          )
                        : []),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => file === nativePromptCompactionEntry),
                        runtimeDependencies,
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter(isNativeCommandFile),
                        runtimeDependencies,
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => nativePlanReviewFiles.has(file)),
                        runtimeDependencies,
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => nativeEpicGateFiles.has(file)),
                        runtimeDependencies,
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        attemptAndCheckpointOwners,
                        fileDependencies,
                        (target) => !nativeHostDependencies.has(target),
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => sessionRecoveryFiles.has(file)),
                        fileDependencies,
                        (target) => !recoveryHostContracts.has(target),
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => file === sessionRolloverFile),
                        fileDependencies,
                        (target) => target !== join(boundary.directory, "hosted-session.ts"),
                    ),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => nativeRecorderFiles.has(file)),
                        fileDependencies,
                        (target) => !nativeHostDependencies.has(target),
                    ),
                    // Follow test-only imports until they reach code used by an existing production entry point.
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => isTestFile(file) && !contains(persistence, file)),
                        fileDependencies,
                        (target) => !productionFiles.has(target),
                    ),
                ];
            }
            if (boundary.name === "@runwield/workflow") {
                const independentEntries = [
                    "checkout-progress.ts",
                    "execution-preferences.ts",
                    "execution-setup.ts",
                    "execution-start.ts",
                    "implementation-checkpoint.ts",
                    "metrics.ts",
                    "plan-actions.ts",
                    "prompts.ts",
                    "publication-runtime.ts",
                    "segment-handoff.ts",
                    "validation-attempt.ts",
                    "validation-command.ts",
                    "validation-execution-context.ts",
                    "validation-feedback.ts",
                    "validation-host-composition.ts",
                    "validation-host-evidence.ts",
                    "validation-host-recorder.ts",
                    "validation-lifecycle.ts",
                    "validation-recovery.ts",
                ].map((entry) => join(boundary.directory, entry));
                const workerEntries = ["checkout.ts", "project-host.ts", "legacy-checkout.ts"].map((entry) =>
                    join(boundary.directory, entry),
                );
                const validationExecutionFiles = files.filter(
                    (file) => workflowValidationExecution.has(file) || isTestFile(file),
                );
                return [
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter(
                            (file) => independentEntries.includes(file) || validationExecutionFiles.includes(file),
                        ),
                        fileDependencies,
                    ),
                    ...(session
                        ? checkRootSourceDependencies(
                              root,
                              session.directory,
                              boundary,
                              files.filter(
                                  (file) =>
                                      workerEntries.includes(file) ||
                                      workflowMetricsFiles.has(file) ||
                                      validationExecutionFiles.includes(file) ||
                                      file === join(boundary.directory, "implementation-checkpoint.ts") ||
                                      file === workflowPlanActions ||
                                      file === workflowValidationComposition ||
                                      file === workflowSetup ||
                                      file === workflowStart ||
                                      file === workflowValidationContext ||
                                      file === workflowValidationRecovery ||
                                      [
                                          "validation-attempt.ts",
                                          "validation-feedback.ts",
                                          "validation-host-evidence.ts",
                                          "validation-host-recorder.ts",
                                          "validation-lifecycle.ts",
                                      ].some((entry) => file === join(boundary.directory, entry)),
                              ),
                              fileDependencies,
                              undefined,
                              "Session Runtime",
                          )
                        : []),
                    ...checkRootSourceDependencies(
                        root,
                        rootSource,
                        boundary,
                        files.filter((file) => file === workflowCheckout),
                        fileDependencies,
                    ),
                ];
            }
            if (!INDEPENDENT_PACKAGES.has(boundary.name)) return [];
            return [
                ...checkRootSourceDependencies(root, rootSource, boundary, files, fileDependencies),
                ...checkPackageCycles(root, boundary, graph),
            ];
        });

        // Keep the narrower diagnostics for restricted host surfaces. Check
        // every file in Session Runtime and Workflow for additional root edges.
        for (const boundary of [session, workflow]) {
            if (!boundary) continue;
            const rootEdges = new Set(
                diagnostics
                    .filter(({ message }) => message.startsWith(`${boundary.name} depends on root src/:`))
                    .map(({ file, line }) => `${file}:${line}`),
            );
            for (const diagnostic of checkRootSourceDependencies(
                root,
                rootSource,
                boundary,
                filesByOwner.get(boundary) ?? [],
                fileDependencies,
            )) {
                if (!rootEdges.has(`${diagnostic.file}:${diagnostic.line}`)) diagnostics.push(diagnostic);
            }
            diagnostics.push(...checkPackageCycles(root, boundary, graph));
        }
        return diagnostics;
    }

    return {
        lint,
        checkIndependence: () => [...checkIndependence(), ...checkWorkspaceBrowserImports()],
    };
}
