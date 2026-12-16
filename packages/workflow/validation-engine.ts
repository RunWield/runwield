import { extractYaml } from "@runwield/parsing/front-matter";
import { runValidationAttempt } from "./validation-supervisor.ts";
import type { ValidationLoopArgs } from "./validation-types.ts";

function run(args: ValidationLoopArgs, singleStep: boolean) {
    return runValidationAttempt({
        projectRoot:
            args.executionContext?.projectRoot ?? args.session.getActiveWorkflow()?.projectRoot ?? args.session.cwd,
        planName: args.planName,
        expectedPlanId: args.triageMeta.planId,
        expectedExecutionId: args.expectedExecutionId,
        writer: args.writer,
        singleStep,
        runtime: { kind: "core", session: args.session, bindPorts: () => args },
    });
}

export function runValidationPhase(args: ValidationLoopArgs) {
    return run(args, true);
}

export function runValidationLoop(args: ValidationLoopArgs) {
    return run(args, false);
}

/** Read a status declared in imported Markdown. Saved Plans get status from the store. */
export function getPlanContentStatus(content: string): string | undefined {
    const { attrs } = extractYaml(content) as { attrs?: { status?: string } };
    return typeof attrs?.status === "string" ? attrs.status : undefined;
}
