# Windows Computer Use

## Native `cua_repl`

Prefer `cua_repl_js` when it is available.

- First call (or after `cua_repl_js_reset`): run exactly one documented call, normally `await cua.getState()` to inventory enabled apps and browsers. Read the returned documentation and state before making further calls.
- `cua.listWindows()` returns open windows; `cua.getApp({ windowId })` selects an exact returned window and returns its initial state. If an app has multiple windows, use titles and UI content to choose the intended window rather than the first one. Do not invent window IDs or reuse IDs after the window closes.
- For an app without a window, use the documented `cua.computer.launch_app({ app })` call, then refresh the inventory and select the resulting window.
- Read the returned API documentation for the current observation and input methods, including screenshot regions and `screenshotId` options. Windows input activates the selected window, so take a fresh screenshot before coordinate actions and pass the matching region ID when multiple regions are present.
- Element-index actions use the newest accessibility tree; coordinate actions use the newest screenshot region and its coordinate mapping. Verify focus before typing or pasting. After every action, refresh state and confirm the expected change.
- Bindings such as `let app = await cua.getApp(...)` persist across `cua_repl_js` calls. `cua_repl_js_reset` discards bindings without closing apps or tabs; re-observe before continuing.
- Browser inventory comes from the official browser extension backend when no Codex browser-host environment is provided. If `cua.getState().browsers` is empty, request Microsoft Edge through `await cua.computer.launch_app({ app: "MSEdge" })` (which raises the official approval prompt), then refresh after it starts. If the browser extension is missing, disabled or unable to connect, report the official error instead of installing or repairing it yourself.

## Typed fallback

Use this path when `cua_repl_js` reports that the official unified runtime is unavailable.

- Call `computer_use_list_windows` for open windows or `computer_use_list_apps` to find an app and its reported windows. If the app has no window, pass its listed app ID to `computer_use_launch_app`, then list windows again.
- Pass the complete returned window object unchanged as `window`, including its `app` selector and any additional fields. If a dialog opens in a separate window, list windows and select the dialog's returned object.
- Use `computer_use_get_window` with the previous ID and optional app selector to recover a reference to a still-open window. If the window was closed or replaced, list windows again.
- Call `computer_use_get_window_state({ window, include_text: true })` for a screenshot and the indexed accessibility tree. Check `accessibility.focused_element` when available, including after explicit window activation.
- Use `element_index` from the latest tree. For coordinate actions, use window-relative coordinates from the latest screenshot and pass its ID as `screenshotId` when the tool supports it.
- For key chords, use keysyms such as `Control_L+a`. When the user presses Esc to cancel the helper, follow the skill's cancellation guidance.
- Typed helper sessions are separate from the native runtime. Fresh observation is required after a session closes, a timeout occurs, or the UI changes.
