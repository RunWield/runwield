import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { printCommandHelp } from "../help/index.ts";
import { openLocalPlanStore, parseStoreArgs } from "./local-store.ts";

async function readAnswer(question: string): Promise<string | undefined> {
    const input = createInterface({ input: stdin });
    try {
        stdout.write(`${question} `);
        for await (const answer of input) return answer.trim().toLowerCase();
        return undefined;
    } finally {
        input.close();
    }
}

export async function runPlansDeleteCommand(argv: string[]): Promise<void> {
    const parsed = parseStoreArgs(argv, { boolean: ["cascade", "no-cascade", "yes"] });
    if (parsed.help) {
        printCommandHelp("plans");
        return;
    }
    if (parsed._.length !== 1 || (parsed.cascade && parsed["no-cascade"])) {
        throw new Error("Usage: wld plans delete <name-or-id> [--cascade | --no-cascade] [--yes]");
    }
    const { plans } = await openLocalPlanStore();
    const target = await plans.get(String(parsed._[0]));
    const cascadePreview = await plans.previewDelete(target.id, true);
    const singlePreview = await plans.previewDelete(target.id, false);
    let cascade = Boolean(parsed.cascade);
    if (cascadePreview.dependents.length) {
        const names = new Map(cascadePreview.removed.map(({ id, name }) => [id, name]));
        console.log("[RunWield] Plans with dependencies on this work:");
        for (const plan of cascadePreview.dependents) {
            const dependencies = plan.dependencies.flatMap((id) => {
                const name = names.get(id);
                return name === undefined ? [] : [name];
            });
            console.log(`  ${plan.name} depends on ${dependencies.join(", ")}.`);
        }
        console.log(
            `Without cascade, RunWield deletes ${singlePreview.removed.map(({ name }) => name).join(", ")} and removes the affected dependency links.`,
        );
        console.log(
            `With cascade, RunWield permanently deletes ${cascadePreview.removed.map(({ name }) => name).join(", ")}.`,
        );
        if (!cascade && !parsed["no-cascade"]) {
            if (!stdin.isTTY) throw new Error("Choose --cascade or --no-cascade to delete without terminal input.");
            const answer = await readAnswer("Cascade deletion to dependent Plans? [y/N, or type cancel]");
            if (answer === "y" || answer === "yes") cascade = true;
            else if (answer !== "" && answer !== "n" && answer !== "no") {
                console.log("[RunWield] Plan deletion canceled.");
                return;
            }
        }
    }

    const expected = cascade ? cascadePreview : singlePreview;
    if (expected.unpublished.length) {
        console.log("[RunWield] Deleting these Plans will discard unpublished work:");
        for (const { id, name } of expected.unpublished) console.log(`  ${name} (${id})`);
        if (!parsed.yes) {
            if (!stdin.isTTY) throw new Error("Confirm discarding unpublished work with --yes.");
            const answer = await readAnswer("Permanently delete the selected Plans and unpublished work? [y/N]");
            if (!answer || !/^(y|yes)$/i.test(answer)) {
                console.log("[RunWield] Plan deletion canceled.");
                return;
            }
        }
    }

    const removed = await plans.delete(target.id, {
        cascade,
        discardUnpublished: Boolean(expected.unpublished.length),
        expected,
    });
    console.log(`[RunWield] Deleted ${removed.length} Plan(s).`);
}
