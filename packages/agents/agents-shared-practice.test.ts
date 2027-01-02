import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { match as assertMatch } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentRegistry } from "@runwield/agents";

const BUNDLED_AGENT_DEFS = fileURLToPath(new URL("./definitions", import.meta.url));
const SHARED_PRACTICE_DIR = join(BUNDLED_AGENT_DEFS, "shared-practice");

test("managed engineering follows the Project validation setting and keeps standalone verification", async () => {
    for (const name of ["engineer", "plan-engineer", "frontend-engineer"]) {
        const { systemPrompt } = await agentRegistry.get(name);
        const normalizedPrompt = systemPrompt.replaceAll(/\s+/g, " ");
        assertStringIncludes(normalizedPrompt, "Who Runs Full Validation");
        assertStringIncludes(normalizedPrompt, "RunWield follows the Project setting");
        assertStringIncludes(
            normalizedPrompt,
            "Outside a managed workflow, run the Project's full validation command yourself",
        );
        assertStringIncludes(normalizedPrompt, "or skips Mechanical Validation");
        assertStringIncludes(normalizedPrompt, "Report the commands you ran and their results");
        assertEquals(normalizedPrompt.includes("Run the full command, not just a check"), false);
    }
});

test("engineering prompts require three results for a check", async () => {
    for (const name of ["engineer", "plan-engineer", "frontend-engineer"]) {
        const { systemPrompt } = await agentRegistry.get(name);
        const normalizedPrompt = systemPrompt.replaceAll(/\s+/g, " ");
        assertStringIncludes(normalizedPrompt, "An Empty Answer Is Not a Negative Answer");
        assertStringIncludes(normalizedPrompt, "could not tell");
    }
});

const QUICK_FIX_FRAGMENTS = [
    "user-authority",
    "working-tree-safety",
    "engineering-practice",
    "bounded-request",
] as const;

const PLAN_EXECUTION_FRAGMENTS = [
    "user-authority",
    "working-tree-safety",
    "engineering-practice",
    "plan-execution",
] as const;

/** The two personas an approved Plan can activate. */
const PLAN_EXECUTION_PERSONAS: readonly string[] = ["plan-engineer", "frontend-engineer"];

/** Personas that compose shared practice, and the fragments each one claims. */
const SHARED_PRACTICE_CONSUMERS: ReadonlyArray<[string, readonly string[]]> = [
    ["engineer", QUICK_FIX_FRAGMENTS],
    ["plan-engineer", PLAN_EXECUTION_FRAGMENTS],
    ["frontend-engineer", PLAN_EXECUTION_FRAGMENTS],
];

/** Every persona that can run git or delete files, including the non-engineering one. */
const WORKING_TREE_CONSUMERS: readonly string[] = ["engineer", "plan-engineer", "frontend-engineer", "operator"];

const PLANNING_DOC_FRAGMENTS = [
    "user-authority",
    "show-the-work",
    "work-record-retrieval",
    "conversational-turns",
] as const;

/** The two personas that write planning documents and share their structural vocabulary. */
const PLANNING_DOC_AUTHORS: readonly string[] = ["planner", "architect"];

/** Planning personas that compose the explanation practice on top of user authority. */
const PLANNING_PRACTICE_CONSUMERS: ReadonlyArray<[string, readonly string[]]> = [
    [
        "planner",
        [
            ...PLANNING_DOC_FRAGMENTS,
            "plain-language-dialogue",
            "architecture-vocabulary",
            "domain-design",
            "planning-pending-changes",
            "saved-plan-orientation",
        ],
    ],
    [
        "architect",
        [
            ...PLANNING_DOC_FRAGMENTS,
            "plain-language-dialogue",
            "architecture-vocabulary",
            "domain-design",
            "planning-pending-changes",
            "saved-plan-orientation",
        ],
    ],
    ["ideator", [...PLANNING_DOC_FRAGMENTS]],
];

/** Every top-level persona that reads project history. Recorder writes the records and keeps its own broader rules. */
const WORK_RECORD_CONSUMERS: readonly string[] = [
    "guide",
    "planner",
    "architect",
    "ideator",
    "engineer",
    "plan-engineer",
    "frontend-engineer",
];

const USER_AUTHORITY_MARKER = "After one concern, the discussion is complete. The user decides. Continue the work.";
const PLAN_EDIT_DEFAULT_MARKER = "Never initiate or make an unrequested Plan edit";
const PLAN_EDIT_USER_OVERRIDE_MARKER = "If the user explicitly asks you to revise the active Plan";
const SHOW_THE_WORK_MARKER = "Explain the work the way you would at a whiteboard with a coworker";
const WORKING_TREE_MARKER = "`git stash` is the last resort when you genuinely cannot proceed";
const RUNWIELD_DELIVERY_MARKER = "RunWield handles delivery after validation";
const WORK_RECORD_MARKER = "do not call it ritualistically on every turn";
const CONVERSATIONAL_TURNS_MARKER = "Never end on a promise or on a statement the user has nothing to answer";

interface ProjectAgentFile {
    path: string;
    contents: string;
}

/**
 * Write agent definitions into a throwaway project root and load one from it.
 * The real loader walks the real filesystem — only the repository under it is faked.
 */
async function withProjectAgents<T>(
    files: readonly ProjectAgentFile[],
    run: (projectRoot: string) => Promise<T>,
): Promise<T> {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-shared-practice-"));
    try {
        for (const file of files) {
            const target = join(projectRoot, ".wld", "agents", file.path);
            await fsMkdir(join(target, ".."), { recursive: true });
            await fsWriteFile(target, file.contents);
        }
        return await run(projectRoot);
    } finally {
        await fsRm(projectRoot, { recursive: true });
    }
}

function agentFile(name: string, frontMatter: string, body: string): ProjectAgentFile {
    return { path: `${name}.md`, contents: `---\nname: ${name}\n${frontMatter}---\n\n${body}\n` };
}

function fragmentFile(name: string, body: string): ProjectAgentFile {
    return { path: join("shared-practice", `${name}.md`), contents: `---\nname: ${name}\n---\n\n${body}\n` };
}

test("shared practice fragments are appended after the agent's own prompt body", async () => {
    const def = await withProjectAgents(
        [
            agentFile("temp-agent", "sharedPractice:\n    - house-rules\n", "## Process\n\nDo the process."),
            fragmentFile("house-rules", "## House Rules\n\nNever skip the rules."),
        ],
        (projectRoot) => agentRegistry.get("temp-agent", projectRoot),
    );

    const processIndex = def.systemPrompt.indexOf("Do the process.");
    const rulesIndex = def.systemPrompt.indexOf("Never skip the rules.");
    assertEquals(processIndex >= 0, true);
    assertEquals(rulesIndex > processIndex, true);
});

test("fragments compose in declaration order and dedupe repeats", async () => {
    const def = await withProjectAgents(
        [
            agentFile(
                "temp-agent",
                "sharedPractice:\n    - first-fragment\n    - second-fragment\n    - first-fragment\n",
                "## Process\n\nBody.",
            ),
            fragmentFile("first-fragment", "FIRST_MARKER"),
            fragmentFile("second-fragment", "SECOND_MARKER"),
        ],
        (projectRoot) => agentRegistry.get("temp-agent", projectRoot),
    );

    assertEquals(def.systemPrompt.match(/FIRST_MARKER/g)?.length, 1);
    assertEquals(def.systemPrompt.indexOf("SECOND_MARKER") > def.systemPrompt.indexOf("FIRST_MARKER"), true);
});

test("a project fragment overrides the bundled fragment of the same name", async () => {
    const def = await withProjectAgents(
        [
            agentFile("temp-agent", "sharedPractice:\n    - engineering-practice\n", "## Process\n\nBody."),
            fragmentFile("engineering-practice", "PROJECT_OVERRIDE_MARKER"),
        ],
        (projectRoot) => agentRegistry.get("temp-agent", projectRoot),
    );

    assertStringIncludes(def.systemPrompt, "PROJECT_OVERRIDE_MARKER");
    assertEquals(def.systemPrompt.includes("The Zero-Trust Implementation Protocol"), false);
});

test("an agent that declares no shared practice composes nothing extra", async () => {
    const def = await withProjectAgents(
        [agentFile("temp-agent", "", "## Process\n\nBody."), fragmentFile("engineering-practice", "SHOULD_NOT_APPEAR")],
        (projectRoot) => agentRegistry.get("temp-agent", projectRoot),
    );

    assertEquals(def.systemPrompt.includes("SHOULD_NOT_APPEAR"), false);
});

test("a missing fragment fails loudly and names the paths it checked", async () => {
    const error = await withProjectAgents(
        [agentFile("temp-agent", "sharedPractice:\n    - no-such-fragment\n", "## Process\n\nBody.")],
        (projectRoot) =>
            assertRejects(
                () => agentRegistry.get("temp-agent", projectRoot),
                Error,
                'Could not find shared practice fragment "no-such-fragment"',
            ),
    );

    assertStringIncludes(error.message, join("shared-practice", "no-such-fragment.md"));
});

test("a non-list sharedPractice field is rejected rather than silently ignored", async () => {
    await withProjectAgents(
        [agentFile("temp-agent", "sharedPractice: engineering-practice\n", "## Process\n\nBody.")],
        (projectRoot) =>
            assertRejects(() => agentRegistry.get("temp-agent", projectRoot), Error, "non-list sharedPractice field"),
    );
});

test("shared practice fragments are never offered as agents", async () => {
    const names = await agentRegistry.listNames();
    assertEquals(names.includes("engineering-practice"), false);
    assertEquals(names.includes("plan-execution"), false);
    assertEquals(names.includes("user-authority"), false);
    assertEquals(names.includes("shared-practice"), false);
});

test("every coding persona composes the engineering practice it declares", async () => {
    for (const [agentName] of SHARED_PRACTICE_CONSUMERS) {
        const def = await agentRegistry.get(agentName);
        assertStringIncludes(def.systemPrompt, "The Zero-Trust Implementation Protocol");
        assertStringIncludes(def.systemPrompt, "When Verification Fails, Act");
        assertStringIncludes(def.systemPrompt.replaceAll(/\s+/g, " "), RUNWIELD_DELIVERY_MARKER);
    }
});

test("only the Plan executors are told what to do with requests outside the Plan", async () => {
    // Engineer has no Plan to be outside of, so the boundary rule would be a
    // contradiction in its prompt rather than a missing rule.
    for (const agentName of PLAN_EXECUTION_PERSONAS) {
        const def = await agentRegistry.get(agentName);
        assertStringIncludes(def.systemPrompt, "Requests that are not the Plan");
    }
    const engineer = await agentRegistry.get("engineer");
    assertEquals(engineer.systemPrompt.includes("Requests that are not the Plan"), false);
});

test("every bundled top-level agent receives the user-authority policy", async () => {
    for (const agentName of await agentRegistry.listNames()) {
        const def = await agentRegistry.get(agentName);
        assertStringIncludes(def.systemPrompt, USER_AUTHORITY_MARKER, `${agentName} is missing user authority`);
    }
});

test("Plan executors keep a strict no-self-edit boundary while explicit user authority wins", async () => {
    for (const agentName of PLAN_EXECUTION_PERSONAS) {
        const { systemPrompt } = await agentRegistry.get(agentName);
        const normalizedPrompt = systemPrompt.replaceAll(/\s+/g, " ");
        const defaultIndex = normalizedPrompt.indexOf(PLAN_EDIT_DEFAULT_MARKER);
        const overrideIndex = normalizedPrompt.indexOf(PLAN_EDIT_USER_OVERRIDE_MARKER);

        assertEquals(defaultIndex >= 0, true, `${agentName} lost the strict unrequested Plan-edit boundary`);
        assertEquals(
            overrideIndex > defaultIndex,
            true,
            `${agentName} does not resolve the boundary for user authority`,
        );
        assertStringIncludes(
            normalizedPrompt,
            "Do not send the user to Planner, repeat the boundary, or call the request a blocker",
        );
        assertStringIncludes(
            normalizedPrompt,
            "call `task_completed` only when its revised requirements are actually complete",
        );
    }
});

test("every persona that can run git is told not to destroy pending changes", async () => {
    // Operator is not an engineering persona and does not compose engineering-practice,
    // but its prompt lists git operations — the rule has to reach it by its own claim.
    for (const agentName of WORKING_TREE_CONSUMERS) {
        const { systemPrompt } = await agentRegistry.get(agentName);
        assertStringIncludes(systemPrompt, WORKING_TREE_MARKER, `${agentName} may destroy uncommitted work`);
    }
});

test("planning personas receive the show-the-work practice", async () => {
    for (const [agentName] of PLANNING_PRACTICE_CONSUMERS) {
        const def = await agentRegistry.get(agentName);
        assertStringIncludes(def.systemPrompt, SHOW_THE_WORK_MARKER, `${agentName} is missing show-the-work`);
    }
});

test("CORE-PLAN-RESUME-1: Planner and Architect orient the user before editing a saved Plan", async () => {
    for (const agentName of PLANNING_DOC_AUTHORS) {
        const { systemPrompt } = await agentRegistry.get(agentName);
        assertStringIncludes(
            systemPrompt,
            "Do not call `write_plan` or edit any Plan until the user answers.",
            `${agentName} is missing saved-plan-orientation`,
        );
    }
});

/** Plan Review recognizes an alert only when its marker is alone on the quoted line. */
const MARKER_ONLY_CALLOUT = /^> \[!(WARNING|NOTE|TIP)\]$/m;

test("the Planner writes point-first Plans with optional callouts and exact steps", async () => {
    const { systemPrompt } = await agentRegistry.get("planner");
    const normalized = systemPrompt.replaceAll(/\s+/g, " ");
    assertStringIncludes(normalized, "Open with the main point");
    assertStringIncludes(normalized, "Remove repetition, but never a requirement.");
    assertStringIncludes(normalized, "Keep Implementation Steps and the Verification Plan exact.");
    assertStringIncludes(normalized, "Callouts are optional.");
    assertMatch(systemPrompt, MARKER_ONLY_CALLOUT);
});

test("the Plan format keeps its sections and shows callout syntax Plan Review renders", async () => {
    const format = await fsReadFile(join(BUNDLED_AGENT_DEFS, "document-formats", "planner-plan-format.md"), "utf8");
    for (const heading of [
        "Context",
        "Objective",
        "Approach",
        "Expected Change Surface",
        "Reuse Opportunities",
        "Implementation Steps",
        "Approval Confirmation",
        "Verification Plan",
        "Edge Cases & Considerations",
    ]) {
        assertStringIncludes(format, `\n## ${heading}\n`);
    }
    assertMatch(format, MARKER_ONLY_CALLOUT);
    assertStringIncludes(
        format,
        "Include this optional section only when proposing `supersedes` Work Record IDs. Omit it completely",
    );
    const approvalIndex = format.indexOf("\n## Approval Confirmation\n");
    const changeSurfaceIndex = format.indexOf("\n## Expected Change Surface\n");
    assertEquals(approvalIndex !== -1 && approvalIndex < changeSurfaceIndex, true);
});

test("conversational planning personas end each turn with a question or finished work", async () => {
    for (const [agentName] of PLANNING_PRACTICE_CONSUMERS) {
        const { systemPrompt } = await agentRegistry.get(agentName);
        const normalized = systemPrompt.replaceAll(/\s+/g, " ");
        assertStringIncludes(normalized, CONVERSATIONAL_TURNS_MARKER, `${agentName} is missing conversational-turns`);
    }
});

test("history-reading personas share one Work Record retrieval practice", async () => {
    for (const agentName of WORK_RECORD_CONSUMERS) {
        const { systemPrompt } = await agentRegistry.get(agentName);
        const normalized = systemPrompt.replaceAll(/\s+/g, " ");
        assertStringIncludes(normalized, WORK_RECORD_MARKER, `${agentName} is missing work-record-retrieval`);
    }

    const repairEngineer = await agentRegistry.isolated.load(agentRegistry.ids.isolated.REVIEWER_FEEDBACK_ENGINEER);
    assertStringIncludes(
        repairEngineer.systemPrompt.replaceAll(/\s+/g, " "),
        WORK_RECORD_MARKER,
        "reviewer-feedback-engineer is missing work-record-retrieval",
    );

    // Recorder generates Work Records, so it keeps its own broader access rules.
    const recorder = await agentRegistry.get("recorder");
    assertEquals(recorder.systemPrompt.replaceAll(/\s+/g, " ").includes(WORK_RECORD_MARKER), false);
    assertStringIncludes(recorder.systemPrompt, "broad access for generation/maintenance context");
});

test("planning personas reference an available PRD format without embedding it", async () => {
    const format = await fsReadFile(join(BUNDLED_AGENT_DEFS, "document-formats", "PRD-FORMAT.md"), "utf8");
    assertStringIncludes(format, "A PRD defines what users need, why it matters, and how success will be judged.");
    for (const agentName of ["ideator", "planner", "architect"]) {
        const { systemPrompt } = await agentRegistry.get(agentName);
        assertStringIncludes(systemPrompt, "/document-formats/PRD-FORMAT.md");
        assertStringIncludes(
            systemPrompt.replaceAll(/\s+/g, " "),
            "Before writing, revising, or deriving an Epic or Plan from a PRD, read",
        );
        assertEquals(
            systemPrompt.includes("A PRD defines what users need, why it matters, and how success will be judged."),
            false,
        );
    }
});

test("Plan and Epic authors share one architecture vocabulary", async () => {
    // Planner and Architect defined these terms separately until `Port` drifted
    // apart; one fragment is what keeps the two documents speaking the same language.
    for (const agentName of PLANNING_DOC_AUTHORS) {
        const { systemPrompt } = await agentRegistry.get(agentName);
        const normalized = systemPrompt.replaceAll(/\s+/g, " ");
        for (const term of [
            "Module",
            "Interface",
            "Seam",
            "Port",
            "Owner / source of truth",
            "Invariant",
            "Projection",
        ]) {
            assertStringIncludes(normalized, `**${term}**`, `${agentName} is missing the ${term} definition`);
        }
        assertStringIncludes(
            normalized,
            "dependency injection is not a reason to substitute an owned invariant",
            `${agentName} lost the stronger Port wording`,
        );
        assertStringIncludes(
            normalized,
            "Expand acronyms on first use",
            `${agentName} is missing plain-language-dialogue`,
        );
    }
});

test("the Slicer receives the show-the-work practice through the subagent registry", async () => {
    // Slicer is a workflow-only subagent, so it never appears in the agent listing.
    // It shapes the child Plans a person reads, so the practice must reach it too.
    const slicer = await agentRegistry.isolated.load(agentRegistry.ids.isolated.SLICER);

    assertStringIncludes(slicer.systemPrompt, SHOW_THE_WORK_MARKER);
});

test("engineering prompts require fixing root causes instead of symptoms", async () => {
    for (const name of ["engineer", "plan-engineer", "frontend-engineer"]) {
        const { systemPrompt } = await agentRegistry.get(name);
        const normalizedPrompt = systemPrompt.replaceAll(/\s+/g, " ");
        assertStringIncludes(normalizedPrompt, "Fix the root cause, not the symptom.");
        assertStringIncludes(normalizedPrompt, "Fix the upstream owner when the invariant belongs there");
        assertStringIncludes(normalizedPrompt, "Finding the failing line is not the end of diagnosis");
    }
    const repairEngineer = await agentRegistry.isolated.load(agentRegistry.ids.isolated.REVIEWER_FEEDBACK_ENGINEER);
    const normalizedRepair = repairEngineer.systemPrompt.replaceAll(/\s+/g, " ");
    assertStringIncludes(normalizedRepair, "Fix the root cause, not the symptom.");
    assertStringIncludes(normalizedRepair, "Fix the upstream owner when the invariant belongs there");
});

test("quick fix Engineer receives the bounded-request contract", async () => {
    const { systemPrompt } = await agentRegistry.get("engineer");
    const normalizedPrompt = systemPrompt.replaceAll(/\s+/g, " ");
    assertStringIncludes(systemPrompt, "Quick Fix Checklist");
    assertStringIncludes(normalizedPrompt, "When to Act Directly vs. Pause Before Editing");
    assertStringIncludes(normalizedPrompt, "Inspect the relevant code first — and for bugs, diagnose the root cause");
    assertStringIncludes(normalizedPrompt, "present: (1) root cause vs. symptom");
    assertEquals(normalizedPrompt.includes("proceed without asking for confirmation"), false);
    assertStringIncludes(
        normalizedPrompt,
        "Multi-step design, architectural decisions, and open-ended exploration belong to the Planner",
    );
    assertStringIncludes(
        normalizedPrompt,
        "Multiple sequential `task_completed` calls in one QUICK_FIX session are normal",
    );
    assertStringIncludes(normalizedPrompt, "Finishing vs. Staying Interactive");
    assertStringIncludes(normalizedPrompt, "Exploratory Artifacts");
    assertStringIncludes(normalizedPrompt, "noRepoChanges: true");
    for (const name of ["plan-engineer", "frontend-engineer"]) {
        const other = await agentRegistry.get(name);
        assertEquals(other.systemPrompt.includes("When to Act Directly vs. Pause Before Editing"), false);
        assertEquals(other.systemPrompt.includes("Finishing vs. Staying Interactive"), false);
        assertEquals(other.systemPrompt.includes("Exploratory Artifacts"), false);
        assertEquals(other.systemPrompt.includes("noRepoChanges: true"), false);
    }
});

test("plan execution personas receive validation continuation and pair ceremony", async () => {
    for (const agentName of PLAN_EXECUTION_PERSONAS) {
        const { systemPrompt } = await agentRegistry.get(agentName);
        assertStringIncludes(systemPrompt, "A Validation Continuation");
        assertStringIncludes(systemPrompt, "one bullet per feedback item");
    }
});

test("plan execution personas can run a Pair checkpoint", async () => {
    for (const agentName of PLAN_EXECUTION_PERSONAS) {
        const { systemPrompt } = await agentRegistry.get(agentName);
        assertStringIncludes(systemPrompt, "Runtime Collaboration Style");
        assertStringIncludes(systemPrompt, "`pair_checkpoint` is supplied");
        // Reporting ends the turn; authority comes only from a later user turn.
        assertStringIncludes(systemPrompt, "action `report`");
        assertStringIncludes(systemPrompt, "action `resolve`");
        assertStringIncludes(systemPrompt, "later user turn");
        const compactPrompt = systemPrompt.replace(/\s+/g, " ");
        assertStringIncludes(compactPrompt, "In every Plan execution style");
        assertStringIncludes(compactPrompt, "Use `record_plan_deviation` first");
        assertStringIncludes(compactPrompt, "Never create a Plan Deviation by editing the Plan file directly");
    }
});

test("the shared pair ceremony stays medium-neutral", async () => {
    // The browser-specific half belongs to Frontend Engineer's own contract; if it
    // leaks into the shared fragment, Engineer is told to inspect a browser it has
    // no dev server for.
    const shared = await fsReadFile(join(SHARED_PRACTICE_DIR, "plan-execution.md"), "utf8");

    for (const browserTerm of ["headed browser", "viewport", "dev server", "route", "screenshot"]) {
        assertEquals(
            new RegExp(`\\b${browserTerm}s?\\b`, "i").test(shared),
            false,
            `shared plan-execution fragment must stay medium-neutral, found: ${browserTerm}`,
        );
    }
});

test("Planner and Architect use pending work as evidence without dirty-file warnings", async () => {
    for (const name of ["planner", "architect"]) {
        const { systemPrompt } = await agentRegistry.get(name);
        for (const text of [
            "Inspect staged, unstaged, and relevant untracked changes",
            "Use task-relevant changes as evidence",
            "Silently ignore unrelated changes",
            "Preserve all existing work",
            "A dirty checkout alone is neither a blocker nor a risk",
        ])
            assertStringIncludes(systemPrompt, text);
    }
});

test("Planner keeps descriptive names stable when child order changes", async () => {
    const { systemPrompt } = await agentRegistry.get("planner");
    const prompt = systemPrompt.replaceAll(/\s+/g, " ");
    assertStringIncludes(prompt, "descriptive Plan filenames without ordinal prefixes");
    assertStringIncludes(prompt, "`settings.order`, not filenames");
    assertStringIncludes(prompt, "Keep existing numbered filenames and references stable");
    assertEquals(prompt.includes("re-number the other plans"), false);
});

test("Planner includes Proofs of Concept, Reconsider If, Decision Priorities, proactive exploration, and wld-question guidance", async () => {
    const { systemPrompt } = await agentRegistry.get("planner");
    const prompt = systemPrompt.replaceAll(/\s+/g, " ");
    assertStringIncludes(prompt, "## Proofs of Concept");
    assertStringIncludes(prompt, 'delegate_agent` with `mode: "write"');
    assertStringIncludes(prompt, "Scoped Proofs of Concept delegated under _Proofs of Concept_");
    assertStringIncludes(prompt, "### Reconsider If");
    assertStringIncludes(prompt, "### Decision Priorities");
    assertStringIncludes(prompt, "background: true");
    assertStringIncludes(prompt, "keep write Proofs of Concept user-authorized");
    assertStringIncludes(prompt, "```wld-question");
    assertStringIncludes(
        prompt,
        "keep consequential, divergent decisions in chat conversation before drafting the Plan",
    );
    assertStringIncludes(prompt, "yes_no");
    assertStringIncludes(prompt, "multiple_choice");
});

test("Plan executors receive Reconsider If and Decision Priorities rules from plan-execution", async () => {
    for (const agentName of PLAN_EXECUTION_PERSONAS) {
        const { systemPrompt } = await agentRegistry.get(agentName);
        const prompt = systemPrompt.replaceAll(/\s+/g, " ");
        assertStringIncludes(prompt, "**Reconsider If** trigger");
        assertStringIncludes(prompt, "never call `task_completed`");
        assertStringIncludes(prompt, "record_plan_deviation");
        assertStringIncludes(prompt, "**Decision Priorities**");
    }
});

test("Plan format includes Reconsider If, Decision Priorities, and wld-question guidance", async () => {
    const format = await fsReadFile(join(BUNDLED_AGENT_DEFS, "document-formats", "planner-plan-format.md"), "utf8");
    assertStringIncludes(format, "### Reconsider If");
    assertStringIncludes(format, "### Decision Priorities");
    assertStringIncludes(format, "```wld-question");
    const approachIndex = format.indexOf("\n## Approach\n");
    const edgeCasesIndex = format.indexOf("\n## Edge Cases & Considerations\n");
    const surfaceIndex = format.indexOf("\n## Expected Change Surface\n");
    assertEquals(approachIndex >= 0 && edgeCasesIndex > approachIndex && surfaceIndex > edgeCasesIndex, true);
});
