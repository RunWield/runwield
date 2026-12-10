import { commitPlanImportCopyPreference } from "@runwield/plans/plan-import";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { test } from "node:test";
import { equal, deepEqual, rejects } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { withPlanCommandFixture } from "./plans-command-test-fixture.ts";
import { runPlansCommand } from "./index.ts";
import { importedPlanCopyChoice } from "@runwield/plans/plan-import";

import { getExactProjectCustomSetting, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { projects } from "@runwield/projects";

test("public Plan import preserves sources and retries without duplicate packages or implicit copy consent", async () => {
    await withPlanCommandFixture("public-plan-import-", async ({ projectRoot }) => {
        const folder = join(projectRoot, "docs/plans");
        const source = join(folder, "proposal.md");
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(source, "# Proposal\n");
        deepEqual(await checkoutPlanDocuments.open(projectRoot).list(), []);
        await runPlansCommand(["import", source]);
        const first = await checkoutPlanDocuments.open(projectRoot).list();
        equal(first.length, 1);
        await runPlansCommand(["import", folder]);
        const second = await checkoutPlanDocuments.open(projectRoot).list();
        equal(second.length, 1);
        equal(second[0].attrs.planId, first[0].attrs.planId);
        equal(await fs.readFile(source, "utf8"), "# Proposal\n");
        deepEqual(workflowExecutionPreferences.read(projectRoot).publication, {
            plans: false,
            workRecords: true,
            autoGenerateRecords: true,
        });
        equal(getExactProjectCustomSetting("plans", projectRoot), undefined);
    });
});

for (const answer of ["", "yes", "no", null] as const) {
    test(`folder import records only an actual delivery-copy answer ${JSON.stringify(answer)}`, async () => {
        await withPlanCommandFixture("plan-import-consent-", async ({ projectRoot }) => {
            const { setExactProjectCustomSetting } = await import("@runwield/pi-ai/settings");
            const process = (await import("node:process")).default;
            const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
            const originalPrompt = globalThis.prompt;
            let prompts = 0;
            Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
            globalThis.prompt = () => {
                prompts++;
                return answer;
            };
            try {
                setExactProjectCustomSetting("plans", { anotherPreference: "preserved" }, projectRoot);
                setExactProjectCustomSetting("workRecords", { deliveryCopies: false }, projectRoot);
                const folder = join(projectRoot, "docs/plans");
                await fs.mkdir(folder, { recursive: true });
                await fs.writeFile(join(folder, "choice.md"), "# Choice\n");
                await runPlansCommand(["import", folder]);
                equal(prompts, 1);
                const expected = answer === null ? undefined : answer !== "no";
                const saved = getExactProjectCustomSetting("plans", projectRoot);
                deepEqual(
                    saved,
                    expected === undefined
                        ? { anotherPreference: "preserved" }
                        : {
                              anotherPreference: "preserved",
                              deliveryCopies: expected,
                              importDeliveryCopiesAnswer: expected,
                          },
                );
                deepEqual(workflowExecutionPreferences.read(projectRoot).publication, {
                    plans: expected ?? false,
                    workRecords: false,
                    autoGenerateRecords: true,
                });
                await runPlansCommand(["import", folder]);
                equal(prompts, answer === null ? 2 : 1);
                equal((await checkoutPlanDocuments.open(projectRoot).list()).length, 1);
            } finally {
                globalThis.prompt = originalPrompt;
                if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
                else Reflect.deleteProperty(process.stdin, "isTTY");
            }
        });
    });
}

test("explicit import assigns an idless legacy draft without changing its source", async () => {
    await withPlanCommandFixture("idless-legacy-plan-import-", async ({ projectRoot }) => {
        const folder = join(projectRoot, "docs/plans");
        const source = join(folder, "idless.md");
        const markdown = "---\nclassification: PLANNED_CHANGE\nstatus: draft\n---\n# Idless draft\n";
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(source, markdown);
        await runPlansCommand(["import", source]);
        const plans = await checkoutPlanDocuments.open(projectRoot).list();
        equal(plans.length, 1);
        equal(plans[0].name, "idless");
        equal(typeof plans[0].attrs.planId, "string");
        equal(await fs.readFile(source, "utf8"), markdown);
        await runPlansCommand(["import", source]);
        equal((await checkoutPlanDocuments.open(projectRoot).list())[0].attrs.planId, plans[0].attrs.planId);
    });
});

test("folder import repairs an interrupted copy-choice receipt without asking again", async () => {
    await withPlanCommandFixture("recover-plan-import-choice-", async ({ projectRoot }) => {
        const folder = join(projectRoot, "docs/plans");
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(join(folder, "resume.md"), "# Resume\n");
        await runPlansCommand(["import", join(folder, "resume.md")]);
        const checkout = projects.checkout.inspect(projectRoot);
        if (checkout.kind !== "existing") throw new Error("Expected an admitted checkout.");
        const owner = projects.home.find(checkout.identity.projectId, checkout.identity.repositoryId);
        if (!owner) throw new Error("Expected a personal Project store.");
        const receipt = join(projects.home.storeLocation(owner), "internal/plan-packages/import-copy-choice.json");
        setExactProjectCustomSetting("plans", { archiveKeepLast: 4 }, projectRoot);
        // Reopen the real persisted state after the settings commit and before the Plan receipt.
        equal(commitPlanImportCopyPreference(projectRoot, true), true);
        await rejects(fs.stat(receipt), { code: "ENOENT" });
        const settings = join(projectRoot, ".wld", "settings.json");
        deepEqual(JSON.parse(await fs.readFile(settings, "utf8")).plans, {
            archiveKeepLast: 4,
            deliveryCopies: true,
            importDeliveryCopiesAnswer: true,
        });
        // A later active preference remains distinct from the original one-time choice.
        await workflowExecutionPreferences.update(projectRoot, "project", {
            key: "planDeliveryCopies",
            enabled: false,
        });
        equal(commitPlanImportCopyPreference(projectRoot, false), true);
        equal(await importedPlanCopyChoice(projectRoot, folder), false);
        await runPlansCommand(["import", folder]);
        deepEqual(JSON.parse(await fs.readFile(receipt, "utf8")), { version: 1, deliveryCopies: true });
        deepEqual(JSON.parse(await fs.readFile(settings, "utf8")).plans, {
            archiveKeepLast: 4,
            deliveryCopies: false,
            importDeliveryCopiesAnswer: true,
        });
    });
});
