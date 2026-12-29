import type { BrowserPort } from "@runwield/resources/browser";
import type {
    PlanApprovalAction,
    SequenceDocumentDecision,
    SequenceReviewPresentation,
} from "@runwield/session-runtime/interactions";

export interface ReviewImageDecision {
    path: string;
    name: string;
}

export interface ReviewAnnotationDecision {
    id?: string;
    type?: string;
    scope?: string;
    file?: string;
    filePath?: string;
    line?: number;
    lineStart?: number;
    lineEnd?: number;
    side?: string;
    text?: string;
    comment?: string;
    images?: ReviewImageDecision[];
    includedInFeedback?: boolean;
}

export interface ReviewDecisionBody {
    reviewRevision?: number;
    documents?: SequenceDocumentDecision[];
    approved?: boolean;
    conversationTurn?: boolean;
    feedback?: string;
    annotations?: ReviewAnnotationDecision[];
    images?: ReviewImageDecision[];
    globalAttachments?: ReviewImageDecision[];
    plan?: string;
    approvalAction?: PlanApprovalAction;
    executionAgent?: "engineer" | "frontend-engineer";
    collaborationRecommendation?: "autonomous" | "pair";
    reviewType?: "plan" | "code";
}

type ReviewDecisionRoute = "decision" | "deny" | "feedback" | "exit";

export interface ScriptedReviewBrowser {
    browser: BrowserPort;
    urls: string[];
}

interface ReviewPagePayload {
    documentRevision?: string;
    reviewRevision?: number;
    plan: string;
    sequenceDocuments?: SequenceReviewPresentation[];
    linkedFiles?: Record<string, string>;
}

export async function readReviewPagePayload(url: string | URL, socketPath?: string): Promise<ReviewPagePayload> {
    const page = await fetch(url, { unix: socketPath });
    if (!page.ok) throw new Error(`Review page failed: ${page.status}`);
    const html = await page.text();
    const embedded = html.match(/<script[^>]*data-(?:code-)?review-payload[^>]*>([\s\S]*?)<\/script>/)?.[1];
    if (!embedded) throw new Error("Review page did not contain a payload.");
    return JSON.parse(embedded);
}

export function createScriptedReviewBrowser(
    route: ReviewDecisionRoute,
    body: ReviewDecisionBody,
    opened = true,
): ScriptedReviewBrowser {
    const urls: string[] = [];
    return {
        urls,
        browser: {
            async open(url: string): Promise<boolean> {
                urls.push(url);
                const reviewUrl = new URL(url);
                const token = reviewUrl.searchParams.get("token");
                if (!token) throw new Error("Review URL did not contain a token.");
                const { reviewRevision, documentRevision } = await readReviewPagePayload(reviewUrl);
                const response = await fetch(
                    new URL(`/api/review/${route}?token=${encodeURIComponent(token)}`, reviewUrl.origin),
                    {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            "x-runwield-review-token": token,
                        },
                        body: JSON.stringify({ reviewRevision, documentRevision, ...body }),
                    },
                );
                if (!response.ok) {
                    throw new Error(`Review decision failed: ${response.status} ${await response.text()}`);
                }
                return opened;
            },
        },
    };
}
