import { join } from "node:path";
import ts from "typescript";
import { desktopRoot } from "./desktop-paths.ts";
import { reviewEditorSource } from "./plannotator-review-source.ts";

const configPath = join(desktopRoot, "tsconfig.desktop-renderer.json");
const loaded = ts.readConfigFile(configPath, ts.sys.readFile);
const config = ts.parseJsonConfigFileContent(loaded.config, ts.sys, desktopRoot);
const host = ts.createCompilerHost(config.options);
const read = host.readFile;
const plannotator = join(desktopRoot, "third_party/plannotator");
host.readFile = (path) => {
    const source = read(path);
    return source === undefined ? source : reviewEditorSource(plannotator, path, source) ?? source;
};
const program = ts.createProgram({ rootNames: config.fileNames, options: config.options, host });
const diagnostics = [...(loaded.error ? [loaded.error] : []), ...config.errors, ...ts.getPreEmitDiagnostics(program)];
if (diagnostics.length) {
    console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, host));
    process.exitCode = 1;
} else console.log("Desktop renderer type check passed.");
