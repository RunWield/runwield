/** Host profiles used by compatibility checks and role instructions. */
export type AttachedHostId = "claude-code" | "codex" | "antigravity";

export interface AttachedHost {
    id: AttachedHostId;
    displayName: "Claude Code" | "Codex" | "Antigravity";
    agentLabel: string;
    implementEntrypoint: string;
    reviewEntrypoint: string;
    sequenceReviewEntrypoint: string;
    requestEntrypoint: string;
    ideatorEntrypoint: string;
    guideEntrypoint: string;
    updatePlugin: string;
    updateHost: string;
}

export const ATTACHED_HOSTS: Record<AttachedHostId, AttachedHost> = {
    "claude-code": {
        id: "claude-code",
        displayName: "Claude Code",
        agentLabel: "Claude",
        implementEntrypoint: "/wld:implement",
        reviewEntrypoint: "/wld:plan-review",
        sequenceReviewEntrypoint: "/wld:plan-review",
        requestEntrypoint: "/wld:request",
        ideatorEntrypoint: "/wld:ideator",
        guideEntrypoint: "/wld:guide",
        updatePlugin:
            "Update the plugin in Claude Code: /plugin marketplace update runwield, then /plugin update wld@runwield.",
        updateHost: "Update Claude Code with claude update.",
    },
    codex: {
        id: "codex",
        displayName: "Codex",
        agentLabel: "Codex",
        implementEntrypoint: "$wld:run implement",
        reviewEntrypoint: "$wld:run resume",
        sequenceReviewEntrypoint: "$wld:run review sequence",
        requestEntrypoint: "$wld:run",
        ideatorEntrypoint: "$wld:ideator",
        guideEntrypoint: "$wld:guide",
        updatePlugin:
            "Update the RunWield plugin through Codex's plugin settings or reinstall it from its marketplace.",
        updateHost: "Update Codex through the desktop app or the package manager used to install the CLI.",
    },
    antigravity: {
        id: "antigravity",
        displayName: "Antigravity",
        agentLabel: "Antigravity",
        implementEntrypoint: "/wld implement",
        reviewEntrypoint: "/wld resume",
        sequenceReviewEntrypoint: "/wld review sequence",
        requestEntrypoint: "/wld",
        ideatorEntrypoint: "/wld-ideator",
        guideEntrypoint: "/wld-guide",
        updatePlugin:
            "Update the RunWield plugin in Antigravity from Plugins > Installed or by reinstalling it with agy plugin install.",
        updateHost: "Update Antigravity with agy update or through the Antigravity App.",
    },
};

export function attachedHost(id: string): AttachedHost | null {
    return id === "claude-code" || id === "codex" || id === "antigravity" ? ATTACHED_HOSTS[id] : null;
}
