import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BrokerVerificationError, type RunSync } from "../src/direct-broker.ts";
import {
	cuaReplConfigFingerprint,
	createOfficialCuaReplSession,
	prepareOfficialCuaReplLaunch,
	readOfficialCuaReplToolOverrides,
	resolveOfficialCuaReplConfig,
	type CuaReplResult,
} from "../src/cua-repl-broker.ts";
import { createCuaReplFixtureConfig, fakeCuaReplRunSync, writeCuaReplConfigFixture } from "./cua-repl-fixture.ts";

const textSchema = z.object({ type: z.literal("text"), text: z.string() });

function textOf(result: CuaReplResult): string {
	return result.content.map((block) => textSchema.parse(block).text).join("\n");
}

test("cua_repl broker preserves session state, forwards turn metadata and relays elicitation", async () => {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const server = new Server({ name: "rmcp", version: "3.5.1" }, { capabilities: { tools: { listChanged: true } } });
	const argumentsSchema = z.object({ code: z.string().optional() }).passthrough();
	const calls: Array<{ name: string; args: z.infer<typeof argumentsSchema>; meta: unknown }> = [];
	let counter = 0;
	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: [
			{
				name: "js",
				description: "fixture js",
				inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false },
			},
			{ name: "js_reset", description: "fixture reset", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
			{ name: "turn_ended", description: "fixture end", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
		],
	}));
	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const args = argumentsSchema.parse(request.params.arguments ?? {});
		calls.push({ name: request.params.name, args, meta: request.params._meta });
		if (request.params.name === "js") {
			const code = args.code ?? "";
			if (code === "elicit") {
				const response = await server.elicitInput({
					mode: "form",
					message: "Allow Codex to use Test App?",
					requestedSchema: {
						type: "object",
						properties: { persist: { type: "string", enum: ["session", "always"] } },
					},
				});
				return { content: [{ type: "text", text: JSON.stringify(response) }] };
			}
			if (code === "fail") return { content: [{ type: "text", text: "fixture failure" }], isError: true };
			if (code === "counter") {
				counter += 1;
				return { content: [{ type: "text", text: String(counter) }] };
			}
		}
		if (request.params.name === "js_reset") {
			counter = 0;
			return { content: [{ type: "text", text: "js kernel reset" }] };
		}
		return { content: [{ type: "text", text: "{}" }] };
	});
	await server.connect(serverTransport);
	const config = createCuaReplFixtureConfig();
	const session = await createOfficialCuaReplSession({
		testConfig: config,
		createTransport: () => clientTransport,
	});
	const meta = { "x-codex-turn-metadata": { thread_id: "thread-1", session_id: "session-1", turn_id: "turn-1" } };
	try {
		assert.equal(server.getClientCapabilities()?.elicitation?.form !== undefined, true);
		assert.equal(server.getClientCapabilities()?.elicitation?.url !== undefined, true);
		assert.equal(session.alive, true);
		assert.equal(session.brokerVersion, "rmcp 3.5.1");
		assert.equal(session.clientBuild, "fixture");
		const tools = await session.listTools();
		assert.deepEqual(tools.map((tool) => tool.name), ["js", "js_reset", "turn_ended"]);

		const first = await session.call("js", { code: "counter" }, { meta });
		assert.equal(first.isError, false);
		assert.equal(textOf(first), "1");
		assert.deepEqual(calls.at(-1)?.meta, meta);
		const second = await session.call("js", { code: "counter" }, { meta });
		assert.equal(textOf(second), "2");

		const elicited = await session.call("js", { code: "elicit" }, {
			meta,
			onElicitation: async (request) => {
				assert.equal(request.message, "Allow Codex to use Test App?");
				return { action: "accept", content: { persist: "always" } };
			},
		});
		assert.deepEqual(JSON.parse(textOf(elicited)), { action: "accept", content: { persist: "always" } });
		assert.equal(session.elicitationRequests, 1);

		const declined = await session.call("js", { code: "elicit" }, {
			meta,
			onElicitation: () => ({ action: "decline" }),
		});
		assert.deepEqual(JSON.parse(textOf(declined)), { action: "decline" });
		const cancelled = await session.call("js", { code: "elicit" }, { meta });
		assert.deepEqual(JSON.parse(textOf(cancelled)), { action: "cancel" });

		const failed = await session.call("js", { code: "fail" }, { meta });
		assert.equal(failed.isError, true);
		assert.equal(textOf(failed), "fixture failure");
		assert.equal(session.alive, true, "an official tool error does not tear down the runtime");
		const afterError = await session.call("js", { code: "counter" }, { meta });
		assert.equal(textOf(afterError), "3");

		const reset = await session.call("js_reset", {}, { meta });
		assert.equal(textOf(reset), "js kernel reset");
		const afterReset = await session.call("js", { code: "counter" }, { meta });
		assert.equal(textOf(afterReset), "1");

		const ended = await session.call("turn_ended", { hook_event_name: "Stop", session_id: "session-1", turn_id: "turn-1" }, { meta });
		assert.equal(textOf(ended), "{}");
	} finally {
		await session.close();
		await server.close();
	}
	assert.equal(session.alive, false);
	await assert.rejects(session.call("js", { code: "counter" }), /session is closed/);
});

test("cua_repl launch enables the local browser extension when the Codex host environment is absent", () => {
	const base = createCuaReplFixtureConfig({
		args: ["--require-browser-access", "--other-flag"],
		envVars: ["CUA_REPL_TEST_ENV", "BROWSER_USE_ACCESS_PIPE_PATH"],
		env: { CUA_REPL_TEST_CONFIG: "1" },
	});

	const local = prepareOfficialCuaReplLaunch(base, { CUA_REPL_TEST_ENV: "from-parent" });
	assert.deepEqual(local.args, ["--other-flag"]);
	assert.equal(local.browserAccess, "local-extension");
	assert.equal(local.env.CUA_REPL_TEST_ENV, "from-parent");
	assert.equal(local.env.CUA_REPL_TEST_CONFIG, "1");

	const viaParent = prepareOfficialCuaReplLaunch(base, {
		BROWSER_USE_ACCESS_PIPE_PATH: "\\\\.\\pipe\\codex-browser-access-test",
	});
	assert.deepEqual(viaParent.args, ["--require-browser-access", "--other-flag"]);
	assert.equal(viaParent.browserAccess, "official-host");
	assert.match(viaParent.env.BROWSER_USE_ACCESS_PIPE_PATH ?? "", /codex-browser-access-test$/);

	const viaConfig = prepareOfficialCuaReplLaunch({
		...base,
		env: { ...base.env, BROWSER_USE_ACCESS_EXECUTOR_ID: "fixture-executor" },
	}, {});
	assert.deepEqual(viaConfig.args, ["--require-browser-access", "--other-flag"]);
	assert.equal(viaConfig.browserAccess, "official-host");

	const emptyHost = prepareOfficialCuaReplLaunch({
		...base,
		args: ["--other-flag"],
		env: { BROWSER_USE_ACCESS_PIPE_PATH: "" },
	}, { BROWSER_USE_ACCESS_PIPE_PATH: "" });
	assert.deepEqual(emptyHost.args, ["--other-flag"]);
	assert.equal(emptyHost.browserAccess, "local-extension");
});

test("cua_repl broker launches and cleans up a real stdio server process", async () => {
	const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cua-repl-stdio-test.")));
	const script = path.join(root, "fixture-node-repl.mjs");
	await writeFile(script, [
		"import readline from 'node:readline';",
		"const rl = readline.createInterface({ input: process.stdin });",
		"function send(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }",
		"rl.on('line', (line) => {",
		"  const message = JSON.parse(line);",
		"  if (message.id === undefined) return;",
		"  if (message.method === 'initialize') {",
		"    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } } });",
		"    return;",
		"  }",
		"  if (message.method === 'tools/list') {",
		"    send({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'js', description: 'fixture', inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false } }] } });",
		"    return;",
		"  }",
		"  if (message.method === 'tools/call') {",
		"    send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ name: message.params.name, meta: message.params._meta, args: message.params.arguments }) }] } });",
		"    return;",
		"  }",
		"  send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });",
		"});",
		"rl.on('close', () => process.exit(0));",
	].join("\n"));
	const config = createCuaReplFixtureConfig({ command: process.execPath, args: [script], fingerprint: "stdio-fixture" });
	let spawnedPid: number | undefined;
	const session = await createOfficialCuaReplSession({
		testConfig: config,
		onSpawn: (pid) => { spawnedPid = pid; },
	});
	try {
		assert.ok(spawnedPid);
		assert.equal(session.pid, spawnedPid);
		assert.equal(session.brokerVersion, "fixture 1.0.0");
		const meta = { "x-codex-turn-metadata": { session_id: "s", turn_id: "t" } };
		const result = await session.call("js", { code: "1 + 1" }, { meta });
		assert.deepEqual(JSON.parse(textOf(result)), { name: "js", meta, args: { code: "1 + 1" } });
	} finally {
		await session.close();
		await rm(root, { recursive: true, force: true });
	}
	assert.equal(session.pid, null);
	assert.ok(spawnedPid);
	await assert.rejects(async () => {
		process.kill(spawnedPid, 0);
	});
});

test("cua_repl config discovery picks the newest enabled unified plugin and parses tool overrides", async () => {
	const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cua-repl-discovery-test.")));
	try {
		const command = path.join(root, "bin", "node_repl.exe");
		await mkdir(path.dirname(command), { recursive: true });
		await writeFile(command, "fixture\n");
		const overrides = JSON.stringify({
			server_instructions: "Use cua_repl.",
			tools: {
				js: { description: "Live js description", field_descriptions: { code: "Live code field" } },
				js_reset: { description: "Live reset description" },
			},
		});
		const serverConfig = {
			command,
			args: ["--require-browser-access"],
			enabled: true,
			enabled_tools: ["js", "js_reset", "turn_ended", "js_add_node_module_dir"],
			disabled_tools: ["js_add_node_module_dir"],
			startup_timeout_sec: 7,
			tool_timeout_sec: 3,
			env_vars: ["CUA_REPL_TEST_ENV"],
			env: { NODE_REPL_TOOL_OVERRIDES: overrides, CUA_REPL_TEST_CONFIG: "1" },
		};
		const older = await writeCuaReplConfigFixture(root, "1.0.0", serverConfig);
		const newer = await writeCuaReplConfigFixture(root, "2.0.0", serverConfig);
		const oldTime = new Date(Date.now() - 60_000);
		const newTime = new Date();
		await utimes(older, oldTime, oldTime);
		await utimes(newer, newTime, newTime);

		const config = resolveOfficialCuaReplConfig({ userHome: root, runSync: fakeCuaReplRunSync() });
		assert.equal(config.pluginVersion, "2.0.0");
		assert.equal(config.configPath, newer);
		assert.equal(config.command, command);
		assert.deepEqual(config.args, ["--require-browser-access"]);
		assert.deepEqual(config.enabledTools, ["js", "js_reset", "turn_ended"]);
		assert.deepEqual(config.envVars, ["CUA_REPL_TEST_ENV"]);
		assert.equal(config.env.CUA_REPL_TEST_CONFIG, "1");
		assert.equal(config.startupTimeoutMs, 7000);
		assert.equal(config.toolTimeoutMs, 3000);
		assert.deepEqual(config.overrides, {
			serverInstructions: "Use cua_repl.",
			jsDescription: "Live js description",
			jsFieldDescriptions: { code: "Live code field" },
			jsResetDescription: "Live reset description",
		});
		assert.deepEqual(readOfficialCuaReplToolOverrides({ userHome: root }), config.overrides);
		assert.equal(cuaReplConfigFingerprint({ userHome: root }), config.fingerprint);

		await writeCuaReplConfigFixture(root, "3.0.0", { ...serverConfig, enabled: false });
		assert.throws(
			() => resolveOfficialCuaReplConfig({ userHome: root, runSync: fakeCuaReplRunSync() }),
			/disabled/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("cua_repl config overrides and missing configs fail closed", async () => {
	const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cua-repl-override-test.")));
	try {
		const command = path.join(root, "node_repl.exe");
		await writeFile(command, "fixture\n");
		const configPath = path.join(root, "custom.mcp.json");
		await writeFile(configPath, JSON.stringify({
			mcpServers: {
				cua_repl: { command, enabled: true, env: {}, args: [] },
			},
		}));
		const config = resolveOfficialCuaReplConfig({ configPath, runSync: fakeCuaReplRunSync() });
		assert.equal(config.configPath, configPath);
		assert.equal(config.pluginVersion, undefined);
		assert.deepEqual(config.enabledTools, ["js", "js_reset", "turn_ended"]);
		assert.throws(
			() => resolveOfficialCuaReplConfig({ userHome: root }),
			/Official cua_repl config was not found/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

const signatureTest = process.platform === "win32" || process.platform === "darwin" ? test : test.skip;

signatureTest("cua_repl rejects a binary without the official OpenAI signature", async () => {
	const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cua-repl-signature-test.")));
	try {
		const command = path.join(root, "node_repl.exe");
		await writeFile(command, "fixture\n");
		const configPath = path.join(root, "invalid-signature.mcp.json");
		await writeFile(configPath, JSON.stringify({
			mcpServers: { cua_repl: { command, enabled: true, env: {}, args: [] } },
		}));
		const runSync: RunSync = (call, args) => {
			if (call === "/usr/bin/codesign") {
				return args[0] === "--verify"
					? { status: 1, stdout: "", stderr: "invalid signature" }
					: { status: 0, stdout: "", stderr: "TeamIdentifier=NOTOPENAI\n" };
			}
			return { status: 1, stdout: "NotSigned|", stderr: "" };
		};
		assert.throws(
			() => resolveOfficialCuaReplConfig({ configPath, runSync }),
			(error) => {
				if (!(error instanceof BrokerVerificationError)) return false;
				return /Signature verification failed/.test(error.message);
			},
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
