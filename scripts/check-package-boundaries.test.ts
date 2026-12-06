import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { createPackageBoundaryLint, PACKAGE_SOURCE_PATTERN } from "./check-package-boundaries.ts";

interface RepositoryFiles {
    [file: string]: string;
}

async function makeRepository(context: TestContext, extraFiles: RepositoryFiles = {}) {
    const root = await mkdtemp(join(tmpdir(), "package-boundaries-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const alpha = "packages/alpha";
    const files = {
        "tsconfig.json": JSON.stringify({
            compilerOptions: {
                module: "Preserve",
                moduleResolution: "Bundler",
                paths: { "alpha-alias": [`./${alpha}/src/private.ts`] },
            },
            files: [`${alpha}/src/index.ts`],
        }),
        "workspace/tsconfig.json": JSON.stringify({
            extends: "../tsconfig.json",
            compilerOptions: { paths: { "workspace-alpha-alias": [`../${alpha}/src/private.ts`] } },
        }),
        [`${alpha}/package.json`]: JSON.stringify({
            name: "@sample/alpha",
            exports: {
                ".": { import: "./src/index.ts", types: "./src/index.d.ts" },
                "./public": "./src/public.ts",
                "./features/*": "./src/features/*.ts",
                "./features/private": null,
                "./features/internal/*": null,
            },
        }),
        [`${alpha}/src/index.ts`]: "export {};",
        [`${alpha}/src/private.ts`]: "export {};",
        "packages/plans/package.json": JSON.stringify({ name: "@runwield/plans", exports: "./index.ts" }),
        "packages/plans/index.ts": "export {};",
        "packages/beta/package.json": JSON.stringify({ name: "beta", exports: "./entry.ts" }),
        "packages/plugin/package.json": JSON.stringify({
            name: "@sample/plugin",
            files: ["exporter.ts"],
            wld: { metricsExporter: { entry: "./exporter.ts" } },
        }),
        ...extraFiles,
    };
    for (const [file, content] of Object.entries(files)) {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), content);
    }
    await symlink(join(root, alpha), join(root, "alpha-link"), "junction");
    const { lint, checkIndependence } = await createPackageBoundaryLint(root, Object.keys(files));
    const lintRepository = () => {
        const fileDiagnostics = Object.entries(files).flatMap(([file, source]) =>
            PACKAGE_SOURCE_PATTERN.test(file) ? lint(source, file) : [],
        );
        return [...fileDiagnostics, ...checkIndependence()];
    };
    return { root, lint, lintRepository };
}

test("checks private package specifiers and paths in runtime, type, and reexport syntax", async (context) => {
    const { root, lint } = await makeRepository(context);
    const source = [
        'import "@sample/alpha/src/private.ts";',
        'export * from "../packages/alpha/src/private.ts";',
        'export type Private = import("alpha-alias").Private;',
        'import fromCjs = require("../packages/alpha/src/private.ts");',
        "void import(`@sample/alpha/features/private`);",
        'module.require("../packages/alpha/src/private.ts");',
        'require("../packages/alpha/src/private.ts?raw");',
        'import "../packages/alpha/src/features/private.ts";',
        'import "@sample/alpha/features/internal/path";',
        'import "@sample/alpha/package.json";',
        `import ${JSON.stringify(pathToFileURL(join(root, "packages/alpha/src/private.ts")).href)};`,
        'import "../alpha-link/src/private.ts";',
    ].join("\n");

    const diagnostics = lint(source, "scripts/example.ts");
    assert.deepEqual(
        diagnostics.map(({ line }) => line),
        Array.from({ length: 12 }, (_, index) => index + 1),
    );
    assert.match(diagnostics[0].message, /@sample\/alpha\/src\/private\.ts.*packages\/alpha\/package\.json/);
    assert.equal(lint('import "../alpha/src/private.ts";', "packages/beta/test.ts").length, 1);
    assert.equal(
        lint(
            '/** @import { Private } from "@sample/alpha/src/private.ts" */\nexport const value = 1;',
            "src/example.js",
        ).length,
        1,
    );
});

test("preserves declared entry points, package-local paths and unrelated imports", async (context) => {
    const { lint } = await makeRepository(context);
    const source = [
        'import "@sample/alpha";',
        'import "@sample/alpha/public";',
        'export * from "@sample/alpha/features/visible";',
        'export * from "../packages/alpha/src/features/visible.ts";',
        'import "../packages/alpha/src/index.d.ts";',
        'import "../packages/plugin/exporter.ts";',
        'void import("beta");',
        'import "@sample/alpha-other/src/private.ts";',
        'import "node:fs";',
        '// import "../packages/alpha/src/private.ts";',
        'export const example = `import "../packages/alpha/src/private.ts";`;',
    ].join("\n");

    assert.deepEqual(lint(source, "src/example.ts"), []);
    assert.deepEqual(lint('import "./private.ts";', "packages/alpha/src/index.ts"), []);
    assert.deepEqual(lint('import "./xyz.ts";', "packages/beta/example.ts"), []);
});

test("packages cannot import applications through paths or aliases", async (context) => {
    const { lint } = await makeRepository(context, {
        "packages/beta/tsconfig.json": JSON.stringify({
            extends: "../../tsconfig.json",
            compilerOptions: { paths: { "tui-api": ["../../apps/tui/api.ts"] } },
        }),
        "apps/tui/api.ts": "export type UiApi = string;",
    });
    const source = [
        'import "../../apps/tui/api.ts";',
        'import type { UiApi } from "tui-api";',
        'export * from "../../apps/tui/api.ts";',
    ].join("\n");
    assert.deepEqual(
        lint(source, "packages/beta/consumer.ts").map(({ line, message }) => [line, message]),
        [1, 2, 3].map((line) => [line, "Packages cannot import apps/."]),
    );
    assert.deepEqual(lint('import "../../apps/tui/api.ts";', "packages/standalone/helper.ts").length, 1);
    assert.deepEqual(lint('import "../tui/api.ts";', "apps/cli/cli.ts"), []);
});

test("requires the public HTTP server entry after the former source file is removed", async (context) => {
    const { lint } = await makeRepository(context, {
        "packages/resources/package.json": JSON.stringify({
            name: "@runwield/resources",
            exports: { "./http-server": "./http-server.ts" },
        }),
        "packages/resources/http-server.ts": "export {};",
    });
    const file = "scripts/listen.ts";
    const source = [
        'import type { HttpServer } from "../src/shared/http-server.ts";',
        'void import("../src/shared/http-server");',
        'export { serveHttp } from "../src/shared/http-server.js";',
        'import { serveHttp } from "@runwield/resources/http-server";',
    ].join("\n");
    const message = "Import the HTTP server from @runwield/resources/http-server.";
    assert.deepEqual(
        lint(source, file),
        [1, 2, 3].map((line) => ({ file, line, message })),
    );
});

test("requires the Workflow prompts entry after removing the application modules", async (context) => {
    const entry = "@runwield/workflow/prompts";
    const { lint } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./prompts": "./prompts.ts" },
        }),
        "packages/workflow/prompts.ts": "export {};",
    });
    const file = "scripts/review.ts";
    const source = [
        'import type { ReAnchorContext } from "../src/shared/workflow/workflow-prompts.ts";',
        'void import("../src/shared/workflow/engineer-plan-projection");',
        'export { projectEngineerPlanBody } from "../src/shared/workflow/engineer-plan-projection.js";',
        `import { workflowPrompts } from "${entry}";`,
    ].join("\n");
    assert.deepEqual(
        lint(source, file),
        [1, 2, 3].map((line) => ({ file, line, message: `Import Workflow prompts from ${entry}.` })),
    );
});

test("requires Session Runtime host entries after moving interactive workflow files", async (context) => {
    const entry = "@runwield/session-runtime/host/interactive-workflow";
    const { lint } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./host/interactive-workflow": "./interactive-workflow.ts" },
        }),
        "packages/session-runtime/interactive-workflow.ts": "export {};",
    });
    const file = "scripts/native-flow.ts";
    const source = [
        'import type { ExecutePlanOptions } from "../src/shared/workflow/plan-executor.ts";',
        'void import("../src/shared/workflow/workflow");',
        'import { executePlan } from "../packages/session-runtime/interactive-workflow.ts";',
        'import { resolveWorkRecordSupersessionProposalsWithUi } from "../src/shared/workflow/validation-helpers.ts";',
        'import { runRootTurnUntilRootWorkflowEvent } from "../src/shared/session/agent-switching.ts";',
        `import { executePlan } from "${entry}";`,
    ].join("\n");
    const diagnostics = lint(source, file);
    assert.deepEqual(
        diagnostics.map(({ line }) => line),
        [1, 2, 3, 4, 5],
    );
    assert.equal(diagnostics[0].message, `Import from ${entry}.`);
    assert.match(diagnostics[1].message, /host\/interactive-workflow.*host\/workflow-results/);
    assert.equal(diagnostics[2].message, `Import from ${entry}.`);
    assert.match(diagnostics[3].message, /host\/validation.*host\/work-records.*work-record-supersession.ts/);
    assert.match(diagnostics[4].message, /host\/active-agent.*Root workflow turns are private/);
});

test("directs former orchestrator imports to their Session Runtime host entries", async (context) => {
    const { lint } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: {
                "./host/interactive-workflow": "./interactive-workflow.ts",
                "./host/workflow-results": "./workflow-results.ts",
                "./host/validation": "./interactive-validation.ts",
            },
        }),
        "packages/session-runtime/interactive-workflow.ts": "export {};",
        "packages/session-runtime/workflow-results.ts": "export {};",
        "packages/session-runtime/interactive-validation.ts": "export {};",
    });
    const file = "scripts/orchestrate.ts";
    const source = [
        'import { dispatchPostTriage } from "../src/shared/workflow/orchestrator.ts";',
        'import { readLatestTriageOutcome } from "../src/shared/workflow/orchestrator.ts";',
        'import { runMechanicalValidation } from "../src/shared/workflow/orchestrator.ts";',
        'import { dispatchPostTriage } from "@runwield/session-runtime/host/interactive-workflow";',
        'import { readLatestTriageOutcome } from "@runwield/session-runtime/host/workflow-results";',
        'import { runMechanicalValidation } from "@runwield/session-runtime/host/validation";',
    ].join("\n");
    const diagnostics = lint(source, file);
    assert.deepEqual(
        diagnostics.map(({ line }) => line),
        [1, 2, 3],
    );
    assert.match(diagnostics[0].message, /host\/interactive-workflow for interactive routing/);
    assert.match(diagnostics[1].message, /host\/workflow-results for transcript readers/);
    assert.match(diagnostics[2].message, /host\/validation for runMechanicalValidation/);
});

test("keeps Workflow source retired and resolves reporting and presentation through their owners", async (context) => {
    const { lint } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./usage-reporting": "./usage-reporting.ts" },
        }),
        "packages/workflow/usage-reporting.ts": "export {};",
        "packages/workflow-presentation/package.json": JSON.stringify({
            name: "@runwield/workflow-presentation",
            exports: {
                ".": "./workflow-presentation.ts",
                "./validation-progress": "./validation-progress-presentation.ts",
            },
        }),
        "packages/workflow-presentation/workflow-presentation.ts": "export {};",
        "packages/workflow-presentation/validation-progress-presentation.ts": "export {};",
    });
    const file = "apps/tui/progress.ts";
    const source = [
        'import "../../src/shared/workflow/usage-reporting.ts";',
        'import type { WorkflowPresentation } from "../../src/shared/workflow/workflow-presentation";',
        'void import("../../src/shared/workflow/validation-progress-presentation.ts");',
        'void import("../../src/shared/workflow/removed-adapter.ts");',
        'import "@runwield/workflow/usage-reporting";',
        'import type { WorkflowPresentation } from "@runwield/workflow-presentation";',
        'import "@runwield/workflow-presentation/validation-progress";',
    ].join("\n");
    assert.deepEqual(lint(source, file), [
        { file, line: 1, message: "Import from @runwield/workflow/usage-reporting." },
        { file, line: 2, message: "Import from @runwield/workflow-presentation." },
        { file, line: 3, message: "Import from @runwield/workflow-presentation/validation-progress." },
        {
            file,
            line: 4,
            message: "Use the owning package or application outside the retired src/shared/workflow directory.",
        },
    ]);
    assert.equal(lint("export {};", "src/shared/workflow/reintroduced.ts").length, 1);
});

test("keeps Session Runtime and Workflow independent from application imports", async (context) => {
    const { lintRepository } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { ".": "./index.ts" },
        }),
        "packages/session-runtime/index.ts": 'export { host } from "./host.ts";',
        "packages/session-runtime/host.ts": 'export type Host = import("../../src/example.ts").Host;',
        "packages/workflow/package.json": JSON.stringify({ name: "@runwield/workflow", exports: "./index.ts" }),
        "packages/workflow/index.ts": 'export const load = () => import("../../src/example.ts");',
        "src/example.ts": "export interface Host { name: string }",
    });
    const diagnostics = lintRepository();
    assert.ok(diagnostics.some(({ message }) => message.startsWith("@runwield/session-runtime depends on root src/:")));
    assert.ok(diagnostics.some(({ message }) => message.startsWith("@runwield/workflow depends on root src/:")));
});

for (const [domain, formatDirectory, format] of [
    ["plans", "storage-format", "@runwield/plan-storage-format"],
    ["workflow", "publication-format", "@runwield/workflow-publication-format"],
]) {
    const parent = `packages/${domain}`;
    const nested = `${parent}/${formatDirectory}`;

    test(`${format} and its containing package enforce their own export boundaries`, async (context) => {
        const { lint } = await makeRepository(context, {
            [`${parent}/package.json`]: JSON.stringify({
                name: `@runwield/${domain}`,
                exports: { ".": "./index.ts", "./private-format": `./${formatDirectory}/private.ts` },
            }),
            [`${parent}/index.ts`]: "export {};",
            [`${parent}/private.ts`]: "export {};",
            [`${nested}/package.json`]: JSON.stringify({ name: format, exports: "./index.ts" }),
            [`${nested}/index.ts`]: "export {};",
            [`${nested}/private.ts`]: "export {};",
        });

        assert.deepEqual(lint('import "./private.ts";', `${nested}/index.ts`), []);
        assert.deepEqual(lint('import "./private.ts";', `${parent}/index.ts`), []);
        assert.deepEqual(lint(`import "${format}";`, `${parent}/index.ts`), []);

        const parentImports = [
            `import "./${formatDirectory}/private.ts";`,
            `import "${format}/private.ts";`,
            `import "@runwield/${domain}/private-format";`,
        ].join("\n");
        assert.deepEqual(lint(parentImports, `${parent}/index.ts`), [
            {
                file: `${parent}/index.ts`,
                line: 1,
                message: `Private import "./${formatDirectory}/private.ts" from ${format}. Use an entry point declared in ${nested}/package.json.`,
            },
            {
                file: `${parent}/index.ts`,
                line: 2,
                message: `Private import "${format}/private.ts" from ${format}. Use an entry point declared in ${nested}/package.json.`,
            },
            {
                file: `${parent}/index.ts`,
                line: 3,
                message: `Private import "@runwield/${domain}/private-format" from ${format}. Use an entry point declared in ${nested}/package.json.`,
            },
        ]);
        assert.deepEqual(lint('import "../private.ts";', `${nested}/index.ts`), [
            {
                file: `${nested}/index.ts`,
                line: 1,
                message: `Private import "../private.ts" from @runwield/${domain}. Use an entry point declared in ${parent}/package.json.`,
            },
        ]);
        assert.deepEqual(lint(`export * from "${format}";`, "src/example.ts"), [
            {
                file: "src/example.ts",
                line: 1,
                message: `Application code re-exports "${format}". Consumers must import ${format} directly.`,
            },
        ]);
    });

    test(`${format} participates in the independence checks as a separate package`, async (context) => {
        const parentName = `@sample/${domain}`;
        const { lintRepository } = await makeRepository(context, {
            [`${parent}/package.json`]: JSON.stringify({ name: parentName, exports: "./index.ts" }),
            [`${parent}/index.ts`]: `import "${format}";`,
            [`${nested}/package.json`]: JSON.stringify({ name: format, exports: "./index.ts" }),
            [`${nested}/index.ts`]: `import "${parentName}";`,
            [`${nested}/validation.test.ts`]: 'import "../../../src/app.ts";',
            "src/app.ts": "export {};",
        });
        assert.deepEqual(lintRepository(), [
            {
                file: `${nested}/validation.test.ts`,
                line: 1,
                message: `${format} depends on root src/: ${nested}/validation.test.ts -> src/app.ts.`,
            },
            {
                file: `${parent}/index.ts`,
                line: 1,
                message: `Package dependency cycle from ${format}: ${format} -> ${parentName} -> ${format}.`,
            },
        ]);
    });
}

test("checks Langfuse exporter tests through repository test support", async (context) => {
    const exporter = "packages/langfuse-exporter";
    const fixture = "test-support/destination.ts";
    const testFile = `${exporter}/protocol.test.ts`;
    const { lintRepository } = await makeRepository(context, {
        [`${exporter}/package.json`]: JSON.stringify({
            name: "@runwield/langfuse-exporter",
            wld: { metricsExporter: { entry: "./exporter.ts" } },
        }),
        [`${exporter}/exporter.ts`]: "export {};",
        [testFile]: 'import "../../test-support/destination.ts";',
        [fixture]: 'export type { Destination } from "../src/app.ts";',
        "src/app.ts": "export type Destination = string;",
        "src/export-test.ts": 'import "../packages/langfuse-exporter/exporter.ts";',
    });

    assert.deepEqual(lintRepository(), [
        {
            file: fixture,
            line: 1,
            message: `@runwield/langfuse-exporter depends on root src/: ${testFile} -> ${fixture} -> src/app.ts.`,
        },
    ]);
});

test("checks Session Runtime tests and their repository helpers", async (context) => {
    const runtime = "packages/session-runtime";
    const testFile = `${runtime}/replay.test.ts`;
    const fixture = "test-support/replay.ts";
    const localFixture = `${runtime}/fixtures/replay.ts`;
    const runtimeReader = `${runtime}/native-reader.ts`;
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({ name: "@runwield/session-runtime", exports: "./index.ts" }),
        [`${runtime}/index.ts`]: 'import "./native-reader.ts";',
        [runtimeReader]: 'import "../../src/native-host.ts";',
        [`${runtime}/persistence/store.test.ts`]: 'import "../index.ts";',
        [testFile]: [
            'import "./index.ts";',
            'import "./native-reader.ts";',
            'import "./fixtures/replay.ts";',
            'import "../../test-support/replay.ts";',
            'type Direct = import("../../src/direct.ts").Direct;',
        ].join("\n"),
        [fixture]: 'export type { Replay } from "../src/replay.ts";',
        [localFixture]: 'export type { Record } from "../../../src/record.ts";',
        "src/direct.ts": "export type Direct = string;",
        "src/native-host.ts": "export {};",
        "src/replay.ts": "export type Replay = string;",
        "src/record.ts": "export type Record = string;",
    });

    assert.deepEqual(lintRepository(), [
        {
            file: runtimeReader,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${runtime}/persistence/store.test.ts -> ${runtime}/index.ts -> ${runtimeReader} -> src/native-host.ts.`,
        },
        {
            file: testFile,
            line: 5,
            message: `@runwield/session-runtime depends on root src/: ${testFile} -> src/direct.ts.`,
        },
        {
            file: localFixture,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${testFile} -> ${localFixture} -> src/record.ts.`,
        },
        {
            file: fixture,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${testFile} -> ${fixture} -> src/replay.ts.`,
        },
    ]);
});

test("Session Runtime production code uses its persistence contracts without importing owner coordination", async (context) => {
    const runtime = "packages/session-runtime";
    const operations = `${runtime}/runtime/managed-operations.ts`;
    const lifecycle = `${runtime}/runtime/lifecycle.ts`;
    const current = `${runtime}/runtime/persistence-contracts.ts`;
    const activationAdapter = "src/shared/owner-coordination/session-activations.ts";
    const catalogAdapter = "src/shared/owner-coordination/sessions.ts";
    const diagnostic = "Session Runtime must use its persistence contracts without importing owner coordination.";
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { ".": "./index.ts", "./persistence": "./persistence.ts" },
        }),
        [`${runtime}/index.ts`]: [
            'export type { Proof } from "./runtime/managed-operations.ts";',
            'export type { Session } from "./runtime/lifecycle.ts";',
            'export type { OwnedContract } from "./runtime/persistence-contracts.ts";',
        ].join("\n"),
        [`${runtime}/persistence.ts`]: [
            "export type FileActivationProof = string;",
            "export type CatalogedSession = { id: string };",
        ].join("\n"),
        [operations]:
            'export type Proof = import("../../../src/shared/owner-coordination/session-activations.ts").ActivationProof;',
        [lifecycle]:
            'export type Session = import("../../../src/shared/owner-coordination/sessions.ts").CatalogedSession;',
        [current]: [
            'import type { CatalogedSession, FileActivationProof } from "@runwield/session-runtime/persistence";',
            "export type OwnedContract = { session: CatalogedSession; proof: FileActivationProof };",
        ].join("\n"),
        [activationAdapter]: [
            'import type { FileActivationProof } from "@runwield/session-runtime/persistence";',
            "export type ActivationProof = FileActivationProof;",
        ].join("\n"),
        [catalogAdapter]: [
            'import type { CatalogedSession as PersistenceSession } from "@runwield/session-runtime/persistence";',
            "export type CatalogedSession = PersistenceSession;",
        ].join("\n"),
    });

    assert.deepEqual(lintRepository(), [
        { file: operations, line: 1, message: diagnostic },
        { file: lifecycle, line: 1, message: diagnostic },
        {
            file: operations,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${operations} -> ${activationAdapter}.`,
        },
        {
            file: lifecycle,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${lifecycle} -> ${catalogAdapter}.`,
        },
    ]);
});

test("Session Runtime request attempts and Pair checkpoints cannot use root src/ relays", async (context) => {
    const runtime = "packages/session-runtime";
    const requests = `${runtime}/request-attempts.ts`;
    const checkpoints = `${runtime}/pair-checkpoints.ts`;
    const helper = `${runtime}/pair-helper.ts`;
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./request-attempts": "./request-attempts.ts", "./pair-checkpoints": "./pair-checkpoints.ts" },
        }),
        [requests]: 'import type { Entry } from "../../src/request.ts"; export type Attempt = Entry;',
        [checkpoints]: 'export { read } from "./pair-helper.ts";',
        [helper]: 'export { read } from "../../src/checkpoint.ts";',
        "src/request.ts": "export type Entry = string;",
        "src/checkpoint.ts": "export const read = () => null;",
    });

    assert.deepEqual(lintRepository(), [
        {
            file: requests,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${requests} -> src/request.ts.`,
        },
        {
            file: helper,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${checkpoints} -> ${helper} -> src/checkpoint.ts.`,
        },
    ]);
});

test("independence checks start from files owned by the exact package", async (context) => {
    const parent = "packages/project-runtime";
    const nested = `${parent}/internal`;
    const { lintRepository } = await makeRepository(context, {
        [`${parent}/package.json`]: JSON.stringify({ name: "@runwield/project-runtime", exports: "./index.ts" }),
        [`${parent}/index.ts`]: "export {};",
        [`${nested}/package.json`]: JSON.stringify({ name: "internal", exports: "./index.ts" }),
        [`${nested}/index.ts`]: 'import "../../../src/app.ts";',
        "src/app.ts": "export {};",
    });
    assert.deepEqual(lintRepository(), []);
});

test("does not treat dependencies installed under a package as first-party packages", async (context) => {
    const { lint } = await makeRepository(context, {
        "packages/alpha/node_modules/installed/package.json": JSON.stringify({
            name: "installed",
            exports: "./index.ts",
        }),
    });
    assert.deepEqual(lint('import "installed/private.ts";', "src/example.ts"), []);
});

test("checks Astro frontmatter and inline browser scripts", async (context) => {
    const { lint } = await makeRepository(context);
    const source = [
        "---",
        'import "@sample/alpha/src/private.ts";',
        "---",
        "<p>See @sample/alpha/src/private.ts for an example.</p>",
        "<script>",
        '  void import("../../packages/alpha/src/private.ts");',
        '  void import("workspace-alpha-alias");',
        "</script>",
    ].join("\n");
    assert.deepEqual(
        lint(source, "workspace/pages/example.astro").map(({ line }) => line),
        [2, 6, 7],
    );
});

test("checks executable Astro template expressions and skips literal markup", async (context) => {
    const { lint } = await makeRepository(context);
    const source = [
        "<p>Résumé</p>",
        '<p>{(await import("../packages/alpha/src/private.ts")).value.length}</p>',
        '<p title={(await import("@sample/alpha/src/private.ts")).label} />',
        '<p>{true && <span>{require("alpha-alias").value}</span>}</p>',
        '<p>{null as import("@sample/alpha/src/private.ts").Private}</p>',
        "<p>{await import(`@sample/alpha/src/private.ts`)}</p>",
        '<p>{await import("@sample/alpha")}</p>',
        "<p>{await import(",
        '  "@sample/alpha/src/private.ts"',
        ")}</p>",
        '<!-- {import("@sample/alpha/src/private.ts")} -->',
        "<p title='import(\"@sample/alpha/src/private.ts\")'>literal</p>",
    ].join("\n");
    assert.deepEqual(
        lint(source, "src/example.astro").map(({ line }) => line),
        [2, 3, 4, 5, 6, 9],
    );
});

test("applications consume extracted packages through their declared entry points", async (context) => {
    const { lint } = await makeRepository(context);
    const source = [
        'export * from "@runwield/plans";',
        'export type { PlanId } from "../packages/plans/index.ts";',
        'import { plans } from "@runwield/plans";',
        'export { adapt } from "./plan-adapter.ts";',
    ].join("\n");
    const diagnostics = lint(source, "src/plan-store.ts");
    assert.deepEqual(
        diagnostics.map(({ line }) => line),
        [1, 2],
    );
    assert.match(diagnostics[0].message, /Consumers must import @runwield\/plans directly/);
    assert.deepEqual(lint('export * from "@runwield/plans";', "packages/beta/entry.ts"), []);
});

test("application re-exports follow imported bindings to their package and report the export line", async (context) => {
    const { lint } = await makeRepository(context);
    const source = [
        "export type { LocalId as PublicId };",
        'import type { PlanId as LocalId } from "../packages/plans/index.ts";',
        'import { plans } from "@runwield/plans";',
        "export { plans as registry };",
        'import * as domain from "@runwield/plans";',
        "export default (domain);",
        'import adapter from "./adapter.ts";',
        "export { adapter };",
        "export function read(id: LocalId) { return plans.read(id); }",
        'import defaultExport from "@runwield/plans";',
        "export { defaultExport };",
        'import moduleBinding = require("@runwield/plans");',
        "export { moduleBinding as planModule };",
        'export { plans as externalPlans } from "./adapter.ts";',
        'const { plans: loaded } = require("@runwield/plans");',
        "export { loaded };",
        'const loadPlans = (await import("@runwield/plans")).plans;',
        "export { loadPlans as dynamicPlans };",
        "const adapted = makeAdapter(plans);",
        "export { adapted };",
        "const alias = plans;",
        "export const planRegistry = alias;",
        "export const derived = makeAdapter(plans);",
        "export const namespacePlans = domain.plans;",
    ].join("\n");
    const diagnostics = lint(source, "src/example.ts");
    assert.deepEqual(
        diagnostics.map(({ line }) => line),
        [1, 4, 6, 11, 13, 16, 18, 22, 24],
    );
    for (const diagnostic of diagnostics)
        assert.match(diagnostic.message, /Consumers must import @runwield\/plans directly/);
    assert.deepEqual(lint(source, "packages/beta/entry.ts"), []);
});

test("independent packages cannot reach root src through aliases, public exports, or other repo files", async (context) => {
    const { lintRepository } = await makeRepository(context, {
        "tsconfig.json": JSON.stringify({
            compilerOptions: {
                module: "Preserve",
                moduleResolution: "Bundler",
                paths: { "beta-alias": ["./packages/beta/entry.ts"], "app-alias": ["./src/app.ts"] },
            },
            files: ["packages/tools/index.ts"],
        }),
        "packages/tools/package.json": JSON.stringify({ name: "@runwield/tools", exports: "./index.ts" }),
        "packages/tools/index.ts": 'import "beta-alias";\nimport "./worker.ts";',
        "packages/tools/worker.ts": '/// <reference path="../../src/legacy.d.ts" />\nexport {};',
        "packages/beta/entry.ts": 'export type { Result } from "../../helpers/result.ts";',
        "helpers/result.ts": 'export type { Result } from "app-alias";',
        "src/app.ts": "export type Result = string;",
        "src/legacy.d.ts": "export {};",
        "packages/workflow/package.json": JSON.stringify({ name: "@runwield/workflow", exports: "./index.ts" }),
        "packages/workflow/index.ts": 'export type { Result } from "../../src/app.ts";',
    });
    assert.deepEqual(lintRepository(), [
        {
            file: "packages/tools/worker.ts",
            line: 1,
            message: "@runwield/tools depends on root src/: packages/tools/worker.ts -> src/legacy.d.ts.",
        },
        {
            file: "helpers/result.ts",
            line: 1,
            message:
                "@runwield/tools depends on root src/: packages/tools/index.ts -> packages/beta/entry.ts -> helpers/result.ts -> src/app.ts.",
        },
        {
            file: "packages/workflow/index.ts",
            line: 1,
            message: "@runwield/workflow depends on root src/: packages/workflow/index.ts -> src/app.ts.",
        },
    ]);
});

for (const domain of [
    "agents",
    "projects",
    "plans",
    "pi-ai",
    "bundled-assets",
    "parsing",
    "resources",
    "session-files",
]) {
    test(`${domain} package tests must use portable fixtures`, async (context) => {
        const directory = `packages/${domain}`;
        const testFile = `${directory}/registry.test.ts`;
        const { lintRepository } = await makeRepository(context, {
            [`${directory}/package.json`]: JSON.stringify({ name: `@runwield/${domain}`, exports: "./index.ts" }),
            [`${directory}/index.ts`]: "export {};",
            [testFile]: [
                'import "../../src/testing/lock.ts";',
                'const childModule = import.meta.resolve("../../src/constants.ts");',
            ].join("\n"),
            "src/testing/lock.ts": "export {};",
            "src/constants.ts": "export {};",
        });
        assert.deepEqual(lintRepository(), [
            {
                file: testFile,
                line: 1,
                message: `@runwield/${domain} depends on root src/: ${testFile} -> src/testing/lock.ts.`,
            },
            {
                file: testFile,
                line: 2,
                message: `@runwield/${domain} depends on root src/: ${testFile} -> src/constants.ts.`,
            },
        ]);
    });
}

test("reports type-only package cycles downstream of an independent package", async (context) => {
    const { lintRepository } = await makeRepository(context, {
        "packages/tools/package.json": JSON.stringify({ name: "@runwield/tools", exports: "./index.ts" }),
        "packages/tools/index.ts": 'export type { Value } from "beta";',
        "packages/beta/entry.ts": 'export type { Value } from "@runwield/plans";',
        "packages/plans/index.ts": 'export type Value = import("../../helpers/value.ts").Value;',
        "helpers/value.ts": 'export type Value = import("../packages/beta/entry.ts").Value;',
    });
    assert.deepEqual(lintRepository(), [
        {
            file: "packages/beta/entry.ts",
            line: 1,
            message: "Package dependency cycle from @runwield/plans: @runwield/plans -> beta -> @runwield/plans.",
        },
        {
            file: "helpers/value.ts",
            line: 1,
            message:
                "Package dependency cycle from @runwield/tools: @runwield/tools -> beta -> @runwield/plans -> beta.",
        },
    ]);
});

test("permits unrelated legacy dependencies and dependencies used only by another package's tests", async (context) => {
    const { lintRepository } = await makeRepository(context, {
        "packages/tools/package.json": JSON.stringify({ name: "@runwield/tools", exports: "./index.ts" }),
        "packages/tools/index.ts": 'export { result } from "beta";',
        "packages/beta/entry.ts": "export const result = 1;",
        "packages/beta/entry.test.ts": 'import "./test-fixture.ts";',
        "packages/beta/test-fixture.ts": 'import "@runwield/tools";\nimport "../../src/app.ts";',
        "packages/legacy/package.json": JSON.stringify({ name: "@sample/legacy", exports: "./index.ts" }),
        "packages/legacy/index.ts": 'import "../../src/app.ts";\nimport "@sample/alpha";',
        "packages/alpha/src/index.ts": 'import "@sample/legacy";',
        "src/app.ts": "export {};",
    });
    assert.deepEqual(lintRepository(), []);
});

test("resolves triple-slash type directives through typeRoots instead of module aliases", async (context) => {
    const { lintRepository } = await makeRepository(context, {
        "tsconfig.json": JSON.stringify({
            compilerOptions: {
                module: "Preserve",
                moduleResolution: "Bundler",
                typeRoots: ["./src/types", "./node_modules/@types"],
                paths: { ambient: ["./src/module.ts"] },
            },
            files: ["packages/tools/index.ts"],
        }),
        "packages/tools/package.json": JSON.stringify({ name: "@runwield/tools", exports: "./index.ts" }),
        "packages/tools/index.ts": [
            '/// <reference types="legacy" />',
            '/// <reference types="ambient" />',
            'import "legacy";',
        ].join("\n"),
        "src/types/legacy/index.d.ts": "export {};",
        "node_modules/legacy/index.d.ts": "export {};",
        "node_modules/@types/ambient/index.d.ts": "export {};",
        "src/module.ts": "export {};",
    });
    assert.deepEqual(lintRepository(), [
        {
            file: "packages/tools/index.ts",
            line: 1,
            message: "@runwield/tools depends on root src/: packages/tools/index.ts -> src/types/legacy/index.d.ts.",
        },
    ]);
});

test("follows a triple-slash type directive through a package symlink", async (context) => {
    const { lintRepository, root } = await makeRepository(context, {
        "tsconfig.json": JSON.stringify({
            compilerOptions: { module: "Preserve", moduleResolution: "Bundler", preserveSymlinks: true },
            files: ["packages/tools/index.ts"],
        }),
        "packages/tools/package.json": JSON.stringify({ name: "@runwield/tools", exports: "./index.ts" }),
        "packages/tools/index.ts": '/// <reference types="legacy" />\nexport {};',
        "src/types/legacy/index.d.ts": "export {};",
        "node_modules/legacy/index.d.ts": "export {};",
    });
    await mkdir(join(root, "node_modules/@types"));
    await symlink(join(root, "src/types/legacy"), join(root, "node_modules/@types/legacy"), "junction");
    assert.deepEqual(lintRepository(), [
        {
            file: "packages/tools/index.ts",
            line: 1,
            message: "@runwield/tools depends on root src/: packages/tools/index.ts -> src/types/legacy/index.d.ts.",
        },
    ]);
});

test("production callers cannot use raw worktree test drivers", async (context) => {
    const { lint } = await makeRepository(context, {
        "packages/project-runtime/package.json": JSON.stringify({
            name: "@runwield/project-runtime",
            exports: { "./test-fixtures": "./test-fixtures.ts" },
        }),
        "packages/project-runtime/test-fixtures.ts": "export {};",
    });
    const source = 'import "@runwield/project-runtime/test-fixtures";';
    assert.match(lint(source, "src/worker.ts")[0].message, /only to qualification and test code/);
    assert.deepEqual(lint(source, "src/worker.test.ts"), []);
});

test("Session live transport stays in the package and off Workspace browser code", async (context) => {
    const runtime = "packages/session-runtime";
    const host = `${runtime}/live/host.ts`;
    const island = "src/ui/workspace/islands/SessionSurface.tsx";
    const browser = "src/ui/workspace/browser/session-commands.ts";
    const react = "src/ui/workspace/react/Session.tsx";
    const server = "src/ui/workspace/server/session-continuation.ts";
    const hostImport = 'import "@runwield/session-runtime/live/host";';
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: {
                "./live/host": "./live/host.ts",
                "./live/messages": "./live/messages.ts",
                "./live/projection": "./live/projection.ts",
            },
        }),
        [host]: 'import "../../../src/transport.ts";',
        [`${runtime}/live/messages.ts`]: "export const buildActiveConversationStatusMessage = () => '';",
        [`${runtime}/live/projection.ts`]: "export type LiveSessionInfo = string;",
        "src/transport.ts": "export {};",
        [island]: [
            hostImport,
            'import type { LiveSessionInfo } from "@runwield/session-runtime/live/projection";',
            'import "../browser/session-commands.ts";',
        ].join("\n"),
        [browser]: [
            'import "@runwield/session-runtime/live/host?raw";',
            'import { buildActiveConversationStatusMessage } from "@runwield/session-runtime/live/messages";',
        ].join("\n"),
        [react]: 'import "../../../../packages/session-runtime/live/host.ts";',
        [server]: hostImport,
    });

    assert.deepEqual(lintRepository(), [
        { file: host, line: 1, message: "Session live transport and availability cannot import root src/." },
        {
            file: host,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${host} -> src/transport.ts.`,
        },
        ...[island, browser, react].map((file) => ({
            file,
            line: 1,
            message: "Workspace browser code uses the browser-safe Session live projection and messages entries.",
        })),
    ]);
});

test("managed SSH save isolates the worker and exposes only the native host entry", async (context) => {
    const remote = "packages/session-runtime/remote";
    const worker = `${remote}/session-save-worker.ts`;
    const browser = "src/ui/workspace/browser/session-commands.ts";
    const island = "src/ui/workspace/islands/SessionSurface.tsx";
    const react = "src/ui/workspace/react/Session.tsx";
    const native = "apps/cli/cmd/package-smoke/remote-session-save.ts";
    const save = 'import { RemoteSessionSaveBridge } from "@runwield/session-runtime/remote/save";';
    const { lint, lintRepository } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./remote/save": "./remote/save.ts" },
        }),
        [`${remote}/save.ts`]: 'export { RemoteSessionSaveBridge } from "./session-save-bridge.ts";',
        [`${remote}/session-save-bridge.ts`]: [
            'import type { Format } from "../shared-types.ts";',
            "export class RemoteSessionSaveBridge {}",
        ].join("\n"),
        [worker]: 'import "../private-helper.ts";',
        "packages/session-runtime/private-helper.ts": 'import "../../src/host-shim.ts";',
        "packages/session-runtime/shared-types.ts": 'import "../../src/format-reader.ts"; export type Format = string;',
        "src/format-reader.ts": "export {};",
        "src/host-shim.ts": "export {};",
        [native]: save,
        [browser]: 'import "../../../../packages/session-runtime/remote/save.ts?raw";',
        [island]: save,
        [react]: save,
    });
    assert.deepEqual(lint(save, native), []);
    assert.match(
        lint('import "@runwield/session-runtime/remote/session-save-worker.ts";', native)[0].message,
        /Private import/,
    );
    assert.deepEqual(lintRepository(), [
        {
            file: "packages/session-runtime/private-helper.ts",
            line: 1,
            message:
                "@runwield/session-runtime depends on root src/: " +
                `${worker} -> packages/session-runtime/private-helper.ts -> src/host-shim.ts.`,
        },
        {
            file: "packages/session-runtime/shared-types.ts",
            line: 1,
            message:
                "@runwield/session-runtime depends on root src/: packages/session-runtime/shared-types.ts -> src/format-reader.ts.",
        },
        ...[browser, island, react].map((file) => ({
            file,
            line: 1,
            message: "Managed SSH Session saves are available only to native hosts.",
        })),
    ]);
});

test("the Workspace browser graph follows Astro scripts, hydration and Session island helpers", async (context) => {
    const workspace = "src/ui/workspace";
    const runtime = "packages/session-runtime";
    const layout = `${workspace}/layouts/WorkspaceLayout.astro`;
    const availability = `${workspace}/project-availability.ts`;
    const layoutHelper = `${workspace}/components/layout-script.ts`;
    const widget = `${workspace}/components/Widget.tsx`;
    const rendererHelper = "src/shared/react-browser-helper.ts";
    const save = "@runwield/session-runtime/remote/save";
    const host = "@runwield/session-runtime/live/host";
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./remote/save": "./remote/save.ts", "./live/host": "./live/host.ts" },
        }),
        [`${runtime}/remote/save.ts`]: "export type SaveOptions = string;",
        [`${runtime}/live/host.ts`]: "export type LiveHost = string;",
        [layout]: [
            "---",
            `import "${save}";`,
            `import "${host}";`,
            'import "../server/ssr-only.ts";',
            'import * as Widgets from "../components/Widget.tsx";',
            'import SsrWidget from "../components/SsrWidget.tsx";',
            "---",
            "<Widgets.Widget client:load />",
            "<SsrWidget />",
            '<script src="../components/layout-script.ts"></script>',
            "<script>",
            '  import "../project-availability.ts";',
            `  void import("${save}");`,
            "</script>",
            '<script is:inline type="module">',
            `  import "${host}";`,
            "</script>",
            `<script type="application/json">{"sample": "import('${save}')"} </script>`,
        ].join("\n"),
        [`${workspace}/islands/SessionSurface.tsx`]: [
            'import "../project-availability.ts";',
            'import type { SsrContract } from "../server/ssr-only.ts";',
            'export { type SsrContract } from "../server/ssr-only.ts";',
            `import { type SaveOptions } from "${save}";`,
            `type Live = import("${host}").LiveHost;`,
        ].join("\n"),
        [availability]: 'import "../../shared/availability-relay.ts";',
        "src/shared/availability-relay.ts": [
            `void import(\`${host}\`);`,
            'import "../../packages/session-runtime/remote/save.ts";',
        ].join("\n"),
        [layoutHelper]: `import "${host}";`,
        [widget]: `import "${save}"; export const Widget = () => null;`,
        [`${workspace}/components/SsrWidget.tsx`]: `import "${save}"; export default () => null;`,
        [`${workspace}/server/ssr-only.ts`]: `import "${host}"; export type SsrContract = string;`,
        [`${workspace}/integrations/react-client.ts`]: 'import "../../../shared/react-browser-helper.ts";',
        [rendererHelper]: `import "${save}";`,
    });
    const saveMessage = "Managed SSH Session saves are available only to native hosts.";
    const hostMessage = "Workspace browser code uses the browser-safe Session live projection and messages entries.";
    assert.deepEqual(lintRepository(), [
        { file: layout, line: 13, message: saveMessage },
        { file: layout, line: 16, message: hostMessage },
        { file: widget, line: 1, message: saveMessage },
        { file: layoutHelper, line: 1, message: hostMessage },
        { file: rendererHelper, line: 1, message: saveMessage },
        { file: "src/shared/availability-relay.ts", line: 1, message: hostMessage },
        { file: "src/shared/availability-relay.ts", line: 2, message: saveMessage },
    ]);
});

test("the Workspace browser graph follows a named Astro component's runtime imports", async (context) => {
    const workspace = "src/ui/workspace";
    const save = "@runwield/session-runtime/remote/save";
    const helper = "src/shared/session-question-helper.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./remote/save": "./remote/save.ts" },
        }),
        "packages/session-runtime/remote/save.ts": "export {};",
        [`${workspace}/pages/session-question.astro`]: [
            "---",
            'import { SessionQuestionForm } from "../components/SessionQuestionForm.tsx";',
            'import { SsrQuestionDetails } from "../components/SsrQuestionDetails.tsx";',
            "---",
            "<SessionQuestionForm client:load />",
            "<SsrQuestionDetails />",
        ].join("\n"),
        [`${workspace}/components/SessionQuestionForm.tsx`]: [
            'import "../../../shared/session-question-helper.ts";',
            'import type { QuestionDetails } from "./SsrQuestionDetails.tsx";',
            "export const SessionQuestionForm = (_props: QuestionDetails) => null;",
        ].join("\n"),
        [`${workspace}/components/SsrQuestionDetails.tsx`]: [
            `import "${save}";`,
            "export type QuestionDetails = { title: string };",
            "export const SsrQuestionDetails = () => null;",
        ].join("\n"),
        [helper]: `import "${save}";`,
    });
    assert.deepEqual(lintRepository(), [
        { file: helper, line: 1, message: "Managed SSH Session saves are available only to native hosts." },
    ]);
});

test("Session MCP admission stays outside the executable Workspace browser graph and root src/", async (context) => {
    const workspace = "src/ui/workspace";
    const mcp = "packages/session-runtime/mcp";
    const host = `${mcp}/host.ts`;
    const helper = "packages/session-runtime/mcp-relay-helper.ts";
    const native = "src/shared/remote/entry.ts";
    const browser = `${workspace}/browser/session-commands.ts`;
    const browserHelper = "src/shared/session-mcp-browser-helper.ts";
    const route = `${workspace}/pages/session.astro`;
    const widget = `${workspace}/components/SessionWidget.tsx`;
    const typeOnly = `${workspace}/react/Session.tsx`;
    const serverOnly = `${workspace}/components/ServerOnlyWidget.tsx`;
    const entry = "@runwield/session-runtime/mcp/host";
    const useHost = `import { resolveMcpConfig } from "${entry}";`;
    const { lintRepository } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./mcp/host": "./mcp/host.ts" },
        }),
        [host]: 'export type { Connection } from "../mcp-relay-helper.ts"; export function resolveMcpConfig() {}',
        [helper]: 'export type { Connection } from "../../src/connection.ts";',
        "src/connection.ts": "export type Connection = string;",
        [native]: [useHost, 'import "@runwield/session-runtime/mcp-relay-helper.ts";'].join("\n"),
        [browser]: [useHost, 'import "../../../shared/session-mcp-browser-helper.ts";'].join("\n"),
        [browserHelper]: 'void import("../../packages/session-runtime/mcp/host.ts");',
        [route]: [
            "---",
            useHost,
            'import SessionWidget from "../components/SessionWidget.tsx";',
            'import ServerOnlyWidget from "../components/ServerOnlyWidget.tsx";',
            "---",
            "<SessionWidget client:load />",
            "<ServerOnlyWidget />",
        ].join("\n"),
        [widget]: `${useHost} export default () => null;`,
        [serverOnly]: `${useHost} export default () => null;`,
        [typeOnly]: [
            `import { type Connection } from "${entry}";`,
            `export type { Connection } from "${entry}";`,
            `type Catalog = typeof import("${entry}");`,
            'export type { Options } from "../components/type-only-host.ts";',
        ].join("\n"),
        [`${workspace}/components/type-only-host.ts`]: `${useHost} export type Options = string;`,
    });
    const nativeOnly = "Session MCP admission is available only to native hosts.";
    assert.deepEqual(lintRepository(), [
        {
            file: native,
            line: 2,
            message:
                'Private import "@runwield/session-runtime/mcp-relay-helper.ts" from @runwield/session-runtime. ' +
                "Use an entry point declared in packages/session-runtime/package.json.",
        },
        {
            file: typeOnly,
            line: 2,
            message: `Application code re-exports "${entry}". Consumers must import @runwield/session-runtime directly.`,
        },
        {
            file: helper,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${host} -> ${helper} -> src/connection.ts.`,
        },
        { file: browser, line: 1, message: nativeOnly },
        { file: browserHelper, line: 1, message: nativeOnly },
        { file: widget, line: 1, message: nativeOnly },
    ]);
});

test("Session MCP turns reject retired paths and stay outside the browser and SSH worker graphs", async (context) => {
    const session = "packages/session-runtime";
    const bridge = `${session}/mcp/turn/host.ts`;
    const entry = "@runwield/session-runtime/mcp/turn";
    const browser = "src/ui/workspace/browser/tool-test.ts";
    const browserHelper = "src/shared/tool-test.ts";
    const worker = `${session}/remote/session-save-worker.ts`;
    const workerHelper = `${session}/worker-tool-helper.ts`;
    const retired = "src/shared/session/caller.ts";
    const { lintRepository } = await makeRepository(context, {
        [`${session}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./mcp/turn": "./mcp/turn/host.ts" },
        }),
        [bridge]: "export const sessionMcpTurn = {}; export type Turn = string;",
        [browser]: 'import "../../../shared/tool-test.ts";',
        [browserHelper]: `void import("${entry}");`,
        ["src/ui/workspace/browser/only-types.ts"]: `import type { Turn } from "${entry}";`,
        [worker]: 'import "../worker-tool-helper.ts";',
        [workerHelper]: 'import "./mcp/turn/host.ts";',
        [retired]: [
            'import "./bridged-tools/mcp-bridge.ts";',
            'import "./bridged-tools/prompt";',
            'import "./bridged-tools/tool-timeout.js";',
            'import "./backends/claude-cli/mcp-bridge.ts?old";',
        ].join("\n"),
    });
    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === retired).map(({ line, message }) => [line, message]),
        [1, 2, 3, 4].map((line) => [line, `Import the Session MCP turn from ${entry}.`]),
    );
    assert.deepEqual(
        diagnostics.filter(({ file }) => file !== retired),
        [
            {
                file: workerHelper,
                line: 1,
                message: `@runwield/session-runtime depends on native Session MCP turn code: ${worker} -> ${workerHelper} -> ${bridge}.`,
            },
            { file: browserHelper, line: 1, message: "Session MCP turns are available only to native hosts." },
        ],
    );
});

test("Claude CLI execution keeps its parser private and stays outside browser and SSH save graphs", async (context) => {
    const session = "packages/session-runtime";
    const claude = `${session}/claude-cli`;
    const entry = "@runwield/session-runtime/host/claude-cli";
    const host = `${claude}/host.ts`;
    const parser = `${claude}/stream-parser.ts`;
    const app = "src/shared/session/caller.ts";
    const browser = "src/ui/workspace/browser/claude.ts";
    const worker = `${session}/remote/session-save-worker.ts`;
    const { lintRepository } = await makeRepository(context, {
        [`${session}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./host/claude-cli": "./claude-cli/host.ts" },
        }),
        [host]: 'export type Claude = string; export const openClaude = () => import("./stream-parser.ts");',
        [parser]: 'import type { App } from "../../../src/shared/session/caller.ts";',
        [app]: [
            `import { openClaude } from "${entry}";`,
            'import "./external-cli-conversation.ts";',
            'import "./backends/claude-cli/process.ts";',
            "export type App = string;",
        ].join("\n"),
        [browser]: `void import("${entry}");`,
        [worker]: `import type { Claude } from "${entry}"; import "../claude-cli/stream-parser.ts";`,
    });
    assert.deepEqual(lintRepository(), [
        { file: parser, line: 1, message: "Native Claude CLI execution cannot import root src/." },
        ...[2, 3].map((line) => ({
            file: app,
            line,
            message: `Import native Claude CLI execution from ${entry}.`,
        })),
        {
            file: worker,
            line: 1,
            message: `@runwield/session-runtime depends on native Claude CLI execution: ${worker} -> ${parser}.`,
        },
        {
            file: parser,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${parser} -> ${app}.`,
        },
        { file: browser, line: 1, message: "Claude CLI execution is available only to native Session hosts." },
    ]);
});

test("Workflow Plan actions stay native and independent of application and Session Runtime", async (context) => {
    const action = "packages/workflow/plan-actions.ts";
    const dependencies = "packages/workflow/action-observation.ts";
    const browser = "src/ui/workspace/islands/example.tsx";
    const entry = "@runwield/workflow/plan-actions";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./plan-actions": "./plan-actions.ts" },
        }),
        [action]: 'import "./action-observation.ts";',
        [dependencies]:
            'import "../../src/plan-store/journal.ts"; import type { Session } from "@runwield/session-runtime/host";',
        "src/plan-store/journal.ts": "export {};",
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./host": "./host.ts" },
        }),
        "packages/session-runtime/host.ts": "export type Session = string;",
        "src/app.ts": `import { executePlanAction } from "${entry}";`,
        [browser]: `import type { PlanActionRequest } from "${entry}";\nimport { executePlanAction } from "${entry}";`,
    });
    const diagnostics = lintRepository();
    assert(
        diagnostics.some(({ message }) =>
            message.includes(`${action} -> ${dependencies} -> src/plan-store/journal.ts`),
        ),
    );
    assert(
        diagnostics.some(
            ({ message }) => message.includes("Session Runtime") && message.includes(`${action} -> ${dependencies}`),
        ),
    );
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser).map(({ line }) => line),
        [2],
    );
});

for (const operation of [
    "validation-attempt",
    "validation-feedback",
    "validation-host-evidence",
    "validation-host-recorder",
    "validation-lifecycle",
]) {
    test(`Workflow ${operation} cannot reach root src through another package`, async (context) => {
        const entry = `packages/workflow/${operation}.ts`;
        const { lintRepository } = await makeRepository(context, {
            "packages/workflow/package.json": JSON.stringify({
                name: "@runwield/workflow",
                exports: { [`./${operation}`]: `./${operation}.ts` },
            }),
            [entry]: 'import "./evidence.ts";',
            "packages/workflow/evidence.ts": 'import "@runwield/plans/evidence";',
            "packages/plans/package.json": JSON.stringify({
                name: "@runwield/plans",
                exports: { "./evidence": "./evidence.ts" },
            }),
            "packages/plans/evidence.ts": 'import "../../src/plan-store/journal.ts";',
            "src/plan-store/journal.ts": "export {};",
            "src/app.ts": `import "@runwield/workflow/${operation}";`,
        });
        assert(
            lintRepository().some(
                ({ message }) =>
                    message.includes(entry) &&
                    message.includes("packages/plans/evidence.ts") &&
                    message.includes("src/plan-store/journal.ts"),
            ),
        );
    });
}

for (const owner of ["validation-attempt", "validation-host-composition", "validation-lifecycle"]) {
    test(`Workflow ${owner} cannot import application or Session Runtime types`, async (context) => {
        const composition = `packages/workflow/${owner}.ts`;
        const helper = "packages/workflow/worker-dependencies.ts";
        const { lintRepository } = await makeRepository(context, {
            "packages/workflow/package.json": JSON.stringify({
                name: "@runwield/workflow",
                exports: { [`./${owner}`]: `./${owner}.ts` },
            }),
            [composition]: [
                'import type { LiveMetadata } from "../../src/validation.ts";',
                'import type { Session } from "./worker-dependencies.ts";',
            ].join("\n"),
            [helper]: 'export type { Session } from "@runwield/session-runtime/host";',
            "src/validation.ts": "export type LiveMetadata = string;",
            "packages/session-runtime/package.json": JSON.stringify({
                name: "@runwield/session-runtime",
                exports: { "./host": "./host.ts" },
            }),
            "packages/session-runtime/host.ts": "export type Session = string;",
        });
        const diagnostics = lintRepository();
        assert(diagnostics.some(({ file, message }) => file === composition && message.includes("root src/")));
        assert(
            diagnostics.some(
                ({ file, message }) =>
                    file === helper && message.includes("Session Runtime") && message.includes(composition),
            ),
        );
    });
}

test("Workflow validation recovery stays with native Workflow and its host contract", async (context) => {
    const recovery = "packages/workflow/validation-recovery.ts";
    const settings = "packages/workflow/retry-settings.ts";
    const browser = "src/ui/workspace/browser/workflow.ts";
    const entry = "@runwield/workflow/validation-recovery";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./validation-recovery": "./validation-recovery.ts" },
        }),
        [recovery]: 'import "./retry-settings.ts"; import type { Session } from "@runwield/session-runtime/host";',
        [settings]: 'import "../../src/settings.ts";',
        "src/settings.ts": "export {};",
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./host": "./host.ts" },
        }),
        "packages/session-runtime/host.ts": "export type Session = string;",
        [browser]: `import type { Retry } from "${entry}";\nimport "${entry}";`,
    });
    const diagnostics = lintRepository();
    assert(diagnostics.some(({ message }) => message.includes(`${recovery} -> ${settings} -> src/settings.ts`)));
    assert(diagnostics.some(({ file, message }) => file === recovery && message.includes("Session Runtime")));
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser).map(({ line }) => line),
        [2],
    );
});

test("checkout Workflow recovery stays native and cannot reach app helpers", async (context) => {
    const recovery = "packages/session-runtime/execution-workflow-recovery.ts";
    const helper = "packages/session-runtime/recovery-helper.ts";
    const checkout = "packages/workflow/checkout.ts";
    const projectHost = "packages/workflow/project-host.ts";
    const browser = "src/ui/workspace/browser/workflow.ts";
    const restore = "@runwield/session-runtime/workflow-recovery";
    const open = "@runwield/workflow/checkout";
    const { lintRepository } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./workflow-recovery": "./execution-workflow-recovery.ts" },
        }),
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./checkout": "./checkout.ts" },
        }),
        [recovery]: `import "./recovery-helper.ts"; import "${open}";`,
        [helper]: 'import "../../src/restore.ts";',
        [checkout]: 'import "./project-host.ts";',
        [projectHost]: 'import "../../src/selection.ts";',
        "src/restore.ts": "export {};",
        "src/selection.ts": "export {};",
        "src/native.ts": `import "${restore}";`,
        [browser]: `import type { Result } from "${restore}";\nimport "${restore}";\nimport "${open}";`,
    });
    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser).map(({ line }) => line),
        [2, 3],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${recovery} -> ${helper} -> src/restore.ts`)));
    assert(diagnostics.some(({ message }) => message.includes(`${checkout} -> ${projectHost} -> src/selection.ts`)));
});

test("native Workflow segment handoffs reject root host and Session Runtime dependencies", async (context) => {
    const entry = "@runwield/workflow/segment-handoff";
    const handoff = "packages/workflow/segment-handoff.ts";
    const browser = "src/ui/workspace/browser/handoff.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./segment-handoff": "./segment-handoff.ts" },
        }),
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { ".": "./index.ts" },
        }),
        "packages/session-runtime/index.ts": "export type Session = string;",
        [handoff]: 'import type { Session } from "@runwield/session-runtime";\nimport "../../src/host.ts";',
        "src/host.ts": "export {};",
        [browser]: `import "${entry}";`,
    });
    const diagnostics = lintRepository();
    assert(
        diagnostics.some(({ file, message }) => file === handoff && message.includes("cannot import Session Runtime")),
    );
    assert(diagnostics.some(({ message }) => message.includes(`${handoff} -> src/host.ts`)));
    assert(diagnostics.some(({ file, message }) => file === browser && message.includes("only to native hosts")));
});

test("execution recovery evidence stays independent of root hosts and out of the Workspace browser", async (context) => {
    const entry = "@runwield/plans/execution-recovery-evidence";
    const recovery = "packages/plans/execution-recovery-evidence.ts";
    const browser = "src/ui/workspace/browser/execution-recovery.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/plans/package.json": JSON.stringify({
            name: "@runwield/plans",
            exports: { "./execution-recovery-evidence": "./execution-recovery-evidence.ts" },
        }),
        [recovery]: 'import "../../src/host.ts";',
        "src/host.ts": "export {};",
        [browser]: `import "${entry}";`,
    });
    const diagnostics = lintRepository();
    assert(diagnostics.some(({ message }) => message.includes(`${recovery} -> src/host.ts`)));
    assert(diagnostics.some(({ file, message }) => file === browser && message.includes("only to native hosts")));
});

test("native Session transcript rollover is independent of application code and unavailable to browser code", async (context) => {
    const entry = "@runwield/session-runtime/transcript/host";
    const rollover = "packages/session-runtime/segment-rollover.ts";
    const helper = "packages/session-runtime/rollover-helper.ts";
    const browser = "src/ui/workspace/browser/rollover.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./transcript/host": "./segment-rollover.ts" },
        }),
        [rollover]: 'import "./rollover-helper.ts";',
        [helper]: 'import type { Writer } from "../../src/writer.ts";',
        "src/writer.ts": "export type Writer = string;",
        "src/native.ts": `import "${entry}";`,
        [browser]: `import type { Writer } from "${entry}";\nimport "${entry}";`,
    });
    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser).map(({ line }) => line),
        [2],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${rollover} -> ${helper} -> src/writer.ts`)));
});

test("saved Plan review orchestration cannot depend on application code", async (context) => {
    const runtime = "packages/session-runtime";
    const direct = `${runtime}/direct-plan-review.ts`;
    const execution = `${runtime}/plan-execution.ts`;
    const retry = `${runtime}/plan-review-recovery.ts`;
    const continuation = `${runtime}/runtime/saved-plan-review.ts`;
    const helper = `${runtime}/review-helper.ts`;
    const workflows = `${runtime}/runtime/workflows.ts`;
    const command = "apps/cli/cmd/load-plan/reopen-plan-review.ts";
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./saved-plan-review": "./saved-plan-review.ts" },
        }),
        [`${runtime}/saved-plan-review.ts`]: 'export { review } from "./direct-plan-review.ts";',
        [direct]: 'export const review = true; import "./review-helper.ts";',
        [execution]: 'import type { ReviewApi } from "../../src/shared/review-api.ts";',
        [retry]: 'import "../../src/shared/review.ts";',
        [continuation]: 'import("../../../apps/cli/cmd/load-plan/reopen-plan-review.ts");',
        [helper]: 'import "../../src/shared/review-api.ts";',
        [workflows]: 'import("../../../apps/cli/cmd/load-plan/reopen-plan-review.ts");',
        [command]: "export {};",
        "src/shared/review-api.ts": "export type ReviewApi = string;",
        "src/shared/review.ts": "export {};",
        "src/load.ts": 'import "@runwield/session-runtime/saved-plan-review";',
        "src/load-internal.ts":
            'import { reopenSavedPlanReview } from "../packages/session-runtime/runtime/saved-plan-review.ts";',
    });
    const diagnostics = lintRepository();
    assert(diagnostics.some(({ message }) => message.includes(`${direct} -> ${helper} -> src/shared/review-api.ts`)));
    assert(diagnostics.some(({ message }) => message.includes(`${execution} -> src/shared/review-api.ts`)));
    assert(diagnostics.some(({ message }) => message.includes(`${retry} -> src/shared/review.ts`)));
    assert(diagnostics.some(({ message }) => message.includes(`${continuation} -> ${command}`)));
    assert(
        diagnostics.some(
            ({ file, message }) =>
                file === workflows && message === "Session workflows cannot import the load-plan command.",
        ),
    );
    assert(!diagnostics.some(({ file }) => file === "src/load.ts"));
    assert(diagnostics.some(({ file }) => file === "src/load-internal.ts"));
});

test("native Pi request guards stay out of the browser and independent of application code", async (context) => {
    const entry = "@runwield/session-runtime/host/native-request-guards";
    const guards = "packages/session-runtime/native-request-guards.ts";
    const earlySteering = "packages/session-runtime/native-request-guards/early-steering.ts";
    const browser = "src/ui/workspace/browser/request-guards.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./host/native-request-guards": "./native-request-guards.ts" },
        }),
        [guards]: 'import "./native-request-guards/early-steering.ts";',
        [earlySteering]: 'import "../../../src/native.ts";',
        "src/native.ts": `import type { RunawayLoopGuard } from "${entry}";`,
        [browser]: `import type { RunawayLoopGuard } from "${entry}";\nimport "${entry}";`,
    });
    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser).map(({ line }) => line),
        [2],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${guards} -> ${earlySteering} -> src/native.ts`)));
});

test("native Pi prompt compaction stays independent of application code and out of the browser", async (context) => {
    const entry = "@runwield/session-runtime/host/native-prompt-compaction";
    const compaction = "packages/session-runtime/native-prompt-compaction.ts";
    const policy = "packages/session-runtime/compaction-policy.ts";
    const browser = "src/ui/workspace/browser/prompt-compaction.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./host/native-prompt-compaction": "./native-prompt-compaction.ts" },
        }),
        [compaction]: 'import "./compaction-policy.ts"; export type Prompt = string;',
        [policy]: 'import "../../src/native.ts";',
        "src/native.ts": "export {};",
        [browser]: `import type { Prompt } from "${entry}";
import "${entry}";`,
    });
    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser).map(({ line }) => line),
        [2],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${compaction} -> ${policy} -> src/native.ts`)));
});

test("native system prompt assembly and remote Memory stay out of the Workspace browser graph", async (context) => {
    const entry = "@runwield/session-runtime/host/native-system-prompt";
    const memory = "@runwield/session-runtime/remote/memory";
    const browser = "src/ui/workspace/browser/system-prompt.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: {
                "./host/native-system-prompt": "./native-system-prompt.ts",
                "./remote/memory": "./remote/memory.ts",
            },
        }),
        "packages/session-runtime/native-system-prompt.ts":
            'import "./remote/memory.ts"; export type NativeSystemPrompt = string;',
        "packages/session-runtime/remote/memory.ts": "export {};",
        [browser]: `import type { NativeSystemPrompt } from "${entry}";
import "${entry}";
import "${memory}";`,
    });
    assert.deepEqual(
        lintRepository()
            .filter(({ file }) => file === browser)
            .map(({ line }) => line),
        [2, 3],
    );
});

test("native Session command discovery does not depend on root host or enter the Workspace browser graph", async (context) => {
    const entry = "@runwield/session-runtime/native-commands";
    const settings = "@runwield/pi-ai/settings";
    const catalog = "packages/session-runtime/native-commands.ts";
    const discovery = "packages/session-runtime/native-commands/prompts.ts";
    const native = "src/ui/workspace/server/session-commands.ts";
    const browser = "src/ui/workspace/browser/session-commands.ts";
    const helper = "src/shared/workspace-command-helper.ts";
    const typeOnly = "src/ui/workspace/react/command-types.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./native-commands": "./native-commands.ts" },
        }),
        "packages/pi-ai/package.json": JSON.stringify({
            name: "@runwield/pi-ai",
            exports: { "./settings": "./settings.ts" },
        }),
        "packages/pi-ai/settings.ts": "export function loadSettings() {}",
        [catalog]: 'export { list } from "./native-commands/prompts.ts"; export type Command = string;',
        [discovery]: 'import "../../../src/host.ts"; export function list() {}',
        "src/host.ts": "export {};",
        [native]: `import { list } from "${entry}"; import { loadSettings } from "${settings}";`,
        [browser]: `import { list } from "${entry}";\nimport "../../../shared/workspace-command-helper.ts";`,
        [helper]: `void import("${settings}");`,
        [typeOnly]: `import type { Command } from "${entry}";`,
    });
    const nativeOnly = "Session command discovery and resource settings are available only to native hosts.";
    assert.deepEqual(lintRepository(), [
        {
            file: discovery,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${discovery} -> src/host.ts.`,
        },
        { file: browser, line: 1, message: nativeOnly },
        { file: helper, line: 1, message: nativeOnly },
    ]);
});

test("executable Pi package resource discovery uses the native package entry", async (context) => {
    const entry = "@runwield/pi-ai/package-resources";
    const owner = "packages/pi-ai/package-resources.ts";
    const browser = "src/ui/workspace/browser/package-extensions.ts";
    const host = "src/package-extensions.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/pi-ai/package.json": JSON.stringify({
            name: "@runwield/pi-ai",
            exports: { "./package-resources": "./package-resources.ts" },
        }),
        [owner]: 'import "../../src/manifest.ts"; export interface WldExtensionResourceOptions {}',
        "src/manifest.ts": "export {};",
        [host]: [
            `import "${entry}";`,
            'import "./shared/extensions/wld-extension-manifest.ts";',
            `import "../${owner}";`,
        ].join("\n"),
        [browser]: `import type { WldExtensionResourceOptions } from "${entry}";\nimport "${entry}";`,
    });

    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === host).map(({ line, message }) => [line, message]),
        [
            [2, `Import from ${entry}.`],
            [3, `Import from ${entry}.`],
        ],
    );
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser),
        [
            {
                file: browser,
                line: 2,
                message: "Session command discovery and resource settings are available only to native hosts.",
            },
        ],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${owner} -> src/manifest.ts`)));
});

test("Session image attachment hosts stay independent through private runtime modules", async (context) => {
    const entry = "@runwield/session-runtime/host/image-attachments";
    const images = "packages/session-runtime/image-attachments.ts";
    const owner = "packages/session-runtime/attachment-owner.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./host/image-attachments": "./image-attachments.ts" },
        }),
        [images]: 'export { sessionImageAttachments } from "./attachment-owner.ts";',
        [owner]:
            'import type { LegacyAttachment } from "../../src/legacy-attachment.ts";\nexport const sessionImageAttachments: LegacyAttachment = 1;',
        "src/legacy-attachment.ts": "export type LegacyAttachment = number;",
        "src/native.ts": `import "${entry}";`,
    });
    assert(
        lintRepository().some(({ message }) => message.includes(`${images} -> ${owner} -> src/legacy-attachment.ts`)),
    );
});

test("only Workflow and the Plans checkout recorder can import their journal operations", async (context) => {
    const plans = "packages/plans/checkout-transitions.ts";
    const workflow = "packages/workflow/metrics.ts";
    const journal = "packages/workflow/metrics-journal/checkout-transition.ts";
    const app = "src/workflows/example.ts";
    const broad = "@runwield/workflow-metrics-journal/workflow";
    const checkout = "@runwield/workflow-metrics-journal/checkout-transition";
    const { lintRepository } = await makeRepository(context, {
        "packages/plans/package.json": JSON.stringify({
            name: "@runwield/plans",
            exports: { "./checkout-transitions": "./checkout-transitions.ts" },
        }),
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./metrics": "./metrics.ts" },
        }),
        "packages/workflow/metrics-journal/package.json": JSON.stringify({
            name: "@runwield/workflow-metrics-journal",
            exports: { "./checkout-transition": "./checkout-transition.ts", "./workflow": "./workflow.ts" },
        }),
        [plans]: `import "${checkout}";\nimport "${broad}";`,
        [workflow]: `import "${broad}";\nimport "${checkout}";`,
        [journal]: 'import "@runwield/workflow/metrics";',
        "packages/workflow/metrics-journal/workflow.ts": "export {};",
        [app]: `import "${checkout}";`,
    });
    const diagnostics = lintRepository();
    const message = "Workflow journal internals are private to Workflow and the Plans checkout recorder.";
    assert.deepEqual(
        diagnostics.filter((diagnostic) => diagnostic.message === message),
        [
            { file: plans, line: 2, message },
            { file: workflow, line: 2, message },
            { file: app, line: 1, message },
        ],
    );
    assert(
        diagnostics.some(
            (diagnostic) =>
                diagnostic.file === journal &&
                diagnostic.message ===
                    "Workflow journal recording cannot depend on Plans, Workflow, or Session Runtime.",
        ),
    );
});

test("Workflow prompts cannot reach application code through a private helper", async (context) => {
    const prompts = "packages/workflow/prompts.ts";
    const helper = "packages/workflow/prompt-helper.ts";
    const application = "src/settings.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./prompts": "./prompts.ts" },
        }),
        [prompts]: 'export { render } from "./prompt-helper.ts";',
        [helper]: 'import "../../src/settings.ts"; export const render = 1;',
        [application]: "export {};",
        "src/native.ts": 'import "@runwield/workflow/prompts";',
    });
    assert.deepEqual(lintRepository(), [
        {
            file: helper,
            line: 1,
            message: `@runwield/workflow depends on root src/: ${prompts} -> ${helper} -> ${application}.`,
        },
    ]);
});

test("Workflow metrics stay independent through private storage modules and out of the Workspace browser", async (context) => {
    const entry = "@runwield/workflow/metrics";
    const metrics = "packages/workflow/metrics.ts";
    const journal = "packages/workflow/metrics-journal.ts";
    const browser = "src/ui/workspace/browser/usage.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./metrics": "./metrics.ts" },
        }),
        [metrics]: 'export { writeMetric } from "./metrics-journal.ts"; export interface JournalResult {}',
        [journal]: 'import "../../src/settings.ts"; export const writeMetric = 1;',
        "src/settings.ts": "export {};",
        "src/native.ts": `import "${entry}";`,
        [browser]: `import type { JournalResult } from "${entry}";\nimport "${entry}";`,
    });
    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser),
        [{ file: browser, line: 2, message: "Workflow metrics storage is available only to native hosts." }],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${metrics} -> ${journal} -> src/settings.ts`)));
});

test("Workflow validation execution and its tests stay outside application and Session Runtime", async (context) => {
    const hostTurn = "packages/workflow/host-turn.ts";
    const supervisor = "packages/workflow/validation-supervisor.ts";
    const phase = "packages/workflow/phase.ts";
    const testFile = "packages/workflow/phase.test.ts";
    const app = "src/workflow.ts";
    const session = "packages/session-runtime/index.ts";
    const browser = "src/ui/workspace/browser/validation.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./validation-supervisor": "./validation-supervisor.ts" },
        }),
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: "./index.ts",
        }),
        [hostTurn]: 'import "./phase.ts";',
        [supervisor]: "export {};",
        [phase]: 'void import("../../src/workflow.ts"); import type { Session } from "@runwield/session-runtime";',
        [testFile]: 'import "../../src/workflow.ts";',
        [app]: "export {};",
        [session]: "export type Session = string;",
        [browser]: 'import "@runwield/workflow/validation-supervisor";',
    });
    const diagnostics = lintRepository();
    assert(diagnostics.some(({ message }) => message.includes(`${hostTurn} -> ${phase} -> ${app}`)));
    assert(
        diagnostics.some(({ message }) => message.includes(`Session Runtime: ${hostTurn} -> ${phase} -> ${session}`)),
    );
    assert(diagnostics.some(({ message }) => message.includes(`${testFile} -> ${app}`)));
    assert(diagnostics.some(({ file, message }) => file === browser && message.includes("native hosts")));
});

test("Workflow checkout worker entries stay independent of Session Runtime errors", async (context) => {
    const checkout = "packages/workflow/checkout.ts";
    const projectHost = "packages/workflow/project-host.ts";
    const legacyCheckout = "packages/workflow/legacy-checkout.ts";
    const checkoutHelper = "packages/workflow/checkout-helper.ts";
    const sessionErrors = "packages/session-runtime/errors.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./checkout": "./checkout.ts" },
        }),
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./errors": "./errors.ts" },
        }),
        [checkout]: 'import "./project-host.ts"; import "./legacy-checkout.ts"; import "./checkout-helper.ts";',
        [projectHost]: 'import "@runwield/session-runtime/errors";',
        [legacyCheckout]: 'import "@runwield/session-runtime/errors";',
        [checkoutHelper]: 'import "@runwield/session-runtime/errors";',
        [sessionErrors]: "export class SessionError extends Error {}",
    });
    const diagnostics = lintRepository();
    for (const entry of [projectHost, legacyCheckout]) {
        assert(diagnostics.some(({ message }) => message.includes(`Session Runtime: ${entry} -> ${sessionErrors}`)));
    }
    assert(
        diagnostics.some(({ message }) =>
            message.includes(`Session Runtime: ${checkout} -> ${checkoutHelper} -> ${sessionErrors}`),
        ),
    );
});

test("the native Epic gate reaches the package builder while worker and browser checks reject it", async (context) => {
    const runtime = "packages/session-runtime";
    const host = `${runtime}/runtime/epic-gate.ts`;
    const reviewer = `${runtime}/validation-reviewer.ts`;
    const turns = `${runtime}/native-agent-turns.ts`;
    const worker = `${runtime}/remote/session-save-worker.ts`;
    const builder = `${runtime}/native-session.ts`;
    const browser = "src/ui/workspace/browser/epic.ts";
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: {
                "./epic-gate": "./runtime/epic-gate.ts",
                "./host/native-agent-turns": "./native-agent-turns.ts",
                "./host/native-session": "./native-session.ts",
            },
        }),
        [host]: 'import "../validation-reviewer.ts"; import type { Builder } from "@runwield/session-runtime/host/native-session";',
        [reviewer]: 'import "@runwield/session-runtime/host/native-agent-turns";',
        [turns]: 'function load() { return import("@runwield/session-runtime/host/native-session"); }',
        [worker]: 'import "../runtime/epic-gate.ts";',
        [builder]: "export type Builder = string;",
        [browser]: 'import "@runwield/session-runtime/epic-gate";',
    });
    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ message }) => message.includes("depends on root src/")),
        [],
    );
    const builderPath = [worker, host, reviewer, turns, builder].map(normalize).join(" -> ");
    assert(diagnostics.some(({ message }) => message.includes(`native Session composition: ${builderPath}`)));
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser),
        [
            {
                file: browser,
                line: 1,
                message: "Epic delivery evidence and live gate composition are available only to native hosts.",
            },
        ],
    );
});

test("Epic gate policy and native composition preserve their package boundaries", async (context) => {
    const integration = "packages/workflow/epic-integration.ts";
    const delivery = "packages/plans/checkout-epic-delivery.ts";
    const host = "packages/session-runtime/runtime/epic-gate.ts";
    const turns = "packages/session-runtime/native-agent-turns.ts";
    const support = "packages/session-runtime/native-pi-prompt.ts";
    const builder = "packages/session-runtime/native-session.ts";
    const retiredBuilder = "src/shared/session/session.ts";
    const nativeSession = "@runwield/session-runtime/host/native-session";
    const app = "src/legacy.ts";
    const browser = "src/ui/workspace/browser/epic.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./epic-integration": "./epic-integration.ts" },
        }),
        "packages/plans/package.json": JSON.stringify({
            name: "@runwield/plans",
            exports: { "./checkout-epic-delivery": "./checkout-epic-delivery.ts" },
        }),
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: {
                "./epic-gate": "./runtime/epic-gate.ts",
                "./host/native-agent-turns": "./native-agent-turns.ts",
                "./host/native-session": "./native-session.ts",
            },
        }),
        [delivery]: "export {};",
        [integration]: 'import "@runwield/plans/checkout-epic-delivery"; import "@runwield/session-runtime/epic-gate";',
        [host]: 'import "@runwield/session-runtime/host/native-agent-turns"; void import("../../../src/legacy.ts");\nimport type { Builder } from "../native-session.ts";',
        [turns]:
            'import "./native-pi-prompt.ts";\nfunction load() { return import("../../src/shared/session/session.ts"); }\nimport "../../src/shared/session/session.ts";',
        [support]: 'void import("../../src/shared/session/session.ts");',
        [app]: "export {};",
        [builder]: "export type Builder = string;",
        [retiredBuilder]: "export {};",
        [browser]:
            'import "@runwield/plans/checkout-epic-delivery";\nimport "@runwield/session-runtime/epic-gate";\nimport "@runwield/workflow/epic-integration";',
    });
    const diagnostics = lintRepository();
    assert(diagnostics.some(({ message }) => message.includes(`Session Runtime: ${integration} -> ${host}`)));
    assert(diagnostics.some(({ message }) => message.includes(`${host} -> ${app}`)));
    assert(diagnostics.some(({ message }) => message.includes(`${host} -> ${turns} -> ${retiredBuilder}`)));
    assert(
        diagnostics.some(({ message }) => message.includes(`${host} -> ${turns} -> ${support} -> ${retiredBuilder}`)),
    );
    assert(diagnostics.some(({ file, message }) => file === host && message === `Import from ${nativeSession}.`));
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser).map(({ line }) => line),
        [1, 2, 3],
    );
});

test("Workflow validation execution resolution stays in native hosts and independent of the application and Session Runtime", async (context) => {
    const entry = "@runwield/workflow/validation-execution-context";
    const resolver = "packages/workflow/validation-execution-context.ts";
    const recovery = "packages/workflow/recovery.ts";
    const session = "packages/session-runtime/index.ts";
    const browser = "src/ui/workspace/browser/validation.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./validation-execution-context": "./validation-execution-context.ts" },
        }),
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: "./index.ts",
        }),
        [resolver]: 'export { resolve } from "./recovery.ts"; export interface CheckoutEvidence {}',
        [recovery]: 'import "@runwield/session-runtime"; import "../../src/settings.ts"; export const resolve = 1;',
        [session]: "export {};",
        "src/settings.ts": "export {};",
        "src/native.ts": `import "${entry}";`,
        [browser]: `import type { CheckoutEvidence } from "${entry}";\nimport "${entry}";`,
    });
    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser),
        [
            {
                file: browser,
                line: 2,
                message: "Workflow validation execution context is available only to native hosts.",
            },
        ],
    );
    const route = `${resolver} -> ${recovery}`;
    assert(diagnostics.some(({ message }) => message.includes(`${route} -> src/settings.ts`)));
    assert(diagnostics.some(({ message }) => message.includes(`Session Runtime: ${route} -> ${session}`)));
    assert.equal(diagnostics.filter(({ file }) => file === "src/native.ts").length, 0);
});

test("Workflow execution preferences are independent and stay in native hosts", async (context) => {
    const entry = "@runwield/workflow/execution-preferences";
    const preferences = "packages/workflow/execution-preferences.ts";
    const browser = "src/ui/workspace/browser/preferences.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./execution-preferences": "./execution-preferences.ts" },
        }),
        [preferences]: 'import "../../src/settings.ts"; export interface Preferences {}',
        "src/settings.ts": "export {};",
        "src/native.ts": `import "${entry}";`,
        [browser]: `import type { Preferences } from "${entry}";\nimport "${entry}";`,
    });
    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser),
        [{ file: browser, line: 2, message: "Workflow execution preferences are available only to native hosts." }],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${preferences} -> src/settings.ts`)));
});

test("Mechanical Validation entries are native-only and the Workflow command remains independent", async (context) => {
    const workflow = "@runwield/workflow/validation-command";
    const runtime = "@runwield/session-runtime/mechanical-validation";
    const browser = "src/ui/workspace/browser/validation.ts";
    const command = "packages/workflow/validation-command.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./validation-command": "./validation-command.ts" },
        }),
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./mechanical-validation": "./mechanical-validation.ts" },
        }),
        [command]: 'import "../../src/validation.ts"; export interface Options {}',
        "packages/session-runtime/mechanical-validation.ts": "export {};",
        "src/validation.ts": "export {};",
        "src/native.ts": `import "${workflow}"; import "${runtime}";`,
        [browser]: `import type { Options } from "${workflow}";\nimport "${workflow}";\nimport "${runtime}";`,
    });
    const diagnostics = lintRepository();
    const message = "Mechanical Validation commands and their Session host are available only to native hosts.";
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser),
        [
            { file: browser, line: 2, message },
            { file: browser, line: 3, message },
        ],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${command} -> src/validation.ts`)));
});

test("Workflow execution preparation and setup stay independent and native", async (context) => {
    const start = "packages/workflow/execution-start.ts";
    const startHelper = "packages/workflow/prepare-helper.ts";
    const setup = "packages/workflow/execution-setup.ts";
    const helper = "packages/workflow/setup-helper.ts";
    const workflow = "@runwield/workflow/execution-setup";
    const runtime = "@runwield/session-runtime/execution-setup";
    const browser = "src/ui/workspace/browser/setup.ts";
    const { lintRepository } = await makeRepository(context, {
        "packages/workflow/package.json": JSON.stringify({
            name: "@runwield/workflow",
            exports: { "./execution-setup": "./execution-setup.ts", "./execution-start": "./execution-start.ts" },
        }),
        "packages/session-runtime/package.json": JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./execution-setup": "./execution-setup.ts" },
        }),
        [start]: 'import "./execution-setup.ts"; import "./prepare-helper.ts";',
        [startHelper]: 'import "../../src/start.ts";',
        [setup]:
            'import "../../src/setup.ts"; import type { SetupHost } from "./setup-helper.ts"; export interface Options {}',
        [helper]: `export type { SetupHost } from "${runtime}";`,
        "packages/session-runtime/execution-setup.ts": "export type SetupHost = string;",
        "src/setup.ts": "export {};",
        "src/start.ts": "export {};",
        [browser]: `import type { Options } from "${workflow}";\nimport "${workflow}";\nimport "${runtime}";\nimport "@runwield/workflow/execution-start";`,
    });
    const diagnostics = lintRepository();
    const message = "Checkout execution preparation and its Session interactions are available only to native hosts.";
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser),
        [
            { file: browser, line: 2, message },
            { file: browser, line: 3, message },
            { file: browser, line: 4, message },
        ],
    );
    assert(
        diagnostics.some(
            ({ file, message }) =>
                file === startHelper && message.includes(`${start} -> ${startHelper} -> src/start.ts`),
        ),
    );
    assert(diagnostics.some(({ file, message }) => file === setup && message.includes(`${setup} -> src/setup.ts`)));
    assert(
        diagnostics.some(
            ({ file, message }) => file === helper && message.includes("Session Runtime") && message.includes(setup),
        ),
    );
});

test("native Recorder owns its tool gate outside the root application and Workspace browser", async (context) => {
    const runtime = "packages/session-runtime";
    const recorderEntry = "@runwield/session-runtime/work-record-recorder";
    const stepEntry = "@runwield/session-runtime/agent-workflow-step";
    const recorder = `${runtime}/work-record-recorder.ts`;
    const step = `${runtime}/agent-workflow-step.ts`;
    const helper = `${runtime}/recorder-helper.ts`;
    const browser = "src/ui/workspace/browser/recorder.ts";
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: {
                "./work-record-recorder": "./work-record-recorder.ts",
                "./agent-workflow-step": "./agent-workflow-step.ts",
            },
        }),
        [recorder]: 'import "./recorder-helper.ts"; import "./hosted-session.ts"; export interface Request {}',
        [step]: 'import "../../src/turn.ts";',
        [helper]: 'import "../../src/agent.ts";',
        [`${runtime}/hosted-session.ts`]: 'import "../../src/session.ts";',
        "src/session.ts": "export {};",
        "src/agent.ts": "export {};",
        "src/turn.ts": "export {};",
        [browser]: `import type { Request } from "${recorderEntry}";\nimport "${recorderEntry}";\nimport "${stepEntry}";`,
    });
    const diagnostics = lintRepository();
    const message = "Native Recorder turns and isolated Workflow tool reports are available only to native hosts.";
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser),
        [
            { file: browser, line: 2, message },
            { file: browser, line: 3, message },
        ],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${recorder} -> ${helper} -> src/agent.ts`)));
    assert(diagnostics.some(({ message }) => message.includes(`${step} -> src/turn.ts`)));
    assert(diagnostics.some(({ message }) => message.includes(`${runtime}/hosted-session.ts -> src/session.ts`)));
});

test("native capability and Memory adapters stay in the Session host", async (context) => {
    const runtime = "packages/session-runtime";
    const tools = `${runtime}/native-capability-tools.ts`;
    const memory = `${runtime}/native-memory.ts`;
    const implementation = `${runtime}/native-capabilities/mnemoteca/operations.ts`;
    const worker = `${runtime}/remote/session-save-worker.ts`;
    const browser = "src/ui/workspace/browser/capabilities.ts";
    const host = "src/native-capability-host.ts";
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: {
                "./host/native-capability-tools": "./native-capability-tools.ts",
                "./host/memory": "./native-memory.ts",
            },
        }),
        [tools]: 'import "./native-capabilities/mnemoteca/operations.ts"; export type Tools = string;',
        [memory]: 'import "./native-capabilities/mnemoteca/operations.ts"; export type Memory = string;',
        [implementation]: 'import "../../../../src/native.ts";',
        [worker]: 'import "../native-capability-tools.ts";',
        "src/native.ts": "export {};",
        [browser]: `import type { Tools } from "@runwield/session-runtime/host/native-capability-tools";
import type { Memory } from "@runwield/session-runtime/host/memory";
import "@runwield/session-runtime/host/native-capability-tools";
import "@runwield/session-runtime/host/memory";`,
        [host]: `import "@runwield/session-runtime/host/memory";
import "./extensions/mnemoteca/tools.ts";
import "../${implementation}";`,
    });

    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser).map(({ line }) => line),
        [3, 4],
    );
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === host).map(({ line }) => line),
        [2, 3],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${implementation} -> src/native.ts`)));
    assert(diagnostics.some(({ message }) => message.includes(`${worker} -> ${tools}`)));
});

test("built-in Pi hooks stay in the native Session host", async (context) => {
    const runtime = "packages/session-runtime";
    const specifier = "@runwield/session-runtime/host/native-pi-hooks";
    const entry = `${runtime}/native-pi-hooks.ts`;
    const helper = `${runtime}/native-pi-hooks/re-anchor.ts`;
    const worker = `${runtime}/remote/session-save-worker.ts`;
    const browser = "src/ui/workspace/browser/pi-hooks.ts";
    const host = "src/agent-host.ts";
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./host/native-pi-hooks": "./native-pi-hooks.ts" },
        }),
        [entry]: 'import "./native-pi-hooks/re-anchor.ts"; export interface Hooks {}',
        [helper]: 'import "../../../src/plan.ts";',
        [worker]: 'import "../native-pi-hooks.ts";',
        "src/plan.ts": "export {};",
        [browser]: `import type { Hooks } from "${specifier}";\nimport "${specifier}";`,
        [host]: `import "${specifier}";\nimport "./extensions/re-anchor/index.ts";\nimport "../${helper}";`,
    });

    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser),
        [{ file: browser, line: 2, message: "Built-in Pi hooks are available only to native Session hosts." }],
    );
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === host).map(({ line }) => line),
        [2, 3],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${helper} -> src/plan.ts`)));
    assert(diagnostics.some(({ message }) => message.includes(`${worker} -> ${entry}`)));
});

test("file and Bash tool bindings stay in the native Session host", async (context) => {
    const runtime = "packages/session-runtime";
    const specifier = "@runwield/session-runtime/host/native-file-shell-tools";
    const entry = `${runtime}/native-file-shell-tools.ts`;
    const helper = `${runtime}/native-file-shell-tools/read.ts`;
    const policy = "@runwield/parsing/bash-command-policy";
    const policyFile = "packages/parsing/bash-command-policy.ts";
    const discovery = "@runwield/resources/windows-bash";
    const discoveryFile = "packages/resources/windows-bash.ts";
    const worker = `${runtime}/remote/session-save-worker.ts`;
    const browser = "src/ui/workspace/browser/native-tools.ts";
    const browserHelper = "src/ui/workspace/shared/indirect-tools.ts";
    const host = "src/agent-host.ts";
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./host/native-file-shell-tools": "./native-file-shell-tools.ts" },
        }),
        "packages/parsing/package.json": JSON.stringify({
            name: "@runwield/parsing",
            exports: { "./bash-command-policy": "./bash-command-policy.ts" },
        }),
        "packages/resources/package.json": JSON.stringify({
            name: "@runwield/resources",
            exports: { "./windows-bash": "./windows-bash.ts" },
        }),
        [entry]: 'import "./native-file-shell-tools/read.ts"; export interface NativeTools {}',
        [helper]: 'import type { Settings } from "../../../src/settings.ts";',
        [policyFile]: "export {};",
        [discoveryFile]: "export {};",
        [worker]: 'import "../native-file-shell-tools/read.ts";',
        "src/settings.ts": "export type Settings = string;",
        [browser]: `import type { NativeTools } from "${specifier}";\nimport "../shared/indirect-tools.ts";`,
        [browserHelper]: `import "${specifier}";`,
        [host]: [
            `import "${specifier}"; import "${policy}"; import "${discovery}";`,
            'import "./tools/read.ts"; import "./shared/bash-command-policy.ts"; import "./shared/windows-bash.ts";',
            `import "../${entry}"; import "../${policyFile}"; import "../${discoveryFile}";`,
            `import "../${helper}";`,
        ].join("\n"),
    });

    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser || file === browserHelper),
        [
            {
                file: browserHelper,
                line: 1,
                message: "File and Bash tool bindings are available only to native Session hosts.",
            },
        ],
    );
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === host).map(({ line, message }) => [line, message]),
        [
            [2, `Import from ${specifier}.`],
            [2, `Import from ${policy}.`],
            [2, `Import from ${discovery}.`],
            [3, `Import from ${specifier}.`],
            [3, `Import from ${policy}.`],
            [3, `Import from ${discovery}.`],
            [
                4,
                `Private import "../${helper}" from @runwield/session-runtime. Use an entry point declared in ${join(runtime, "package.json")}.`,
            ],
        ],
    );
    assert(
        diagnostics.some(({ message }) => message.includes(`${normalize(helper)} -> ${join("src", "settings.ts")}`)),
    );
    assert(diagnostics.some(({ message }) => message.includes(`${normalize(worker)} -> ${normalize(helper)}`)));
});

test("Plan submission uses the native Session host entry and keeps its helpers private", async (context) => {
    const runtime = "packages/session-runtime";
    const specifier = "@runwield/session-runtime/host/plan-submission";
    const entry = `${runtime}/plan-written-tool.ts`;
    const sequence = `${runtime}/plan-written-tool/sequence-review-handoff.ts`;
    const settings = `${runtime}/plan-written-tool/planned-verification-command.ts`;
    const worker = `${runtime}/remote/session-save-worker.ts`;
    const browser = "src/ui/workspace/browser/plan-submission.ts";
    const host = "src/agent-host.ts";
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: {
                "./host/plan-submission": "./plan-written-tool.ts",
            },
        }),
        [entry]:
            'import "./plan-written-tool/sequence-review-handoff.ts"; import "./plan-written-tool/planned-verification-command.ts"; import "../../src/settings.ts"; export interface PlanSubmission {}',
        [sequence]: 'import "../../../src/settings.ts";',
        [settings]: 'import type { Settings } from "../../../src/settings.ts";',
        [worker]: 'import "../plan-written-tool/sequence-review-handoff.ts";',
        "src/settings.ts": "export type Settings = string;",
        [browser]: `import type { PlanSubmission } from "${specifier}";
import "${specifier}";`,
        [host]: [
            `import "${specifier}";`,
            'import "./tools/plan-written.ts";',
            'import "./shared/workflow/sequence-review-handoff.ts";',
            'import "./shared/workflow/planned-verification-command.ts";',
            `import "../${entry}";`,
            `import "../${sequence}"; import "../${settings}";`,
        ].join("\n"),
    });

    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser),
        [
            {
                file: browser,
                line: 2,
                message: "The Plan submission tool is available only to native Session hosts.",
            },
        ],
    );
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === host).map(({ line, message }) => [line, message]),
        [
            [2, `Import from ${specifier}.`],
            [3, `Import from ${specifier}.`],
            [4, `Import from ${specifier}.`],
            [5, `Import from ${specifier}.`],
            ...[sequence, settings].map((file) => [
                6,
                `Private import "../${file}" from @runwield/session-runtime. Use an entry point declared in ${join(runtime, "package.json")}.`,
            ]),
        ],
    );
    for (const file of [entry, sequence, settings]) {
        assert(
            diagnostics.some(({ message }) => message.includes(`${normalize(file)} -> ${join("src", "settings.ts")}`)),
            file,
        );
    }
    assert(diagnostics.some(({ message }) => message.includes(`${normalize(worker)} -> ${normalize(sequence)}`)));
});

test("runtime installation and binary checks use the Resources entries", async (context) => {
    const install = "@runwield/resources/runtime-install";
    const binaries = "@runwield/resources/runtime-binaries";
    const resources = "packages/resources";
    const cli = "apps/cli/cli.ts";
    const script = "scripts/package.ts";
    const { lintRepository } = await makeRepository(context, {
        [`${resources}/package.json`]: JSON.stringify({
            name: "@runwield/resources",
            exports: {
                "./runtime-install": "./runtime-install.ts",
                "./runtime-binaries": "./runtime-binaries.ts",
            },
        }),
        [`${resources}/runtime-install.ts`]: "export interface RunWieldPackageInstall {}",
        [`${resources}/runtime-binaries.ts`]: 'import "./runtime-install.ts";',
        [cli]: [
            `import "${install}"; import "${binaries}";`,
            'import "../../src/shared/package-install.ts"; import "../../src/shared/runtime-preflight.ts";',
            `import "../../${resources}/runtime-install.ts"; import "../../${resources}/runtime-binaries.ts";`,
        ].join("\n"),
        [script]: [
            `import type { RunWieldPackageInstall } from "${install}";`,
            'import type { RunWieldPackageInstall } from "../src/shared/package-install.ts";',
        ].join("\n"),
    });

    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === cli || file === script).map(({ line, message }) => [line, message]),
        [
            [2, `Import from ${install}.`],
            [2, `Import from ${binaries}.`],
            [3, `Import from ${install}.`],
            [3, `Import from ${binaries}.`],
            [2, `Import from ${install}.`],
        ],
    );
});

test("native interviews stay behind the Session host entry", async (context) => {
    const runtime = "packages/session-runtime";
    const specifier = "@runwield/session-runtime/host/user-interview";
    const entry = `${runtime}/user-interview-tool.ts`;
    const worker = `${runtime}/remote/session-save-worker.ts`;
    const browser = "src/ui/workspace/browser/interview.ts";
    const host = "src/interview-host.ts";
    const rootTypes = "src/interview-types.ts";
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./host/user-interview": "./user-interview-tool.ts" },
        }),
        [entry]: 'import type { Answer } from "../../src/interview-types.ts"; export type Interview = Answer;',
        [worker]: 'import "../user-interview-tool.ts";',
        [browser]: `import type { Interview } from "${specifier}";\nimport "${specifier}";`,
        [host]: `import "${specifier}";\nawait import("./tools/user-interview.ts");\nimport "../${entry}";`,
        [rootTypes]: "export type Answer = string;",
    });

    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === browser),
        [{ file: browser, line: 2, message: "The interview tool binding is available only to native Session hosts." }],
    );
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === host).map(({ line, message }) => [line, message]),
        [
            [2, `Import from ${specifier}.`],
            [3, `Import from ${specifier}.`],
        ],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${normalize(entry)} -> ${normalize(rootTypes)}`)));
    assert(diagnostics.some(({ message }) => message.includes(`${normalize(worker)} -> ${normalize(entry)}`)));
});

test("native Session callers use public host entries and invocation keeps composition lazy", async (context) => {
    const runtime = "packages/session-runtime";
    const entry = `${runtime}/native-agent-turns.ts`;
    const composition = `${runtime}/native-session.ts`;
    const tool = `${runtime}/native-tools/see-image.ts`;
    const specifier = "@runwield/session-runtime/host/native-agent-turns";
    const nativeSession = "@runwield/session-runtime/host/native-session";
    const nativeTool = "@runwield/session-runtime/host/native-tools/see-image";
    const loader = `function load() { return import("${nativeSession}"); }`;
    const host = "src/native-caller.ts";
    const internal = `${runtime}/internal.ts`;
    const browser = "src/ui/workspace/browser/agent.ts";
    const worker = `${runtime}/remote/worker.ts`;
    const { lint, lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: {
                "./host/native-agent-turns": "./native-agent-turns.ts",
                "./host/native-session": "./native-session.ts",
                "./host/native-tools/see-image": "./native-tools/see-image.ts",
            },
        }),
        [entry]: loader,
        [composition]: 'import "./native-tools/see-image.ts";',
        [tool]: "export {};",
        [host]: `import "${specifier}";
import "../${entry}";
import "./shared/session/session.ts";
import "../${composition}";`,
        [internal]: `await import("${specifier}");
await import("./native-agent-turns.ts");`,
        [browser]: `import "${specifier}";
import "${nativeSession}";
import "${nativeTool}";`,
        [worker]: `import "${nativeSession}";`,
    });

    const diagnostics = lintRepository();
    assert.deepEqual(
        diagnostics.filter(({ file }) => file === host || file === internal || file === browser),
        [
            { file: host, line: 2, message: `Import from ${specifier}.` },
            { file: host, line: 3, message: `Import from ${nativeSession}.` },
            { file: host, line: 4, message: `Import from ${nativeSession}.` },
            { file: internal, line: 2, message: `Import from ${specifier}.` },
            { file: browser, line: 1, message: "Native Agent turns are available only to native Session hosts." },
            {
                file: browser,
                line: 2,
                message: "Native Session composition is available only to native Session hosts.",
            },
            {
                file: browser,
                line: 3,
                message: "Native Session composition is available only to native Session hosts.",
            },
        ],
    );
    assert(diagnostics.some(({ message }) => message.includes(`${normalize(worker)} -> ${normalize(composition)}`)));
    for (const source of [
        `import "${nativeSession}";`,
        'function load() { return import("./native-session.ts"); }',
        `function load() { return import("${nativeTool}"); }`,
    ]) {
        assert(
            lint(source, entry).some(
                ({ message }) => message === "Native Agent turns load Session composition on invocation.",
            ),
        );
    }
    assert.deepEqual(
        lint(
            `${loader}
load();
const builders = load();`,
            entry,
        ),
        [2, 3].map((line) => ({
            file: entry,
            line,
            message: "Native Agent turn entry allows only imports, re-exports, functions, and types at module scope.",
        })),
    );
});

test("native prompt and backend module graphs cannot reach application code", async (context) => {
    const runtime = "packages/session-runtime";
    const entry = `${runtime}/native-agent-turns.ts`;
    const prompt = `${runtime}/native-pi-prompt.ts`;
    const backend = `${runtime}/execution-backend.ts`;
    const helper = `${runtime}/backend-helper.ts`;
    const app = "src/native-helper.ts";
    const builder = `${runtime}/native-session.ts`;
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: {
                "./host/native-agent-turns": "./native-agent-turns.ts",
                "./host/native-session": "./native-session.ts",
            },
        }),
        [entry]:
            'function load() { return import("@runwield/session-runtime/host/native-session"); } export type Native = string;',
        [prompt]: 'export type Prompt = import("../../src/native-helper.ts").Native;',
        [backend]: 'export type { Backend } from "./backend-helper.ts";',
        [helper]:
            'export type Backend = import("../../src/native-helper.ts").Native; export type { Native } from "@runwield/session-runtime/host/native-agent-turns";',
        [app]: "export type Native = string;",
        [builder]: 'export type Native = import("../../src/native-helper.ts").Native;',
    });

    assert.deepEqual(lintRepository(), [
        {
            file: builder,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${normalize(builder)} -> ${normalize(app)}.`,
        },
        {
            file: prompt,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${normalize(prompt)} -> ${normalize(app)}.`,
        },
        {
            file: helper,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${normalize(backend)} -> ${normalize(helper)} -> ${normalize(app)}.`,
        },
        {
            file: builder,
            line: 1,
            message: `@runwield/session-runtime depends on root src/: ${normalize(backend)} -> ${normalize(helper)} -> ${normalize(entry)} -> ${normalize(builder)} -> ${normalize(app)}.`,
        },
    ]);
});

test("native Session composition can reference host types without skipping executable or indirect host imports", async (context) => {
    const runtime = "packages/session-runtime";
    const composition = `${runtime}/native-session.ts`;
    const hosted = `${runtime}/hosted-session.ts`;
    const host = `${runtime}/host.ts`;
    const executableTool = `${runtime}/native-tools/executable.ts`;
    const indirectTool = `${runtime}/native-tools/indirect.ts`;
    const app = "src/legacy.ts";
    const indirectApp = "src/indirect-legacy.ts";
    const { lintRepository } = await makeRepository(context, {
        [`${runtime}/package.json`]: JSON.stringify({
            name: "@runwield/session-runtime",
            exports: { "./host/native-session": "./native-session.ts", "./host": "./host.ts" },
        }),
        [composition]:
            'import type { HostedSession } from "./hosted-session.ts"; export type BuilderHost = HostedSession;',
        [hosted]: 'import "../../src/legacy.ts"; export class HostedSession {}',
        [host]: 'export { HostedSession } from "./hosted-session.ts"; import "../../src/indirect-legacy.ts";',
        [executableTool]: 'import { HostedSession } from "../hosted-session.ts"; new HostedSession();',
        [indirectTool]: 'import type { HostedSession } from "../host.ts"; export type ToolHost = HostedSession;',
        [app]: "export {};",
        [indirectApp]: "export {};",
    });

    const diagnostics = lintRepository();
    assert(!diagnostics.some(({ message }) => message.includes(`${normalize(composition)} ->`)));
    assert(
        diagnostics.some(({ message }) =>
            message.includes(`${normalize(executableTool)} -> ${normalize(hosted)} -> ${normalize(app)}`),
        ),
    );
    assert(
        diagnostics.some(({ message }) =>
            message.includes(`${normalize(indirectTool)} -> ${normalize(host)} -> ${normalize(indirectApp)}`),
        ),
    );
});
