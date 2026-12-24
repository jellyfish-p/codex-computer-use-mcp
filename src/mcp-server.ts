#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ErrorCode,
	ListToolsRequestSchema,
	McpError,
	type CallToolRequest,
	type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { CuaReplExecutor, getCuaReplToolOverrides, type CuaReplTurnEndedArguments } from "./cua-repl-service.ts";
import type { CuaReplResult } from "./cua-repl-broker.ts";
import { cuaReplToolSpecs } from "./cua-repl-tools.ts";
import { getDirectStatus } from "./direct-service.ts";
import { forwardOfficialElicitationToMcpClient } from "./mcp-elicitation.ts";
import { hostPlatform } from "./platform.ts";
import { DirectSessionExecutor } from "./session-executor.ts";
import type { JsonObject } from "./tools.ts";
import { PACKAGE_VERSION } from "./version.ts";

const cliArgs = process.argv.slice(2);
if (cliArgs.length > 0) {
	if (cliArgs.length === 1 && cliArgs[0] === "--status") {
		console.log(JSON.stringify(getDirectStatus(), null, 2));
		process.exit(0);
	}
	console.error("Usage: codex-computer-use-mcp [--status]");
	process.exit(1);
}

const server = new Server(
	{ name: "codex-computer-use-mcp", version: PACKAGE_VERSION },
	{ capabilities: { tools: {} } },
);
const platform = hostPlatform();
const sessionExecutor = new DirectSessionExecutor({ idleTimeoutMs: 120_000, platform });
const cuaReplExecutor = new CuaReplExecutor();
server.onclose = () => {
	void Promise.allSettled([sessionExecutor.close(), cuaReplExecutor.shutdown("Interrupt")]).then((results) => {
		if (results.some((result) => result.status === "rejected")) process.exitCode = 1;
	});
};

const toolDefinitions = platform.methods.map((method) => ({
	name: method,
	description: platform.metadata[method].description,
	inputSchema: platform.inputSchemas[method],
	annotations: platform.metadata[method].annotations,
}));
const cuaReplToolDefinitions = cuaReplToolSpecs(getCuaReplToolOverrides()).map((spec) => {
	const definition = {
		name: spec.name,
		description: spec.description,
		inputSchema: spec.inputSchema,
		annotations: spec.annotations,
	};
	return spec.meta ? { ...definition, _meta: spec.meta } : definition;
});
const statusToolDefinition = {
	name: "computer_use_status",
	title: "Computer Use Status",
	description: "Show Computer Use status.",
	inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
	annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const jsonObjectSchema = z.record(z.string(), z.json());
const jsArgumentsSchema = z.object({
	code: z.string(),
	timeout_ms: z.number().int().min(1).optional(),
	title: z.string().min(1).max(80).optional(),
}).strict();
const emptyArgumentsSchema = z.object({}).strict();
const turnEndedArgumentsSchema = z.object({
	hook_event_name: z.string().min(1),
	session_id: z.string().min(1),
	turn_id: z.string().min(1),
}).strict();

server.setRequestHandler(ListToolsRequestSchema, () => Promise.resolve({
	tools: [...toolDefinitions, ...cuaReplToolDefinitions, statusToolDefinition],
}));

function cuaReplResultToCallToolResult(response: CuaReplResult): CallToolResult {
	const result: CallToolResult = {
		// SAFETY: node_repl returns MCP CallToolResult content blocks; the cua_repl broker verifies the JSON object envelope.
		content: response.content as CallToolResult["content"],
		isError: response.isError,
	};
	const structuredContent = jsonObjectSchema.safeParse(response.structuredContent);
	if (structuredContent.success) result.structuredContent = structuredContent.data;
	const meta = jsonObjectSchema.safeParse(response.meta);
	if (meta.success) result._meta = meta.data;
	return result;
}

function forwardedMeta(raw: CallToolRequest["params"]["_meta"]): JsonObject | undefined {
	const parsed = jsonObjectSchema.safeParse(raw);
	return parsed.success ? parsed.data : undefined;
}

server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
	if (request.params.name === statusToolDefinition.name) {
		const status = getDirectStatus();
		return { content: [{ type: "text", text: JSON.stringify(status, null, 2) }], structuredContent: status };
	}

	const onElicitation = (elicitation: Parameters<typeof forwardOfficialElicitationToMcpClient>[1]) =>
		forwardOfficialElicitationToMcpClient(server, elicitation, extra.signal);
	const meta = forwardedMeta(request.params._meta);
	if (request.params.name === "js" || request.params.name === "js_reset") {
		try {
			const args = request.params.name === "js"
				? jsArgumentsSchema.parse(request.params.arguments ?? {})
				: emptyArgumentsSchema.parse(request.params.arguments ?? {});
			const response = await cuaReplExecutor.execute(request.params.name, args, {
				meta,
				signal: extra.signal,
				onElicitation,
			});
			return cuaReplResultToCallToolResult(response);
		} catch (error) {
			return {
				content: [{ type: "text", text: error instanceof Error ? error.message : "Official cua_repl failed" }],
				isError: true,
			};
		}
	}
	if (request.params.name === "turn_ended") {
		try {
			const args: CuaReplTurnEndedArguments = turnEndedArgumentsSchema.parse(request.params.arguments ?? {});
			const response = await cuaReplExecutor.callTurnEnded(args, {
				meta,
				signal: extra.signal,
				onElicitation,
			});
			return cuaReplResultToCallToolResult(response);
		} catch (error) {
			return {
				content: [{ type: "text", text: error instanceof Error ? error.message : "Official cua_repl turn_ended failed" }],
				isError: true,
			};
		}
	}
	if (!platform.isMethod(request.params.name)) {
		throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
	}

	try {
		const args = z.record(z.string(), z.json()).parse(request.params.arguments ?? {});
		const response = await sessionExecutor.execute(request.params.name, args, {
			signal: extra.signal,
			onElicitation,
		});
		const result: CallToolResult = {
			// SAFETY: app-server returns MCP CallToolResult content blocks; the broker already verifies the JSON object envelope.
			content: response.content as CallToolResult["content"],
			isError: response.isError,
		};
		const structuredContent = z.record(z.string(), z.json()).safeParse(response.structuredContent);
		if (structuredContent.success) result.structuredContent = structuredContent.data;
		return result;
	} catch (error) {
		return {
			content: [{ type: "text", text: error instanceof Error ? error.message : "Direct Computer Use failed" }],
			isError: true,
		};
	}
});

await server.connect(new StdioServerTransport());
