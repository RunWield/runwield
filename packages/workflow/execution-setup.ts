import { checkoutExecutionDocuments } from "@runwield/plans/checkout-execution-documents";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { type PlanFrontMatter } from "@runwield/plans";
import { platform } from "node:process";
import {
    captureForegroundProcess,
    processOutput,
    PROCESS_STREAM_OUTPUT_LIMIT_BYTES,
    spawnForegroundShell,
} from "@runwield/resources/process";
import {
    setCustomSetting,
    setExactProjectCustomSetting,
    getCustomSetting,
    getExactProjectCustomSetting,
} from "@runwield/pi-ai/settings";
import {
    captureValidationSettingsWrite,
    recordValidationSettingsWrite,
    type ValidationSettingsWrite,
    readProjectContextFile,
    readProjectContextRevision,
    isTransferredProjectContext,
    projectCommandSettingsContent,
    recordedProjectContextPaths,
} from "@runwield/project-runtime/worktree-project-context";
import { enterProjectRuntime, resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { captureWorktreeTree } from "@runwield/project-runtime/git-snapshot";

interface SetupLifecyclePlan {
    path: string;
    expected: string;
}

interface SetupSettingsWrite {
    ownership: ValidationSettingsWrite;
    executionBefore: string | null;
    executionAfter: string;
    primaryAfter: string;
}

/** Whether the selected checkout recorded a setup attempt and how far it reached. */
export type ExecutionSetupStatus = "pending" | "ready" | "prepared";

/** A setup command the user must approve or correct. Empty text approves skipping setup. */
export interface ExecutionSetupCommandRequest {
    prompt: string;
    defaultValue?: string;
}

/** Optional user interaction. Workflow keeps ownership of the setup operation and its files. */
export interface ExecutionSetupInteraction {
    /** Return the approved text, or null if the user did not answer. */
    requestCommand(request: ExecutionSetupCommandRequest): Promise<string | null>;
    emitStatus(message: string): void;
    /** Register user cancellation until the prompt, process, and output have settled. */
    trackCancellation(controller: AbortController): () => void;
}

export interface ExecutionSetupOptions {
    materializedPlanPaths?: string[];
    interaction?: ExecutionSetupInteraction;
}

interface SetupReceipt {
    state: ExecutionSetupStatus;
    command: string;
    commitToken: string;
    head: string;
    tree: string;
    index: string;
    materializedPlanPaths?: string[];
    checkpointTree?: string;
    lifecyclePlan?: SetupLifecyclePlan;
    settingsWrite?: SetupSettingsWrite;
    settingsContent?: string | null;
}

function receiptPath(cwd: string): string {
    return join(resolveProjectRuntimeLayout(cwd).selected.internalRoot, "execution-setup.json");
}

async function readReceipt(cwd: string): Promise<SetupReceipt | null> {
    try {
        const receipt: SetupReceipt = JSON.parse(await readFile(receiptPath(cwd), "utf8"));
        if (
            !["pending", "ready", "prepared"].includes(receipt.state) ||
            [receipt.command, receipt.commitToken, receipt.head, receipt.tree, receipt.index].some(
                (value) => typeof value !== "string",
            )
        ) {
            throw new Error(`Invalid worktree setup receipt at ${receiptPath(cwd)}; execution remains paused.`);
        }
        return receipt;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}

async function writeReceipt(cwd: string, receipt: SetupReceipt): Promise<void> {
    const path = receiptPath(cwd);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${crypto.randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(receipt) + "\n");
    await rename(temporary, path);
}

async function git(cwd: string, args: string[]): Promise<string> {
    const output = await captureForegroundProcess("git", { cwd, args });
    if (output.code !== 0) throw new Error(new TextDecoder().decode(output.stderr));
    return new TextDecoder().decode(output.stdout).trim();
}

async function hasCommitHooks(cwd: string): Promise<boolean> {
    const configured = await captureForegroundProcess("git", { cwd, args: ["config", "--get", "core.hooksPath"] });
    if (configured.code === 0 && new TextDecoder().decode(configured.stdout).trim()) return true;
    if (configured.code !== 0 && configured.code !== 1) throw new Error(new TextDecoder().decode(configured.stderr));
    for (const hook of ["pre-commit", "prepare-commit-msg", "commit-msg"]) {
        const path = await git(cwd, ["rev-parse", "--git-path", `hooks/${hook}`]);
        try {
            await access(resolve(cwd, path), platform === "win32" ? constants.F_OK : constants.X_OK);
            return true;
        } catch (error) {
            if (error instanceof Error && "code" in error && ["ENOENT", "EACCES"].includes(String(error.code)))
                continue;
            throw error;
        }
    }
    return false;
}

interface SetupSelection {
    command: string;
    confirmed: boolean;
}

async function selectSetupCommand(
    cwd: string,
    interaction?: ExecutionSetupInteraction,
): Promise<SetupSelection | null> {
    const exact = getExactProjectCustomSetting("worktree_setup_command", cwd);
    const configured = typeof exact === "string" ? exact : getCustomSetting("worktree_setup_command", "project", cwd);
    if (typeof configured === "string") return { command: configured.trim(), confirmed: false };
    if (!(await hasCommitHooks(cwd))) return null;
    if (!interaction)
        throw new Error("Git hooks require an approved worktree_setup_command in project settings before execution.");
    const command = await interaction.requestCommand({
        prompt: `This worktree has Git commit hooks. Enter the project's approved setup command to prepare their dependencies in ${cwd}, or leave empty if this project needs no setup in fresh worktrees. Your answer will be saved in .wld/settings.json for future worktrees. Cancel to pause execution. RunWield will not choose an installer automatically.`,
    });
    if (command === null) throw new Error("Worktree setup was not confirmed; no Agent work began.");
    return { command: command.trim(), confirmed: true };
}

async function snapshot(cwd: string, materializedPlanPaths?: string[]) {
    return {
        head: await git(cwd, ["rev-parse", "HEAD"]),
        tree: await captureWorktreeTree(cwd, materializedPlanPaths),
        index: await git(cwd, ["diff", "--cached", "--binary", "--no-ext-diff"]),
        settingsContent: await readProjectContextFile(cwd, ".wld/settings.json"),
    };
}

async function assertSetupFilesUnchanged(cwd: string, receipt: SetupReceipt) {
    const current = await snapshot(cwd, receipt.materializedPlanPaths);
    const allowedTrees = [receipt.tree, ...(receipt.checkpointTree ? [receipt.checkpointTree] : [])];
    const lifecycle = receipt.state === "ready" ? receipt.lifecyclePlan : undefined;
    let lifecycleMatches = true;
    if (lifecycle) {
        const planChanged =
            !allowedTrees.includes(current.tree) &&
            (await git(cwd, ["diff", "--name-only", receipt.tree, current.tree])) === lifecycle.path;
        lifecycleMatches = await checkoutExecutionDocuments.matchesSetupLifecycleEvidence({
            cwd,
            path: lifecycle.path,
            originalTree: receipt.tree,
            ...(planChanged ? { expected: lifecycle.expected } : {}),
            checkIndex: current.index !== receipt.index,
        });
        if (planChanged && lifecycleMatches) allowedTrees.push(current.tree);
    }
    if (
        receipt.settingsWrite &&
        !allowedTrees.includes(current.tree) &&
        (await git(cwd, ["diff", "--name-only", receipt.tree, current.tree])) === ".wld/settings.json" &&
        (await readProjectContextFile(cwd, ".wld/settings.json")) === receipt.settingsWrite.executionAfter
    ) {
        allowedTrees.push(current.tree);
    }
    const preparationStaged = receipt.state === "ready" && allowedTrees.includes(await git(cwd, ["write-tree"]));
    if (
        (receipt.settingsContent !== undefined &&
            current.settingsContent !== receipt.settingsContent &&
            current.settingsContent !== receipt.settingsWrite?.executionAfter) ||
        current.head !== receipt.head ||
        !lifecycleMatches ||
        !allowedTrees.includes(current.tree) ||
        (current.index !== receipt.index && !preparationStaged)
    ) {
        throw new Error(
            `Worktree setup changed the Plan, project files, staging, or HEAD in ${cwd}. ` +
                "The files are preserved; reconcile those changes before retrying. They will not be committed as preparation.",
        );
    }
    return current;
}

/** Finish only the exact recorded host write, including after a process interruption. */
async function finishSettingsWrite(cwd: string, receipt: SetupReceipt): Promise<SetupReceipt> {
    const intent = receipt.settingsWrite;
    if (!intent) return receipt;
    await assertSetupFilesUnchanged(cwd, receipt);
    const path = ".wld/settings.json";
    const primary = await readProjectContextFile(intent.ownership.primaryRoot, path);
    const execution = await readProjectContextFile(cwd, path);
    if (
        (primary !== intent.ownership.before && primary !== intent.primaryAfter) ||
        (execution !== intent.executionBefore && execution !== intent.executionAfter)
    ) {
        throw new Error(
            "Project settings changed during setup command saving; files are preserved and execution remains paused.",
        );
    }
    if (primary !== intent.primaryAfter)
        await setCustomSetting("worktree_setup_command", receipt.command, "project", cwd);
    if (execution !== intent.executionAfter)
        setExactProjectCustomSetting("worktree_setup_command", receipt.command, cwd);
    if (
        (await readProjectContextFile(intent.ownership.primaryRoot, path)) !== intent.primaryAfter ||
        (await readProjectContextFile(cwd, path)) !== intent.executionAfter
    ) {
        throw new Error(
            "Project settings changed during setup command saving; files are preserved and execution remains paused.",
        );
    }
    await recordValidationSettingsWrite(intent.ownership, receipt.command, "worktree_setup_command");
    // Revalidate after asynchronous settings and provenance writes. Never accept a
    // fresh unrestricted snapshot that could absorb edits made while saving.
    const current = await assertSetupFilesUnchanged(cwd, receipt);
    const next = { ...receipt, settingsWrite: undefined, ...current };
    await writeReceipt(cwd, next);
    return next;
}

async function captureSettingsWrite(cwd: string, command: string): Promise<SetupSettingsWrite> {
    const path = ".wld/settings.json";
    const executionBefore = await readProjectContextFile(cwd, path);
    if (
        executionBefore !== (await readProjectContextRevision(cwd, "HEAD", path)) &&
        !(await isTransferredProjectContext(cwd, path))
    ) {
        throw new Error(
            "Worktree settings contain unrelated edits; they are preserved and will not be committed as preparation.",
        );
    }
    const ownership = await captureValidationSettingsWrite(cwd);
    return {
        ownership,
        executionBefore,
        executionAfter: projectCommandSettingsContent(executionBefore, command, "worktree_setup_command"),
        primaryAfter: projectCommandSettingsContent(ownership.before, command, "worktree_setup_command"),
    };
}

async function prepare(
    cwd: string,
    { materializedPlanPaths = [], interaction }: ExecutionSetupOptions = {},
): Promise<void> {
    await enterProjectRuntime(cwd);
    const saved = await readReceipt(cwd);
    const previous = saved ? await finishSettingsWrite(cwd, saved) : null;
    if (previous?.state === "prepared") return;
    const controller = new AbortController();
    const stopTracking = interaction?.trackCancellation(controller);
    try {
        if (previous) await assertSetupFilesUnchanged(cwd, previous);
        let selection: SetupSelection | null;
        if (previous) {
            if (!interaction)
                throw new Error("Worktree setup retry needs confirmation in a Core Session; execution remains paused.");
            // Retry is also the repair path for a mistyped or obsolete command.
            const command = await interaction.requestCommand({
                prompt: `Worktree setup did not complete in ${cwd}. Confirm or correct the setup command to retry and save it in .wld/settings.json. Empty means no setup is required for fresh worktrees. Cancel to keep execution paused.`,
                defaultValue: previous.command,
            });
            if (command === null) {
                throw new Error("Worktree setup retry was not confirmed; execution remains paused.");
            }
            selection = { command: command.trim(), confirmed: true };
        } else {
            selection = await selectSetupCommand(cwd, interaction);
        }
        if (controller.signal.aborted) throw new Error("Worktree setup canceled; no Agent work began.");
        if (selection === null) return;
        const { command } = selection;
        if (previous) await assertSetupFilesUnchanged(cwd, previous);
        let receipt: SetupReceipt = {
            state: "pending",
            command,
            commitToken: previous?.commitToken ?? crypto.randomUUID(),
            materializedPlanPaths,
            ...(await snapshot(cwd, materializedPlanPaths)),
            ...(selection.confirmed ? { settingsWrite: await captureSettingsWrite(cwd, command) } : {}),
        };
        // Persist the exact command-only write before touching either settings file.
        // A crash can then complete it without adopting unrelated settings edits.
        await writeReceipt(cwd, receipt);
        receipt = await finishSettingsWrite(cwd, receipt);
        if (!command) {
            await writeReceipt(cwd, { ...receipt, state: "ready" });
            if (controller.signal.aborted) throw new Error("Worktree setup canceled; no Agent work began.");
            return;
        }
        interaction?.emitStatus(`Preparing worktree dependencies: ${command}`);
        const process = spawnForegroundShell({ command, cwd, signal: controller.signal });
        const [outcome, stdout, stderr] = await Promise.all([
            process.done,
            processOutput.captureTail(process.stdout, PROCESS_STREAM_OUTPUT_LIMIT_BYTES),
            processOutput.captureTail(process.stderr, PROCESS_STREAM_OUTPUT_LIMIT_BYTES),
        ]);
        const output = processOutput.formatTails(stdout, stderr).trim();
        if (output) interaction?.emitStatus(output);
        if (controller.signal.aborted || outcome.terminatedBy !== null || outcome.exitCode !== 0) {
            throw new Error(
                `Worktree setup ${outcome.terminatedBy !== null || controller.signal.aborted ? "canceled" : `failed (exit ${outcome.exitCode})`}. ` +
                    `No Agent work began. Files are preserved at ${cwd}; retry execution after correcting setup.\n${output}`,
            );
        }
        await assertSetupFilesUnchanged(cwd, receipt);
        await writeReceipt(cwd, { ...receipt, state: "ready" });
        if (controller.signal.aborted) throw new Error("Worktree setup canceled; no Agent work began.");
    } finally {
        stopTracking?.();
    }
}

async function complete(cwd: string): Promise<void> {
    const receipt = await readReceipt(cwd);
    if (receipt) await writeReceipt(cwd, { ...receipt, state: "prepared" });
}

async function reconcileRetry(cwd: string): Promise<ExecutionSetupStatus | null> {
    const saved = await readReceipt(cwd);
    if (!saved || saved.state === "prepared") return saved?.state ?? null;
    const receipt = await finishSettingsWrite(cwd, saved);
    // The unique token is written before Git invokes hooks and included in the
    // commit. Hooks may format those files, so prove the owned commit and path
    // boundary rather than demanding the pre-hook bytes survived unchanged.
    if (receipt.state === "ready" && receipt.checkpointTree) {
        const current = await snapshot(cwd, receipt.materializedPlanPaths);
        const expectedPaths = new Set(
            (await git(cwd, ["diff", "--name-only", receipt.head, receipt.checkpointTree])).split("\n"),
        );
        const committedPaths = (await git(cwd, ["diff", "--name-only", receipt.head, "HEAD"])).split("\n");
        if (
            current.head !== receipt.head &&
            (await git(cwd, ["show", "-s", "--format=%P", "HEAD"])) === receipt.head &&
            (await git(cwd, ["show", "-s", "--format=%B", "HEAD"]))
                .split("\n")
                .includes(`RunWield-Preparation: ${receipt.commitToken}`) &&
            (await git(cwd, ["rev-parse", "HEAD^{tree}"])) === current.tree &&
            (await git(cwd, ["write-tree"])) === current.tree &&
            committedPaths.every((path) => expectedPaths.has(path))
        ) {
            await writeReceipt(cwd, { ...receipt, state: "prepared" });
            return "prepared";
        }
    }
    await assertSetupFilesUnchanged(cwd, receipt);
    return receipt.state;
}

async function recordCheckpoint(cwd: string, materializedPlanPaths: readonly string[]): Promise<string | undefined> {
    const receipt = await readReceipt(cwd);
    if (!receipt) return undefined;
    if (receipt.state === "prepared") return receipt.commitToken;
    const forcedPaths = [...materializedPlanPaths];
    for (const path of await recordedProjectContextPaths(cwd)) {
        if (await isTransferredProjectContext(cwd, path)) forcedPaths.push(path);
    }
    await writeReceipt(cwd, { ...receipt, checkpointTree: await captureWorktreeTree(cwd, forcedPaths) });
    return receipt.commitToken;
}

async function recordLifecycle(cwd: string, path: string, updates: Partial<PlanFrontMatter>): Promise<void> {
    const receipt = await readReceipt(cwd);
    if (!receipt) return;
    const expected = await checkoutExecutionDocuments.prepareSetupLifecycleEvidence(cwd, path, updates);
    await writeReceipt(cwd, { ...receipt, lifecyclePlan: { path, expected } });
}

/** Prepare the selected execution checkout and use its saved receipt to recover interrupted work. */
export const workflowExecutionSetup = {
    /** Read setup progress without changing the checkout or receipt. */
    async readStatus(cwd: string): Promise<ExecutionSetupStatus | null> {
        return (await readReceipt(cwd))?.state ?? null;
    },
    /** Verify a retry before Plan materialization can normalize changes left by setup or a failed hook. */
    reconcileRetry,
    /** Run the configured or approved setup command before the lifecycle write and Git commit hooks. */
    prepare,
    /** Save the exact lifecycle write before applying it to the materialized Plan. */
    recordLifecycle,
    /** Save the preparation tree and return the token to include in the preparation commit. */
    recordCheckpoint,
    /** Mark an existing receipt prepared once the execution preparation transition commits. */
    complete,
};
