import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ElicitRequestSchema, ElicitResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BrokerVerificationError, verifySignedBinary, type DirectBrokerElicitationRequest, type DirectBrokerElicitationResponse, type RunSync } from "./direct-broker.ts";
import { verifyAuthenticodeBinary } from "./windows-sky-broker.ts";
import type { JsonObject, JsonValue } from "./tools.ts";
import { PACKAGE_VERSION } from "./version.ts";

export const CUA_REPL_SERVER_NAME = "cua_repl";
export const CUA_REPL_CONFIG_RELATIVE_PATH = path.join(".codex", "plugins", "cache", "openai-bundled", "unified-computer-use");
const CUA_REPL_TEMPLATE_RELATIVE_PATH = path.join(".codex", ".tmp", "bundled-marketplaces", "openai-bundled", "plugins", "unified-computer-use");
const CUA_REPL_CONFIG_NAME = ".mcp.json";
const CUA_REPL_DEFAULT_ENABLED_TOOLS = ["js", "js_reset", "turn_ended"];
const NATIVE_PIPE_PREFIX = "\\\\.\\pipe\\codex-computer-use-";
const CUA_REPL_REQUIRE_BROWSER_ACCESS = "--require-browser-access";
const CUA_REPL_BROWSER_HOST_ENV = [
	"BROWSER_USE_ACCESS_EXECUTOR_ID",
	"BROWSER_USE_ACCESS_PIPE_PATH",
	"BROWSER_USE_ACCESS_VERIFYING_IDENTITY",
] as const;

const windowsBaselineEnvironment = [
	"APPDATA",
	"COMSPEC",
	"HOMEDRIVE",
	"HOMEPATH",
	"LOCALAPPDATA",
	"NUMBER_OF_PROCESSORS",
	"OS",
	"PATH",
	"PATHEXT",
	"PROCESSOR_ARCHITECTURE",
	"PROGRAMDATA",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
	"SYSTEMDRIVE",
	"SYSTEMROOT",
	"TEMP",
	"TMP",
	"USERNAME",
	"USERPROFILE",
	"WINDIR",
];
const unixBaselineEnvironment = ["HOME", "LANG", "LC_ALL", "LC_CTYPE", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "USER"];

const jsonObjectSchema = z.record(z.string(), z.json());
const elicitationRequestSchema = z.object({
	mode: z.string().optional(),
	message: z.string().optional(),
	requestedSchema: z.json().optional(),
	url: z.string().optional(),
	elicitationId: z.string().optional(),
	_meta: z.json().optional(),
}).catchall(z.json());
const cuaReplServerConfigSchema = z.object({
	command: z.string().min(1),
	args: z.array(z.string()).optional(),
	env: z.record(z.string(), z.string()).optional(),
	env_vars: z.array(z.string()).optional(),
	enabled: z.boolean().optional(),
	enabled_tools: z.array(z.string()).optional(),
	disabled_tools: z.array(z.string()).optional(),
	startup_timeout_sec: z.number().positive().optional(),
	tool_timeout_sec: z.number().positive().optional(),
}).catchall(z.json());
const mcpConfigSchema = z.object({
	mcpServers: z.record(z.string(), z.json()),
}).catchall(z.json());
const toolSchema = z.object({
	name: z.string().min(1),
	description: z.string().optional(),
	inputSchema: jsonObjectSchema,
	annotations: z.json().optional(),
	_meta: jsonObjectSchema.optional(),
}).catchall(z.json());
const listToolsResultSchema = z.object({
	tools: z.array(toolSchema),
}).catchall(z.json());
const callToolResultSchema = z.object({
	content: z.array(jsonObjectSchema),
	structuredContent: z.json().optional(),
	isError: z.boolean().optional(),
	_meta: jsonObjectSchema.optional(),
}).catchall(z.json());

export interface CuaReplToolOverrides {
	serverInstructions?: string;
	jsDescription?: string;
	jsFieldDescriptions?: Record<string, string>;
	jsResetDescription?: string;
}

interface ReadCuaReplServerConfigResult {
	server: z.infer<typeof cuaReplServerConfigSchema>;
	enabled: boolean;
}

interface CuaReplCallParams {
	name: string;
	arguments: JsonObject;
	_meta?: JsonObject;
}

export interface ResolvedCuaReplConfig {
	configPath: string;
	pluginVersion?: string;
	fingerprint: string;
	command: string;
	args: string[];
	env: Record<string, string>;
	envVars: string[];
	enabledTools: string[];
	startupTimeoutMs: number;
	toolTimeoutMs?: number;
	overrides: CuaReplToolOverrides;
}

export type CuaReplBrowserAccess = "official-host" | "local-extension";

export interface CuaReplLaunch {
	args: string[];
	env: Record<string, string>;
	browserAccess: CuaReplBrowserAccess;
}

export interface CuaReplConfigOptions {
	/** Test-only OS-account home override. Production uses the OS account home. */
	userHome?: string;
	/** Test-only config path override. Production uses `configPath` from the state directory. */
	configPath?: string;
}

export interface CuaReplToolDefinition {
	name: string;
	description?: string;
	inputSchema: JsonObject;
	annotations?: JsonValue;
}

export interface CuaReplCallOptions {
	/** Full MCP request `_meta`; the caller supplies `x-codex-turn-metadata` for official turns. */
	meta?: JsonObject;
	signal?: AbortSignal;
	timeoutMs?: number;
	onElicitation?: (
		request: DirectBrokerElicitationRequest,
	) => DirectBrokerElicitationResponse | Promise<DirectBrokerElicitationResponse>;
}

export interface CuaReplResult {
	content: JsonObject[];
	structuredContent?: JsonValue;
	isError: boolean;
	meta?: JsonObject;
	brokerVersion: string;
	clientBuild: string;
	elicitationRequests: number;
}

export class CuaReplCallError extends Error {
	readonly brokerVersion: string;
	readonly clientBuild: string;
	readonly elicitationRequests: number;
	constructor(message: string, cause?: unknown, evidence: { brokerVersion?: string; clientBuild?: string; elicitationRequests?: number } = {}) {
		super(message, { cause });
		this.name = "CuaReplCallError";
		this.brokerVersion = evidence.brokerVersion ?? "unknown";
		this.clientBuild = evidence.clientBuild ?? "unknown";
		this.elicitationRequests = evidence.elicitationRequests ?? 0;
	}
}

export interface OfficialCuaReplSession {
	readonly config: ResolvedCuaReplConfig;
	readonly brokerVersion: string;
	readonly clientBuild: string;
	readonly elicitationRequests: number;
	readonly pid: number | null;
	readonly alive: boolean;
	listTools(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<CuaReplToolDefinition[]>;
	call(method: string, args: JsonObject, options?: CuaReplCallOptions): Promise<CuaReplResult>;
	close(): Promise<void>;
}

export interface CuaReplBrokerOptions extends CuaReplConfigOptions {
	runSync?: RunSync;
	/** Test-only pre-resolved config. Production always resolves and verifies the installed config. */
	testConfig?: ResolvedCuaReplConfig;
	/** Test-only transport factory, used with testConfig. */
	createTransport?: (config: ResolvedCuaReplConfig) => Transport;
	onSpawn?: (pid: number) => void;
}

interface ConfigFileInfo {
	configPath: string;
	pluginVersion?: string;
	mtimeMs: number;
	size: number;
}

function parseJsonFile(filePath: string, component: string): JsonValue {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		throw new BrokerVerificationError(`${component} at ${filePath} is not valid JSON`);
	}
	const json = z.json().safeParse(parsed);
	if (!json.success) throw new BrokerVerificationError(`${component} at ${filePath} is not valid JSON`);
	return json.data;
}

function userHomeFrom(options: CuaReplConfigOptions): string {
	return options.userHome ?? os.userInfo().homedir;
}

function readCuaReplServerConfig(configPath: string): ReadCuaReplServerConfigResult {
	const parsed = parseJsonFile(configPath, "Official cua_repl config");
	const mcp = mcpConfigSchema.safeParse(parsed);
	if (!mcp.success) throw new BrokerVerificationError(`Official cua_repl config at ${configPath} must contain an mcpServers object`);
	const rawServer = mcp.data.mcpServers[CUA_REPL_SERVER_NAME];
	if (rawServer === undefined) throw new BrokerVerificationError(`Official cua_repl config at ${configPath} does not define mcpServers.${CUA_REPL_SERVER_NAME}`);
	const server = cuaReplServerConfigSchema.safeParse(rawServer);
	if (!server.success) throw new BrokerVerificationError(`Official cua_repl config at ${configPath} defines an invalid mcpServers.${CUA_REPL_SERVER_NAME}`);
	return { server: server.data, enabled: server.data.enabled !== false };
}

function configSearchRoots(options: CuaReplConfigOptions): string[] {
	const roots: string[] = [];
	if (!options.userHome) {
		const codexHome = process.env.CODEX_HOME;
		if (codexHome) roots.push(path.join(path.resolve(codexHome), "plugins", "cache", "openai-bundled", "unified-computer-use"));
	}
	roots.push(path.join(userHomeFrom(options), CUA_REPL_CONFIG_RELATIVE_PATH));
	return [...new Set(roots)];
}

function cacheConfigCandidates(roots: string[]): ConfigFileInfo[] {
	const candidates: ConfigFileInfo[] = [];
	for (const cacheRoot of roots) {
		if (!existsSync(cacheRoot)) continue;
		let entries;
		try {
			entries = readdirSync(cacheRoot, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const versionRoot = path.join(cacheRoot, entry.name);
			const configPath = path.join(versionRoot, CUA_REPL_CONFIG_NAME);
			if (!existsSync(configPath)) continue;
			try {
				const stat = statSync(configPath);
				candidates.push({ configPath, pluginVersion: entry.name, mtimeMs: stat.mtimeMs, size: stat.size });
			} catch {
				// A concurrently replaced plugin directory is reconsidered on the next call.
			}
		}
	}
	candidates.sort((left, right) => right.mtimeMs - left.mtimeMs || (right.pluginVersion ?? "").localeCompare(left.pluginVersion ?? ""));
	return candidates;
}

function templateConfigCandidate(userHome: string): ConfigFileInfo | undefined {
	const configPath = path.join(userHome, CUA_REPL_TEMPLATE_RELATIVE_PATH, CUA_REPL_CONFIG_NAME);
	if (!existsSync(configPath)) return undefined;
	try {
		const stat = statSync(configPath);
		return { configPath, mtimeMs: stat.mtimeMs, size: stat.size };
	} catch {
		return undefined;
	}
}

/** Locate the newest installed unified-computer-use MCP config without verifying signatures. */
export function findOfficialCuaReplConfig(options: CuaReplConfigOptions = {}): ConfigFileInfo {
	if (options.configPath) {
		if (!existsSync(options.configPath)) {
			throw new BrokerVerificationError(
				`Official cua_repl config was not found at ${options.configPath}. Enable the unified-computer-use plugin in Codex, then set "cuaReplConfigPath" to its .mcp.json path in the Computer Use config.json in the state directory.`,
			);
		}
		const stat = statSync(options.configPath);
		return { configPath: options.configPath, mtimeMs: stat.mtimeMs, size: stat.size };
	}
	const roots = configSearchRoots(options);
	const cacheCandidates = cacheConfigCandidates(roots);
	if (cacheCandidates.length > 0) return cacheCandidates[0]!;
	const template = templateConfigCandidate(userHomeFrom(options));
	if (template) return template;
	const checked = roots.map((root) => `${root}${path.sep}*${path.sep}${CUA_REPL_CONFIG_NAME}`);
	throw new BrokerVerificationError(
		`Official cua_repl config was not found. Checked: ${checked.join(", ")}. Install or enable the unified-computer-use plugin in Codex, then set "cuaReplConfigPath" in the Computer Use config.json in the state directory.`,
	);
}

function parseToolOverrides(server: z.infer<typeof cuaReplServerConfigSchema>): CuaReplToolOverrides {
	const rawOverrides = server.env?.NODE_REPL_TOOL_OVERRIDES;
	if (!rawOverrides) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawOverrides);
	} catch {
		return {};
	}
	const overridesSchema = z.object({
		server_instructions: z.string().optional(),
		tools: z.object({
			js: z.object({
				description: z.string().optional(),
				field_descriptions: z.record(z.string(), z.string()).optional(),
			}).optional(),
			js_reset: z.object({
				description: z.string().optional(),
			}).optional(),
		}).catchall(z.json()).optional(),
	}).catchall(z.json());
	const overrides = overridesSchema.safeParse(parsed);
	if (!overrides.success) return {};
	return {
		serverInstructions: overrides.data.server_instructions,
		jsDescription: overrides.data.tools?.js?.description,
		jsFieldDescriptions: overrides.data.tools?.js?.field_descriptions,
		jsResetDescription: overrides.data.tools?.js_reset?.description,
	};
}

/** Read the current official tool descriptions for adapter schemas without spawning the runtime. */
export function readOfficialCuaReplToolOverrides(options: CuaReplConfigOptions = {}): CuaReplToolOverrides {
	try {
		const info = findOfficialCuaReplConfig(options);
		const { server, enabled } = readCuaReplServerConfig(info.configPath);
		if (!enabled) return {};
		return parseToolOverrides(server);
	} catch {
		return {};
	}
}

function samePath(left: string, right: string): boolean {
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function canonicalBinary(binaryPath: string, label: string): string {
	let canonical: string;
	try {
		canonical = realpathSync(binaryPath);
	} catch {
		throw new BrokerVerificationError(`${label} was not found at ${binaryPath}`);
	}
	if (!samePath(canonical, path.resolve(binaryPath))) {
		throw new BrokerVerificationError(`${label} path was not canonical: ${binaryPath}`);
	}
	return canonical;
}

function verifyCuaReplBinary(binaryPath: string, label: string, runSync: RunSync): void {
	const canonical = canonicalBinary(binaryPath, label);
	if (process.platform === "win32") verifyAuthenticodeBinary(canonical, runSync);
	else if (process.platform === "darwin") verifySignedBinary(canonical, runSync);
}

function verifyCuaReplConfig(config: ResolvedCuaReplConfig, runSync: RunSync): void {
	verifyCuaReplBinary(config.command, "Official cua_repl command", runSync);
	for (const key of ["NODE_REPL_NODE_PATH", "CODEX_CLI_PATH"]) {
		const configured = config.env[key];
		if (configured) verifyCuaReplBinary(configured, `Official cua_repl ${key}`, runSync);
	}
	const moduleDirs = config.env.NODE_REPL_NODE_MODULE_DIRS;
	if (moduleDirs && process.platform === "win32") {
		for (const moduleDir of moduleDirs.split(path.delimiter)) {
			const helper = path.join(moduleDir, "@oai", "sky", "bin", "windows", "codex-computer-use.exe");
			if (existsSync(helper)) verifyAuthenticodeBinary(canonicalBinary(helper, "Official cua_repl Sky helper"), runSync);
		}
	}
}

function configFileFingerprint(info: ConfigFileInfo): string {
	return `${info.configPath}:${info.mtimeMs}:${info.size}`;
}

/** Resolve and signature-verify the official cua_repl stdio server configuration. */
export function resolveOfficialCuaReplConfig(options: CuaReplBrokerOptions = {}): ResolvedCuaReplConfig {
	if (options.testConfig) return options.testConfig;
	const info = findOfficialCuaReplConfig(options);
	const { server, enabled } = readCuaReplServerConfig(info.configPath);
	if (!enabled) throw new BrokerVerificationError(`Official cua_repl at ${info.configPath} is disabled`);
	if (!path.isAbsolute(server.command)) {
		throw new BrokerVerificationError(`Official cua_repl command must be an absolute path, got ${server.command}`);
	}
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(server.env ?? {})) env[key] = value;
	const enabledTools = server.enabled_tools ?? CUA_REPL_DEFAULT_ENABLED_TOOLS;
	const disabledTools = new Set(server.disabled_tools ?? []);
	const config: ResolvedCuaReplConfig = {
		configPath: info.configPath,
		pluginVersion: info.pluginVersion,
		fingerprint: configFileFingerprint(info),
		command: canonicalBinary(server.command, "Official cua_repl command"),
		args: server.args ?? [],
		env,
		envVars: server.env_vars ?? [],
		enabledTools: enabledTools.filter((tool) => !disabledTools.has(tool)),
		startupTimeoutMs: Math.round((server.startup_timeout_sec ?? 120) * 1000),
		toolTimeoutMs: server.tool_timeout_sec === undefined ? undefined : Math.round(server.tool_timeout_sec * 1000),
		overrides: parseToolOverrides(server),
	};
	verifyCuaReplConfig(config, options.runSync ?? ((command, args) => spawnSync(command, args, { encoding: "utf8", timeout: 20_000 })));
	return config;
}

/** Cheap change detector used before reusing a retained runtime session. */
export function cuaReplConfigFingerprint(options: CuaReplConfigOptions = {}): string {
	return configFileFingerprint(findOfficialCuaReplConfig(options));
}

function liveNativePipe(configured: string | undefined): string | undefined {
	if (process.platform !== "win32" || !configured?.startsWith(NATIVE_PIPE_PREFIX)) return configured;
	let names: string[];
	try {
		names = readdirSync("\\\\.\\pipe\\").filter((name) => name.startsWith("codex-computer-use-"));
	} catch {
		return configured;
	}
	if (names.length === 0) return configured;
	const configuredName = configured.slice("\\\\.\\pipe\\".length);
	const liveName = names.includes(configuredName) ? configuredName : (names.sort()[0] ?? configuredName);
	return `\\\\.\\pipe\\${liveName}`;
}

function buildCuaReplEnvironment(
	config: ResolvedCuaReplConfig,
	sourceEnv: Record<string, string | undefined> = process.env,
): Map<string, string> {
	const env = new Map<string, string>();
	const inherited = process.platform === "win32" ? windowsBaselineEnvironment : unixBaselineEnvironment;
	for (const key of inherited) {
		const value = sourceEnv[key];
		if (value !== undefined && !value.startsWith("()")) env.set(key, value);
	}
	for (const key of config.envVars) {
		const value = sourceEnv[key];
		if (value !== undefined && !value.startsWith("()")) env.set(key, value);
	}
	for (const [key, value] of Object.entries(config.env)) env.set(key, value);
	const pipe = liveNativePipe(env.get("SKY_CUA_NATIVE_PIPE_DIRECTORY"));
	if (pipe) env.set("SKY_CUA_NATIVE_PIPE_DIRECTORY", pipe);
	return env;
}

function hasOfficialBrowserHostAccess(env: Map<string, string>): boolean {
	return CUA_REPL_BROWSER_HOST_ENV.some((key) => (env.get(key) ?? "").length > 0);
}

/**
 * Build the exact child-process environment and arguments.
 *
 * Codex authorizes browser access through per-session host environment. Standalone Pi and MCP
 * sessions do not receive that host environment; the official runtime's default in that case is
 * to use a local Chromium extension backend, so do not require an absent browser access host.
 */
export function prepareOfficialCuaReplLaunch(
	config: ResolvedCuaReplConfig,
	sourceEnv: Record<string, string | undefined> = process.env,
): CuaReplLaunch {
	const env = buildCuaReplEnvironment(config, sourceEnv);
	const hostAuthorized = hasOfficialBrowserHostAccess(env);
	const args = hostAuthorized
		? [...config.args]
		: config.args.filter((arg) => arg !== CUA_REPL_REQUIRE_BROWSER_ACCESS);
	return {
		args,
		env: Object.fromEntries(env),
		browserAccess: hostAuthorized ? "official-host" : "local-extension",
	};
}

async function terminateProcessTree(pid: number | null): Promise<void> {
	if (pid === null) return;
	try {
		process.kill(pid, 0);
	} catch {
		return;
	}
	if (process.platform === "win32") {
		spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
		return;
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// The process exited between the probe and the signal.
	}
}

export async function createOfficialCuaReplSession(options: CuaReplBrokerOptions = {}): Promise<OfficialCuaReplSession> {
	const config = resolveOfficialCuaReplConfig(options);
	const launch = options.createTransport ? undefined : prepareOfficialCuaReplLaunch(config);
	const transport = options.createTransport
		? options.createTransport(config)
		: new StdioClientTransport({
			command: config.command,
			args: launch?.args ?? config.args,
			env: launch?.env ?? Object.fromEntries(buildCuaReplEnvironment(config)),
			stderr: "pipe",
		});
	const client = new Client({ name: "codex-computer-use-mcp", version: PACKAGE_VERSION }, {
		capabilities: { elicitation: { form: {}, url: {} } },
	});
	let stderrTail = "";
	if (transport instanceof StdioClientTransport) {
		transport.stderr?.on("data", (chunk: Buffer | string) => {
			stderrTail = `${stderrTail}${chunk.toString()}`.slice(-16_384);
		});
	}
	let activeElicitation: CuaReplCallOptions["onElicitation"];
	let elicitationRequests = 0;
	client.setRequestHandler(ElicitRequestSchema, async (request) => {
		elicitationRequests += 1;
		const parsed = elicitationRequestSchema.safeParse(request.params);
		if (!activeElicitation || !parsed.success) return { action: "cancel" };
		try {
			const response = await activeElicitation(parsed.data);
			const result = ElicitResultSchema.safeParse(response);
			return result.success ? result.data : { action: "cancel" };
		} catch {
			return { action: "cancel" };
		}
	});
	let closed = false;
	let activeCall = false;
	let broken = false;
	let transportClosed = false;
	const connectTimeout = Math.max(config.startupTimeoutMs, 1_000);
	try {
		await client.connect(transport, { timeout: connectTimeout });
	} catch (error) {
		const pid = transport instanceof StdioClientTransport ? transport.pid : null;
		await client.close().catch(() => undefined);
		await terminateProcessTree(pid);
		const detail = stderrTail.trim();
		throw new CuaReplCallError(
			`Official cua_repl failed to start: ${error instanceof Error ? error.message : String(error)}${detail ? `\n${detail}` : ""}`,
			error,
		);
	}
	client.onclose = () => {
		transportClosed = true;
	};
	const serverInfo = client.getServerVersion();
	const brokerVersion = serverInfo ? `${serverInfo.name} ${serverInfo.version}` : "unknown";
	const clientBuild = config.pluginVersion ?? "configured";
	if (transport instanceof StdioClientTransport && transport.pid !== null) options.onSpawn?.(transport.pid);
	const session: OfficialCuaReplSession = {
		config,
		brokerVersion,
		clientBuild,
		get elicitationRequests() {
			return elicitationRequests;
		},
		get pid() {
			if (closed) return null;
			return transport instanceof StdioClientTransport ? transport.pid : null;
		},
		get alive() {
			return !closed && !broken && !transportClosed;
		},
		async listTools(listOptions = {}) {
			if (!session.alive) throw new CuaReplCallError("Official cua_repl session is closed", undefined, { brokerVersion, clientBuild, elicitationRequests });
			const response = await client.listTools(undefined, { signal: listOptions.signal, timeout: listOptions.timeoutMs ?? 30_000 });
			const parsed = listToolsResultSchema.safeParse(response);
			if (!parsed.success) throw new CuaReplCallError("Official cua_repl returned an invalid tools/list response", parsed.error, { brokerVersion, clientBuild, elicitationRequests });
			return parsed.data.tools.map((tool) => ({
				name: tool.name,
				description: tool.description,
				inputSchema: tool.inputSchema,
				annotations: tool.annotations,
			}));
		},
		async call(method, args, callOptions = {}) {
			if (!session.alive) throw new CuaReplCallError("Official cua_repl session is closed", undefined, { brokerVersion, clientBuild, elicitationRequests });
			if (activeCall) throw new CuaReplCallError("Official cua_repl does not allow concurrent calls", undefined, { brokerVersion, clientBuild, elicitationRequests });
			activeCall = true;
			activeElicitation = callOptions.onElicitation;
			const timeout = callOptions.timeoutMs ?? config.toolTimeoutMs ?? 30 * 60_000;
			const params: CuaReplCallParams = { name: method, arguments: args };
			if (callOptions.meta) params._meta = callOptions.meta;
			try {
				const response = await client.callTool(params, undefined, { signal: callOptions.signal, timeout });
				const parsed = callToolResultSchema.safeParse(response);
				if (!parsed.success) {
					broken = true;
					throw new CuaReplCallError("Official cua_repl returned an invalid tools/call response", parsed.error, { brokerVersion, clientBuild, elicitationRequests });
				}
				return {
					content: parsed.data.content,
					structuredContent: parsed.data.structuredContent,
					isError: parsed.data.isError === true,
					meta: parsed.data._meta,
					brokerVersion,
					clientBuild,
					elicitationRequests,
				};
			} catch (error) {
				if (error instanceof CuaReplCallError) throw error;
				broken = true;
				throw new CuaReplCallError(
					`Official cua_repl ${method} failed: ${error instanceof Error ? error.message : String(error)}`,
					error,
					{ brokerVersion, clientBuild, elicitationRequests },
				);
			} finally {
				activeCall = false;
				activeElicitation = undefined;
			}
		},
		async close() {
			if (closed) return;
			closed = true;
			const pid = transport instanceof StdioClientTransport ? transport.pid : null;
			if (process.platform === "win32" && pid !== null) await terminateProcessTree(pid);
			await client.close().catch(() => undefined);
			if (process.platform !== "win32") await terminateProcessTree(pid);
		},
	};
	return session;
}
