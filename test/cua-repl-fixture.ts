import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RunSync } from "../src/direct-broker.ts";
import { CUA_REPL_CONFIG_RELATIVE_PATH, type ResolvedCuaReplConfig } from "../src/cua-repl-broker.ts";
import type { JsonObject } from "../src/tools.ts";

export function createCuaReplFixtureConfig(overrides: Partial<ResolvedCuaReplConfig> = {}): ResolvedCuaReplConfig {
	return {
		configPath: "/fixture/26.1218.51550/.mcp.json",
		pluginVersion: "fixture",
		fingerprint: "fixture-fingerprint",
		command: "/fixture/node_repl",
		args: [],
		env: {},
		envVars: [],
		enabledTools: ["js", "js_reset", "turn_ended"],
		startupTimeoutMs: 2_000,
		overrides: {},
		...overrides,
	};
}

export async function writeCuaReplConfigFixture(userHome: string, version: string, serverConfig: JsonObject): Promise<string> {
	const directory = path.join(userHome, CUA_REPL_CONFIG_RELATIVE_PATH, version);
	await mkdir(directory, { recursive: true });
	const configPath = path.join(directory, ".mcp.json");
	await writeFile(configPath, JSON.stringify({ mcpServers: { cua_repl: serverConfig } }));
	return configPath;
}

export function fakeCuaReplRunSync(): RunSync {
	return (command, args) => {
		if (command === "/usr/bin/codesign") {
			return args[0] === "--verify"
				? { status: 0, stdout: "", stderr: "" }
				: { status: 0, stdout: "", stderr: "TeamIdentifier=2DC432GLL2\n" };
		}
		if (args.some((arg) => arg.includes("Get-AuthenticodeSignature"))) {
			return { status: 0, stdout: 'Valid|CN=OpenAI, O="OpenAI OpCo, LLC"', stderr: "" };
		}
		return { status: 0, stdout: "", stderr: "" };
	};
}
