import { PlanServerUpgradeRequiredError } from "../plan-server/client.ts";
import {
    PlanNotFoundError,
    PlanShareServerMismatchError,
    PlanPushServerMismatchError,
    PlanUnshareAlreadyDeletedError,
    ProjectStorePreconditionError,
    StalePlanWriteError,
} from "../store-errors.ts";
import {
    PROJECT_STORE_AUTHORING_RESULT_HEADER,
    readProjectStoreBody,
    type PlanShareReplayAssertion,
    type PlanPushReplayAssertion,
    type ProjectStoreBinding,
    type RequestManagedPlanStore,
} from "./wire.ts";
import type { ProjectStoreCommand, ProjectStoreReply } from "./messages.ts";
import {
    PROJECT_STORE_PLAN_REVISION_HEADER,
    isProjectStoreLifecycleMutation,
    validateProjectStoreRequest,
    validateProjectStoreReply,
} from "./protocol.ts";

type ProjectStoreIntent = "prepare_execution" | PlanShareReplayAssertion | { pushAssertion: PlanPushReplayAssertion };

export class ProjectStoreRequestRefusedError extends Error {
    constructor(readonly status: number) {
        super(`Project store request refused (${status}); retain its operation identity.`);
    }
}

/** Validate and execute a command against a bound Plan store. */
export class ProjectStoreClient {
    /** Bind the authenticated request to the supplied Plan store owner. */
    constructor(
        private readonly request: RequestManagedPlanStore,
        readonly binding: ProjectStoreBinding,
    ) {}
    /** Send a command and validate that its reply matches the request and owner. */
    async execute(
        command: ProjectStoreCommand,
        signal?: AbortSignal,
        intent?: ProjectStoreIntent,
    ): Promise<ProjectStoreReply> {
        return (await this.executeWithCapabilities(command, signal, intent)).reply;
    }

    async executeWithCapabilities(command: ProjectStoreCommand, signal?: AbortSignal, intent?: ProjectStoreIntent) {
        const pushAssertion = intent && typeof intent !== "string" && "pushAssertion" in intent ? intent : undefined;
        const shareAssertion = intent && typeof intent !== "string" && "serverUrl" in intent ? intent : undefined;
        const request = { binding: this.binding, command, ...pushAssertion, ...(shareAssertion && { shareAssertion }) };
        validateProjectStoreRequest(request);
        // Transport metadata preserves the command bytes and digest on mixed-version retries.
        const retainReviewAnswer =
            intent !== "prepare_execution" &&
            (command.kind === "review-decision" || command.kind === "sequence-decision");
        const response = await this.request(
            {
                route: "/project-store",
                body: JSON.stringify(request),
                ...(retainReviewAnswer && { retainReviewAnswer }),
            },
            signal,
        );
        const revision = response.headers.get(PROJECT_STORE_PLAN_REVISION_HEADER);
        if (
            response.status === 404 &&
            revision === "missing" &&
            (command.kind === "plan-resource" ||
                command.kind === "revise-plan" ||
                isProjectStoreLifecycleMutation(command))
        )
            throw new PlanNotFoundError(command.planId);
        if (command.kind === "revise-plan" || isProjectStoreLifecycleMutation(command)) {
            if (response.status === 412 && revision && /^[a-f0-9]{64}$/.test(revision))
                throw new StalePlanWriteError(command.expectedRevision, revision);
        }
        if (response.status === 426 && command.kind === "collaboration" && command.intent.action === "share")
            throw new PlanServerUpgradeRequiredError();
        if (response.status === 422 && shareAssertion) throw new PlanShareServerMismatchError();
        if (response.status === 422 && pushAssertion) throw new PlanPushServerMismatchError();
        if (
            response.status === 410 &&
            command.kind === "collaboration" &&
            command.intent.action === "unshare" &&
            command.planId !== undefined
        )
            throw new PlanUnshareAlreadyDeletedError();
        if (response.status === 412) {
            switch (command.kind) {
                case "collaboration":
                    if (command.intent.action === "share" && command.planId !== undefined)
                        throw new ProjectStorePreconditionError("Plan sharing was refused before publication.");
                    if (command.intent.action === "push" && (command.planId !== undefined || pushAssertion))
                        throw new ProjectStorePreconditionError("Plan push was refused before publication.");
                    if (command.intent.action === "unshare" && command.planId !== undefined)
                        throw new ProjectStorePreconditionError("Shared Space changed after unshare confirmation.");
                    break;
                case "author-plan":
                case "create-plan":
                    throw new ProjectStorePreconditionError("Plan already exists.");
                case "revise-plan":
                    throw new ProjectStorePreconditionError("Plan revision changed before authoring.");
                case "edit-documents":
                case "save-epic-artifact":
                    throw new ProjectStorePreconditionError("A Plan document changed before the edit.");
                case "append-epic-qa":
                    throw new ProjectStorePreconditionError("Epic family changed or has no reserved child attempt.");
                case "restore-history":
                    throw new ProjectStorePreconditionError("Plan revision changed before restore.");
                case "review-decision":
                    throw new ProjectStorePreconditionError(
                        "Plan review evidence changed before approval or feedback.",
                    );
            }
        }
        if (!response.ok) throw new ProjectStoreRequestRefusedError(response.status);
        const reply: ProjectStoreReply = JSON.parse(await readProjectStoreBody(response));
        validateProjectStoreReply(reply, request);
        return {
            reply,
            authoringResults: response.headers.get(PROJECT_STORE_AUTHORING_RESULT_HEADER) === "1",
        };
    }
}
