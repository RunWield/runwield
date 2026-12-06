import { recorderSubmitting } from "../../../../src/shared/work-records/test-fixtures/recording.ts";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";
import { readPublishedDeliverySources } from "@runwield/plans/published-sources";
import { type PackageWorkflowSelection } from "@runwield/plans/project-workflow-scope";
import { projects } from "@runwield/projects";
import { readPlanPackage } from "@runwield/plans/package-storage";
import { withPackageWorkflow } from "@runwield/plans/project-workflow-access";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
const selection: PackageWorkflowSelection = JSON.parse(process.argv[2]);
const current = await readPlanPackage(selection.identity, { planId: selection.planId });
if (current.kind !== "loaded") throw new Error(current.message);
const source = await withPackageWorkflow(
    projects.home.requireCheckout(selection.identity).checkoutRoot,
    { ...selection, expectedRevision: current.metadata.revision },
    async () => {
        const root = projects.home.requireCheckout(selection.identity).checkoutRoot;
        if (process.argv[3] === "historical")
            return (await readPublishedDeliverySources(root, JSON.parse(process.argv[4]))).delivered;
        if (process.argv[3] === "fail" || process.argv[3] === "retry") {
            const { createWorkRecordMnemotecaFixture } =
                await import("../../../../src/shared/work-records/test-fixtures/mnemoteca-port.ts");
            return await openWorkRecordRecording(root, {
                localIndexProcess: createWorkRecordMnemotecaFixture(),
                runRecorder: recorderSubmitting(async (prompt) => {
                    if (process.argv[3] === "fail") throw new Error("Recorder service unavailable");
                    const source = await checkoutWorkRecords.preparePublishedSource(root, current.metadata.name);
                    if (!source || JSON.parse(prompt).source.body !== source.body)
                        throw new Error("Recorder lost retained source");
                    return { title: "Retried delivery", summary: "Recorded retained delivery inputs." };
                }),
            }).retry(current.metadata.name);
        }
        return await checkoutWorkRecords.preparePublishedSource(root, current.metadata.name);
    },
);
console.log(JSON.stringify(source));
