---
name: computer-use
description: Inspect or operate Windows and macOS desktop apps and browsers in Pi using the official Codex cua_repl runtime or its typed Computer Use fallback, including reading screenshots and accessibility trees.
---

# Computer Use

Prefer the native `cua_repl` runtime when `cua_repl_js` is available. Use the typed `computer_use_<method>` tools as the fallback when the official unified runtime or plugin is unavailable. Use live tool schemas for arguments and read the platform reference for the current host:

- [Windows window selection and state](references/windows.md)
- [macOS app selectors and state](references/macos.md)

## Native `cua_repl`

- Call `cua_repl_js({ code, title, timeout_ms? })`. `code` is JavaScript in the official persistent REPL and `title` is a short present-progressive description of the step.
- On the first call, or after `cua_repl_js_reset`, execute exactly one of the official API calls shown in the tool result documentation — usually `await cua.getState()` for an inventory, or `cua.getApp(...)` / `cua.getTab(...)` for a known target — optionally assigning its result to a variable. Do not add other API calls, waits, or snapshots to that first call. Read the returned documentation and UI state before continuing.
- JavaScript bindings persist across later `cua_repl_js` calls and across turns. `cua_repl_js_reset` discards only JavaScript bindings; it does not close browser tabs or native apps.
- Use only APIs described in the returned documentation. Inspect emitted text and images after each observation, then choose one state-dependent action. Many mutating calls return documentation or state; do not wrap those results in extra writes.
- The adapter forwards official approval requests (including Windows app approvals) to Pi. It adds no wrapper prompt; if the user declines or cancels, stop the affected operation. Never repeat a denied action.
- The runtime ends the official turn automatically when Pi settles or shuts down. If a transport error occurs, the runtime may be recreated on the next call; re-observe the UI and reacquire variables before acting.
- Browser access uses the Codex browser host when its per-session `BROWSER_USE_ACCESS_*` environment is present, and otherwise falls back to local-extension mode automatically (`browserAccess: "local-extension"` in `/computer-use-status`). Local-extension mode requires a supported Chromium browser (such as Microsoft Edge or Google Chrome) running with the official ChatGPT/Codex browser extension enabled.
- If `cua.getState().browsers` is empty and the user wants browser work, wait briefly and retry once. If it stays empty, use the official launch approval flow to open the installed supported browser — for example `await cua.computer.launch_app({ app: "MSEdge" })` on Windows or `await cua.computer.launch_app({ app: "Google Chrome" })` on macOS — then call `cua.getState()` again after it starts. Do not install or repair the browser extension or native-messaging host yourself; if browser access remains unavailable, report that plainly.

## Typed fallback

Call `computer_use_<method>` directly. The typed path retains the official methods of the host platform and uses official elicitation for approvals. On Windows the typed path uses the window API (`list_windows`, `get_window`, `get_window_state`, ...); on macOS it uses app selectors (`get_app_state`, `click`, ...). The platform reference describes each path.

## Workflow

1. Get the app, window, tab, or browser state. Use the screenshot or accessibility tree to identify the intended document, dialog or control. Resolve ambiguous targets before acting.
2. Take one state-dependent action at a time. Verify the editable region and focus before typing or sending an editing shortcut. If you click to set focus, inspect the result before typing.
3. Get fresh state after each action. Confirm the expected change before proceeding, and verify the requested outcome before reporting completion.

## Recovery and stopping

- Reacquire targets, element identifiers, screenshot IDs and coordinates after UI changes or when starting a new session. Do not reuse identifiers from an earlier turn or a reset runtime; fresh observation is required even when bindings persist.
- If an action times out or fails with an unknown outcome, inspect the UI before retrying. The action may already have taken effect.
- If an approval is denied, stop the affected operation and report the denial. On user cancellation (for example Esc), stop input and leave apps in a safe state. If the user asks to continue, start with fresh state.
- For missing tools or runtime errors, use `/computer-use-status` to inspect both the native `cua_repl` runtime and the typed fallback status.
