import { Type } from "typebox";

const PARAMETERS = Type.Object(
    {
        action: Type.Enum(["start", "timer", "status", "cancel"]),
        seconds: Type.Optional(Type.Integer({ description: "Positive timer interval in whole seconds." })),
        repeat: Type.Optional(Type.Boolean({ description: "Repeat at the interval; defaults to false." })),
        command: Type.Optional(Type.String()),
        task_id: Type.Optional(Type.String()),
        timeout: Type.Optional(Type.Number({ description: "Optional positive timeout in seconds." })),
    },
    { additionalProperties: false },
);

export const backgroundTaskDefinition = {
    name: "background_task",
    label: "Background Task",
    description:
        "Start an independent shell command with action: start. Start a watcher once, then do other work or end the turn normally. " +
        "Act on the delivered result; do not duplicate the watcher with foreground sleep, status loops, or a timer. " +
        "For a delayed check, use action: timer and seconds. For periodic checks with no completion signal, add repeat: true " +
        "and cancel when the checks are no longer needed. A timer wake tells you when to check, not what to claim. " +
        "Use status or cancel with task_id. Up to five tasks run per Session, and none survive host process exit. ",
    parameters: PARAMETERS,
} as const;
