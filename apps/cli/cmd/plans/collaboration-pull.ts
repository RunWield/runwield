import { redactSecrets, type PullReviewComment } from "@runwield/plan-server";

export function formatPullComments(comments: PullReviewComment[]): string {
    if (!comments.length) return "There are no comments on this revision.";
    const text = comments
        .map((comment) => {
            if (!comment.readable) return `Unreadable comment ${comment.id}.`;
            return [
                `${comment.displayName}${comment.resolved ? " (resolved)" : ""}`,
                comment.originalText ? `Selected text: ${comment.originalText}` : undefined,
                comment.body,
            ]
                .filter((line) => line !== undefined)
                .join("\n");
        })
        .join("\n\n");
    return redactSecrets(text);
}
