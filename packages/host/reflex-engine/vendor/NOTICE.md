# NOTICE — Vendored MiniSkydive core subset

- Upstream project: MiniSkydive
- Upstream URL: https://github.com/MiG-NJU/MiniSkydive
- Upstream commit: `3979e60fe35ad90b97a7f3c2ac1d9ec3cab85453`
- License: Apache License, Version 2.0 (full text in `LICENSE-Apache-2.0.txt`, copied verbatim from upstream `LICENSE`)
- Upstream copyright holders retain all rights to the original code; this copy is redistributed under Apache-2.0 terms.

## Subset included

Copied from `src/skydive_agent/` into `vendor/skydive_agent/`:
- Top-level: `__init__.py`, `config.py`, `types.py`
- `agent/`: `__init__.py`, `prompts.py`, `reflector.py`, `runtime.py`
- `actions/`: `__init__.py`, `executor.py`, `parser.py`, `windows_executor.py`, `esc_monitor.py`, `bash_tool.py`, `android_executor.py`, `linux_executor.py`
  (`android_executor.py` and `linux_executor.py` are kept verbatim only so the unmodified `actions/__init__.py` import chain resolves; this bridge only ever uses `WindowsExecutor` and never invokes ADB/Linux backends.)
- `audio/`: `__init__.py`, `asr.py`, `asr_server.py`, `mic.py`, `vad.py` (verbatim so unmodified `audio/__init__.py` resolves with the 16 locked pip packages; microphone capture and model downloads are never started — `NullASR` is injected and VAD backend is `energy`).
- `context/`: `__init__.py`, `history_store.py`, `memory.py`
- `llm/`: `__init__.py`, `client.py` (verbatim for `LLMCallResult` / `DualModeLLM` protocol types; `UnifiedDualModeLLM` is never instantiated — `BridgeDualModeLLM` proxies over stdio to the TypeScript host).

Excluded (not needed by headless runtime): `api/`, `cli.py`, `mcp_server.py`, `llm/realtime_bridge.py`.

## Local modifications relative to commit 3979e60

Only ONE vendored Python file is modified; `runtime.py`, `prompts.py`, `executor.py`, `windows_executor.py`, and all `__init__.py` files are byte-for-byte upstream.

1. `actions/parser.py` — bare `done` normalization:
   - Upstream put `done` in `_STRING_VERBS` and required `len(parts) == 2`, while upstream prompt/runtime text also taught bare `done`, causing bare `done` (or `done ""` / `done！`) to return `None` and be silently dropped by `LineActionParser`.
   - Local patch (3 lines in `parse_action_line`): when verb token (after stripping trailing `./。/!` punctuation) is `done` and has no argument or an empty argument, return `ActionCommand(verb="done", args={"text": "completed"}, raw=line)`.
   - `done "summary"` and `done summary` keep exact upstream behavior.

## Runtime behavior configured outside vendor (in `bridge.py`, no vendor edits needed)

- System prompt overridden at runtime via `runtime.memory.set_system_prompt(...)`: derived from upstream `build_system_prompt('windows', host_platform='win32')` with embedded-mode adjustments (no `run_bash`/overlay HUD reliance; explicit `done "summary"` rule; integer pixel coordinates in attached `W×H` screenshot space matching `map_windows_coords`).
- DPI awareness: `SetProcessDpiAwarenessContext(-4)` (Per-Monitor V2) set before any window/screen API calls.
- LLM transport: `BridgeDualModeLLM` sends `llm_request` over stdio to host (`ReflexManager` → Kimi `k3.2-flash`), streams `llm_chunk` deltas, receives `llm_done` (`usage`, `ttftMs`, `content`), forwards `llm_cancel` on generator close/cancel/abort. `prefill_cache` and `detect_max_model_len` are intentionally not defined and `cfg.context.prefill_on_rollover=False`, so upstream `_schedule_background_prefill` and server-length probe are clean no-ops.
- Frame capture & security: `frame_provider` / `fresh_frame_provider` inject preallocated-DIB BitBlt capture, request `secure_regions` from host (1800ms timeout — above host ReflexManager's 1500ms AbortSignal budget — fail-closed black placeholder + input hold on timeout/failure, plus a bounded 6.5s foreground-hwnd preflight warm-up before `submit_text`), black-fill password rectangles in numpy before encoding JPEG (`quality=78`, no `optimize=True`), so every `ScreenFrame` entering `SkyDiveRuntime` (memory, LLM payload, and `HistoryStore.save_frame` on-disk archive under `DSH_ORB_REFLEX_RUNS_DIR`) is already password-masked. While `secure_hold` is active, Gate 2.5 re-verifies the foreground hwnd live (1.2s budget) and, if still unconfirmed, releases inputs and returns a non-fatal `ok=False` (`secure_mask_hold_pending_retry`) result without raising `SecurityBlockedError` (Gate 3 whitelist mismatch still raises `SecurityBlockedError`).
- Safety executor: `GuardedExecutor` wraps `WindowsExecutor` with dry-run simulation, foreground-window `allowedWindowTitles` whitelist check before every input action (raises `SecurityBlockedError` without sending input on mismatch), stop-flag gate, and `release_all_inputs()`. Physical double-Esc within 700ms uses upstream `GlobalEscMonitor` (`GetAsyncKeyState` polling, ignores synthetic Esc).