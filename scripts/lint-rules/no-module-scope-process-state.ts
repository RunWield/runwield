/**
 * @module scripts/lint-rules/no-module-scope-process-state
 *
 * Bans reading process-global state at module scope.
 *
 * Module-scope calls to `getHomeDir()` or `getCwd()` snapshot whatever the
 * process happened to have set when the module loaded. Read them inside a
 * function instead via `packages/resources/home.ts`, which owns access to
 * process home and cwd.
 */

import type { TSESTree } from "@typescript-eslint/utils";

interface ProcessStateReport {
    node: TSESTree.CallExpression;
    message: string;
    hint: string;
}

interface ProcessStateRuleContext {
    filename: string;
    report(diagnostic: ProcessStateReport): void;
}

/** Calls that must not appear at module scope. */
const BANNED = new Map([
    ["getHomeDir", "getHomeDir()"],
    ["getCwd", "getCwd()"],
]);

/**
 * Flatten a member expression back to dotted source text.
 */
function calleeName(node: TSESTree.Node | null | undefined): string {
    if (!node) return "";
    if (node.type === "Identifier") return node.name;
    if (node.type === "MemberExpression" && !node.computed) {
        const object = calleeName(node.object);
        const property = calleeName(node.property);
        return object && property ? `${object}.${property}` : "";
    }
    return "";
}

export default {
    name: "runwield",
    rules: {
        "no-module-scope-process-state": {
            create(context: ProcessStateRuleContext) {
                // constants.ts owns the accessors every other module calls.
                if (context.filename.replace(/\\/g, "/").endsWith("/packages/resources/home.ts")) return {};

                let functionDepth = 0;
                const enter = () => {
                    functionDepth += 1;
                };
                const exit = () => {
                    functionDepth -= 1;
                };

                return {
                    FunctionDeclaration: enter,
                    "FunctionDeclaration:exit": exit,
                    FunctionExpression: enter,
                    "FunctionExpression:exit": exit,
                    ArrowFunctionExpression: enter,
                    "ArrowFunctionExpression:exit": exit,
                    CallExpression(node: TSESTree.CallExpression) {
                        if (functionDepth > 0) return;
                        const name = calleeName(node.callee);
                        const label = BANNED.get(name);
                        if (!label) return;
                        context.report({
                            node,
                            message: `${label} must not be called at module scope.`,
                            hint:
                                "Module scope runs once on module load and snapshots global state for the life of " +
                                "the process. Call it inside a function " +
                                "(use getHomeDir()/getCwd() from packages/resources/home.ts).",
                        });
                    },
                };
            },
        },
    },
};
