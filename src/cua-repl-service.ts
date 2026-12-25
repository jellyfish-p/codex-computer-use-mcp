import crypto from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { appendAudit, type AuditRecord } from "./audit.ts";
import {
	BrokerVerificationError,
	pathConfigFile,
	readOfficialPathConfig,
	type DirectBrokerElicitationRequest,
	type DirectBrokerElicitationResponse,
	type RunSync,
} from "./direct-broker.ts";
import {
	cuaReplConfigFingerprint,
	createOfficialCuaReplSession,
	CuaReplCallError,
	prepareOfficialCuaReplLaunch,
	readOfficialCuaReplToolOverrides,
	resolveOfficialCuaReplConfig,
	type CuaReplBrokerOptions,
	type CuaReplBrowserAccess,
	type CuaReplResult,
	type CuaReplToolOverrides,
	type OfficialCuaReplSession,
	type ResolvedCuaReplConfig,
} from "./cua-repl-broker.ts";
import type { JsonObject } from "./tools.ts";

export type CuaReplToolMethod = "js" | "js_reset" | "js_add_node_module_dir";
export type CuaReplHookEventName = "Stop" | "Interrupt" | "SubagentStop";

export interface CuaReplTurnEndedArguments extends JsonObject {
	hook_event_name: string;
	session_id: string;
	turn_id: string;
}

export interface CuaReplExecuteOptions {
	/** Full MCP request `_meta`. When absent, the executor supplies official turn metadata. */
	meta?: JsonObject;
	signal?: AbortSignal;
	timeoutMs?: number;
	onElicitation?: (
		request: DirectBrokerElicitationRequest,
	) => DirectBrokerElicitationResponse | Promise<DirectBrokerElicitationResponse>;
}

export interface CuaReplExecutorOptions {
	stateRoot?: string;
	/** Path to the Computer Use state config.json, when overriding stateRoot. */
	configPath?: string;
	/** Explicit unified-computer-use `.mcp.json` override. */
	cuaReplConfigPath?: string;
	userHome?: string;
	runSync?: RunSync;
	onSpawn?: (pid: number) => void;
	/** Test-only pre-resolved config. Production always resolves and verifies the installed config. */
	testConfig?: ResolvedCuaReplConfig;
	/** Test-only session factory. Production creates an official signed stdio session. */
	createSession?: (options: CuaReplBrokerOptions) => Promise<OfficialCuaReplSession>;
}

export interface CuaReplStatus extends JsonObject {
	available: boolean;
	configPath?: string;
	pluginVersion?: string;
	enabledTools?: string[];
	browserAccess?: CuaReplBrowserAccess;
	error?: string;
}

export interface CuaReplStatusOptions {
	configPath?: string;
	userHome?: string;
	runSync?: RunSync;
	/** Test-only environment override for browser access detection. */
	env?: Record<string, string | undefined>;
}

interface TurnIdentity {
	threadId: string;
	sessionId: string;
	turnId: string;
}

function defaultStateRoot(): string {
	return process.env.CODEX_COMPUTER_USE_HOME || path.join(homedir(), ".direct-computer-use");
}

function inputByteCount(value: JsonObject): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function contentMetadata(content: JsonObject[]) {
	const types = [...new Set(content.map((item) => String(item.type ?? "unknown")))].sort();
	return { types, bytes: Buffer.byteLength(JSON.stringify(content), "utf8") };
}

const turnMetadataEnvelopeSchema = z.object({
	"x-codex-turn-metadata": z.object({
		session_id: z.string().min(1),
		turn_id: z.string().min(1),
	}).catchall(z.json()),
}).catchall(z.json());

function turnIdsFromMeta(meta: JsonObject | undefined): { sessionId: string; turnId: string } | undefined {
	const parsed = turnMetadataEnvelopeSchema.safeParse(meta);
	if (!parsed.success) return undefined;
	return {
		sessionId: parsed.data["x-codex-turn-metadata"].session_id,
		turnId: parsed.data["x-codex-turn-metadata"].turn_id,
	};
}

export class CuaReplExecutor {
	private readonly options: CuaReplExecutorOptions;
	private session?: OfficialCuaReplSession;
	private sessionFingerprint?: string;
	private queue: Promise<void> = Promise.resolve();
	private closed = false;
	private identity: TurnIdentity = {
		threadId: crypto.randomUUID(),
		sessionId: crypto.randomUUID(),
		turnId: crypto.randomUUID(),
	};
	private lastCallMeta?: JsonObject;
	private turnHasCalls = false;

	constructor(options: CuaReplExecutorOptions = {}) {
		this.options = options;
	}

	private stateRoot(): string {
		return this.options.stateRoot ?? defaultStateRoot();
	}

	private pathConfigPath(): string {
		return this.options.configPath ?? pathConfigFile(this.stateRoot());
	}

	private brokerOptions(): CuaReplBrokerOptions {
		if (this.options.testConfig) return { testConfig: this.options.testConfig };
		const pathConfig = readOfficialPathConfig(this.pathConfigPath());
		return {
			configPath: this.options.cuaReplConfigPath ?? pathConfig.cuaReplConfigPath,
			userHome: this.options.userHome,
			runSync: this.options.runSync,
			onSpawn: this.options.onSpawn,
		};
	}

	private currentFingerprint(): string {
		if (this.options.testConfig) return this.options.testConfig.fingerprint;
		if (this.options.cuaReplConfigPath) return cuaReplConfigFingerprint({ configPath: this.options.cuaReplConfigPath, userHome: this.options.userHome });
		const pathConfig = readOfficialPathConfig(this.pathConfigPath());
		return cuaReplConfigFingerprint({ configPath: pathConfig.cuaReplConfigPath, userHome: this.options.userHome });
	}

	private internalMeta(): JsonObject {
		return {
			"x-codex-turn-metadata": {
				thread_id: this.identity.threadId,
				session_id: this.identity.sessionId,
				turn_id: this.identity.turnId,
			},
		};
	}

	private metaForCall(callerMeta?: JsonObject): JsonObject {
		const meta = callerMeta ?? this.internalMeta();
		this.lastCallMeta = meta;
		return meta;
	}

	private rotateTurn(): void {
		this.identity = {
			threadId: this.identity.threadId,
			sessionId: this.identity.sessionId,
			turnId: crypto.randomUUID(),
		};
		this.lastCallMeta = undefined;
		this.turnHasCalls = false;
	}

	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		// SAFETY: queue is only ever assigned the settled projection of an operation promise.
		const run = this.queue.then(operation, operation);
		this.queue = run.then(() => undefined, () => undefined);
		return run;
	}

	private async disposeSession(): Promise<void> {
		const session = this.session;
		this.session = undefined;
		this.sessionFingerprint = undefined;
		this.lastCallMeta = undefined;
		this.turnHasCalls = false;
		if (session) await session.close().catch(() => undefined);
	}

	private async ensureSession(): Promise<OfficialCuaReplSession> {
		const fingerprint = this.currentFingerprint();
		if (this.session && (!this.session.alive || this.sessionFingerprint !== fingerprint)) {
			await this.disposeSession();
			this.rotateTurn();
		}
		if (this.session) return this.session;
		const create = this.options.createSession ?? createOfficialCuaReplSession;
		const session = await create(this.brokerOptions());
		if (this.closed) {
			await session.close().catch(() => undefined);
			throw new CuaReplCallError("Official cua_repl executor is closed");
		}
		this.session = session;
		this.sessionFingerprint = fingerprint;
		return session;
	}

	private async audit(
		method: AuditRecord["method"],
		args: JsonObject,
		startedAt: number,
		result: CuaReplResult | undefined,
		failure: Error | undefined,
		outcome: string,
		elicitationRequests: number,
	): Promise<void> {
		const metadata = result ? contentMetadata(result.content) : { types: [], bytes: 0 };
		await appendAudit(this.stateRoot(), {
			timestamp: new Date().toISOString(),
			runId: crypto.randomUUID(),
			method,
			app: null,
			inputBytes: inputByteCount(args),
			outcome,
			durationMs: Date.now() - startedAt,
			brokerVersion: result?.brokerVersion ?? (failure instanceof CuaReplCallError ? failure.brokerVersion : null),
			clientBuild: result?.clientBuild ?? (failure instanceof CuaReplCallError ? failure.clientBuild : null),
			directCalls: result ? 1 : 0,
			modelTurnsStarted: 0,
			ephemeralThread: null,
			elicitationRequests: result?.elicitationRequests ?? (failure instanceof CuaReplCallError ? failure.elicitationRequests : elicitationRequests),
			brokerCleanupVerified: false,
			resultContentTypes: metadata.types,
			resultBytes: metadata.bytes,
		});
	}

	private async executeOperation(method: CuaReplToolMethod, args: JsonObject, options: CuaReplExecuteOptions): Promise<CuaReplResult> {
		const startedAt = Date.now();
		let result: CuaReplResult | undefined;
		let failure: Error | undefined;
		let elicitationRequests = 0;
		let outcome = "broker_failed";
		try {
			const session = await this.ensureSession();
			elicitationRequests = session.elicitationRequests;
			const meta = this.metaForCall(options.meta);
			result = await session.call(method, args, {
				meta,
				signal: options.signal,
				timeoutMs: options.timeoutMs,
				onElicitation: options.onElicitation,
			});
			this.turnHasCalls = true;
			elicitationRequests = result.elicitationRequests;
			outcome = result.isError ? "official_error" : "ok";
		} catch (error) {
			if (options.signal?.aborted) outcome = "cancelled";
			failure = error instanceof Error ? error : new Error("Official cua_repl failed");
			await this.disposeSession();
		}
		await this.audit(method, args, startedAt, result, failure, outcome, elicitationRequests);
		if (failure) throw failure;
		if (!result) throw new Error("Official cua_repl ended without a result");
		return result;
	}

	execute(method: CuaReplToolMethod, args: JsonObject, options: CuaReplExecuteOptions = {}): Promise<CuaReplResult> {
		if (this.closed) return Promise.reject(new CuaReplCallError("Official cua_repl executor is closed"));
		return this.enqueue(() => this.executeOperation(method, args, options));
	}

	private async turnEndedOperation(
		args: CuaReplTurnEndedArguments,
		options: CuaReplExecuteOptions,
		rotateOnSuccess: boolean,
	): Promise<CuaReplResult> {
		const startedAt = Date.now();
		let result: CuaReplResult | undefined;
		let failure: Error | undefined;
		let elicitationRequests = 0;
		let outcome = "broker_failed";
		try {
			const session = await this.ensureSession();
			elicitationRequests = session.elicitationRequests;
			const meta = options.meta ?? this.lastCallMeta ?? this.internalMeta();
			result = await session.call("turn_ended", args, {
				meta,
				signal: options.signal,
				timeoutMs: options.timeoutMs ?? 30_000,
				onElicitation: options.onElicitation,
			});
			elicitationRequests = result.elicitationRequests;
			outcome = result.isError ? "official_error" : "ok";
			if (rotateOnSuccess) this.rotateTurn();
		} catch (error) {
			if (options.signal?.aborted) outcome = "cancelled";
			failure = error instanceof Error ? error : new Error("Official cua_repl turn_ended failed");
			await this.disposeSession();
		}
		await this.audit("turn_ended", args, startedAt, result, failure, outcome, elicitationRequests);
		if (failure) throw failure;
		if (!result) throw new Error("Official cua_repl turn_ended ended without a result");
		return result;
	}

	/** Notify the retained runtime that the current turn stopped. Does not spawn a runtime or close it. */
	endTurn(hookEventName: CuaReplHookEventName, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<CuaReplResult | undefined> {
		if (this.closed) return Promise.resolve(undefined);
		return this.enqueue(async () => {
			if (this.closed) return undefined;
			const session = this.session;
			if (!session || !session.alive) {
				await this.disposeSession();
				return undefined;
			}
			if (!this.turnHasCalls) return undefined;
			const meta = this.lastCallMeta ?? this.internalMeta();
			const ids = turnIdsFromMeta(meta) ?? { sessionId: this.identity.sessionId, turnId: this.identity.turnId };
			return this.turnEndedOperation({
				hook_event_name: hookEventName,
				session_id: ids.sessionId,
				turn_id: ids.turnId,
			}, { meta, signal: options.signal, timeoutMs: options.timeoutMs }, true);
		});
	}

	/** Handle an explicit `turn_ended` MCP tool call. Does not spawn the runtime when it is not running. */
	callTurnEnded(args: CuaReplTurnEndedArguments, options: CuaReplExecuteOptions = {}): Promise<CuaReplResult> {
		if (this.closed) return Promise.reject(new CuaReplCallError("Official cua_repl executor is closed"));
		return this.enqueue(async () => {
			const session = this.session;
			if (!session || !session.alive) {
				await this.disposeSession();
				return {
					content: [],
					isError: false,
					brokerVersion: "not-started",
					clientBuild: "not-started",
					elicitationRequests: 0,
				};
			}
			const meta = options.meta ?? this.lastCallMeta ?? this.internalMeta();
			return this.turnEndedOperation(args, { ...options, meta }, true);
		});
	}

	/** End the open turn (best effort) and release the retained runtime. */
	async shutdown(hookEventName: CuaReplHookEventName = "Interrupt", timeoutMs = 5_000): Promise<void> {
		if (this.closed) return;
		if (this.session?.alive) {
			const ending = this.endTurn(hookEventName, { timeoutMs }).catch(() => undefined);
			await Promise.race([ending, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref())]);
		}
		this.closed = true;
		await this.disposeSession();
	}

	async close(): Promise<void> {
		this.closed = true;
		await this.disposeSession();
	}

	get activePid(): number | null {
		return this.session?.pid ?? null;
	}
}

/** Verify and describe the installed official cua_repl server without spawning it. */
export function getCuaReplStatus(
	stateRoot = defaultStateRoot(),
	options: CuaReplStatusOptions = {},
): CuaReplStatus {
	const configPath = options.configPath ?? pathConfigFile(stateRoot);
	try {
		const pathConfig = readOfficialPathConfig(configPath);
		const config = resolveOfficialCuaReplConfig({
			configPath: pathConfig.cuaReplConfigPath,
			userHome: options.userHome,
			runSync: options.runSync,
		});
		return {
			available: true,
			configPath: config.configPath,
			pluginVersion: config.pluginVersion,
			enabledTools: config.enabledTools,
			browserAccess: prepareOfficialCuaReplLaunch(config, options.env).browserAccess,
		};
	} catch (error) {
		return {
			available: false,
			error: error instanceof BrokerVerificationError ? error.message : error instanceof Error ? error.message : String(error),
		};
	}
}

/** Read live tool descriptions for adapters without verifying or spawning the runtime. */
export function getCuaReplToolOverrides(
	stateRoot = defaultStateRoot(),
	options: { configPath?: string; cuaReplConfigPath?: string; userHome?: string } = {},
): CuaReplToolOverrides {
	if (options.cuaReplConfigPath) return readOfficialCuaReplToolOverrides({ configPath: options.cuaReplConfigPath, userHome: options.userHome });
	try {
		const pathConfig = readOfficialPathConfig(options.configPath ?? pathConfigFile(stateRoot));
		return readOfficialCuaReplToolOverrides({ configPath: pathConfig.cuaReplConfigPath, userHome: options.userHome });
	} catch {
		return {};
	}
}
