import { useEffect, useId, useRef, useState } from "react";
import { RunWieldButton } from "@runwield/design-system/components/react/RunWieldPrimitives";
import { RunWieldDialog } from "@runwield/design-system/components/react/RunWieldDialog";
import type {
    WorkflowActionInput,
    WorkspaceWorkflowActionResult,
    WorkspaceWorkflowProgress,
} from "@runwield/acp/workspace-contract";

const actions = {
    put_on_hold: { label: "Put on hold", eligible: "canPutOnHold", field: "Reason (optional)" },
    resume_from_hold: { label: "Resume from hold", eligible: "canResumeFromHold", field: "Plan" },
    user_verify: { label: "Mark as User Verified", eligible: "canUserVerify", field: "Verification note (required)" },
    close_without_verification: {
        label: "Close without verification",
        eligible: "canCloseWithoutVerification",
        field: "Reason (required)",
    },
} as const;
export type PlanLifecycleChoice = keyof typeof actions;

type Submission = Omit<WorkflowActionInput, "planId" | "requestId">;
interface PlanLifecycleControlsProps {
    progress: WorkspaceWorkflowProgress;
    expectedRevision: string;
    busy: boolean;
    enabled: boolean;
    choice: PlanLifecycleChoice | null;
    choose(choice: PlanLifecycleChoice | null): void;
    submit(input: Submission): Promise<WorkspaceWorkflowActionResult>;
}

export function PlanLifecycleControls({
    progress,
    expectedRevision,
    busy,
    enabled,
    choice,
    choose,
    submit,
}: PlanLifecycleControlsProps) {
    const eligible = (Object.keys(actions) as PlanLifecycleChoice[]).filter(
        (action) => progress.lifecycle[actions[action].eligible],
    );
    if (!eligible.length && !choice) return null;
    return (
        <section className="workflow-next-card" aria-label="Plan lifecycle actions">
            <h3>Plan lifecycle</h3>
            {eligible.map((action) => (
                <LifecycleDialog
                    key={action}
                    action={action}
                    title={progress.plan.title}
                    busy={busy}
                    enabled={enabled}
                    open={choice === action}
                    onOpenChange={(open) => choose(open ? action : null)}
                    submit={(input) => submit({ ...input, sessionId: progress.workingSessionId })}
                    expectedRevision={expectedRevision}
                />
            ))}
        </section>
    );
}

interface LifecycleDialogProps {
    action: PlanLifecycleChoice;
    title: string;
    expectedRevision: string;
    open: boolean;
    busy: boolean;
    enabled: boolean;
    onOpenChange(open: boolean): void;
    submit(input: Submission): Promise<WorkspaceWorkflowActionResult>;
}

function LifecycleDialog({
    action,
    title,
    expectedRevision,
    open,
    busy,
    enabled,
    onOpenChange,
    submit,
}: LifecycleDialogProps) {
    const field = useId();
    const [text, setText] = useState("");
    const [warning, setWarning] = useState<{ warnings: string[]; revision: string } | null>(null);
    const [error, setError] = useState("");
    const cancel = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        if (warning && !busy) cancel.current?.focus();
    }, [warning, busy]);
    const { label, field: fieldLabel } = actions[action];
    const required = action === "user_verify" || action === "close_without_verification";
    const valid = (!required || Boolean(text.trim())) && new TextEncoder().encode(text).byteLength <= 4096;
    function change(open: boolean) {
        setText("");
        setWarning(null);
        setError("");
        onOpenChange(open);
    }
    async function confirm() {
        setError("");
        try {
            const revision = warning?.revision ?? expectedRevision;
            const result = await submit({
                action,
                expectedRevision: revision,
                ...(action === "put_on_hold" && { holdReason: text }),
                ...(action === "user_verify" && { userVerificationNote: text }),
                ...(action === "close_without_verification" && { closedWithoutVerificationReason: text }),
                ...(warning && { acceptResumeWarnings: true }),
            });
            if (result.kind === "requires_confirmation") setWarning({ warnings: result.warnings, revision });
            else change(false);
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : "The Plan action failed.");
        }
    }
    return (
        <RunWieldDialog
            open={open}
            onOpenChange={change}
            busy={busy}
            trigger={<RunWieldButton disabled={!enabled || busy}>{label}</RunWieldButton>}
            title={warning ? "Confirm Resume Check warnings" : label}
            description={warning ? "Review these warnings before resuming the Plan." : title}
            footer={
                <>
                    <RunWieldButton ref={cancel} disabled={busy} onClick={() => change(false)}>
                        Cancel
                    </RunWieldButton>
                    <RunWieldButton
                        variant="primary"
                        disabled={!enabled || busy || !valid}
                        onClick={() => void confirm()}
                    >
                        Confirm
                    </RunWieldButton>
                </>
            }
        >
            {warning ? (
                <ul aria-label="Resume Check warnings">
                    {warning.warnings.map((message) => (
                        <li key={message}>{message}</li>
                    ))}
                </ul>
            ) : (
                <div className="rw-plan-lifecycle-field">
                    <label htmlFor={field}>{fieldLabel}</label>
                    {action === "resume_from_hold" ? (
                        <input id={field} value={title} readOnly />
                    ) : (
                        <textarea
                            id={field}
                            value={text}
                            required={required}
                            rows={3}
                            maxLength={4096}
                            onChange={(event) => setText(event.target.value)}
                        />
                    )}
                </div>
            )}
            {error && <p role="alert">{error}</p>}
        </RunWieldDialog>
    );
}
