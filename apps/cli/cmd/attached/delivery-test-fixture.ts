import { ok as assert } from "node:assert/strict";
import { getCwd } from "../../../../src/constants.ts";
import { writeFile } from "node:fs/promises";
import { captureForegroundProcess } from "@runwield/resources/process";
import { join } from "node:path";
import { attachedValidationFixture } from "./validation-test-fixture.ts";
import { parseDiffFiles } from "@runwield/workflow/review";
import type { AttachedWorkflowView } from "@runwield/workflow/attached-operations";

let indexRuntime: Promise<void> | undefined;
export function prepareIndexRuntime(): Promise<void> {
    return (indexRuntime ||= (async () => {
        const output = await captureForegroundProcess("mnemoteca", { args: ["setup"], cwd: getCwd() });
        assert(output.success, new TextDecoder().decode(output.stderr));
    })());
}

type Fixture = Awaited<ReturnType<typeof attachedValidationFixture>>;
export async function inspectSemantic(fixture: Pick<Fixture, "call">, workflow: AttachedWorkflowView) {
    const action = workflow.nextAction;
    assert(action.kind === "validation" && action.request.kind === "reviewer", JSON.stringify(workflow));
    for (const file of parseDiffFiles(
        action.request.requiredScope === "full" ? action.request.fullDiff : action.request.repairDiff,
    )) {
        const read = await fixture.call("review_diff", workflow, {
            actionId: action.actionId,
            command: "show",
            scope: action.request.requiredScope,
            path: file.path,
            maxBytes: 65536,
        });
        assert(read.ok, JSON.stringify(read));
        workflow = read.workflow;
    }
    return { workflow, actionId: action.actionId };
}
export async function approveSemantic(fixture: Pick<Fixture, "call">, workflow: AttachedWorkflowView) {
    const inspected = await inspectSemantic(fixture, workflow);
    const result = await fixture.call("review_complete", inspected.workflow, {
        actionId: inspected.actionId,
        approved: true,
    });
    assert(result.ok, JSON.stringify(result));
    return result;
}
export async function toDelivery(fixture: Fixture) {
    await prepareIndexRuntime();
    await writeFile(join(fixture.cwd, "marker"), "pass");
    const result = await fixture.call("start_validation", await fixture.status());
    assert(result.ok, JSON.stringify(result));
    return await approveSemantic(fixture, result.workflow);
}
