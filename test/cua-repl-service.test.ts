import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { z } from "zod";
import type { CuaReplCallOptions, CuaReplResult, OfficialCuaReplSession, ResolvedCuaReplConfig } from "../src/cua-repl-broker.ts";
import { CuaReplExecutor, getCuaReplStatus, type CuaReplTurnEndedArguments } from "../src/cua-repl-service.ts";
import type { JsonObject } from "../src/tools.ts";
import { createCuaReplFixtureConfig, fakeCuaReplRunSync, writeCuaReplConfigFixture } from "./cua-repl-fixture.ts";

interface RecordedCall {
	method: string;
	args: JsonObject;
	options?: CuaReplCallOptions;
}

type FakeBehavior = (method: string, args: JsonObject, options?: CuaReplCallOptions) => CuaReplResult | Promise<CuaReplResult>;

class FakeSession implements OfficialCuaReplSession {
	readonly config: ResolvedCuaReplConfig;
	readonly brokerVersion = "fake-server 1.0.0";
	readonly clientBuild = "fixture";
	readonly pid = 4242;
	alive = true;
	closed = 0;
	calls: RecordedCall[] = [];
	behavior?: FakeBehavior;

	constructor(config: ResolvedCuaReplConfig) {
		this.config = config;
	}

	get elicitationRequests(): number {
		return this.calls.filter((call) => call.method === "js" && call.args.code === "elicit").length;
	}

	async listTools() {
		return [];
	}

	async call(method: string, args: JsonObject, options?: CuaReplCallOptions): Promise<CuaReplResult> {
		this.calls.push({ method, args, options });
		if (this.behavior) return this.behavior(method, args, options);
		if (method === "turn_ended") {
			return {
				content: [{ type: "text", text: "{}" }],
				isError: false,
				brokerVersion: this.brokerVersion,
				clientBuild: this.clientBuild,
				elicitationRequests: this.elicitationRequests,
			};
		}
		return {
			content: [{ type: "text", text: method === "js_reset" ? "js kernel reset" : "ok" }],
			isError: false,
			brokerVersion: this.brokerVersion,
			clientBuild: this.clientBuild,
			elicitationRequests: this.elicitationRequests,
		};
	}

	async close(): Promise<void> {
		this.closed += 1;
		this.alive = false;
	}
}

const metaSchema = z.object({
	"x-codex-turn-metadata": z.object({
		thread_id: z.string().min(1),
		session_id: z.string().min(1),
		turn_id: z.string().min(1),
	}).passthrough(),
}).passthrough();

function callMeta(call: RecordedCall) {
	return metaSchema.parse(call.options?.meta);
}

const auditSchema = z.object({
	method: z.string(),
	outcome: z.string(),
	brokerVersion: z.string().nullable(),
	clientBuild: z.string().nullable(),
	directCalls: z.number(),
	ephemeralThread: z.boolean().nullable(),
}).passthrough();

async function auditRecords(root: string): Promise<Array<z.infer<typeof auditSchema>>> {
	const content = await readFile(path.join(root, "audit", "direct-computer-use.jsonl"), "utf8");
	return content.trim().split("\n").map((line) => auditSchema.parse(JSON.parse(line)));
}

test("cua_repl executor keeps one retained session, reuses turn metadata and rotates turns", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "cua-repl-service-lifecycle-test."));
	const config = createCuaReplFixtureConfig();
	const sessions: FakeSession[] = [];
	const executor = new CuaReplExecutor({
		stateRoot: root,
		testConfig: config,
		createSession: async () => {
			const session = new FakeSession(config);
			sessions.push(session);
			return session;
		},
	});
	try {
		const first = await executor.execute("js", { code: "first" });
		assert.equal(first.isError, false);
		assert.equal(sessions.length, 1);
		const session = sessions[0];
		assert.equal(session.calls.length, 1);
		const firstMeta = callMeta(session.calls[0]);
		assert.equal(session.calls[0].method, "js");
		assert.deepEqual(session.calls[0].args, { code: "first" });

		await executor.execute("js", { code: "second" });
		await executor.execute("js_reset", {});
		assert.equal(sessions.length, 1, "the runtime is retained across calls");
		assert.deepEqual(session.calls.map((call) => call.method), ["js", "js", "js_reset"]);
		assert.deepEqual(callMeta(session.calls[1]), firstMeta);
		assert.deepEqual(callMeta(session.calls[2]), firstMeta);

		const ended = await executor.endTurn("Stop");
		assert.ok(ended);
		assert.equal(session.closed, 0, "turn_ended does not close the runtime");
		const turnCall = session.calls.at(-1)!;
		assert.equal(turnCall.method, "turn_ended");
		assert.deepEqual(turnCall.args, {
			hook_event_name: "Stop",
			session_id: firstMeta["x-codex-turn-metadata"].session_id,
			turn_id: firstMeta["x-codex-turn-metadata"].turn_id,
		});
		assert.deepEqual(callMeta(turnCall), firstMeta);

		await executor.execute("js", { code: "next turn" });
		assert.equal(sessions.length, 1);
		const nextMeta = callMeta(session.calls.at(-1)!);
		assert.equal(nextMeta["x-codex-turn-metadata"].thread_id, firstMeta["x-codex-turn-metadata"].thread_id);
		assert.equal(nextMeta["x-codex-turn-metadata"].session_id, firstMeta["x-codex-turn-metadata"].session_id);
		assert.notEqual(nextMeta["x-codex-turn-metadata"].turn_id, firstMeta["x-codex-turn-metadata"].turn_id);

		await executor.shutdown("Interrupt");
		assert.equal(session.closed, 1);
		const shutdownCall = session.calls.at(-1)!;
		assert.equal(shutdownCall.method, "turn_ended");
		assert.deepEqual(shutdownCall.args, {
			hook_event_name: "Interrupt",
			session_id: nextMeta["x-codex-turn-metadata"].session_id,
			turn_id: nextMeta["x-codex-turn-metadata"].turn_id,
		});
		await assert.rejects(executor.execute("js", { code: "after shutdown" }), /executor is closed/);

		const records = await auditRecords(root);
		assert.equal(records.filter((record) => record.method === "js").length, 3);
		assert.equal(records.filter((record) => record.method === "js_reset").length, 1);
		assert.equal(records.filter((record) => record.method === "turn_ended").length, 2);
		assert.ok(records.every((record) => record.outcome === "ok"));
	} finally {
		await executor.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("cua_repl executor follows caller turn metadata and explicit turn_ended calls", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "cua-repl-service-external-meta-test."));
	const config = createCuaReplFixtureConfig();
	const sessions: FakeSession[] = [];
	const executor = new CuaReplExecutor({
		stateRoot: root,
		testConfig: config,
		createSession: async () => {
			const session = new FakeSession(config);
			sessions.push(session);
			return session;
		},
	});
	const callerMeta = {
		"x-codex-turn-metadata": { thread_id: "caller-thread", session_id: "caller-session", turn_id: "caller-turn" },
		extra: "preserved",
	};
	try {
		const args: CuaReplTurnEndedArguments = { hook_event_name: "Stop", session_id: "caller-session", turn_id: "caller-turn" };
		const idleEnd = await executor.callTurnEnded(args, { meta: callerMeta });
		assert.deepEqual(idleEnd.content, []);
		assert.equal(sessions.length, 0, "turn_ended alone does not start the runtime");

		await executor.execute("js", { code: "run" }, { meta: callerMeta });
		assert.equal(sessions.length, 1);
		assert.deepEqual(sessions[0].calls[0].options?.meta, callerMeta);

		const ended = await executor.callTurnEnded(args, { meta: callerMeta });
		assert.equal(ended.isError, false);
		assert.equal(sessions[0].calls.at(-1)!.method, "turn_ended");
		assert.deepEqual(sessions[0].calls.at(-1)!.args, args);
		assert.deepEqual(sessions[0].calls.at(-1)!.options?.meta, callerMeta);

		await executor.execute("js", { code: "next" }, {
			meta: { "x-codex-turn-metadata": { thread_id: "caller-thread", session_id: "caller-session", turn_id: "caller-turn-2" } },
		});
		assert.deepEqual(callMeta(sessions[0].calls.at(-1)!)["x-codex-turn-metadata"].turn_id, "caller-turn-2");
	} finally {
		await executor.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("cua_repl executor rotates sessions when the installed config changes", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "cua-repl-service-config-change-test."));
	const config = createCuaReplFixtureConfig();
	const sessions: FakeSession[] = [];
	const executor = new CuaReplExecutor({
		stateRoot: root,
		testConfig: config,
		createSession: async () => {
			const session = new FakeSession(config);
			sessions.push(session);
			return session;
		},
	});
	try {
		await executor.execute("js", { code: "one" });
		const firstMeta = callMeta(sessions[0].calls[0]);
		config.fingerprint = "new-config-fingerprint";
		await executor.execute("js", { code: "two" });
		assert.equal(sessions.length, 2);
		assert.equal(sessions[0].closed, 1);
		const secondMeta = callMeta(sessions[1].calls[0]);
		assert.notEqual(secondMeta["x-codex-turn-metadata"].turn_id, firstMeta["x-codex-turn-metadata"].turn_id);
	} finally {
		await executor.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("cua_repl executor keeps the session on official errors, disposes it on transport failures and audits both", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "cua-repl-service-error-test."));
	const config = createCuaReplFixtureConfig();
	const sessions: FakeSession[] = [];
	const executor = new CuaReplExecutor({
		stateRoot: root,
		testConfig: config,
		createSession: async () => {
			const session = new FakeSession(config);
			session.behavior = (method, args, options) => {
				if (method === "js" && args.code === "official-error") {
					return {
						content: [{ type: "text", text: "official failure" }],
						isError: true,
						brokerVersion: session.brokerVersion,
						clientBuild: session.clientBuild,
						elicitationRequests: 0,
					};
				}
				if (method === "js" && args.code === "transport-error") throw new Error("transport lost");
				if (method === "js" && args.code === "elicit") {
					return options?.onElicitation
						? Promise.resolve(options.onElicitation({
							mode: "form",
							message: "Allow Test App?",
							requestedSchema: { type: "object", properties: {} },
						})).then((response) => ({
							content: [{ type: "text", text: JSON.stringify(response) }],
							isError: false,
							brokerVersion: session.brokerVersion,
							clientBuild: session.clientBuild,
							elicitationRequests: 1,
						}))
						: Promise.resolve({
							content: [{ type: "text", text: '{"action":"cancel"}' }],
							isError: false,
							brokerVersion: session.brokerVersion,
							clientBuild: session.clientBuild,
							elicitationRequests: 1,
						});
				}
				return {
					content: [{ type: "text", text: "ok" }],
					isError: false,
					brokerVersion: session.brokerVersion,
					clientBuild: session.clientBuild,
					elicitationRequests: 0,
				};
			};
			sessions.push(session);
			return session;
		},
	});
	try {
		const officialError = await executor.execute("js", { code: "official-error" });
		assert.equal(officialError.isError, true);
		assert.equal(sessions[0].closed, 0);
		await executor.execute("js", { code: "still-alive" });
		assert.equal(sessions.length, 1);

		const elicited = await executor.execute("js", { code: "elicit" }, {
			onElicitation: (request) => {
				assert.equal(request.message, "Allow Test App?");
				return { action: "accept", content: { persist: "always" } };
			},
		});
		assert.deepEqual(elicited.content[0], {
			type: "text",
			text: '{"action":"accept","content":{"persist":"always"}}',
		});

		await assert.rejects(executor.execute("js", { code: "transport-error" }), /transport lost/);
		assert.equal(sessions[0].closed, 1);
		await executor.execute("js", { code: "recovered" });
		assert.equal(sessions.length, 2);

		const records = await auditRecords(root);
		assert.equal(records[0].outcome, "official_error");
		assert.equal(records.some((record) => record.outcome === "broker_failed"), true);
		const failed = records.find((record) => record.outcome === "broker_failed")!;
		assert.equal(failed.brokerVersion, null, "a plain transport error has no verified broker evidence");
	} finally {
		await executor.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("cua_repl status reports verification and configuration failures", async () => {
	const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cua-repl-status-test.")));
	try {
		const missing = getCuaReplStatus(path.join(root, "state"), { userHome: root, runSync: fakeCuaReplRunSync() });
		assert.equal(missing.available, false);
		assert.match(missing.error ?? "", /Official cua_repl config was not found/);

		const command = path.join(root, "bin", "node_repl.exe");
		await mkdir(path.dirname(command), { recursive: true });
		await writeFile(command, "fixture\n");
		await writeCuaReplConfigFixture(root, "9.9.9", {
			command,
			enabled: true,
			enabled_tools: ["js", "js_reset", "turn_ended"],
			env: {},
			env_vars: ["BROWSER_USE_ACCESS_VERIFYING_IDENTITY"],
			args: [],
		});
		const status = getCuaReplStatus(path.join(root, "state"), { userHome: root, runSync: fakeCuaReplRunSync(), env: {} });
		assert.equal(status.available, true);
		assert.equal(status.pluginVersion, "9.9.9");
		assert.deepEqual(status.enabledTools, ["js", "js_reset", "turn_ended"]);
		assert.equal(status.browserAccess, "local-extension");
		const hostStatus = getCuaReplStatus(path.join(root, "state"), {
			userHome: root,
			runSync: fakeCuaReplRunSync(),
			env: { BROWSER_USE_ACCESS_VERIFYING_IDENTITY: "fixture-key" },
		});
		assert.equal(hostStatus.browserAccess, "official-host");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
