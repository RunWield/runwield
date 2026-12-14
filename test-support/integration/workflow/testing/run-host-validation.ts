import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import type { ValidationHostResume } from "@runwield/workflow/host-contract";

interface RunHostValidationOptions {
    projectRoot: string;
    planName: string;
    resume?: ValidationHostResume;
}

export async function runHostValidation({ projectRoot, planName, resume }: RunHostValidationOptions) {
    const workflow = await openCheckoutWorkflow({ cwd: projectRoot, planName });
    const attempt = await workflow.resumeAttempt();
    if (resume?.kind === "decision") return attempt.answerInteraction(resume);
    if (resume) return attempt.continueHostValidation(resume);
    return attempt.advanceHostValidation();
}
