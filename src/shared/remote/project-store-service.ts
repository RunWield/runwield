import { PlanServerUpgradeRequiredError } from "@runwield/plans/plan-server";
import {
    PROJECT_STORE_AUTHORING_RESULT_HEADER,
    PROJECT_STORE_MAX_BYTES,
    PROJECT_STORE_PLAN_REVISION_HEADER,
    PROJECT_STORE_REVIEW_ANSWER_HEADER,
    isProjectStoreLifecycleMutation,
    readProjectStoreBody,
    sameProjectStoreBinding,
    validateProjectStoreRequest,
    type ProjectStoreRequest,
} from "@runwield/plans/project-store-wire";
import {
    ProjectStorePreconditionError,
    PlanShareServerMismatchError,
    PlanPushServerMismatchError,
    PlanUnshareAlreadyDeletedError,
} from "@runwield/plans/store-errors";
import { PlanNotFoundError, StalePlanWriteError } from "@runwield/plans/store";
import { type HomeProjectOwner } from "@runwield/projects";
import type { ManagedProjectStoreLaunch } from "./project-store-launch.ts";
import { PreparedProjectStore, type PlanExecutionHost } from "../../plan-store/index.ts";

export class LaptopProjectStoreService {
    private readonly owner: PreparedProjectStore;
    constructor(
        cwd: string | HomeProjectOwner,
        execution?: PlanExecutionHost,
        launch?: ManagedProjectStoreLaunch,
        signal?: AbortSignal,
    ) {
        this.owner = new PreparedProjectStore(cwd, execution, launch, signal);
    }
    get binding() {
        return this.owner.binding;
    }
    async handle(request: Request, admitted: () => boolean, mutationsAdmitted = true): Promise<Response> {
        if (!admitted()) return new Response(null, { status: 403 });
        if (request.method !== "POST") return new Response(null, { status: 405 });
        let input: ProjectStoreRequest;
        try {
            input = JSON.parse(await readProjectStoreBody(request));
            validateProjectStoreRequest(input);
        } catch {
            return new Response(null, { status: 400 });
        }
        if (
            ("operationId" in input.command ||
                input.command.kind === "confirm-retention" ||
                input.command.kind === "settle-prune-copies" ||
                input.command.kind === "capture-review" ||
                input.command.kind === "sequence-snapshot") &&
            !mutationsAdmitted
        )
            return new Response(null, { status: 403 });
        if (!admitted() || !sameProjectStoreBinding(input.binding, this.owner.binding))
            return new Response(null, { status: 403 });
        try {
            const retainReviewAnswer = request.headers.get(PROJECT_STORE_REVIEW_ANSWER_HEADER) === "1";
            const result = JSON.stringify(
                await this.owner.execute(input.command, {
                    retainReviewAnswer,
                    shareAssertion: input.shareAssertion,
                    pushAssertion: input.pushAssertion,
                }),
            );
            if (new TextEncoder().encode(result).length > PROJECT_STORE_MAX_BYTES)
                return new Response(null, { status: 413 });
            return new Response(result, {
                headers: {
                    "Content-Type": "application/json",
                    [PROJECT_STORE_AUTHORING_RESULT_HEADER]: "1",
                },
            });
        } catch (error) {
            if (input.command.kind === "collaboration") {
                if (error instanceof PlanShareServerMismatchError && input.shareAssertion)
                    return new Response(null, { status: 422 });
                if (error instanceof PlanPushServerMismatchError && input.pushAssertion)
                    return new Response(null, { status: 422 });
                if (error instanceof PlanServerUpgradeRequiredError) return new Response(null, { status: 426 });
                if (
                    error instanceof PlanUnshareAlreadyDeletedError &&
                    input.command.intent.action === "unshare" &&
                    input.command.planId !== undefined
                )
                    return new Response(null, { status: 410 });
                if (error instanceof ProjectStorePreconditionError) return new Response(null, { status: 412 });
            }
            if (input.command.kind === "review-decision" && error instanceof ProjectStorePreconditionError)
                return new Response(null, { status: 412 });
            if (
                error instanceof PlanNotFoundError &&
                (input.command.kind === "plan-resource" ||
                    input.command.kind === "revise-plan" ||
                    isProjectStoreLifecycleMutation(input.command))
            )
                return new Response(null, {
                    status: 404,
                    headers: { [PROJECT_STORE_PLAN_REVISION_HEADER]: "missing" },
                });
            if (input.command.kind === "revise-plan" || isProjectStoreLifecycleMutation(input.command)) {
                if (error instanceof StalePlanWriteError)
                    return new Response(null, {
                        status: 412,
                        headers: { [PROJECT_STORE_PLAN_REVISION_HEADER]: error.currentRevision },
                    });
            }
            if (
                error instanceof StalePlanWriteError &&
                (input.command.kind === "restore-history" ||
                    input.command.kind === "save-epic-artifact" ||
                    input.command.kind === "append-epic-qa" ||
                    input.command.kind === "edit-documents" ||
                    input.command.kind === "create-plan" ||
                    (input.command.kind === "author-plan" && input.command.input.expectedRevision === undefined))
            )
                return new Response(null, { status: 412 });
            return new Response(null, { status: 409 });
        }
    }
}
