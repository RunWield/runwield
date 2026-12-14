import { createHash } from "node:crypto";

/** Stable journal and coverage identity for a confirmed delivery attempt. */
export function publicationConfirmedEventId(attemptId: string): string {
    const eventId = `publication_confirmed:${attemptId}`;
    return eventId.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(eventId)
        ? eventId
        : `publication_confirmed:${createHash("sha256").update(attemptId).digest("hex")}`;
}
