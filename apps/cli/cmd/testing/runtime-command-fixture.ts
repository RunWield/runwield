import { delimiter } from "node:path";
import process from "node:process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { getCwd, getHomeDir } from "@runwield/resources/home";
import { mkdir as fsMkdir, realpath as fsRealpath, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { env } from "node:process";
import { fauxAssistantMessage, type FauxResponseFactory, fauxText, type Provider } from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import type { AuthInteraction, OAuthCredential } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { join } from "node:path";
import { __resetSettingsForTests, ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY } from "@runwield/pi-ai/settings";
import { getModelRuntime } from "@runwield/pi-ai/models";
import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";
import { configureFixtureIdentity, git } from "../../../../test-support/git-test-fixture.ts";
import { writeUpdateCheckCache } from "@runwield/resources/update-check";
import { initRunWieldTheme } from "@runwield/terminal-theme";
import {
    assertWorkflowBinaryCallsSupported,
    writeWorkflowBinaryFixtures,
} from "../../../../test-support/workflow-binary-fixtures.ts";

export interface RuntimeCommandFixture {
    alternateRoot: string;
    homeDir: string;
    projectRoot: string;
    settingsPath: string;
    setModelMessages(messages: RuntimeModelMessage[]): void;
    setModelResponse(text: string): void;
    setModelResponseFactory(response: FauxResponseFactory): void;
    setModelResponseFactories(responses: FauxResponseFactory[]): void;
}

export async function createRuntimeCommandLinkedWorktree(primaryRoot: string, linkedRoot: string): Promise<void> {
    await git(primaryRoot, ["init", "-b", "main"]);
    await configureFixtureIdentity(primaryRoot);
    await fsWriteFile(join(primaryRoot, "README.md"), "# Fixture\n");
    await git(primaryRoot, ["add", "README.md"]);
    await git(primaryRoot, ["commit", "-m", "fixture base"]);
    await git(primaryRoot, ["worktree", "add", "-b", "fixture-linked", linkedRoot]);
}

export type RuntimeModelMessage = ReturnType<typeof fauxAssistantMessage>;

export type RuntimeCommandFixtureProviderState = "default" | "none" | "provider-no-model";

export interface RuntimeCommandFixtureOptions {
    /**
     * Fixture model configuration:
     * - "default": configured provider + model with a selected default (onboarding bypasses).
     * - "none": no configured providers, no selected default (welcome login prompt opens).
     * - "provider-no-model": configured provider + model, no selected default (model selector opens).
     */
    providerState?: RuntimeCommandFixtureProviderState;
    /** Leave the first-run Tutorial offer pending only in tests that drive it. */
    offerTutorial?: boolean;
    githubUnavailable?: boolean;
    /** Use the Cymbal binary on PATH for CLI contract tests. */
    useRealCymbal?: boolean;
    reasoning?: boolean;
    contextWindow?: number;
    additionalModels?: RuntimeCommandFixtureModel[];
    /**
     * Fake model streaming rate. The default 0 streams every delta in one microtask chain, so nothing else runs
     * until the reply ends. A positive rate waits one timer task per delta, as a network stream does. Tests that
     * send ACP requests while a reply streams need a positive rate, because the ACP SDK dispatches each incoming
     * message in its own event-loop task.
     */
    tokensPerSecond?: number;
}

export interface RuntimeCommandFixtureModel {
    id: string;
    name: string;
    reasoning?: boolean;
    contextWindow?: number;
}

const TEST_PROVIDER = "runtime-command-fixture";
const TEST_MODEL = "fixture-model";
const TEST_API = "runtime-command-faux";

/**
 * The scripted OAuth boundary. Only the provider's login behavior is faked;
 * everything around it — the real registry, real `/login` orchestration, real
 * `AuthInteraction` prompt callbacks, and the real credential store — runs for
 * real against the fixture `HOME`.
 */
export interface ScriptedOAuthOutcome {
    kind: "success" | "cancel" | "failure";
    error?: string;
}

export interface ScriptedOAuthProviderHandle {
    providerId: string;
    providerName: string;
    /** Script the next login attempt's outcome. */
    setOutcome(outcome: ScriptedOAuthOutcome): void;
    /** Remove the provider from the process-wide runtime. */
    unregister(): Promise<void>;
}

export const SCRIPTED_OAUTH_PROVIDER_ID = "scripted-oauth-provider";
export const SCRIPTED_OAUTH_PROVIDER_NAME = "Aardvark Fixture OAuth";
export const SCRIPTED_OAUTH_MODEL = "scripted-oauth-model";
const SCRIPTED_OAUTH_API = "runtime-scripted-oauth";

/**
 * Register a fixture OAuth provider on the real `ModelRuntime`. The provider's
 * `auth.oauth.login(interaction)` is scripted by the test:
 * - success: notifies an `auth_url`, exercises the real `prompt` callback, and
 *   returns an OAuth credential that the real credential store persists.
 * - cancel: throws `Error("Login cancelled")`; nothing is persisted.
 * - failure: throws a scripted error; nothing is persisted.
 *
 * The name sorts first in the OAuth provider list so a bare Enter at the real
 * provider prompt selects this provider, never a real builtin OAuth provider.
 */
const activeScriptedOAuthProviders = new Set<ScriptedOAuthProviderHandle>();

export async function registerScriptedOAuthProvider(): Promise<ScriptedOAuthProviderHandle> {
    let outcome: ScriptedOAuthOutcome = { kind: "success" };
    const provider: Provider = createProvider({
        id: SCRIPTED_OAUTH_PROVIDER_ID,
        name: SCRIPTED_OAUTH_PROVIDER_NAME,
        auth: {
            oauth: {
                name: "Aardvark Fixture OAuth",
                login: async (interaction: AuthInteraction): Promise<OAuthCredential> => {
                    const current = outcome;
                    if (current.kind === "cancel") throw new Error("Login cancelled");
                    if (current.kind === "failure") {
                        throw new Error(current.error || "Scripted OAuth failure");
                    }
                    interaction.notify({
                        type: "auth_url",
                        url: "https://fixture.example/authorize",
                        instructions: "Open the fixture URL to approve.",
                    });
                    await interaction.prompt({ type: "text", message: "Paste the redirect URL" });
                    return {
                        type: "oauth",
                        refresh: "fixture-oauth-refresh",
                        access: "fixture-oauth-access",
                        expires: Date.now() + 3_600_000,
                        scope: "fixture",
                    };
                },
                refresh: (credential: OAuthCredential): Promise<OAuthCredential> => Promise.resolve(credential),
                toAuth: () => Promise.resolve({ apiKey: "fixture-oauth-access" }),
            },
        },
        models: [
            {
                id: SCRIPTED_OAUTH_MODEL,
                name: "Scripted OAuth Model",
                api: SCRIPTED_OAUTH_API,
                provider: SCRIPTED_OAUTH_PROVIDER_ID,
                baseUrl: "http://127.0.0.1:0",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 4096,
            },
        ],
        api: {
            stream: () => {
                throw new Error("Scripted OAuth provider does not serve model turns.");
            },
            streamSimple: () => {
                throw new Error("Scripted OAuth provider does not serve model turns.");
            },
        },
    });

    const runtime = await getModelRuntime();
    runtime.registerNativeProvider(provider);

    const handle: ScriptedOAuthProviderHandle = {
        providerId: SCRIPTED_OAUTH_PROVIDER_ID,
        providerName: SCRIPTED_OAUTH_PROVIDER_NAME,
        setOutcome(next) {
            outcome = next;
        },
        unregister() {
            runtime.unregisterProvider(SCRIPTED_OAUTH_PROVIDER_ID);
            activeScriptedOAuthProviders.delete(handle);
            return Promise.resolve();
        },
    };
    activeScriptedOAuthProviders.add(handle);
    return handle;
}

async function unregisterScriptedOAuthProviders(): Promise<void> {
    await Promise.all(Array.from(activeScriptedOAuthProviders, (provider) => provider.unregister()));
}

export async function withRuntimeCommandFixture<T>(
    prefix: string,
    run: (fixture: RuntimeCommandFixture) => Promise<T>,
    options: RuntimeCommandFixtureOptions = {},
): Promise<T> {
    const providerState = options.providerState || "default";
    const configuredModels = [
        {
            id: TEST_MODEL,
            name: "Runtime Command Fixture Model",
            reasoning: options.reasoning === true,
            contextWindow: options.contextWindow,
        },
        ...(options.additionalModels || []),
    ];
    return await withProcessGlobalTestLock(async () => {
        await unregisterScriptedOAuthProviders();
        const hadHome = Object.hasOwn(env, "HOME");
        const previousHome = getHomeDir();
        const previousSandboxHome = env.WLD_TEST_SANDBOX_HOME;
        const previousMnemotecaDbPath = env.MNEMOTECA_DB_PATH;
        const previousPath = env.PATH;
        const previousCwd = getCwd();
        const previousExitCode = process.exitCode;
        const fixtureRoot = await fsRealpath(
            await mkdtemp(join(tmpdir(), process.platform === "win32" ? "cmd-" : prefix)),
        );
        const homeDir = join(fixtureRoot, "home");
        const projectRoot = join(fixtureRoot, "project");
        const alternateRoot = join(fixtureRoot, "alternate-project");
        const runwieldDir = join(homeDir, ".wld");
        const settingsPath = join(runwieldDir, "settings.json");
        const fixtureBinDir = await writeWorkflowBinaryFixtures(fixtureRoot, {
            githubUnavailable: options.githubUnavailable,
            useRealCymbal: options.useRealCymbal,
        });
        await Promise.all([
            fsMkdir(runwieldDir, { recursive: true }),
            fsMkdir(projectRoot, { recursive: true }),
            fsMkdir(alternateRoot, { recursive: true }),
        ]);
        if (providerState !== "none") {
            await fsWriteFile(
                join(runwieldDir, "models.json"),
                JSON.stringify({
                    providers: {
                        [TEST_PROVIDER]: {
                            name: "Runtime Command Fixture Provider",
                            baseUrl: "http://127.0.0.1:0",
                            apiKey: "fixture-key",
                            api: TEST_API,
                            models: configuredModels.map((model) => ({
                                id: model.id,
                                name: model.name,
                                api: TEST_API,
                                reasoning: model.reasoning === true,
                                input: ["text", "image"],
                                contextWindow: model.contextWindow ?? 128000,
                                maxTokens: 4096,
                            })),
                        },
                    },
                }),
            );
        } else {
            await fsWriteFile(join(runwieldDir, "models.json"), JSON.stringify({ providers: {} }));
        }
        if (providerState === "none") {
            await fsWriteFile(join(runwieldDir, "auth.json"), JSON.stringify({}));
        } else {
            await fsWriteFile(
                join(runwieldDir, "auth.json"),
                JSON.stringify({ [TEST_PROVIDER]: { type: "api_key", key: "fixture-key" } }),
            );
        }
        if (providerState === "default") {
            await fsWriteFile(
                settingsPath,
                JSON.stringify({
                    defaultProvider: TEST_PROVIDER,
                    defaultModel: TEST_MODEL,
                    notifications: { enabled: false },
                    [ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY]: options.offerTutorial !== true,
                }),
            );
        } else {
            await fsWriteFile(
                settingsPath,
                JSON.stringify({
                    notifications: { enabled: false },
                    [ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY]: options.offerTutorial !== true,
                }),
            );
        }
        const canonicalProjectRoot = await fsRealpath(projectRoot);
        const canonicalAlternateRoot = await fsRealpath(alternateRoot);
        const fauxProvider = registerFauxProvider({
            api: TEST_API,
            provider: TEST_PROVIDER,
            // Preserve every streamed delta without simulating network latency.
            tokensPerSecond: options.tokensPerSecond ?? 0,
            models: configuredModels.map((model) => ({ ...model, input: ["text", "image"] })),
        });

        try {
            env.HOME = homeDir;
            env.WLD_TEST_SANDBOX_HOME = homeDir;
            env.MNEMOTECA_DB_PATH = join(fixtureRoot, "mnemoteca.db");
            env.PATH = `${fixtureBinDir}${delimiter}${previousPath || ""}`;
            process.chdir(canonicalAlternateRoot);
            process.exitCode = 0;
            __resetSettingsForTests();
            initRunWieldTheme();
            // Keep TUI release checks offline and prevent delayed writes across fixture HOME changes.
            await writeUpdateCheckCache({ latestVersion: "v0.0.0", checkedAt: Date.now() });
            return await run({
                alternateRoot: canonicalAlternateRoot,
                homeDir,
                projectRoot: canonicalProjectRoot,
                settingsPath,
                setModelMessages: (messages) => {
                    fauxProvider.setResponses(messages.map((message) => () => message));
                },
                setModelResponse: (response) => {
                    fauxProvider.setResponses([() => fauxAssistantMessage(fauxText(response))]);
                },
                setModelResponseFactory: (response) => {
                    fauxProvider.setResponses([response]);
                },
                setModelResponseFactories: (responses) => {
                    fauxProvider.setResponses(responses);
                },
            });
        } finally {
            await unregisterScriptedOAuthProviders();
            fauxProvider.unregister?.();
            initRunWieldTheme();
            __resetSettingsForTests();
            process.chdir(previousCwd);
            if (!hadHome) delete env.HOME;
            else env.HOME = previousHome;
            if (previousSandboxHome === undefined) delete env.WLD_TEST_SANDBOX_HOME;
            else env.WLD_TEST_SANDBOX_HOME = previousSandboxHome;
            if (previousMnemotecaDbPath === undefined) delete env.MNEMOTECA_DB_PATH;
            else env.MNEMOTECA_DB_PATH = previousMnemotecaDbPath;
            if (previousPath === undefined) delete env.PATH;
            else env.PATH = previousPath;
            process.exitCode = previousExitCode;
            try {
                await assertWorkflowBinaryCallsSupported(fixtureRoot);
            } finally {
                await fsRm(fixtureRoot, { recursive: true }).catch(() => {});
            }
        }
    });
}
