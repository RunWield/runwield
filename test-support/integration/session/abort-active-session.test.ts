import { assertEquals } from "../../../src/testing/assertions.ts";
import { getCwd } from "../../../src/constants.ts";
import { test } from "node:test";
/**
 * Regression tests for HostedSession-scoped abort behavior. The root
 * AgentSession is long-lived, so agentTurnControl.abortActive(hostedSession) must abort
 * only streaming roots and transient sub-agents owned by the target HostedSession.
 */

import { agentTurnControl, type AgentTurnTarget } from "@runwield/session-runtime/host/turn-control";
import { HostedSession } from "@runwield/session-runtime/host";

interface FakeSessionOptions {
    isStreaming?: boolean;
    onAbort?: () => void;
    onClearQueue?: () => void;
}

interface FakeSession extends AgentTurnTarget {
    isStreaming: boolean;
    abort: () => void;
    clearQueue: () => void;
    readonly _abortCalls: number;
    readonly _clearQueueCalls: number;
}

function makeHostedSession(id: string) {
    return new HostedSession({ id, cwd: getCwd() });
}

function makeFakeSession(opts: FakeSessionOptions = {}): FakeSession {
    const state = { isStreaming: !!opts.isStreaming, abortCalls: 0, clearQueueCalls: 0 };
    return {
        get isStreaming() {
            return state.isStreaming;
        },
        set isStreaming(value) {
            state.isStreaming = value;
        },
        abort() {
            state.abortCalls++;
            state.isStreaming = false;
            if (opts.onAbort) opts.onAbort();
        },
        clearQueue() {
            state.clearQueueCalls++;
            opts.onClearQueue?.();
        },
        get _abortCalls() {
            return state.abortCalls;
        },
        get _clearQueueCalls() {
            return state.clearQueueCalls;
        },
    };
}

test("Agent turn cancellation returns false when target root exists but is idle", () => {
    const hostedSession = makeHostedSession("abort-idle");
    const otherHostedSession = makeHostedSession("abort-idle-other");
    const idleRoot = makeFakeSession({ isStreaming: false });
    const otherRoot = makeFakeSession({ isStreaming: true });
    hostedSession.setRootAgentSession(idleRoot);
    hostedSession.setRootAgentName("router");
    otherHostedSession.setRootAgentSession(otherRoot);
    otherHostedSession.setRootAgentName("router");

    assertEquals(agentTurnControl.abortActive(hostedSession), false);
    assertEquals(idleRoot._abortCalls, 0, "must not call abort() on an idle root session");
    assertEquals(idleRoot._clearQueueCalls, 1, "target root queue is cleared even when idle");
    assertEquals(otherRoot._abortCalls, 0, "other HostedSession root must not be aborted");
    assertEquals(otherRoot._clearQueueCalls, 0, "other HostedSession queue must not be cleared");
});

test("Agent turn cancellation aborts only the streaming root in the target HostedSession", () => {
    const hostedSession = makeHostedSession("abort-streaming");
    const otherHostedSession = makeHostedSession("abort-streaming-other");
    const streamingRoot = makeFakeSession({ isStreaming: true });
    const otherStreamingRoot = makeFakeSession({ isStreaming: true });
    hostedSession.setRootAgentSession(streamingRoot);
    otherHostedSession.setRootAgentSession(otherStreamingRoot);

    assertEquals(agentTurnControl.abortActive(hostedSession), true);
    assertEquals(streamingRoot._abortCalls, 1);
    assertEquals(streamingRoot._clearQueueCalls, 1);
    assertEquals(otherStreamingRoot._abortCalls, 0);
    assertEquals(otherStreamingRoot._clearQueueCalls, 0);
});

test("Agent turn cancellation scopes transient sub-agents to the target HostedSession", () => {
    const hostedSession = makeHostedSession("abort-sub");
    const otherHostedSession = makeHostedSession("abort-sub-other");
    const idleRoot = makeFakeSession({ isStreaming: false });
    const sub = makeFakeSession({ isStreaming: true });
    const otherSub = makeFakeSession({ isStreaming: true });
    hostedSession.setRootAgentSession(idleRoot);
    hostedSession.addSubAgentSession(sub);
    otherHostedSession.addSubAgentSession(otherSub);

    assertEquals(agentTurnControl.abortActive(hostedSession), true);
    assertEquals(idleRoot._abortCalls, 0, "idle root must remain untouched even when target sub-agents exist");
    assertEquals(idleRoot._clearQueueCalls, 1);
    assertEquals(sub._abortCalls, 1);
    assertEquals(otherSub._abortCalls, 0, "other HostedSession sub-agent must not be aborted");
});

test("Agent turn cancellation clears the root queue between root and delegated aborts despite failures", () => {
    const hostedSession = makeHostedSession("abort-error");
    const calls: string[] = [];
    hostedSession.setRootAgentSession(
        makeFakeSession({
            isStreaming: true,
            onAbort() {
                calls.push("root abort");
                throw new Error("abort failed");
            },
            onClearQueue() {
                calls.push("root clear");
                throw new Error("clear failed");
            },
        }),
    );
    hostedSession.addSubAgentSession(
        makeFakeSession({
            onAbort() {
                calls.push("first child abort");
                throw new Error("child abort failed");
            },
        }),
    );
    hostedSession.addSubAgentSession(makeFakeSession({ onAbort: () => calls.push("second child abort") }));

    assertEquals(agentTurnControl.abortActive(hostedSession), true);
    assertEquals(calls, ["root abort", "root clear", "first child abort", "second child abort"]);
});
