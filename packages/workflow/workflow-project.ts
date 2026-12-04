import type { PlanId } from "@runwield/plans";
import type { ProjectPlanStoreOptions } from "@runwield/plans/store";
import { projects, type ProjectId } from "@runwield/projects";
import { bindProjectWorkflowPlans } from "@runwield/plans/project-store-binding";
import type { ReadWorkflowProgressOptions } from "./progress.ts";
import { readWorkflowSource } from "./workflow-source.ts";

/** Retain the actual Project authority used for Plan and attempt operations. */
export class WorkflowProjectBinding {
    readonly #run;

    constructor(projectId: ProjectId, options: ProjectPlanStoreOptions) {
        const owner = projects.home.current();
        this.#run = bindProjectWorkflowPlans(
            projectId,
            owner && !options.admitted && !options.registry ? { admitted: owner } : options,
        );
    }

    run<Result>(operation: (cwd: string) => Promise<Result>): Promise<Result> {
        return this.#run(operation, "retained");
    }

    readProgress(planId: PlanId, options?: ReadWorkflowProgressOptions) {
        return this.run(async (cwd) => {
            const source = await readWorkflowSource(cwd, planId);
            const { readProjectWorkflowProgress } = await import("./progress.ts");
            return await readProjectWorkflowProgress(source, options);
        });
    }
}
