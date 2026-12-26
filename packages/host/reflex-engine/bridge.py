# -*- coding: utf-8 -*-
"""Embedded MiniSkydive reflex bridge for dsh-orb (stdio JSON-lines, headless, shared ear/mouth).

- stdout carries ONLY protocol JSON lines; all library prints/logging are redirected to stderr.
- PMv2 DPI awareness is set before any window/screen call.
- Python does NO network, NO mic, NO TTS, NO UI: LLM calls proxy to host over stdio;
  screen frames are password-masked via host secure_regions before JPEG encoding;
  real input only flows through GuardedExecutor when explicitly dryRun=False.
"""
from __future__ import annotations

import atexit
import ctypes
import io
import json
import logging
import os
import re
import signal
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

# 1) PMv2 DPI awareness FIRST, before any Win32 window/screenshot call or vendor import.
def _enable_pmv2() -> bool:
    if sys.platform != 'win32':
        return False
    try:
        ok = ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        if ok:
            return True
    except Exception:
        pass
    try:
        return ctypes.windll.shcore.SetProcessDpiAwareness(2) == 0
    except Exception:
        return False

_PMV2_OK = _enable_pmv2()

# 2) Reserve original stdout exclusively for protocol frames; redirect sys.stdout to stderr.
_PROTO_OUT = sys.stdout
sys.stdout = sys.stderr
try:
    _PROTO_OUT.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass
logging.basicConfig(stream=sys.stderr, level=logging.WARNING, format='%(asctime)s %(levelname)s %(message)s')

import asyncio  # noqa: E402
import numpy as np  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

# Ensure bundled vendor is importable even if host PYTHONPATH missed it.
_VENDOR_DIR = str(Path(__file__).resolve().parent / 'vendor')
if _VENDOR_DIR not in sys.path:
    sys.path.insert(0, _VENDOR_DIR)

from skydive_agent.config import AppConfig  # noqa: E402
from skydive_agent.types import ActionCommand, ActionResult, ScreenFrame  # noqa: E402
from skydive_agent.audio.asr import ASREvent  # noqa: E402
from skydive_agent.llm.client import LLMCallResult  # noqa: E402
from skydive_agent.agent.runtime import SkyDiveRuntime  # noqa: E402
from skydive_agent.agent.prompts import build_system_prompt  # noqa: E402
from skydive_agent.actions.windows_executor import (  # noqa: E402
    WindowsExecutor,
    enable_windows_dpi_awareness,
    get_windows_primary_bounds,
    SRCCOPY,
    CAPTUREBLT,
    DIB_RGB_COLORS,
    _BITMAPINFO,
)
from skydive_agent.actions.esc_monitor import GlobalEscMonitor  # noqa: E402

_WRITE_LOCK = threading.Lock()
_LONG_BASE64_RE = re.compile(r'^[A-Za-z0-9+/=\r\n]{400,}$')
_SENSITIVE_KEY_RE = re.compile(r'(image|jpeg|png|bitmap|frame_bytes|jpeg_bytes|b64|base64|screenshot)', re.I)


def _clean_text(s: Any, limit: int = 1500) -> str:
    t = str(s if s is not None else '')
    if len(t) > limit:
        return t[:limit] + '...[truncated]'
    return t


def _sanitize_data(obj: Any, depth: int = 0, key_hint: str = '') -> Any:
    if depth > 8:
        return '[depth]'
    if obj is None or isinstance(obj, (bool, int)):
        return obj
    if isinstance(obj, float):
        return round(obj, 4) if obj == obj and abs(obj) != float('inf') else None
    if isinstance(obj, (bytes, bytearray, memoryview)):
        return '[bytes omitted]'
    if isinstance(obj, str):
        if key_hint == 'data' and len(obj) > 300:
            return '[omitted]'
        if key_hint and _SENSITIVE_KEY_RE.search(key_hint) and len(obj) > 120:
            return '[omitted]'
        if len(obj) > 300 and _LONG_BASE64_RE.match(obj):
            return '[omitted]'
        if obj.startswith('data:image/'):
            return '[omitted]'
        return _clean_text(obj, 1500)
    if isinstance(obj, dict):
        out: dict[str, Any] = {}
        for i, (k, v) in enumerate(obj.items()):
            if i >= 80:
                out['...[keys truncated]'] = True
                break
            ks = str(k)
            if ks in ('saved_path', 'history_file') or ks.endswith('path'):
                # local paths are small strings, keep them but strip nothing sensitive
                out[ks] = _clean_text(v, 300)
                continue
            if _SENSITIVE_KEY_RE.search(ks) and isinstance(v, (str, bytes, bytearray)):
                out[ks] = '[omitted]'
                continue
            out[ks] = _sanitize_data(v, depth + 1, ks)
        return out
    if isinstance(obj, (list, tuple, set)):
        seq = list(obj)[:50]
        return [_sanitize_data(v, depth + 1) for v in seq]
    return _clean_text(repr(obj), 300)


def send_json(obj: dict[str, Any], *, sanitize: bool = True, max_bytes: int = 16_000) -> None:
    payload = _sanitize_data(obj) if sanitize else obj
    try:
        line = json.dumps(payload, ensure_ascii=False, separators=(',', ':'))
    except Exception:
        line = json.dumps({'type': 'error', 'error': 'json serialization failed'})
    raw = line.encode('utf-8')
    if sanitize and len(raw) > max_bytes:
        slim: dict[str, Any] = {'type': payload.get('type', 'event') if isinstance(payload, dict) else 'event'}
        if isinstance(payload, dict):
            for k in ('event', 'id', 'ok', 'error', 'taskActive', 'status'):
                if k in payload:
                    slim[k] = payload[k]
        for k in ('summary', 'text'):
            if isinstance(payload, dict) and payload.get(k):
                slim[k] = _clean_text(payload[k], 400)
        slim['note'] = 'oversized payload fields omitted'
        raw = json.dumps(slim, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    with _WRITE_LOCK:
        _PROTO_OUT.buffer.write(raw + b'\n')
        _PROTO_OUT.buffer.flush()


def emit_event(event: str, text: str | None = None, summary: str | None = None, **extra: Any) -> None:
    msg: dict[str, Any] = {'type': 'event', 'event': event}
    if text is not None:
        msg['text'] = _clean_text(text, 1500)
    if summary is not None:
        msg['summary'] = _clean_text(summary, 800)
    for k, v in extra.items():
        if v is not None:
            msg[k] = _sanitize_data(v)
    send_json(msg, sanitize=True, max_bytes=16_000)


# --- Win32 helpers ---
class _LASTINPUTINFO(ctypes.Structure):
    _fields_ = [('cbSize', ctypes.c_uint32), ('dwTime', ctypes.c_uint32)]

if sys.platform == 'win32':
    _u32 = ctypes.windll.user32
    _g32 = ctypes.windll.gdi32
    _u32.GetDC.argtypes = [ctypes.c_void_p]
    _u32.GetDC.restype = ctypes.c_void_p
    _u32.ReleaseDC.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    _u32.ReleaseDC.restype = ctypes.c_int
    _u32.GetForegroundWindow.argtypes = []
    _u32.GetForegroundWindow.restype = ctypes.c_void_p
    _u32.GetWindowTextLengthW.argtypes = [ctypes.c_void_p]
    _u32.GetWindowTextLengthW.restype = ctypes.c_int
    _u32.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
    _u32.GetWindowTextW.restype = ctypes.c_int
    _u32.keybd_event.argtypes = [ctypes.c_ubyte, ctypes.c_ubyte, ctypes.c_uint32, ctypes.c_void_p]
    _u32.keybd_event.restype = None
    _u32.mouse_event.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
    _u32.mouse_event.restype = None
    _g32.CreateCompatibleDC.argtypes = [ctypes.c_void_p]
    _g32.CreateCompatibleDC.restype = ctypes.c_void_p
    _g32.CreateDIBSection.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p, ctypes.c_uint32]
    _g32.CreateDIBSection.restype = ctypes.c_void_p
    _g32.SelectObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    _g32.SelectObject.restype = ctypes.c_void_p
    _g32.BitBlt.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_uint32]
    _g32.BitBlt.restype = ctypes.c_int
    _g32.DeleteObject.argtypes = [ctypes.c_void_p]
    _g32.DeleteObject.restype = ctypes.c_int
    _g32.DeleteDC.argtypes = [ctypes.c_void_p]
    _g32.DeleteDC.restype = ctypes.c_int


def foreground_hwnd_and_title() -> tuple[int, str]:
    if sys.platform != 'win32':
        return 0, ''
    hwnd = _u32.GetForegroundWindow() or 0
    if not hwnd:
        return 0, ''
    n = int(_u32.GetWindowTextLengthW(ctypes.c_void_p(hwnd)))
    if n <= 0:
        return int(hwnd), ''
    buf = ctypes.create_unicode_buffer(min(max(n + 1, 2), 1024))
    copied = _u32.GetWindowTextW(ctypes.c_void_p(hwnd), buf, len(buf))
    return int(hwnd), buf.value[:max(0, copied)]


def release_all_inputs() -> None:
    if sys.platform != 'win32':
        return
    vks = (0x10, 0x11, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5)
    for vk in vks:
        try:
            _u32.keybd_event(vk, 0, 2, None)
        except Exception:
            pass
    for flag in (0x0004, 0x0010, 0x0040):  # LEFTUP, RIGHTUP, MIDDLEUP
        try:
            _u32.mouse_event(flag, 0, 0, 0, None)
        except Exception:
            pass


class SecurityBlockedError(RuntimeError):
    pass


# --- Persistent zero-copy DIB grabber + 64x36 in-memory gray diff ---
class FastScreenGrabber:
    def __init__(self) -> None:
        self.hdc_screen = None
        self.hdc_mem = None
        self.hbmp = None
        self.old_obj = None
        self.bits_ptr = ctypes.c_void_p()
        self.w = 0
        self.h = 0
        self.arr: np.ndarray | None = None
        self.prev_gray: np.ndarray | None = None
        self._ensure()

    def _ensure(self) -> None:
        if sys.platform != 'win32':
            raise RuntimeError('FastScreenGrabber only runs on Windows')
        enable_windows_dpi_awareness()
        ox, oy, w, h = get_windows_primary_bounds()
        if self.arr is not None and self.w == w and self.h == h:
            return
        self.close()
        self.w, self.h = int(w), int(h)
        self.hdc_screen = _u32.GetDC(None)
        if not self.hdc_screen:
            raise RuntimeError('GetDC(0) failed')
        self.hdc_mem = _g32.CreateCompatibleDC(self.hdc_screen)
        bmi = _BITMAPINFO()
        bmi.bmiHeader.biSize = ctypes.sizeof(bmi.bmiHeader)
        bmi.bmiHeader.biWidth = self.w
        bmi.bmiHeader.biHeight = -self.h
        bmi.bmiHeader.biPlanes = 1
        bmi.bmiHeader.biBitCount = 32
        bmi.bmiHeader.biCompression = 0
        self.bits_ptr = ctypes.c_void_p()
        self.hbmp = _g32.CreateDIBSection(self.hdc_mem, ctypes.byref(bmi), DIB_RGB_COLORS, ctypes.byref(self.bits_ptr), None, 0)
        if not self.hbmp or not self.bits_ptr.value:
            self.close()
            raise RuntimeError('CreateDIBSection failed')
        self.old_obj = _g32.SelectObject(self.hdc_mem, self.hbmp)
        raw = np.ctypeslib.as_array((ctypes.c_uint8 * (self.w * self.h * 4)).from_address(self.bits_ptr.value))
        self.arr = raw.reshape((self.h, self.w, 4))
        yy = np.linspace(0, self.h - 1, 36).astype(np.intp)
        xx = np.linspace(0, self.w - 1, 64).astype(np.intp)
        self._gy = yy[:, None]
        self._gx = xx[None, :]
        self.prev_gray = None

    def bitblt(self) -> np.ndarray:
        self._ensure()
        assert self.arr is not None
        ok = _g32.BitBlt(self.hdc_mem, 0, 0, self.w, self.h, self.hdc_screen, 0, 0, SRCCOPY | CAPTUREBLT)
        if not ok:
            # Retry once with a fresh DC in case session display changed
            self.hdc_screen = None
            self.close()
            self._ensure()
            if not _g32.BitBlt(self.hdc_mem, 0, 0, self.w, self.h, self.hdc_screen, 0, 0, SRCCOPY | CAPTUREBLT):
                raise RuntimeError('BitBlt failed')
        return self.arr

    def diff_ratio(self, prev_jpg: bytes | None, curr_jpg: bytes) -> float:
        # Fast in-memory 64x36 diff on fresh screen sample (no JPEG decode).
        try:
            arr = self.bitblt()
            sub = arr[self._gy, self._gx, 0].astype(np.int16) * 0
            bch = arr[self._gy, self._gx]
            gray = ((bch[:, :, 0].astype(np.int16) * 114 + bch[:, :, 1].astype(np.int16) * 587 + bch[:, :, 2].astype(np.int16) * 299) // 1000).astype(np.int16)
            prev = self.prev_gray
            self.prev_gray = gray
            if prev is None:
                return 1.0
            diff = np.abs(prev - gray)
            diff[0, :] = 0
            diff[int(36 * 0.76):, int(64 * 0.22):int(64 * 0.78)] = 0
            return float(np.count_nonzero(diff >= 15)) / float(35 * 64)
        except Exception:
            return 1.0

    def capture_rgb_resized(self, max_edge: int) -> tuple[np.ndarray, int, int]:
        arr = self.bitblt()
        # Zero-copy PIL view over BGRX buffer, BILINEAR resize (no optimize=True anywhere).
        im = Image.frombuffer('RGB', (self.w, self.h), arr, 'raw', 'BGRX', 0, 1)
        longest = max(self.w, self.h)
        if max_edge > 0 and longest > max_edge:
            scale = max_edge / float(longest)
            ow = max(2, int(round(self.w * scale)))
            oh = max(2, int(round(self.h * scale)))
            im = im.resize((ow, oh), Image.Resampling.BILINEAR)
        return np.array(im, dtype=np.uint8, copy=True), self.w, self.h

    def close(self) -> None:
        try:
            if self.old_obj and self.hdc_mem:
                _g32.SelectObject(self.hdc_mem, self.old_obj)
        except Exception:
            pass
        try:
            if self.hbmp:
                _g32.DeleteObject(self.hbmp)
        except Exception:
            pass
        try:
            if self.hdc_mem:
                _g32.DeleteDC(self.hdc_mem)
        except Exception:
            pass
        try:
            if self.hdc_screen:
                _u32.ReleaseDC(None, self.hdc_screen)
        except Exception:
            pass
        self.hdc_screen = self.hdc_mem = self.hbmp = self.old_obj = None
        self.arr = None


# --- ASR stub (Protocol: name + transcribe, plus optional aclose) ---
class NullASR:
    name = 'null-orb-shared-ear'

    async def transcribe(self, pcm: bytes, rate: int) -> ASREvent:
        return ASREvent(text='', is_final=True, elapsed_ms=0.0)

    async def aclose(self) -> None:
        return None


# --- BridgeDualModeLLM over stdio ---
class _BridgeLLMCfg:
    base_url = 'https://api.kimi.com/coding/v1'


class BridgeDualModeLLM:
    def __init__(self, send_raw: Any, loop: asyncio.AbstractEventLoop, shared: dict[str, Any] | None = None) -> None:
        self._send_raw = send_raw
        self._loop = loop
        self.cfg = _BridgeLLMCfg()  # lets runtime treat endpoint as WAN for automatic old-image pruning
        self.last_usage: dict[str, Any] = {}
        self.last_ttft_ms: float | None = None
        self.session_id = f'reflex_{uuid.uuid4().hex[:8]}'
        self._shared = shared if shared is not None else {'pending': {}, 'closed': False}

    @property
    def _pending(self) -> dict[str, dict[str, Any]]:
        return self._shared['pending']

    def for_session(self, session_id: str) -> 'BridgeDualModeLLM':
        child = BridgeDualModeLLM(self._send_raw, self._loop, self._shared)
        child.session_id = session_id
        child.last_usage = self.last_usage
        child.last_ttft_ms = self.last_ttft_ms
        return child

    def handle_host_message(self, msg: dict[str, Any]) -> None:
        t = msg.get('type')
        req_id = str(msg.get('reqId') or '')
        if not req_id:
            return
        entry = self._pending.get(req_id)
        if entry is None:
            return
        q: asyncio.Queue = entry['queue']
        if t == 'llm_chunk':
            delta = msg.get('delta')
            if isinstance(delta, str) and delta:
                if entry['first_at'] is None:
                    entry['first_at'] = time.perf_counter()
                entry['chunks'].append(delta)
                if entry['mode'] == 'fast':
                    q.put_nowait(('chunk', delta))
        elif t == 'llm_done':
            entry['done_received'] = True
            q.put_nowait(('done', msg))
        elif t == 'llm_error':
            entry['done_received'] = True
            q.put_nowait(('error', str(msg.get('error') or 'LLM request failed')[:400]))

    def _start_req(self, mode: str, messages: list[dict[str, Any]]) -> tuple[str, dict[str, Any]]:
        if self._shared['closed']:
            raise RuntimeError('Bridge LLM transport closed')
        req_id = uuid.uuid4().hex
        entry = {
            'queue': asyncio.Queue(),
            'mode': mode,
            'chunks': [],
            'started': time.perf_counter(),
            'first_at': None,
            'done_received': False,
        }
        self._pending[req_id] = entry
        self._send_raw({'type': 'llm_request', 'reqId': req_id, 'mode': mode, 'messages': messages})
        return req_id, entry

    def _cleanup_req(self, req_id: str, entry: dict[str, Any]) -> None:
        removed = self._pending.pop(req_id, None)
        if removed is not None and not entry.get('done_received'):
            try:
                self._send_raw({'type': 'llm_cancel', 'reqId': req_id})
            except Exception:
                pass

    def _record_done_stats(self, entry: dict[str, Any], payload: dict[str, Any]) -> tuple[float, float]:
        usage = payload.get('usage') if isinstance(payload.get('usage'), dict) else {}
        self.last_usage = dict(usage)
        elapsed_ms = payload.get('elapsedMs')
        if not isinstance(elapsed_ms, (int, float)):
            elapsed_ms = (time.perf_counter() - entry['started']) * 1000.0
        ttft = payload.get('ttftMs')
        if isinstance(ttft, (int, float)) and ttft >= 0:
            self.last_ttft_ms = float(ttft)
        elif entry['first_at'] is not None:
            self.last_ttft_ms = round((entry['first_at'] - entry['started']) * 1000.0, 2)
        else:
            self.last_ttft_ms = round(float(elapsed_ms), 2)
        return float(elapsed_ms), float(self.last_ttft_ms or 0.0)

    async def stream_fast_action(self, messages: list[dict[str, Any]]):
        req_id, entry = self._start_req('fast', messages)
        yielded_any = False
        try:
            while True:
                kind, payload = await entry['queue'].get()
                if kind == 'chunk':
                    yielded_any = True
                    yield payload
                elif kind == 'done':
                    self._record_done_stats(entry, payload)
                    fallback = payload.get('content')
                    if not yielded_any and isinstance(fallback, str) and fallback:
                        yield fallback
                    break
                elif kind == 'cancelled_local':
                    raise asyncio.CancelledError(str(payload))
                else:
                    self.last_usage = {}
                    raise RuntimeError('Fast LLM stream error: ' + str(payload))
        finally:
            self._cleanup_req(req_id, entry)

    async def reflect_low_thinking(self, messages: list[dict[str, Any]]) -> LLMCallResult:
        req_id, entry = self._start_req('reflect', messages)
        try:
            while True:
                kind, payload = await entry['queue'].get()
                if kind == 'done':
                    elapsed_ms, ttft_ms = self._record_done_stats(entry, payload)
                    content = payload.get('content')
                    if not isinstance(content, str) or not content:
                        content = ''.join(entry['chunks'])
                    return LLMCallResult(
                        content=content or '',
                        reasoning_content='',
                        elapsed_ms=round(elapsed_ms, 2),
                        ttft_ms=ttft_ms,
                        usage=dict(self.last_usage),
                    )
                elif kind == 'cancelled_local':
                    raise asyncio.CancelledError(str(payload))
                elif kind == 'error':
                    self.last_usage = {}
                    raise RuntimeError('Reflect LLM error: ' + str(payload))
        finally:
            self._cleanup_req(req_id, entry)

    def cancel_all_pending(self, reason: str = 'cancelled') -> int:
        items = list(self._pending.items())
        count = 0
        for req_id, entry in items:
            self._pending.pop(req_id, None)
            try:
                self._send_raw({'type': 'llm_cancel', 'reqId': req_id})
            except Exception:
                pass
            try:
                entry['queue'].put_nowait(('cancelled_local', reason))
            except Exception:
                pass
            count += 1
        return count

    async def release_remote_session(self) -> None:
        self.cancel_all_pending('session released')

    async def aclose(self) -> None:
        self._shared['closed'] = True
        self.cancel_all_pending('bridge llm closed')


# --- GuardedExecutor wrapping WindowsExecutor ---
_NO_INPUT_VERBS = frozenset({'noop', 'done', 'say', 'escalate', 'pen', 'marker', 'label', 'caption', 'clear'})
_INPUT_VERBS = frozenset({
    'move', 'click', 'double_click', 'right_click', 'mouse_down', 'mouse_up',
    'drag', 'stroke', 'circle', 'ellipse', 'scroll', 'type', 'press', 'hotkey',
    'open_app', 'open_url',
})


class GuardedExecutor:
    def __init__(self, dry_run: bool = True, allowed_window_titles: list[str] | None = None) -> None:
        self.dry_run = bool(dry_run)
        self.allowed_window_titles: list[str] = [str(x).strip() for x in (allowed_window_titles or []) if str(x).strip()]
        self._win = WindowsExecutor(coord_space='pixel', app_open_wait_ms=200)
        self._stop_event = threading.Event()
        self.actions_done = 0
        self.guard_rejections = 0
        self.whitelist_checks_passed = 0
        self.secure_hold = False
        self.secure_hold_blocks = 0
        self._last_secure_hold_event = 0.0
        self._secure_lock = threading.Lock()
        self._secure_waiters: dict[str, tuple[threading.Event, dict[str, Any]]] = {}
        self.dry_calls: list[tuple[float, str, str]] = []
        self.real_input_events = 0

    def request_stop(self) -> None:
        self._stop_event.set()
        release_all_inputs()

    def clear_stop(self) -> None:
        self._stop_event.clear()

    def handle_secure_regions_reply(self, msg: dict[str, Any]) -> None:
        req_id = str(msg.get('req_id') or msg.get('reqId') or '')
        with self._secure_lock:
            pair = self._secure_waiters.get(req_id)
        if pair is None:
            return
        ev, box = pair
        box['msg'] = msg
        ev.set()

    def _request_secure_regions_sync(self, hwnd: int, timeout_s: float = 0.8) -> list[dict[str, Any]] | None:
        req_id = uuid.uuid4().hex
        ev = threading.Event()
        box: dict[str, Any] = {}
        with self._secure_lock:
            self._secure_waiters[req_id] = (ev, box)
        try:
            send_json({'type': 'secure_regions', 'req_id': req_id, 'hwnd': int(hwnd)}, sanitize=False)
            if not ev.wait(timeout=timeout_s):
                return None
            m = box.get('msg') or {}
            if m.get('error') or not isinstance(m.get('regions'), list):
                return None
            out: list[dict[str, Any]] = []
            for r in m['regions'][:200]:
                if not isinstance(r, dict):
                    continue
                try:
                    x = float(r.get('x', 0))
                    y = float(r.get('y', 0))
                    w = float(r.get('width', 0))
                    h = float(r.get('height', 0))
                except Exception:
                    continue
                if w > 0 and h > 0:
                    out.append({'x': x, 'y': y, 'width': w, 'height': h})
            return out
        finally:
            with self._secure_lock:
                self._secure_waiters.pop(req_id, None)

    def _check_foreground_allowed(self, verb: str) -> tuple[bool, str]:
        titles = self.allowed_window_titles
        if not titles:
            return True, ''
        _hwnd, title = foreground_hwnd_and_title()
        low = title.lower()
        ok = any(t.lower() in low for t in titles)
        return ok, title

    async def execute(self, cmd: ActionCommand, frame: ScreenFrame | None) -> ActionResult:
        t0 = time.perf_counter()
        verb = cmd.verb.lower()
        if verb in _NO_INPUT_VERBS:
            return ActionResult(command=cmd, ok=True, elapsed_ms=(time.perf_counter() - t0) * 1000.0, simulated=self.dry_run)

        if verb == 'wait':
            ms = max(0, min(2000, int(cmd.args.get('ms', 300))))
            if self.dry_run:
                await asyncio.sleep(min(ms, 40) / 1000.0)
                self.actions_done += 1
                return ActionResult(command=cmd, ok=True, elapsed_ms=(time.perf_counter() - t0) * 1000.0, simulated=True)
            res = await self._win.execute(cmd, frame)
            if res.ok:
                self.actions_done += 1
            return res

        # Everything below changes OS state / injects real input.
        # Gate 1: dry_run is pure in-memory recording (zero WindowsExecutor calls, zero os.startfile).
        if self.dry_run:
            self.dry_calls.append((time.time(), verb, _clean_text(cmd.raw, 200)))
            if len(self.dry_calls) > 500:
                del self.dry_calls[:100]
            self.actions_done += 1
            return ActionResult(command=cmd, ok=True, elapsed_ms=(time.perf_counter() - t0) * 1000.0, simulated=True)

        # Gate 2: stop flag.
        if self._stop_event.is_set():
            release_all_inputs()
            return ActionResult(command=cmd, ok=False, error='stopped by user', elapsed_ms=(time.perf_counter() - t0) * 1000.0, simulated=False)

        # Gate 2.5: secure-region mask hold (zero blind input under unconfirmed mask — NEVER fatal).
        # A cold-start UIA timeout is transient, so re-verify the real foreground hwnd live first:
        # - Confirmed (even []): clear secure_hold and fall through to Gate 3 whitelist + normal execution.
        # - Still unconfirmed: release inputs, count secure_hold_blocks (NOT guard_rejections, so it is never
        #   misreported as a whitelist stop), emit a throttled progress event, and return ok=False
        #   ('secure_mask_hold_pending_retry') WITHOUT raising SecurityBlockedError. Runtime records a failed
        #   action and continues to the next frame instead of aborting the whole task with status='error'.
        if self.secure_hold:
            fg_hwnd = 0
            try:
                fg_hwnd = int(foreground_hwnd_and_title()[0] or 0)
            except Exception:
                fg_hwnd = 0
            regions = None
            if fg_hwnd > 0:
                try:
                    regions = await asyncio.to_thread(
                        lambda: self._request_secure_regions_sync(fg_hwnd, timeout_s=1.2)
                    )
                except Exception:
                    regions = None
            if regions is not None:
                self.secure_hold = False
            else:
                release_all_inputs()
                self.secure_hold_blocks += 1
                now_mono = time.monotonic()
                if now_mono - self._last_secure_hold_event >= 4.0:
                    self._last_secure_hold_event = now_mono
                    emit_event(
                        'progress',
                        text='密码遮罩暂未确认，本次输入已安全挂起，下一帧自动重试',
                        summary='遮罩确认中，已暂停盲操作',
                        verb=verb,
                        reason='secure_hold',
                        secureHoldBlocks=self.secure_hold_blocks,
                    )
                return ActionResult(
                    command=cmd,
                    ok=False,
                    error='secure_mask_hold_pending_retry',
                    elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                    simulated=False,
                )

        # Gate 3: foreground-window whitelist (fail hard, raise SecurityBlockedError, zero input sent).
        ok_fg, fg_title = self._check_foreground_allowed(verb)
        if not ok_fg:
            self.guard_rejections += 1
            release_all_inputs()
            emit_event(
                'security_blocked',
                text='已拦截非白名单窗口上的输入并停止任务',
                summary='前台窗口不在允许列表内，未发送任何键鼠',
                foregroundTitle=_clean_text(fg_title, 120),
                allowedWindowTitles=self.allowed_window_titles[:20],
                verb=verb,
                guardRejections=self.guard_rejections,
            )
            raise SecurityBlockedError(f'Foreground window not in allowedWindowTitles (title={fg_title[:80]!r}, verb={verb}); input refused')

        if self._stop_event.is_set():
            release_all_inputs()
            return ActionResult(command=cmd, ok=False, error='stopped by user', elapsed_ms=(time.perf_counter() - t0) * 1000.0, simulated=False)

        res = await self._win.execute(cmd, frame)
        if res.ok:
            self.actions_done += 1
            if verb in _INPUT_VERBS:
                self.real_input_events += 1
                self.whitelist_checks_passed += 1 if self.allowed_window_titles else 0
        else:
            emit_event('action_error', text=_clean_text(res.error or 'action failed', 300), verb=verb)
        return res

    def status_dict(self) -> dict[str, Any]:
        return {
            'dryRun': self.dry_run,
            'allowedWindowTitles': self.allowed_window_titles,
            'actionsDone': self.actions_done,
            'guardRejections': self.guard_rejections,
            'secureHoldBlocks': self.secure_hold_blocks,
            'realInputEvents': self.real_input_events,
        }


# --- Embedded system prompt ---
def build_reflex_system_prompt() -> str:
    base = build_system_prompt('windows', host_platform='win32')
    # Keep upstream safety/grounding/JSON contracts, tailor away macOS/overlay/bash-only instructions.
    start = base.find('You operate in TWO strictly separated modes')
    header = base[:start] if start > 0 else base
    header = header.replace('MiniSkydive, a 7x24 always-on desktop AI assistant', 'the embedded real-time desktop reflex engine of 阿岚 (Alann), a desktop AI assistant')
    body = '''You operate in TWO strictly separated modes indicated by the final user message tag:

1. `[MODE: FAST_ACTION]` (no thinking / instant streaming execution):
   - Output ONLY plain-text executable command lines (one command per line, no prose, no markdown fences, no XML/JSON wrappers).
   - **Coordinate System (critical)**: ALL (X, Y) coordinates MUST be **integer pixel coordinates in the attached screenshot's own resolution** stated in the message (`Screenshot resolution: WxH pixels`, X in 0..W-1, Y in 0..H-1). NEVER output 0..1 decimals and NEVER output 0..1000 normalized numbers. A red crosshair on post-action screenshots marks the exact landing point of your last pointer action; calibrate with it.
   - Supported commands (ONLY these):
     click X Y [left|right|middle]
     double_click X Y
     right_click X Y
     move X Y
     drag X1 Y1 X2 Y2
     scroll X Y DX DY   (pixels; DY>0 scrolls down, DY<0 scrolls up)
     type "text to type"
     press KEY
     hotkey KEY+KEY   (Windows ctrl+c / ctrl+v / ctrl+a / alt+f4 style, use ctrl not cmd)
     wait MS   (300-1500)
     open_app "App Name"
     open_url "https://..."
     say "short message for the user"
     done "brief summary of what was done"
     noop
   - **Ending rule (strict)**: Whenever the user's goal is complete, already satisfied on screen, purely an observation/answer question, or should stop, output `done "non-empty Chinese or English summary"` WITH a quoted non-empty summary string. Never output bare `done` without a summary.
   - For pure screen-observation / question goals: inspect the screenshot, optionally `say "..."` with the concise answer, then immediately `done "..."` in the SAME turn. Do NOT click anything for observation-only tasks.
   - For desktop GUI tasks: act in a tight closed loop — emit ONE primary UI action per step (for typing into a field: first click the input area in one step, then `type "..."` in the next step after seeing focus, and once the text is visibly entered emit `done "已输入..."`). Avoid blind action chains across unrelated UI elements.
   - Windows tips: use `open_app "Notepad"` / `open_app "记事本"` to launch apps when needed; use `ctrl+a`, `ctrl+v`, `enter`, `tab`, `esc` via `hotkey`/`press`.
   - Do NOT use `run_bash` (shell tool is disabled in this embedded engine), do NOT draw pen/marker/overlay graphics.
   - If the screenshot is a solid dark placeholder saying SCREEN WITHHELD (secure privacy mask timeout), do NOT guess or click anything: emit `say "隐私保护暂时无法确认屏幕安全，已暂停操作"` and `done "隐私保护暂停"`.
   - If an action returns error='secure_mask_hold_pending_retry' (privacy mask briefly unconfirmed, task still running, zero input sent), do NOT spam clicks in place: output `wait 800` (or a short wait) and observe the next frame before continuing.

2. `[MODE: LOW_THINK_REFLECT]` (low-effort verification planner):
   - Verify strictly from the latest post-action screenshot whether EVERY part of the user's goal is genuinely achieved (text actually visible in target app, correct window, etc.). Never rubber-stamp incomplete work.
   - Output ONLY one valid JSON object with exact keys `task_completed`, `should_continue`, `next_action_plan` (no markdown fences, no extra text).
   - If complete: `{"task_completed": true, "should_continue": false, "next_action_plan": ""}`.
   - If more GUI steps needed: `task_completed: false, should_continue: true` and concise concrete Chinese/English `next_action_plan` with exact screenshot pixel coordinates (0..W-1, 0..H-1) for the immediate next action. Do NOT put `run_bash` in next_action_plan (disabled).
   - If blocked and cannot proceed: `task_completed: false, should_continue: false, next_action_plan: "brief blocker note"`.
'''
    return header + body


# --- Bridge application ---
class ReflexBridge:
    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self.loop = loop
        self.version = '0.1.0'
        dry_default_env = os.environ.get('DSH_ORB_REFLEX_DRY_RUN', '1').strip().lower()
        self.default_dry_run = dry_default_env not in ('0', 'false', 'no', 'off')

        self.cfg = AppConfig()
        self.cfg.vad.backend = 'energy'
        self.cfg.asr.mode = 'mock'
        self.cfg.agent.device_target = 'windows'
        self.cfg.agent.dry_run = self.default_dry_run
        self.cfg.agent.coord_space = 'pixel'
        self.cfg.agent.auto_capture_screen = False
        self.cfg.agent.proactive_screen_watch = False
        self.cfg.agent.allow_slow_bash = False
        self.cfg.agent.post_action_settle_ms = int(os.environ.get('DSH_ORB_REFLEX_SETTLE_MS', '150'))
        self.cfg.agent.post_action_fresh_timeout_ms = 300
        self.cfg.agent.watch_max_edge = int(os.environ.get('DSH_ORB_REFLEX_MAX_EDGE', '1470'))
        self.cfg.agent.jpeg_quality = 78
        self.cfg.agent.reflect_mode = 'smart'
        self.cfg.agent.max_steps_per_task = int(os.environ.get('DSH_ORB_REFLEX_MAX_STEPS', '36'))
        self.cfg.agent.think_frame_interval_ms = 220
        self.cfg.agent.early_action_on_partial = True
        self.cfg.context.runs_dir = os.environ.get('DSH_ORB_REFLEX_RUNS_DIR') or str(
            Path(os.environ.get('LOCALAPPDATA', str(Path.home()))) / 'dsh-orb' / 'reflex' / 'runs'
        )
        self.cfg.context.persistent_desktop_memory = False
        self.cfg.context.restore_recent_memory = False
        self.cfg.context.prefill_on_rollover = False
        self.cfg.context.keep_initial_frame = False
        self.cfg.llm.base_url = 'http://127.0.0.1:9/v1'  # Python itself never talks to network

        self.llm = BridgeDualModeLLM(lambda m: send_json(m, sanitize=False, max_bytes=64 * 1024 * 1024), loop)
        self.asr = NullASR()
        self.executor = GuardedExecutor(dry_run=self.default_dry_run)
        self.grabber = FastScreenGrabber()

        self._secure_lock = self.executor._secure_lock
        self._secure_waiters = self.executor._secure_waiters
        self._secure_fail_count = 0
        self._last_secure_fail_event = 0.0

        self.runtime = SkyDiveRuntime(
            self.cfg,
            llm=self.llm,
            asr=self.asr,
            executor=self.executor,
            frame_provider=self._frame_provider_sync,
            fresh_frame_provider=self._fresh_frame_provider,
        )
        self.runtime.memory.set_system_prompt(build_reflex_system_prompt())
        self._orig_visual_diff = self.runtime._visual_diff_ratio
        self.runtime._visual_diff_ratio = self.grabber.diff_ratio  # type: ignore[method-assign]

        self._queue = self.runtime.subscribe()
        self._shutting_down = False
        self._task_active = False
        self._paused = False
        self._epoch = 0
        self._stop_requested = False
        self._timed_out_epoch = -1
        self._session_goal = ''
        self._goal_task: asyncio.Task[Any] | None = None
        self._settle_task: asyncio.Task[Any] | None = None
        self._watchdog_task: asyncio.Task[Any] | None = None
        self._pause_keepalive_task: asyncio.Task[Any] | None = None
        self._consumer_task: asyncio.Task[Any] | None = None
        self._task_start_perf = 0.0
        self._first_action_ms: float | None = None
        self._first_ttft_ms: float | None = None
        self._last_summary_hint = ''

        self.esc_monitor = GlobalEscMonitor(loop, self._on_esc, double_window_s=0.7)
        try:
            self.esc_monitor.start()
        except Exception as exc:
            print('[bridge] Esc monitor start failed: ' + str(exc), file=sys.stderr, flush=True)

        atexit.register(release_all_inputs)
        self._consumer_task = asyncio.create_task(self._consume_events())

    # ---------- secure regions (thread-safe, fail closed) ----------
    def handle_secure_regions_reply_thread(self, msg: dict[str, Any]) -> None:
        self.executor.handle_secure_regions_reply(msg)

    def _request_secure_regions_sync(self, hwnd: int, timeout_s: float = 0.8) -> list[dict[str, Any]] | None:
        return self.executor._request_secure_regions_sync(hwnd, timeout_s=timeout_s)

    def _preflight_secure_mask(self) -> bool:
        """Bounded warm-up of password-mask verification before submit_text captures frame 1.

        Runs inside asyncio.to_thread so it NEVER delays the 'start' accepted ack (~1ms).
        Only queries the real foreground window hwnd (never hwnd=0 desktop-wide FindAll, which
        takes 1.6~3.9s cold and monopolizes the host's strictly serial UIA queue). Foreground-hwnd
        UIA scans take ~35ms warm (~634ms first time). When a live host still runs .173 JS, its
        warmSecureRegionsProvider() enqueues provider(0) first and its 750ms per-request timer
        fails our early queued retries; once that desktop scan finishes (~3.9s) and stale hwnd
        scans drain (~35ms each), the next retry succeeds within tens of ms. Total budget: 6.5s.
        Gate 2.5 still provides a non-fatal safety net if warm-up cannot confirm within budget.
        """
        t_start = time.monotonic()
        budget_s = 6.5
        attempts = 0
        try:
            hwnd = int(foreground_hwnd_and_title()[0] or 0)
        except Exception:
            hwnd = 0
        if hwnd <= 0:
            return False
        while (time.monotonic() - t_start) < budget_s:
            if getattr(self, '_shutting_down', False):
                return False
            attempts += 1
            try:
                regions = self._request_secure_regions_sync(hwnd, timeout_s=0.9)
            except Exception:
                regions = None
            if regions is not None:
                self.executor.secure_hold = False
                elapsed_ms = (time.monotonic() - t_start) * 1000.0
                print(
                    f'[bridge] secure mask preflight confirmed in {elapsed_ms:.0f}ms after {attempts} attempt(s)',
                    file=sys.stderr,
                    flush=True,
                )
                return True
            time.sleep(0.12)
        print(
            f'[bridge] secure mask preflight budget {budget_s}s exhausted after {attempts} attempt(s); non-fatal hold armed',
            file=sys.stderr,
            flush=True,
        )
        return False

    def _frame_provider_sync(self, seq: int) -> ScreenFrame:
        return self._capture_masked_frame_sync(seq)

    async def _fresh_frame_provider(self, seq: int) -> ScreenFrame:
        return await asyncio.to_thread(self._capture_masked_frame_sync, seq)

    def _capture_masked_frame_sync(self, seq: int) -> ScreenFrame:
        t0 = time.time()
        out_w, out_h = 960, 600
        try:
            rgb_arr, phys_w, phys_h = self.grabber.capture_rgb_resized(self.cfg.agent.watch_max_edge)
            out_h, out_w = int(rgb_arr.shape[0]), int(rgb_arr.shape[1])
            hwnd, _title = foreground_hwnd_and_title()
            regions = self._request_secure_regions_sync(hwnd, timeout_s=1.8)
            if regions is None:
                # FAIL CLOSED: never encode or transmit unverified pixels.
                self.executor.secure_hold = True
                self._secure_fail_count += 1
                now = time.time()
                if now - self._last_secure_fail_event >= 3.0:
                    self._last_secure_fail_event = now
                    emit_event('security_mask_fail_closed', text='secure_regions 超时或失败，已使用纯色安全占位并暂停真实输入', secureFailCount=self._secure_fail_count)
                im = Image.new('RGB', (out_w, out_h), (18, 20, 26))
                dr = ImageDraw.Draw(im)
                dr.text((24, max(12, out_h // 2 - 12)), 'SCREEN WITHHELD (secure_regions timeout/fail-closed)', fill=(235, 90, 90))
            else:
                self.executor.secure_hold = False
                sx = float(out_w) / float(max(1, phys_w))
                sy = float(out_h) / float(max(1, phys_h))
                for r in regions:
                    x0 = max(0, min(out_w, int(round(r['x'] * sx))))
                    y0 = max(0, min(out_h, int(round(r['y'] * sy))))
                    x1 = max(0, min(out_w, int(round((r['x'] + r['width']) * sx))))
                    y1 = max(0, min(out_h, int(round((r['y'] + r['height']) * sy))))
                    if x1 > x0 and y1 > y0:
                        rgb_arr[y0:y1, x0:x1] = 0
                im = Image.fromarray(rgb_arr, mode='RGB')
            buf = io.BytesIO()
            im.save(buf, format='JPEG', quality=78)
            data = buf.getvalue()
            ts = time.time()
            if ts <= t0:
                ts = t0 + 0.005
            return ScreenFrame(jpeg_bytes=data, width=out_w, height=out_h, seq=int(seq), ts=max(ts, time.time()))
        except Exception as exc:
            print('[bridge] capture failed: ' + str(exc), file=sys.stderr, flush=True)
            self.executor.secure_hold = True
            im = Image.new('RGB', (out_w, out_h), (18, 20, 26))
            buf = io.BytesIO()
            im.save(buf, format='JPEG', quality=70)
            return ScreenFrame(jpeg_bytes=buf.getvalue(), width=out_w, height=out_h, seq=int(seq), ts=time.time())

    # ---------- events ----------
    async def _consume_events(self) -> None:
        while not self._shutting_down:
            try:
                ev = await asyncio.wait_for(self._queue.get(), timeout=0.2)
            except asyncio.TimeoutError:
                continue
            except asyncio.CancelledError:
                break
            try:
                kind = str(ev.type)
                d = dict(ev.data or {})
                if kind == 'task.started':
                    if self._first_ttft_ms is None and self.llm.last_ttft_ms is not None:
                        self._first_ttft_ms = float(self.llm.last_ttft_ms)
                    emit_event('task_started', text=_clean_text(d.get('goal', ''), 300), taskActive=True)
                elif kind == 'action.emit':
                    verb = str(d.get('verb', ''))
                    raw = _clean_text(d.get('raw', ''), 300)
                    if self._first_action_ms is None and self._task_start_perf > 0 and verb not in ('noop', 'say'):
                        self._first_action_ms = round((time.perf_counter() - self._task_start_perf) * 1000.0, 1)
                    if verb not in ('noop',):
                        emit_event('action', text=raw, data={'verb': verb, 'args': d.get('args', {}), 'step': d.get('step')})
                elif kind == 'action.result':
                    if not d.get('ok', True):
                        emit_event('progress', summary='动作执行未成功：' + _clean_text(d.get('error') or '未知原因', 200), data={'ok': False, 'verb': d.get('verb')})
                elif kind == 'assistant.reply':
                    txt = _clean_text(d.get('text', ''), 1000)
                    if txt:
                        self._last_summary_hint = txt
                        emit_event('speech', text=txt)
                elif kind == 'task.completed':
                    # Bridge emits one authoritative task_finished from its tracker; forward as progress.
                    emit_event('progress', summary='本轮桌面执行结束', totalSteps=d.get('total_steps'))
                elif kind == 'task.stopped':
                    emit_event('state_changed', summary='task.stopped:' + _clean_text(d.get('reason', ''), 60), state='idle')
                elif kind == 'error':
                    emit_event('error', text=_clean_text(d.get('message') or d.get('error') or 'engine error', 400))
            except Exception as exc:
                print('[bridge] event forward error: ' + str(exc), file=sys.stderr, flush=True)

    # ---------- task lifecycle ----------
    def _extract_summary(self, res: dict[str, Any]) -> str:
        steps = res.get('steps') if isinstance(res.get('steps'), list) else []
        done_txt = ''
        say_txt = ''
        for st in reversed(steps):
            if not isinstance(st, dict):
                continue
            for a in reversed(st.get('actions') or []):
                if not isinstance(a, dict):
                    continue
                v = str(a.get('verb', ''))
                txt = str((a.get('args') or {}).get('text', '') or '').strip()
                if v == 'done' and txt and not done_txt:
                    done_txt = txt
                elif v == 'say' and txt and not say_txt:
                    say_txt = txt
            if done_txt:
                break
        if done_txt:
            return _clean_text(done_txt, 600)
        if say_txt:
            return _clean_text(say_txt, 600)
        if self._last_summary_hint:
            return _clean_text(self._last_summary_hint, 600)
        err = str(res.get('error') or '').strip()
        if err:
            return _clean_text(err, 400)
        return f"任务结束（状态 {res.get('status', 'unknown')}，共 {res.get('total_steps', 0)} 步）"

    def _finish_once(self, epoch: int, status: str, summary: str, extra: dict[str, Any] | None = None) -> None:
        self._task_active = False
        self._paused = False
        self.executor.secure_hold = False
        self._cancel_pause_keepalive()
        payload: dict[str, Any] = {
            'status': status,
            'summary': _clean_text(summary, 800),
            'actionsDone': self.executor.actions_done,
            'taskActive': False,
        }
        ttft = self._first_ttft_ms if self._first_ttft_ms is not None else self.llm.last_ttft_ms
        if ttft is not None:
            payload['ttftMs'] = round(float(ttft), 1)
        if self._first_action_ms is not None:
            payload['firstActionMs'] = self._first_action_ms
        if self.executor.guard_rejections:
            payload['guardRejections'] = self.executor.guard_rejections
        payload['secureHoldBlocks'] = int(getattr(self.executor, 'secure_hold_blocks', 0) or 0)
        if extra:
            payload.update(extra)
        emit_event('task_finished', text=payload['summary'], summary=payload['summary'], **{k: v for k, v in payload.items() if k not in ('summary',)})

    async def _watchdog(self, epoch: int, max_ms: int) -> None:
        try:
            await asyncio.sleep(max(0.2, max_ms / 1000.0))
            if self._shutting_down or epoch != self._epoch or not self._task_active:
                return
            self._timed_out_epoch = epoch
            self.executor.request_stop()
            await self.runtime.stop_current('user_stop')
            self.executor.clear_stop()
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            print('[bridge] watchdog error: ' + str(exc), file=sys.stderr, flush=True)

    async def _run_and_track(self, epoch: int, composed_goal: str, source: str, max_ms: int) -> None:
        res: dict[str, Any] | None = None
        wd: asyncio.Task[Any] | None = None
        try:
            wd = asyncio.create_task(self._watchdog(epoch, max_ms))
            # Pre-warm secure mask on the real foreground hwnd BEFORE frame 1 capture in submit_text.
            # start was already acked before _run_and_track was scheduled, so this never delays ack.
            # Failure here is non-fatal: Gate 2.5 still re-verifies live and suspends per action safely.
            try:
                await asyncio.to_thread(self._preflight_secure_mask)
            except Exception as pre_exc:
                print('[bridge] secure mask preflight error (non-fatal): ' + _clean_text(pre_exc, 200), file=sys.stderr, flush=True)
            res = await self.runtime.submit_text(composed_goal, source=source, wait=True)
        except asyncio.CancelledError:
            # Cancelled either by explicit lifecycle epoch change (silence) or by partial speech preemption.
            if self._shutting_down or epoch != self._epoch:
                return
            self._settle_task = asyncio.create_task(self._settle_after_partial(epoch))
            return
        except Exception as exc:
            if self._shutting_down or epoch != self._epoch:
                return
            self._finish_once(epoch, 'error', '执行出错：' + _clean_text(exc, 300))
            return
        finally:
            if wd is not None and not wd.done():
                wd.cancel()

        if self._shutting_down or epoch != self._epoch:
            return
        status = str((res or {}).get('status') or 'completed')
        summary = self._extract_summary(res or {})
        if self._timed_out_epoch == epoch:
            status = 'timeout'
            summary = '任务超时已自动停止：' + summary
        if self.executor.guard_rejections > 0 and status == 'error':
            summary = '已触发窗口白名单安全保护停止任务'
        self.executor.secure_hold = False
        extra_fin: dict[str, Any] = {}
        steps_list = (res or {}).get('steps') or []
        if isinstance(steps_list, list) and steps_list:
            first_step = steps_list[0] if isinstance(steps_list[0], dict) else {}
            ft = first_step.get('fast_ttft_ms')
            if isinstance(ft, (int, float)) and ft > 0:
                extra_fin['ttftMs'] = ft
        self._finish_once(epoch, status, summary, extra_fin)

    async def _settle_after_partial(self, epoch: int) -> None:
        # Partial speech superseded main goal; wait until runtime + queued partials settle for 1.2s quiet.
        last_busy = time.monotonic()
        try:
            while not self._shutting_down and epoch == self._epoch:
                rq = self.runtime._partial_requeue_task
                busy = (not self.runtime.is_idle) or (rq is not None and not rq.done())
                if busy:
                    last_busy = time.monotonic()
                elif (time.monotonic() - last_busy) >= 1.2:
                    break
                await asyncio.sleep(0.1)
            if self._shutting_down or epoch != self._epoch:
                return
            st = self.runtime.status()
            summary = self._last_summary_hint or f"语音补充指令已处理（{st.get('state')}）"
            self._finish_once(epoch, 'completed', summary, {'viaPartial': True})
        except asyncio.CancelledError:
            return

    def _cancel_pause_keepalive(self) -> None:
        t = self._pause_keepalive_task
        self._pause_keepalive_task = None
        if t is not None and not t.done():
            t.cancel()

    async def _pause_keepalive_loop(self) -> None:
        # Upstream executor_worker auto-resumes _resume_event after 6.0s timeout; refresh every 3s while paused.
        try:
            while not self._shutting_down and self._paused:
                await asyncio.sleep(3.0)
                if self._paused and not self._shutting_down:
                    self.runtime.set_soft_pause(True)
        except asyncio.CancelledError:
            pass

    def _on_esc(self, is_double: bool) -> None:
        if is_double and not self._shutting_down:
            asyncio.create_task(self._emergency_stop())

    async def _emergency_stop(self) -> None:
        self._epoch += 1
        self._stop_requested = True
        self.executor.request_stop()
        was_active = self._task_active
        try:
            await asyncio.wait_for(self.runtime.stop_current('user_stop'), timeout=0.5)
        except Exception:
            pass
        self.executor.clear_stop()
        self._stop_requested = False
        emit_event('esc_emergency_stop', text='双击 Esc 急停已触发，任务已终止并释放按键', taskActive=False, wasActive=was_active)
        self._task_active = False
        self._paused = False
        if was_active:
            self._finish_once(self._epoch, 'cancelled', '双击 Esc 急停')

    async def handle_command(self, msg: dict[str, Any]) -> None:
        cmd_id = msg.get('id')
        cmd = str(msg.get('cmd') or msg.get('command') or '').strip().lower()
        try:
            if cmd in ('hello', 'ping'):
                _ox, _oy, w, h = get_windows_primary_bounds()
                self._reply(cmd_id, True, ready=True, version=self.version, pmv2=bool(_PMV2_OK), screenWidth=int(w), screenHeight=int(h), pid=os.getpid(), state='idle', taskActive=self._task_active)
                return

            if cmd == 'start':
                goal = str(msg.get('goal') or '').strip()
                if not goal:
                    self._reply(cmd_id, False, error='goal is required')
                    return
                mem = msg.get('memoryDigest')
                mem_s = str(mem) if isinstance(mem, str) and mem.strip() else None
                titles = msg.get('allowedWindowTitles')
                titles_list = [str(t) for t in titles] if isinstance(titles, list) else None
                max_ms = msg.get('maxDurationMs')
                max_ms_i = int(max_ms) if isinstance(max_ms, (int, float)) and max_ms > 0 else None
                dry = msg.get('dryRun')
                dry_b = bool(dry) if isinstance(dry, bool) else None
                # Kick off in background; NEVER await whole goal completion before ack!
                asyncio.create_task(self._start_new_goal_and_ack(cmd_id, goal, mem_s, dry_b, titles_list, max_ms_i))
                return

            if cmd == 'partial':
                text = str(msg.get('text') or '').strip()
                if not text:
                    self._reply(cmd_id, True, status='skipped')
                    return
                # Upstream submit_partial_speech calls stop_current('superseded_by_partial_speech') when a
                # task is active, killing a running main goal on background chatter / late ASR partials.
                # Explicit user redirection goes through 'final' -> _start_final_background instead.
                if self.runtime._state == 'running':
                    self._reply(cmd_id, True, status='deferred_while_running', taskActive=True)
                    return
                try:
                    res = await self.runtime.submit_partial_speech(text, wait=False, allow_instant_match=True)
                    # submit_partial_speech(wait=False) is non-blocking (returns queued/early_started/early_acted).
                    if res.get('status') == 'early_started' and self._task_active:
                        pass
                    self._reply(cmd_id, True, status=str(res.get('status') or 'ok'), result=_sanitize_data(res))
                except Exception as exc:
                    emit_event('error', text='partial 处理异常：' + _clean_text(exc, 200))
                    self._reply(cmd_id, False, error=_clean_text(exc, 300))
                return

            if cmd == 'final':
                text = str(msg.get('text') or '').strip()
                if not text:
                    self._reply(cmd_id, False, error='text is required for final')
                    return
                # Upstream submit_partial_speech is ONLY for non-final utterances (it tells model 'user is STILL speaking'
                # and forbids done/type/press). So authoritative final speech maps to submit_text (full action capability
                # executes to done). Bump epoch via _start_new_goal so preemption cannot duplicate task_finished.
                goal = text
                self._reply(cmd_id, True, accepted=True, mapping='submit_text')
                asyncio.create_task(self._start_final_background(goal))
                return

            if cmd == 'stop':
                t0 = time.perf_counter()
                reason_raw = msg.get('reason')
                reason = reason_raw.strip() if isinstance(reason_raw, str) and reason_raw.strip() else 'user_stop'
                self._epoch += 1
                was_active = self._task_active
                self._stop_requested = True
                self.executor.request_stop()
                self.runtime.set_soft_pause(False)
                self._cancel_pause_keepalive()
                self.llm.cancel_all_pending('user_stop')
                # Yield to let cancel_all_pending wake generators, then runtime.stop_current joins task.
                try:
                    await asyncio.wait_for(self.runtime.stop_current(reason), timeout=0.5)
                except asyncio.TimeoutError:
                    print('[bridge] stop_current timed out after 500ms', file=sys.stderr, flush=True)
                self.executor.clear_stop()
                self._stop_requested = False
                self._task_active = False
                self._paused = False
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                if was_active:
                    emit_event('task_finished', summary='已手动停止', status='cancelled', actionsDone=self.executor.actions_done, taskActive=False)
                self._reply(cmd_id, True, stopped=True, taskActive=False, elapsedMs=round(elapsed_ms, 2), stopReason=reason)
                return

            if cmd == 'pause':
                paused = bool(msg.get('paused', True))
                self._paused = paused
                self.runtime.set_soft_pause(paused)
                self._cancel_pause_keepalive()
                if paused:
                    self._pause_keepalive_task = asyncio.create_task(self._pause_keepalive_loop())
                self._reply(cmd_id, True, paused=paused, taskActive=self._task_active)
                return

            if cmd == 'status':
                st = _sanitize_data(self.runtime.status())
                self._reply(cmd_id, True, status=st, taskActive=self._task_active, paused=self._paused, actionsDone=self.executor.actions_done, lastTtftMs=self.llm.last_ttft_ms, guard=self.executor.status_dict(), secureHoldBlocks=self.executor.secure_hold_blocks, state=('running' if self._task_active and not self._paused else ('paused' if self._paused and self._task_active else 'idle')))
                return

            if cmd == 'shutdown':
                self._reply(cmd_id, True, shuttingDown=True)
                self._shutting_down = True
                inbox_global_put({'type': '__shutdown_now__'})
                return

            self._reply(cmd_id, False, error=f'unknown command: {cmd}')
        except Exception as exc:
            self._reply(cmd_id, False, error=_clean_text(exc, 300))

    async def _start_new_goal_and_ack(self, cmd_id: Any, goal: str, mem: str | None, dry: bool | None, titles: list[str] | None, max_ms: int | None) -> None:
        try:
            # Fast synchronous state setup happens before runtime stop_current await completes; send ack right after.
            is_dry = self.default_dry_run if dry is None else bool(dry)
            self.executor.dry_run = is_dry
            self.cfg.agent.dry_run = is_dry
            self.executor.allowed_window_titles = [str(x).strip() for x in (titles or []) if str(x).strip()]
            self.executor.actions_done = 0
            self.executor.clear_stop()
            self._stop_requested = False
            self._paused = False
            self._epoch += 1
            epoch = self._epoch
            if self._settle_task is not None and not self._settle_task.done():
                self._settle_task.cancel()
            # Ack immediately so host startTask never blocks on previous task teardown.
            self._reply(cmd_id, True, accepted=True, status='accepted', taskActive=True, dryRun=self.executor.dry_run, allowedWindowTitles=self.executor.allowed_window_titles)
            self._task_start_perf = time.perf_counter()
            self._first_action_ms = None
            self._first_ttft_ms = None
            self._last_summary_hint = ''
            self._session_goal = goal
            self._task_active = True
            await self.runtime.stop_current('user_stop')
            if self._shutting_down or epoch != self._epoch:
                return
            self.runtime.set_soft_pause(False)
            digest = (mem or '').strip()
            composed = (f'[背景记忆参考（供理解上下文，不覆盖当前指令）]\n{digest[:3000]}\n\n[当前实时任务目标]\n{goal}' if digest else goal)
            budget = max(1000, int(max_ms)) if max_ms else int(os.environ.get('DSH_ORB_REFLEX_DEFAULT_MAX_MS', '120000'))
            self._goal_task = asyncio.create_task(self._run_and_track(epoch, composed, 'text', budget))
        except Exception as exc:
            if not self._shutting_down:
                self._task_active = False
                self._reply(cmd_id, False, error=_clean_text(exc, 300))

    async def _start_final_background(self, goal: str) -> None:
        # Reuse start_new_goal (keeps current dryRun/whitelist settings), source='voice' so goal runs to completion.
        try:
            self._epoch += 1
            epoch = self._epoch
            if self._settle_task is not None and not self._settle_task.done():
                self._settle_task.cancel()
            self.executor.clear_stop()
            self._stop_requested = False
            self._paused = False
            await self.runtime.stop_current('user_stop')
            if self._shutting_down or epoch != self._epoch:
                return
            self.runtime.set_soft_pause(False)
            self._task_start_perf = time.perf_counter()
            self._first_action_ms = None
            self._first_ttft_ms = None
            self._last_summary_hint = ''
            self._session_goal = goal
            self._task_active = True
            budget = int(os.environ.get('DSH_ORB_REFLEX_DEFAULT_MAX_MS', '120000'))
            self._goal_task = asyncio.create_task(self._run_and_track(epoch, goal, 'voice', budget))
        except Exception as exc:
            if not self._shutting_down:
                self._finish_once(self._epoch, 'error', 'final 指令执行失败：' + _clean_text(exc, 200))

    def _reply(self, cmd_id: Any, ok: bool, **fields: Any) -> None:
        msg: dict[str, Any] = {'type': 'reply', 'id': cmd_id, 'ok': bool(ok)}
        for k, v in fields.items():
            msg[k] = v
        send_json(msg, sanitize=True, max_bytes=64_000)

    async def shutdown_cleanup(self) -> None:
        if self._shutting_down and getattr(self, '_cleaned', False):
            return
        self._shutting_down = True
        self._cleaned = True
        self.executor.request_stop()
        self.llm.cancel_all_pending('shutdown')
        for t in (self._watchdog_task, self._settle_task, self._goal_task):
            if t is not None and not t.done():
                t.cancel()
        self._cancel_pause_keepalive()
        if self._consumer_task is not None:
            self._consumer_task.cancel()
        try:
            self.esc_monitor.stop()
        except Exception:
            pass
        try:
            await self.runtime.aclose()
        except Exception as exc:
            print('[bridge] aclose error: ' + str(exc), file=sys.stderr, flush=True)
        try:
            self.runtime.unsubscribe(self._queue)
        except Exception:
            pass
        try:
            self.grabber.close()
        except Exception:
            pass
        try:
            await asyncio.get_running_loop().shutdown_default_executor()
        except Exception:
            pass
        release_all_inputs()


inbox_global_put: Any = lambda m: None

# --- Stdin reader thread + main entry ---
def main() -> None:
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    inbox: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
    global inbox_global_put
    inbox_global_put = inbox.put_nowait
    bridge_box: dict[str, Any] = {}

    def on_raw_line(line_bytes: bytes) -> None:
        s = line_bytes.decode('utf-8', errors='replace').strip()
        if not s:
            return
        try:
            msg = json.loads(s)
        except Exception:
            return
        if not isinstance(msg, dict):
            return
        t = msg.get('type')
        b: ReflexBridge | None = bridge_box.get('bridge')
        if t == 'secure_regions_reply':
            # Resolve synchronously in reader thread -> safe even if loop thread awaits capture.
            if b is not None:
                b.handle_secure_regions_reply_thread(msg)
            return
        if t in ('llm_chunk', 'llm_done', 'llm_error', 'llm_cancel_ack'):
            loop.call_soon_threadsafe(lambda m=msg: b.llm.handle_host_message(m) if b is not None else None)
            return
        loop.call_soon_threadsafe(inbox.put_nowait, msg)

    def stdin_reader() -> None:
        try:
            while True:
                line = sys.stdin.buffer.readline()
                if not line:
                    break
                on_raw_line(line)
        except Exception:
            pass
        finally:
            try:
                loop.call_soon_threadsafe(inbox.put_nowait, {'type': '__stdin_eof__'})
            except Exception:
                pass

    t = threading.Thread(target=stdin_reader, name='reflex-stdin-reader', daemon=True)
    t.start()

    def _sig_handler(signum: Any, frame: Any) -> None:
        release_all_inputs()
        bridge_box.get('sig_flag', {})['stop'] = True
        try:
            loop.call_soon_threadsafe(inbox.put_nowait, {'type': '__signal__'})
        except Exception:
            pass

    for sname in ('SIGTERM', 'SIGINT'):
        if hasattr(signal, sname):
            try:
                signal.signal(getattr(signal, sname), _sig_handler)
            except Exception:
                pass

    async def runner() -> None:
        bridge = ReflexBridge(loop)
        bridge_box['bridge'] = bridge
        try:
            while True:
                msg = await inbox.get()
                mtype = msg.get('type')
                if mtype in ('__stdin_eof__', '__signal__', '__shutdown_now__'):
                    bridge._shutting_down = True
                    break
                if mtype in ('llm_cancel',):
                    bridge.llm.handle_host_message({'type': 'llm_error', 'reqId': msg.get('reqId'), 'error': 'cancelled by host'})
                    continue
                if msg.get('id') is not None and (msg.get('cmd') or msg.get('command')):
                    asyncio.create_task(bridge.handle_command(msg))
                    continue
                # Non-id push messages from host
                if mtype in ('llm_chunk', 'llm_done', 'llm_error'):
                    bridge.llm.handle_host_message(msg)
        finally:
            await bridge.shutdown_cleanup()

    try:
        loop.run_until_complete(runner())
    finally:
        release_all_inputs()
        try:
            pending = [t for t in asyncio.all_tasks(loop) if not t.done()]
            for t in pending:
                t.cancel()
            if pending:
                loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
        except Exception:
            pass
        loop.close()
        release_all_inputs()
    os._exit(0)


if __name__ == '__main__':
    main()