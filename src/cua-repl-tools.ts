import type { CuaReplToolOverrides } from "./cua-repl-broker.ts";
import type { JsonObject } from "./tools.ts";

export const CUA_REPL_JS_DESCRIPTION = [
	"Control native apps or browsers on the user’s computer by reading or operating UI. Prefer purpose-built skills, connectors, APIs, or CLIs when available.",
	"",
	"On the first invocation of `cua_repl`, or after resetting it, execute exactly one of the official API calls returned by the tool documentation, optionally assigning its result to a variable. Do not add other API calls, waits, or snapshots to that invocation. Read the returned documentation before continuing.",
	"",
	"JavaScript state persists across `cua_repl` calls. Use `await cua.getState()` for an inventory of enabled apps, browsers, and tabs. Use only APIs described in the tool instructions or returned documentation.",
	"",
	"Browser access uses the Codex browser host when its per-session BROWSER_USE_ACCESS_* environment is present and otherwise uses the official local browser-extension backend. In local-extension mode a supported Chromium browser with the official browser extension must be running; if `cua.getState().browsers` is empty and browser work is needed, request the installed supported browser through the official `cua.computer.launch_app` approval flow, wait briefly, then refresh. Do not install or repair the browser extension or native host yourself.",
	"",
	"To add other content to the tool result, use `nodeRepl.write(value)` or `await nodeRepl.emitImage(image)`.",
].join("\n");

export const CUA_REPL_JS_RESET_DESCRIPTION =
	"Reset the persistent cua_repl JavaScript session. All JavaScript bindings are discarded. The next cua_repl.js call initializes a fresh runtime for the enabled surfaces. This does not close browser tabs or native apps, or erase their state.";

export const CUA_REPL_TURN_ENDED_DESCRIPTION =
	"Notify trusted libraries that a Codex turn ended. Repeated notifications for the same session and turn are ignored.";

export interface CuaReplToolAnnotations {
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
	openWorldHint?: boolean;
}

export interface CuaReplToolSpec {
	name: string;
	description: string;
	inputSchema: {
		type: "object";
		properties: Record<string, JsonObject>;
		required?: string[];
		additionalProperties: false;
	};
	annotations: CuaReplToolAnnotations;
	meta?: { ui: { visibility: string[] } };
}

const jsAnnotations: CuaReplToolAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

/** Build the official cua_repl tool definitions, using live plugin overrides when available. */
export function cuaReplToolSpecs(overrides: CuaReplToolOverrides = {}): CuaReplToolSpec[] {
	const fields = overrides.jsFieldDescriptions ?? {};
	return [
		{
			name: "js",
			description: overrides.jsDescription ?? CUA_REPL_JS_DESCRIPTION,
			inputSchema: {
				type: "object",
				properties: {
					code: {
						type: "string",
						description: fields.code ?? "JavaScript to execute using the initialized cua_repl runtime.",
					},
					timeout_ms: {
						type: "integer",
						minimum: 1,
						description: fields.timeout_ms ?? "Optional execution timeout in milliseconds. Defaults to 30000 (30 seconds) when omitted.",
					},
					title: {
						type: "string",
						minLength: 1,
						maxLength: 80,
						description: fields.title ?? "Short user-facing description of what this code block is doing. Prefer a few words in present-progressive form, such as 'Checking the mobile layout' or 'Comparing prices', over imperative or past-tense titles.",
					},
				},
				required: ["code"],
				additionalProperties: false,
			},
			annotations: jsAnnotations,
		},
		{
			name: "js_reset",
			description: overrides.jsResetDescription ?? CUA_REPL_JS_RESET_DESCRIPTION,
			inputSchema: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
			annotations: jsAnnotations,
		},
		{
			name: "turn_ended",
			description: CUA_REPL_TURN_ENDED_DESCRIPTION,
			inputSchema: {
				type: "object",
				properties: {
					hook_event_name: { type: "string", minLength: 1 },
					session_id: { type: "string", minLength: 1 },
					turn_id: { type: "string", minLength: 1 },
				},
				required: ["hook_event_name", "session_id", "turn_id"],
				additionalProperties: false,
			},
			annotations: { idempotentHint: true },
			meta: { ui: { visibility: [] } },
		},
	];
}

export function cuaReplToolSpec(name: "js" | "js_reset" | "turn_ended", overrides: CuaReplToolOverrides = {}): CuaReplToolSpec {
	const spec = cuaReplToolSpecs(overrides).find((candidate) => candidate.name === name);
	if (!spec) throw new Error(`Missing cua_repl tool definition: ${name}`);
	return spec;
}
