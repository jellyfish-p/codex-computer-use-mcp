import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { createOfficialCuaReplSession, type CuaReplResult } from "../src/cua-repl-broker.ts";

const windowsTest = process.platform === "win32" ? test : test.skip;
const textSchema = z.object({ type: z.literal("text"), text: z.string() });

function textOf(result: CuaReplResult): string {
	return result.content.map((block) => textSchema.parse(block).text).join("\n");
}

windowsTest("official signed cua_repl persists bindings, resets and accepts turn_ended without UI input", async () => {
	const session = await createOfficialCuaReplSession();
	const meta = { "x-codex-turn-metadata": { thread_id: "live-thread", session_id: "live-session", turn_id: "live-turn" } };
	try {
		assert.equal(session.alive, true);
		assert.match(session.brokerVersion, /^rmcp \d/);
		const state = await session.call("js", {
			code: "var state = await cua.getState();",
			title: "Inspecting available apps",
		}, { meta });
		assert.equal(state.isError, false);
		assert.match(textOf(state), /## Computer Use/);
		assert.ok(state.content.some((block) => textSchema.parse(block).text.length > 0));

		const persisted = await session.call("js", {
			code: "nodeRepl.write(typeof state)",
			title: "Checking persistent bindings",
		}, { meta });
		assert.equal(persisted.isError, false);
		assert.equal(textOf(persisted), "object");

		const reset = await session.call("js_reset", {}, { meta });
		assert.equal(reset.isError, false);
		assert.equal(textOf(reset), "js kernel reset");

		const reinitialized = await session.call("js", {
			code: "await cua.getState()",
			title: "Reinitializing available apps",
		}, { meta });
		assert.equal(reinitialized.isError, false);
		assert.match(textOf(reinitialized), /## Computer Use/);
		const afterReset = await session.call("js", {
			code: "nodeRepl.write(typeof state)",
			title: "Checking discarded bindings",
		}, { meta });
		assert.equal(textOf(afterReset), "undefined");

		const ended = await session.call("turn_ended", {
			hook_event_name: "Stop",
			session_id: "live-session",
			turn_id: "live-turn",
		}, { meta });
		assert.equal(ended.isError, false);
		assert.equal(textOf(ended), "{}");
	} finally {
		await session.close();
	}
	assert.equal(session.alive, false);
});
