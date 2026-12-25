# macOS Computer Use

## Native `cua_repl`

Prefer `cua_repl_js` when it is available.

- First call (or after `cua_repl_js_reset`): run exactly one documented call, normally `await cua.getState()` for an inventory or `await cua.getApp("Example App")` when the app is known. Read the returned documentation and state before making further calls.
- Identify the app by name, full app path, or unambiguous bundle identifier. Confirm that the selected app or window contains the intended document or dialog before acting.
- Use the documented accessibility and screenshot observation calls, then choose one state-dependent action from the returned documentation. Inspect the result and refresh state after acting; an accessibility tree may be a diff from the previous observation.
- Verify the editable region and focus before typing or pasting. For key chords, use the key syntax documented by the returned `cua` API.
- Bindings persist across `cua_repl_js` calls. `cua_repl_js_reset` discards JavaScript bindings but does not close apps or erase their state; re-observe after resetting.
- Browser inventory comes from the official browser extension backend when no Codex browser-host environment is provided. If `cua.getState().browsers` is empty, request Google Chrome through `await cua.computer.launch_app({ app: "Google Chrome" })` (which raises the official approval prompt), then refresh after it starts. If the browser extension is missing, disabled or unable to connect, report the official error instead of installing or repairing it yourself.

## Typed fallback

Use this path when `cua_repl_js` reports that the official unified runtime is unavailable.

- Use `computer_use_list_apps` to find the app when its selector is unknown. Most tools accept an app name, full app path or unambiguous bundle identifier as `app`. Preserve the selected value. For `computer_use_select_text`, use an app name or bundle identifier.
- Call `computer_use_get_app_state({ app })` before interacting with an app in each assistant turn. Confirm that the key window contains the intended document or dialog.
- Interpret tree diffs against the previous observations for that app. If the baseline is missing or uncertain, request a full tree with `computer_use_get_app_state({ app, disableDiff: true })`.
- Copy `element_index` as a string from the current tree, for example `"7"`. Use screenshot pixel coordinates for coordinate actions.
- Use xdotool syntax for key chords, for example `super+c`.
- For `computer_use_select_text`, copy the exact text from the tree, including Markdown formatting. Disambiguate repeated text with the adjacent `prefix` or `suffix`. Use `cursor_before` or `cursor_after` to place the caret, then verify the selection or caret before editing.
- Typed app-server sessions are separate from the native runtime. Fresh observation is required after a session closes, a timeout occurs, or the UI changes.
