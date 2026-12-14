import type { PlanFrontMatter } from "./document.ts";

export interface ChildFeaturePlanDescriptor {
    /** Human-readable child plan title. */
    title: string;
    /** Brief child FEATURE summary. */
    summary: string;
    /** Files that the child FEATURE expects to touch. */
    affectedPaths: string[];
    /** Canonical child execution owner. */
    executionAgent?: "engineer" | "frontend-engineer";
    /** Suggested execution style. */
    collaborationRecommendation?: "pair" | "autonomous";
    /** Legacy child UI/UX marker; new child descriptors should use executionAgent. */
    frontend?: boolean;
    /** Project dev/preview command for browser verification, if known. */
    devServerCommand?: string | null;
    /** Local URL expected for browser verification, if known. */
    devServerUrl?: string | null;
    /** Whether the dev server is expected to support hot module reload. */
    devServerHmr?: boolean | null;
    /** Target branch this child FEATURE should execute from and merge back into. */
    worktreeBaseBranch?: string | null;
    /** Recorded base commit for worktree recovery. */
    worktreeBaseCommit?: string | null;
    /** User-selected branch. Null suppresses inheritance. */
    targetBranch?: string | null;
    /** Sibling child plan names or identifiers required first. */
    dependencies: string[];
    /** Direct child Ticket References; omitted preserves existing child references, [] clears. */
    tickets?: PlanFrontMatter["tickets"];
    /** Planner-format markdown body for the child planned change. */
    content: string;
    /** Optional child Work Kind. */
    workKind?: PlanFrontMatter["workKind"];
    /** Optional execution order stored in front matter, independent of the file name. */
    order?: number;
    /** Deprecated alias for order. */
    sequence?: number;
}

export interface ChildPlanWriteOptions {
    expectedRevision?: string;
    expectedControllerRevision?: number;
    expectedPlanId?: string;
    expectedRevisions?: Record<string, string>;
}
