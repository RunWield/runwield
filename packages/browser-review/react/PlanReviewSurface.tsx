// @ts-nocheck: Component props and event-handler types are implicit.
import { ArtifactReadSurface } from "./ArtifactReadSurface.tsx";
import { RunWieldPanelIcon } from "@runwield/design-system/components/react/RunWieldPrimitives";
import { PlanQuestionBlocks } from "./PlanQuestionBlocks.tsx";
import { parsePlanQuestions, settlePlanQuestions } from "./plan-questions.ts";
import { useReviewAnnotations } from "./use-review-annotations.ts";
import { useReviewRevision } from "./use-review-revision.ts";
import { updateReviewInteractionUrl } from "../browser/review-navigation.ts";
import { RunWieldMenu, RunWieldMenuItem } from "@runwield/design-system/components/react/RunWieldMenu";
import { RunWieldIconButton } from "@runwield/design-system/components/react/RunWieldIconButton";
import { animateSidebarUpdate } from "@runwield/design-system/components/react/sidebar-motion";
import { RunWieldButton } from "@runwield/design-system/components/react/RunWieldPrimitives";
import { RunWieldThinkingDots } from "@runwield/design-system/components/react/RunWieldPrimitives";

import { RunWieldSegmentedControl } from "@runwield/design-system/components/react/RunWieldSegmentedControl";
import { RunWieldTabs } from "@runwield/design-system/components/react/RunWieldPrimitives";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { displayedPlanImagePaths } from "../plan-resource-references.ts";
import { ImageResolverContext } from "@plannotator/ui/components/ImageResolverContext.tsx";
import { ThemeProvider } from "@plannotator/ui/components/ThemeProvider.tsx";
import { Tooltip, TooltipProvider } from "@plannotator/ui/components/Tooltip.tsx";
import { Viewer } from "@plannotator/ui/components/Viewer.tsx";
import { MarkdownEditor } from "@plannotator/ui/components/MarkdownEditor.tsx";
import { AnnotationPanel } from "@plannotator/ui/components/AnnotationPanel.tsx";
import { RunWieldAnnotationToolstrip } from "./RunWieldAnnotationToolstrip.tsx";
import { ArtifactConversationSidebar } from "./ArtifactConversationSidebar.tsx";
import { WorkspaceHeaderActionsPortal } from "./WorkspaceHeaderActionsPortal.tsx";
import { FeedbackButton } from "@plannotator/ui/components/ToolbarButtons.tsx";
import { PlanDiffViewer } from "@plannotator/ui/components/plan-diff/PlanDiffViewer.tsx";
import { ReviewCompletion } from "./ReviewCompletion.tsx";
import { CodeFilePopout } from "@plannotator/ui/components/CodeFilePopout.tsx";
import { ExportModal } from "@plannotator/ui/components/ExportModal.tsx";
import { ActionMenu, ActionMenuItem } from "@plannotator/ui/components/ActionMenu.tsx";
import { Button } from "@plannotator/ui/components/ui/button.tsx";
import { OverlayScrollArea } from "@plannotator/ui/components/OverlayScrollArea.tsx";
import { SidebarContainer } from "@plannotator/ui/components/sidebar/SidebarContainer.tsx";
import { ScrollViewportContext } from "@plannotator/ui/hooks/useScrollViewport.ts";
import { computePlanDiff } from "@plannotator/ui/utils/planDiffEngine.ts";
import { useCodeFilePopout } from "@plannotator/ui/hooks/useCodeFilePopout.ts";
import { printDocument, useDocumentPrintMode } from "@runwield/design-system/components/react/useDocumentPrintMode";
import { useConfigValue } from "@plannotator/ui/config/index.ts";
import { getPlanSaveSettings } from "@plannotator/ui/utils/planSave.ts";
import { extractFrontmatter, parseMarkdownToBlocks } from "@plannotator/ui/utils/parser.ts";
import { copyTextToClipboard } from "@plannotator/ui/utils/clipboard.ts";
import { PLAN_WIDTH_OPTIONS } from "@plannotator/ui/utils/uiPreferences.ts";
import { getPlanReviewPreferences } from "./plan-review-preferences.ts";
import { PlanReviewSettings } from "./PlanReviewSettings.tsx";
import {
    buildPlanReviewExecutionPolicyPayload,
    readPlanReviewDelivery,
    readPlanReviewExecutionPolicy,
    updatePlanReviewExecutionPolicy,
} from "./plan-review-policy.ts";
import { PLAN_APPROVAL_ACTIONS, primaryPlanApprovalActionForClassification } from "../plan-approval.ts";
import {
    createPlanReviewDraft,
    parsePlanReviewDraft,
    planReviewDraftDescription,
    planReviewDraftKey,
    readDesktopReviewDrafts,
    serializePlanReviewDraft,
    storeDesktopReviewDraft,
} from "./plan-review-draft.ts";
import { buildRunWieldDirectEditPanel } from "./plan-review-direct-edits.ts";
import { buildPlanReviewFeedback } from "./plan-review-feedback.ts";
import { mergeSavedReviewMessages, useSavedReviewConversation } from "./use-saved-review-conversation.ts";
import { buildArtifactConversationFeedback, collectArtifactConversationReply } from "./artifact-conversation.ts";
import "./plannotator.css";

const DEFAULT_PLAN_PAYLOAD = { plan: "", token: "", mode: "dev" };

interface PendingPlanReviewAnswer {
    submission: string;
    requestId: string;
}

function isStaleReviewError(message) {
    return /Review is out of date|Plan changed while review was open|Plan documents changed|stale/i.test(message || "");
}

function usePlanDocumentLinks(payload) {
    const buildFileContentUrl = useCallback(
        (requestedPath) => {
            const filePath = requestedPath.replace(/#.*$/, "").replace(/:\d+(?:-\d+)?$/, "");
            const devContents = payload.linkedFiles?.[filePath];
            if (payload.mode === "dev" || typeof devContents === "string") {
                const body =
                    typeof devContents === "string"
                        ? { codeFile: true, contents: devContents, filepath: filePath }
                        : {
                              codeFile: false,
                              error: `File not found in project: ${filePath}`,
                          };
                return `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(body))}`;
            }
            const contextPath = (payload.planPath || "").replaceAll("\\", "/");
            const planDirectory = "docs/plans";
            const projectPath = contextPath.includes(`/${planDirectory}/`)
                ? `${planDirectory}/${contextPath.split(`/${planDirectory}/`).pop()}`
                : contextPath;
            const hasCheckoutPath = projectPath.startsWith(`${planDirectory}/`);
            const params = new URLSearchParams({ path: requestedPath });
            if (hasCheckoutPath) {
                params.set("base", projectPath.slice(0, projectPath.lastIndexOf("/")));
            } else if (!payload.planId || filePath.startsWith("../")) {
                params.set("base", planDirectory);
                // Parent-relative links in saved Plans can refer to either of the old Plan directory depths.
                if (payload.planId) params.append("base", `${planDirectory}/children`);
            }
            if (payload.planId && (payload.documentRevision || payload.sequenceDocumentRevision))
                params.set("planId", payload.planId);
            if (payload.sequenceDocumentRevision) params.set("planRevision", payload.sequenceDocumentRevision);
            if (payload.mode === "workspace" && payload.projectId) {
                return `/api/owner/projects/${encodeURIComponent(payload.projectId)}/files/content?${params}`;
            }
            params.set("token", payload.token);
            return `/api/file-content?${params}`;
        },
        [
            payload.linkedFiles,
            payload.mode,
            payload.projectId,
            payload.token,
            payload.planPath,
            payload.planId,
            payload.documentRevision,
            payload.sequenceDocumentRevision,
        ],
    );
    const browser = useCodeFilePopout({ buildUrl: buildFileContentUrl });
    const [desktopFile, setDesktopFile] = useState(null);
    const [isLoading, setLoading] = useState(false);
    const location = useRef(0);
    if (!payload.desktopReview) return browser;
    const close = () => {
        location.current++;
        setDesktopFile(null);
        setLoading(false);
    };
    return {
        open: async (path) => {
            const revealKey = ++location.current;
            setLoading(true);
            try {
                const file = await payload.desktopReview.readResource(payload.planId, path);
                if (revealKey === location.current) setDesktopFile({ ...file, revealKey });
            } catch (error) {
                if (revealKey === location.current) setDesktopFile({ filepath: path, contents: "", error: error.message, revealKey });
            } finally {
                if (revealKey === location.current) setLoading(false);
            }
        },
        close,
        isLoading,
        popoutProps: desktopFile && { ...desktopFile, open: true, onClose: close },
    };
}

export function PlanReviewSurface({ payload, presentation = "standalone" }) {
    const source = payload || readEmbeddedPayload("review-payload") || DEFAULT_PLAN_PAYLOAD;
    const [document, setDocument] = useState("context.md");
    const pendingAnswer = useRef<PendingPlanReviewAnswer | null>(null);
    const linkedDocument = usePlanDocumentLinks(source);
    const review = source.sequenceDocuments?.length ? (
        <SequenceReviewSurface payload={source} presentation={presentation} pendingAnswer={pendingAnswer} />
    ) : (
        <PlanReviewDocument payload={source} presentation={presentation} pendingAnswer={pendingAnswer} />
    );
    const choices = source.documentRevision ? Object.keys(source.linkedFiles || {}) : [];
    if (choices.length > 1)
        return (
            <>
                <div className="rw-plan-document-controls">
                    <label htmlFor="review-document">Document</label>
                    <select id="review-document" value={document} onChange={(event) => setDocument(event.target.value)}>
                        {choices.map((name) => (
                            <option key={name} value={name}>
                                {name.replace(/\.md$/, "")}
                            </option>
                        ))}
                    </select>
                    <span>Revision {source.documentRevision.slice(0, 12)}</span>
                </div>
                <div hidden={document !== "context.md"}>{review}</div>
                {document !== "context.md" && (
                    <ArtifactReadSurface
                        payload={{
                            markdown: source.linkedFiles[document],
                            title: document,
                            mode: source.mode,
                            artifactKind: "plan",
                        }}
                        onOpenLinkedDoc={linkedDocument.open}
                        embedded
                    />
                )}
                {linkedDocument.popoutProps && <CodeFilePopout {...linkedDocument.popoutProps} />}
            </>
        );
    return review;
}

function SequenceReviewSurface({ payload, presentation, pendingAnswer }) {
    const [documents, setDocuments] = useState(payload.sequenceDocuments);
    const memberKey = payload.desktopReview && `runwield:review-member:${payload.draftKey}`;
    const [active, setActive] = useState(() => {
        const restored = memberKey && localStorage.getItem(memberKey);
        return documents.some((document) => document.planId === restored) ? restored : documents[0].planId;
    });
    const [interaction, setInteraction] = useState({
        interactionId: payload.interactionId,
        interactionAnswerUrl: payload.interactionAnswerUrl,
        documentRevision: payload.documentRevision,
        reviewRevision: payload.reviewRevision,
    });
    const controls = useRef(new Map());
    const [busy, setBusy] = useState(false);
    const [, refreshQueue] = useState(0);
    const refresh = useCallback(() => refreshQueue((value) => value + 1), []);
    const [excluded, setExcluded] = useState([]);
    const group = {
        excluded,
        setExcluded,
        refresh,
        queue: () => [...controls.current.values()].flatMap((control) => control.queue()),
        clear: (sent) => sent.forEach((document) => controls.current.get(document.planId)?.clear(document)),
        hasReplyOnly: () => [...controls.current.values()].some((control) => control.hasReplyOnly()),
        unansweredQuestions: () =>
            [...controls.current.values()].reduce((count, control) => count + control.unansweredQuestions(), 0),
        controls,
        busy,
        setBusy,
        count: documents.length - 1,
        changed: documents.some((document) => document.changed),
        planIds: documents.map((document) => document.planId),
        hasFeedback: documents.some((document) => Boolean(controls.current.get(document.planId)?.read().feedback)),
        collect: (options) =>
            documents.map((document) => {
                const control = controls.current.get(document.planId);
                if (!control) throw new Error("A Sequence tab is still loading. Try again.");
                return { planId: document.planId, ...control.read(options) };
            }),
        complete: (outcome) => controls.current.forEach((control) => control.complete(outcome)),
        revise: (next, options) => {
            const groupRevised = next.some((document) => {
                const control = controls.current.get(document.planId);
                return control?.hasOwnerRevision() || document.plan !== control?.basePlan();
            });
            const nextIds = new Set(next.map((document) => document.planId));
            for (const planId of controls.current.keys()) {
                if (!nextIds.has(planId)) controls.current.delete(planId);
            }
            setDocuments(next);
            setInteraction((prior) => ({
                interactionId: options.interactionId,
                interactionAnswerUrl: payload.interactionAnswerBaseUrl
                    ? `${payload.interactionAnswerBaseUrl}/${encodeURIComponent(options.interactionId)}/answer`
                    : prior.interactionAnswerUrl,
                documentRevision: options.documentRevision ?? prior.documentRevision,
                reviewRevision: options.reviewRevision ?? prior.reviewRevision,
            }));
            if (!nextIds.has(active)) setActive(next[0].planId);
            for (const document of next) {
                controls.current.get(document.planId)?.revise({
                    ...options,
                    groupRevised,
                    revisedPlan: document.plan,
                    previousPlan: document.previousPlan,
                    changed: document.changed,
                    sent: options.sent?.find(({ planId }) => planId === document.planId),
                });
            }
        },
    };
    return (
        <div className={`rw-sequence-review ${presentation === "workspace" ? "rw-sequence-review-embedded" : ""}`}>
            <RunWieldTabs
                defaultValue={documents[0].planId}
                value={active}
                onValueChange={(member) => {
                    setActive(member);
                    if (memberKey) localStorage.setItem(memberKey, member);
                }}
                keepMounted
                label="Sequence Plans"
                tabs={documents.map((document, index) => ({
                    value: document.planId,
                    label:
                        index === 0
                            ? "Sequence overview"
                            : `${index}. ${document.plan.match(/^# (.+)$/m)?.[1] || document.planName}`,
                    children: (
                        <PlanReviewDocument
                            key={document.planId}
                            payload={{
                                ...payload,
                                ...document,
                                ...interaction,
                                sequenceDocumentRevision: document.revision,
                                linkedFiles:
                                    document.planId === payload.planId && !document.revision
                                        ? payload.linkedFiles
                                        : undefined,
                                classification: document.frontmatter.classification,
                                sequenceDocuments: undefined,
                            }}
                            presentation={presentation}
                            pendingAnswer={pendingAnswer}
                            reviewGroup={group}
                            active={active === document.planId}
                        />
                    ),
                }))}
            />
        </div>
    );
}

function PlanReviewDocument({ payload, pendingAnswer, presentation = "standalone", reviewGroup, active = true }) {
    useDocumentPrintMode();
    const initialPayload = useMemo(
        () => payload || readEmbeddedPayload("review-payload") || DEFAULT_PLAN_PAYLOAD,
        [payload],
    );
    const submittedPlan = initialPayload.plan || "";
    const agentLabel = initialPayload.agentLabel || "Planner";
    const reviewDraftKey = planReviewDraftKey(
        `${initialPayload.draftKey || initialPayload.token || initialPayload.planPath || "dev-plan"}${
            reviewGroup ? `:${initialPayload.planId}` : ""
        }`,
    );
    const [reviewBasePlan, setReviewBasePlan] = useState(submittedPlan);
    const [plan, setPlan] = useState(initialPayload.plan || "");
    const [draftPlan, setDraftPlan] = useState(initialPayload.plan || "");
    const [printDraftPlan, setPrintDraftPlan] = useState(initialPayload.plan || "");
    const [editorMode, setEditorMode] = useState("view");
    const [isPlanDiffActive, setIsPlanDiffActive] = useState(false);
    const [planDiffMode, setPlanDiffMode] = useState("clean");
    const [uiPreferences, setUiPreferences] = useState(() => getPlanReviewPreferences());
    const [frontmatterVisible, setFrontmatterVisible] = useState(false);
    const [compactLayout, setCompactLayout] = useState(
        () => globalThis.matchMedia?.("(max-width: 980px)").matches ?? false,
    );
    const [sidebarOpen, setSidebarOpen] = useState(() => !compactLayout && uiPreferences.tocEnabled);
    const [sidebarTab, setSidebarTab] = useState("toc");

    useEffect(() => {
        const media = globalThis.matchMedia("(max-width: 980px)");
        const syncLayout = () => {
            setCompactLayout(media.matches);
            setSidebarOpen(!media.matches && getPlanReviewPreferences().tocEnabled);
            if (media.matches) setAnnotationsOpen(false);
        };
        syncLayout();
        media.addEventListener("change", syncLayout);
        return () => media.removeEventListener("change", syncLayout);
    }, []);
    const [questionAnswers, setQuestionAnswers] = useState([]);
    const questions = useMemo(() => parsePlanQuestions(plan), [plan]);
    const [sentAnswers, setSentAnswers] = useState([]);
    useEffect(() => {
        const ids = new Set(questions.filter((block) => block.question && !block.error).map((block) => block.id));
        setQuestionAnswers((answers) => answers.filter((answer) => ids.has(answer.id)));
    }, [questions]);
    function answerQuestion(id, value) {
        setSentAnswers((answers) => answers.filter((answer) => answer.id !== id));
        setQuestionAnswers((answers) => [
            ...answers.filter((answer) => answer.id !== id),
            ...(typeof value === "string" && !value.trim() ? [] : [{ id, value }]),
        ]);
    }
    const [annotations, setAnnotations] = useState([]);
    const [codeAnnotations, setCodeAnnotations] = useState([]);
    const [annotationsOpen, setAnnotationsOpen] = useReviewAnnotations(annotations.length + codeAnnotations.length);
    useEffect(() => {
        if (compactLayout && annotationsOpen) setSidebarOpen(false);
    }, [compactLayout, annotationsOpen]);
    const reviewRef = useRef(null);
    useEffect(() => {
        if (!compactLayout || (!sidebarOpen && !annotationsOpen)) return;
        const triggerLabel = sidebarOpen ? "Open contents sidebar" : "Open annotations sidebar";
        const closeLabel = sidebarOpen ? "Collapse contents sidebar" : "Collapse annotations sidebar";
        reviewRef.current?.querySelector(`[aria-label="${closeLabel}"]`)?.focus({ preventScroll: true });
        return () => {
            reviewRef.current?.querySelector(`[aria-label="${triggerLabel}"]`)?.focus({ preventScroll: true });
        };
    }, [compactLayout, sidebarOpen, annotationsOpen]);
    const [rightSidebarView, setRightSidebarView] = useState("planner");
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [exportOpen, setExportOpen] = useState(false);
    const [globalAttachments, setGlobalAttachments] = useState([]);
    const [selectedAnnotationId, setSelectedAnnotationId] = useState(null);
    const [selectedCodeAnnotationId, setSelectedCodeAnnotationId] = useState(null);
    const [activeSection, setActiveSection] = useState(null);
    const [annotationMode, setAnnotationMode] = useState("selection");
    const [inputMethod, setInputMethod] = useState("drag");
    const [scrollViewport, setScrollViewport] = useState(null);
    const positionKey = initialPayload.desktopReview && `runwield:review-position:${reviewDraftKey}`;
    useEffect(() => {
        if (!scrollViewport || !positionKey) return;
        scrollViewport.scrollTop = Number(localStorage.getItem(positionKey) || 0);
        const remember = () => localStorage.setItem(positionKey, String(scrollViewport.scrollTop));
        scrollViewport.addEventListener("scroll", remember, { passive: true });
        return () => scrollViewport.removeEventListener("scroll", remember);
    }, [scrollViewport, positionKey]);
    const [imageSources, setImageSources] = useState({});
    useEffect(() => {
        if (!initialPayload.desktopReview) return;
        let active = true;
        setImageSources({});
        const references = displayedPlanImagePaths(submittedPlan).filter((path) => !/^(?:[a-z][a-z\d+.-]*:|[\/\\])/i.test(path));
        void Promise.all(references.slice(0, 12).map(async (path) => {
            try {
                const { imageSource } = await initialPayload.desktopReview.readResource(initialPayload.planId, path, "image");
                return [path, imageSource];
            } catch {
                return [path, null];
            }
        })).then((images) => { if (active) setImageSources(Object.fromEntries(images)); });
        return () => { active = false; };
    }, [submittedPlan, initialPayload.planId, initialPayload.documentRevision]);
    const resolveReviewImage = initialPayload.desktopReview && ((path) => imageSources[path]
        ? { kind: "src", src: imageSources[path] }
        : { kind: "unavailable", title: "Image not available in the reviewed Project" });
    const [submitting, setSubmitting] = useState(null);
    const [submitted, setSubmitted] = useState(null);
    const [error, setError] = useState("");
    const [recoveryRequest, setRecoveryRequest] = useState(null);
    const reviewRecoveryPending = recoveryRequest?.reloadReview === true;
    const staleReviewError = isStaleReviewError(error);
    const [pendingReviewDrafts, setPendingReviewDrafts] = useState([]);
    const activeDesktopDraftId = useRef(null);
    const [earlierReviewDrafts, setEarlierReviewDrafts] = useState([]);
    const [reviewDraftReady, setReviewDraftReady] = useState(false);
    const [reviewDraftStorageError, setReviewDraftStorageError] = useState("");
    const [conversationMessages, setConversationMessages] = useState([]);
    const [conversationComposer, setConversationComposer] = useState("");
    const [localExcluded, setLocalExcluded] = useState([]);
    const excluded = reviewGroup?.excluded ?? localExcluded;
    const setExcluded = reviewGroup?.setExcluded ?? setLocalExcluded;
    const [replyOnlySinceRevision, setReplyOnlySinceRevision] = useState(false);
    const [pendingApproval, setPendingApproval] = useState(null);
    const turnInFlight = useRef(false);
    const sentDirectEditPlan = useRef(null);
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const [plannerWorking, setPlannerWorking] = useState(false);
    const savedPlannerWaitStarted = useRef(null);
    const [plannerError, setPlannerError] = useState("");
    const [previousPlan, setPreviousPlan] = useState(initialPayload.previousPlan ?? null);
    const [changedSinceApproval, setChangedSinceApproval] = useState(initialPayload.changed === true);
    const [activeInteractionId, setActiveInteractionId] = useState(initialPayload.interactionId || "");
    const [activeDocumentRevision, setActiveDocumentRevision] = useState(initialPayload.documentRevision);
    const [activeInteractionAnswerUrl, setActiveInteractionAnswerUrl] = useState(
        initialPayload.interactionAnswerUrl || "",
    );
    const editorHandleRef = useRef(null);
    const viewerHandleRef = useRef(null);
    const gridEnabled = useConfigValue("gridEnabled");
    const editorDirty = draftPlan !== plan;
    const directlyEditedPlan = draftPlan === reviewBasePlan ? null : draftPlan;
    const latestPlan = useRef(null);
    latestPlan.current = { reviewBasePlan, draftPlan, annotations, codeAnnotations, globalAttachments, questionAnswers, sentAnswers };
    const directEditPanel = useMemo(
        () => buildRunWieldDirectEditPanel(reviewBasePlan, directlyEditedPlan ?? reviewBasePlan),
        [directlyEditedPlan, reviewBasePlan],
    );
    const hasReviewFeedback =
        questionAnswers.length > 0 ||
        annotations.length > 0 ||
        codeAnnotations.length > 0 ||
        globalAttachments.length > 0 ||
        directlyEditedPlan !== null;
    const hasGroupFeedback = hasReviewFeedback || Boolean(reviewGroup?.hasFeedback);
    const planWidthMode =
        initialPayload.mode === "workspace" || presentation === "workspace" ? "wide" : uiPreferences.planWidth;
    const planMaxWidth = useMemo(
        () =>
            planWidthMode === "wide"
                ? null
                : PLAN_WIDTH_OPTIONS.find((option) => option.id === planWidthMode)?.px || 832,
        [planWidthMode],
    );
    const parsed = useMemo(() => {
        const frontmatterResult = extractFrontmatter(plan);
        return {
            blocks: parseMarkdownToBlocks(plan),
            frontmatter: frontmatterResult.frontmatter,
        };
    }, [plan]);
    const planTitle =
        parsed.blocks.find((block) => block.type === "heading" && block.level === 1)?.content.trim() ||
        initialPayload.planTitle?.trim() ||
        initialPayload.planName?.trim() ||
        "Untitled plan";
    useEffect(() => {
        if (active) document.title = `Plan Review - ${planTitle}`;
    }, [active, planTitle]);
    // Do not update the hidden Viewer on each keystroke: its DOM work resets the editor selection.
    const printPlan = editorMode === "edit" ? printDraftPlan : plan;
    const printablePlan = useMemo(
        () => ({
            blocks: parseMarkdownToBlocks(printPlan),
            frontmatter: extractFrontmatter(printPlan).frontmatter,
        }),
        [printPlan],
    );
    const hasPreviousPlan = previousPlan !== null && previousPlan !== reviewBasePlan;
    const planDiff = useMemo(
        () => (hasPreviousPlan ? computePlanDiff(previousPlan, reviewBasePlan) : null),
        [hasPreviousPlan, previousPlan, reviewBasePlan],
    );
    const selectedVersionLabel = "the previous Plan";
    const trustedPolicy = readPlanReviewExecutionPolicy(initialPayload, parsed.frontmatter);
    const [activeDelivery, setActiveDelivery] = useState(() => readPlanReviewDelivery(initialPayload));
    const delivery = reviewGroup ? readPlanReviewDelivery(initialPayload) : activeDelivery;
    const [executionPolicy, setExecutionPolicy] = useState(trustedPolicy);
    const { classification, executionAgent, collaborationRecommendation } = executionPolicy;
    const showExecutionPolicyControls = !initialPayload.desktopReview && !reviewGroup && executionPolicy.canSelectExecutionPolicy;
    const attachedSequence = Boolean(reviewGroup && initialPayload.agentTurnOwner === "host");
    const primaryApprovalAction = reviewGroup
        ? PLAN_APPROVAL_ACTIONS.RUN
        : primaryPlanApprovalActionForClassification(classification);
    const waitingForRevision = Boolean(initialPayload.reviewRevisionUrl && submitted === "feedback");
    const outcomeCopy = attachedSequence
        ? attachedSequenceOutcomeCopy(submitted, agentLabel)
        : reviewOutcomeCopy(submitted, classification, initialPayload.sessionLabel, Boolean(reviewGroup));
    const { fields: reviewRevisionFields, update: updateReviewRevision } = useReviewRevision(
        initialPayload,
        waitingForRevision,
        setError,
    );
    const codeFilePopout = usePlanDocumentLinks(initialPayload);
    const affectedPaths = [
        ...new Set(
            (initialPayload.affectedPaths || initialPayload.frontmatter?.affectedPaths || [])
                .filter((path) => typeof path === "string")
                .map(normalizeReferencedPath)
                .filter(Boolean),
        ),
    ];
    useSavedReviewConversation(
        initialPayload,
        (snapshot, advanced) => {
            if (submitted === "feedback") return;
            updateReviewRevision(snapshot.reviewRevision);
            setConversationMessages((messages) => mergeSavedReviewMessages(messages, snapshot));
            const waitStarted = savedPlannerWaitStarted.current;
            savedPlannerWaitStarted.current = snapshot.pending ? (waitStarted ?? Date.now()) : null;
            const timedOut = snapshot.pending && Date.now() - savedPlannerWaitStarted.current >= 180_000;
            setPlannerWorking(snapshot.pending && !timedOut);
            reviewGroup?.setBusy(snapshot.pending && !timedOut);
            if (timedOut) {
                setPlannerError(`${agentLabel} is still working. Check the terminal Session for progress.`);
            } else if (!snapshot.pending && waitStarted !== null) {
                setPlannerError("");
            }
            if (!advanced) return;
            const event = snapshot.events.at(-1);
            const revision = {
                interactionId: `conversation-${snapshot.revision}`,
                documentRevision: snapshot.documentRevision,
                reviewRevision: snapshot.reviewRevision,
                reply: event?.delta,
                agentMessageId: event ? `agent-${event.messageId}` : undefined,
            };
            if (reviewGroup) {
                if (active && snapshot.sequenceDocuments?.length)
                    reviewGroup.revise(snapshot.sequenceDocuments, revision);
            } else {
                applyPlannerRevision({
                    ...revision,
                    revisedPlan: snapshot.plan,
                    frontmatter: snapshot.frontmatter,
                    previousPlan: snapshot.previousPlan,
                    changed: snapshot.changed,
                });
            }
        },
        setPlannerError,
    );
    const reviewNotice = waitingForRevision
        ? { state: "info", title: outcomeCopy.title, message: outcomeCopy.subtitle }
        : initialPayload.reviewNotice;
    const conversationEnabled =
        Boolean(initialPayload.desktopReview) ||
        initialPayload.mode === "dev" ||
        Boolean(initialPayload.conversationStatusUrl) ||
        Boolean(
            initialPayload.operationStatusUrl &&
            initialPayload.planDetailUrl &&
            initialPayload.interactionAnswerBaseUrl,
        );
    const unsentAnswers = questionAnswers.filter(
        (answer) => !sentAnswers.some((sent) => sent.id === answer.id && sent.value === answer.value),
    );
    function localQueue() {
        return [
            { type: "annotations", label: "annotations", count: annotations.length },
            {
                type: "codeAnnotations",
                label: "file annotations",
                count: codeAnnotations.length,
            },
            {
                type: "globalAttachments",
                label: "images",
                count: globalAttachments.length,
            },
            {
                type: "directEdit",
                label: "direct edits",
                count: directlyEditedPlan === null ? 0 : 1,
            },
            { type: "answers", label: "answers", count: unsentAnswers.length },
        ];
    }
    const queueItems = localQueue().map((item) => ({
        ...item,
        count: reviewGroup
            ? reviewGroup
                  .queue()
                  .filter((entry) => entry.type === item.type)
                  .reduce((count, entry) => count + entry.count, 0)
            : item.count,
        included: !excluded.includes(item.type),
    }));
    useEffect(() => {
        reviewGroup?.refresh();
    }, [
        annotations,
        codeAnnotations,
        globalAttachments,
        directlyEditedPlan,
        questionAnswers,
        sentAnswers,
        replyOnlySinceRevision,
    ]);

    const persistReviewDraftLocally = useCallback(
        (reportError = true) => {
            try {
                if (
                    !hasReviewFeedback &&
                    (!reviewGroup ||
                        (executionAgent === trustedPolicy.executionAgent &&
                            collaborationRecommendation === trustedPolicy.collaborationRecommendation))
                ) {
                    removeReviewDraft(reviewBasePlan);
                } else {
                    const draft = createPlanReviewDraft({
                        basePlan: reviewBasePlan,
                        annotations,
                        questionAnswers,
                        codeAnnotations,
                        globalAttachments,
                        editedPlan: directlyEditedPlan,
                        executionPolicy: reviewGroup
                            ? buildPlanReviewExecutionPolicyPayload(executionPolicy)
                            : undefined,
                    });
                    if (initialPayload.desktopReview) {
                        activeDesktopDraftId.current ??= crypto.randomUUID();
                        storeDesktopReviewDraft(reviewDraftKey, reviewBasePlan, activeDesktopDraftId.current, draft);
                    } else {
                        globalThis.localStorage?.setItem(reviewDraftKey, serializePlanReviewDraft(draft));
                    }
                }
                if (reportError) setReviewDraftStorageError("");
                return true;
            } catch {
                if (reportError) {
                    setReviewDraftStorageError("This review draft could not be saved in the browser.");
                }
                return false;
            }
        },
        [
            annotations,
            codeAnnotations,
            directlyEditedPlan,
            globalAttachments,
            hasReviewFeedback,
            questionAnswers,
            reviewDraftKey,
            reviewBasePlan,
            executionPolicy,
            initialPayload.desktopReview,
        ],
    );

    function loadDesktopDrafts(basePlan) {
        const raw = globalThis.localStorage?.getItem(reviewDraftKey);
        const drafts = raw ? readDesktopReviewDrafts(raw, basePlan) : [];
        setPendingReviewDrafts(drafts.filter(({ originalPlan, draftId }) =>
            originalPlan === basePlan && draftId !== activeDesktopDraftId.current));
        setEarlierReviewDrafts(drafts.filter(({ originalPlan }) => originalPlan !== basePlan));
    }

    useEffect(() => {
        setReviewDraftReady(false);
        activeDesktopDraftId.current = null;
        try {
            if (initialPayload.desktopReview) {
                loadDesktopDrafts(submittedPlan);
                return;
            }
            const raw = globalThis.localStorage?.getItem(reviewDraftKey);
            const recovered = raw ? parsePlanReviewDraft(raw, submittedPlan) : null;
            if (raw && !recovered) globalThis.localStorage?.removeItem(reviewDraftKey);
            setQuestionAnswers(recovered?.questionAnswers ?? []);
            const hasSavedNotes =
                recovered &&
                (recovered.annotations.length > 0 ||
                    recovered.codeAnnotations.length > 0 ||
                    recovered.globalAttachments.length > 0 ||
                    recovered.editedPlan !== null ||
                    recovered.executionPolicy);
            setPendingReviewDrafts(hasSavedNotes ? [recovered] : []);
        } catch {
            setReviewDraftStorageError("This review draft could not be read from the browser.");
        } finally {
            setReviewDraftReady(true);
        }
    }, [reviewDraftKey]);

    // Unresolved desktop drafts and the current working draft have separate storage entries.
    const canPersistDraft = reviewDraftReady && submitted === null &&
        (initialPayload.desktopReview || pendingReviewDrafts.length === 0);
    const persistOnLeave = useRef(null);
    useEffect(() => {
        persistOnLeave.current = initialPayload.desktopReview && canPersistDraft
            ? persistReviewDraftLocally : null;
    }, [initialPayload.desktopReview, canPersistDraft, persistReviewDraftLocally]);
    useEffect(() => () => persistOnLeave.current?.(false), []);

    useEffect(() => {
        if (!canPersistDraft) return;
        const timer = setTimeout(() => persistReviewDraftLocally(), 500);
        return () => clearTimeout(timer);
    }, [canPersistDraft, persistReviewDraftLocally]);

    useEffect(() => {
        if (!canPersistDraft) return;
        const persistBeforeClose = () => persistReviewDraftLocally(false);
        globalThis.addEventListener?.("pagehide", persistBeforeClose);
        document.addEventListener?.("astro:before-preparation", persistBeforeClose);
        return () => {
            globalThis.removeEventListener?.("pagehide", persistBeforeClose);
            document.removeEventListener?.("astro:before-preparation", persistBeforeClose);
        };
    }, [canPersistDraft, persistReviewDraftLocally]);

    async function submitApprove(approvalAction, confirmed = false) {
        if (reviewRecoveryPending || turnInFlight.current || submitting !== null || plannerWorking || reviewGroup?.busy)
            return;
        if (!attachedSequence && !confirmed && (replyOnlySinceRevision || reviewGroup?.hasReplyOnly())) {
            setPendingApproval(approvalAction);
            return;
        }
        const unanswered = reviewGroup ? reviewGroup.unansweredQuestions() : unansweredQuestions();
        if (
            unanswered &&
            !globalThis.confirm(
                `${unanswered} ${unanswered === 1 ? "question is" : "questions are"} not answered. The recommended answers will be used.`,
            )
        )
            return;
        setSubmitting("approve");
        reviewGroup?.setBusy(true);
        try {
            const result = await submit("decision", {
                approved: true,
                questionAnswers,
                approvalAction,
                ...buildApprovalPolicyPayload(),
                ...buildReviewPayload(),
                ...buildPlanSavePayload(settlePlanQuestions(currentPlan(), questionAnswers)),
            });
            if (result?.status === "recovery_required" || result?.result?.kind === "recovery_required") return;
            if (!reviewGroup) clearReviewDraft();
            const complete = reviewGroup ? reviewGroup.complete : setSubmitted;
            setPreviousPlan(null);
            setIsPlanDiffActive(false);
            complete(approvalAction === PLAN_APPROVAL_ACTIONS.SAVE ? "approved-later" : `approved-${approvalAction}`);
        } catch {
            // submit() owns the visible error state.
        } finally {
            setSubmitting(null);
            reviewGroup?.setBusy(false);
        }
    }

    async function declineChanges() {
        setSubmitting("feedback");
        reviewGroup?.setBusy(true);
        try {
            const result = await submit("deny", {
                approved: false,
                documents: reviewGroup?.planIds.map((planId) => ({ planId })),
            });
            if (result?.status === "recovery_required" || result?.result?.kind === "recovery_required") return;
            setPreviousPlan(null);
            setIsPlanDiffActive(false);
            (reviewGroup ? reviewGroup.complete : setSubmitted)("changes-declined");
        } catch {
            // submit() shows the error on the review page.
        } finally {
            setSubmitting(null);
            reviewGroup?.setBusy(false);
        }
    }

    async function sendFallbackAnnotations() {
        if (reviewRecoveryPending) return;
        setSubmitting("feedback");
        reviewGroup?.setBusy(true);
        try {
            const result = await submit("deny", {
                ...buildReviewPayload(),
                ...buildPlanSavePayload(),
            });
            if (result?.status === "recovery_required" || result?.result?.kind === "recovery_required") return;
            if (!reviewGroup) clearReviewDraft();
            (reviewGroup ? reviewGroup.complete : setSubmitted)("feedback");
        } catch {
            // submit() owns the visible error state.
        } finally {
            setSubmitting(null);
            reviewGroup?.setBusy(false);
        }
    }

    async function sendPlannerMessage({ answersOnly = false, fixedMessage } = {}) {
        if (reviewRecoveryPending || turnInFlight.current || plannerWorking || reviewGroup?.busy || submitting !== null)
            return;
        const message = answersOnly ? "" : (fixedMessage ?? conversationComposer.trim());
        const selection = { queued: true, answersOnly };
        const documents = reviewGroup ? reviewGroup.collect(selection) : null;
        const sent = documents || [{ planId: initialPayload.planId, ...readReview(selection) }];
        const attachedFeedback = sent
            .map((document) => document.feedback || "")
            .filter(Boolean)
            .join("\n\n");
        if (!message && !attachedFeedback) return;
        const answerCount = sent.reduce((count, document) => count + document.questionAnswers.length, 0);
        const contextLabel = answersOnly
            ? `${answerCount} ${answerCount === 1 ? "answer" : "answers"}`
            : queueItems
                  .filter((item) => item.included && item.count)
                  .map((item) => `${item.count} ${item.label}`)
                  .join(", ");
        const userMessageId = `user-${crypto.randomUUID()}`;
        const agentMessageId = `agent-${crypto.randomUUID()}`;
        const priorPlan = reviewBasePlan;
        let eventStartIndex = 0;
        let conversationRevision = 0;
        let accepted = false;

        turnInFlight.current = true;
        if (answersOnly) {
            animateSidebarUpdate(() => {
                setRightSidebarView("planner");
                setAnnotationsOpen(true);
                if (compactLayout) setSidebarOpen(false);
            });
        }
        setPlannerWorking(true);
        reviewGroup?.setBusy(true);
        setPlannerError("");
        setError("");
        if (!initialPayload.savedConversation)
            setConversationMessages((items) => [
                ...items,
                {
                    id: userMessageId,
                    role: "user",
                    body: message || "Review annotations",
                    ...(contextLabel && { contextLabel }),
                },
            ]);

        try {
            if (initialPayload.mode !== "dev" && !initialPayload.desktopReview) {
                const statusResponse = await fetch(
                    initialPayload.conversationStatusUrl || initialPayload.operationStatusUrl,
                );
                const statusPayload = await statusResponse.json().catch(() => ({}));
                if (!statusResponse.ok) throw new Error(statusPayload.error || `${agentLabel} status is unavailable.`);
                eventStartIndex = Array.isArray(statusPayload.events) ? statusPayload.events.length : 0;
                conversationRevision = Number.isInteger(statusPayload.revision) ? statusPayload.revision : 0;
            }

            const result = await submit("deny", {
                ...sent.find((document) => document.planId === initialPayload.planId),
                ...(documents && { documents }),
                feedback: initialPayload.savedConversation
                    ? [message, attachedFeedback].filter(Boolean).join("\n\n")
                    : buildArtifactConversationFeedback({
                          message,
                          attachedFeedback,
                          agentLabel,
                      }),
                conversationTurn: true,
            });
            if (result?.status === "recovery_required" || result?.result?.kind === "recovery_required") return;

            accepted = true;
            if (!answersOnly && fixedMessage === undefined) setConversationComposer("");
            if (!attachedSequence) {
                if (reviewGroup) reviewGroup.clear(sent);
                else clearSent(sent[0]);
            }
            setExcluded([]);

            if (initialPayload.mode === "dev") {
                await pause(700);
                const revisedPlan =
                    initialPayload.plannerConversation?.revisedPlan ||
                    `${priorPlan}\n\n## ${agentLabel} update\n\n- Added after the conversation turn.`;
                applyPlannerRevision({
                    priorPlan,
                    revisedPlan,
                    previousPlan: priorPlan,
                    interactionId: `dev-${crypto.randomUUID()}`,
                    reply:
                        initialPayload.plannerConversation?.reply ||
                        "I tightened the Plan and added a clearer verification step.",
                    agentMessageId,
                });
                return;
            }

            if (initialPayload.desktopReview) {
                const next = result.next;
                if (!next) throw new Error("The next Plan review is unavailable. Open the Session to see its result.");
                if (reviewGroup && next.review.sequenceDocuments) {
                    if (next.discussionReply) upsertPlannerReply(agentMessageId, next.discussionReply);
                    reviewGroup.revise(next.review.sequenceDocuments, { priorPlan, interactionId: next.interactionId,
                        documentRevision: next.review.documentRevision, sent });
                } else {
                    applyPlannerRevision({ priorPlan, revisedPlan: next.review.plan, previousPlan: next.review.previousPlan,
                        changed: next.review.changed, interactionId: next.interactionId, reply: next.discussionReply,
                        agentMessageId, documentRevision: next.review.documentRevision, frontmatter: next.review.frontmatter,
                        sent: sent[0] });
                }
                return;
            }
            if (initialPayload.savedConversation) return;

            if (initialPayload.conversationStatusUrl) {
                await waitForStandaloneReview({
                    priorPlan,
                    previousRevision: conversationRevision,
                    eventStartIndex,
                    agentMessageId,
                });
                return;
            }

            await waitForPlannerReview({
                priorPlan,
                previousInteractionId: activeInteractionId,
                eventStartIndex,
                agentMessageId,
            });
        } catch (caught) {
            const message = caught instanceof Error ? caught.message : String(caught);
            setPlannerError(message);
            setError(message);
        } finally {
            if (!accepted) setConversationMessages((items) => items.filter((item) => item.id !== userMessageId));
            turnInFlight.current = false;
            setPlannerWorking(false);
            reviewGroup?.setBusy(false);
        }
    }

    async function waitForStandaloneReview(options) {
        while (mounted.current) {
            const response = await fetch(initialPayload.conversationStatusUrl);
            const conversation = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(conversation.error || `${agentLabel} status is unavailable.`);
            if (conversation.error) throw new Error(conversation.error);

            const events = Array.isArray(conversation.events) ? conversation.events : [];
            const reply = collectArtifactConversationReply(events, options.eventStartIndex);
            if (reply.text) upsertPlannerReply(options.agentMessageId, reply.text);

            if (Number.isInteger(conversation.revision) && conversation.revision > options.previousRevision) {
                if (typeof conversation.plan !== "string") throw new Error("The revised Plan response is incomplete.");
                if (reviewGroup && conversation.sequenceDocuments) {
                    reviewGroup.revise(conversation.sequenceDocuments, {
                        ...options,
                        interactionId: `conversation-${conversation.revision}`,
                        documentRevision: conversation.documentRevision,
                        reply: reply.text || "I updated the Sequence.",
                    });
                    return;
                }
                applyPlannerRevision({
                    priorPlan: options.priorPlan,
                    revisedPlan: conversation.plan,
                    frontmatter: conversation.frontmatter,
                    previousPlan: conversation.previousPlan,
                    changed: conversation.changed,
                    interactionId: `conversation-${conversation.revision}`,
                    documentRevision: conversation.documentRevision,
                    reply:
                        reply.text ||
                        (conversation.plan === options.priorPlan
                            ? `I reviewed that request and left the Plan unchanged.`
                            : `I updated the Plan. The changes are open in the diff.`),
                    agentMessageId: options.agentMessageId,
                });
                return;
            }
            await pause(750);
        }
    }

    async function waitForPlannerReview(options) {
        for (let attempt = 0; mounted.current; attempt++) {
            if (options.refreshRequired && attempt === 20)
                throw new Error("The current Plan review is unavailable. Reopen the review from the Session.");
            const response = await fetch(initialPayload.operationStatusUrl);
            const operation = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(operation.error || `${agentLabel} status is unavailable.`);

            const events = Array.isArray(operation.events) ? operation.events : [];
            const reply = options.agentMessageId
                ? collectArtifactConversationReply(events, options.eventStartIndex).text
                : "";
            if (reply) upsertPlannerReply(options.agentMessageId, reply);

            if (operation.status === "failed" || (options.refreshRequired && operation.status !== "running")) {
                throw new Error(operation.error || "The Plan review could not be restored. Reload to try again.");
            }
            const interaction = operation.liveInteraction;
            if (
                interaction?.interactionId &&
                interaction.interactionId !== options.previousInteractionId &&
                interaction.request?.type === "plan_review"
            ) {
                if (reviewGroup && interaction.request?.planReview?.sequenceDocuments) {
                    reviewGroup.revise(interaction.request.planReview.sequenceDocuments, {
                        ...options,
                        interactionId: interaction.interactionId,
                        documentRevision: interaction.request.planReview.documentRevision,
                        reply: options.agentMessageId ? reply || "I updated the Sequence." : undefined,
                    });
                    return;
                }
                const review = interaction.request.planReview;
                let revisedPlan = review?.plan;
                if (typeof revisedPlan !== "string") {
                    const planResponse = await fetch(initialPayload.planDetailUrl);
                    const planPayload = await planResponse.json().catch(() => ({}));
                    if (!planResponse.ok) throw new Error(planPayload.error || "The revised Plan could not be loaded.");
                    revisedPlan = planPayload.plan?.markdown ?? planPayload.plan?.body;
                }
                if (typeof revisedPlan !== "string") throw new Error("The revised Plan response is incomplete.");
                applyPlannerRevision({
                    priorPlan: options.priorPlan,
                    revisedPlan,
                    previousPlan: interaction.request.planReview.previousPlan,
                    changed: interaction.request.planReview.changed,
                    interactionId: interaction.interactionId,
                    documentRevision: review?.documentRevision,
                    frontmatter: review.frontmatter,
                    reply: options.agentMessageId
                        ? reply ||
                          (revisedPlan === options.priorPlan
                              ? "I reviewed that request and left the Plan unchanged."
                              : "I updated the Plan. The changes are open in the diff.")
                        : undefined,
                    agentMessageId: options.agentMessageId,
                    refreshRequired: options.refreshRequired,
                });
                return;
            }

            await pause(750);
        }
    }

    function applyPlannerRevision(options) {
        if (options.reply) upsertPlannerReply(options.agentMessageId, options.reply);
        setActiveInteractionId(options.interactionId);
        if (options.documentRevision) setActiveDocumentRevision(options.documentRevision);
        if ("frontmatter" in options) setActiveDelivery(readPlanReviewDelivery(options));
        if (options.reviewRevision !== undefined) updateReviewRevision(options.reviewRevision);
        if (initialPayload.interactionAnswerBaseUrl) {
            setActiveInteractionAnswerUrl(
                `${initialPayload.interactionAnswerBaseUrl}/${encodeURIComponent(options.interactionId)}/answer`,
            );
            updateReviewInteractionUrl(options.interactionId);
        }
        const basePlan = sentDirectEditPlan.current ?? latestPlan.current.reviewBasePlan;
        const changed = options.revisedPlan !== basePlan;
        const ownerRevised = sentDirectEditPlan.current !== null;
        setReplyOnlySinceRevision(!(options.groupRevised ?? (ownerRevised || changed)));
        setPreviousPlan(options.previousPlan ?? null);
        setChangedSinceApproval(options.changed === true);
        if (changed) {
            const desktop = Boolean(initialPayload.desktopReview);
            if (desktop) separateDesktopDraft(basePlan, options.revisedPlan, options.sent);
            setReviewBasePlan(options.revisedPlan);
            const replaceDraft = desktop || latestPlan.current.draftPlan === basePlan;
            if (replaceDraft || options.refreshRequired) setPlan(options.revisedPlan);
            if (replaceDraft) setDraftPlan(options.revisedPlan);
            setEditorMode("view");
            setIsPlanDiffActive(options.previousPlan !== undefined);
        } else if (options.previousPlan === undefined) {
            setIsPlanDiffActive(false);
        }
        sentDirectEditPlan.current = null;
    }

    function separateDesktopDraft(basePlan, nextPlan, sent) {
        const latest = latestPlan.current;
        const remaining = {
            basePlan,
            annotations: latest.annotations.filter((item) => !sent?.annotations.some(({ id }) => id === item.id)),
            codeAnnotations: latest.codeAnnotations.filter((item) => !sent?.codeAnnotations.some(({ id }) => id === item.id)),
            globalAttachments: latest.globalAttachments.filter((item) => !sent?.globalAttachments.some(({ path }) => path === item.path)),
            questionAnswers: latest.questionAnswers.filter((item) =>
                ![...latest.sentAnswers, ...(sent?.questionAnswers ?? [])].some(({ id, value }) => id === item.id && value === item.value)),
            editedPlan: latest.draftPlan !== basePlan && latest.draftPlan !== sent?.plan ? latest.draftPlan : null,
        };
        const { editedPlan, annotations, codeAnnotations, globalAttachments, questionAnswers } = remaining;
        const draft = editedPlan !== null || annotations.length || codeAnnotations.length || globalAttachments.length || questionAnswers.length
            ? createPlanReviewDraft(remaining) : undefined;
        const draftId = activeDesktopDraftId.current ?? crypto.randomUUID();
        activeDesktopDraftId.current = null;
        try {
            storeDesktopReviewDraft(reviewDraftKey, basePlan, draftId, draft);
            loadDesktopDrafts(nextPlan);
        } catch {
            setReviewDraftStorageError("This review draft could not be saved in the browser.");
            setEarlierReviewDrafts((drafts) => [
                ...(draft ? [{ ...draft, originalPlan: basePlan, draftId }] : []),
                ...pendingReviewDrafts,
                ...drafts,
            ]);
            setPendingReviewDrafts([]);
        }
        setAnnotations([]);
        setCodeAnnotations([]);
        setGlobalAttachments([]);
        setQuestionAnswers([]);
        setSentAnswers([]);
    }

    function upsertPlannerReply(messageId, body) {
        setConversationMessages((items) => {
            const existing = items.findIndex((item) => item.id === messageId);
            const message = { id: messageId, role: "agent", body };
            if (existing < 0) return [...items, message];
            return items.map((item, index) => (index === existing ? message : item));
        });
    }

    function addAnnotation(annotation) {
        const next = {
            ...annotation,
            id: annotation.id || crypto.randomUUID(),
            type: annotation.type || "COMMENT",
            createdA: annotation.createdA || Date.now(),
        };
        setAnnotations((items) => [...items, next]);
        setSelectedCodeAnnotationId(null);
        setSelectedAnnotationId(next.id);
    }

    function addCodeAnnotation(input) {
        const next = {
            id: `code-${crypto.randomUUID()}`,
            type: "comment",
            scope: "line",
            filePath: input.filePath,
            lineStart: input.lineStart,
            lineEnd: input.lineEnd,
            side: "new",
            text: input.text,
            images: input.images,
            originalCode: input.originalCode,
            createdAt: Date.now(),
        };
        setCodeAnnotations((items) => [...items, next]);
        setSelectedAnnotationId(null);
        setSelectedCodeAnnotationId(next.id);
    }

    function removeCodeAnnotation(id) {
        setCodeAnnotations((items) => items.filter((item) => item.id !== id));
        setSelectedCodeAnnotationId((selectedId) => (selectedId === id ? null : selectedId));
    }

    function removeAnnotation(id) {
        viewerHandleRef.current?.removeHighlight?.(id);
        setAnnotations((items) => items.filter((item) => item.id !== id));
        setSelectedAnnotationId((selectedId) => (selectedId === id ? null : selectedId));
    }

    function toggleCheckbox(blockId, checked) {
        const block = parsed.blocks.find((item) => item.id === blockId);
        if (!block || typeof block.startLine !== "number") return;
        const nextPlan = toggleMarkdownCheckbox(plan, block.startLine, checked);
        setPlan(nextPlan);
        if (!editorDirty) setDraftPlan(nextPlan);
    }

    useEffect(() => {
        if (editorMode === "view" && !isPlanDiffActive) {
            viewerHandleRef.current?.applySharedAnnotations?.(annotations);
        }
    }, [annotations, editorMode, isPlanDiffActive, plan]);

    async function printReview() {
        if (editorMode === "edit") {
            setPrintDraftPlan(editorHandleRef.current?.getMarkdown?.() ?? draftPlan);
            await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        await printDocument();
    }

    function saveEditor() {
        const nextPlan = editorHandleRef.current?.getMarkdown?.() ?? draftPlan;
        setPlan(nextPlan);
        setDraftPlan(nextPlan);
        setEditorMode("view");
    }

    function showPlanView() {
        if (editorMode === "edit" && editorDirty) saveEditor();
        setIsPlanDiffActive(false);
        setEditorMode("view");
    }

    function showPlanEditor() {
        setIsPlanDiffActive(false);
        setEditorMode("edit");
    }

    function showPlanChanges() {
        if (editorMode === "edit" && editorDirty) saveEditor();
        setEditorMode("view");
        setIsPlanDiffActive(true);
    }

    function openSidebarTab(tab) {
        animateSidebarUpdate(() => {
            setSidebarTab(tab);
            setSidebarOpen(true);
            if (compactLayout) setAnnotationsOpen(false);
        });
    }

    function applyUIPreferences(next) {
        setUiPreferences((current) => {
            if (current.tocEnabled !== next.tocEnabled) setSidebarOpen(next.tocEnabled);
            return next;
        });
    }

    function currentPlan() {
        return editorMode === "edit" ? (editorHandleRef.current?.getMarkdown?.() ?? draftPlan) : plan;
    }

    function unansweredQuestions() {
        return parsePlanQuestions(currentPlan()).filter(
            (block) => block.question && !block.error && !questionAnswers.some((answer) => answer.id === block.id),
        ).length;
    }

    function buildReviewPayload() {
        const reviewedPlan = currentPlan();
        const feedback = currentFeedback(reviewedPlan);
        return {
            ...(hasReviewFeedback && { feedback }),
            annotations,
            codeAnnotations,
            globalAttachments,
        };
    }

    function currentFeedback(reviewedPlan = currentPlan()) {
        return buildPlanReviewFeedback({
            blocks: parsed.blocks,
            annotations,
            codeAnnotations,
            globalAttachments,
            basePlan: reviewBasePlan,
            reviewedPlan,
            questionAnswers: unsentAnswers,
        });
    }

    function readReview({ queued = false, answersOnly = false, approved = false } = {}) {
        const includes = (type) => !answersOnly && (!queued || !excluded.includes(type));
        const answers = answersOnly || !queued || !excluded.includes("answers") ? unsentAnswers : [];
        const reviewedPlan = includes("directEdit") ? currentPlan() : reviewBasePlan;
        const notes = {
            annotations: includes("annotations") ? annotations : [],
            codeAnnotations: includes("codeAnnotations") ? codeAnnotations : [],
            globalAttachments: includes("globalAttachments") ? globalAttachments : [],
        };
        const feedback = buildPlanReviewFeedback({
            blocks: parsed.blocks,
            ...notes,
            basePlan: reviewBasePlan,
            reviewedPlan,
            questionAnswers: answers,
        });
        return {
            ...notes,
            questionAnswers: queued ? answers : questionAnswers,
            feedback: feedback === "No changes detected." ? "" : feedback,
            ...buildPlanSavePayload(approved ? settlePlanQuestions(reviewedPlan, questionAnswers) : reviewedPlan),
            ...(!queued && buildApprovalPolicyPayload()),
        };
    }

    function clearSent(sent) {
        setAnnotations((items) => items.filter((item) => !sent.annotations.some((note) => note.id === item.id)));
        setCodeAnnotations((items) =>
            items.filter((item) => !sent.codeAnnotations.some((note) => note.id === item.id)),
        );
        setGlobalAttachments((items) =>
            items.filter((item) => !sent.globalAttachments.some((image) => image.path === item.path)),
        );
        setSentAnswers((answers) => [
            ...answers.filter((answer) => !sent.questionAnswers.some((item) => item.id === answer.id)),
            ...sent.questionAnswers,
        ]);
        if (initialPayload.desktopReview) {
            // Discussion sends suggestions without changing the saved body.
            if (sent.plan !== reviewBasePlan && latestPlan.current.draftPlan === sent.plan) {
                setPlan(reviewBasePlan);
                setDraftPlan(reviewBasePlan);
                setEditorMode("view");
            }
        } else if (sent.plan !== reviewBasePlan) {
            sentDirectEditPlan.current = sent.plan;
            setReviewBasePlan(sent.plan);
            setPlan(sent.plan);
            setDraftPlan(sent.plan);
        }
    }

    function restoreReviewDraft(pendingReviewDraft) {
        if (initialPayload.desktopReview) {
            if (!persistReviewDraftLocally()) return;
            const previousId = activeDesktopDraftId.current;
            activeDesktopDraftId.current = pendingReviewDraft.draftId;
            try {
                loadDesktopDrafts(reviewBasePlan);
            } catch {
                activeDesktopDraftId.current = previousId;
                setReviewDraftStorageError("This review draft could not be read from the browser.");
                return;
            }
            setSentAnswers([]);
            setEditorMode("view");
        } else {
            setPendingReviewDrafts([]);
        }
        setQuestionAnswers(pendingReviewDraft.questionAnswers ?? []);
        setAnnotations(pendingReviewDraft.annotations);
        setCodeAnnotations(pendingReviewDraft.codeAnnotations);
        setGlobalAttachments(pendingReviewDraft.globalAttachments);
        if (initialPayload.desktopReview || pendingReviewDraft.executionPolicy) {
            setExecutionPolicy((current) => ({
                ...(initialPayload.desktopReview ? trustedPolicy : current),
                ...pendingReviewDraft.executionPolicy,
            }));
        }
        if (initialPayload.desktopReview || pendingReviewDraft.editedPlan !== null) {
            const restoredPlan = pendingReviewDraft.editedPlan ?? reviewBasePlan;
            setPlan(restoredPlan);
            setDraftPlan(restoredPlan);
        }
        setReviewDraftStorageError("");
    }

    function removeReviewDraft(basePlan, draftId = activeDesktopDraftId.current) {
        if (initialPayload.desktopReview) {
            if (draftId) storeDesktopReviewDraft(reviewDraftKey, basePlan, draftId);
        } else globalThis.localStorage?.removeItem(reviewDraftKey);
    }

    function discardReviewDraft(draft) {
        if (!initialPayload.desktopReview) {
            setQuestionAnswers([]);
            clearReviewDraft();
            return;
        }
        try {
            removeReviewDraft(draft.originalPlan, draft.draftId);
            const keep = (saved) => saved.draftId !== draft.draftId || saved.originalPlan !== draft.originalPlan;
            setPendingReviewDrafts((drafts) => drafts.filter(keep));
            setEarlierReviewDrafts((drafts) => drafts.filter(keep));
            setReviewDraftStorageError("");
        } catch {
            setReviewDraftStorageError("This review draft could not be discarded in the browser.");
        }
    }

    function clearReviewDraft() {
        persistOnLeave.current = null;
        try {
            removeReviewDraft(reviewBasePlan);
        } catch {
            // Submission succeeded; a storage cleanup failure must not change the decision.
        }
        setPendingReviewDrafts([]);
        setReviewDraftStorageError("");
    }

    function buildApprovalPolicyPayload() {
        if (!showExecutionPolicyControls) return {};
        return buildPlanReviewExecutionPolicyPayload(executionPolicy);
    }

    function buildPlanSavePayload(reviewedPlan = currentPlan()) {
        const planSaveSettings = getPlanSaveSettings();
        return {
            plan: reviewedPlan,
            planSave: {
                enabled: planSaveSettings.enabled,
                path: initialPayload.planPath,
                ...(planSaveSettings.customPath && {
                    customPath: planSaveSettings.customPath,
                }),
            },
        };
    }

    if (reviewGroup) {
        reviewGroup.controls.current.set(initialPayload.planId, {
            read: readReview,
            basePlan: () => reviewBasePlan,
            hasOwnerRevision: () => sentDirectEditPlan.current !== null,
            unansweredQuestions,
            queue: localQueue,
            clear: clearSent,
            hasReplyOnly: () => replyOnlySinceRevision,
            complete: (outcome) => {
                if (initialPayload.desktopReview) clearReviewDraft();
                setPreviousPlan(null);
                setIsPlanDiffActive(false);
                setSubmitted(outcome);
            },
            revise: (options) => applyPlannerRevision({ ...options, priorPlan: currentPlan() }),
        });
    }

    const declineChangesButton = (reviewGroup?.changed ?? changedSinceApproval) && (
        <RunWieldButton
            disabled={reviewRecoveryPending || submitting !== null || plannerWorking || reviewGroup?.busy}
            onClick={declineChanges}
        >
            Decline changes
        </RunWieldButton>
    );
    const reviewTools = (
        <>
            {affectedPaths.length > 0 && <AffectedFilesMenu paths={affectedPaths} onOpen={codeFilePopout.open} />}
            {isPlanDiffActive ? (
                <span className="rw-plan-diff-context" role="status">
                    Comparing current revision with {selectedVersionLabel}
                </span>
            ) : editorMode === "view" ? (
                <RunWieldAnnotationToolstrip
                    inputMethod={inputMethod}
                    onInputMethodChange={setInputMethod}
                    mode={annotationMode}
                    onModeChange={setAnnotationMode}
                    taterMode={false}
                    compact
                    showHelpLink={false}
                />
            ) : null}
        </>
    );

    // Plannotator supplies behavior; the Workspace bridge owns the active palette.
    return (
        <ThemeProvider
            defaultTheme="dark"
            defaultColorTheme="runwield"
            storageKey="runwield-review-theme-mode"
            colorThemeStorageKey="runwield-review-color-theme"
        >
            <TooltipProvider>
                <div
                    className={`rw-plannotator-host rw-plan-review ${
                        presentation === "workspace" ? "rw-review-embedded" : ""
                    }`}
                    ref={reviewRef}
                    onKeyDown={(event) => {
                        if (compactLayout && event.key === "Escape" && (sidebarOpen || annotationsOpen)) {
                            event.stopPropagation();
                            animateSidebarUpdate(() => {
                                setSidebarOpen(false);
                                setAnnotationsOpen(false);
                            });
                        }
                    }}
                    data-review-mode={initialPayload.mode}
                    data-plan-width={planWidthMode}
                >
                    {presentation === "workspace" ? (
                        active && (
                            <WorkspaceHeaderActionsPortal>
                                {declineChangesButton}
                                <PlanReviewHeaderActions
                                    compactLayout={compactLayout}
                                    showExecutionPolicyControls={showExecutionPolicyControls}
                                    executionAgent={executionAgent}
                                    collaborationRecommendation={collaborationRecommendation}
                                    setExecutionPolicy={setExecutionPolicy}
                                    disabled={
                                        reviewRecoveryPending ||
                                        submitting !== null ||
                                        plannerWorking ||
                                        waitingForRevision ||
                                        reviewGroup?.busy
                                    }
                                    primaryApprovalAction={primaryApprovalAction}
                                    delivery={delivery}
                                    epic={classification === "PROJECT" && !reviewGroup}
                                    sequenceCount={reviewGroup?.count}
                                    runFirstChildOnly={attachedSequence}
                                    onApprove={submitApprove}
                                    isLoading={submitting === "approve"}
                                />
                            </WorkspaceHeaderActionsPortal>
                        )
                    ) : (
                        <header className="rw-plannotator-toolbar">
                            <div className="rw-plan-review-heading">
                                <PlanReviewOptionsMenu
                                    iconOnly
                                    onOpenExport={() => setExportOpen(true)}
                                    onOpenSettings={() => setSettingsOpen(true)}
                                    onPrint={printReview}
                                />
                                <img src="/brand/logo.svg" alt="" aria-hidden="true" />
                                <h1>Plan Review</h1>
                                {initialPayload.mode === "dev" && (
                                    <p className="rw-plan-review-dev-notice" role="status">
                                        DEV MODE — Feedback and approval won’t go anywhere.
                                    </p>
                                )}
                            </div>
                            {declineChangesButton}
                            <PlanReviewHeaderActions
                                compactLayout={compactLayout}
                                showExecutionPolicyControls={showExecutionPolicyControls}
                                executionAgent={executionAgent}
                                collaborationRecommendation={collaborationRecommendation}
                                setExecutionPolicy={setExecutionPolicy}
                                disabled={
                                    reviewRecoveryPending ||
                                    submitting !== null ||
                                    plannerWorking ||
                                    waitingForRevision ||
                                    reviewGroup?.busy
                                }
                                primaryApprovalAction={primaryApprovalAction}
                                delivery={delivery}
                                epic={classification === "PROJECT" && !reviewGroup}
                                sequenceCount={reviewGroup?.count}
                                runFirstChildOnly={attachedSequence}
                                onApprove={submitApprove}
                                isLoading={submitting === "approve"}
                            />
                        </header>
                    )}
                    {reviewNotice && (
                        <section
                            className={`rw-plan-review-notice state-${reviewNotice.state || "info"}`}
                            role="status"
                        >
                            <strong>{reviewNotice.title || "Review status"}</strong>
                            <p>{reviewNotice.message}</p>
                            {reviewNotice.actionLabel && reviewNotice.actionHref ? (
                                <a href={reviewNotice.actionHref}>{reviewNotice.actionLabel}</a>
                            ) : null}
                        </section>
                    )}
                    {earlierReviewDrafts.map((draft) => (
                        <section key={draft.draftId} className="rw-plan-review-notice rw-plan-review-draft-notice"
                            aria-label="Earlier review draft">
                            <div>
                                <strong>Earlier review draft</strong>
                                <p>The saved Plan changed. The draft below is separate from the current review.</p>
                                <details>
                                    <summary>View earlier draft</summary>
                                    <h4>Original Plan</h4>
                                    <pre>{draft.originalPlan}</pre>
                                    {draft.editedPlan !== null && <>
                                        <h4>Proposed edits</h4>
                                        <pre>{draft.editedPlan}</pre>
                                    </>}
                                    {draft.annotations.map((annotation) => <p key={annotation.id}>
                                        {annotation.originalText}{annotation.text ? ` — ${annotation.text}` : ""}
                                    </p>)}
                                </details>
                            </div>
                            <div className="rw-plan-review-draft-actions">
                                <Button size="xs" type="button" variant="ghost" onClick={() => discardReviewDraft(draft)}>
                                    Discard earlier draft
                                </Button>
                            </div>
                        </section>
                    ))}
                    {pendingReviewDrafts.map((draft) => (
                        <section key={draft.draftId ?? draft.updatedAt} className="rw-plan-review-notice rw-plan-review-draft-notice" aria-label="Unfinished review found">
                            <div>
                                <strong>Unfinished review found</strong>
                                <p>Restore {planReviewDraftDescription(draft)} from this browser, or discard this draft.</p>
                                {pendingReviewDrafts.length > 1 && (
                                    <time dateTime={draft.updatedAt}>{new Date(draft.updatedAt).toLocaleTimeString()}</time>
                                )}
                            </div>
                            <div className="rw-plan-review-draft-actions">
                                <Button size="xs" type="button" onClick={() => restoreReviewDraft(draft)}>Restore draft</Button>
                                <Button size="xs" type="button" variant="ghost" onClick={() => discardReviewDraft(draft)}>Discard</Button>
                            </div>
                        </section>
                    ))}
                    {reviewDraftStorageError && (
                        <p className="rw-review-error" role="alert">
                            {reviewDraftStorageError}
                        </p>
                    )}
                    {error && !staleReviewError && (
                        <p className="rw-review-error" role="alert">
                            {error}
                        </p>
                    )}
                    {staleReviewError ? (
                        <section className="rw-plan-review-notice state-recovery" role="alert">
                            <strong>Review is out of date</strong>
                            <p>{error}</p>
                            <button
                                type="button"
                                className="rw-plan-review-recovery-action"
                                onClick={() => globalThis.location.reload()}
                            >
                                Reload review
                            </button>
                        </section>
                    ) : null}
                    {recoveryRequest ? (
                        <section className="rw-plan-review-notice state-recovery" role="alert">
                            <strong>Recovery needed</strong>
                            <p>{recoveryRequest.message}</p>
                            {recoveryRequest.reloadReview ? (
                                <button
                                    type="button"
                                    className="rw-plan-review-recovery-action"
                                    onClick={() => globalThis.location.reload()}
                                >
                                    Reload review
                                </button>
                            ) : null}
                        </section>
                    ) : null}
                    <ImageResolverContext.Provider value={resolveReviewImage || null}>
                    <ScrollViewportContext.Provider value={scrollViewport}>
                        <div
                            className="rw-plannotator-plan-layout"
                            data-sidebar-open={sidebarOpen}
                            data-annotations-open={annotationsOpen}
                        >
                            {sidebarOpen && (
                                <div
                                    className="rw-plan-sidebar-tab-toggle rw-underline-tabs rw-review-sidebar-tabs"
                                    role="tablist"
                                    aria-label="Plan sidebar"
                                >
                                    <button
                                        type="button"
                                        role="tab"
                                        aria-selected={sidebarTab === "toc"}
                                        onClick={() => setSidebarTab("toc")}
                                        title="Contents"
                                    >
                                        <ToggleIcon name="contents" />
                                        <span>Contents</span>
                                    </button>
                                </div>
                            )}
                            {sidebarOpen && (
                                <SidebarContainer
                                    activeTab={sidebarTab}
                                    onTabChange={setSidebarTab}
                                    onClose={() => animateSidebarUpdate(() => setSidebarOpen(false))}
                                    width={280}
                                    blocks={parsed.blocks}
                                    annotations={annotations}
                                    activeSection={activeSection}
                                    onTocNavigate={(blockId) => {
                                        showPlanView();
                                        setActiveSection(blockId);
                                        if (compactLayout) setSidebarOpen(false);
                                    }}
                                    showFilesTab={false}
                                    showVersionsTab={false}
                                    isPlanDiffActive={isPlanDiffActive}
                                    hasPreviousVersion={hasPreviousPlan}
                                    onActivatePlanDiff={showPlanChanges}
                                    showArchiveTab={false}
                                    archivePlans={[]}
                                    selectedArchiveFile={null}
                                    onArchiveSelect={() => {}}
                                    isLoadingArchive={false}
                                />
                            )}
                            {sidebarOpen && (
                                <RunWieldIconButton
                                    className="rw-plan-review-sidebar-collapse"
                                    type="button"
                                    onClick={() => animateSidebarUpdate(() => setSidebarOpen(false))}
                                    title="Collapse contents sidebar"
                                    aria-label="Collapse contents sidebar"
                                >
                                    <RunWieldPanelIcon side="left" />
                                </RunWieldIconButton>
                            )}
                            <main className="rw-plannotator-main-pane">
                                <div className="rw-review-toolbar rw-plan-review-controls">
                                    <div className="rw-review-toolbar-edge rw-review-toolbar-edge-left rw-plan-review-sidebar-restore rw-plan-review-sidebar-restore-left">
                                        {!sidebarOpen && (
                                            <RunWieldIconButton
                                                type="button"
                                                aria-label="Open contents sidebar"
                                                title="Contents"
                                                onClick={() => openSidebarTab("toc")}
                                            >
                                                <RunWieldPanelIcon side="left" />
                                                <span>Contents</span>
                                            </RunWieldIconButton>
                                        )}
                                    </div>
                                    <div className="rw-review-toolbar-center rw-plan-review-mode-actions">
                                        <RunWieldSegmentedControl
                                            className="rw-document-mode-toggle"
                                            role="tablist"
                                            aria-label="Plan review mode"
                                        >
                                            <button
                                                className={editorMode === "view" && !isPlanDiffActive ? "active" : ""}
                                                type="button"
                                                onClick={showPlanView}
                                                title="View"
                                            >
                                                <ToggleIcon name="view" />
                                                <span>View</span>
                                            </button>
                                            <button
                                                className={editorMode === "edit" && !isPlanDiffActive ? "active" : ""}
                                                type="button"
                                                onClick={showPlanEditor}
                                                title="Edit"
                                            >
                                                <ToggleIcon name="edit" />
                                                <span>Edit</span>
                                            </button>
                                            {hasPreviousPlan && (
                                                <button
                                                    className={isPlanDiffActive ? "active" : ""}
                                                    type="button"
                                                    onClick={showPlanChanges}
                                                    title="Changes"
                                                >
                                                    <ToggleIcon name="changes" />
                                                    <span>Changes</span>
                                                </button>
                                            )}
                                        </RunWieldSegmentedControl>
                                        {editorMode === "view" && !isPlanDiffActive && parsed.frontmatter && (
                                            <button
                                                type="button"
                                                className={`rw-review-toolbar-trigger ${frontmatterVisible ? "active" : ""}`}
                                                aria-label={
                                                    frontmatterVisible ? "Hide front matter" : "Show front matter"
                                                }
                                                title={frontmatterVisible ? "Hide front matter" : "Show front matter"}
                                                aria-expanded={frontmatterVisible}
                                                onClick={() => setFrontmatterVisible((visible) => !visible)}
                                            >
                                                <ToggleIcon name="frontmatter" />
                                                <span>
                                                    {frontmatterVisible ? "Hide front matter" : "Show front matter"}
                                                </span>
                                            </button>
                                        )}
                                        {compactLayout
                                            ? editorMode !== "edit" && (
                                                  <RunWieldMenu label="Review tools" align="end">
                                                      <div className="rw-compact-review-tools">{reviewTools}</div>
                                                  </RunWieldMenu>
                                              )
                                            : reviewTools}
                                    </div>
                                    <div className="rw-review-toolbar-edge rw-review-toolbar-edge-right rw-plan-review-sidebar-restore rw-plan-review-sidebar-restore-right">
                                        {editorMode === "edit" && !isPlanDiffActive && (
                                            <div className="rw-editor-save-controls">
                                                <span role="status">{editorDirty ? "Unsaved changes" : "Saved"}</span>
                                                <button
                                                    className="rw-toolbar-button"
                                                    type="button"
                                                    disabled={!editorDirty}
                                                    onClick={saveEditor}
                                                >
                                                    Save
                                                </button>
                                            </div>
                                        )}
                                        {!annotationsOpen && (
                                            <RunWieldIconButton
                                                type="button"
                                                aria-label="Open annotations sidebar"
                                                title="Annotations"
                                                onClick={() =>
                                                    animateSidebarUpdate(() => {
                                                        setAnnotationsOpen(true);
                                                        if (compactLayout) setSidebarOpen(false);
                                                    })
                                                }
                                            >
                                                <RunWieldPanelIcon side="right" />
                                                <span>Annotations</span>
                                            </RunWieldIconButton>
                                        )}
                                    </div>
                                </div>
                                <div className="rw-plan-content-area">
                                    {(editorMode === "edit" || isPlanDiffActive) && (
                                        <div className="rw-print-document">
                                            <Viewer
                                                blocks={printablePlan.blocks}
                                                markdown={printPlan}
                                                frontmatter={frontmatterVisible ? printablePlan.frontmatter : null}
                                                annotations={[]}
                                                onAddAnnotation={() => {}}
                                                onSelectAnnotation={() => {}}
                                                selectedAnnotationId={null}
                                                mode="comment"
                                                taterMode={false}
                                                readOnly
                                                imageBaseDir={initialPayload.imageBaseDir}
                                                disableCodePathValidation
                                            />
                                        </div>
                                    )}
                                    {isPlanDiffActive && planDiff ? (
                                        <OverlayScrollArea
                                            className="rw-plannotator-scroll-area rw-plan-diff-scroll"
                                            onViewportReady={setScrollViewport}
                                        >
                                            <div className="rw-plan-document-canvas rw-plan-diff-canvas">
                                                <PlanDiffViewer
                                                    diffBlocks={planDiff.blocks}
                                                    diffStats={planDiff.stats}
                                                    diffMode={planDiffMode}
                                                    onDiffModeChange={setPlanDiffMode}
                                                    onPlanDiffToggle={showPlanView}
                                                    baseVersionLabel={selectedVersionLabel}
                                                    maxWidth={planMaxWidth ?? undefined}
                                                    annotations={annotations}
                                                    onAddAnnotation={addAnnotation}
                                                    onSelectAnnotation={setSelectedAnnotationId}
                                                    selectedAnnotationId={selectedAnnotationId}
                                                    mode={annotationMode}
                                                />
                                            </div>
                                        </OverlayScrollArea>
                                    ) : editorMode === "view" ? (
                                        <OverlayScrollArea
                                            className="rw-plannotator-scroll-area"
                                            onViewportReady={setScrollViewport}
                                        >
                                            <div className="rw-plan-document-canvas">
                                                <Viewer
                                                    key={plan}
                                                    ref={viewerHandleRef}
                                                    blocks={parsed.blocks}
                                                    markdown={plan}
                                                    frontmatter={frontmatterVisible ? parsed.frontmatter : null}
                                                    annotations={annotations}
                                                    globalAttachments={globalAttachments}
                                                    onAddGlobalAttachment={(image) =>
                                                        setGlobalAttachments((items) => [...items, image])
                                                    }
                                                    onRemoveGlobalAttachment={(path) =>
                                                        setGlobalAttachments((items) =>
                                                            items.filter((item) => item.path !== path),
                                                        )
                                                    }
                                                    onAddAnnotation={addAnnotation}
                                                    onSelectAnnotation={setSelectedAnnotationId}
                                                    selectedAnnotationId={selectedAnnotationId}
                                                    mode={annotationMode}
                                                    inputMethod={inputMethod}
                                                    taterMode={false}
                                                    stickyActions={uiPreferences.stickyActionsEnabled}
                                                    gridEnabled={gridEnabled}
                                                    maxWidth={planMaxWidth}
                                                    imageBaseDir={initialPayload.imageBaseDir}
                                                    disableCodePathValidation
                                                    onOpenCodeFile={codeFilePopout.open}
                                                    onOpenLinkedDoc={codeFilePopout.open}
                                                    onToggleCheckbox={toggleCheckbox}
                                                />
                                                <PlanQuestionBlocks
                                                    containerRef={reviewRef}
                                                    markdown={plan}
                                                    blocks={parsed.blocks}
                                                    questions={questions}
                                                    answers={questionAnswers}
                                                    onAnswer={answerQuestion}
                                                    sentAnswers={sentAnswers}
                                                    busy={plannerWorking || submitting !== null || reviewGroup?.busy}
                                                    pendingAnswerCount={
                                                        queueItems.find((item) => item.type === "answers").count
                                                    }
                                                    onSubmitAnswers={
                                                        conversationEnabled
                                                            ? () => sendPlannerMessage({ answersOnly: true })
                                                            : undefined
                                                    }
                                                />
                                            </div>
                                        </OverlayScrollArea>
                                    ) : (
                                        <div className="rw-markdown-editor-pane">
                                            <MarkdownEditor
                                                markdown={draftPlan}
                                                documentId={initialPayload.token || "dev-plan"}
                                                editorHandleRef={editorHandleRef}
                                                onMarkdownChange={setDraftPlan}
                                                maxWidth={planMaxWidth}
                                                gridEnabled={gridEnabled}
                                            />
                                        </div>
                                    )}
                                </div>
                            </main>
                            {annotationsOpen && (
                                <aside
                                    className="rw-plan-review-annotation-sidebar"
                                    data-annotation-panel="true"
                                    data-plan-sidebar="right"
                                    aria-label="Review sidebar"
                                >
                                    <div className="rw-plan-review-annotation-heading p-2">
                                        {conversationEnabled ? (
                                            <div
                                                className="rw-underline-tabs rw-review-sidebar-tabs"
                                                role="tablist"
                                                aria-label="Review sidebar"
                                            >
                                                <button
                                                    className={rightSidebarView === "annotations" ? "active" : ""}
                                                    type="button"
                                                    role="tab"
                                                    aria-selected={rightSidebarView === "annotations"}
                                                    onClick={() => setRightSidebarView("annotations")}
                                                    title="Annotations"
                                                >
                                                    <ToggleIcon name="annotations" />
                                                    <span>Annotations</span>
                                                    {annotations.length + codeAnnotations.length > 0 && (
                                                        <span className="rw-review-annotation-count">
                                                            {annotations.length + codeAnnotations.length}
                                                        </span>
                                                    )}
                                                </button>
                                                <button
                                                    className={rightSidebarView === "planner" ? "active" : ""}
                                                    type="button"
                                                    role="tab"
                                                    aria-selected={rightSidebarView === "planner"}
                                                    onClick={() => setRightSidebarView("planner")}
                                                    title={agentLabel}
                                                >
                                                    <PlannerChatIcon />
                                                    <span>{agentLabel}</span>
                                                </button>
                                            </div>
                                        ) : (
                                            <div>
                                                <ToggleIcon name="annotations" />
                                                <h2 id="rw-plan-review-annotations-heading">Annotations</h2>
                                                {annotations.length + codeAnnotations.length > 0 && (
                                                    <span className="rw-review-annotation-count">
                                                        {annotations.length + codeAnnotations.length}
                                                    </span>
                                                )}
                                            </div>
                                        )}
                                        <RunWieldIconButton
                                            className="rw-plan-review-annotation-close"
                                            type="button"
                                            onClick={() => animateSidebarUpdate(() => setAnnotationsOpen(false))}
                                            title="Collapse annotations sidebar"
                                            aria-label="Collapse annotations sidebar"
                                        >
                                            <RunWieldPanelIcon side="right" />
                                        </RunWieldIconButton>
                                    </div>
                                    {!conversationEnabled || rightSidebarView === "annotations" ? (
                                        <>
                                            {(!conversationEnabled || initialPayload.agentTurnOwner === "host") && (
                                                <div className="rw-review-feedback-action rw-review-action p-2">
                                                    <FeedbackButton
                                                        onClick={sendFallbackAnnotations}
                                                        disabled={
                                                            reviewRecoveryPending ||
                                                            !hasGroupFeedback ||
                                                            submitting !== null ||
                                                            plannerWorking ||
                                                            waitingForRevision
                                                        }
                                                        isLoading={submitting === "feedback"}
                                                        label={
                                                            attachedSequence
                                                                ? "Save Sequence Feedback"
                                                                : "Send Annotations"
                                                        }
                                                        loadingLabel={
                                                            <RunWieldThinkingDots label="Sending Annotations" />
                                                        }
                                                        title={
                                                            !hasGroupFeedback
                                                                ? "Add a Plan or file annotation, attachment, or direct Plan edit before sending annotations"
                                                                : attachedSequence
                                                                  ? "Save edits and annotations for the whole Sequence"
                                                                  : "Send annotations"
                                                        }
                                                    />
                                                </div>
                                            )}
                                            <AnnotationPanel
                                                isOpen
                                                presentation="embedded"
                                                annotations={annotations}
                                                codeAnnotations={codeAnnotations}
                                                blocks={parsed.blocks}
                                                onSelect={(id) => {
                                                    setSelectedCodeAnnotationId(null);
                                                    setSelectedAnnotationId(id);
                                                }}
                                                onDelete={removeAnnotation}
                                                onEdit={(id, updates) =>
                                                    setAnnotations((items) =>
                                                        items.map((item) =>
                                                            item.id === id ? { ...item, ...updates } : item,
                                                        ),
                                                    )
                                                }
                                                onSelectCodeAnnotation={(id) => {
                                                    const annotation = codeAnnotations.find((item) => item.id === id);
                                                    if (!annotation) return;
                                                    setSelectedAnnotationId(null);
                                                    setSelectedCodeAnnotationId(id);
                                                    codeFilePopout.open(annotation.filePath);
                                                }}
                                                onDeleteCodeAnnotation={removeCodeAnnotation}
                                                onEditCodeAnnotation={(id, updates) =>
                                                    setCodeAnnotations((items) =>
                                                        items.map((item) =>
                                                            item.id === id ? { ...item, ...updates } : item,
                                                        ),
                                                    )
                                                }
                                                onQuickCopy={() => copyTextToClipboard(currentFeedback())}
                                                selectedId={selectedCodeAnnotationId || selectedAnnotationId}
                                                sharingEnabled={false}
                                                directEdits={directEditPanel}
                                            />
                                        </>
                                    ) : (
                                        <ArtifactConversationSidebar
                                            agentLabel={agentLabel}
                                            messages={conversationMessages}
                                            composer={conversationComposer}
                                            queue={{
                                                items: queueItems,
                                                onToggle: (type) =>
                                                    setExcluded((items) =>
                                                        items.includes(type)
                                                            ? items.filter((item) => item !== type)
                                                            : [...items, type],
                                                    ),
                                            }}
                                            working={plannerWorking || reviewGroup?.busy}
                                            disabled={reviewRecoveryPending || submitting !== null}
                                            error={plannerError}
                                            onComposerChange={setConversationComposer}
                                            onSend={() => sendPlannerMessage()}
                                        />
                                    )}
                                </aside>
                            )}
                        </div>
                    </ScrollViewportContext.Provider>
                    </ImageResolverContext.Provider>
                    {pendingApproval !== null && (
                        <PlanApprovalWarning
                            agentLabel={agentLabel}
                            onCancel={() => setPendingApproval(null)}
                            onAsk={() => {
                                setPendingApproval(null);
                                sendPlannerMessage({
                                    fixedMessage:
                                        "Please update the Plan to reflect our review conversation. Read the Plan with read_plan, revise with write_plan, and submit with mode: review.",
                                });
                            }}
                            onApprove={() => {
                                const action = pendingApproval;
                                setPendingApproval(null);
                                submitApprove(action, true);
                            }}
                        />
                    )}
                    <PlanReviewSettings
                        open={settingsOpen}
                        onClose={() => setSettingsOpen(false)}
                        onUIPreferencesChange={applyUIPreferences}
                    />
                    <ExportModal
                        isOpen={exportOpen}
                        onClose={() => setExportOpen(false)}
                        shareUrl=""
                        shareUrlSize=""
                        annotationsOutput={exportOpen ? currentFeedback() : ""}
                        annotationCount={annotations.length + codeAnnotations.length}
                        sharingEnabled={false}
                        wrapCopiedAnnotations={(feedback) => feedback}
                    />
                    {codeFilePopout.popoutProps && (
                        <CodeFilePopout
                            {...codeFilePopout.popoutProps}
                            annotations={codeAnnotations.filter(
                                (item) => item.filePath === codeFilePopout.popoutProps?.filepath,
                            )}
                            selectedAnnotationId={selectedCodeAnnotationId}
                            onAddAnnotation={addCodeAnnotation}
                            onEditAnnotation={(id, updates) =>
                                setCodeAnnotations((items) =>
                                    items.map((item) => (item.id === id ? { ...item, ...updates } : item)),
                                )
                            }
                            onDeleteAnnotation={removeCodeAnnotation}
                            onSelectAnnotation={(id) => {
                                setSelectedAnnotationId(null);
                                setSelectedCodeAnnotationId(id);
                            }}
                        />
                    )}
                    {active && (
                        <ReviewCompletion
                            payload={initialPayload}
                            submitted={waitingForRevision ? null : submitted}
                            title={outcomeCopy.title}
                            subtitle={outcomeCopy.subtitle}
                            agentLabel={initialPayload.reviewRevisionUrl ? agentLabel : "RunWield"}
                        />
                    )}
                </div>
            </TooltipProvider>
        </ThemeProvider>
    );

    async function submit(endpoint, body) {
        if (reviewGroup) {
            body = {
                ...body,
                feedback: body.conversationTurn ? body.feedback : "",
                documents: body.documents || reviewGroup.collect({ approved: endpoint === "decision" }),
                planSave: { enabled: false },
            };
        }
        setError("");
        setRecoveryRequest(null);
        if (initialPayload.desktopReview) {
            try {
                const result = await initialPayload.desktopReview.submit(body, initialPayload.planId);
                if (result.status !== "accepted") throw new Error(result.message || "The review outcome is unknown. Refresh before trying again.");
                if (!body.conversationTurn) initialPayload.desktopReview.finish();
                return result;
            } catch (error) {
                setError(error instanceof Error ? error.message : "The Plan review decision failed.");
                throw error;
            }
        }
        if (initialPayload.mode === "dev") {
            console.log("Plan review dev decision", { endpoint, body });
            return { status: "accepted" };
        }
        const targetUrl =
            activeInteractionAnswerUrl ||
            initialPayload.submitUrl ||
            `/api/review/${endpoint}?token=${encodeURIComponent(initialPayload.token)}`;
        const headers = {
            "content-type": "application/json",
            "x-runwield-review-token": initialPayload.token,
        };
        if (initialPayload.csrfToken) headers["x-runwield-csrf"] = initialPayload.csrfToken;
        body = {
            ...body,
            ...reviewRevisionFields,
            ...(activeDocumentRevision ? { documentRevision: activeDocumentRevision } : {}),
        };
        let ownerAnswer: PendingPlanReviewAnswer | undefined;
        if (activeInteractionAnswerUrl) {
            const submission = JSON.stringify([
                targetUrl,
                activeInteractionId,
                initialPayload.runwieldSessionId,
                endpoint,
                body,
            ]);
            ownerAnswer =
                pendingAnswer.current?.submission === submission
                    ? pendingAnswer.current
                    : { submission, requestId: crypto.randomUUID() };
            pendingAnswer.current = ownerAnswer;
        }
        const response = await fetch(targetUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(
                ownerAnswer
                    ? {
                          requestId: ownerAnswer.requestId,
                          runwieldSessionId: initialPayload.runwieldSessionId,
                          response: { outcome: "accepted", _meta: body },
                      }
                    : initialPayload.submitUrl
                      ? { requestId: crypto.randomUUID(), action: endpoint, ...body }
                      : body,
            ),
        }).catch((error) => {
            if (!ownerAnswer) throw error;
            const message = "The review response was interrupted. Try again.";
            setError(message);
            throw new Error(message, { cause: error });
        });
        const contentType = response.headers.get("content-type") || "";
        const payload = contentType.includes("application/json") ? await response.json().catch(() => ({})) : null;
        const result = payload?.result || payload;
        const recoveryRequired = result?.status === "recovery_required" || result?.kind === "recovery_required";
        const accepted = response.ok && result?.status === "accepted";
        const reviewChanged = result?.status === "review_changed";
        if (ownerAnswer && pendingAnswer.current === ownerAnswer && (accepted || recoveryRequired || reviewChanged)) {
            pendingAnswer.current = null;
        }
        if (reviewChanged) {
            const message =
                result.message || "The Plan changed during review. Review the current text before continuing.";
            setError(message);
            try {
                await waitForPlannerReview({
                    priorPlan: reviewBasePlan,
                    previousInteractionId: activeInteractionId,
                    refreshRequired: true,
                });
            } catch (error) {
                setError(error instanceof Error ? error.message : message);
                throw error;
            }
            throw new Error(message);
        }
        if (recoveryRequired) {
            setRecoveryRequest({
                message:
                    result.message ||
                    payload?.error ||
                    "Plan review recovery is required before this decision can be applied.",
                reloadReview: result.reloadReview === true,
            });
            return payload;
        }
        if (!response.ok) {
            const message = payload?.message || payload?.error || `Decision failed: ${response.status}`;
            setError(message || `Decision failed: ${response.status}`);
            throw new Error(message || `Decision failed: ${response.status}`);
        }
        if (ownerAnswer && !accepted) {
            const message = "The review response was incomplete. Try again.";
            setError(message);
            throw new Error(message);
        }
        return payload || { status: "accepted" };
    }
}

function PlanApprovalWarning({ agentLabel, onCancel, onAsk, onApprove }) {
    const dialog = useRef(null);
    const cancel = useRef(null);
    useEffect(() => {
        const previous = document.activeElement;
        dialog.current?.showModal();
        cancel.current?.focus();
        return () => {
            dialog.current?.close();
            previous?.focus();
        };
    }, []);
    return (
        <dialog
            ref={dialog}
            className="rw-confirmation-dialog"
            aria-labelledby="plan-approval-warning-title"
            onCancel={(event) => {
                event.preventDefault();
                onCancel();
            }}
            onKeyDown={(event) => {
                if (event.key !== "Tab") return;
                const buttons = dialog.current.querySelectorAll("button");
                const first = buttons[0];
                const last = buttons[buttons.length - 1];
                if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            }}
        >
            <h2 id="plan-approval-warning-title">Approve without a Plan update?</h2>
            <p className="rw-confirmation-detail">
                You have discussed the Plan since its latest revision. Ask {agentLabel} to update it, or approve the
                current Plan as is.
            </p>
            <div className="rw-confirmation-actions">
                <RunWieldButton variant="primary" onClick={onAsk}>
                    Ask {agentLabel} to update the Plan
                </RunWieldButton>
                <RunWieldButton onClick={onApprove}>Approve as is</RunWieldButton>
                <button ref={cancel} type="button" className="secondary-action" onClick={onCancel}>
                    Cancel
                </button>
            </div>
        </dialog>
    );
}

function PlanReviewHeaderActions({
    compactLayout,
    showExecutionPolicyControls,
    executionAgent,
    collaborationRecommendation,
    setExecutionPolicy,
    disabled,
    primaryApprovalAction,
    delivery,
    epic,
    onApprove,
    isLoading,
    sequenceCount,
    runFirstChildOnly,
}) {
    const executionControls = (
        <ExecutionPolicyControls
            executionAgent={executionAgent}
            collaborationRecommendation={collaborationRecommendation}
            onAgentChange={(value) =>
                setExecutionPolicy((current) =>
                    updatePlanReviewExecutionPolicy(current, {
                        field: "executionAgent",
                        value,
                    }),
                )
            }
            onRecommendationChange={(value) =>
                setExecutionPolicy((current) =>
                    updatePlanReviewExecutionPolicy(current, {
                        field: "collaborationRecommendation",
                        value,
                    }),
                )
            }
            disabled={disabled}
        />
    );
    return (
        <div
            className={`rw-plannotator-actions rw-plan-review-header-actions ${
                sequenceCount !== undefined ? "rw-sequence-review-actions" : ""
            }`}
        >
            {sequenceCount !== undefined && (
                <span className="rw-sequence-review-scope">
                    {runFirstChildOnly
                        ? "Run starts the first eligible child only."
                        : `Sequence and ${sequenceCount} Plans`}
                </span>
            )}
            {showExecutionPolicyControls &&
                (compactLayout ? (
                    <RunWieldMenu label="Execution options" align="end">
                        <div className="rw-compact-review-tools">{executionControls}</div>
                    </RunWieldMenu>
                ) : (
                    executionControls
                ))}
            {delivery && <PlanDeliveryNote delivery={delivery} epic={epic} />}
            <PlanApprovalSplitButton
                sequence={sequenceCount !== undefined}
                runFirstChildOnly={runFirstChildOnly}
                primaryAction={primaryApprovalAction}
                onApprove={onApprove}
                disabled={disabled}
                isLoading={isLoading}
            />
        </div>
    );
}

function PlanDeliveryNote({ delivery, epic }) {
    const merge =
        delivery.merge === "user"
            ? `You’ll merge the finished ${epic ? "Epic" : "Plan"} branch yourself`
            : "RunWield will merge the finished work into this branch";
    return (
        <p className="rw-plan-review-delivery" title={`Target: ${delivery.target} · ${merge}`}>
            <span>Target:</span> <code>{delivery.target}</code> <span aria-hidden="true">·</span> <span>{merge}</span>
        </p>
    );
}

function PlanApprovalSplitButton({
    primaryAction,
    onApprove,
    disabled,
    isLoading,
    sequence = false,
    runFirstChildOnly,
}) {
    const isProject = primaryAction === PLAN_APPROVAL_ACTIONS.DECOMPOSE;
    const executeSequence = sequence && !runFirstChildOnly;
    const primaryLabel = executeSequence ? "Approve & Execute" : isProject ? "Approve & Slice" : "Approve & Run";
    const primaryMobileLabel = executeSequence ? "Execute" : isProject ? "Slice" : "Run";
    const loadingLabel = isProject ? "Approving…" : "Approving…";

    function submitPrimary() {
        onApprove(primaryAction);
    }

    function submitForLater(closeMenu) {
        closeMenu();
        onApprove(PLAN_APPROVAL_ACTIONS.SAVE);
    }

    return (
        <ActionMenu
            className="rw-approval-split-menu"
            panelClassName="rw-approval-action-menu absolute top-full right-0 mt-1 w-60 rounded-lg border border-border bg-popover py-1 shadow-xl z-[70]"
            renderTrigger={({ isOpen, toggleMenu }) => (
                <div className="rw-approval-split-button" aria-label="Plan approval actions">
                    <Button
                        variant="success"
                        size="xs"
                        className="rw-approval-primary"
                        onClick={submitPrimary}
                        disabled={disabled}
                        title={primaryLabel}
                        aria-label={primaryLabel}
                        iconLeft={<CheckIcon />}
                    >
                        <span className="md:hidden">
                            {isLoading ? (
                                <RunWieldThinkingDots label="Approving" showLabel={false} />
                            ) : (
                                primaryMobileLabel
                            )}
                        </span>
                        <span className="hidden md:inline">
                            {isLoading ? <RunWieldThinkingDots label={loadingLabel} /> : primaryLabel}
                        </span>
                    </Button>
                    <Button
                        variant="success"
                        size="xs"
                        className="rw-approval-caret"
                        onClick={toggleMenu}
                        disabled={disabled}
                        title="More approval options"
                        aria-label="More approval options"
                        aria-expanded={isOpen}
                    >
                        <ChevronDownIcon />
                    </Button>
                </div>
            )}
        >
            {({ closeMenu }) => (
                <ActionMenuItem
                    onClick={() => submitForLater(closeMenu)}
                    icon={<ClockIcon />}
                    label="Approve for Later"
                    subtitle={
                        sequence
                            ? "Approve and save the Sequence and all child Plans for later execution."
                            : isProject
                              ? "Approve and save this Epic for later Slicer decomposition."
                              : "Approve and save this Plan for later execution."
                    }
                />
            )}
        </ActionMenu>
    );
}

function ExecutionPolicyControls({
    executionAgent,
    collaborationRecommendation,
    onAgentChange,
    onRecommendationChange,
    disabled,
}) {
    return (
        <section className="rw-plan-review-execution-policy" aria-label="Execution configuration">
            <SegmentedPolicyControl
                label="Execution Agent"
                tooltip="Frontend Engineer owns materially visual/browser UI work. Engineer owns general implementation."
                value={executionAgent}
                onChange={onAgentChange}
                disabled={disabled}
                options={[
                    { value: "engineer", label: "Engineer", icon: "engineer" },
                    {
                        value: "frontend-engineer",
                        label: "Frontend Engineer",
                        icon: "frontend",
                    },
                ]}
            />
            <SegmentedPolicyControl
                label="Execution Style"
                tooltip="Pair Execution pauses for feedback in normal conversation. Autonomous hands off the approved Plan; noninteractive hosts fall back without rewriting Pair."
                value={collaborationRecommendation}
                onChange={onRecommendationChange}
                disabled={disabled}
                options={[
                    { value: "pair", label: "Pair Execution", icon: "pair" },
                    { value: "autonomous", label: "Autonomous", icon: "autonomous" },
                ]}
            />
        </section>
    );
}

function SegmentedPolicyControl({ label, tooltip, value, onChange, disabled, options }) {
    return (
        <Tooltip content={tooltip} side="bottom" align="center" wide>
            <fieldset className="rw-plan-review-segmented-policy" aria-label={label}>
                <legend className="rw-visually-hidden">{label}</legend>
                <RunWieldSegmentedControl>
                    {options.map((option) => (
                        <button
                            key={option.value}
                            type="button"
                            className={value === option.value ? "active" : ""}
                            aria-pressed={value === option.value}
                            disabled={disabled}
                            onClick={() => onChange(option.value)}
                            title={option.label}
                        >
                            {option.icon && <ToggleIcon name={option.icon} />}
                            <span>{option.label}</span>
                        </button>
                    ))}
                </RunWieldSegmentedControl>
            </fieldset>
        </Tooltip>
    );
}

function AffectedFilesMenu({ paths, onOpen }) {
    return (
        <ActionMenu
            panelClassName="absolute top-full left-0 mt-1 min-w-72 max-w-[min(32rem,calc(100vw-2rem))] rounded-lg border border-border bg-popover py-1 shadow-xl z-[70]"
            renderTrigger={({ isOpen, toggleMenu }) => (
                <button
                    type="button"
                    onClick={toggleMenu}
                    className={`rw-review-toolbar-trigger ${isOpen ? "active" : ""}`}
                    aria-expanded={isOpen}
                    title="Inspect files referenced by this Plan"
                >
                    <FileIcon />
                    <span>Files</span>
                    <span className="rw-affected-files-count">{paths.length}</span>
                </button>
            )}
        >
            {({ closeMenu }) => (
                <>
                    <div className="rw-affected-files-menu-heading">Affected files</div>
                    {paths.map((path) => (
                        <ActionMenuItem
                            key={path}
                            onClick={() => {
                                closeMenu();
                                onOpen(path);
                            }}
                            icon={<FileIcon />}
                            label={path}
                        />
                    ))}
                </>
            )}
        </ActionMenu>
    );
}

function normalizeReferencedPath(path) {
    const trimmed = path.trim();
    return trimmed.length >= 2 &&
        ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
        ? trimmed.slice(1, -1)
        : trimmed;
}

function PlanReviewOptionsMenu({ iconOnly = false, onOpenExport, onOpenSettings, onPrint }) {
    return (
        <RunWieldMenu label="Options" iconOnly={iconOnly} align={iconOnly ? "start" : "end"}>
            {({ closeMenu }) => (
                <>
                    <RunWieldMenuItem
                        onClick={() => {
                            closeMenu();
                            onOpenExport();
                        }}
                        icon={<ExportIcon />}
                        label="Export review feedback"
                    />
                    <RunWieldMenuItem
                        onClick={() => {
                            closeMenu();
                            // Let the menu close before Chrome captures the document.
                            setTimeout(onPrint, 0);
                        }}
                        icon={<PrintIcon />}
                        label="Print / Save PDF"
                    />
                    <RunWieldMenuItem
                        onClick={() => {
                            closeMenu();
                            onOpenSettings();
                        }}
                        icon={<SettingsIcon />}
                        label="Settings"
                    />
                </>
            )}
        </RunWieldMenu>
    );
}

function ToggleIcon({ name }) {
    const paths = {
        contents: "M4 6h16M4 10h16M4 14h10M4 18h10",
        versions: "M12 8v4l3 3m6-3a9 9 0 1 1-18 0 9 9 0 0 1 18 0z",
        frontmatter: "M5 3h14v18H5z M8 7h2 M13 7h3 M8 11h2 M13 11h3 M8 15h8",
        view: "M2.25 12s3.75-6 9.75-6 9.75 6 9.75 6-3.75 6-9.75 6-9.75-6-9.75-6z M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
        edit: "M16.862 4.487 19.5 7.125 8.25 18.375 5 19l.625-3.25L16.862 4.487z",
        changes: "M7 7h10M7 12h6M7 17h10",
        annotations: "M7 8h10M7 12h6m-8 8 3.5-4H19a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2z",
        engineer: "M14.7 6.3a4 4 0 0 0-5 5L4 17l3 3 5.7-5.7a4 4 0 0 0 5-5l-2.4 2.4-3-3 2.4-2.4z",
        frontend: "M4 5h16v10H4z M8 19h8 M12 15v4",
        pair: "M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M16 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M3 20a5 5 0 0 1 10 0 M11 20a5 5 0 0 1 10 0",
        autonomous:
            "M12 3v3 M12 18v3 M3 12h3 M18 12h3 M5.6 5.6l2.1 2.1 M16.3 16.3l2.1 2.1 M18.4 5.6l-2.1 2.1 M7.7 16.3l-2.1 2.1 M12 9l1.2 2.4 2.6.4-1.9 1.8.5 2.6-2.4-1.2-2.4 1.2.5-2.6-1.9-1.8 2.6-.4L12 9z",
    };
    return (
        <svg
            aria-hidden="true"
            className="w-3.5 h-3.5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
        >
            <path strokeLinecap="round" strokeLinejoin="round" d={paths[name]} />
        </svg>
    );
}

function PlannerChatIcon() {
    return (
        <svg aria-hidden="true" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor">
            <path d="M5 5h14v10H9l-4 4V5z" strokeWidth="1.75" strokeLinejoin="round" />
            <path d="M8 9h8M8 12h5" strokeWidth="1.75" strokeLinecap="round" />
        </svg>
    );
}

function CheckIcon() {
    return (
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
        </svg>
    );
}

function ChevronDownIcon() {
    return (
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
    );
}

function ClockIcon() {
    return (
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6l4 2M12 22a10 10 0 110-20 10 10 0 010 20z" />
        </svg>
    );
}

function PrintIcon() {
    return (
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M6 9V2h12v7M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2M6 14h12v8H6v-8z"
            />
        </svg>
    );
}

function ExportIcon() {
    return (
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14" />
        </svg>
    );
}

function FileIcon() {
    return (
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"
            />
            <path strokeLinecap="round" strokeLinejoin="round" d="M14 2v6h6" />
        </svg>
    );
}

function SettingsIcon() {
    return (
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
            />
            <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
        </svg>
    );
}

function attachedSequenceOutcomeCopy(submitted, agentLabel) {
    if (submitted === "feedback") {
        return {
            title: "Feedback saved",
            subtitle: `Reopen the saved Sequence in ${agentLabel} to review it again.`,
        };
    }
    if (submitted === "approved-later") {
        return {
            title: "Sequence approved for later",
            subtitle: `The Sequence and its Plans are saved. Reopen it in ${agentLabel} when you are ready to run the first child.`,
        };
    }
    return {
        title: "Sequence approved",
        subtitle: `${agentLabel} starts the first eligible child. Each subsequent child requires separate authorization.`,
    };
}

function reviewOutcomeCopy(submitted, classification, sessionLabel, sequence = false) {
    const target = sessionLabel || "the Session";
    if (submitted === "changes-declined") {
        return {
            title: "Changes declined",
            subtitle: "The Plan remains available for review.",
        };
    }
    if (sequence) {
        if (submitted === "feedback") {
            return {
                title: "Sequence feedback sent",
                subtitle: `Planner will revise the Sequence and its child Plans in ${target}.`,
            };
        }
        if (submitted === "approved-later") {
            return {
                title: "Sequence approved for later",
                subtitle: "The Sequence and all child Plans are saved for execution in order.",
            };
        }
        if (submitted === "approved-run") {
            return {
                title: "Sequence approved",
                subtitle: "RunWield will execute the child Plans in order, starting with the first.",
            };
        }
    }
    if (submitted === "feedback") {
        return {
            title: "Feedback sent",
            subtitle: `RunWield will return to ${target} so the Planner or Architect can revise this Plan.`,
        };
    }
    if (submitted === "approved-later") {
        return {
            title: "Approved for later",
            subtitle:
                classification === "PROJECT"
                    ? "This Epic is approved and saved for later decomposition."
                    : "This Plan is approved and saved for later execution.",
        };
    }
    if (submitted === "approved-decompose") {
        return {
            title: "Approved & Slice",
            subtitle: `RunWield will return to ${target} and start Slicer handoff.`,
        };
    }
    if (submitted === "approved-run") {
        return {
            title: "Approved & Run",
            subtitle: `RunWield will return to ${target} and start execution handoff.`,
        };
    }
    return {
        title: "Review decision sent",
        subtitle: `RunWield will return to ${target}.`,
    };
}

function toggleMarkdownCheckbox(markdown, lineNumber, checked) {
    const lines = markdown.split("\n");
    const index = lineNumber - 1;
    if (index < 0 || index >= lines.length) return markdown;
    const marker = checked ? "[x]" : "[ ]";
    const nextLine = lines[index].replace(/^(\s*(?:[-*]|\d+\.)\s*)\[[ xX]\]/, `$1${marker}`);
    if (nextLine === lines[index]) return markdown;
    const next = [...lines];
    next[index] = nextLine;
    return next.join("\n");
}

function readEmbeddedPayload(name) {
    const node = document.querySelector(`script[data-${name}]`);
    if (!node?.textContent) return null;
    try {
        return JSON.parse(node.textContent);
    } catch {
        return null;
    }
}

function pause(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
