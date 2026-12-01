#!/usr/bin/env python3
# TaskPilot — Stage 6 Ghost Driver (Windows GUI automation worker)
# ------------------------------------------------------------------------
# Owns the ONE serialized OS-level GUI lane used by Ghost Mode:
#   window focus → Bezier ghost-cursor glide (0.4–0.7s) → click →
#   human-typed trigger prompt → Enter
# plus the click-through floating agent-pill HUD and the instant human
# kill-switch (mouse moved > 15px from the bot's coordinates, or Esc →
# abort < 50ms, never presses Enter, POSTs /api/ghost/interrupt).
#
# Browser AI tabs (ChatGPT / Gemini / Claude) stay fully parallel via the
# Chrome Extension — they never touch the OS mouse. Only desktop clicks and
# typing pass through this process, one job at a time (FIFO queue).
#
# Controlled by the Node server (lib/ghost.js) over local HTTP:
#   GET  /health           → liveness + busy state
#   POST /type             → {text, x, y, windowTitle, taskId, hud}  (the full desktop dispatch)
#   POST /hud              → {badge, role, label} — background-agent pill update
#   POST /calibrate/start  → arm 🎯 calibration (capture on F8)
#   POST /stop             → drop queue + abort the active job
#
# Run:  python gui-agent/ghost_driver.py      (deps: pip install -r gui-agent/requirements.txt)
# ------------------------------------------------------------------------
import json
import math
import os
import queue
import random
import sys
import threading
import time
import ctypes
import ctypes.wintypes as wt
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Windows consoles/pipes default to cp1252 — window titles and log arrows (→, —) would
# raise UnicodeEncodeError. Force UTF-8 so logging never crashes the driver.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

# ---- third-party imports with a helpful failure message -------------------
MISSING = []
try:
    import pyautogui
except ImportError:
    MISSING.append("pyautogui")
try:
    import pyperclip
except ImportError:
    MISSING.append("pyperclip")
try:
    from pynput.keyboard import Controller as KbController, Key, Listener as KbListener
except ImportError:
    MISSING.append("pynput")
try:
    from pynput.mouse import Listener as MouseListener
except ImportError:
    MISSING.append("pynput")

if MISSING:
    print("[ghost] missing dependencies: " + ", ".join(MISSING))
    print("[ghost] install them first:  pip install -r " + os.path.join(os.path.dirname(os.path.abspath(__file__)), "requirements.txt"))
    sys.exit(1)

import tkinter as tk

# ---- configuration ---------------------------------------------------------
SERVER_BASE = "http://127.0.0.1:" + os.environ.get("TASKPILOT_PORT", "7860")
DRIVER_PORT = int(os.environ.get("GHOST_DRIVER_PORT", "7862"))

pyautogui.PAUSE = 0.0        # we pace every movement ourselves
pyautogui.FAILSAFE = False   # our own <50ms kill-switch is the safety net, not the corner

# Human typing rhythm (Stage 6 §B)
INTER_KEY_MS = (12, 42)      # randomized inter-key delay
MICRO_PAUSE_MS = (60, 110)   # slight pause after spaces / commas / periods
PAUSE_AFTER_CHARS = " ,."
PASTE_THRESHOLD = 250        # > 250 chars → type the first 150, paste the remainder
PASTE_TYPE_COUNT = 150
GLIDE_MIN_S, GLIDE_MAX_S = 0.4, 0.7
KILL_DEVIATION_PX = 15.0     # physical mouse deviation that trips the kill-switch
WATCH_INTERVAL_S = 0.01      # 10ms watcher sampling → abort well under 50ms

BADGE_EMOJI = {"green": "🟢", "purple": "🟣", "orange": "🟠", "red": "🔴", "blue": "🔵"}

# ---- Win32 bindings -----------------------------------------------------------
# Use a PRIVATE WinDLL instance and bind signatures on it. NEVER mutate
# ctypes.windll.user32.*: windll is a process-wide cache whose function objects are
# shared with pyautogui and pynput — setting argtypes there poisons THEIR calls
# (the live 'expected LP_POINT instance instead of pointer to POINT' TypeError was
# exactly that: our POINTER(POINT) argtype rejecting pyautogui's byref(wintypes.POINT)).
# Use the canonical wintypes classes everywhere so even cross-library arguments match.
user32 = ctypes.WinDLL("user32", use_last_error=True)

POINT = wt.POINT    # canonical win32 POINT (same class pyautogui/pynput construct)
LPPOINT = wt.LPPOINT
HWND = wt.HWND
GA_ROOT = 2
SW_RESTORE = 9
GWL_EXSTYLE = -20
WS_EX_LAYERED = 0x00080000
WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000

WNDENUMPROC = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

user32.GetCursorPos.argtypes = [LPPOINT]                       # out: LPPOINT (pass byref)
user32.GetCursorPos.restype = wt.BOOL
user32.WindowFromPoint.argtypes = [POINT]                      # in: POINT BY VALUE
user32.WindowFromPoint.restype = HWND
user32.ClientToScreen.argtypes = [HWND, LPPOINT]               # in/out: LPPOINT (pass byref)
user32.ClientToScreen.restype = wt.BOOL
user32.ScreenToClient.argtypes = [HWND, LPPOINT]               # in/out: LPPOINT (pass byref)
user32.ScreenToClient.restype = wt.BOOL
user32.GetAncestor.argtypes = [HWND, wt.UINT]
user32.GetAncestor.restype = HWND
user32.GetParent.argtypes = [HWND]
user32.GetParent.restype = HWND
user32.IsWindowVisible.argtypes = [HWND]
user32.IsWindowVisible.restype = wt.BOOL
user32.GetWindowTextLengthW.argtypes = [HWND]
user32.GetWindowTextLengthW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [HWND, wt.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.EnumWindows.argtypes = [WNDENUMPROC, wt.LPARAM]
user32.EnumWindows.restype = wt.BOOL
user32.SetForegroundWindow.argtypes = [HWND]
user32.SetForegroundWindow.restype = wt.BOOL
user32.ShowWindow.argtypes = [HWND, ctypes.c_int]
user32.ShowWindow.restype = wt.BOOL
user32.GetWindowLongW.argtypes = [HWND, ctypes.c_int]
user32.GetWindowLongW.restype = ctypes.c_long
user32.SetWindowLongW.argtypes = [HWND, ctypes.c_int, ctypes.c_long]
user32.SetWindowLongW.restype = ctypes.c_long
user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.GetSystemMetrics.restype = ctypes.c_int
user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
user32.SetCursorPos.restype = wt.BOOL
user32.GetForegroundWindow.argtypes = []
user32.GetForegroundWindow.restype = HWND

INPUT_BLOCKED_MSG = ("Windows is not accepting mouse/keyboard input right now — the Remote Desktop "
                     "window is probably minimized, or the screen is locked. Keep the desktop visible "
                     "(RDP window open, not minimized) while TaskPilot types.")


def input_desktop_available():
    """Read-only probe: on a minimized RDP session or a locked screen the input desktop is
    not ours — GetCursorPos fails with ERROR_ACCESS_DENIED and Windows silently drops every
    injected mouse/keyboard event (SetCursorPos, SendInput, F8 hotkey capture)."""
    pt = POINT()
    return bool(user32.GetCursorPos(ctypes.byref(pt)))

# ---- shared ghost state -----------------------------------------------------
class GhostState:
    def __init__(self):
        self.lock = threading.RLock()
        self.abort = threading.Event()   # kill-switch — checked between keystrokes
        self.active = False              # True while a job owns the OS mouse/keyboard
        self.job = None
        self.bot_pos = (0, 0)            # last position the bot commanded
        self.glide_step = 0              # px per commanded glide step (watcher headroom)
        self.calibrating = False
        self.cal_target = None           # {endpointId, slot} for per-endpoint bridge calibration
        self.jobs = queue.Queue()
        # rendered by the main-thread HudPill.pump() every 90ms
        self.hud = {"badge": "green", "role": "", "label": "Idle", "progress": None,
                    "visible": False, "anchor": None}

STATE = GhostState()
KB = KbController()


def now():
    return time.strftime("%H:%M:%S")


def log_line(msg):
    print(f"[ghost {now()}] {msg}", flush=True)


# ---- low-level Win32 helpers ------------------------------------------------
def cursor_pos():
    pt = POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    return (int(pt.x), int(pt.y))


def window_title_at(x, y):
    """Title of the top-level window under a screen point (calibration capture)."""
    try:
        hwnd = user32.WindowFromPoint(POINT(int(x), int(y)))  # POINT passed BY VALUE
        if not hwnd:
            return ""
        root = user32.GetAncestor(hwnd, GA_ROOT)
        buf = ctypes.create_unicode_buffer(512)
        user32.GetWindowTextW(root or hwnd, buf, 512)
        return buf.value
    except Exception:
        return ""


def String(s):
    return str(s or "")


def list_windows():
    """Visible, titled top-level windows (for picking a desktop bridge endpoint)."""
    out = []

    @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def on_window(hwnd, _lparam):
        if user32.IsWindowVisible(hwnd):
            n = user32.GetWindowTextLengthW(hwnd)
            if n > 0:
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, buf, n + 1)
                t = buf.value.strip()
                if t and t not in ("Program Manager", "taskpilot-ghost-hud") and t not in out:
                    out.append(t)
        return True

    user32.EnumWindows(on_window, 0)
    return out[:80]


def find_window(title_sub):
    """Find a visible top-level window whose title contains title_sub (case-insensitive)."""
    want = String(title_sub).lower()
    if not want:
        return None, ""
    found = []

    @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def on_window(hwnd, _lparam):
        if user32.IsWindowVisible(hwnd):
            n = user32.GetWindowTextLengthW(hwnd)
            if n > 0:
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, buf, n + 1)
                found.append((hwnd, buf.value))
        return True

    user32.EnumWindows(on_window, 0)
    for hwnd, title in found:
        if want in title.lower():
            return hwnd, title
    return None, ""


def focus_window(title_sub):
    hwnd, title = find_window(title_sub)
    if not hwnd:
        return False, ""
    try:
        user32.ShowWindow(hwnd, SW_RESTORE)  # no-op when already normal
        KB.tap(Key.alt)             # satisfy the Windows foreground-lock heuristic
        time.sleep(0.03)
        user32.SetForegroundWindow(hwnd)
        time.sleep(0.15)
        return True, title
    except Exception as e:
        log_line(f"focus_window failed: {e}")
        return False, title


def screen_bounds():
    return int(user32.GetSystemMetrics(0)), int(user32.GetSystemMetrics(1))


# ---- floating agent-pill HUD (click-through, main-thread tkinter) -----------
class HudPill:
    def __init__(self):
        self.root = tk.Tk()
        self.root.title("taskpilot-ghost-hud")
        self.root.overrideredirect(True)
        self.root.attributes("-topmost", True)
        self.root.configure(bg="black")
        try:
            self.root.attributes("-transparentcolor", "black")  # black = fully invisible
        except tk.TclError:
            pass
        self.frame = tk.Frame(self.root, bg="#111318", padx=12, pady=7)
        self.frame.pack()
        self.dot = tk.Label(self.frame, text="🟢", bg="#111318", fg="#ffffff", font=("Segoe UI Emoji", 10))
        self.dot.pack(side="left")
        self.label = tk.Label(self.frame, text="", bg="#111318", fg="#e8eaed", font=("Segoe UI", 10))
        self.label.pack(side="left", padx=(7, 0))
        self.root.withdraw()
        self._make_click_through()

    def _make_click_through(self):
        """WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE —
        the pill never steals focus and never eats a click."""
        self.root.update_idletasks()
        try:
            hwnd = user32.GetParent(self.root.winfo_id())
            if not hwnd:
                return
            style = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
            user32.SetWindowLongW(hwnd, GWL_EXSTYLE,
                                  style | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)
        except Exception as e:
            log_line(f"hud click-through setup failed: {e}")

    def pump(self):
        """Main-thread poller: renders STATE.hud every 90ms."""
        with STATE.lock:
            hud = dict(STATE.hud)
        if hud.get("visible"):
            text = String(hud.get("label")) or "Idle"
            prog = hud.get("progress")
            if prog is not None:
                text = f"{text} {int(prog)}%"
            role = String(hud.get("role"))
            full = f"{role} {text}".strip()
            self.dot.config(text=BADGE_EMOJI.get(hud.get("badge", "green"), "🟢"))
            self.label.config(text=full)
            self.frame.update_idletasks()
            w, h = self.frame.winfo_reqwidth(), self.frame.winfo_reqheight()
            sx, sy = screen_bounds()
            ax, ay = hud.get("anchor") or STATE.bot_pos
            x = min(max(int(ax) + 18, 4), max(4, sx - w - 8))
            y = min(max(int(ay) - h - 14, 4), max(4, sy - h - 48))
            self.root.geometry(f"+{x}+{y}")
            self.root.deiconify()
        else:
            self.root.withdraw()
        self.root.after(90, self.pump)

    def run(self):
        self.pump()
        self.root.mainloop()


# HUD updates are pure state writes — safe from any thread; the main-thread pump renders.
def hud_set(visible=None, badge=None, role=None, label=None, progress=None, anchor=None):
    with STATE.lock:
        hud = STATE.hud
        if visible is not None:
            hud["visible"] = bool(visible)
        if badge is not None:
            hud["badge"] = badge
        if role is not None:
            hud["role"] = role
        if label is not None:
            hud["label"] = label
        if progress is not None:
            hud["progress"] = progress
        if anchor is not None:
            hud["anchor"] = anchor


def hud_show_for_job(job):
    meta = job.get("hud") or {}
    hud_set(visible=True, badge=meta.get("badge", "green"), role=meta.get("role", ""),
            label=meta.get("label", "Coder: Typing..."), progress=0,
            anchor=(job.get("x"), job.get("y")))


def hud_show_corner(badge, role, label):
    """Background-agent pill (e.g. 🟣 Architect thinking) — parked near the screen corner."""
    sx, sy = screen_bounds()
    hud_set(visible=True, badge=badge, role=role, label=label, progress=None, anchor=(sx - 60, sy - 8))


def hud_hide():
    hud_set(visible=False, progress=None)


# ---- human kill-switch -------------------------------------------------------
def check_human_deviation(x, y):
    """>15px from the bot's active coordinates trips the kill-switch (during a glide the
    threshold breathes with the bot's own commanded step so it cannot abort itself)."""
    if not STATE.active or STATE.abort.is_set():
        return
    bx, by = STATE.bot_pos
    threshold = max(KILL_DEVIATION_PX, STATE.glide_step * 2.0)
    dist = math.hypot(x - bx, y - by)
    if dist > threshold:
        trigger_abort(f"human mouse moved (bot=({bx},{by}) actual=({int(x)},{int(y)}) dist={dist:.0f}px)")


def on_mouse_move(x, y):
    # pynput low-level listener: fires for human AND bot moves — the deviation check
    # tells them apart. Detection latency ≈ listener callback ≪ 50ms.
    check_human_deviation(int(x), int(y))


def on_key_press(key):
    try:
        if key == Key.esc:
            if STATE.calibrating:
                STATE.calibrating = False
                hud_set(visible=True, label="Calibration cancelled", progress=None)
                log_line("calibration cancelled (Esc)")
                return
            if STATE.active:
                trigger_abort("Esc pressed")
        elif key == Key.f8 and STATE.calibrating:
            capture_calibration()
    except Exception as e:
        log_line(f"key handler error: {e}")


def trigger_abort(reason):
    """<50ms abort: flag first (typing loops check it between keystrokes → Enter is
    NEVER sent), then drop the queue, hide the HUD, notify the server."""
    had_job = STATE.active or STATE.job is not None
    job_id = (STATE.job or {}).get("taskId")
    bridge_job_id = (STATE.job or {}).get("jobId")
    if STATE.abort.is_set():
        return
    STATE.abort.set()
    STATE.glide_step = 0
    dropped = 0
    while True:
        try:
            dropped_job = STATE.jobs.get_nowait()
            dropped += 1
            threading.Thread(target=post_job_result, args=(dropped_job, {"ok": False, "error": f"dropped by kill-switch ({reason})"}), daemon=True).start()
        except queue.Empty:
            break
    with STATE.lock:
        STATE.active = False
        STATE.job = None
    hud_hide()
    log_line(f"KILL-SWITCH ({reason}) — job aborted{' + ' + str(dropped) + ' queued job(s) dropped' if dropped else ''}")
    if had_job:
        threading.Thread(target=notify_server_interrupt, args=(reason, job_id, bridge_job_id), daemon=True).start()


def notify_server_interrupt(reason, task_id, bridge_job_id=None):
    body = json.dumps({"reason": reason, "taskId": task_id, "jobId": bridge_job_id}).encode("utf-8")
    req = urllib.request.Request(
        SERVER_BASE + "/api/ghost/interrupt",
        data=body,
        headers={"content-type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=3) as resp:
            log_line(f"server interrupt ack: {resp.read().decode('utf-8', 'ignore')[:160]}")
    except Exception as e:
        log_line(f"interrupt POST to {SERVER_BASE} failed: {e}")


def mouse_watcher():
    """Backstop poller (10ms) for the deviation rule — catches moves the listener may
    coalesce and guarantees the <50ms abort budget during typing."""
    while True:
        try:
            if STATE.active and not STATE.abort.is_set():
                if not input_desktop_available():
                    # not a human move — the RDP window was minimized / screen locked mid-job
                    trigger_abort("desktop input lost (Remote Desktop minimized or screen locked)")
                else:
                    x, y = cursor_pos()
                    check_human_deviation(x, y)
        except Exception:
            pass
        time.sleep(WATCH_INTERVAL_S)


# ---- ghost cursor glide (Bezier + ease-in-out) --------------------------------
def glide_to(x1, y1):
    x0, y0 = cursor_pos()
    dist = math.hypot(x1 - x0, y1 - y0)
    duration = random.uniform(GLIDE_MIN_S, GLIDE_MAX_S)
    if dist < 2:
        return not STATE.abort.is_set()
    steps = max(24, min(160, int(dist / 8)))
    # quadratic Bezier with a randomized control point → natural arcing trajectory
    cx = (x0 + x1) / 2 + random.uniform(-0.15, 0.15) * dist
    cy = (y0 + y1) / 2 + random.uniform(-0.15, 0.15) * dist
    t0 = time.perf_counter()
    for i in range(1, steps + 1):
        if STATE.abort.is_set():
            return False
        t = i / steps
        mt = 1 - t
        px = mt * mt * x0 + 2 * mt * t * cx + t * t * x1
        py = mt * mt * y0 + 2 * mt * t * cy + t * t * y1
        px, py = int(px), int(py)
        pyautogui.moveTo(px, py, _pause=False)
        with STATE.lock:
            STATE.bot_pos = (px, py)
            STATE.glide_step = max(1, int(dist / steps))
        target = t0 + duration * t  # pace the whole arc into the 0.4–0.7s budget
        delta = target - time.perf_counter()
        if delta > 0:
            time.sleep(delta)
    return not STATE.abort.is_set()


# ---- realistic human typing engine --------------------------------------------
def _hud_progress(done, total):
    hud_set(progress=max(1, min(100, int(done * 100 / max(1, total)))))


def _type_chars(chunk):
    """Character-by-character with human rhythm. \n becomes Shift+Enter so multiline
    prompts never submit early. Returns False when the kill-switch fired."""
    total = len(chunk)
    for i, ch in enumerate(chunk):
        if STATE.abort.is_set():
            return False
        if ch == "\n":
            with KB.pressed(Key.shift):
                KB.tap(Key.enter)          # Shift+Enter — no premature submit
        elif ch == "\t":
            KB.tap(Key.tab)
        else:
            KB.type(ch)                    # SendInput unicode — English/বাংলা/symbols safe
        _hud_progress(i + 1, total)
        delay_ms = random.uniform(*INTER_KEY_MS)
        if ch in PAUSE_AFTER_CHARS:
            delay_ms += random.uniform(*MICRO_PAUSE_MS)
        time.sleep(delay_ms / 1000.0)
    return not STATE.abort.is_set()


def _paste(text):
    old = None
    try:
        old = pyperclip.paste()
    except Exception:
        pass
    pyperclip.copy(text)
    time.sleep(0.08)
    with KB.pressed(Key.ctrl):
        KB.tap("v")
    time.sleep(0.15)
    try:
        if old is not None:
            pyperclip.copy(old)            # restore the user's clipboard
    except Exception:
        pass
    return not STATE.abort.is_set()


def human_type(text, submit=True, fast=False):
    """Type the prompt with human rhythm, then press Enter ONCE at the very end.
    Adaptive streaming: ≤250 chars → 100% keystrokes; >250 chars → first 150 chars
    typed live, remainder pasted (long code/diff payloads stay fast).
    fast=True pastes everything at once (bridge commands that value speed).
    Returns True only when the full text (+ final Enter when submit) completed."""
    text = String(text)
    if not text:
        return False
    if fast:
        if not _paste(text):
            return False
    elif len(text) <= PASTE_THRESHOLD:
        if not _type_chars(text):
            return False
    else:
        head, tail = text[:PASTE_TYPE_COUNT], text[PASTE_TYPE_COUNT:]
        log_line(f"long prompt ({len(text)} chars) — typing first {PASTE_TYPE_COUNT}, pasting {len(tail)}")
        if not _type_chars(head):
            return False
        if not _paste(tail):
            return False
    time.sleep(random.uniform(0.12, 0.25))
    if STATE.abort.is_set():
        return False                       # aborted → never press Enter
    if submit:
        KB.tap(Key.enter)                  # submit only after the final character
    return True


def copy_all_text():
    """Ctrl+A → Ctrl+C on the focused control, read the clipboard, restore the user's
    clipboard. Returns the copied text ('' when nothing was copied)."""
    old = None
    try:
        old = pyperclip.paste()
    except Exception:
        pass
    sentinel = f"__taskpilot_read_{random.randint(100000, 999999)}__"
    try:
        pyperclip.copy(sentinel)
    except Exception:
        pass
    time.sleep(0.05)
    with KB.pressed(Key.ctrl):
        KB.tap("a")
    time.sleep(0.08)
    with KB.pressed(Key.ctrl):
        KB.tap("c")
    text = ""
    for _ in range(12):                    # wait up to ~0.6s for the clipboard to update
        time.sleep(0.05)
        try:
            cur = pyperclip.paste()
        except Exception:
            cur = sentinel
        if cur != sentinel:
            text = cur or ""
            break
    KB.tap(Key.end)                        # collapse the selection again
    try:
        if old is not None:
            pyperclip.copy(old)
    except Exception:
        pass
    return text


def _job_label(job, default):
    return (job.get("hud") or {}).get("label") or default


# ---- job execution (the ONE serialized desktop GUI lane) ------------------------
def run_job(job):
    """Execute one desktop job. Returns {ok, error, text, window}.
    kind 'type' (default): focus → glide → click → type (+Enter when submit).
    kind 'read'          : focus → glide → click → Ctrl+A/Ctrl+C → returns the text."""
    kind = job.get("kind") or "type"
    text = String(job.get("text"))
    x, y = int(job.get("x")), int(job.get("y"))
    if not input_desktop_available():
        with STATE.lock:
            STATE.active = False           # nothing to guard — and never misreport a "human" kill-switch
        log_line("input desktop unavailable (RDP minimized / screen locked) — job refused")
        return {"ok": False, "error": INPUT_BLOCKED_MSG}
    hud_show_for_job(job)
    ok, title = focus_window(job.get("windowTitle"))
    if not ok:
        hud_set(label="Target window not found — aborted", progress=None)
        log_line(f"window '{job.get('windowTitle')}' not found — job aborted")
        # release OS control BEFORE the cosmetic pause — the kill-switch watcher is
        # only meaningful while this job actually owns the mouse
        with STATE.lock:
            STATE.active = False
        time.sleep(1.4)
        return {"ok": False, "error": f"window '{job.get('windowTitle')}' not found (is the app open?)"}
    aborted = {"ok": False, "error": "aborted by the human kill-switch (mouse moved / Esc)", "window": title}
    if STATE.abort.is_set():
        return aborted
    if not glide_to(x, y):
        return aborted
    if STATE.abort.is_set():
        return aborted
    pyautogui.click(_pause=False)
    time.sleep(random.uniform(0.15, 0.3))
    if STATE.abort.is_set():
        return aborted

    if kind == "read":
        hud_set(label=_job_label(job, "Reading window text..."), progress=None)
        copied = copy_all_text()
        log_line(f"read {len(copied)} chars from '{title}' for {job.get('jobId') or job.get('taskId') or 'job'}")
        if STATE.abort.is_set():
            return aborted
        return {"ok": True, "text": copied, "window": title}

    hud_set(label=_job_label(job, "Coder: Typing..."), progress=0)
    if job.get("clearFirst"):
        with KB.pressed(Key.ctrl):
            KB.tap("a")
        time.sleep(0.05)
        KB.tap(Key.backspace)
        time.sleep(0.08)
    log_line(f"typing {len(text)} chars into '{title}' for {job.get('jobId') or job.get('taskId') or 'task'}")
    if human_type(text, submit=job.get("submit", True) is not False, fast=bool(job.get("fast"))):
        hud_set(label="Sent ✓", progress=None)
        log_line("text typed" + (" + Enter sent" if job.get("submit", True) is not False else " (no Enter)"))
        time.sleep(0.6)
        return {"ok": True, "window": title}
    # on abort the HUD is already hidden by trigger_abort
    return aborted


def post_job_result(job, result):
    """Bridge jobs carry a jobId — report the outcome back to the server."""
    job_id = job.get("jobId")
    if not job_id:
        return
    body = json.dumps({"jobId": job_id, **(result or {"ok": False, "error": "no result"})}).encode("utf-8")
    req = urllib.request.Request(
        SERVER_BASE + "/api/bridge/driver-result",
        data=body,
        headers={"content-type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            resp.read()
    except Exception as e:
        log_line(f"driver-result POST failed for {job_id}: {e}")


def job_worker():
    while True:
        job = STATE.jobs.get()
        if not job:
            continue
        STATE.abort.clear()
        with STATE.lock:
            STATE.active = True
            STATE.job = job
            # the bot owns the cursor from wherever it currently is — the deviation
            # watcher must measure human movement from HERE, not from (0, 0)
            STATE.bot_pos = cursor_pos()
            STATE.glide_step = 0
        result = None
        try:
            result = run_job(job)
        except Exception as e:
            log_line(f"job error: {e}")
            result = {"ok": False, "error": f"driver error: {e}"}
        finally:
            threading.Thread(target=post_job_result, args=(job, result), daemon=True).start()
            with STATE.lock:
                STATE.active = False
                STATE.job = None
            STATE.glide_step = 0
            if not STATE.abort.is_set():
                hud_hide()


# ---- 🎯 calibration ------------------------------------------------------------
def capture_calibration():
    x, y = cursor_pos()
    title = window_title_at(x, y)
    STATE.calibrating = False
    target = STATE.cal_target or {}
    STATE.cal_target = None
    hud_set(visible=True, label=f"Calibrated: {(title[:44] or 'untitled')} @ {x},{y}", progress=None)
    log_line(f"calibration captured: ({x}, {y}) — '{title}'" + (f" → {target.get('endpointId')}/{target.get('slot')}" if target else ""))
    body = json.dumps({"x": x, "y": y, "windowTitle": title, "target": target or None}).encode("utf-8")
    req = urllib.request.Request(
        SERVER_BASE + "/api/ghost/save-calibration",
        data=body,
        headers={"content-type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=3) as resp:
            resp.read()
        log_line("calibration saved to config.json")
    except Exception as e:
        log_line(f"calibration POST failed: {e}")
    time.sleep(1.6)
    hud_hide()


# ---- local HTTP API (controlled by the Node server) ------------------------------
class GhostHandler(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        payload = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("cache-control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def _body(self):
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(raw.decode("utf-8") or "{}")
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def log_message(self, fmt, *args):  # quiet default request logging
        pass

    def do_GET(self):
        if self.path == "/health":
            with STATE.lock:
                busy = STATE.active or not STATE.jobs.empty()
                job_id = (STATE.job or {}).get("taskId")
                bridge_id = (STATE.job or {}).get("jobId")
            self._json(200, {"ok": True, "busy": busy, "active": STATE.active, "jobId": job_id,
                             "inputOk": input_desktop_available(),
                             "bridgeJobId": bridge_id, "queue": STATE.jobs.qsize(),
                             "calibrating": STATE.calibrating, "calTarget": STATE.cal_target})
            return
        if self.path == "/windows":
            self._json(200, {"ok": True, "windows": list_windows()})
            return
        self._json(404, {"ok": False, "error": "unknown route"})

    def do_POST(self):
        body = self._body()
        if self.path in ("/type", "/read"):
            kind = "read" if self.path == "/read" else "type"
            text = String(body.get("text"))
            if kind == "type" and not text:
                self._json(400, {"ok": False, "error": "text is required"})
                return
            if not (isinstance(body.get("x"), (int, float)) and isinstance(body.get("y"), (int, float))):
                self._json(400, {"ok": False, "error": "calibrated x/y are required"})
                return
            job = {
                "kind": kind,
                "text": text,
                "x": body.get("x"),
                "y": body.get("y"),
                "windowTitle": String(body.get("windowTitle")),
                "taskId": body.get("taskId") or None,
                "jobId": body.get("jobId") or None,
                "submit": body.get("submit", True),
                "clearFirst": bool(body.get("clearFirst")),
                "fast": bool(body.get("fast")),
                "hud": body.get("hud") or {},
            }
            STATE.jobs.put(job)
            log_line(f"queued {kind} job for {job['jobId'] or job['taskId'] or 'task'} ({len(text)} chars, queue={STATE.jobs.qsize()})")
            self._json(200, {"ok": True, "queued": True, "queueSize": STATE.jobs.qsize()})
            return
        if self.path == "/hud":
            badge = String(body.get("badge")) or "purple"
            hud_show_corner(badge, String(body.get("role")), String(body.get("label")) or "Thinking in background...")
            self._json(200, {"ok": True})
            return
        if self.path == "/calibrate/start":
            target = body.get("target") if isinstance(body.get("target"), dict) else None
            STATE.cal_target = target
            STATE.calibrating = True
            what = (target or {}).get("label") or "the input box"
            hud_show_corner("blue", "Calibration", f"🎯 Move over {what}, then press F8 (Esc = cancel)")
            log_line("calibration armed — waiting for F8")
            self._json(200, {"ok": True, "message": "Move your mouse over the desktop coder input box, then press F8."})
            return
        if self.path == "/stop":
            trigger_abort("stop requested by server")
            self._json(200, {"ok": True})
            return
        self._json(404, {"ok": False, "error": "unknown route"})


# ---- smoke test / dry-run checks --------------------------------------------------
def verify_win32_bindings():
    """Boot guard: our native reads and pyautogui's independent ctypes path must agree.
    A mismatch means argtypes got cross-contaminated between shared ctypes caches —
    the exact failure that produced 'expected LP_POINT instance instead of pointer to
    POINT' in production. Raises instead of starting a half-broken driver."""
    bx, by = cursor_pos()
    px, py = pyautogui.position()
    if (int(px), int(py)) != (bx, by):
        raise RuntimeError(
            f"Win32 bindings inconsistent: native GetCursorPos=({bx},{by}) but "
            f"pyautogui.position()=({px},{py}) — ctypes argtypes were cross-contaminated"
        )
    return (bx, by)


def run_selftest():
    """Dry-run check (python ghost_driver.py --selftest): verifies cursor coordinate
    reading, WindowFromPoint, window-title lookup and the ClientToScreen/ScreenToClient
    round-trip work on Windows without TypeError — no HUD, listeners, server or mouse
    movement; pure reads. Exits 0 on PASS, 1 on FAIL."""
    print("== TaskPilot ghost driver — Win32 smoke test ==")
    ok = True
    try:
        bx, by = verify_win32_bindings()
        print(f"  GetCursorPos (native)      → ({bx}, {by})")
        print(f"  pyautogui.position()       → ({bx}, {by})   [argtypes not cross-contaminated]")

        # WindowFromPoint with POINT BY VALUE + title lookup at the cursor
        title = window_title_at(bx, by)
        print(f"  WindowFromPoint/GetText    → '{(title or '(none)')[:70]}'")

        # find_window: resolve a top-level window by title substring
        needle = (title or "TaskPilot")[:40]
        hwnd, found = find_window(needle)
        if title and not hwnd:
            print(f"  FAIL: find_window('{needle[:30]}…') resolved nothing")
            ok = False
        else:
            print(f"  find_window                → hwnd={hwnd or 0} '{(found or '(none)')[:70]}'")

        # ClientToScreen / ScreenToClient round-trip (LPPOINT + byref pattern)
        if hwnd:
            pt = POINT(50, 40)
            if user32.ClientToScreen(hwnd, ctypes.byref(pt)):
                back = POINT(pt.x, pt.y)
                user32.ScreenToClient(hwnd, ctypes.byref(back))
                print(f"  ClientToScreen/ToClient    → client(50,40) ↔ screen({pt.x},{pt.y}) → ({back.x},{back.y})")
                if (back.x, back.y) != (50, 40):
                    print("  FAIL: client↔screen round-trip mismatch")
                    ok = False
    except Exception as e:
        print(f"  FAIL: {type(e).__name__}: {e}")
        ok = False

    print(f"== {'PASS' if ok else 'FAIL'} ==")
    return ok


# ---- main ------------------------------------------------------------------------
def main():
    try:
        bx, by = verify_win32_bindings()  # fail fast before arming anything
    except Exception as e:
        log_line(f"Win32 binding check FAILED: {e}")
        sys.exit(1)

    threading.Thread(target=job_worker, daemon=True).start()
    threading.Thread(target=mouse_watcher, daemon=True).start()
    MouseListener(on_move=on_mouse_move).start()
    KbListener(on_press=on_key_press).start()

    server = ThreadingHTTPServer(("127.0.0.1", DRIVER_PORT), GhostHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    log_line(f"ghost driver up on http://127.0.0.1:{DRIVER_PORT} (server: {SERVER_BASE})")
    log_line(f"Win32 bindings verified (cursor at ({bx}, {by}))")
    log_line("kill-switch armed: Esc, or physical mouse > 15px off the bot's coordinates")
    hud_show_corner("green", "TaskPilot", "Ghost driver ready — idle")

    HudPill().run()  # blocks on the tkinter mainloop (HUD + pump live on the main thread)


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        sys.exit(0 if run_selftest() else 1)
    main()
