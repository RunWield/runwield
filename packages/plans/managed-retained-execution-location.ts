import { join } from "node:path";
import { projects, type HomeProjectOwner } from "@runwield/projects";

export function retainedManagedExecutionRoot(owner: HomeProjectOwner): string {
    projects.home.assertStoreIdentity(owner);
    return join(
        owner.executionAccountHome,
        ".wld",
        "projects",
        owner.projectId,
        "internal",
        "retained-executions",
        owner.repositoryId,
    );
}
