import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { z } from "zod";
import adapter, {
	COMPUTER_USE_NAMESPACE,
	CUA_REPL_NAMESPACE,
	WINDOWS_COMPUTER_USE_NAMESPACE,
	computerUseToolName,
	cuaReplPiToolName,
	handleOfficialElicitation,
	toPiContent,
} from "../integrations/pi/index.ts";
import type { CuaReplCallOptions } from "../src/cua-repl-broker.ts";
import { CuaReplExecutor } from "../src/cua-repl-service.ts";
import type { DirectBrokerResult } from "../src/direct-broker.ts";
import type { DirectServiceDependencies } from "../src/direct-service.ts";
import { MAC_PLATFORM, WINDOWS_PLATFORM, type ComputerUsePlatform } from "../src/platform.ts";
import { DirectSessionExecutor } from "../src/session-executor.ts";
import {
	COMPUTER_USE_METHODS,
	TOOL_INPUT_SCHEMAS,
	TOOL_METADATA,
	type DirectMethod,
	type DirectToolArguments,
	type JsonValue,
} from "../src/tools.ts";
import { approvalElicitation } from "../src/windows-sky-broker.ts";

function brokerResult(text: string): DirectBrokerResult {
	return {
		content: [{ type: "text", text }],
		isError: false,
		brokerVersion: "test",
		clientBuild: "test",
		elicitationRequests: 0,
		modelTurnsStarted: 0,
		ephemeralThread: true,
		brokerCleanupVerified: false,
	};
}

test("Pi returns form elicitation responses", async () => {
	let selectedTitle = "";
	let editorTitle = "";
	let editorPrefill = "";
	const response = await handleOfficialElicitation({
		mode: "form",
		message: "Choose access",
		requestedSchema: { type: "object", properties: { choice: { type: "string", enum: ["allow", "deny"] } } },
	}, {
		hasUI: true,
		ui: {
			async select(title) { selectedTitle = title; return "Respond"; },
			async editor(title, prefill) { editorTitle = title; editorPrefill = prefill ?? ""; return '{"choice":"allow"}'; },
			notify() {},
		},
	}, async () => false);
	assert.equal(selectedTitle, "Choose access");
	assert.match(editorTitle, /Schema:/);
	assert.equal(editorPrefill, "{}");
	assert.deepEqual(response, { action: "accept", content: { choice: "allow" } });
});

test("Pi preserves opaque OpenAI form responses", async () => {
	let editorTitle = "";
	const response = await handleOfficialElicitation({
		mode: "openai/form",
		message: "Official custom form",
		requestedSchema: ["opaque", { widget: "custom" }],
	}, {
		hasUI: true,
		ui: {
			async select() { return "Respond"; },
			async editor(title) { editorTitle = title; return '"completed"'; },
			notify() {},
		},
	}, async () => false);
	assert.match(editorTitle, /\["opaque",\{"widget":"custom"\}\]/);
	assert.deepEqual(response, { action: "accept", content: "completed" });
});

test("Pi opens URL elicitations only after acceptance", async () => {
	const opened: string[] = [];
	const accepted = await handleOfficialElicitation({
		mode: "url",
		message: "Complete setup",
		url: "https://example.test/setup",
		elicitationId: "setup-1",
	}, {
		hasUI: true,
		ui: { async select() { return "Open URL"; }, async editor() { return undefined; }, notify() {} },
	}, async (url) => { opened.push(url); return true; });
	assert.deepEqual(opened, ["https://example.test/setup"]);
	assert.deepEqual(accepted, { action: "accept" });

	const declined = await handleOfficialElicitation({
		mode: "url",
		message: "Complete setup",
		url: "https://example.test/setup",
		elicitationId: "setup-2",
	}, {
		hasUI: true,
		ui: { async select() { return "Decline"; }, async editor() { return undefined; }, notify() {} },
	}, async () => { throw new Error("declined URL must not open"); });
	assert.deepEqual(declined, { action: "decline" });
});

test("Pi distinguishes decline from headless cancellation", async () => {
	const request = { mode: "form", message: "Choose", requestedSchema: { type: "object", properties: {} } };
	const declined = await handleOfficialElicitation(request, {
		hasUI: true,
		ui: { async select() { return "Decline"; }, async editor() { return undefined; }, notify() {} },
	}, async () => true);
	assert.deepEqual(declined, { action: "decline" });
	const headless = await handleOfficialElicitation(request, {
		hasUI: false,
		ui: { async select() { throw new Error("unreachable"); }, async editor() { throw new Error("unreachable"); }, notify() {} },
	}, async () => true);
	assert.deepEqual(headless, { action: "cancel" });
});

interface TestUi {
	select(title: string, options: string[]): Promise<string | undefined>;
	editor(title: string, prefill?: string): Promise<string | undefined>;
	notify(message: string): void;
}

interface TestToolContext {
	hasUI: boolean;
	ui: TestUi;
}

interface TestEventContext {
	ui: Pick<TestUi, "notify">;
}

type TestEvent = { aborted?: boolean };
type TestHandler = (event: TestEvent, ctx: TestEventContext) => void | Promise<void>;

interface RegisteredTool {
	name: string;
	label?: string;
	description: string;
	promptGuidelines?: string[];
	parameters: unknown;
	outputSchema?: unknown;
	exposure?: string;
	namespace?: { name: string; instructions?: string };
	annotations?: unknown;
	execute(toolCallId: string, params: DirectToolArguments, signal: AbortSignal | undefined, onUpdate: undefined, ctx: TestToolContext): Promise<{
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		structuredContent?: JsonValue;
	}>;
}

type TestCuaReplSession = Pick<CuaReplExecutor, "execute" | "endTurn" | "shutdown">;

function loadAdapter(
	session: { execute: DirectSessionExecutor["execute"]; close(): Promise<void> } | undefined,
	active = ["read"],
	platform: ComputerUsePlatform = MAC_PLATFORM,
	cuaRepl?: TestCuaReplSession,
) {
	const tools: RegisteredTool[] = [];
	const commands: string[] = [];
	const handlers = new Map<string, TestHandler>();
	const activeTools = new Set(active);
	let activeToolsChanged = false;
	const fakePi = {
		registerTool(tool: RegisteredTool) { tools.push(tool); },
		registerCommand(name: string) { commands.push(name); },
		on(name: string, handler: TestHandler) { handlers.set(name, handler); },
		getActiveTools() { return [...activeTools]; },
		setActiveTools() { activeToolsChanged = true; },
	};
	// SAFETY: this focused adapter test implements every ExtensionAPI member the adapter uses.
	adapter(fakePi as any, session, platform, cuaRepl);
	const tool = (method: DirectMethod) => tools.find((candidate) => candidate.name === computerUseToolName(method))!;
	const replTool = (method: "js" | "js_reset") => tools.find((candidate) => candidate.name === cuaReplPiToolName(method))!;
	return { tools, commands, handlers, tool, replTool, activeToolsChanged: () => activeToolsChanged };
}

const noUi = { notify() {} };
const headlessContext: TestToolContext = {
	hasUI: false,
	ui: { async select() { return undefined; }, async editor() { return undefined; }, notify() {} },
};

test("Pi registers the ten official methods as codemode tools without changing the active tools", async () => {
	let closed = 0;
	const { tools, commands, handlers, activeToolsChanged } = loadAdapter({
		async execute() { return { isError: false, content: [] }; },
		async close() { closed += 1; },
	});
	assert.deepEqual(commands, ["computer-use-status"]);
	assert.deepEqual(tools.map((tool) => tool.name), [
		...COMPUTER_USE_METHODS.map(computerUseToolName),
		cuaReplPiToolName("js"),
		cuaReplPiToolName("js_reset"),
	]);
	for (const [index, method] of COMPUTER_USE_METHODS.entries()) {
		const tool = tools[index];
		assert.equal(tool.exposure, "codemode");
		assert.equal(tool.namespace, COMPUTER_USE_NAMESPACE);
		assert.equal(tool.description, TOOL_METADATA[method].description);
		assert.deepEqual(tool.parameters, TOOL_INPUT_SCHEMAS[method]);
		assert.deepEqual(tool.annotations, TOOL_METADATA[method].annotations);
		assert.equal(tool.outputSchema !== undefined, method === "get_app_state", method);
	}
	assert.match(COMPUTER_USE_NAMESPACE.instructions ?? "", /tools\.computer_use_get_app_state/);
	handlers.get("session_start")?.({}, { ui: noUi });
	assert.equal(activeToolsChanged(), false);
	await handlers.get("agent_settled")?.({}, { ui: noUi });
	await handlers.get("session_shutdown")?.({}, { ui: noUi });
	assert.equal(closed, 2);
});

test("Pi owns Windows turn cleanup on settlement, cancellation and shutdown rather than model turns", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-windows-lifecycle-test."));
	const previousHome = process.env.CODEX_COMPUTER_USE_HOME;
	process.env.CODEX_COMPUTER_USE_HOME = root;
	const idlePolicies: Array<number | null | undefined> = [];
	let closed = 0;
	const platform: ComputerUsePlatform = {
		...WINDOWS_PLATFORM,
		async createSession(options) {
			idlePolicies.push(options.turnIdleMs);
			return {
				async call() { return brokerResult("apps"); },
				async close() { closed += 1; },
			};
		},
	};
	const { tool, handlers } = loadAdapter(undefined, ["computer_use_list_apps"], platform);
	try {
		assert.equal(handlers.has("turn_end"), false, "a model response is not the end of a task");
		for (const [event, payload] of [
			["agent_settled", {}],
			["agent_settled", { aborted: true }],
			["session_shutdown", {}],
		] as const) {
			await tool("list_apps").execute("list", {}, undefined, undefined, headlessContext);
			assert.equal(idlePolicies.at(-1), null, "Pi must explicitly disable the shared idle fallback");
			const before = closed;
			await handlers.get(event)?.(payload, { ui: noUi });
			assert.equal(closed, before + 1, event);
		}
		assert.equal(closed, 3);
	} finally {
		await handlers.get("session_shutdown")?.({}, { ui: noUi });
		if (previousHome === undefined) delete process.env.CODEX_COMPUTER_USE_HOME;
		else process.env.CODEX_COMPUTER_USE_HOME = previousHome;
		await rm(root, { recursive: true, force: true });
	}
});

test("direct tool calls share one session and return structured app state", async () => {
	const calls: Array<{ method: DirectMethod; args: DirectToolArguments; supportsOpenAiFormElicitation?: boolean }> = [];
	const { tool } = loadAdapter({
		async execute(method, args, dependencies) {
			calls.push({ method, args, supportsOpenAiFormElicitation: dependencies.supportsOpenAiFormElicitation });
			if (method !== "get_app_state") return { isError: false, content: [] };
			return {
				isError: false,
				content: [
					{ type: "text", text: "AX tree" },
					{ type: "image", data: "png-data", mimeType: "image/png" },
				],
			};
		},
		async close() {},
	});
	const state = await tool("get_app_state").execute("1", { app: "TextEdit" }, undefined, undefined, headlessContext);
	assert.deepEqual(state.structuredContent, {
		app: "TextEdit",
		text: "AX tree",
		screenshot: { type: "image", data: "png-data", mimeType: "image/png" },
	});
	assert.deepEqual(state.content, [
		{ type: "text", text: "AX tree" },
		{ type: "image", data: "png-data", mimeType: "image/png" },
	]);
	const click = await tool("click").execute("2", { app: "TextEdit", element_index: "7" }, undefined, undefined, headlessContext);
	assert.equal(click.structuredContent, undefined);
	await tool("type_text").execute("3", { app: "TextEdit", text: "hello" }, undefined, undefined, headlessContext);
	assert.deepEqual(calls.map((call) => call.method), ["get_app_state", "click", "type_text"]);
	assert.deepEqual(calls[1].args, { app: "TextEdit", element_index: "7" });
	assert.equal(calls.every((call) => call.supportsOpenAiFormElicitation === true), true);
});

test("list_apps returns the official text inventory unchanged", async () => {
	const inventory = "Notes — Beta — /Applications/Notes Beta.app/ — example.NotesBeta [running]";
	const { tool } = loadAdapter({
		async execute() { return { isError: false, content: [{ type: "text", text: inventory }] }; },
		async close() {},
	});
	const result = await tool("list_apps").execute("1", {}, undefined, undefined, headlessContext);
	assert.deepEqual(result.content, [{ type: "text", text: inventory }]);
});

test("an official error rejects the call with the official text", async () => {
	const { tool } = loadAdapter({
		async execute() { return { isError: true, content: [{ type: "text", text: "element not found" }] }; },
		async close() {},
	});
	await assert.rejects(
		tool("click").execute("1", { app: "TextEdit", element_index: "missing" }, undefined, undefined, headlessContext),
		/^Error: element not found$/,
	);
});

test("Pi suggests direct activation when no Computer Use entry point is active", async () => {
	const session = { async execute() { return { isError: false, content: [] }; }, async close() {} };
	const notices: string[] = [];
	const ctx = { ui: { notify(message: string) { notices.push(message); } } };

	const inactive = loadAdapter(session);
	inactive.handlers.get("session_start")?.({}, ctx);
	inactive.handlers.get("before_agent_start")?.({}, ctx);
	inactive.handlers.get("before_agent_start")?.({}, ctx);
	assert.equal(notices.length, 1);
	assert.match(notices[0], /cua_repl_js/);
	assert.match(notices[0], /computer_use_<method>/);
	assert.doesNotMatch(notices[0], /\+codemode/);

	for (const active of [["read", "codemode"], ["read", computerUseToolName("click")], ["read", cuaReplPiToolName("js")]]) {
		const reachable = loadAdapter(session, active);
		reachable.handlers.get("session_start")?.({}, ctx);
		reachable.handlers.get("before_agent_start")?.({}, ctx);
	}
	assert.equal(notices.length, 1);
});

test("broker setup failures remain audited", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-direct-setup-audit-test."));
	try {
		const executor = new DirectSessionExecutor({
			platform: MAC_PLATFORM,
			createSession: async () => { throw new Error("verified broker setup failed"); },
		});
		await assert.rejects(
			executor.execute("get_app_state", { app: "TextEdit" }, { stateRoot: root }),
			/verified broker setup failed/,
		);
		const audit = JSON.parse(await readFile(path.join(root, "audit", "direct-computer-use.jsonl"), "utf8"));
		assert.equal(audit.outcome, "broker_failed");
		assert.equal(audit.directCalls, 0);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("retained sessions advertise only the caller's elicitation capability", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "direct-session-capability-test."));
	const advertised: boolean[] = [];
	const createExecutor = () => new DirectSessionExecutor({
		platform: MAC_PLATFORM,
		createSession: async (options) => {
			advertised.push(options.supportsOpenAiFormElicitation === true);
			return {
				async call() { return brokerResult("state"); },
				async close() {},
			};
		},
	});
	const genericExecutor = createExecutor();
	const piExecutor = createExecutor();
	try {
		await genericExecutor.execute("get_app_state", { app: "TextEdit" }, { stateRoot: root });
		await piExecutor.execute("get_app_state", { app: "TextEdit" }, {
			stateRoot: root,
			supportsOpenAiFormElicitation: true,
		});
		assert.deepEqual(advertised, [false, true]);
	} finally {
		await Promise.all([genericExecutor.close(), piExecutor.close()]);
		await rm(root, { recursive: true, force: true });
	}
});

test("one signed client session supports a multi-action sequence", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-direct-session-test."));
	const calls: Array<{ session: number; method: DirectMethod }> = [];
	let sessionsCreated = 0;
	let sessionsClosed = 0;
	const executor = new DirectSessionExecutor({
		platform: MAC_PLATFORM,
		createSession: async () => {
			const session = ++sessionsCreated;
			return {
				async call(method: DirectMethod) { calls.push({ session, method }); return brokerResult(method); },
				async close() { sessionsClosed += 1; },
			};
		},
	});
	try {
		await executor.execute("get_app_state", { app: "Chrome" }, { stateRoot: root });
		await executor.execute("click", { app: "Chrome", x: 10, y: 10 }, { stateRoot: root });
		await executor.execute("type_text", { app: "Chrome", text: "hello" }, { stateRoot: root });
		await executor.execute("press_key", { app: "Chrome", key: "Escape" }, { stateRoot: root });
		assert.deepEqual(calls.map((call) => call.method), ["get_app_state", "click", "type_text", "press_key"]);
		assert.equal(sessionsCreated, 1);
		assert.equal(sessionsClosed, 0);
		await executor.close();
		assert.equal(sessionsClosed, 1);
	} finally {
		await executor.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("idle expiry closes a retained session", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-direct-idle-test."));
	let sessionsClosed = 0;
	const executor = new DirectSessionExecutor({
		idleTimeoutMs: 10,
		platform: MAC_PLATFORM,
		createSession: async () => ({
			async call() { return brokerResult("state"); },
			async close() { sessionsClosed += 1; },
		}),
	});
	try {
		await executor.execute("get_app_state", { app: "TextEdit" }, { stateRoot: root });
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(sessionsClosed, 1);
	} finally {
		await executor.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("Pi truncates aggregate text to a private spill file without spilling images", async () => {
	const first = "x".repeat(30 * 1024);
	const second = "y".repeat(30 * 1024);
	const original = `${first}\n\n${second}`;
	const rendered = await toPiContent([
		{ type: "text", text: first },
		{ type: "image", data: "first-image", mimeType: "image/png" },
		{ type: "text", text: second },
		{ type: "image", data: "second-image", mimeType: "image/png" },
	]);
	assert.ok(rendered.fullOutputPath);
	try {
		assert.equal(await readFile(rendered.fullOutputPath, "utf8"), original);
		if (process.platform !== "win32") assert.equal((await stat(rendered.fullOutputPath)).mode & 0o777, 0o600);
		assert.deepEqual(rendered.content.map((block) => block.type), ["text", "image", "text", "image"]);
		assert.deepEqual(rendered.content[0], { type: "text", text: first });
		assert.deepEqual(rendered.content[1], { type: "image", data: "first-image", mimeType: "image/png" });
		assert.match(rendered.content[2].type === "text" ? rendered.content[2].text : "", /^\n\n\[Official Computer Use text truncated:.*Full output saved to:/s);
		const returnedText = rendered.content.filter((block) => block.type === "text").map((block) => block.text).join("");
		assert.ok(Buffer.byteLength(returnedText) < 55 * 1024);
		assert.deepEqual(rendered.content[3], { type: "image", data: "second-image", mimeType: "image/png" });
	} finally {
		await rm(path.dirname(rendered.fullOutputPath), { recursive: true, force: true });
	}
});

test("Pi registers the official Windows methods on Windows hosts and passes structured results through", async () => {
	const calls: Array<{ method: DirectMethod; args: DirectToolArguments; platform?: ComputerUsePlatform }> = [];
	const window = { app: "Chrome", id: 7, title: "Tab" };
	const image = { type: "image", data: "png-data", mimeType: "image/png" };
	const { tools, tool } = loadAdapter({
		async execute(method, args, dependencies: DirectServiceDependencies) {
			calls.push({ method, args, platform: dependencies.platform });
			if (method === "get_window_state") {
				return {
					isError: false,
					content: [{ type: "text", text: "window: 7 — Chrome" }, image],
					structuredContent: { window, accessibility: { tree: "[0] Window" }, screenshots: [{ id: "shot-0", zIndex: 0, image }] },
				};
			}
			if (method === "list_apps") return { isError: false, content: [{ type: "text", text: "Chrome" }], structuredContent: { apps: [] } };
			return { isError: false, content: [{ type: "text", text: "ok" }] };
		},
		async close() {},
	}, ["read"], WINDOWS_PLATFORM);
	assert.deepEqual(tools.map((item) => item.name), [
		...WINDOWS_PLATFORM.methods.map(computerUseToolName),
		cuaReplPiToolName("js"),
		cuaReplPiToolName("js_reset"),
	]);
	for (const item of tools.filter((candidate) => candidate.namespace === WINDOWS_COMPUTER_USE_NAMESPACE)) {
		assert.equal(item.namespace, WINDOWS_COMPUTER_USE_NAMESPACE);
		assert.equal(item.exposure, "codemode");
	}
	for (const item of tools.filter((candidate) => candidate.namespace === CUA_REPL_NAMESPACE)) {
		assert.equal(item.exposure, "codemode");
	}
	const structuredMethods = ["list_apps", "list_windows", "get_window", "get_window_state"];
	assert.deepEqual(
		tools.filter((item) => item.outputSchema !== undefined).map((item) => item.name),
		WINDOWS_PLATFORM.methods.filter((method) => structuredMethods.includes(method)).map(computerUseToolName),
	);
	assert.match(WINDOWS_COMPUTER_USE_NAMESPACE.instructions ?? "", /tools\.computer_use_get_window_state/);

	const state = await tool("get_window_state").execute("1", { window, include_text: true }, undefined, undefined, headlessContext);
	assert.deepEqual(state.content, [{ type: "text", text: "window: 7 — Chrome" }, image]);
	assert.deepEqual(state.structuredContent, { window, accessibility: { tree: "[0] Window" }, screenshots: [{ id: "shot-0", zIndex: 0, image }] });
	const apps = await tool("list_apps").execute("2", {}, undefined, undefined, headlessContext);
	assert.deepEqual(apps.structuredContent, { apps: [] });
	const click = await tool("click").execute("3", { window, element_index: 7 }, undefined, undefined, headlessContext);
	assert.equal(click.structuredContent, undefined);
	assert.deepEqual(calls.map((call) => call.method), ["get_window_state", "list_apps", "click"]);
	assert.deepEqual(calls[2].args, { window, element_index: 7 });
	assert.equal(calls.every((call) => call.platform === WINDOWS_PLATFORM), true);
});

test("Pi answers official Windows app approvals with the chosen persistence", async () => {
	const request = approvalElicitation({
		message: "Allow Codex to use Notepad?",
		meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_params: { app: "notepad.exe" } },
	});
	const ask = (answer: string | undefined) => {
		let title = "";
		let options: string[] = [];
		const response = handleOfficialElicitation(request, {
			hasUI: true,
			ui: {
				async select(selectTitle, selectOptions) { title = selectTitle; options = selectOptions; return answer; },
				async editor() { throw new Error("approvals never open the editor"); },
				notify() {},
			},
		}, async () => false);
		return response.then((value) => ({ value, title, options }));
	};
	const always = await ask("Always allow");
	assert.equal(always.title, "Allow Codex to use Notepad?");
	assert.deepEqual(always.options, ["Allow for this session", "Always allow", "Decline", "Cancel"]);
	assert.deepEqual(always.value, { action: "accept", content: { persist: "always" } });
	assert.deepEqual((await ask("Allow for this session")).value, { action: "accept", content: { persist: "session" } });
	assert.deepEqual((await ask("Decline")).value, { action: "decline" });
	assert.deepEqual((await ask(undefined)).value, { action: "cancel" });

	const nativeRequest = {
		mode: "form" as const,
		message: "Allow Codex to use Paint?",
		requestedSchema: { type: "object", properties: {} },
		_meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_params: { app: "mspaint.exe" } },
	};
	let nativeTitle = "";
	let nativeOptions: string[] = [];
	const nativeResponse = await handleOfficialElicitation(nativeRequest, {
		hasUI: true,
		ui: {
			async select(title, options) { nativeTitle = title; nativeOptions = options; return "Always allow"; },
			async editor() { throw new Error("native approvals never open the editor"); },
			notify() {},
		},
	}, async () => false);
	assert.equal(nativeTitle, "Allow Codex to use Paint?");
	assert.deepEqual(nativeOptions, ["Allow for this session", "Always allow", "Decline", "Cancel"]);
	assert.deepEqual(nativeResponse, { action: "accept", content: { persist: "always" } });
});

test("Pi registers cua_repl codemode tools and forwards calls, approvals and lifecycle events", async () => {
	const calls: Array<{ method: string; args: JsonValue; options?: CuaReplCallOptions }> = [];
	const turns: string[] = [];
	const shutdowns: string[] = [];
	const cuaRepl: TestCuaReplSession = {
		async execute(method, args, options) {
			calls.push({ method, args, options });
			if (args.code === "fail") {
				return {
					content: [{ type: "text", text: "official failure" }],
					isError: true,
					brokerVersion: "test",
					clientBuild: "test",
					elicitationRequests: 0,
				};
			}
			if (args.code === "elicit") {
				const response = await options?.onElicitation?.(approvalElicitation({
					message: "Allow Codex to use Notepad?",
					meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_params: { app: "notepad.exe" } },
				}));
				return {
					content: [{ type: "text", text: JSON.stringify(response) }],
					isError: false,
					brokerVersion: "test",
					clientBuild: "test",
					elicitationRequests: 1,
				};
			}
			return {
				content: [
					{ type: "text", text: "state text" },
					{ type: "image", data: "png-data", mimeType: "image/png" },
				],
				isError: false,
				brokerVersion: "test",
				clientBuild: "test",
				elicitationRequests: 0,
			};
		},
		async endTurn(hook) { turns.push(hook); return undefined; },
		async shutdown(hook) { shutdowns.push(hook); },
	};
	const { tools, handlers, replTool } = loadAdapter({
		async execute() { return { isError: false, content: [] }; },
		async close() {},
	}, ["read"], MAC_PLATFORM, cuaRepl);

	const registered = tools.filter((tool) => tool.namespace === CUA_REPL_NAMESPACE);
	assert.deepEqual(registered.map((tool) => tool.name), [cuaReplPiToolName("js"), cuaReplPiToolName("js_reset")]);
	const jsTool = replTool("js");
	const resetTool = replTool("js_reset");
	for (const tool of registered) {
		assert.equal(tool.exposure, "codemode");
		assert.equal(tool.namespace, CUA_REPL_NAMESPACE);
		assert.match(tool.promptGuidelines?.join(" ") ?? "", /cua_repl_js/);
	}
	const schemaSchema = z.object({
		type: z.literal("object"),
		properties: z.record(z.string(), z.json()),
		required: z.array(z.string()).optional(),
		additionalProperties: z.literal(false),
	}).passthrough();
	const jsParams = schemaSchema.parse(jsTool.parameters);
	assert.deepEqual(jsParams.required, ["code"]);
	assert.deepEqual(Object.keys(jsParams.properties).sort(), ["code", "timeout_ms", "title"]);
	const resetParams = schemaSchema.parse(resetTool.parameters);
	assert.deepEqual(resetParams.properties, {});
	assert.match(CUA_REPL_NAMESPACE.instructions ?? "", /cua\.getState\(\)/);

	const result = await jsTool.execute("1", { code: "await cua.getState()", title: "Inspecting" }, undefined, undefined, headlessContext);
	assert.deepEqual(result.content, [
		{ type: "text", text: "state text" },
		{ type: "image", data: "png-data", mimeType: "image/png" },
	]);
	assert.equal(calls[0].method, "js");
	assert.deepEqual(calls[0].args, { code: "await cua.getState()", title: "Inspecting" });
	assert.equal(z.function().safeParse(calls[0].options?.onElicitation).success, true);

	const uiContext: TestToolContext = {
		hasUI: true,
		ui: {
			async select() { return "Always allow"; },
			async editor() { throw new Error("approvals never open the editor"); },
			notify() {},
		},
	};
	const approved = await jsTool.execute("2", { code: "elicit" }, undefined, undefined, uiContext);
	assert.deepEqual(JSON.parse(approved.content[0].text ?? "{}"), { action: "accept", content: { persist: "always" } });

	await assert.rejects(jsTool.execute("3", { code: "fail" }, undefined, undefined, headlessContext), /^Error: official failure$/);
	await resetTool.execute("4", {}, undefined, undefined, headlessContext);
	assert.equal(calls.at(-1)?.method, "js_reset");

	await handlers.get("agent_settled")?.({ aborted: false }, { ui: noUi });
	await handlers.get("agent_settled")?.({ aborted: true }, { ui: noUi });
	assert.deepEqual(turns, ["Stop", "Interrupt"]);
	await handlers.get("session_shutdown")?.({}, { ui: noUi });
	assert.deepEqual(shutdowns, ["Interrupt"]);
});
