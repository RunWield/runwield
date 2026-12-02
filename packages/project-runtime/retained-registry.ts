/** Inspect retained worktree registries and serialize changes with the registry writer. */
export {
    describeRegistryAmbiguity,
    getWorktreeRegistryPath,
    inspectWorktreeRegistry,
    listEntries,
    findById,
    findByPlanIds,
    readPlanActionWorktreeEvidence,
    withWorktreeRegistryMutation,
} from "./registry-driver.ts";
