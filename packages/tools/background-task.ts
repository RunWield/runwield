import type { Static } from "typebox";
import type { backgroundTaskDefinition } from "./definitions/background-task.ts";

type BackgroundTaskParameters = Static<typeof backgroundTaskDefinition.parameters>;

export type PreparedBackgroundTask =
    | { action: "start"; command: string; timeoutMs?: number }
    | { action: "timer"; seconds: number; repeat: boolean }
    | { action: "cancel" | "status"; taskId: string };

export function prepareBackgroundTask(params: BackgroundTaskParameters): PreparedBackgroundTask {
    const { action, task_id, command, timeout, seconds, repeat } = params;
    if (action === "timer") {
        if (command !== undefined || timeout !== undefined || task_id !== undefined) {
            throw new Error("Timer does not accept command, timeout, or task_id.");
        }
        if (seconds === undefined || !Number.isInteger(seconds) || seconds <= 0 || seconds * 1000 > 2_147_483_647) {
            throw new Error("Timer requires a positive whole number of seconds, at most 2147483.");
        }
        if (repeat !== undefined && typeof repeat !== "boolean") throw new Error("Repeat must be a boolean.");
        return { action, seconds, repeat: repeat ?? false };
    }
    if (seconds !== undefined || repeat !== undefined) throw new Error(`${action} does not accept seconds or repeat.`);
    if (action === "start") {
        if (!command?.trim() || task_id !== undefined) {
            throw new Error("Start requires command and no task_id.");
        }
        if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2_147_483_647)) {
            throw new Error("Timeout must be a positive finite number of seconds.");
        }
        return { action, command, ...(timeout === undefined ? {} : { timeoutMs: timeout * 1000 }) };
    }
    if (!task_id || command !== undefined || timeout !== undefined) {
        throw new Error(`${action} requires task_id and no command or timeout.`);
    }
    return { action, taskId: task_id };
}
