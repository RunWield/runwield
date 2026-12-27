import type { openPlanStore, Plan, PlanWriter } from "@runwield/plan-store";

type Plans = ReturnType<typeof openPlanStore>["plans"];

/** The one question RunWield asks when a Plan's text changed after approval. Pausing is first, so Enter is safe. */
export function changedPlanPrompt(planName: string) {
    return {
        prompt: `The Plan ${planName} changed after approval. Accept the current text?`,
        options: [
            { value: "cancel", label: "Leave the Plan paused" },
            { value: "accept", label: "Accept changed Plan" },
        ],
    };
}

export function changedPlanAccepted(value: string | null | undefined) {
    return value === "accept";
}

/**
 * Return the Plan once its current text is approved, or nothing if the user declines and the Plan goes on hold.
 * Asks again when the text changes while the user decides.
 */
export async function confirmChangedPlan(
    plans: Plans,
    writer: PlanWriter,
    accept: (plan: Plan) => Promise<boolean>,
): Promise<Plan | undefined> {
    let review = await plans.review(writer.id);
    while (review.changed) {
        const accepted = await accept(review.plan);
        try {
            const plan = await plans.decideDeviation(
                writer.id,
                review.hash,
                accepted ? "Accepted by the user before continuing." : null,
                writer,
            );
            return accepted ? plan : undefined;
        } catch (error) {
            const latest = await plans.review(writer.id);
            if (latest.hash === review.hash) throw error;
            review = latest;
        }
    }
    return review.plan;
}
