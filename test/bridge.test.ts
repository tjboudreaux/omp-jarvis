import { describe, expect, test } from "bun:test";
import { DelegationBridge } from "../src/bridge/delegate.ts";
import { describeTool, ProgressThrottle } from "../src/bridge/narrator.ts";
import { matchesStopWord } from "../src/bridge/stopwords.ts";

describe("matchesStopWord", () => {
	const words = ["stop", "cancel", "abort", "never mind"];
	test("matches whole words case-insensitively", () => {
		expect(matchesStopWord("Stop", words)).toBe(true);
		expect(matchesStopWord("please cancel that", words)).toBe(true);
		expect(matchesStopWord("never mind", words)).toBe(true);
	});
	test("does not match substrings or unrelated text", () => {
		expect(matchesStopWord("stopwatch settings", words)).toBe(false);
		expect(matchesStopWord("keep going", words)).toBe(false);
		expect(matchesStopWord("", words)).toBe(false);
	});
});

describe("ProgressThrottle", () => {
	test("suppresses before minTurnMs, then rate-limits by cadence", () => {
		const th = new ProgressThrottle(4000, 8000);
		expect(th.shouldEmit(1000, 0)).toBe(false); // < minTurnMs
		expect(th.shouldEmit(5000, 0)).toBe(true); // first eligible
		expect(th.shouldEmit(9000, 0)).toBe(false); // < cadence since last
		expect(th.shouldEmit(13_000, 0)).toBe(true); // cadence elapsed
	});
	test("reset clears the last-emitted timestamp", () => {
		const th = new ProgressThrottle(0, 8000);
		expect(th.shouldEmit(100, 0)).toBe(true);
		th.reset();
		expect(th.shouldEmit(200, 0)).toBe(true);
	});
});

describe("describeTool", () => {
	test("intent wins when present", () => {
		expect(describeTool("read", { path: "a.ts" }, "Inspecting the parser")).toBe("Inspecting the parser");
	});
	test("verb + basename of path", () => {
		expect(describeTool("read", { path: "src/auth/login.ts" })).toBe("Reading login.ts");
		expect(describeTool("bash", { command: "ls" })).toBe("Running a command");
	});
	test("unknown tool falls back to Running <name>", () => {
		expect(describeTool("frobnicate", {})).toBe("Running frobnicate");
	});
});

function harness(opts: { planMode?: boolean; earlyRelayChars?: number } = {}) {
	const outputs: { callId: string; output: string }[] = [];
	const responses: Array<string | undefined> = [];
	const systemTexts: string[] = [];
	const sent: { text: string; deliverAs?: string }[] = [];
	const delegating: Array<{ active: boolean; task?: string }> = [];
	let aborts = 0;
	let t = 0;
	let planMode = opts.planMode ?? false;
	const bridge = new DelegationBridge({
		client: {
			sendFunctionCallOutput: (callId, output) => outputs.push({ callId, output }),
			createResponse: (i) => responses.push(i),
			sendSystemText: (text) => systemTexts.push(text),
		},
		sendUserMessage: (text, options) => sent.push({ text, deliverAs: options?.deliverAs }),
		abortAgent: () => {
			aborts += 1;
		},
		isPlanMode: () => planMode,
		stopWords: ["stop", "cancel"],
		minTurnMs: 4000,
		cadenceMs: 8000,
		earlyRelayChars: opts.earlyRelayChars ?? 240,
		now: () => t,
		onDelegatingChange: (active, task) => delegating.push({ active, task }),
	});
	return {
		bridge,
		outputs,
		responses,
		systemTexts,
		sent,
		delegating,
		aborts: () => aborts,
		setPlanMode: (v: boolean) => {
			planMode = v;
		},
		setNow: (n: number) => {
			t = n;
		},
	};
}

describe("DelegationBridge", () => {
	test("delegate when idle: acks, drives omp, marks delegating", () => {
		const h = harness();
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "add a test" }, "c1");
		expect(h.outputs).toEqual([{ callId: "c1", output: "Delegated. Working now." }]);
		expect(h.responses[0]).toContain("Acknowledge");
		expect(h.sent).toEqual([{ text: "add a test", deliverAs: undefined }]);
		expect(h.delegating[0]).toEqual({ active: true, task: "add a test" });
		expect(h.bridge.isDelegating()).toBe(true);
	});

	test("second delegate while running is a steer amendment", () => {
		const h = harness();
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "first" }, "c1");
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "also update docs" }, "c2");
		expect(h.sent).toEqual([
			{ text: "first", deliverAs: undefined },
			{ text: "also update docs", deliverAs: "steer" },
		]);
		expect(h.outputs).toContainEqual({ callId: "c2", output: "Updated the current task." });
		// only one delegating=true transition
		expect(h.delegating.filter((d) => d.active).length).toBe(1);
	});

	test("progress narration is throttled by turn age + cadence", () => {
		const h = harness();
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.markTurnStart(); // t=0
		h.setNow(1000);
		h.bridge.onToolStart("read", { path: "a.ts" });
		expect(h.systemTexts.length).toBe(0); // too early to speak
		h.setNow(5000);
		h.bridge.onToolStart("bash", {});
		expect(h.systemTexts.some((s) => s.startsWith("Progress:"))).toBe(true);
	});

	test("blocked-on-ask is spoken immediately, bypassing the throttle", () => {
		const h = harness();
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.markTurnStart();
		h.setNow(500); // well under minTurnMs — a normal tool would be silent here
		h.bridge.onToolStart("ask", {});
		expect(h.systemTexts.some((s) => s.includes("blocked waiting for the user's input"))).toBe(true);
		expect(h.responses.at(-1)).toContain("needs their input");
	});

	test("onAgentEnd relays the last assistant message faithfully", () => {
		const h = harness();
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onAssistantMessageStart();
		h.bridge.onAssistantDelta("Added a docstring to parse().");
		h.bridge.onAgentEnd();
		expect(h.systemTexts.at(-1)).toContain("Added a docstring to parse().");
		expect(h.responses.at(-1)).toContain("faithfully");
		expect(h.bridge.isDelegating()).toBe(false);
	});

	test("only the last assistant message is relayed (reset on message start)", () => {
		const h = harness();
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onAssistantMessageStart();
		h.bridge.onAssistantDelta("thinking about it...");
		h.bridge.onAssistantMessageStart(); // new assistant message → prior text dropped
		h.bridge.onAssistantDelta("Final: done.");
		h.bridge.onAgentEnd();
		expect(h.systemTexts.at(-1)).toContain("Final: done.");
		expect(h.systemTexts.at(-1)).not.toContain("thinking about it");
	});

	test("stop_coding_task aborts the omp turn", () => {
		const h = harness();
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.handleFunctionCall("stop_coding_task", {}, "c2");
		expect(h.aborts()).toBe(1);
		expect(h.outputs).toContainEqual({ callId: "c2", output: "Stopped the current task." });
		expect(h.bridge.isDelegating()).toBe(false);
	});

	test("spoken stop-word aborts the omp turn (final transcript only)", () => {
		const h = harness();
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onUserTranscript("stop", false); // partial — ignored
		expect(h.aborts()).toBe(0);
		h.bridge.onUserTranscript("actually, stop", true);
		expect(h.aborts()).toBe(1);
		expect(h.bridge.isDelegating()).toBe(false);
	});

	test("get_coding_status reports current state", () => {
		const h = harness();
		h.bridge.handleFunctionCall("get_coding_status", {}, "c1");
		expect(h.outputs[0].output).toContain("Idle");
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "big task" }, "c2");
		h.bridge.handleFunctionCall("get_coding_status", {}, "c3");
		expect(h.outputs.at(-1)?.output).toContain("big task");
	});

	test("stop with no active task is a no-op ack", () => {
		const h = harness();
		h.bridge.handleFunctionCall("stop_coding_task", {}, "c1");
		expect(h.aborts()).toBe(0);
		expect(h.outputs).toEqual([{ callId: "c1", output: "No coding task is running." }]);
	});
});

describe("DelegationBridge — conversation outside the loop", () => {
	test("note_context accumulates silently and attaches to the next delegation", () => {
		const h = harness();
		h.bridge.handleFunctionCall("note_context", { text: "use tabs" }, "n1");
		h.bridge.handleFunctionCall("note_context", { text: "target Node 22" }, "n2");
		// silent: acked via tool output, no spoken response created
		expect(h.outputs).toEqual([
			{ callId: "n1", output: "Noted." },
			{ callId: "n2", output: "Noted." },
		]);
		expect(h.responses).toEqual([]);
		expect(h.bridge.pendingNotes()).toEqual(["use tabs", "target Node 22"]);

		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "fix the linter" }, "c1");
		expect(h.sent[0].text).toBe(
			"Context from the voice conversation:\n- use tabs\n- target Node 22\n\nTask: fix the linter",
		);
		// consumed: not re-attached to later delegations
		expect(h.bridge.pendingNotes()).toEqual([]);
	});

	test("blank notes are ignored", () => {
		const h = harness();
		h.bridge.handleFunctionCall("note_context", { text: "   " }, "n1");
		expect(h.bridge.pendingNotes()).toEqual([]);
	});

	test("plan-mode delegation ack sets plan expectations", () => {
		const h = harness({ planMode: true });
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		expect(h.responses[0]).toContain("draft a plan");
	});

	test("plan announced only after xd://propose SUCCEEDS (bypassing the throttle)", () => {
		const h = harness({ planMode: true });
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.markTurnStart();
		h.setNow(500); // under minTurnMs — normal tools would be silent
		h.bridge.onToolStart("write", { path: "xd://propose", content: "auth-refactor" }, undefined, "t1");
		// write started but not finished: nothing spoken yet (core may reject it)
		expect(h.systemTexts.some((s) => s.includes("plan titled"))).toBe(false);
		h.bridge.onToolEnd("t1", false);
		expect(h.systemTexts.some((s) => s.includes('plan titled "auth-refactor"'))).toBe(true);
		expect(h.responses.at(-1)).toContain("approve or refine");
	});

	test("rejected xd://propose stays silent (no phantom review)", () => {
		const h = harness({ planMode: true });
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onToolStart("write", { path: "xd://propose", content: "bad/slug" }, undefined, "t1");
		h.bridge.onToolEnd("t1", true); // core rejected the proposal
		expect(h.systemTexts.some((s) => s.includes("plan titled"))).toBe(false);
		// and the eventual relay is NOT plan-flavored
		h.bridge.onAssistantMessageStart();
		h.bridge.onAssistantDelta("done");
		h.bridge.onAgentEnd();
		expect(h.responses.at(-1)).toContain("faithfully");
	});

	test("agent_end after a successful proposal relays with the approve/refine reminder", () => {
		const h = harness({ planMode: true });
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onToolStart("write", { path: "xd://propose", content: "auth-refactor" }, undefined, "t1");
		h.bridge.onToolEnd("t1", false);
		h.bridge.onAssistantMessageStart();
		h.bridge.onAssistantDelta("Plan is at local://auth-refactor-plan.md");
		h.bridge.onAgentEnd();
		expect(h.responses.at(-1)).toContain("approve or refine it in the terminal");
	});

	test("agent_end without a proposal keeps the plain faithful relay", () => {
		const h = harness();
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onAssistantMessageStart();
		h.bridge.onAssistantDelta("Done.");
		h.bridge.onAgentEnd();
		expect(h.responses.at(-1)).toContain("faithfully");
	});

	test("tool-approval requests are spoken while delegating, silent otherwise", () => {
		const h = harness();
		h.bridge.onApprovalRequested("bash", "rm -rf ./dist");
		expect(h.systemTexts).toEqual([]); // not delegating → not our turn to narrate

		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onApprovalRequested("bash", "rm -rf ./dist");
		expect(h.systemTexts.some((s) => s.includes("approval") && s.includes("bash"))).toBe(true);
		expect(h.responses.at(-1)).toContain("approval");
	});
});

describe("DelegationBridge — incremental relay (text→audio gap)", () => {
	test("long streaming answer is relayed in chunks BEFORE agent_end", () => {
		const h = harness({ earlyRelayChars: 40 });
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onAssistantMessageStart();
		h.bridge.onAssistantDelta("I fixed the parser bug in utils.py. ");
		h.bridge.onAssistantDelta("Then I added a regression test. ");
		// crossed 40 unspoken chars with sentence boundaries → partial relay fired
		const partial = h.systemTexts.find((s) => s.startsWith("Partial result"));
		expect(partial).toContain("I fixed the parser bug in utils.py.");
		expect(h.responses.some((r) => r?.includes("more is coming"))).toBe(true);

		h.bridge.onAssistantDelta("All 12 tests pass.");
		h.bridge.onAgentEnd();
		// remainder relay contains ONLY unspoken text — no duplication
		const final = h.systemTexts.at(-1) ?? "";
		expect(final).toContain("All 12 tests pass.");
		expect(final).not.toContain("I fixed the parser bug");
		expect(h.responses.at(-1)).toContain("wrap up briefly");
	});

	test("fully-relayed answer wraps up without re-speaking", () => {
		const h = harness({ earlyRelayChars: 10 });
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onAssistantMessageStart();
		h.bridge.onAssistantDelta("Done. Everything passes.");
		h.bridge.onAgentEnd();
		expect(h.systemTexts.at(-1)).toContain("already relayed");
		expect(h.responses.at(-1)).toContain("Wrap up");
	});

	test("short answers keep the single faithful relay (no partials)", () => {
		const h = harness(); // production threshold 240
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onAssistantMessageStart();
		h.bridge.onAssistantDelta("Renamed the helper.");
		h.bridge.onAgentEnd();
		expect(h.systemTexts.filter((s) => s.startsWith("Partial result"))).toEqual([]);
		expect(h.systemTexts.at(-1)).toContain("Result to relay faithfully: Renamed the helper.");
	});

	test("a new assistant message resets the high-water mark (interim chunks don't leak)", () => {
		const h = harness({ earlyRelayChars: 20 });
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onAssistantMessageStart();
		h.bridge.onAssistantDelta("Interim note about running the tests now. ");
		h.bridge.onAssistantMessageStart(); // interim message ended; final begins
		h.bridge.onAssistantDelta("Final: done.");
		h.bridge.onAgentEnd();
		const final = h.systemTexts.at(-1) ?? "";
		expect(final).toContain("Final: done.");
		expect(final).not.toContain("Interim note");
	});

	test("no sentence boundary yet → waits instead of relaying a fragment", () => {
		const h = harness({ earlyRelayChars: 10 });
		h.bridge.handleFunctionCall("delegate_to_coding_agent", { instruction: "x" }, "c1");
		h.bridge.onAssistantMessageStart();
		h.bridge.onAssistantDelta("this is a long unfinished clause without any terminator");
		expect(h.systemTexts.filter((s) => s.startsWith("Partial result"))).toEqual([]);
	});
});
