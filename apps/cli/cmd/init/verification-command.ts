import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createSaveProjectCommandsTool } from "@runwield/session-runtime/host/native-tools/init-verification-command";

export interface InitVerificationCommandOperation {
    tool: ToolDefinition;
    getConfirmedCommand(): string | undefined;
    getConfirmedSetupCommand(): string | undefined;
}

export interface InitVerificationCommandOperationOptions {
    projectRoot: string;
}

export function createInitVerificationCommandOperation({
    projectRoot,
}: InitVerificationCommandOperationOptions): InitVerificationCommandOperation {
    let confirmedCommand: string | undefined;
    let confirmedSetupCommand: string | undefined;
    const tool = createSaveProjectCommandsTool(projectRoot, {
        onSaved({ verificationCommand, setupCommand }) {
            if (verificationCommand !== undefined) confirmedCommand = verificationCommand;
            if (setupCommand !== undefined) confirmedSetupCommand = setupCommand;
        },
    });
    return {
        tool,
        getConfirmedCommand: () => confirmedCommand,
        getConfirmedSetupCommand: () => confirmedSetupCommand,
    };
}
