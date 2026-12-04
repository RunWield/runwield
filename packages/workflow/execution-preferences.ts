import type { JsonValue } from "@runwield/parsing/jsonc";
import type { ExecutionPublicationPolicy } from "@runwield/plan-storage-format";
import {
    getExactProjectCustomSetting,
    patchExactProjectCustomSetting,
    readCustomSettings,
    updateCustomSetting,
    updateProjectSettingSection,
} from "@runwield/pi-ai/settings";

/** The two independent grants for workflows that edit a non-Git Project in place. */
export type NonGitExecutionKind = "featurePlan" | "quickFix";

/** The scopes exposed in the settings menu. */
export type ExecutionPreferenceScope = "global" | "project";

/** Effective preferences for execution and publication in a Project. */
export interface WorkflowExecutionPreferenceSnapshot {
    readonly cleanupMergedWorktrees: boolean;
    readonly autoMergePlansIntoTargetBranch: boolean;
    readonly publication: Readonly<ExecutionPublicationPolicy>;
}

/** Update one preference while preserving settings owned by other features. */
export interface WorkflowExecutionPreferenceUpdate {
    readonly key:
        | "cleanupMergedWorktrees"
        | "autoMergePlansIntoTargetBranch"
        | "planDeliveryCopies"
        | "workRecordDeliveryCopies"
        | "autoGenerateWorkRecords";
    readonly enabled: boolean;
}

/** Execution policy and remembered non-Git consent for an explicitly supplied Project. */
export interface WorkflowExecutionPreferences {
    /** Read effective preferences, applying Project settings over personal settings. */
    read(projectRoot: string): WorkflowExecutionPreferenceSnapshot;
    /** Check for an explicit Project auto-merge override when updating personal settings. */
    hasProjectAutoMergeOverride(projectRoot: string): boolean;
    /** Save one execution preference to the given scope through native settings. */
    update(
        projectRoot: string,
        scope: ExecutionPreferenceScope,
        preference: WorkflowExecutionPreferenceUpdate,
    ): Promise<void>;
    /** Commit the first folder import answer alongside its Plan copy preference and return the recorded answer. */
    applyPlanImportCopyChoice(projectRoot: string, answer: boolean): boolean;
    /** Check the grant for this Project and workflow kind without consulting personal settings. */
    hasNonGitConsent(projectRoot: string, kind: NonGitExecutionKind): boolean;
    /** Persist a user-approved in-place execution grant on the specified Project. */
    rememberNonGitConsent(projectRoot: string, kind: NonGitExecutionKind): void;
}

const NON_GIT_CONSENT = "nonGitExecutionConsent";

function settingsSection(value: JsonValue | undefined) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function mergedSection(personal: JsonValue | undefined, project: JsonValue | undefined) {
    if (project === undefined) return settingsSection(personal);
    const override = settingsSection(project);
    return override && { ...settingsSection(personal), ...override };
}

function requireProjectRoot(projectRoot: string): void {
    if (!projectRoot) throw new Error("Workflow execution preferences require a Project root.");
}

export const workflowExecutionPreferences: WorkflowExecutionPreferences = {
    read(projectRoot) {
        requireProjectRoot(projectRoot);
        const personal = readCustomSettings("global", projectRoot);
        const project = readCustomSettings("project", projectRoot);
        const plans = mergedSection(personal.plans, project.plans);
        const records = mergedSection(personal.workRecords, project.workRecords);
        return {
            cleanupMergedWorktrees:
                (project.cleanupMergedWorktrees === undefined
                    ? personal.cleanupMergedWorktrees
                    : project.cleanupMergedWorktrees) !== false,
            autoMergePlansIntoTargetBranch: plans?.autoMergeIntoTargetBranch === true,
            publication: {
                plans: plans?.deliveryCopies === true,
                workRecords: records?.deliveryCopies !== false,
                autoGenerateRecords: records?.autoGenerateOnPlanCompletion !== false,
            },
        };
    },
    hasProjectAutoMergeOverride(projectRoot) {
        requireProjectRoot(projectRoot);
        const { plans } = readCustomSettings("project", projectRoot);
        return settingsSection(plans)?.autoMergeIntoTargetBranch !== undefined;
    },
    async update(projectRoot, scope, { key, enabled }) {
        requireProjectRoot(projectRoot);
        switch (key) {
            case "cleanupMergedWorktrees":
                await updateCustomSetting({ kind: "set", key, value: enabled }, scope, projectRoot);
                break;
            case "autoMergePlansIntoTargetBranch":
                await updateCustomSetting(
                    { kind: "patch", key: "plans", fields: { autoMergeIntoTargetBranch: enabled } },
                    scope,
                    projectRoot,
                );
                break;
            case "planDeliveryCopies":
                await updateCustomSetting(
                    { kind: "patch", key: "plans", fields: { deliveryCopies: enabled } },
                    scope,
                    projectRoot,
                );
                break;
            case "workRecordDeliveryCopies":
                await updateCustomSetting(
                    { kind: "patch", key: "workRecords", fields: { deliveryCopies: enabled } },
                    scope,
                    projectRoot,
                );
                break;
            case "autoGenerateWorkRecords":
                await updateCustomSetting(
                    { kind: "patch", key: "workRecords", fields: { autoGenerateOnPlanCompletion: enabled } },
                    scope,
                    projectRoot,
                );
                break;
        }
    },
    applyPlanImportCopyChoice(projectRoot, answer) {
        requireProjectRoot(projectRoot);
        const section = updateProjectSettingSection("plans", projectRoot, (plans) =>
            typeof plans.importDeliveryCopiesAnswer === "boolean"
                ? plans
                : { ...plans, deliveryCopies: answer, importDeliveryCopiesAnswer: answer },
        );
        return section.importDeliveryCopiesAnswer === true;
    },
    hasNonGitConsent(projectRoot, kind) {
        requireProjectRoot(projectRoot);
        return settingsSection(getExactProjectCustomSetting(NON_GIT_CONSENT, projectRoot))?.[kind] === true;
    },
    rememberNonGitConsent(projectRoot, kind) {
        requireProjectRoot(projectRoot);
        patchExactProjectCustomSetting(NON_GIT_CONSENT, { [kind]: true }, projectRoot);
    },
};
