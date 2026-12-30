export type ValidationRepairPromptInput = {
    executionCwd: string;
    repairCwd: string;
    repairsNeeded: string;
    source?: "owner_follow_up";
    worktreeId?: string;
    worktreeBranch?: string;
    worktreeBaseBranch?: string;
    authorityNote?: string;
    completionInstruction?: string;
    ciStateSummary?: string;
};

export const savedRepairReplyInstruction =
    "This Session keeps the repair conversation. If you need a decision or missing information, ask in plain text and stop the turn. The user's next reply continues this repair. Call task_completed only after the repair is complete.";

/**
 * Build the bounded packet for a focused validation repair.
 *
 * The repair Agent gets only repair-scoped checkout facts and the current
 * failure. It never receives the Plan or the general Engineer prompt.
 */
export function buildValidationRepairPrompt(input: ValidationRepairPromptInput): string {
    const contextLines = [
        `- Repair checkout: \`${input.repairCwd}\``,
        ...(input.executionCwd !== input.repairCwd ? [`- Original execution worktree: \`${input.executionCwd}\``] : []),
        ...(input.worktreeId ? [`- Worktree ID: \`${input.worktreeId}\``] : []),
        ...(input.worktreeBranch ? [`- Worktree branch: \`${input.worktreeBranch}\``] : []),
        ...(input.worktreeBaseBranch ? [`- Target branch: \`${input.worktreeBaseBranch}\``] : []),
        ...(input.ciStateSummary ? [`- Current CI state: ${input.ciStateSummary}`] : []),
    ];

    return [
        input.source === "owner_follow_up"
            ? "The owner asked for follow-up before confirming the Plan. Follow their instructions and verify the result before calling task_completed."
            : "RunWield validation found a problem. Address only the repair context below, verify the repair, and call task_completed when the repair is complete.",
        "",
        "If something blocks the repair and leaves any supplied item open, do not call task_completed. Finish what you can, then end your turn in plain text: what you fixed, which item is blocked, what stopped you, and what would unblock it. Validation pauses there and the user decides; a completion signal over an unfinished repair sends the loop back around a problem it cannot solve.",
        "",
        "This is a focused repair session. Use the existing implementation as the starting point. Do not repeat the original implementation, broaden the task, or infer requirements outside the supplied repair context.",
        ...(input.authorityNote ? ["", input.authorityNote] : []),
        "",
        "## Work Context",
        "",
        ...contextLines,
        "",
        "## Repairs Needed",
        "",
        input.repairsNeeded.trim() || "Validation failed without a detailed error report.",
        "",
        input.completionInstruction ||
            "When the repair is complete, call task_completed with a concise bullet-point report of the repair and verification result.",
    ].join("\n");
}

interface SetupRepairPromptInput {
    executionCwd: string;
    repairCwd: string;
    command: string;
    exitCode?: number;
    reason?: string;
    output: string;
    preservedPath?: string;
    worktreeBaseBranch?: string;
    staging?: boolean;
}

export function buildSetupRepairPrompt(input: SetupRepairPromptInput): string {
    return buildValidationRepairPrompt({
        executionCwd: input.executionCwd,
        repairCwd: input.repairCwd,
        worktreeBaseBranch: input.worktreeBaseBranch,
        authorityNote: input.staging
            ? "Work only in the publication checkout. Leave the original execution worktree and landing branch unchanged."
            : "Work only in the execution worktree. Leave the primary Project checkout unchanged.",
        repairsNeeded: [
            input.reason ?? `Worktree setup failed${input.exitCode === undefined ? "" : ` (exit ${input.exitCode})`}.`,
            `Setup command:\n${input.command}`,
            `Setup output:\n${input.output || "(The command did not produce output.)"}`,
            ...(input.preservedPath ? [`Files and Git state were preserved at ${input.preservedPath}.`] : []),
            "Fix the repository files used by setup, or edit worktree_setup_command in this checkout's .wld/settings.json. Setup commands must not change Git history or merge state.",
        ].join("\n\n"),
        completionInstruction: "When the repair is complete, call task_completed. RunWield will retry setup.",
    });
}
