/** Project ESLint rule configuration. */
import { TSESLint } from "@typescript-eslint/utils";
import ts from "typescript-eslint";
import react from "eslint-plugin-react";
import ruleNames from "./bun-lint-rules.json" with { type: "json" };
import { rules as parityRules } from "./lint-rules/bun-parity.ts";
import owned from "./lint-rules/no-module-scope-process-state.ts";

const rules: TSESLint.FlatConfig.Rules = Object.fromEntries(ruleNames.map((name) => [name, "error"]));
Object.assign(rules, {
    "no-inner-declarations": ["error", "functions", { blockScopedFunctions: "disallow" }],
    "@typescript-eslint/ban-ts-comment": [
        "error",
        {
            "ts-ignore": "allow-with-description",
            "ts-nocheck": "allow-with-description",
            "ts-expect-error": "allow-with-description",
            minimumDescriptionLength: 1,
        },
    ],
    "@typescript-eslint/no-unused-vars": [
        "error",
        {
            args: "all",
            varsIgnorePattern: "^_",
            argsIgnorePattern: "^_",
            caughtErrors: "all",
            caughtErrorsIgnorePattern: "^_",
            ignoreRestSiblings: false,
        },
    ],
    "@typescript-eslint/no-empty-object-type": [
        "error",
        {
            allowInterfaces: "with-single-extends",
            allowObjectTypes: "always",
        },
    ],
    "@typescript-eslint/no-restricted-types": [
        "error",
        {
            types: Object.fromEntries(
                ["Boolean", "String", "Number", "Symbol", "Function", "Object", "{}"].map((name) => [
                    name,
                    "Use an explicit primitive or signature.",
                ]),
            ),
        },
    ],
    "runwield/no-module-scope-process-state": "error",
});

const linter = new TSESLint.Linter();
export function lintSource(source: string, filename: string): TSESLint.Linter.LintMessage[] {
    return linter.verify(
        source,
        [
            {
                files: ["**/*.{js,jsx,ts,tsx,mjs,mts,cjs,cts}"],
                languageOptions: {
                    parser: ts.parser as TSESLint.FlatConfig.Parser,
                    parserOptions: { ecmaVersion: "latest", sourceType: "module", ecmaFeatures: { jsx: true } },
                },
                plugins: {
                    "@typescript-eslint": ts.plugin as TSESLint.FlatConfig.Plugin,
                    react: { rules: react.rules } as TSESLint.FlatConfig.Plugin,
                    parity: { rules: parityRules },
                    runwield: owned,
                },
                rules,
                linterOptions: { reportUnusedDisableDirectives: true },
            },
        ],
        { filename },
    );
}
