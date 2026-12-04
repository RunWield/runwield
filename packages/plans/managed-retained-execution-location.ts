import { join } from "node:path";
import { projects, type HomeProjectOwner } from "@runwield/projects";
import { operationHash } from "./operation-receipts.ts";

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

export function retainedManagedAttemptDirectory(owner: HomeProjectOwner, checkoutId: string, attemptId: string) {
    return join(retainedManagedExecutionRoot(owner), operationHash(`${checkoutId}/${attemptId}`));
}
