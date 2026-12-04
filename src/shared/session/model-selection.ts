import { isUnsupportedModelExecutionBackendError } from "@runwield/pi-ai";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import type { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";

export interface ModelActivationResult {
    status: "active" | "deferred";
    message?: string;
}

/** Reconfigure the real Runtime session without changing future Session defaults. */
export async function setActiveSessionModel(
    runtime: SessionRuntime,
    sessionId: string,
    model: string,
    provider?: string,
    options: { persistUnactivatedDefault?: boolean } = {},
): Promise<ModelActivationResult> {
    const snapshot = runtime.getSessionSnapshot(sessionId);
    if (!snapshot) throw new Error("Cannot set model for a missing runtime session.");

    try {
        const result = await runtime.reconfigureSessionModel(sessionId, model, provider || "");
        if (!result?.ok) throw new Error("The active Session could not switch models.");
    } catch (error) {
        if (!(error instanceof Error) || !isUnsupportedModelExecutionBackendError(error)) throw error;
        return {
            status: "deferred",
            message: `${error.message} The current Session was not switched.`,
        };
    }

    const afterSwitch = runtime.getSessionSnapshot(sessionId);
    if (options.persistUnactivatedDefault !== false && !afterSwitch?.activeAgent) {
        await modelPreferences.setDefaultModel(afterSwitch?.cwd || snapshot.cwd, model, provider);
    }

    return { status: "active" };
}
