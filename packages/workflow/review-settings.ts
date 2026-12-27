import { getMergedCustomSetting } from "@runwield/pi-ai/settings";
import type { GuidedReviewMode } from "./review.ts";

/** Resolve the optional human code review gate mode. */
export function getCodeReviewMode(projectRoot: string): "none" | "ask" | "always" {
    if (!projectRoot) throw new Error("getCodeReviewMode: projectRoot is required");
    const mode = getMergedCustomSetting("codereview", projectRoot);
    if (mode === undefined) return "ask";
    if (typeof mode !== "string") return "none";

    const normalized = mode.trim().toLowerCase();
    if (normalized === "ask" || normalized === "always") return normalized;
    return "none";
}

/** Resolve the optional Guided Review generation mode. */
export function getGuidedReviewMode(projectRoot: string): GuidedReviewMode {
    if (!projectRoot) throw new Error("getGuidedReviewMode: projectRoot is required");
    const mode = getMergedCustomSetting("guidedReview", projectRoot);
    if (mode === undefined) return "auto";
    if (typeof mode !== "string") return "none";

    const normalized = mode.trim().toLowerCase();
    if (normalized === "none" || normalized === "ask" || normalized === "auto" || normalized === "always") {
        return normalized;
    }
    return "none";
}
