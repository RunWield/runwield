import type { JsonValue } from "@runwield/parsing/jsonc";
import {
    getExactProjectCustomSetting,
    patchExactProjectCustomSetting,
    readCustomSettings,
    updateCustomSetting,
    type CustomSettingReadOptions,
} from "@runwield/pi-ai/settings";

/** The two independent grants for workflows that edit a non-Git Project in place. */
export type NonGitExecutionKind = "featurePlan" | "quickFix";

/** The scopes exposed in the settings menu. */
export type ExecutionPreferenceScope = "global" | "project";

export type MechanicalValidationMode = "auto" | "full" | "off";

interface ExecutionPublicationPolicy {
    plans: boolean;
    workRecords: boolean;
    autoGenerateRecords: boolean;
}

/** Effective preferences for execution and publication in a Project. */
export interface WorkflowExecutionPreferenceSnapshot {
    readonly mechanicalValidation: MechanicalValidationMode;
    readonly cleanupMergedWorktrees: boolean;
    readonly autoMergePlansIntoTargetBranch: boolean;
    readonly generateManualQaChecklist: boolean;
    readonly publication: Readonly<ExecutionPublicationPolicy>;
}

/** Update one preference while preserving settings owned by other features. */
export interface WorkflowExecutionPreferenceUpdate {
    readonly key:
        | "cleanupMergedWorktrees"
        | "autoMergePlansIntoTargetBranch"
        | "generateManualQaChecklist"
        | "planDeliveryCopies"
        | "workRecordDeliveryCopies"
        | "autoGenerateWorkRecords";
    readonly enabled: boolean;
}

/** Execution policy and remembered non-Git consent for an explicitly supplied Project. */
export interface WorkflowExecutionPreferences {
    /** Read effective preferences, applying Project settings over personal settings. */
    read(projectRoot: string, options?: CustomSettingReadOptions): WorkflowExecutionPreferenceSnapshot;
    /** Check for an explicit Project auto-merge override when updating personal settings. */
    hasProjectAutoMergeOverride(projectRoot: string): boolean;
    /** Save one execution preference to the given scope through native settings. */
    update(
        projectRoot: string,
        scope: ExecutionPreferenceScope,
        preference: WorkflowExecutionPreferenceUpdate,
    ): Promise<void>;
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
    read(projectRoot, options) {
        requireProjectRoot(projectRoot);
        const personal = readCustomSettings("global", projectRoot, options);
        const project = readCustomSettings("project", projectRoot, options);
        const plans = mergedSection(personal.plans, project.plans);
        const records = mergedSection(personal.workRecords, project.workRecords);
        const mode =
            project.mechanicalValidation === undefined ? personal.mechanicalValidation : project.mechanicalValidation;
        return {
            mechanicalValidation: mode === undefined ? "auto" : mode === "auto" || mode === "off" ? mode : "full",
            cleanupMergedWorktrees:
                (project.cleanupMergedWorktrees === undefined
                    ? personal.cleanupMergedWorktrees
                    : project.cleanupMergedWorktrees) !== false,
            autoMergePlansIntoTargetBranch: plans?.autoMergeIntoTargetBranch === true,
            generateManualQaChecklist:
                (project.generateManualQaChecklist === undefined
                    ? personal.generateManualQaChecklist
                    : project.generateManualQaChecklist) === true,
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
            case "generateManualQaChecklist":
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
    hasNonGitConsent(projectRoot, kind) {
        requireProjectRoot(projectRoot);
        return settingsSection(getExactProjectCustomSetting(NON_GIT_CONSENT, projectRoot))?.[kind] === true;
    },
    rememberNonGitConsent(projectRoot, kind) {
        requireProjectRoot(projectRoot);
        patchExactProjectCustomSetting(NON_GIT_CONSENT, { [kind]: true }, projectRoot);
    },
};
