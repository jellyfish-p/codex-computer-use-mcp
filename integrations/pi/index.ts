import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  getAgentDir,
  truncateHead,
  type ExtensionAPI,
  type ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { CuaReplExecutor, getCuaReplToolOverrides } from "../../dist/cua-repl-service.js";
import { cuaReplToolSpec } from "../../dist/cua-repl-tools.js";
import { getDirectStatus } from "../../dist/direct-service.js";
import {
  type DirectBrokerElicitationRequest,
  type DirectBrokerElicitationResponse,
} from "../../dist/direct-broker.js";
import { hostPlatform, type ComputerUsePlatform } from "../../dist/platform.js";
import { DirectSessionExecutor } from "../../dist/session-executor.js";
import { type DirectMethod, type JsonObject } from "../../dist/tools.js";

const jsonObjectSchema = z.record(z.string(), z.json());

// Unlike namespace.instructions, tool guidelines also reach direct-tool sessions.
const computerUseGuidelines = [
  "Before desktop interaction, read the computer-use skill when available. Computer Use tools can be called directly; codemode is optional.",
  "Computer Use: inspect the intended app/window before acting, resolve ambiguous targets, verify input focus before typing, then refresh after each state-dependent action. If an action's outcome is unknown, inspect before retrying; stop on user cancellation or denied approval.",
];

export const COMPUTER_USE_NAMESPACE: ToolNamespace = {
  name: "computer_use",
  description: "OpenAI's official signed macOS Computer Use. Inspect the intended app with get_app_state, make one state-dependent action, then refresh before deciding the next step.",
  instructions: `Call the computer_use_<method> tools directly; a script executor is not required. Optional script composition example:

const state = await tools.computer_use_get_app_state({ app: "TextEdit" });
text(state.text);
if (state.screenshot) image(state.screenshot);

Inspect that output before choosing a target. Verify focus before typing and refresh state after each state-dependent action. Read the computer-use skill for platform-specific workflow and recovery.
get_app_state resolves to { app, text, screenshot }. text is the accessibility tree; after the first inspection it may be a diff, so pass disableDiff: true for a fresh full tree. screenshot is an image block for image(), or null.
Take element_index values from the latest get_app_state text, and inspect again after acting.
Calls run one at a time, in request order.
list_apps resolves to the official text inventory. A failed call rejects with the official error text.`,
};

export const WINDOWS_COMPUTER_USE_NAMESPACE: ToolNamespace = {
  name: "computer_use",
  description: "OpenAI's official signed Windows Computer Use. Choose the intended returned window, inspect it with get_window_state, make one state-dependent action, then refresh before deciding the next step.",
  instructions: `Call the computer_use_<method> tools directly; a script executor is not required. Optional script composition example:

const { apps } = await tools.computer_use_list_apps({});
text(apps);

Inspect that inventory and choose the task-specific returned window, resolving ambiguity rather than taking the first one. Pass that object unchanged to tools.computer_use_get_window_state({ window, include_text: true }). In codemode, emit state.accessibility?.tree with text() and each non-null state.screenshots[].image with image(), then inspect the output before choosing an action. Use store()/load() for small JSON references across scripts; local variables do not persist.
Verify the editable region and focus before typing; refresh state after each state-dependent action. Inspect unknown outcomes before retrying and stop on user cancellation or denied approval. Read the computer-use skill for platform-specific recovery.

list_apps resolves to { apps } and list_windows to { windows }. A window is { app, id, title }; pass it unchanged as the window argument of later calls, and use launch_app for an app without an open window.
get_window_state resolves to { window, accessibility, screenshots }. accessibility.tree is the indexed element tree when include_text is true; each screenshot carries an image block for image() plus its id, size and origin. Take element_index values from the latest get_window_state, and inspect again after acting.
scroll takes a window-relative x, y start point and scrollX, scrollY deltas. press_key uses keysym names such as Return, Tab or Control_L+a.
Calls run one at a time, in request order. The first use of an app asks for approval in Pi. A failed call rejects with the official error text.
Pi keeps the Computer Use turn open while the task is running, including pauses between calls, and releases it when the agent settles, is cancelled or shuts down. Request timeouts and failures still close the session. Observe again after UI changes or session loss; a retained turn does not make old element indexes or screenshots current.`,
};

export function computerUseNamespace(platform: ComputerUsePlatform): ToolNamespace {
  return platform.name === "windows" ? WINDOWS_COMPUTER_USE_NAMESPACE : COMPUTER_USE_NAMESPACE;
}

export function computerUseToolName(method: DirectMethod): string {
  return `computer_use_${method}`;
}

export const CUA_REPL_NAMESPACE: ToolNamespace = {
  name: "cua_repl",
  description: "Official Codex cua_repl persistent JavaScript runtime for native app and browser UI inspection and operation.",
  instructions: `Prefer cua_repl_js when the official Codex unified-computer-use runtime is available; the typed computer_use_<method> tools remain available as a fallback.

On the first cua_repl_js call of a turn or after resetting the runtime, execute exactly one of the official API calls returned by the returned documentation, optionally assigning its result to a variable, for example:

const state = await cua.getState();
text(state);

Do not add other API calls, waits, or snapshots to that first call. Read the returned documentation before continuing, and use only the APIs it describes. JavaScript variables persist across cua_repl_js calls in this session. Use cua_repl_js_reset to discard JavaScript bindings without closing apps or tabs. Each call returns text and any emitted images; inspect them before acting and stop on user cancellation or denied approval.

Browser access automatically uses the Codex browser host when its per-session BROWSER_USE_ACCESS_* environment is present and otherwise uses the official local browser-extension backend. In local-extension mode a supported Chromium browser with the official browser extension must be running. If cua.getState().browsers is empty and browser work is needed, use the official approval flow with cua.computer.launch_app (for example { app: "MSEdge" } on Windows), wait briefly, then refresh cua.getState(). Do not install or repair the browser extension or native host yourself; report unavailable browser access plainly.`,
};

const cuaReplGuidelines = [
  "Before desktop interaction, read the computer-use skill when available. Prefer cua_repl_js for native Codex computer use when the official runtime is available; typed computer_use_<method> tools remain a fallback.",
  "On the first cua_repl_js call, or after cua_repl_js_reset, execute exactly one official API call such as await cua.getState(); do not add other API calls, waits, or snapshots. Read the returned documentation before continuing.",
  "cua_repl_js keeps JavaScript bindings across calls. Use cua_repl_js_reset to discard bindings; it does not close apps or tabs. cua_repl ends each turn with turn_ended and releases its runtime on session shutdown.",
  "Browser access falls back to the local official browser extension when the Codex browser-host environment is absent. If cua.getState().browsers is empty and browser work is needed, request the installed supported browser through cua.computer.launch_app (official approval), wait briefly, then refresh. Do not install or repair the browser extension or native host yourself; report unavailable browser access plainly.",
];

export function cuaReplPiToolName(method: "js" | "js_reset"): string {
  return `cua_repl_${method}`;
}

const imageBlockSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "data", "mimeType"],
  properties: {
    type: { type: "string", const: "image" },
    data: { type: "string" },
    mimeType: { type: "string" },
  },
} as const;

const appStateOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["app", "text", "screenshot"],
  properties: {
    app: { type: "string" },
    text: { type: "string", description: "Accessibility tree, or a diff after the first inspection" },
    screenshot: { anyOf: [imageBlockSchema, { type: "null" }] },
  },
} as const;

const windowSchema = {
  type: "object",
  required: ["app", "id"],
  properties: {
    app: { type: "string", description: "App identifier that owns the window" },
    id: { type: "integer", description: "Opaque window identifier" },
    title: { type: "string" },
  },
} as const;

const windowStateOutputSchema = {
  type: "object",
  required: ["window", "accessibility", "screenshots"],
  properties: {
    window: windowSchema,
    accessibility: {
      anyOf: [
        {
          type: "object",
          required: ["tree"],
          properties: {
            tree: { type: "string", description: "Indexed accessibility tree" },
            focused_element: { type: "string" },
            selected_text: { type: "string" },
            selected_elements: { type: "array", items: { type: "string" } },
            document_text: { type: "string" },
          },
        },
        { type: "null" },
      ],
    },
    screenshots: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "image"],
        properties: {
          id: { type: "string" },
          zIndex: { type: "number" },
          width: { type: "number" },
          height: { type: "number" },
          originX: { type: "number" },
          originY: { type: "number" },
          image: { anyOf: [imageBlockSchema, { type: "null" }] },
        },
      },
    },
  },
} as const;

const appListOutputSchema = {
  type: "object",
  required: ["apps"],
  properties: {
    apps: {
      type: "array",
      items: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string" },
          displayName: { type: "string" },
          isRunning: { type: "boolean" },
          lastUsedDate: { type: "string" },
          useCount: { type: "number" },
          windows: { type: "array", items: windowSchema },
        },
      },
    },
  },
} as const;

const windowListOutputSchema = {
  type: "object",
  required: ["windows"],
  properties: { windows: { type: "array", items: windowSchema } },
} as const;

const windowOutputSchema = {
  type: "object",
  required: ["window"],
  properties: { window: windowSchema },
} as const;

function outputSchemaFor(platform: ComputerUsePlatform, method: DirectMethod): object | undefined {
  if (platform.name !== "windows") return method === "get_app_state" ? appStateOutputSchema : undefined;
  switch (method) {
    case "get_window_state": return windowStateOutputSchema;
    case "list_apps": return appListOutputSchema;
    case "list_windows": return windowListOutputSchema;
    case "get_window": return windowOutputSchema;
    default: return undefined;
  }
}

interface PiContentResult {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  fullOutputPath?: string;
}

export async function toPiContent(content: JsonObject[]): Promise<PiContentResult> {
  const textBlocks = content.filter((block) => block.type !== "image").map((block) => String(block.text ?? ""));
  const fullText = textBlocks.join("\n\n");
  const aggregate = truncateHead(fullText, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  if (!aggregate.truncated) {
    return {
      content: content.map((block) => block.type === "image"
        ? { type: "image", data: String(block.data), mimeType: String(block.mimeType) }
        : { type: "text", text: String(block.text ?? "") }),
    };
  }

  const tempDir = await mkdtemp(path.join(tmpdir(), "pi-computer-use-"));
  const fullOutputPath = path.join(tempDir, "output.txt");
  await writeFile(fullOutputPath, fullText, { encoding: "utf8", mode: 0o600 });
  const suffix = `\n\n[Official Computer Use text truncated: showing ${aggregate.outputLines} of ${aggregate.totalLines} lines (${formatSize(aggregate.outputBytes)} of ${formatSize(aggregate.totalBytes)}). Full output saved to: ${fullOutputPath}]`;
  const result: PiContentResult = { content: [], fullOutputPath };
  let textIndex = 0;
  let textOffset = 0;
  let noticeAdded = false;
  for (const block of content) {
    if (block.type === "image") {
      result.content.push({ type: "image", data: String(block.data), mimeType: String(block.mimeType) });
      continue;
    }
    const blockText = String(block.text ?? "");
    const start = textOffset + (textIndex > 0 ? 2 : 0);
    const end = start + blockText.length;
    const retained = aggregate.content.length > start
      ? blockText.slice(0, Math.min(end, aggregate.content.length) - start)
      : "";
    const cutoffHere: boolean = !noticeAdded && aggregate.content.length < end;
    if (retained || cutoffHere) {
      result.content.push({ type: "text", text: `${retained}${cutoffHere ? suffix : ""}` });
      noticeAdded ||= cutoffHere;
    }
    textOffset = end;
    textIndex += 1;
  }
  return result;
}

interface PiElicitationContext {
  hasUI: boolean;
  ui: {
    select(title: string, options: string[]): Promise<string | undefined>;
    editor(title: string, prefill?: string): Promise<string | undefined>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
}

const approvalPersistLabels = new Map([
  ["session", "Allow for this session"],
  ["always", "Always allow"],
]);
const approvalSchema = z.object({
  properties: z.object({ persist: z.object({ enum: z.array(z.string().min(1)).min(1) }) }),
});
const approvalMetaPersistSchema = z.object({
  persist: z.union([
    z.array(z.string().min(1)).min(1),
    z.string().min(1).transform((value) => [value]),
  ]),
});

/** Official approvals carry persistence either in the schema or in `_meta.persist`. */
function approvalPersistOptions(request: DirectBrokerElicitationRequest): string[] | undefined {
  const meta = jsonObjectSchema.safeParse(request._meta);
  if (!meta.success || meta.data.codex_approval_kind === undefined) return undefined;
  const schema = approvalSchema.safeParse(request.requestedSchema);
  if (schema.success) return schema.data.properties.persist.enum;
  const metaPersist = approvalMetaPersistSchema.safeParse(meta.data);
  return metaPersist.success ? metaPersist.data.persist : undefined;
}

export async function handleOfficialElicitation(
  request: DirectBrokerElicitationRequest,
  ctx: PiElicitationContext,
  openUrl: (url: string) => Promise<boolean>,
): Promise<DirectBrokerElicitationResponse> {
  if (!ctx.hasUI) return { action: "cancel" };
  const message = request.message ?? "Official Computer Use requests input";

  if (request.mode === "url") {
    if (!request.url) return { action: "cancel" };
    const choice = await ctx.ui.select(`${message}\n${request.url}`, ["Open URL", "Decline", "Cancel"]);
    if (choice === "Decline") return { action: "decline" };
    if (choice !== "Open URL") return { action: "cancel" };
    if (!await openUrl(request.url)) {
      ctx.ui.notify("Could not open the official Computer Use URL.", "error");
      return { action: "cancel" };
    }
    return { action: "accept" };
  }

  if (request.mode !== undefined && request.mode !== "form" && request.mode !== "openai/form") {
    ctx.ui.notify(`Official Computer Use sent an unsupported elicitation mode: ${request.mode}`, "warning");
    return { action: "cancel" };
  }
  const persistOptions = request.mode === "openai/form" ? undefined : approvalPersistOptions(request);
  if (persistOptions) {
    const labels = persistOptions.map((option) => approvalPersistLabels.get(option) ?? `Allow (${option})`);
    const choice = await ctx.ui.select(message, [...labels, "Decline", "Cancel"]);
    if (choice === "Decline") return { action: "decline" };
    const index = choice === undefined ? -1 : labels.indexOf(choice);
    if (index < 0) return { action: "cancel" };
    return { action: "accept", content: { persist: persistOptions[index] } };
  }
  const openAiForm = request.mode === "openai/form";
  if (request.requestedSchema === undefined || (!openAiForm && !jsonObjectSchema.safeParse(request.requestedSchema).success)) {
    return { action: "cancel" };
  }
  const choice = await ctx.ui.select(message, ["Respond", "Decline", "Cancel"]);
  if (choice === "Decline") return { action: "decline" };
  if (choice !== "Respond") return { action: "cancel" };
  const title = `${message}\nSchema: ${JSON.stringify(request.requestedSchema)}`;
  let prefill = "{}";
  while (true) {
    const edited = await ctx.ui.editor(title, prefill);
    if (edited === undefined) return { action: "cancel" };
    prefill = edited;
    try {
      const parsed = JSON.parse(edited);
      const content = openAiForm ? parsed : jsonObjectSchema.parse(parsed);
      return { action: "accept", content };
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : "Response must be valid JSON", "error");
    }
  }
}

type ComputerUseSession = Pick<DirectSessionExecutor, "execute" | "close">;
type CuaReplSession = Pick<CuaReplExecutor, "execute" | "endTurn" | "shutdown">;

export default function directComputerUse(
  pi: ExtensionAPI,
  session: ComputerUseSession = new DirectSessionExecutor({ turnIdleMs: null }),
  platform: ComputerUsePlatform = hostPlatform(),
  cuaRepl?: CuaReplSession,
) {
  const stateRoot = process.env.CODEX_COMPUTER_USE_HOME || path.join(getAgentDir(), "direct-computer-use");
  const repl = cuaRepl ?? new CuaReplExecutor({ stateRoot });
  const toolNames = platform.methods.map(computerUseToolName);
  const cuaReplToolNames = [cuaReplPiToolName("js"), cuaReplPiToolName("js_reset")];
  const cuaReplOverrides = getCuaReplToolOverrides(stateRoot);
  const namespace = computerUseNamespace(platform);
  const openUrl = async (url: string, signal: AbortSignal | undefined): Promise<boolean> => {
    const [command, args] = process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : ["/usr/bin/open", ["--", url]];
    return (await pi.exec(command, args, { signal, timeout: 15_000 })).code === 0;
  };

  pi.registerCommand("computer-use-status", {
    description: "Show Computer Use status",
    handler: async (_args, ctx) => {
      ctx.ui.notify(JSON.stringify(getDirectStatus(stateRoot, platform), null, 2), "info");
    },
  });

  for (const method of platform.methods) {
    const outputSchema = outputSchemaFor(platform, method);
    pi.registerTool({
      name: computerUseToolName(method),
      label: `Computer Use ${method}`,
      description: platform.metadata[method].description,
      promptGuidelines: computerUseGuidelines,
      // SAFETY: Pi accepts standard JSON Schema objects as custom-tool parameter schemas.
      parameters: platform.inputSchemas[method] as any,
      // SAFETY: Pi accepts standard JSON Schema objects as custom-tool output schemas.
      outputSchema: outputSchema as any,
      exposure: "codemode",
      namespace,
      annotations: platform.metadata[method].annotations,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const args = jsonObjectSchema.parse(params);
        const response = await session.execute(method, args, {
          stateRoot,
          signal,
          platform,
          supportsOpenAiFormElicitation: true,
          onElicitation: (request) => handleOfficialElicitation(request, ctx, (url) => openUrl(url, signal)),
        });
        const text = response.content
          .filter((block) => block.type !== "image")
          .map((block) => String(block.text ?? ""))
          .join("\n");
        if (response.isError) throw new Error(text || "Official Computer Use returned an error");
        const rendered = await toPiContent(response.content);
        const details: JsonObject = {};
        if (rendered.fullOutputPath) details.fullOutputPath = rendered.fullOutputPath;
        if (platform.name === "windows") {
          // The official JavaScript result is already the structured value.
          const structured = jsonObjectSchema.safeParse(response.structuredContent);
          return outputSchema && structured.success
            ? { content: rendered.content, details, structuredContent: structured.data }
            : { content: rendered.content, details };
        }
        if (method !== "get_app_state") return { content: rendered.content, details };
        const screenshot = response.content.find((block) => block.type === "image");
        return {
          content: rendered.content,
          details,
          structuredContent: {
            app: String(args.app),
            text,
            screenshot: screenshot
              ? { type: "image", data: String(screenshot.data), mimeType: String(screenshot.mimeType) }
              : null,
          },
        };
      },
    });
  }

  for (const method of ["js", "js_reset"] as const) {
    const spec = cuaReplToolSpec(method, cuaReplOverrides);
    pi.registerTool({
      name: cuaReplPiToolName(method),
      label: `Cua Repl ${method === "js" ? "JS" : "Reset"}`,
      description: spec.description,
      promptGuidelines: cuaReplGuidelines,
      // SAFETY: Pi accepts standard JSON Schema objects as custom-tool parameter schemas.
      parameters: spec.inputSchema as any,
      exposure: "codemode",
      namespace: CUA_REPL_NAMESPACE,
      // SAFETY: Pi's tool annotation shape matches the official MCP annotation keys.
      annotations: spec.annotations as any,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const args = jsonObjectSchema.parse(params);
        const response = await repl.execute(method, args, {
          signal,
          onElicitation: (request) => handleOfficialElicitation(request, ctx, (url) => openUrl(url, signal)),
        });
        const text = response.content
          .filter((block) => block.type !== "image")
          .map((block) => String(block.text ?? ""))
          .join("\n");
        if (response.isError) throw new Error(text || "Official cua_repl returned an error");
        const rendered = await toPiContent(response.content);
        const details: JsonObject = {};
        if (rendered.fullOutputPath) details.fullOutputPath = rendered.fullOutputPath;
        return { content: rendered.content, details };
      },
    });
  }

  let reachabilityChecked = false;
  pi.on("session_start", () => { reachabilityChecked = false; });
  pi.on("before_agent_start", (_event, ctx) => {
    if (reachabilityChecked) return;
    reachabilityChecked = true;
    const active = pi.getActiveTools();
    if (active.includes("codemode") || [...toolNames, ...cuaReplToolNames].some((name) => active.includes(name))) return;
    ctx.ui.notify(
      "Computer Use tools are not active. Add cua_repl_js/cua_repl_js_reset or computer_use_<method> to defaultTools in settings.json (see README) or enable codemode.",
      "warning",
    );
  });
  pi.on("agent_settled", (event) => {
    void session.close().catch(() => undefined);
    void repl.endTurn(event.aborted ? "Interrupt" : "Stop").catch(() => undefined);
  });
  pi.on("session_shutdown", async () => {
    await Promise.allSettled([session.close(), repl.shutdown("Interrupt")]);
  });
}
