import {
    inspectPublishedWorkRecordSource,
    readRestoredCheckoutWorkRecordSource,
} from "@runwield/plans/published-recording-source";
import { saveRestoredPlan } from "../plan-store.ts";

/** Prepare a published recording retry, restoring a missing legacy checkout Plan if needed. */
export async function preparePublishedWorkRecordSource(root: string, planName: string) {
    const inspected = await inspectPublishedWorkRecordSource(root, planName);
    if (!inspected) return null;
    if (inspected.kind === "ready") return inspected.source;

    const source = inspected.source;
    await saveRestoredPlan(root, source.name, source.body, source.attrs);
    return await readRestoredCheckoutWorkRecordSource(root, inspected);
}
