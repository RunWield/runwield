/** The one question RunWield asks before taking a Plan from its current writer. Cancel is first, so Enter is safe. */
export function planTakeoverPrompt(planName: string, owner: string) {
    return {
        prompt: `"${planName}" is in use by ${owner}. Take over this Plan?`,
        options: [
            { value: "cancel", label: "Cancel" },
            { value: "confirm", label: "Take over Plan" },
        ],
    };
}

export function takeoverConfirmed(value: string | null | undefined) {
    return value === "confirm";
}
