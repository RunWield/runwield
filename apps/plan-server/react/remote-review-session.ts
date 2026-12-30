import { parseCollaborationUrl } from "@runwield/plan-server/transport";

export function resolveRemoteReviewSession(href: string, propSpaceId?: string) {
    const parsedUrl = parseCollaborationUrl(href);
    if (propSpaceId && propSpaceId !== parsedUrl.spaceId) {
        throw new Error("Collaboration URL does not match this Shared Space.");
    }
    return { ...parsedUrl, spaceId: propSpaceId || parsedUrl.spaceId };
}
