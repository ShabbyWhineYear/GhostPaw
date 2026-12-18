/**
 * GhostPaw Persistent Windows Background Engine (`GhostPawWin32BgV6`)
 *
 * Architectural inspiration from DeepSeek Harness (`packages/computer-use/cua-windows`,
 * MIT License, Copyright (c) 2026 DeepSeek), customized for GhostPaw's non-focus-stealing
 * occluded-window passthrough paradigm:
 *
 * 1. Persistent JSONL Worker (`Win32BgDaemon`):
 *    Eliminates ~400-650ms per-action PowerShell cold start down to ~5-20ms warm dispatch.
 *    Bound to a Win32 Kill-on-Close Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) AND
 *    a native parent-PID `WaitForSingleObject` watchdog thread so the worker terminates
 *    immediately with LIFO held-input cleanup if Node exits or crashes (zero zombies).
 * 2. Hardware-Accelerated Window Capture (`capture_window`):
 *    Windows Graphics Capture (`WGC` + `D3D11` with `IsCursorCaptureEnabled = false`)
 *    compiled zero-SDK via built-in .NET `csc.exe`, with seamless fallback to
 *    `PrintWindow(PW_RENDERFULLCONTENT = 2)` + black-frame detector + zero-flicker
 *    `BeginChromiumGhostWake` recapture for 100%-occluded Chromium/Electron windows.
 * 3. Native Held-Input LIFO Stack (`key_down`/`key_up`/`mouse_down`/`mouse_up`/`release_held_inputs`)
 *    plus optional `holdMs` on click actions, auto-released in reverse order on shutdown.
 * 4. Selective `InputGap` (`GetLastInputInfo`):
 *    0ms wait on all pure background passthrough actions (never yields to human typing in
 *    another window); waits ONLY when caller sets `requireInputGap: true` (e.g. clipboard
 *    paste or explicit headed/physical actions).
 * 5. Per-HWND External Activity Sentinel:
 *    Reports human interaction ONLY when the exact target HWND is foregrounded and recently
 *    active or mutated externally — never disturbed by user activity on unrelated windows.
 *
 * @module ghost-paw/agent-desktop/win32-bg-daemon
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const WIN32_BG_SCRIPT_VERSION = 'v6.0'

export interface WindowsBackgroundPointActionOptions {
  readonly action:
    | 'click'
    | 'left_click'
    | 'double_click'
    | 'triple_click'
    | 'right_click'
    | 'type'
    | 'set_value'
    | 'clear'
    | 'toggle'
    | 'check'
    | 'uncheck'
    | 'scroll'
    | 'key'
    | 'hotkey'
    | 'key_down'
    | 'key_up'
    | 'mouse_down'
    | 'mouse_up'
    | 'release_held_inputs'
    | 'capture_window'
    | 'poll_window_activity'
    | 'ping'
    | 'restore_no_activate'
    | 'focus_no_activate'
    | 'launch_background'
    | 'move_window_background'
    | 'resize_window_background'
    | 'hold_chromium_wake'
  readonly x?: number
  readonly y?: number
  readonly width?: number
  readonly height?: number
  readonly holdTimeoutMs?: number
  /** Optional press-and-hold duration in ms for click / left_click / right_click */
  readonly holdMs?: number
  /** Mouse button for mouse_down / mouse_up ('left' | 'right' | 'middle') */
  readonly mouseButton?: 'left' | 'right' | 'middle'
  /** Output PNG path for capture_window */
  readonly outputPath?: string
  /** Timeout in ms for WGC frame capture (default 1200) */
  readonly captureTimeoutMs?: number
  /** Whether to try WGC before PrintWindow (default true) */
  readonly preferWgc?: boolean
  /**
   * Selective InputGap guard: defaults to `false` (0ms yield for background passthrough).
   * Enable ONLY for shared global resources (clipboard paste, headed physical actions).
   */
  readonly requireInputGap?: boolean
  readonly inputGapQuietMs?: number
  readonly inputGapMaxWaitMs?: number
  /** Recent-input threshold (ms) when checking same-HWND external user activity (default 3000) */
  readonly activityThresholdMs?: number
  readonly hasExplicitCoord?: boolean
  readonly text?: string
  readonly clearFirst?: boolean
  readonly pressEnter?: boolean
  readonly key?: string
  readonly direction?: 'up' | 'down' | 'left' | 'right'
  readonly amount?: number
  readonly app?: string
  readonly windowHandle?: number
  readonly elementName?: string
  readonly elementRole?: string
  readonly automationId?: string
}

export interface WindowsBackgroundPointActionResult {
  readonly ok: boolean
  readonly method: string
  readonly detail: string
  readonly windowTitle?: string
  readonly elementName?: string
  readonly elementRole?: string
  readonly automationId?: string
  readonly hwnd?: number
  readonly rootHwnd?: number
  readonly targetClass?: string
  readonly ghostWake?: boolean
  readonly wakeMs?: number
  readonly screenX?: number
  readonly screenY?: number
  readonly clientX?: number
  readonly clientY?: number
  readonly width?: number
  readonly height?: number
  readonly outputPath?: string
  readonly blackFrameDetected?: boolean
  readonly wgcFallbackReason?: string
  readonly heldCount?: number
  readonly releasedCount?: number
  readonly inputGapWaitedMs?: number
  readonly geometrySig?: string
  readonly externalActivityDetected?: boolean
  readonly externalActivityDetail?: string
  readonly userIdleMs?: number
  readonly isTargetForeground?: boolean
  readonly daemonPid?: number
  readonly elapsedMs?: number
  readonly error?: string
}

/**
 * Generates the self-contained PowerShell 5.1 / .NET 4.8 C# 5 script for `GhostPawWin32BgV6`.
 * Supports both `-Mode oneshot` (sync fallback / `hold_chromium_wake`) and `-Mode daemon`
 * (persistent stdin/stdout JSONL engine with Kill-on-Close Job Object & parent watchdog).
 */
export function buildWin32BgV6Script(version: string = WIN32_BG_SCRIPT_VERSION): string {
  return `\uFEFF# ${version}
param(
  [string]$PayloadB64 = "",
  [string]$DllCachePath = "",
  [string]$Mode = "oneshot",
  [int]$ParentPid = 0,
  [string]$WgcDllCachePath = ""
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)

$csCode = @"
using System;
using System.IO;
using System.Text;
using System.Drawing;
using System.Drawing.Imaging;
using System.Threading;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class GhostPawWin32BgV6 {
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    public class GhostWakeState {
        public bool Active;
        public IntPtr RootHwnd;
        public IntPtr D3dHwnd;
        public bool D3dWasVisible;
        public int OrigExStyle;
        public bool HadLayered;
        public uint OrigCrKey;
        public byte OrigAlpha;
        public uint OrigLwaFlags;
        public IntPtr OrigAbove;
        public IntPtr PrevFg;
        public IntPtr TopNormalBefore;
        public bool WokeRwh;
        public int WakeMs;
    }

    public class HeldEntry {
        public string Kind; // "key" or "mouse"
        public string Token;
        public int Vk;
        public IntPtr TargetHwnd;
        public IntPtr RootHwnd;
        public int ClientX;
        public int ClientY;
    }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    private static readonly object _heldLock = new object();
    private static readonly List<HeldEntry> _heldStack = new List<HeldEntry>();
    private static IntPtr _jobHandle = IntPtr.Zero;
    private static int _watchdogStarted = 0;

    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT pt);
    [DllImport("user32.dll")] public static extern IntPtr ChildWindowFromPointEx(IntPtr hwndParent, POINT pt, uint uFlags);
    [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);
    [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern int SetWindowLongW(IntPtr hWnd, int nIndex, int dwNewLong);
    [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr hWnd, uint crKey, byte bAlpha, uint dwFlags);
    [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr hWnd, out uint pcrKey, out byte pbAlpha, out uint pdwFlags);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr ShellExecuteW(IntPtr hwnd, string lpOperation, string lpFile, string lpParameters, string lpDirectory, int nShowCmd);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo, uint cbJobObjectInfoLength);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr hObject);

    public static void TryEnablePerMonitorDpiAwareness() {
        try {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (DPI_AWARENESS_CONTEXT)-4
            SetProcessDpiAwarenessContext(new IntPtr(-4));
        } catch {}
    }

    public static bool AttachKillOnCloseJobObject() {
        try {
            if (_jobHandle != IntPtr.Zero) return true;
            IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return false;
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            uint len = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            if (!SetInformationJobObject(job, 9, ref info, len)) {
                CloseHandle(job);
                return false;
            }
            AssignProcessToJobObject(job, GetCurrentProcess());
            _jobHandle = job;
            return true;
        } catch {
            return false;
        }
    }

    public static void StartParentWatchdog(int parentPid) {
        if (parentPid <= 0) return;
        if (Interlocked.CompareExchange(ref _watchdogStarted, 1, 0) != 0) return;
        Thread t = new Thread(delegate() {
            IntPtr hParent = IntPtr.Zero;
            try {
                // SYNCHRONIZE = 0x00100000
                hParent = OpenProcess(0x00100000u, false, (uint)parentPid);
                if (hParent != IntPtr.Zero) {
                    WaitForSingleObject(hParent, 0xFFFFFFFFu);
                } else {
                    while (true) {
                        try {
                            Process p = Process.GetProcessById(parentPid);
                            if (p == null || p.HasExited) break;
                        } catch {
                            break;
                        }
                        Thread.Sleep(500);
                    }
                }
            } catch {
            } finally {
                if (hParent != IntPtr.Zero) CloseHandle(hParent);
                try { ReleaseAllHeldInputs(0); } catch {}
                Environment.Exit(0);
            }
        });
        t.IsBackground = true;
        t.Name = "GhostPawParentWatchdog";
        t.Start();
    }

    public static long GetUserIdleMs() {
        try {
            LASTINPUTINFO lii = new LASTINPUTINFO();
            lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
            if (!GetLastInputInfo(ref lii)) return -1;
            uint nowTick = (uint)Environment.TickCount;
            uint diff = unchecked(nowTick - lii.dwTime);
            return (long)diff;
        } catch {
            return -1;
        }
    }

    public static int WaitForSelectiveInputGap(int quietMs, int maxWaitMs) {
        int q = Math.Max(50, Math.Min(3000, quietMs));
        int budget = Math.Max(q, Math.Min(15000, maxWaitMs));
        Stopwatch sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < budget) {
            long idle = GetUserIdleMs();
            if (idle < 0 || idle >= q) {
                return (int)sw.ElapsedMilliseconds;
            }
            Thread.Sleep(25);
        }
        return (int)sw.ElapsedMilliseconds;
    }

    public static string GetGeometrySig(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return "";
        RECT r;
        if (!GetWindowRect(hWnd, out r)) return "";
        return string.Format("{0},{1},{2}x{3}", r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top);
    }

    public static int ResolveVirtualKey(string rawKey) {
        string k = (rawKey ?? "").Trim().ToLowerInvariant();
        if (string.IsNullOrEmpty(k)) return 0;
        switch (k) {
            case "ctrl": case "control": case "ctl": return 0x11;
            case "lctrl": case "lcontrol": return 0xA2;
            case "rctrl": case "rcontrol": return 0xA3;
            case "shift": return 0x10;
            case "lshift": return 0xA0;
            case "rshift": return 0xA1;
            case "alt": case "option": case "menu": return 0x12;
            case "lalt": return 0xA4;
            case "ralt": return 0xA5;
            case "win": case "meta": case "super": case "cmd": case "command": return 0x5B;
            case "enter": case "return": return 0x0D;
            case "escape": case "esc": return 0x1B;
            case "tab": return 0x09;
            case "backspace": case "bs": return 0x08;
            case "delete": case "del": return 0x2E;
            case "insert": case "ins": return 0x2D;
            case "space": case "spacebar": return 0x20;
            case "up": case "arrowup": return 0x26;
            case "down": case "arrowdown": return 0x28;
            case "left": case "arrowleft": return 0x25;
            case "right": case "arrowright": return 0x27;
            case "home": return 0x24;
            case "end": return 0x23;
            case "pageup": case "pgup": return 0x21;
            case "pagedown": case "pgdn": return 0x22;
            case "f1": return 0x70; case "f2": return 0x71; case "f3": return 0x72; case "f4": return 0x73;
            case "f5": return 0x74; case "f6": return 0x75; case "f7": return 0x76; case "f8": return 0x77;
            case "f9": return 0x78; case "f10": return 0x79; case "f11": return 0x7A; case "f12": return 0x7B;
            default:
                if (k.Length == 1) {
                    char ch = char.ToUpperInvariant(k[0]);
                    if ((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) return (int)ch;
                }
                return 0;
        }
    }

    public static bool PostHeldKeyDown(IntPtr targetHwnd, IntPtr rootHwnd, string keyName) {
        int vk = ResolveVirtualKey(keyName);
        if (vk <= 0 || targetHwnd == IntPtr.Zero || !IsWindow(targetHwnd)) return false;
        PostMessageW(targetHwnd, 0x0100, new IntPtr(vk), new IntPtr(1));
        string norm = (keyName ?? "").Trim().ToLowerInvariant();
        lock (_heldLock) {
            bool exists = false;
            for (int i = 0; i < _heldStack.Count; i++) {
                HeldEntry e = _heldStack[i];
                if (e.Kind == "key" && e.Vk == vk && e.TargetHwnd == targetHwnd) {
                    exists = true;
                    break;
                }
            }
            if (!exists) {
                HeldEntry entry = new HeldEntry();
                entry.Kind = "key";
                entry.Token = norm;
                entry.Vk = vk;
                entry.TargetHwnd = targetHwnd;
                entry.RootHwnd = rootHwnd;
                _heldStack.Add(entry);
            }
        }
        return true;
    }

    public static bool PostHeldKeyUp(IntPtr targetHwnd, string keyName) {
        int vk = ResolveVirtualKey(keyName);
        if (vk <= 0) return false;
        if (targetHwnd != IntPtr.Zero && IsWindow(targetHwnd)) {
            PostMessageW(targetHwnd, 0x0101, new IntPtr(vk), IntPtr.Zero);
        }
        lock (_heldLock) {
            for (int i = _heldStack.Count - 1; i >= 0; i--) {
                HeldEntry e = _heldStack[i];
                if (e.Kind == "key" && e.Vk == vk && (targetHwnd == IntPtr.Zero || e.TargetHwnd == targetHwnd)) {
                    if (targetHwnd == IntPtr.Zero && e.TargetHwnd != IntPtr.Zero && IsWindow(e.TargetHwnd)) {
                        PostMessageW(e.TargetHwnd, 0x0101, new IntPtr(vk), IntPtr.Zero);
                    }
                    _heldStack.RemoveAt(i);
                    break;
                }
            }
        }
        return true;
    }

    public static bool PostHeldMouseDown(IntPtr targetHwnd, IntPtr rootHwnd, string button, int cx, int cy) {
        if (targetHwnd == IntPtr.Zero || !IsWindow(targetHwnd)) return false;
        string btn = (button ?? "left").Trim().ToLowerInvariant();
        uint downMsg = 0x0201;
        IntPtr wParam = new IntPtr(1);
        if (btn == "right") { downMsg = 0x0204; wParam = new IntPtr(2); }
        else if (btn == "middle") { downMsg = 0x0207; wParam = new IntPtr(0x0010); }
        else { btn = "left"; }
        IntPtr lp = PackLParam(cx, cy);
        PostMessageW(targetHwnd, 0x0200, IntPtr.Zero, lp);
        PostMessageW(targetHwnd, downMsg, wParam, lp);
        lock (_heldLock) {
            bool exists = false;
            for (int i = 0; i < _heldStack.Count; i++) {
                HeldEntry e = _heldStack[i];
                if (e.Kind == "mouse" && e.Token == btn && e.TargetHwnd == targetHwnd) {
                    e.ClientX = cx;
                    e.ClientY = cy;
                    exists = true;
                    break;
                }
            }
            if (!exists) {
                HeldEntry entry = new HeldEntry();
                entry.Kind = "mouse";
                entry.Token = btn;
                entry.TargetHwnd = targetHwnd;
                entry.RootHwnd = rootHwnd;
                entry.ClientX = cx;
                entry.ClientY = cy;
                _heldStack.Add(entry);
            }
        }
        return true;
    }

    public static bool PostHeldMouseUp(IntPtr targetHwnd, string button, int cx, int cy) {
        string btn = (button ?? "left").Trim().ToLowerInvariant();
        uint upMsg = 0x0202;
        if (btn == "right") { upMsg = 0x0205; }
        else if (btn == "middle") { upMsg = 0x0208; }
        else { btn = "left"; }
        IntPtr lp = PackLParam(cx, cy);
        if (targetHwnd != IntPtr.Zero && IsWindow(targetHwnd)) {
            PostMessageW(targetHwnd, upMsg, IntPtr.Zero, lp);
        }
        lock (_heldLock) {
            for (int i = _heldStack.Count - 1; i >= 0; i--) {
                HeldEntry e = _heldStack[i];
                if (e.Kind == "mouse" && e.Token == btn && (targetHwnd == IntPtr.Zero || e.TargetHwnd == targetHwnd)) {
                    if (targetHwnd == IntPtr.Zero && e.TargetHwnd != IntPtr.Zero && IsWindow(e.TargetHwnd)) {
                        PostMessageW(e.TargetHwnd, upMsg, IntPtr.Zero, PackLParam(e.ClientX, e.ClientY));
                    }
                    _heldStack.RemoveAt(i);
                    break;
                }
            }
        }
        return true;
    }

    public static int ReleaseAllHeldInputs(long filterRootHwnd) {
        List<HeldEntry> toRelease = new List<HeldEntry>();
        lock (_heldLock) {
            for (int i = _heldStack.Count - 1; i >= 0; i--) {
                HeldEntry e = _heldStack[i];
                if (filterRootHwnd <= 0 || e.RootHwnd.ToInt64() == filterRootHwnd || e.TargetHwnd.ToInt64() == filterRootHwnd) {
                    toRelease.Add(e);
                    _heldStack.RemoveAt(i);
                }
            }
        }
        int released = 0;
        for (int i = 0; i < toRelease.Count; i++) {
            HeldEntry e = toRelease[i];
            try {
                if (e.TargetHwnd != IntPtr.Zero && IsWindow(e.TargetHwnd)) {
                    if (e.Kind == "key" && e.Vk > 0) {
                        PostMessageW(e.TargetHwnd, 0x0101, new IntPtr(e.Vk), IntPtr.Zero);
                    } else if (e.Kind == "mouse") {
                        uint upMsg = e.Token == "right" ? 0x0205u : (e.Token == "middle" ? 0x0208u : 0x0202u);
                        PostMessageW(e.TargetHwnd, upMsg, IntPtr.Zero, PackLParam(e.ClientX, e.ClientY));
                    }
                    released++;
                }
            } catch {}
        }
        return released;
    }

    public static int GetHeldCount() {
        lock (_heldLock) {
            return _heldStack.Count;
        }
    }

    public static bool IsMostlyBlackFrame(Bitmap bmp) {
        if (bmp == null || bmp.Width <= 4 || bmp.Height <= 4) return true;
        int w = bmp.Width;
        int h = bmp.Height;
        int samples = 0;
        int nonBlack = 0;
        for (int gx = 1; gx <= 8; gx++) {
            int px = (w * gx) / 9;
            for (int gy = 1; gy <= 8; gy++) {
                int py = (h * gy) / 9;
                Color c = bmp.GetPixel(px, py);
                samples++;
                if (c.R > 6 || c.G > 6 || c.B > 6) nonBlack++;
            }
        }
        return samples == 0 || (nonBlack * 100 / samples) < 3;
    }

    public static Bitmap CaptureWindowViaPrintWindow(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return null;
        RECT r;
        if (!GetWindowRect(hwnd, out r)) return null;
        int w = r.Right - r.Left;
        int h = r.Bottom - r.Top;
        if (w <= 0 || h <= 0 || w > 16384 || h > 16384) return null;
        Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        bool ok = false;
        try {
            using (Graphics g = Graphics.FromImage(bmp)) {
                IntPtr hdc = g.GetHdc();
                try {
                    // PW_RENDERFULLCONTENT = 2 (captures DWM / DirectComposition content)
                    ok = PrintWindow(hwnd, hdc, 2);
                    if (!ok) {
                        ok = PrintWindow(hwnd, hdc, 0);
                    }
                } finally {
                    g.ReleaseHdc(hdc);
                }
            }
            if (!ok) {
                bmp.Dispose();
                return null;
            }
            return bmp;
        } catch {
            bmp.Dispose();
            return null;
        }
    }

    public static bool SaveBitmapAsPng(Bitmap bmp, string outputPath) {
        if (bmp == null || string.IsNullOrWhiteSpace(outputPath)) return false;
        string dir = Path.GetDirectoryName(outputPath);
        if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) {
            Directory.CreateDirectory(dir);
        }
        bmp.Save(outputPath, ImageFormat.Png);
        return true;
    }

    public static bool IsCloaked(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return false;
        int cloaked = 0;
        DwmGetWindowAttribute(hWnd, 14, out cloaked, 4);
        return cloaked != 0;
    }

    public static void ForceForeground(IntPtr wantFg) {
        if (wantFg == IntPtr.Zero || !IsWindow(wantFg)) return;
        if (GetForegroundWindow() == wantFg) return;
        uint fgPid = 0;
        uint fgTid = GetWindowThreadProcessId(wantFg, out fgPid);
        uint curTid = GetCurrentThreadId();
        if (fgTid != 0 && fgTid != curTid) {
            AttachThreadInput(curTid, fgTid, true);
            BringWindowToTop(wantFg);
            SetForegroundWindow(wantFg);
            AttachThreadInput(curTid, fgTid, false);
        }
        if (GetForegroundWindow() != wantFg) {
            keybd_event(0x12, 0, 0, UIntPtr.Zero);
            SetForegroundWindow(wantFg);
            keybd_event(0x12, 0, 2, UIntPtr.Zero);
        }
    }

    public static string GetTitle(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "";
        StringBuilder sb = new StringBuilder(512);
        GetWindowTextW(hWnd, sb, 512);
        return sb.ToString();
    }

    public static string GetClass(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "";
        StringBuilder sb = new StringBuilder(256);
        GetClassNameW(hWnd, sb, 256);
        return sb.ToString();
    }

    public static bool IsNonInputRenderChildClass(string cls) {
        if (string.IsNullOrEmpty(cls)) return false;
        return cls.IndexOf("Intermediate D3D Window", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    public static bool IsChromiumRootClass(string cls) {
        if (string.IsNullOrEmpty(cls)) return false;
        return cls.StartsWith("Chrome_WidgetWin_", StringComparison.OrdinalIgnoreCase) ||
               string.Equals(cls, "CefBrowserWindow", StringComparison.OrdinalIgnoreCase);
    }

    public static IntPtr FindChromiumRenderWidgetHost(IntPtr root) {
        if (root == IntPtr.Zero) return IntPtr.Zero;
        IntPtr found = IntPtr.Zero;
        EnumChildWindows(root, (child, lParam) => {
            string cls = GetClass(child);
            if (cls.IndexOf("RenderWidgetHostHWND", StringComparison.OrdinalIgnoreCase) >= 0) {
                found = child;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static IntPtr FindIntermediateD3DChild(IntPtr root) {
        if (root == IntPtr.Zero) return IntPtr.Zero;
        IntPtr found = IntPtr.Zero;
        EnumChildWindows(root, (child, lParam) => {
            string cls = GetClass(child);
            if (IsNonInputRenderChildClass(cls)) {
                found = child;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static bool IsChromiumWindow(IntPtr root) {
        if (root == IntPtr.Zero) return false;
        if (IsChromiumRootClass(GetClass(root))) return true;
        return FindChromiumRenderWidgetHost(root) != IntPtr.Zero || FindIntermediateD3DChild(root) != IntPtr.Zero;
    }

    public static IntPtr GetNearestVisibleWindowAbove(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return IntPtr.Zero;
        IntPtr cur = GetWindow(hWnd, 3); // GW_HWNDPREV
        int guard = 0;
        while (cur != IntPtr.Zero && guard++ < 500) {
            if (cur != hWnd && IsWindowVisible(cur) && !IsIconic(cur) && !IsCloaked(cur)) {
                string cls = GetClass(cur);
                if (!string.Equals(cls, "Shell_TrayWnd", StringComparison.OrdinalIgnoreCase) &&
                    !string.Equals(cls, "SecondaryTrayWnd", StringComparison.OrdinalIgnoreCase) &&
                    !string.Equals(cls, "Progman", StringComparison.OrdinalIgnoreCase) &&
                    !string.Equals(cls, "WorkerW", StringComparison.OrdinalIgnoreCase)) {
                    string t = GetTitle(cur);
                    if (!string.IsNullOrWhiteSpace(t) && !IsOverlayTitle(t)) {
                        int exStyle = GetWindowLongW(cur, -20);
                        if ((exStyle & 0x00000008) == 0 && (exStyle & 0x00000080) == 0) {
                            RECT r;
                            if (GetWindowRect(cur, out r) && (r.Right - r.Left) >= 60 && (r.Bottom - r.Top) >= 40) {
                                return cur;
                            }
                        }
                    }
                }
            }
            cur = GetWindow(cur, 3);
        }
        return IntPtr.Zero;
    }

    public static bool IsWindowFullyOccluded(IntPtr target) {
        if (target == IntPtr.Zero || !IsWindow(target) || !IsWindowVisible(target) || IsIconic(target)) return false;
        RECT tr;
        if (!GetWindowRect(target, out tr)) return false;
        int tw = tr.Right - tr.Left;
        int th = tr.Bottom - tr.Top;
        if (tw <= 16 || th <= 16) return false;

        List<RECT> occluders = new List<RECT>();
        EnumWindows((h, l) => {
            if (h == target) return false;
            if (!IsWindowVisible(h) || IsIconic(h) || IsCloaked(h)) return true;
            int ex = GetWindowLongW(h, -20);
            if ((ex & 0x00000020) != 0) return true;
            if ((ex & 0x00080000) != 0) {
                uint ck; byte al; uint fl;
                if (GetLayeredWindowAttributes(h, out ck, out al, out fl) && (fl & 0x02) != 0 && al < 255) {
                    return true;
                }
            }
            string cls = GetClass(h);
            if (string.Equals(cls, "Shell_TrayWnd", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(cls, "SecondaryTrayWnd", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(cls, "Progman", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(cls, "WorkerW", StringComparison.OrdinalIgnoreCase)) {
                return true;
            }
            string t = GetTitle(h);
            if (IsOverlayTitle(t)) return true;
            RECT r;
            if (GetWindowRect(h, out r) && (r.Right - r.Left) >= 40 && (r.Bottom - r.Top) >= 30) {
                if (r.Left < tr.Right && r.Right > tr.Left && r.Top < tr.Bottom && r.Bottom > tr.Top) {
                    occluders.Add(r);
                }
            }
            return true;
        }, IntPtr.Zero);

        if (occluders.Count == 0) return false;
        int insetX = Math.Min(12, Math.Max(4, tw / 20));
        int insetY = Math.Min(12, Math.Max(4, th / 20));
        for (int gx = 0; gx < 5; gx++) {
            int px = tr.Left + insetX + ((tw - 2 * insetX) * gx) / 4;
            for (int gy = 0; gy < 5; gy++) {
                int py = tr.Top + insetY + ((th - 2 * insetY) * gy) / 4;
                bool covered = false;
                for (int k = 0; k < occluders.Count; k++) {
                    RECT o = occluders[k];
                    if (px >= o.Left && px < o.Right && py >= o.Top && py < o.Bottom) {
                        covered = true;
                        break;
                    }
                }
                if (!covered) return false;
            }
        }
        return true;
    }

    public static bool NeedsChromiumGhostWake(IntPtr rootHwnd) {
        if (rootHwnd == IntPtr.Zero || !IsWindow(rootHwnd) || !IsChromiumWindow(rootHwnd)) return false;
        IntPtr rwh = FindChromiumRenderWidgetHost(rootHwnd);
        if (rwh != IntPtr.Zero && !IsWindowVisible(rwh)) return true;
        return IsWindowFullyOccluded(rootHwnd);
    }

    public static GhostWakeState BeginChromiumGhostWake(IntPtr rootHwnd, IntPtr prevFg, IntPtr topNormalBefore, int maxWaitMs) {
        GhostWakeState st = new GhostWakeState();
        st.RootHwnd = rootHwnd;
        st.PrevFg = prevFg;
        st.TopNormalBefore = topNormalBefore;
        if (rootHwnd == IntPtr.Zero || !IsWindow(rootHwnd)) return st;

        st.OrigExStyle = GetWindowLongW(rootHwnd, -20);
        st.HadLayered = (st.OrigExStyle & 0x00080000) != 0;
        if (st.HadLayered) {
            uint ck = 0; byte al = 255; uint fl = 0;
            if (GetLayeredWindowAttributes(rootHwnd, out ck, out al, out fl)) {
                st.OrigCrKey = ck;
                st.OrigAlpha = al;
                st.OrigLwaFlags = fl;
            }
        }
        st.OrigAbove = GetNearestVisibleWindowAbove(rootHwnd);
        st.D3dHwnd = FindIntermediateD3DChild(rootHwnd);
        st.D3dWasVisible = (st.D3dHwnd != IntPtr.Zero) && IsWindowVisible(st.D3dHwnd);

        bool hadRwhBefore = FindChromiumRenderWidgetHost(rootHwnd) != IntPtr.Zero;
        RECT wr;
        bool hasRect = GetWindowRect(rootHwnd, out wr);

        st.Active = true;
        if (st.D3dWasVisible) {
            ShowWindowAsync(st.D3dHwnd, 0);
        }
        int ghostEx = st.OrigExStyle | 0x00080000 | 0x00000020;
        SetWindowLongW(rootHwnd, -20, ghostEx);
        SetLayeredWindowAttributes(rootHwnd, 0, 1, 0x00000002);

        if (hasRect) {
            SetWindowPos(rootHwnd, new IntPtr(-1), wr.Left + 1, wr.Top, 0, 0, 0x0211);
            SetWindowPos(rootHwnd, new IntPtr(-1), wr.Left, wr.Top, 0, 0, 0x0211);
        } else {
            SetWindowPos(rootHwnd, new IntPtr(-1), 0, 0, 0, 0, 0x0213);
        }
        if ((GetWindowLongW(rootHwnd, -20) & 0x00000008) == 0) {
            SetWindowPos(rootHwnd, new IntPtr(-2), 0, 0, 0, 0, 0x0213);
            if (hasRect) {
                SetWindowPos(rootHwnd, new IntPtr(-1), wr.Left + 1, wr.Top, 0, 0, 0x0211);
                SetWindowPos(rootHwnd, new IntPtr(-1), wr.Left, wr.Top, 0, 0, 0x0211);
            } else {
                SetWindowPos(rootHwnd, new IntPtr(-1), 0, 0, 0, 0, 0x0213);
            }
        }
        if ((GetWindowLongW(rootHwnd, -20) & 0x00000008) == 0) {
            if (hasRect) {
                SetWindowPos(rootHwnd, IntPtr.Zero, wr.Left + 1, wr.Top, 0, 0, 0x0211);
                SetWindowPos(rootHwnd, IntPtr.Zero, wr.Left, wr.Top, 0, 0, 0x0211);
            } else {
                SetWindowPos(rootHwnd, IntPtr.Zero, 0, 0, 0, 0, 0x0213);
            }
        }

        int budget = Math.Max(120, Math.Min(1500, hadRwhBefore ? maxWaitMs : Math.Min(maxWaitMs, 260)));
        Stopwatch sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < budget) {
            IntPtr curD3d = FindIntermediateD3DChild(rootHwnd);
            if (curD3d != IntPtr.Zero && IsWindowVisible(curD3d)) {
                ShowWindowAsync(curD3d, 0);
            }
            IntPtr rwh = FindChromiumRenderWidgetHost(rootHwnd);
            if (rwh != IntPtr.Zero && IsWindowVisible(rwh)) {
                st.WokeRwh = true;
                st.WakeMs = (int)sw.ElapsedMilliseconds;
                break;
            }
            Thread.Sleep(18);
        }
        if (!st.WokeRwh) {
            st.WakeMs = (int)sw.ElapsedMilliseconds;
        }
        return st;
    }

    public static void EndChromiumGhostWake(GhostWakeState st) {
        if (st == null || !st.Active || st.RootHwnd == IntPtr.Zero || !IsWindow(st.RootHwnd)) return;
        st.Active = false;
        try {
            if ((st.OrigExStyle & 0x00000008) == 0) {
                SetWindowPos(st.RootHwnd, new IntPtr(-2), 0, 0, 0, 0, 0x0213);
            }
            IntPtr anchor = (st.OrigAbove != IntPtr.Zero && st.OrigAbove != st.RootHwnd && IsWindow(st.OrigAbove))
                ? st.OrigAbove
                : ((st.PrevFg != IntPtr.Zero && st.PrevFg != st.RootHwnd && IsWindow(st.PrevFg) &&
                    !string.Equals(GetClass(st.PrevFg), "Shell_TrayWnd", StringComparison.OrdinalIgnoreCase))
                    ? st.PrevFg
                    : st.TopNormalBefore);
            if (anchor != IntPtr.Zero && anchor != st.RootHwnd && IsWindow(anchor)) {
                SetWindowPos(st.RootHwnd, anchor, 0, 0, 0, 0, 0x0213);
            }
            if (st.D3dWasVisible && st.D3dHwnd != IntPtr.Zero && IsWindow(st.D3dHwnd)) {
                ShowWindowAsync(st.D3dHwnd, 8);
            }
            SetWindowLongW(st.RootHwnd, -20, st.OrigExStyle);
            if (st.HadLayered && st.OrigLwaFlags != 0) {
                SetLayeredWindowAttributes(st.RootHwnd, st.OrigCrKey, st.OrigAlpha, st.OrigLwaFlags);
            }
            RestoreForegroundAndZOrder(st.RootHwnd, st.PrevFg, st.OrigAbove, st.TopNormalBefore);
        } catch {}
    }

    public static string GetProcName(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "";
        try {
            uint pid = 0;
            GetWindowThreadProcessId(hWnd, out pid);
            if (pid == 0) return "";
            string pName = Process.GetProcessById((int)pid).ProcessName ?? "";
            if (string.Equals(pName, "ApplicationFrameHost", StringComparison.OrdinalIgnoreCase)) {
                IntPtr coreChild = FindCoreWindowChild(hWnd);
                if (coreChild != IntPtr.Zero) {
                    uint cpid = 0;
                    GetWindowThreadProcessId(coreChild, out cpid);
                    if (cpid != 0 && cpid != pid) {
                        return Process.GetProcessById((int)cpid).ProcessName ?? pName;
                    }
                }
            }
            return pName;
        } catch {
            return "";
        }
    }

    public static IntPtr FindCoreWindowChild(IntPtr root) {
        if (root == IntPtr.Zero) return IntPtr.Zero;
        IntPtr found = IntPtr.Zero;
        EnumChildWindows(root, (child, lParam) => {
            string cls = GetClass(child);
            if (cls.IndexOf("Windows.UI.Core.CoreWindow", StringComparison.OrdinalIgnoreCase) >= 0) {
                found = child;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static IntPtr GetTopNormalWindow(IntPtr excludeHwnd) {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, l) => {
            if (h == excludeHwnd || !IsWindowVisible(h) || IsIconic(h)) return true;
            int cloaked = 0;
            DwmGetWindowAttribute(h, 14, out cloaked, 4);
            if (cloaked != 0) return true;
            string cls = GetClass(h);
            if (string.Equals(cls, "Shell_TrayWnd", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(cls, "SecondaryTrayWnd", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(cls, "Progman", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(cls, "WorkerW", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(cls, "Windows.UI.Core.CoreWindow", StringComparison.OrdinalIgnoreCase)) {
                return true;
            }
            string t = GetTitle(h);
            if (string.IsNullOrWhiteSpace(t) || IsOverlayTitle(t)) return true;
            int exStyle = GetWindowLongW(h, -20);
            if ((exStyle & 0x00000008) != 0 || (exStyle & 0x00000080) != 0) return true;
            found = h;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    public static void RestoreForegroundAndZOrder(IntPtr targetRoot, IntPtr prevFg, IntPtr prevAbove) {
        RestoreForegroundAndZOrder(targetRoot, prevFg, prevAbove, GetTopNormalWindow(targetRoot));
    }

    public static void RestoreForegroundAndZOrder(IntPtr targetRoot, IntPtr prevFg, IntPtr prevAbove, IntPtr topNormalBefore) {
        if (targetRoot == IntPtr.Zero) return;
        IntPtr curFg = GetForegroundWindow();
        IntPtr curAbove = GetNearestVisibleWindowAbove(targetRoot);
        bool fgUnchanged = (prevFg == IntPtr.Zero || prevFg == targetRoot || curFg == prevFg);
        bool zOrderUnchanged = (prevAbove == IntPtr.Zero || prevAbove == targetRoot || curAbove == prevAbove);
        if (fgUnchanged && zOrderUnchanged && curFg != targetRoot) {
            return;
        }
        IntPtr validTopNormal = (topNormalBefore != IntPtr.Zero && topNormalBefore != targetRoot && IsWindow(topNormalBefore))
            ? topNormalBefore
            : GetTopNormalWindow(targetRoot);
        IntPtr validPrevFg = (prevFg != IntPtr.Zero && prevFg != targetRoot && IsWindow(prevFg) &&
                              !string.Equals(GetClass(prevFg), "Shell_TrayWnd", StringComparison.OrdinalIgnoreCase))
            ? prevFg
            : validTopNormal;
        IntPtr insertAfter = (prevAbove != IntPtr.Zero && prevAbove != targetRoot && IsWindow(prevAbove) &&
                              !string.Equals(GetClass(prevAbove), "Shell_TrayWnd", StringComparison.OrdinalIgnoreCase))
            ? prevAbove
            : (validTopNormal != IntPtr.Zero ? validTopNormal : validPrevFg);
        if (insertAfter != IntPtr.Zero && insertAfter != targetRoot) {
            SetWindowPos(targetRoot, insertAfter, 0, 0, 0, 0, 0x0213);
        }
        if (validTopNormal != IntPtr.Zero && validTopNormal != targetRoot) {
            SetWindowPos(validTopNormal, IntPtr.Zero, 0, 0, 0, 0, 0x0213);
        }
        IntPtr wantFg = validPrevFg != IntPtr.Zero ? validPrevFg : validTopNormal;
        if (wantFg != IntPtr.Zero && wantFg != targetRoot && GetForegroundWindow() != wantFg) {
            uint fgPid = 0;
            uint fgTid = GetWindowThreadProcessId(wantFg, out fgPid);
            uint curTid = GetCurrentThreadId();
            if (fgTid != 0 && fgTid != curTid) {
                AttachThreadInput(curTid, fgTid, true);
                BringWindowToTop(wantFg);
                SetForegroundWindow(wantFg);
                AttachThreadInput(curTid, fgTid, false);
            }
            if (GetForegroundWindow() != wantFg) {
                keybd_event(0x12, 0, 0, UIntPtr.Zero);
                SetForegroundWindow(wantFg);
                keybd_event(0x12, 0, 2, UIntPtr.Zero);
            }
            if (insertAfter != IntPtr.Zero && insertAfter != targetRoot) {
                SetWindowPos(targetRoot, insertAfter, 0, 0, 0, 0, 0x0213);
            }
            if (validTopNormal != IntPtr.Zero && validTopNormal != targetRoot) {
                SetWindowPos(validTopNormal, IntPtr.Zero, 0, 0, 0, 0, 0x0213);
            }
        }
    }

    public static int[] TryGetCalcKeySequence(string autoId, string elName) {
        string id = (autoId ?? "").Trim();
        if (!string.IsNullOrEmpty(id)) {
            switch (id) {
                case "num0Button": return new int[] { 0x30 };
                case "num1Button": return new int[] { 0x31 };
                case "num2Button": return new int[] { 0x32 };
                case "num3Button": return new int[] { 0x33 };
                case "num4Button": return new int[] { 0x34 };
                case "num5Button": return new int[] { 0x35 };
                case "num6Button": return new int[] { 0x36 };
                case "num7Button": return new int[] { 0x37 };
                case "num8Button": return new int[] { 0x38 };
                case "num9Button": return new int[] { 0x39 };
                case "aButton": return new int[] { 0x41 };
                case "bButton": return new int[] { 0x42 };
                case "cButton": return new int[] { 0x43 };
                case "dButton": return new int[] { 0x44 };
                case "eButton": return new int[] { 0x45 };
                case "fButton": return new int[] { 0x46 };
                case "hexButton": return new int[] { 0x74 };
                case "decButton": return new int[] { 0x75 };
                case "octButton": return new int[] { 0x76 };
                case "binButton": return new int[] { 0x77 };
                case "plusButton": return new int[] { 0x6B };
                case "minusButton": return new int[] { 0x6D };
                case "multiplyButton": return new int[] { 0x6A };
                case "divideButton": return new int[] { 0x6F };
                case "equalButton": return new int[] { 0xBB };
                case "decimalSeparatorButton": return new int[] { 0x6E };
                case "backSpaceButton": return new int[] { 0x08 };
                case "negateButton": return new int[] { 0x78 };
                case "clearButton":
                case "clearEntryButton":
                    return new int[] { 0xBB, 0x30, 0x6A, 0x30, 0xBB };
            }
        }
        string n = (elName ?? "").Trim().ToLowerInvariant();
        if (string.IsNullOrEmpty(n)) return null;
        switch (n) {
            case "0": case "\\u96f6": return new int[] { 0x30 };
            case "1": case "\\u4e00": return new int[] { 0x31 };
            case "2": case "\\u4e8c": return new int[] { 0x32 };
            case "3": case "\\u4e09": return new int[] { 0x33 };
            case "4": case "\\u56db": return new int[] { 0x34 };
            case "5": case "\\u4e94": return new int[] { 0x35 };
            case "6": case "\\u516d": return new int[] { 0x36 };
            case "7": case "\\u4e03": return new int[] { 0x37 };
            case "8": case "\\u516b": return new int[] { 0x38 };
            case "9": case "\\u4e5d": return new int[] { 0x39 };
            case "a": return new int[] { 0x41 };
            case "b": return new int[] { 0x42 };
            case "c": return new int[] { 0x43 };
            case "d": return new int[] { 0x44 };
            case "e": return new int[] { 0x45 };
            case "f": return new int[] { 0x46 };
            case "+": case "\\u52a0": case "plus": return new int[] { 0x6B };
            case "-": case "\\u51cf": case "minus": return new int[] { 0x6D };
            case "*": case "\\u00d7": case "\\u4e58\\u4ee5": case "\\u4e58": case "multiply by": return new int[] { 0x6A };
            case "/": case "\\u00f7": case "\\u9664\\u4ee5": case "\\u9664": case "divide by": return new int[] { 0x6F };
            case "=": case "\\u7b49\\u4e8e": case "equals": case "enter": case "return": return new int[] { 0xBB };
            case ".": case "\\u5c0f\\u6570\\u5206\\u9694\\u7b26": case "decimal separator": return new int[] { 0x6E };
            case "backspace": case "\\u9000\\u683c": return new int[] { 0x08 };
            case "\\u6b63\\u8d1f\\u53f7": case "positive negative": return new int[] { 0x78 };
            case "clear": case "clear entry": case "ce": case "escape": case "esc":
            case "\\u6e05\\u9664": case "\\u6e05\\u9664\\u6761\\u76ee":
                return new int[] { 0xBB, 0x30, 0x6A, 0x30, 0xBB };
        }
        return null;
    }

    public static bool SendCalcKeysToCoreWindow(IntPtr coreHwnd, int[] vks) {
        if (coreHwnd == IntPtr.Zero || vks == null || vks.Length == 0) return false;
        for (int i = 0; i < vks.Length; i++) {
            PostMessageW(coreHwnd, 0x0100, new IntPtr(vks[i]), new IntPtr(1));
            if (vks.Length > 1 && i + 1 < vks.Length) {
                Thread.Sleep(14);
            }
        }
        return true;
    }

    public static bool IsOverlayTitle(string t) {
        if (string.IsNullOrWhiteSpace(t)) return false;
        return t.IndexOf("cursor-overlay", StringComparison.OrdinalIgnoreCase) >= 0 ||
               t.IndexOf("agent-desktop", StringComparison.OrdinalIgnoreCase) >= 0 ||
               t.IndexOf("ghostpaw-cursor", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    public static string[] ExpandAppAliases(string appHint) {
        if (string.IsNullOrWhiteSpace(appHint)) return new string[0];
        string h = appHint.Trim().ToLowerInvariant();
        if (h.EndsWith(".exe")) h = h.Substring(0, h.Length - 4).Trim();
        if (h == "calc" || h == "calculator" || h == "calculatorapp" || h.Contains("\\u8ba1\\u7b97\\u5668")) {
            return new string[] { h, "calc", "calculator", "calculatorapp", "\\u8ba1\\u7b97\\u5668" };
        }
        if (h == "notepad" || h.Contains("\\u8bb0\\u4e8b\\u672c")) {
            return new string[] { h, "notepad", "\\u8bb0\\u4e8b\\u672c" };
        }
        if (h == "mspaint" || h == "paint" || h.Contains("\\u753b\\u56fe")) {
            return new string[] { h, "mspaint", "paint", "\\u753b\\u56fe" };
        }
        if (h == "explorer" || h.Contains("\\u8d44\\u6e90\\u7ba1\\u7406\\u5668")) {
            return new string[] { h, "explorer", "\\u6587\\u4ef6\\u8d44\\u6e90\\u7ba1\\u7406\\u5668", "\\u8d44\\u6e90\\u7ba1\\u7406\\u5668" };
        }
        if (h == "wps" || h == "et" || h == "wpp" || h.Contains("wps")) {
            return new string[] { h, "wps", "et", "wpp", "\\u6587\\u5b57", "\\u8868\\u683c", "\\u6f14\\u793a" };
        }
        if (h == "weixin" || h == "wechat" || h.Contains("\\u5fae\\u4fe1")) {
            return new string[] { h, "weixin", "wechat", "\\u5fae\\u4fe1" };
        }
        if (h == "msedge" || h == "edge" || h == "microsoft edge" || h == "browser" || h.Contains("\\u6d4f\\u89c8\\u5668")) {
            return new string[] { "msedge", "microsoft edge", "edge" };
        }
        if (h == "chrome" || h == "google chrome") {
            return new string[] { "chrome", "google chrome" };
        }
        return new string[] { h };
    }

    public static bool MatchesAppHint(IntPtr hWnd, string title, string[] aliases) {
        if (aliases == null || aliases.Length == 0) return false;
        string proc = GetProcName(hWnd);
        bool wantsDeepseek = false;
        foreach (string a in aliases) {
            if (!string.IsNullOrEmpty(a) && a.IndexOf("deepseek", StringComparison.OrdinalIgnoreCase) >= 0) {
                wantsDeepseek = true;
                break;
            }
        }
        if (!wantsDeepseek && !string.IsNullOrEmpty(title) && title.IndexOf("DeepSeek Harness", StringComparison.OrdinalIgnoreCase) >= 0) {
            return false;
        }
        foreach (string a in aliases) {
            if (string.IsNullOrWhiteSpace(a)) continue;
            if (!string.IsNullOrEmpty(title) && title.IndexOf(a, StringComparison.OrdinalIgnoreCase) >= 0) return true;
            if (!string.IsNullOrEmpty(proc) && proc.IndexOf(a, StringComparison.OrdinalIgnoreCase) >= 0) return true;
        }
        return false;
    }

    public static IntPtr FindRootWindow(int x, int y, bool hasCoord, string appHint, long explicitHwnd) {
        IntPtr prevFg = GetForegroundWindow();
        if (explicitHwnd > 0) {
            IntPtr h = new IntPtr(explicitHwnd);
            if (IsWindow(h)) {
                if (IsIconic(h)) {
                    ShowWindowAsync(h, 4);
                    RestoreForegroundAndZOrder(h, prevFg, prevFg);
                }
                return h;
            }
        }
        string[] aliases = ExpandAppAliases(appHint);
        IntPtr matchedByAppWithPoint = IntPtr.Zero;
        IntPtr matchedByApp = IntPtr.Zero;
        IntPtr matchedByPoint = IntPtr.Zero;
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd) || IsCloaked(hWnd)) return true;
            string title = GetTitle(hWnd);
            if (string.IsNullOrWhiteSpace(title) || IsOverlayTitle(title) || title == "Program Manager") return true;
            RECT r;
            if (!GetWindowRect(hWnd, out r)) return true;
            int w = r.Right - r.Left;
            int h = r.Bottom - r.Top;
            if (w < 60 && h < 40 && !IsIconic(hWnd)) return true;
            bool hasPoint = hasCoord && (x >= r.Left && x <= r.Right && y >= r.Top && y <= r.Bottom);
            if (aliases.Length > 0 && MatchesAppHint(hWnd, title, aliases)) {
                if (hasPoint) {
                    matchedByAppWithPoint = hWnd;
                    return false;
                }
                if (matchedByApp == IntPtr.Zero) {
                    matchedByApp = hWnd;
                }
            }
            if (matchedByPoint == IntPtr.Zero && hasPoint) {
                matchedByPoint = hWnd;
            }
            return true;
        }, IntPtr.Zero);

        IntPtr root = matchedByAppWithPoint != IntPtr.Zero
            ? matchedByAppWithPoint
            : (matchedByApp != IntPtr.Zero ? matchedByApp : matchedByPoint);
        if (root == IntPtr.Zero && aliases.Length == 0 && hasCoord) {
            POINT pt = new POINT { X = x, Y = y };
            IntPtr wp = WindowFromPoint(pt);
            if (wp != IntPtr.Zero) {
                IntPtr anc = GetAncestor(wp, 2);
                root = anc != IntPtr.Zero ? anc : wp;
            }
        }
        if (root != IntPtr.Zero && IsIconic(root)) {
            ShowWindowAsync(root, 4);
            RestoreForegroundAndZOrder(root, prevFg, prevFg);
        }
        return root;
    }

    public static bool IsEditClass(string cls) {
        if (string.IsNullOrEmpty(cls)) return false;
        return cls.IndexOf("RichEdit", StringComparison.OrdinalIgnoreCase) >= 0 ||
               string.Equals(cls, "Edit", StringComparison.OrdinalIgnoreCase) ||
               cls.IndexOf("Scintilla", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    public static IntPtr ResolveDeepestChild(IntPtr root, int screenX, int screenY, bool hasCoord) {
        if (root == IntPtr.Zero) return IntPtr.Zero;
        IntPtr bestChild = IntPtr.Zero;
        long bestScore = long.MinValue;

        EnumChildWindows(root, (child, lParam) => {
            if (!IsWindowVisible(child) || !IsWindowEnabled(child)) return true;
            string cls = GetClass(child);
            if (IsNonInputRenderChildClass(cls)) return true;
            RECT r;
            if (!GetWindowRect(child, out r)) return true;
            int w = r.Right - r.Left;
            int h = r.Bottom - r.Top;
            if (w <= 0 || h <= 0) return true;
            bool containsPt = hasCoord && (screenX >= r.Left - 2 && screenX <= r.Right + 2 && screenY >= r.Top - 2 && screenY <= r.Bottom + 2);
            bool isBridge = cls.IndexOf("DesktopChildSiteBridge", StringComparison.OrdinalIgnoreCase) >= 0 ||
                            cls.IndexOf("InputSiteWindowClass", StringComparison.OrdinalIgnoreCase) >= 0;
            bool isEdit = IsEditClass(cls);
            bool isInteractiveLeaf = isEdit ||
                                     cls.IndexOf("CoreWindow", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                     cls.IndexOf("RenderWidgetHostHWND", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                     cls.IndexOf("DirectUIHWND", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                     string.Equals(cls, "Button", StringComparison.OrdinalIgnoreCase);

            if (containsPt) {
                long area = (long)w * (long)h;
                long score = 1000000L - Math.Min(900000L, area / 4);
                if (isEdit) score += 700000L;
                else if (isInteractiveLeaf) score += 450000L;
                if (isBridge) score -= 650000L;
                if (score >= bestScore) {
                    bestScore = score;
                    bestChild = child;
                }
            } else if (!hasCoord && isEdit) {
                long score = 500000L;
                if (score >= bestScore) {
                    bestScore = score;
                    bestChild = child;
                }
            } else if (!hasCoord && cls.IndexOf("RenderWidgetHostHWND", StringComparison.OrdinalIgnoreCase) >= 0) {
                long score = 400000L;
                if (score >= bestScore) {
                    bestScore = score;
                    bestChild = child;
                }
            } else if (isEdit && bestChild == IntPtr.Zero) {
                bestScore = 100000L;
                bestChild = child;
            }
            return true;
        }, IntPtr.Zero);

        if (bestChild != IntPtr.Zero) return bestChild;

        if (hasCoord) {
            IntPtr cur = root;
            for (int depth = 0; depth < 16; depth++) {
                POINT cpt = new POINT { X = screenX, Y = screenY };
                ScreenToClient(cur, ref cpt);
                IntPtr child = ChildWindowFromPointEx(cur, cpt, 0x0007);
                if (child == IntPtr.Zero || child == cur) break;
                if (!IsWindowEnabled(child) || IsNonInputRenderChildClass(GetClass(child))) break;
                cur = child;
            }
            return cur;
        }
        return root;
    }

    public static bool ReplaceEditText(IntPtr editHwnd, string text, bool clearAll) {
        if (editHwnd == IntPtr.Zero || !IsWindow(editHwnd)) return false;
        IntPtr res;
        if (clearAll) {
            SendMessageTimeoutW(editHwnd, 0x00B1, IntPtr.Zero, new IntPtr(-1), 0x0002, 1500, out res);
        } else {
            SendMessageTimeoutW(editHwnd, 0x00B1, new IntPtr(-1), new IntPtr(-1), 0x0002, 1500, out res);
        }
        IntPtr ptr = Marshal.StringToHGlobalUni(text ?? "");
        try {
            IntPtr ok = SendMessageTimeoutW(editHwnd, 0x00C2, new IntPtr(1), ptr, 0x0002, 2000, out res);
            return ok != IntPtr.Zero;
        } finally {
            Marshal.FreeHGlobal(ptr);
        }
    }

    public static IntPtr PackLParam(int cx, int cy) {
        int packed = ((cy & 0xFFFF) << 16) | (cx & 0xFFFF);
        return new IntPtr(packed);
    }
}
"@

$wgcCsCode = @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using Windows.Foundation;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;

public static class GhostPawWgcCaptureV6 {
    private static readonly Guid IID_IGraphicsCaptureItemInterop = new Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356");
    private static readonly Guid IID_IGraphicsCaptureItem = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
    private static readonly Guid IID_IDXGIDevice = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
    private static readonly Guid IID_ID3D11Texture2D = new Guid("6F15AAF2-D208-4E89-9AB4-489535D34F9C");

    [ComImport]
    [Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IGraphicsCaptureItemInterop {
        IntPtr CreateForWindow([In] IntPtr window, [In] ref Guid iid);
        IntPtr CreateForMonitor([In] IntPtr monitor, [In] ref Guid iid);
    }

    [ComImport]
    [Guid("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDirect3DDxgiInterfaceAccess {
        IntPtr GetInterface([In] ref Guid iid);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_SAMPLE_DESC { public uint Count; public uint Quality; }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_TEXTURE2D_DESC {
        public uint Width; public uint Height; public uint MipLevels; public uint ArraySize;
        public uint Format; public DXGI_SAMPLE_DESC SampleDesc;
        public uint Usage; public uint BindFlags; public uint CPUAccessFlags; public uint MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_MAPPED_SUBRESOURCE {
        public IntPtr pData; public uint RowPitch; public uint DepthPitch;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int CreateTexture2DDelegate(IntPtr device, ref D3D11_TEXTURE2D_DESC desc, IntPtr initialData, out IntPtr texture);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void GetDescDelegate(IntPtr texture, out D3D11_TEXTURE2D_DESC desc);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int MapDelegate(IntPtr ctx, IntPtr res, uint subresource, uint mapType, uint mapFlags, out D3D11_MAPPED_SUBRESOURCE mapped);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void UnmapDelegate(IntPtr ctx, IntPtr res, uint subresource);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void CopyResourceDelegate(IntPtr ctx, IntPtr dst, IntPtr src);

    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(
        IntPtr pAdapter, int DriverType, IntPtr Software, uint Flags,
        IntPtr pFeatureLevels, uint FeatureLevels, uint SDKVersion,
        out IntPtr ppDevice, out int pFeatureLevel, out IntPtr ppImmediateContext);

    [DllImport("d3d11.dll")]
    private static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgiDevice, out IntPtr graphicsDevice);

    [DllImport("combase.dll", CharSet = CharSet.Unicode)]
    private static extern int WindowsCreateString(string sourceString, int length, out IntPtr hstring);

    [DllImport("combase.dll")]
    private static extern int WindowsDeleteString(IntPtr hstring);

    [DllImport("combase.dll")]
    private static extern int RoGetActivationFactory(IntPtr activatableClassId, ref Guid iid, out IntPtr factory);

    private static T GetVtbl<T>(IntPtr comPtr, int index) where T : class {
        IntPtr vtbl = Marshal.ReadIntPtr(comPtr);
        IntPtr fn = Marshal.ReadIntPtr(vtbl, index * IntPtr.Size);
        return (T)(object)Marshal.GetDelegateForFunctionPointer(fn, typeof(T));
    }

    public static bool IsSupportedSafe() {
        try { return GraphicsCaptureSession.IsSupported(); } catch { return false; }
    }

    public static Bitmap CaptureWindowToBitmap(IntPtr hwnd, int timeoutMs, out string error) {
        error = "";
        if (hwnd == IntPtr.Zero) { error = "invalid-hwnd"; return null; }
        if (!IsSupportedSafe()) { error = "wgc-not-supported"; return null; }

        IntPtr d3dDevice = IntPtr.Zero, d3dCtx = IntPtr.Zero, dxgiDevice = IntPtr.Zero;
        IntPtr winrtDevPtr = IntPtr.Zero, hstr = IntPtr.Zero, factoryPtr = IntPtr.Zero, itemPtr = IntPtr.Zero;
        IDirect3DDevice winrtDevice = null;
        Direct3D11CaptureFramePool framePool = null;
        GraphicsCaptureSession session = null;

        try {
            int fl = 0;
            int hr = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out d3dDevice, out fl, out d3dCtx);
            if (hr != 0 || d3dDevice == IntPtr.Zero) {
                hr = D3D11CreateDevice(IntPtr.Zero, 5, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out d3dDevice, out fl, out d3dCtx);
            }
            if (hr != 0 || d3dDevice == IntPtr.Zero) { error = "d3d11-create-failed:" + hr; return null; }

            Guid dxgiIid = IID_IDXGIDevice;
            hr = Marshal.QueryInterface(d3dDevice, ref dxgiIid, out dxgiDevice);
            if (hr != 0 || dxgiDevice == IntPtr.Zero) { error = "qi-dxgi-failed:" + hr; return null; }

            hr = CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice, out winrtDevPtr);
            if (hr != 0 || winrtDevPtr == IntPtr.Zero) { error = "winrt-d3d-failed:" + hr; return null; }
            winrtDevice = (IDirect3DDevice)Marshal.GetObjectForIUnknown(winrtDevPtr);

            string className = "Windows.Graphics.Capture.GraphicsCaptureItem";
            hr = WindowsCreateString(className, className.Length, out hstr);
            if (hr != 0) { error = "hstring-failed:" + hr; return null; }

            Guid interopIid = IID_IGraphicsCaptureItemInterop;
            hr = RoGetActivationFactory(hstr, ref interopIid, out factoryPtr);
            if (hr != 0 || factoryPtr == IntPtr.Zero) { error = "wgc-factory-failed:" + hr; return null; }

            IGraphicsCaptureItemInterop interop = (IGraphicsCaptureItemInterop)Marshal.GetObjectForIUnknown(factoryPtr);
            Guid itemIid = IID_IGraphicsCaptureItem;
            itemPtr = interop.CreateForWindow(hwnd, ref itemIid);
            if (itemPtr == IntPtr.Zero) { error = "create-for-window-null"; return null; }

            GraphicsCaptureItem item = (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(itemPtr);
            SizeInt32 sz = item.Size;
            if (sz.Width <= 0 || sz.Height <= 0) { error = "empty-item-size"; return null; }

            framePool = Direct3D11CaptureFramePool.CreateFreeThreaded(
                winrtDevice, DirectXPixelFormat.B8G8R8A8UIntNormalized, 1, sz);
            session = framePool.CreateCaptureSession(item);
            try { session.IsCursorCaptureEnabled = false; } catch {}
            try { session.IsBorderRequired = false; } catch {}

            Bitmap resultBmp = null;
            string captureErr = "";
            using (ManualResetEventSlim done = new ManualResetEventSlim(false)) {
                TypedEventHandler<Direct3D11CaptureFramePool, object> handler = delegate(Direct3D11CaptureFramePool sender, object args) {
                    if (done.IsSet) return;
                    try {
                        using (Direct3D11CaptureFrame frame = sender.TryGetNextFrame()) {
                            if (frame == null) return;
                            IDirect3DDxgiInterfaceAccess access = (IDirect3DDxgiInterfaceAccess)(object)frame.Surface;
                            Guid texIid = IID_ID3D11Texture2D;
                            IntPtr srcTex = access.GetInterface(ref texIid);
                            IntPtr stgTex = IntPtr.Zero;
                            try {
                                D3D11_TEXTURE2D_DESC desc;
                                GetVtbl<GetDescDelegate>(srcTex, 10)(srcTex, out desc);
                                if (desc.Width == 0 || desc.Height == 0) { captureErr = "zero-tex"; done.Set(); return; }
                                D3D11_TEXTURE2D_DESC stgDesc = desc;
                                stgDesc.Usage = 3; stgDesc.BindFlags = 0; stgDesc.CPUAccessFlags = 0x20000; stgDesc.MiscFlags = 0;
                                int chr = GetVtbl<CreateTexture2DDelegate>(d3dDevice, 5)(d3dDevice, ref stgDesc, IntPtr.Zero, out stgTex);
                                if (chr != 0 || stgTex == IntPtr.Zero) { captureErr = "staging-failed:" + chr; done.Set(); return; }
                                GetVtbl<CopyResourceDelegate>(d3dCtx, 47)(d3dCtx, stgTex, srcTex);
                                D3D11_MAPPED_SUBRESOURCE mapped;
                                int mhr = GetVtbl<MapDelegate>(d3dCtx, 14)(d3dCtx, stgTex, 0, 1, 0, out mapped);
                                if (mhr != 0) { captureErr = "map-failed:" + mhr; done.Set(); return; }
                                try {
                                    int w = (int)desc.Width;
                                    int h = (int)desc.Height;
                                    Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
                                    BitmapData bdata = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
                                    try {
                                        int rowBytes = w * 4;
                                        byte[] rowBuf = new byte[rowBytes];
                                        for (int y = 0; y < h; y++) {
                                            IntPtr srcRow = IntPtr.Add(mapped.pData, y * (int)mapped.RowPitch);
                                            IntPtr dstRow = IntPtr.Add(bdata.Scan0, y * bdata.Stride);
                                            Marshal.Copy(srcRow, rowBuf, 0, rowBytes);
                                            Marshal.Copy(rowBuf, 0, dstRow, rowBytes);
                                        }
                                    } finally {
                                        bmp.UnlockBits(bdata);
                                    }
                                    resultBmp = bmp;
                                } finally {
                                    GetVtbl<UnmapDelegate>(d3dCtx, 15)(d3dCtx, stgTex, 0);
                                }
                            } finally {
                                if (stgTex != IntPtr.Zero) Marshal.Release(stgTex);
                                if (srcTex != IntPtr.Zero) Marshal.Release(srcTex);
                            }
                        }
                    } catch (Exception ex) {
                        captureErr = ex.Message;
                    } finally {
                        done.Set();
                    }
                };
                framePool.FrameArrived += handler;
                try {
                    session.StartCapture();
                    if (!done.Wait(Math.Max(200, Math.Min(5000, timeoutMs)))) {
                        error = "wgc-frame-timeout";
                        return null;
                    }
                } finally {
                    try { framePool.FrameArrived -= handler; } catch {}
                }
            }
            if (resultBmp == null) {
                error = string.IsNullOrEmpty(captureErr) ? "wgc-no-frame" : captureErr;
            }
            return resultBmp;
        } catch (Exception ex) {
            error = ex.GetType().Name + ":" + ex.Message;
            return null;
        } finally {
            try { if (session != null) session.Dispose(); } catch {}
            try { if (framePool != null) framePool.Dispose(); } catch {}
            try { if (winrtDevice != null) winrtDevice.Dispose(); } catch {}
            if (itemPtr != IntPtr.Zero) Marshal.Release(itemPtr);
            if (factoryPtr != IntPtr.Zero) Marshal.Release(factoryPtr);
            if (hstr != IntPtr.Zero) WindowsDeleteString(hstr);
            if (winrtDevPtr != IntPtr.Zero) Marshal.Release(winrtDevPtr);
            if (dxgiDevice != IntPtr.Zero) Marshal.Release(dxgiDevice);
            if (d3dCtx != IntPtr.Zero) Marshal.Release(d3dCtx);
            if (d3dDevice != IntPtr.Zero) Marshal.Release(d3dDevice);
        }
    }
}
"@

# 1. Load or compile core GhostPawWin32BgV6 assembly (cached .dll)
if (-not ('GhostPawWin32BgV6' -as [type])) {
  $loadedFromDll = $false
  if (-not [string]::IsNullOrWhiteSpace($DllCachePath) -and (Test-Path -LiteralPath $DllCachePath)) {
    try {
      [void][System.Reflection.Assembly]::LoadFrom($DllCachePath)
      if ('GhostPawWin32BgV6' -as [type]) { $loadedFromDll = $true }
    } catch {}
  }
  if (-not $loadedFromDll) {
    if (-not [string]::IsNullOrWhiteSpace($DllCachePath)) {
      $tmpDll = "$DllCachePath.$PID.tmp.dll"
      try {
        Add-Type -TypeDefinition $csCode -ReferencedAssemblies @('System.Drawing.dll') -OutputAssembly $tmpDll -ErrorAction Stop
        if (-not (Test-Path -LiteralPath $DllCachePath)) {
          Move-Item -LiteralPath $tmpDll -Destination $DllCachePath -Force -ErrorAction SilentlyContinue
        }
        $loadTarget = if (Test-Path -LiteralPath $DllCachePath) { $DllCachePath } else { $tmpDll }
        [void][System.Reflection.Assembly]::LoadFrom($loadTarget)
      } catch {
        if (Test-Path -LiteralPath $DllCachePath) {
          try { [void][System.Reflection.Assembly]::LoadFrom($DllCachePath) } catch { Add-Type -TypeDefinition $csCode -ReferencedAssemblies @('System.Drawing.dll') }
        } else {
          Add-Type -TypeDefinition $csCode -ReferencedAssemblies @('System.Drawing.dll')
        }
      } finally {
        if (Test-Path -LiteralPath $tmpDll) {
          Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue
        }
      }
    } else {
      Add-Type -TypeDefinition $csCode -ReferencedAssemblies @('System.Drawing.dll')
    }
  }
}

# 2. Optionally compile/load zero-SDK WGC D3D11 assembly via built-in csc.exe (non-fatal if WinMD unavailable)
$script:wgcLoaded = $false
$script:wgcSupported = $false
function Ensure-GhostPawWgcLoaded {
  if ('GhostPawWgcCaptureV6' -as [type]) {
    $script:wgcLoaded = $true
    $script:wgcSupported = [GhostPawWgcCaptureV6]::IsSupportedSafe()
    return $true
  }
  $targetWgcDll = $WgcDllCachePath
  if ([string]::IsNullOrWhiteSpace($targetWgcDll) -and -not [string]::IsNullOrWhiteSpace($DllCachePath)) {
    $targetWgcDll = $DllCachePath -replace '\\.dll$', '_wgc.dll'
  }
  if (-not [string]::IsNullOrWhiteSpace($targetWgcDll) -and (Test-Path -LiteralPath $targetWgcDll)) {
    try {
      [void][System.Reflection.Assembly]::LoadFrom($targetWgcDll)
      if ('GhostPawWgcCaptureV6' -as [type]) {
        $script:wgcLoaded = $true
        $script:wgcSupported = [GhostPawWgcCaptureV6]::IsSupportedSafe()
        return $true
      }
    } catch {}
  }
  $csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
  $winmdG = 'C:\\Windows\\System32\\WinMetadata\\Windows.Graphics.winmd'
  $winmdF = 'C:\\Windows\\System32\\WinMetadata\\Windows.Foundation.winmd'
  $winrt = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\System.Runtime.WindowsRuntime.dll'
  $sysRt = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\System.Runtime.dll'
  $interopWinrt = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\System.Runtime.InteropServices.WindowsRuntime.dll'
  if (-not ((Test-Path $csc) -and (Test-Path $winmdG) -and (Test-Path $winmdF) -and (Test-Path $winrt) -and (Test-Path $interopWinrt))) {
    return $false
  }
  $tmpCs = Join-Path $env:TEMP ("gp_wgc_$PID.cs")
  $tmpDll = if (-not [string]::IsNullOrWhiteSpace($targetWgcDll)) { "$targetWgcDll.$PID.tmp.dll" } else { Join-Path $env:TEMP ("gp_wgc_$PID.dll") }
  try {
    [IO.File]::WriteAllText($tmpCs, $wgcCsCode, [Text.UTF8Encoding]::new($false))
    $null = & $csc /nologo /target:library /optimize+ /out:$tmpDll /r:System.Drawing.dll /r:$sysRt /r:$winrt /r:$interopWinrt /r:$winmdG /r:$winmdF $tmpCs 2>&1
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $tmpDll)) {
      if (-not [string]::IsNullOrWhiteSpace($targetWgcDll) -and -not (Test-Path -LiteralPath $targetWgcDll)) {
        Move-Item -LiteralPath $tmpDll -Destination $targetWgcDll -Force -ErrorAction SilentlyContinue
      }
      $loadTarget = if (-not [string]::IsNullOrWhiteSpace($targetWgcDll) -and (Test-Path -LiteralPath $targetWgcDll)) { $targetWgcDll } else { $tmpDll }
      [void][System.Reflection.Assembly]::LoadFrom($loadTarget)
      if ('GhostPawWgcCaptureV6' -as [type]) {
        $script:wgcLoaded = $true
        $script:wgcSupported = [GhostPawWgcCaptureV6]::IsSupportedSafe()
        return $true
      }
    }
  } catch {
  } finally {
    Remove-Item -LiteralPath $tmpCs -Force -ErrorAction SilentlyContinue
    if ($tmpDll -ne $targetWgcDll -and (Test-Path -LiteralPath $tmpDll)) {
      Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue
    }
  }
  return $false
}

[GhostPawWin32BgV6]::TryEnablePerMonitorDpiAwareness()
try { Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase -ErrorAction SilentlyContinue } catch {}

function Invoke-GhostPawBgRequest {
  param([object]$req)

  $reqSw = [System.Diagnostics.Stopwatch]::StartNew()
  $act = if ($null -ne $req.action) { [string]$req.action } else { "" }

  if ($act -eq 'ping') {
    return @{
      ok = $true
      method = 'win32-bg-v6-pong'
      daemonPid = $PID
      heldCount = [GhostPawWin32BgV6]::GetHeldCount()
      userIdleMs = [GhostPawWin32BgV6]::GetUserIdleMs()
      elapsedMs = [int]$reqSw.ElapsedMilliseconds
    }
  }

  # Selective InputGap: 0ms for pure background passthrough; waits ONLY when requireInputGap=true!
  $inputGapWaitedMs = 0
  if ($req.requireInputGap -eq $true) {
    $quietMs = if ($null -ne $req.inputGapQuietMs) { [int]$req.inputGapQuietMs } else { 350 }
    $maxWaitMs = if ($null -ne $req.inputGapMaxWaitMs) { [int]$req.inputGapMaxWaitMs } else { 4000 }
    $inputGapWaitedMs = [GhostPawWin32BgV6]::WaitForSelectiveInputGap($quietMs, $maxWaitMs)
  }

  $hasCoord = ($req.hasExplicitCoord -eq $true)
  $x = if ($null -ne $req.x) { [int]$req.x } else { 500 }
  $y = if ($null -ne $req.y) { [int]$req.y } else { 400 }
  $appHint = if ($null -ne $req.app) { [string]$req.app } else { "" }
  $explicitHwnd = if ($null -ne $req.windowHandle) { [long]$req.windowHandle } else { 0 }
  $reqName = if ($null -ne $req.elementName) { ([string]$req.elementName).Trim() } else { "" }
  $reqRole = if ($null -ne $req.elementRole) { ([string]$req.elementRole).Trim().ToLower() } else { "" }
  $reqAutoId = if ($null -ne $req.automationId) { ([string]$req.automationId).Trim() } else { "" }

  if ($act -eq 'release_held_inputs') {
    $released = [GhostPawWin32BgV6]::ReleaseAllHeldInputs($explicitHwnd)
    return @{
      ok = $true
      method = 'win32-bg-lifo-release-held-inputs'
      releasedCount = $released
      heldCount = [GhostPawWin32BgV6]::GetHeldCount()
      daemonPid = $PID
      elapsedMs = [int]$reqSw.ElapsedMilliseconds
    }
  }

  if ($act -eq 'launch_background') {
    $prevFg = [GhostPawWin32BgV6]::GetForegroundWindow()
    $topNormalBefore = [GhostPawWin32BgV6]::GetTopNormalWindow([IntPtr]::Zero)
    $shieldHwnd = if ($prevFg -ne [IntPtr]::Zero -and [GhostPawWin32BgV6]::IsWindowVisible($prevFg) -and -not [GhostPawWin32BgV6]::IsIconic($prevFg) -and [GhostPawWin32BgV6]::GetClass($prevFg) -ne 'Shell_TrayWnd') {
      $prevFg
    } else {
      $topNormalBefore
    }
    $shieldWasTopmost = ($shieldHwnd -ne [IntPtr]::Zero) -and (([GhostPawWin32BgV6]::GetWindowLongW($shieldHwnd, -20) -band 0x00000008) -ne 0)

    $existingHwnd = [GhostPawWin32BgV6]::FindRootWindow($x, $y, $hasCoord, $appHint, $explicitHwnd)
    if ($existingHwnd -ne [IntPtr]::Zero) {
      if ([GhostPawWin32BgV6]::IsIconic($existingHwnd)) {
        if ($shieldHwnd -ne [IntPtr]::Zero -and -not $shieldWasTopmost) {
          [void][GhostPawWin32BgV6]::SetWindowPos($shieldHwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0013)
        }
        [void][GhostPawWin32BgV6]::ShowWindowAsync($existingHwnd, 4)
        Start-Sleep -Milliseconds 90
        if ($shieldHwnd -ne [IntPtr]::Zero) {
          if (-not $shieldWasTopmost) {
            [void][GhostPawWin32BgV6]::SetWindowPos($shieldHwnd, [IntPtr](-2), 0, 0, 0, 0, 0x0013)
          }
          [void][GhostPawWin32BgV6]::SetWindowPos($existingHwnd, $shieldHwnd, 0, 0, 0, 0, 0x0013)
          [void][GhostPawWin32BgV6]::SetWindowPos($shieldHwnd, [IntPtr]::Zero, 0, 0, 0, 0, 0x0013)
          [GhostPawWin32BgV6]::ForceForeground($shieldHwnd)
        }
      }
      return @{
        ok = $true
        method = 'win32-attach-existing-background'
        windowTitle = [GhostPawWin32BgV6]::GetTitle($existingHwnd)
        hwnd = $existingHwnd.ToInt64()
        rootHwnd = $existingHwnd.ToInt64()
        geometrySig = [GhostPawWin32BgV6]::GetGeometrySig($existingHwnd)
        inputGapWaitedMs = $inputGapWaitedMs
        daemonPid = $PID
        elapsedMs = [int]$reqSw.ElapsedMilliseconds
      }
    }

    if ($shieldHwnd -ne [IntPtr]::Zero -and -not $shieldWasTopmost) {
      [void][GhostPawWin32BgV6]::SetWindowPos($shieldHwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0013)
    }

    $cleanHint = $appHint.Trim().ToLowerInvariant()
    $exeToStart = if ($cleanHint -in @('edge', 'msedge', 'microsoft edge', 'browser', '浏览器')) {
      'msedge.exe'
    } elseif ($cleanHint -in @('chrome', 'google chrome')) {
      'chrome.exe'
    } else {
      $appHint.Trim()
    }

    $seRes = [GhostPawWin32BgV6]::ShellExecuteW([IntPtr]::Zero, "open", $exeToStart, $null, $null, 4)
    if ($seRes.ToInt64() -le 32) {
      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = $exeToStart
      $psi.UseShellExecute = $true
      $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Minimized
      [void][System.Diagnostics.Process]::Start($psi)
    }

    $launchedHwnd = [IntPtr]::Zero
    for ($tick = 0; $tick -lt 260; $tick++) {
      Start-Sleep -Milliseconds 16
      if ($shieldHwnd -ne [IntPtr]::Zero) {
        [GhostPawWin32BgV6]::ForceForeground($shieldHwnd)
      }
      $launchedHwnd = [GhostPawWin32BgV6]::FindRootWindow($x, $y, $false, $appHint, 0)
      if ($launchedHwnd -ne [IntPtr]::Zero -and $launchedHwnd -ne $shieldHwnd) {
        if ([GhostPawWin32BgV6]::IsIconic($launchedHwnd)) {
          [void][GhostPawWin32BgV6]::ShowWindowAsync($launchedHwnd, 4)
        }
        $isUwpFrame = ([GhostPawWin32BgV6]::GetClass($launchedHwnd) -eq 'ApplicationFrameWindow')
        $readyTicks = 0
        for ($guard = 0; $guard -lt 110; $guard++) {
          Start-Sleep -Milliseconds 18
          if ([GhostPawWin32BgV6]::IsIconic($launchedHwnd)) {
            [void][GhostPawWin32BgV6]::ShowWindowAsync($launchedHwnd, 4)
          }
          if ($shieldHwnd -ne [IntPtr]::Zero) {
            [GhostPawWin32BgV6]::ForceForeground($shieldHwnd)
          }
          $uncloaked = (-not [GhostPawWin32BgV6]::IsCloaked($launchedHwnd))
          $coreReady = (-not $isUwpFrame) -or ([GhostPawWin32BgV6]::FindCoreWindowChild($launchedHwnd) -ne [IntPtr]::Zero)
          if ($uncloaked -and $coreReady -and -not [GhostPawWin32BgV6]::IsIconic($launchedHwnd)) {
            $readyTicks++
            if ($readyTicks -ge 36) { break }
          }
        }
        break
      }
    }

    if ($shieldHwnd -ne [IntPtr]::Zero) {
      if (-not $shieldWasTopmost) {
        [void][GhostPawWin32BgV6]::SetWindowPos($shieldHwnd, [IntPtr](-2), 0, 0, 0, 0, 0x0013)
      }
      if ($launchedHwnd -ne [IntPtr]::Zero -and $launchedHwnd -ne $shieldHwnd) {
        [void][GhostPawWin32BgV6]::SetWindowPos($launchedHwnd, $shieldHwnd, 0, 0, 0, 0, 0x0013)
      }
      [void][GhostPawWin32BgV6]::SetWindowPos($shieldHwnd, [IntPtr]::Zero, 0, 0, 0, 0, 0x0013)
      [GhostPawWin32BgV6]::ForceForeground($shieldHwnd)
    }

    return @{
      ok = ($launchedHwnd -ne [IntPtr]::Zero)
      method = 'win32-launch-background-noactivate'
      windowTitle = [GhostPawWin32BgV6]::GetTitle($launchedHwnd)
      hwnd = $launchedHwnd.ToInt64()
      rootHwnd = $launchedHwnd.ToInt64()
      geometrySig = [GhostPawWin32BgV6]::GetGeometrySig($launchedHwnd)
      inputGapWaitedMs = $inputGapWaitedMs
      daemonPid = $PID
      elapsedMs = [int]$reqSw.ElapsedMilliseconds
    }
  }

  $prevFgBeforeAction = [GhostPawWin32BgV6]::GetForegroundWindow()
  $rootHwnd = [GhostPawWin32BgV6]::FindRootWindow($x, $y, $hasCoord, $appHint, $explicitHwnd)
  $topNormalBeforeAction = [GhostPawWin32BgV6]::GetTopNormalWindow($rootHwnd)
  $prevAboveBeforeAction = if ($rootHwnd -ne [IntPtr]::Zero) { [GhostPawWin32BgV6]::GetNearestVisibleWindowAbove($rootHwnd) } else { [IntPtr]::Zero }
  $winTitle = [GhostPawWin32BgV6]::GetTitle($rootHwnd)
  $coreHwnd = [GhostPawWin32BgV6]::FindCoreWindowChild($rootHwnd)
  $geomSig = [GhostPawWin32BgV6]::GetGeometrySig($rootHwnd)
  $userIdleMs = [GhostPawWin32BgV6]::GetUserIdleMs()
  $actThresh = if ($null -ne $req.activityThresholdMs) { [int]$req.activityThresholdMs } else { 3000 }
  $isTargetFg = ($rootHwnd -ne [IntPtr]::Zero -and $prevFgBeforeAction -eq $rootHwnd)
  # Only flag same-window external user input when the exact target HWND is foregrounded & recently touched
  $extActDetected = ($isTargetFg -and $userIdleMs -ge 0 -and $userIdleMs -lt $actThresh)
  $extActDetail = if ($extActDetected) { "User actively interacted with target window (foreground idle=" + $userIdleMs + "ms)" } else { "" }

  if ($act -eq 'poll_window_activity') {
    return @{
      ok = ($rootHwnd -ne [IntPtr]::Zero)
      method = 'win32-bg-poll-window-activity'
      windowTitle = $winTitle
      hwnd = $rootHwnd.ToInt64()
      rootHwnd = $rootHwnd.ToInt64()
      geometrySig = $geomSig
      userIdleMs = $userIdleMs
      isTargetForeground = $isTargetFg
      externalActivityDetected = $extActDetected
      externalActivityDetail = $extActDetail
      heldCount = [GhostPawWin32BgV6]::GetHeldCount()
      daemonPid = $PID
      elapsedMs = [int]$reqSw.ElapsedMilliseconds
    }
  }

  if ($act -eq 'hold_chromium_wake') {
    if ($rootHwnd -eq [IntPtr]::Zero -or -not [GhostPawWin32BgV6]::NeedsChromiumGhostWake($rootHwnd)) {
      Write-Output "GHOST_WAKE_SKIP"
      [Console]::Out.Flush()
      return $null
    }
    $holdMs = if ($null -ne $req.holdTimeoutMs) { [Math]::Max(1000, [Math]::Min(25000, [int]$req.holdTimeoutMs)) } else { 10000 }
    $wakeState = [GhostPawWin32BgV6]::BeginChromiumGhostWake($rootHwnd, $prevFgBeforeAction, $topNormalBeforeAction, 500)
    try {
      Write-Output ("GHOST_WAKE_READY:" + $wakeState.WakeMs)
      [Console]::Out.Flush()
      $readTask = [Console]::In.ReadLineAsync()
      $swHold = [System.Diagnostics.Stopwatch]::StartNew()
      while (-not $readTask.IsCompleted -and $swHold.ElapsedMilliseconds -lt $holdMs) {
        $curD3d = [GhostPawWin32BgV6]::FindIntermediateD3DChild($rootHwnd)
        if ($curD3d -ne [IntPtr]::Zero -and [GhostPawWin32BgV6]::IsWindowVisible($curD3d)) {
          [void][GhostPawWin32BgV6]::ShowWindowAsync($curD3d, 0)
        }
        [void]$readTask.Wait(40)
      }
    } finally {
      [GhostPawWin32BgV6]::EndChromiumGhostWake($wakeState)
    }
    Write-Output "GHOST_WAKE_DONE"
    [Console]::Out.Flush()
    return $null
  }

  if ($act -eq 'restore_no_activate' -or $act -eq 'focus_no_activate') {
    if ($rootHwnd -ne [IntPtr]::Zero) {
      $shouldRestore = [GhostPawWin32BgV6]::IsIconic($rootHwnd) -or ($act -eq 'restore_no_activate' -and [GhostPawWin32BgV6]::IsZoomed($rootHwnd))
      if ($shouldRestore) {
        [void][GhostPawWin32BgV6]::ShowWindowAsync($rootHwnd, 4)
        Start-Sleep -Milliseconds 60
        [GhostPawWin32BgV6]::RestoreForegroundAndZOrder($rootHwnd, $prevFgBeforeAction, $prevAboveBeforeAction, $topNormalBeforeAction)
      }
    }
    return @{
      ok = ($rootHwnd -ne [IntPtr]::Zero)
      method = 'win32-passive-ready-no-zorder-change'
      windowTitle = $winTitle
      hwnd = $rootHwnd.ToInt64()
      rootHwnd = $rootHwnd.ToInt64()
      geometrySig = [GhostPawWin32BgV6]::GetGeometrySig($rootHwnd)
      userIdleMs = $userIdleMs
      isTargetForeground = $isTargetFg
      externalActivityDetected = $extActDetected
      externalActivityDetail = $extActDetail
      inputGapWaitedMs = $inputGapWaitedMs
      daemonPid = $PID
      elapsedMs = [int]$reqSw.ElapsedMilliseconds
    }
  }

  if ($act -eq 'move_window_background') {
    if ($rootHwnd -ne [IntPtr]::Zero) {
      [void][GhostPawWin32BgV6]::SetWindowPos($rootHwnd, [IntPtr]::Zero, $x, $y, 0, 0, 0x0015)
    }
    return @{
      ok = ($rootHwnd -ne [IntPtr]::Zero)
      method = 'win32-move-window-noactivate'
      windowTitle = $winTitle
      hwnd = $rootHwnd.ToInt64()
      rootHwnd = $rootHwnd.ToInt64()
      geometrySig = [GhostPawWin32BgV6]::GetGeometrySig($rootHwnd)
      daemonPid = $PID
      elapsedMs = [int]$reqSw.ElapsedMilliseconds
    }
  }

  if ($act -eq 'resize_window_background') {
    $w = if ($null -ne $req.width) { [int]$req.width } else { 800 }
    $h = if ($null -ne $req.height) { [int]$req.height } else { 600 }
    if ($rootHwnd -ne [IntPtr]::Zero) {
      [void][GhostPawWin32BgV6]::SetWindowPos($rootHwnd, [IntPtr]::Zero, 0, 0, $w, $h, 0x0016)
    }
    return @{
      ok = ($rootHwnd -ne [IntPtr]::Zero)
      method = 'win32-resize-window-noactivate'
      windowTitle = $winTitle
      hwnd = $rootHwnd.ToInt64()
      rootHwnd = $rootHwnd.ToInt64()
      geometrySig = [GhostPawWin32BgV6]::GetGeometrySig($rootHwnd)
      daemonPid = $PID
      elapsedMs = [int]$reqSw.ElapsedMilliseconds
    }
  }

  if ($rootHwnd -eq [IntPtr]::Zero) {
    return @{
      ok = $false
      method = 'win32-target-window-not-found'
      error = "No matching Win32 window found for hwnd=$explicitHwnd app='$appHint' coord=($x,$y)"
      hwnd = 0
      rootHwnd = 0
      daemonPid = $PID
      elapsedMs = [int]$reqSw.ElapsedMilliseconds
    }
  }

  # Hardware-accelerated window capture (WGC D3D11 -> PrintWindow(PW_RENDERFULLCONTENT=2) -> black-frame GhostWake)
  if ($act -eq 'capture_window') {
    $outPath = if ($null -ne $req.outputPath -and -not [string]::IsNullOrWhiteSpace([string]$req.outputPath)) {
      [string]$req.outputPath
    } else {
      Join-Path $env:TEMP ("ghostpaw-cap-" + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + ".png")
    }
    $capTimeout = if ($null -ne $req.captureTimeoutMs) { [int]$req.captureTimeoutMs } else { 1200 }
    $preferWgc = ($req.preferWgc -ne $false)
    $capMethod = ""
    $wgcErr = ""
    $blackDetected = $false
    $didCapGhostWake = $false
    $capWakeMs = 0
    $finalBmp = $null
    $capWakeState = $null

    try {
      if ($preferWgc -and (Ensure-GhostPawWgcLoaded) -and $script:wgcSupported) {
        $tmpErr = ""
        $wgcBmp = [GhostPawWgcCaptureV6]::CaptureWindowToBitmap($rootHwnd, $capTimeout, [ref]$tmpErr)
        $wgcErr = $tmpErr
        if ($null -ne $wgcBmp) {
          if (-not [GhostPawWin32BgV6]::IsMostlyBlackFrame($wgcBmp)) {
            $finalBmp = $wgcBmp
            $capMethod = 'win32-wgc-d3d11-capture'
          } else {
            $blackDetected = $true
            $wgcErr = if ($wgcErr) { $wgcErr + ";black-frame" } else { "wgc-black-frame" }
            $wgcBmp.Dispose()
          }
        }
      } elseif ($preferWgc) {
        $wgcErr = if (-not $script:wgcLoaded) { "wgc-not-loaded" } else { "wgc-not-supported" }
      }

      if ($null -eq $finalBmp) {
        $pwBmp = [GhostPawWin32BgV6]::CaptureWindowViaPrintWindow($rootHwnd)
        if ($null -ne $pwBmp) {
          if (-not [GhostPawWin32BgV6]::IsMostlyBlackFrame($pwBmp)) {
            $finalBmp = $pwBmp
            $capMethod = 'win32-printwindow-renderfullcontent'
          } else {
            $blackDetected = $true
            # If 100%-occluded Chromium/Electron produced a black frame, zero-flicker ghost-wake and recapture!
            if ([GhostPawWin32BgV6]::IsChromiumWindow($rootHwnd) -and [GhostPawWin32BgV6]::NeedsChromiumGhostWake($rootHwnd)) {
              $capWakeState = [GhostPawWin32BgV6]::BeginChromiumGhostWake($rootHwnd, $prevFgBeforeAction, $topNormalBeforeAction, 500)
              $didCapGhostWake = ($null -ne $capWakeState -and $capWakeState.Active)
              if ($didCapGhostWake) {
                $capWakeMs = $capWakeState.WakeMs
                Start-Sleep -Milliseconds 36
                $retryBmp = $null
                if ($preferWgc -and $script:wgcLoaded -and $script:wgcSupported) {
                  $tmpErr2 = ""
                  $retryBmp = [GhostPawWgcCaptureV6]::CaptureWindowToBitmap($rootHwnd, $capTimeout, [ref]$tmpErr2)
                  if ($null -ne $retryBmp -and -not [GhostPawWin32BgV6]::IsMostlyBlackFrame($retryBmp)) {
                    $finalBmp = $retryBmp
                    $capMethod = 'win32-wgc-ghostwake-capture'
                    $blackDetected = $false
                  } elseif ($null -ne $retryBmp) {
                    $retryBmp.Dispose()
                  }
                }
                if ($null -eq $finalBmp) {
                  $retryPw = [GhostPawWin32BgV6]::CaptureWindowViaPrintWindow($rootHwnd)
                  if ($null -ne $retryPw -and -not [GhostPawWin32BgV6]::IsMostlyBlackFrame($retryPw)) {
                    $finalBmp = $retryPw
                    $capMethod = 'win32-printwindow-ghostwake-capture'
                    $blackDetected = $false
                  } elseif ($null -ne $retryPw) {
                    $retryPw.Dispose()
                  }
                }
              }
            }
            if ($null -eq $finalBmp) {
              # Keep the PrintWindow bitmap as last resort rather than failing completely
              $finalBmp = $pwBmp
              $capMethod = 'win32-printwindow-black-fallback'
            } else {
              $pwBmp.Dispose()
            }
          }
        }
      }

      if ($null -ne $finalBmp) {
        $cw = $finalBmp.Width
        $ch = $finalBmp.Height
        [void][GhostPawWin32BgV6]::SaveBitmapAsPng($finalBmp, $outPath)
        return @{
          ok = $true
          method = $capMethod
          windowTitle = $winTitle
          hwnd = $rootHwnd.ToInt64()
          rootHwnd = $rootHwnd.ToInt64()
          width = $cw
          height = $ch
          outputPath = $outPath
          blackFrameDetected = $blackDetected
          ghostWake = $didCapGhostWake
          wakeMs = $capWakeMs
          wgcFallbackReason = $wgcErr
          geometrySig = $geomSig
          userIdleMs = $userIdleMs
          isTargetForeground = $isTargetFg
          externalActivityDetected = $extActDetected
          externalActivityDetail = $extActDetail
          daemonPid = $PID
          elapsedMs = [int]$reqSw.ElapsedMilliseconds
        }
      }

      return @{
        ok = $false
        method = 'win32-capture-window-failed'
        error = "WGC and PrintWindow both failed (wgc=$wgcErr)"
        windowTitle = $winTitle
        hwnd = $rootHwnd.ToInt64()
        rootHwnd = $rootHwnd.ToInt64()
        wgcFallbackReason = $wgcErr
        daemonPid = $PID
        elapsedMs = [int]$reqSw.ElapsedMilliseconds
      }
    } finally {
      if ($null -ne $finalBmp) { $finalBmp.Dispose() }
      if ($null -ne $capWakeState -and $capWakeState.Active) {
        [GhostPawWin32BgV6]::EndChromiumGhostWake($capWakeState)
      }
    }
  }

  $rawKeyPrecheck = if ($act -in @('key', 'hotkey') -and $null -ne $req.key) { ([string]$req.key).Trim().ToLower() } else { "" }
  if ($rawKeyPrecheck -in @('alt+tab', 'alt+shift+tab', 'win+tab', 'meta+tab', 'super+tab')) {
    return @{
      ok = $false
      method = 'win32-bg-os-hotkey-unsupported'
      windowTitle = $winTitle
      hwnd = $rootHwnd.ToInt64()
      rootHwnd = $rootHwnd.ToInt64()
      error = "System-global shell hotkey [$rawKeyPrecheck] cannot switch OS foreground via background HWND passthrough; pass physicalMouse=true only if explicit foreground switch is authorized."
      daemonPid = $PID
      elapsedMs = [int]$reqSw.ElapsedMilliseconds
    }
  }

  $isChromiumRoot = [GhostPawWin32BgV6]::IsChromiumWindow($rootHwnd)
  $ghostWakeState = $null
  $didGhostWake = $false
  $wakeMsVal = 0
  $actionOk = $true
  $actionErr = ""
  $uiaDone = $false
  $uiaMethod = ""
  $elName = $reqName
  $elRole = $reqRole
  $elAutoId = $reqAutoId
  $targetHwnd = $rootHwnd
  $targetClass = [GhostPawWin32BgV6]::GetClass($rootHwnd)
  $cpt = New-Object GhostPawWin32BgV6+POINT
  $cpt.X = $x
  $cpt.Y = $y

  try {
    if ($isChromiumRoot -and $act -in @('click', 'left_click', 'double_click', 'triple_click', 'right_click', 'toggle', 'check', 'uncheck', 'type', 'set_value', 'clear', 'scroll', 'key', 'hotkey', 'key_down', 'key_up', 'mouse_down', 'mouse_up')) {
      if ([GhostPawWin32BgV6]::NeedsChromiumGhostWake($rootHwnd)) {
        $ghostWakeState = [GhostPawWin32BgV6]::BeginChromiumGhostWake($rootHwnd, $prevFgBeforeAction, $topNormalBeforeAction, 480)
        $didGhostWake = ($null -ne $ghostWakeState -and $ghostWakeState.Active)
        if ($didGhostWake) { $wakeMsVal = $ghostWakeState.WakeMs }
      }
    }

    $targetHwnd = [GhostPawWin32BgV6]::ResolveDeepestChild($rootHwnd, $x, $y, $hasCoord)
    if ($targetHwnd -eq [IntPtr]::Zero) { $targetHwnd = $rootHwnd }
    $targetClass = [GhostPawWin32BgV6]::GetClass($targetHwnd)
    $isEditHwnd = [GhostPawWin32BgV6]::IsEditClass($targetClass)

    $cpt.X = $x
    $cpt.Y = $y
    [void][GhostPawWin32BgV6]::ScreenToClient($targetHwnd, [ref]$cpt)
    $lParam = [GhostPawWin32BgV6]::PackLParam($cpt.X, $cpt.Y)

    # Hold/release primitives (native LIFO tracked)
    if ($act -eq 'key_down') {
      $keyTarget = if ($coreHwnd -ne [IntPtr]::Zero) { $coreHwnd } else { $targetHwnd }
      $actionOk = [GhostPawWin32BgV6]::PostHeldKeyDown($keyTarget, $rootHwnd, [string]$req.key)
      $uiaDone = $true
      $uiaMethod = "win32-hwnd-passthrough-keydown-held"
      if (-not $actionOk) { $actionErr = "Unsupported key for key_down: " + [string]$req.key }
    } elseif ($act -eq 'key_up') {
      $keyTarget = if ($coreHwnd -ne [IntPtr]::Zero) { $coreHwnd } else { $targetHwnd }
      $actionOk = [GhostPawWin32BgV6]::PostHeldKeyUp($keyTarget, [string]$req.key)
      $uiaDone = $true
      $uiaMethod = "win32-hwnd-passthrough-keyup"
      if (-not $actionOk) { $actionErr = "Unsupported key for key_up: " + [string]$req.key }
    } elseif ($act -eq 'mouse_down') {
      $btn = if ($null -ne $req.mouseButton) { [string]$req.mouseButton } else { "left" }
      $actionOk = [GhostPawWin32BgV6]::PostHeldMouseDown($targetHwnd, $rootHwnd, $btn, $cpt.X, $cpt.Y)
      $uiaDone = $true
      $uiaMethod = "win32-hwnd-passthrough-mousedown-" + $btn
    } elseif ($act -eq 'mouse_up') {
      $btn = if ($null -ne $req.mouseButton) { [string]$req.mouseButton } else { "left" }
      $actionOk = [GhostPawWin32BgV6]::PostHeldMouseUp($targetHwnd, $btn, $cpt.X, $cpt.Y)
      $uiaDone = $true
      $uiaMethod = "win32-hwnd-passthrough-mouseup-" + $btn
    }

    # Fast path 1: UWP Calculator CoreWindow key passthrough
    $clickHoldMs = if ($null -ne $req.holdMs) { [Math]::Max(0, [Math]::Min(10000, [int]$req.holdMs)) } else { 0 }
    if (-not $uiaDone -and $clickHoldMs -le 0 -and $coreHwnd -ne [IntPtr]::Zero -and $act -in @('click', 'left_click', 'clear')) {
      $fastCalcKeys = if ($act -eq 'clear') {
        [int[]]@(0xBB, 0x30, 0x6A, 0x30, 0xBB)
      } else {
        [GhostPawWin32BgV6]::TryGetCalcKeySequence($reqAutoId, $reqName)
      }
      if ($null -ne $fastCalcKeys -and $fastCalcKeys.Length -gt 0) {
        if ([GhostPawWin32BgV6]::SendCalcKeysToCoreWindow($coreHwnd, $fastCalcKeys)) {
          $uiaDone = $true
          $uiaMethod = "win32-uwp-corewindow-key-passthrough"
        }
      }
    }

    # Fast path 2: Edit / RichEditD2DPT background EM_SETSEL + EM_REPLACESEL
    if (-not $uiaDone -and $isEditHwnd -and ($act -eq 'type' -or $act -eq 'set_value' -or $act -eq 'clear')) {
      $clearAll = ($act -eq 'set_value' -or $act -eq 'clear' -or $req.clearFirst -eq $true)
      $txtToWrite = if ($act -eq 'clear') { "" } else { [string]$req.text }
      if ($req.pressEnter -eq $true -and $act -ne 'clear') {
        $txtToWrite = $txtToWrite + "\`r\`n"
      }
      if ([GhostPawWin32BgV6]::ReplaceEditText($targetHwnd, $txtToWrite, $clearAll)) {
        $uiaDone = $true
        $uiaMethod = if ($clearAll) { "win32-richedit-em-replacesel-set" } else { "win32-richedit-em-replacesel-append" }
        $elRole = $targetClass
      }
    }

    # Layer 1: Target-HWND scoped UIA engine (skipped for Chromium ghost-wake / explicit coord / holdMs)
    $rwhCheck = if ($isChromiumRoot) { [GhostPawWin32BgV6]::FindChromiumRenderWidgetHost($rootHwnd) } else { [IntPtr]::Zero }
    $skipChromiumUia = $isChromiumRoot -and (
      $didGhostWake -or
      ($hasCoord -and [string]::IsNullOrWhiteSpace($reqName) -and [string]::IsNullOrWhiteSpace($reqAutoId)) -or
      ($rwhCheck -ne [IntPtr]::Zero -and -not [GhostPawWin32BgV6]::IsWindowVisible($rwhCheck))
    )

    if (-not $uiaDone -and -not $skipChromiumUia -and $clickHoldMs -le 0 -and $rootHwnd -ne [IntPtr]::Zero -and $act -in @('click', 'left_click', 'toggle', 'check', 'uncheck', 'set_value', 'type', 'clear')) {
      try {
        $searchRoots = New-Object System.Collections.Generic.List[System.Windows.Automation.AutomationElement]
        $rEl = [System.Windows.Automation.AutomationElement]::FromHandle($rootHwnd)
        if ($null -ne $rEl) { $searchRoots.Add($rEl) }
        if ($coreHwnd -ne [IntPtr]::Zero -and $coreHwnd -ne $rootHwnd) {
          $cEl = [System.Windows.Automation.AutomationElement]::FromHandle($coreHwnd)
          if ($null -ne $cEl) { $searchRoots.Add($cEl) }
        }

        $bestEl = $null
        $bestElScore = [double]::NegativeInfinity

        foreach ($sRoot in $searchRoots) {
          $descendants = $sRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Automation]::ControlViewCondition)
          if ($null -eq $descendants) { continue }
          for ($idx = 0; $idx -lt $descendants.Count; $idx++) {
            $cand = $descendants[$idx]
            try {
              $rect = $cand.Current.BoundingRectangle
              if ($rect.IsEmpty -or [double]::IsInfinity($rect.Width) -or $rect.Width -le 0 -or $rect.Height -le 0) { continue }
              $cName = [string]$cand.Current.Name
              $cAutoId = [string]$cand.Current.AutomationId
              $cType = ([string]$cand.Current.ControlType.ProgrammaticName) -replace '^ControlType\\.', ''
              $cTypeLower = $cType.ToLowerInvariant()

              $ptInside = $hasCoord -and ($x -ge ($rect.Left - 6) -and $x -le ($rect.Right + 6) -and $y -ge ($rect.Top - 6) -and $y -le ($rect.Bottom + 6))
              $autoIdExact = (-not [string]::IsNullOrWhiteSpace($reqAutoId) -and [string]::Equals($cAutoId, $reqAutoId, [System.StringComparison]::OrdinalIgnoreCase))
              $nameExact = (-not [string]::IsNullOrWhiteSpace($reqName) -and [string]::Equals($cName, $reqName, [System.StringComparison]::OrdinalIgnoreCase))
              $nameSub = (-not [string]::IsNullOrWhiteSpace($reqName) -and -not [string]::IsNullOrWhiteSpace($cName) -and $cName.IndexOf($reqName, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
              if (-not $ptInside -and -not $autoIdExact -and -not $nameExact -and -not $nameSub) { continue }

              $hasPat = $false
              $tmpPat = $null
              if ($act -in @('click', 'left_click', 'toggle', 'check', 'uncheck')) {
                if ($cand.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$tmpPat) -or
                    $cand.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tmpPat) -or
                    $cand.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$tmpPat) -or
                    $cand.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$tmpPat)) {
                  $hasPat = $true
                }
              } elseif ($act -in @('set_value', 'type', 'clear')) {
                if ($cand.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$tmpPat)) {
                  $hasPat = $true
                }
              }
              if (-not $hasPat) { continue }

              $area = [Math]::Min(250000.0, ($rect.Width * $rect.Height))
              $cx = $rect.Left + ($rect.Width / 2.0)
              $cy = $rect.Top + ($rect.Height / 2.0)
              $dist = if ($hasCoord) { [Math]::Sqrt([Math]::Pow($x - $cx, 2) + [Math]::Pow($y - $cy, 2)) } else { 0.0 }

              $score = 500000.0 - $area - ($dist * 120.0)
              if ($autoIdExact) { $score += 1500000.0 }
              if ($ptInside) { $score += 600000.0 }
              if ($nameExact) { $score += 800000.0 }
              elseif ($nameSub) { $score += 350000.0 }
              if (-not [string]::IsNullOrWhiteSpace($reqRole) -and $cTypeLower.IndexOf($reqRole) -ge 0) {
                $score += 200000.0
              }

              if ($score -gt $bestElScore) {
                $bestElScore = $score
                $bestEl = $cand
              }
            } catch {}
          }
        }

        if ($null -ne $bestEl) {
          $elName = [string]$bestEl.Current.Name
          $elAutoId = [string]$bestEl.Current.AutomationId
          $elRole = [string]$bestEl.Current.ControlType.ProgrammaticName

          if ($coreHwnd -ne [IntPtr]::Zero -and $act -in @('click', 'left_click')) {
            $calcKeys = [GhostPawWin32BgV6]::TryGetCalcKeySequence($elAutoId, $elName)
            if ($null -ne $calcKeys -and $calcKeys.Length -gt 0) {
              if ([GhostPawWin32BgV6]::SendCalcKeysToCoreWindow($coreHwnd, $calcKeys)) {
                $uiaDone = $true
                $uiaMethod = "win32-uwp-corewindow-key-passthrough"
              }
            }
          }

          if (-not $uiaDone) {
            if ($act -in @('click', 'left_click', 'toggle', 'check', 'uncheck')) {
              $pat = $null
              if ($act -in @('toggle', 'check', 'uncheck') -and $bestEl.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pat)) {
                $pat.Toggle()
                [GhostPawWin32BgV6]::RestoreForegroundAndZOrder($rootHwnd, $prevFgBeforeAction, $prevAboveBeforeAction, $topNormalBeforeAction)
                $uiaDone = $true
                $uiaMethod = "uia-scoped-toggle-passthrough"
              } elseif ($bestEl.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
                $pat.Invoke()
                [GhostPawWin32BgV6]::RestoreForegroundAndZOrder($rootHwnd, $prevFgBeforeAction, $prevAboveBeforeAction, $topNormalBeforeAction)
                $uiaDone = $true
                $uiaMethod = "uia-scoped-invoke-passthrough"
              } elseif ($bestEl.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pat)) {
                $pat.Toggle()
                [GhostPawWin32BgV6]::RestoreForegroundAndZOrder($rootHwnd, $prevFgBeforeAction, $prevAboveBeforeAction, $topNormalBeforeAction)
                $uiaDone = $true
                $uiaMethod = "uia-scoped-toggle-passthrough"
              } elseif ($bestEl.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pat)) {
                $pat.Select()
                [GhostPawWin32BgV6]::RestoreForegroundAndZOrder($rootHwnd, $prevFgBeforeAction, $prevAboveBeforeAction, $topNormalBeforeAction)
                $uiaDone = $true
                $uiaMethod = "uia-scoped-select-passthrough"
              } elseif ($bestEl.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pat)) {
                $pat.Expand()
                [GhostPawWin32BgV6]::RestoreForegroundAndZOrder($rootHwnd, $prevFgBeforeAction, $prevAboveBeforeAction, $topNormalBeforeAction)
                $uiaDone = $true
                $uiaMethod = "uia-scoped-expand-passthrough"
              }
            } elseif ($act -in @('set_value', 'type', 'clear')) {
              $valPat = $null
              if ($bestEl.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valPat) -and -not $valPat.Current.IsReadOnly) {
                $txt = if ($act -eq 'clear') { "" } else { [string]$req.text }
                if ($req.clearFirst -eq $false -and $act -eq 'type' -and -not [string]::IsNullOrEmpty($valPat.Current.Value)) {
                  $txt = $valPat.Current.Value + $txt
                }
                $valPat.SetValue($txt)
                [GhostPawWin32BgV6]::RestoreForegroundAndZOrder($rootHwnd, $prevFgBeforeAction, $prevAboveBeforeAction, $topNormalBeforeAction)
                $uiaDone = $true
                $uiaMethod = "uia-scoped-value-passthrough"
              }
            }
          }
        }
      } catch {}
    }

    # Layer 2: Deepest interactive child HWND PostMessageW passthrough (0 foreground steals)
    if (-not $uiaDone) {
      switch ($act) {
        { $_ -in @('click', 'left_click', 'toggle', 'check', 'uncheck') } {
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0200, [IntPtr]::Zero, $lParam)
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0201, [IntPtr]1, $lParam)
          Start-Sleep -Milliseconds $(if ($clickHoldMs -gt 0) { $clickHoldMs } else { 18 })
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0202, [IntPtr]::Zero, $lParam)
          $uiaMethod = if ($clickHoldMs -gt 0) { "win32-hwnd-passthrough-lclick-hold" } else { "win32-hwnd-passthrough-lclick" }
        }
        'double_click' {
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0200, [IntPtr]::Zero, $lParam)
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0201, [IntPtr]1, $lParam)
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0202, [IntPtr]::Zero, $lParam)
          Start-Sleep -Milliseconds 20
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0203, [IntPtr]1, $lParam)
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0202, [IntPtr]::Zero, $lParam)
          $uiaMethod = "win32-hwnd-passthrough-dblclick"
        }
        'triple_click' {
          for ($i = 0; $i -lt 3; $i++) {
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0201, [IntPtr]1, $lParam)
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0202, [IntPtr]::Zero, $lParam)
            Start-Sleep -Milliseconds 16
          }
          $uiaMethod = "win32-hwnd-passthrough-tripleclick"
        }
        'right_click' {
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0200, [IntPtr]::Zero, $lParam)
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0204, [IntPtr]2, $lParam)
          Start-Sleep -Milliseconds $(if ($clickHoldMs -gt 0) { $clickHoldMs } else { 18 })
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0205, [IntPtr]::Zero, $lParam)
          $uiaMethod = if ($clickHoldMs -gt 0) { "win32-hwnd-passthrough-rclick-hold" } else { "win32-hwnd-passthrough-rclick" }
        }
        { $_ -in @('type', 'set_value', 'clear') } {
          if ($hasCoord) {
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0200, [IntPtr]::Zero, $lParam)
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0201, [IntPtr]1, $lParam)
            Start-Sleep -Milliseconds 14
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0202, [IntPtr]::Zero, $lParam)
            Start-Sleep -Milliseconds 16
          }
          if ($req.clearFirst -eq $true -or $act -eq 'set_value' -or $act -eq 'clear') {
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x00B1, [IntPtr]::Zero, [IntPtr](-1))
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0303, [IntPtr]::Zero, [IntPtr]::Zero)
          }
          $txt = if ($act -eq 'clear') { "" } else { [string]$req.text }
          foreach ($ch in $txt.ToCharArray()) {
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0102, [IntPtr][int][char]$ch, [IntPtr]::Zero)
          }
          if ($req.pressEnter -eq $true -and $act -ne 'clear') {
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0100, [IntPtr]0x0D, [IntPtr]::Zero)
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0101, [IntPtr]0x0D, [IntPtr]::Zero)
          }
          $uiaMethod = "win32-hwnd-passthrough-wmchar"
        }
        'scroll' {
          $amt = if ($null -ne $req.amount) { [int]$req.amount } else { 3 }
          $dir = if ($null -ne $req.direction) { [string]$req.direction } else { "down" }
          $delta = if ($dir -eq 'up' -or $dir -eq 'left') { 120 * $amt } else { -120 * $amt }
          $wParam = [IntPtr](($delta -shl 16) -band 0xFFFF0000)
          $screenLParam = [GhostPawWin32BgV6]::PackLParam($x, $y)
          [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x020A, $wParam, $screenLParam)
          $uiaMethod = "win32-hwnd-passthrough-wheel"
        }
        { $_ -in @('key', 'hotkey') } {
          $rawCombo = ([string]$req.key).Trim().ToLower()
          if ($rawCombo -in @('alt+tab', 'alt+shift+tab', 'win+tab', 'meta+tab', 'super+tab')) {
            $actionOk = $false
            $uiaMethod = "win32-bg-os-hotkey-unsupported"
            $actionErr = "System-global shell hotkey [$rawCombo] cannot switch OS foreground via background HWND passthrough; pass physicalMouse=true only if explicit foreground switch is authorized."
            break
          }
          if ($coreHwnd -ne [IntPtr]::Zero) {
            $calcKeySeq = [GhostPawWin32BgV6]::TryGetCalcKeySequence("", $rawCombo)
            if ($null -ne $calcKeySeq -and $calcKeySeq.Length -gt 0) {
              [void][GhostPawWin32BgV6]::SendCalcKeysToCoreWindow($coreHwnd, $calcKeySeq)
              $uiaMethod = "win32-uwp-corewindow-key-passthrough"
              break
            }
          }
          if ($rawCombo -eq 'ctrl+a' -or $rawCombo -eq 'control+a' -or $rawCombo -eq 'cmd+a') {
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x00B1, [IntPtr]::Zero, [IntPtr](-1))
            $uiaMethod = "win32-hwnd-passthrough-em-setsel-all"
          } elseif ($rawCombo -eq 'ctrl+c' -or $rawCombo -eq 'control+c' -or $rawCombo -eq 'cmd+c') {
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0301, [IntPtr]::Zero, [IntPtr]::Zero)
            $uiaMethod = "win32-hwnd-passthrough-wm-copy"
          } elseif ($rawCombo -eq 'ctrl+v' -or $rawCombo -eq 'control+v' -or $rawCombo -eq 'cmd+v') {
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0302, [IntPtr]::Zero, [IntPtr]::Zero)
            $uiaMethod = "win32-hwnd-passthrough-wm-paste"
          } elseif ($rawCombo -eq 'ctrl+x' -or $rawCombo -eq 'control+x' -or $rawCombo -eq 'cmd+x') {
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0300, [IntPtr]::Zero, [IntPtr]::Zero)
            $uiaMethod = "win32-hwnd-passthrough-wm-cut"
          } elseif ($rawCombo -eq 'ctrl+z' -or $rawCombo -eq 'control+z' -or $rawCombo -eq 'cmd+z') {
            [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0304, [IntPtr]::Zero, [IntPtr]::Zero)
            $uiaMethod = "win32-hwnd-passthrough-wm-undo"
          } elseif ($isEditHwnd -and ($rawCombo -eq 'enter' -or $rawCombo -eq 'return')) {
            [void][GhostPawWin32BgV6]::ReplaceEditText($targetHwnd, "\`r\`n", $false)
            $uiaMethod = "win32-richedit-em-replacesel-newline"
          } else {
            $parts = $rawCombo -split '\\+'
            $k = $parts[$parts.Length - 1].Trim()
            $modVks = New-Object System.Collections.Generic.List[int]
            for ($mi = 0; $mi -lt $parts.Length - 1; $mi++) {
              $mvk = [GhostPawWin32BgV6]::ResolveVirtualKey($parts[$mi].Trim())
              if ($mvk -gt 0) { $modVks.Add($mvk) }
            }
            $vk = [GhostPawWin32BgV6]::ResolveVirtualKey($k)
            if ($vk -gt 0) {
              $keyTarget = if ($coreHwnd -ne [IntPtr]::Zero) { $coreHwnd } else { $targetHwnd }
              foreach ($mvk in $modVks) {
                [void][GhostPawWin32BgV6]::PostMessageW($keyTarget, 0x0100, [IntPtr]$mvk, [IntPtr]1)
              }
              [void][GhostPawWin32BgV6]::PostMessageW($keyTarget, 0x0100, [IntPtr]$vk, [IntPtr]1)
              if ($coreHwnd -eq [IntPtr]::Zero) {
                [void][GhostPawWin32BgV6]::PostMessageW($keyTarget, 0x0101, [IntPtr]$vk, [IntPtr]::Zero)
              }
              for ($mi = $modVks.Count - 1; $mi -ge 0; $mi--) {
                [void][GhostPawWin32BgV6]::PostMessageW($keyTarget, 0x0101, [IntPtr]$modVks[$mi], [IntPtr]::Zero)
              }
            }
            $uiaMethod = "win32-hwnd-passthrough-key"
          }
        }
      }
    } elseif (($act -eq 'set_value' -or $act -eq 'type') -and $req.pressEnter -eq $true -and -not $isEditHwnd) {
      [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0100, [IntPtr]0x0D, [IntPtr]::Zero)
      [void][GhostPawWin32BgV6]::PostMessageW($targetHwnd, 0x0101, [IntPtr]0x0D, [IntPtr]::Zero)
    }

    if ($didGhostWake) {
      Start-Sleep -Milliseconds 48
    }
  } finally {
    if ($null -ne $ghostWakeState -and $ghostWakeState.Active) {
      [GhostPawWin32BgV6]::EndChromiumGhostWake($ghostWakeState)
    } else {
      [GhostPawWin32BgV6]::RestoreForegroundAndZOrder($rootHwnd, $prevFgBeforeAction, $prevAboveBeforeAction, $topNormalBeforeAction)
    }
  }

  return @{
    ok = ($actionOk -and ($targetHwnd -ne [IntPtr]::Zero -or $uiaDone))
    method = $uiaMethod
    windowTitle = $winTitle
    elementName = $elName
    elementRole = $elRole
    automationId = $elAutoId
    hwnd = $targetHwnd.ToInt64()
    rootHwnd = $rootHwnd.ToInt64()
    targetClass = $targetClass
    ghostWake = $didGhostWake
    wakeMs = $wakeMsVal
    clientX = $cpt.X
    clientY = $cpt.Y
    heldCount = [GhostPawWin32BgV6]::GetHeldCount()
    inputGapWaitedMs = $inputGapWaitedMs
    geometrySig = $geomSig
    userIdleMs = $userIdleMs
    isTargetForeground = $isTargetFg
    externalActivityDetected = $extActDetected
    externalActivityDetail = $extActDetail
    daemonPid = $PID
    elapsedMs = [int]$reqSw.ElapsedMilliseconds
    error = $actionErr
  }
}

if ($Mode -eq 'daemon') {
  $jobOk = [GhostPawWin32BgV6]::AttachKillOnCloseJobObject()
  if ($ParentPid -gt 0) {
    [GhostPawWin32BgV6]::StartParentWatchdog($ParentPid)
  }
  $null = Ensure-GhostPawWgcLoaded
  Write-Output (ConvertTo-Json -Compress @{
    __ready = $true
    version = "${version}"
    pid = $PID
    jobAttached = $jobOk
    wgcLoaded = $script:wgcLoaded
    wgcSupported = $script:wgcSupported
  })
  [Console]::Out.Flush()

  try {
    while ($true) {
      $line = [Console]::In.ReadLine()
      if ($null -eq $line) { break }
      $trimmed = $line.Trim()
      if ([string]::IsNullOrEmpty($trimmed)) { continue }
      if ($trimmed -eq '__SHUTDOWN__') { break }
      $reqId = ""
      try {
        $envelope = $trimmed | ConvertFrom-Json
        $reqId = if ($null -ne $envelope.id) { [string]$envelope.id } else { "" }
        $reqObj = if ($null -ne $envelope.req) { $envelope.req } else { $envelope }
        $resObj = Invoke-GhostPawBgRequest $reqObj
        if ($null -ne $resObj) {
          Write-Output (ConvertTo-Json -Compress -Depth 6 @{ id = $reqId; result = $resObj })
          [Console]::Out.Flush()
        }
      } catch {
        $errMsg = $_.Exception.Message
        Write-Output (ConvertTo-Json -Compress @{
          id = $reqId
          result = @{
            ok = $false
            method = 'win32-bg-daemon-request-error'
            error = $errMsg
            daemonPid = $PID
          }
        })
        [Console]::Out.Flush()
      }
    }
  } finally {
    [void][GhostPawWin32BgV6]::ReleaseAllHeldInputs(0)
  }
  exit 0
}

# One-shot mode (synchronous fallback & hold_chromium_wake)
$reqJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($PayloadB64))
$req = $reqJson | ConvertFrom-Json
$oneShotRes = Invoke-GhostPawBgRequest $req
if ($null -ne $oneShotRes) {
  Write-Output (ConvertTo-Json -Compress -Depth 6 $oneShotRes)
  [Console]::Out.Flush()
}
`
}

let ensuredScriptVersion = ''
let ensuredScriptPath = ''
let ensuredDllPath = ''
let ensuredWgcDllPath = ''

export function ensureWin32BgV6Assets(rootDir: string): {
  readonly scriptPath: string
  readonly dllPath: string
  readonly wgcDllPath: string
} {
  const safeVer = WIN32_BG_SCRIPT_VERSION.replace(/[^a-zA-Z0-9]/g, '_')
  const scriptPath = join(rootDir, `win32-bg-${WIN32_BG_SCRIPT_VERSION}.ps1`)
  const dllPath = join(rootDir, `GhostPawWin32Bg_${safeVer}.dll`)
  const wgcDllPath = join(rootDir, `GhostPawWin32Bg_${safeVer}_wgc.dll`)
  if (
    ensuredScriptVersion !== WIN32_BG_SCRIPT_VERSION ||
    ensuredScriptPath !== scriptPath ||
    !existsSync(scriptPath)
  ) {
    const psScript = buildWin32BgV6Script(WIN32_BG_SCRIPT_VERSION)
    if (!existsSync(scriptPath) || readFileSync(scriptPath, 'utf8') !== psScript) {
      writeFileSync(scriptPath, psScript, 'utf8')
    }
    ensuredScriptVersion = WIN32_BG_SCRIPT_VERSION
    ensuredScriptPath = scriptPath
    ensuredDllPath = dllPath
    ensuredWgcDllPath = wgcDllPath
  }
  return {
    scriptPath: ensuredScriptPath || scriptPath,
    dllPath: ensuredDllPath || dllPath,
    wgcDllPath: ensuredWgcDllPath || wgcDllPath,
  }
}

export function normalizeWin32BgOptions(
  options: WindowsBackgroundPointActionOptions,
): WindowsBackgroundPointActionOptions {
  return {
    ...options,
    hasExplicitCoord:
      options.hasExplicitCoord ??
      (typeof options.x === 'number' &&
        Number.isFinite(options.x) &&
        typeof options.y === 'number' &&
        Number.isFinite(options.y)),
  }
}

export function parseWin32BgOutput(
  stdoutRaw: string,
  stderrRaw: string,
  exitStatus: number | null,
): WindowsBackgroundPointActionResult {
  const stdout = (stdoutRaw || '').trim()
  const lastLine = stdout
    .split(/\r?\n/)
    .reverse()
    .find(line => line.trim().startsWith('{'))
  if (lastLine) {
    const parsed = JSON.parse(lastLine) as Omit<WindowsBackgroundPointActionResult, 'detail'> & {
      detail?: string
    }
    const detail =
      parsed.detail ||
      [parsed.method, parsed.elementName || parsed.automationId, parsed.windowTitle, parsed.error]
        .filter(Boolean)
        .join(' · ') ||
      parsed.method
    return {
      ...parsed,
      detail,
    }
  }
  const errText = (stderrRaw || '').trim() || stdout || `exit=${exitStatus}`
  return {
    ok: false,
    method: 'powershell-parse-failed',
    detail: errText,
    error: errText,
  }
}

function finalizeResultDetail(
  parsed: Omit<WindowsBackgroundPointActionResult, 'detail'> & { detail?: string },
): WindowsBackgroundPointActionResult {
  const detail =
    parsed.detail ||
    [parsed.method, parsed.elementName || parsed.automationId, parsed.windowTitle, parsed.error]
      .filter(Boolean)
      .join(' · ') ||
    parsed.method
  return {
    ...parsed,
    detail,
  }
}

interface PendingDaemonRequest {
  readonly id: string
  readonly resolve: (res: WindowsBackgroundPointActionResult) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/**
 * Persistent Windows JSONL background worker client.
 * Keeps a single `powershell.exe` + compiled `GhostPawWin32BgV6` DLL hot across calls,
 * auto-recovers from crashes/timeouts, and unrefs when idle so short-lived CLI processes exit cleanly.
 */
export class Win32BgDaemon {
  private child: ChildProcess | null = null
  private readyPromise: Promise<boolean> | null = null
  private isReady = false
  private lineBuffer = ''
  private stderrTail = ''
  private seq = 0
  private readonly pending = new Map<string, PendingDaemonRequest>()
  private queue: Promise<void> = Promise.resolve()
  private daemonPid: number | undefined
  private wgcSupported = false

  constructor(private readonly resolveRootDir: () => string) {}

  get status(): {
    readonly alive: boolean
    readonly ready: boolean
    readonly pid?: number
    readonly wgcSupported: boolean
  } {
    return {
      alive: Boolean(this.child && !this.child.killed && this.child.exitCode === null),
      ready: this.isReady,
      pid: this.daemonPid,
      wgcSupported: this.wgcSupported,
    }
  }

  private setChildReferenced(referenced: boolean): void {
    if (!this.child) return
    try {
      if (referenced) {
        this.child.ref()
      } else {
        this.child.unref()
      }
    } catch {}
  }

  private failAllPending(reason: string): void {
    for (const [id, item] of this.pending.entries()) {
      clearTimeout(item.timer)
      this.pending.delete(id)
      item.resolve({
        ok: false,
        method: 'win32-bg-daemon-disconnected',
        detail: reason,
        error: reason,
      })
    }
    this.setChildReferenced(false)
  }

  private async ensureStarted(): Promise<boolean> {
    if (process.platform !== 'win32') return false
    if (this.child && !this.child.killed && this.child.exitCode === null && this.isReady) {
      return true
    }
    if (this.readyPromise) {
      return this.readyPromise
    }

    this.readyPromise = new Promise<boolean>(resolveReady => {
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(startupTimer)
        this.readyPromise = null
        resolveReady(ok)
      }

      const { scriptPath, dllPath, wgcDllPath } = ensureWin32BgV6Assets(this.resolveRootDir())
      this.lineBuffer = ''
      this.stderrTail = ''
      this.isReady = false

      const child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          scriptPath,
          '-Mode',
          'daemon',
          '-ParentPid',
          String(process.pid),
          '-DllCachePath',
          dllPath,
          '-WgcDllCachePath',
          wgcDllPath,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )

      this.child = child
      this.daemonPid = child.pid

      const startupTimer = setTimeout(() => {
        this.killNow('win32-bg-daemon startup timeout after 18000ms')
        finish(false)
      }, 18000)

      child.stderr?.on('data', (chunk: Buffer) => {
        this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-2000)
      })

      child.stdout?.on('data', (chunk: Buffer) => {
        this.lineBuffer += chunk.toString('utf8')
        let nl = this.lineBuffer.indexOf('\n')
        while (nl >= 0) {
          const rawLine = this.lineBuffer.slice(0, nl).trim()
          this.lineBuffer = this.lineBuffer.slice(nl + 1)
          nl = this.lineBuffer.indexOf('\n')
          if (!rawLine || !rawLine.startsWith('{')) continue
          try {
            const msg = JSON.parse(rawLine) as {
              __ready?: boolean
              pid?: number
              wgcSupported?: boolean
              id?: string
              result?: Omit<WindowsBackgroundPointActionResult, 'detail'> & { detail?: string }
            }
            if (msg.__ready) {
              this.isReady = true
              this.daemonPid = typeof msg.pid === 'number' ? msg.pid : child.pid
              this.wgcSupported = Boolean(msg.wgcSupported)
              if (this.pending.size === 0) this.setChildReferenced(false)
              finish(true)
              continue
            }
            if (msg.id && this.pending.has(msg.id) && msg.result) {
              const entry = this.pending.get(msg.id)!
              this.pending.delete(msg.id)
              clearTimeout(entry.timer)
              if (this.pending.size === 0) this.setChildReferenced(false)
              entry.resolve(finalizeResultDetail(msg.result))
            }
          } catch {}
        }
      })

      child.on('error', err => {
        const msg = err instanceof Error ? err.message : String(err)
        if (this.child === child) {
          this.child = null
          this.isReady = false
        }
        this.failAllPending(`daemon error: ${msg}`)
        finish(false)
      })

      child.on('close', code => {
        if (this.child === child) {
          this.child = null
          this.isReady = false
        }
        const detail = this.stderrTail.trim() || `daemon exited with code ${code}`
        this.failAllPending(detail)
        finish(false)
      })
    })

    return this.readyPromise
  }

  /**
   * Dispatch a background action through the warm persistent Win32 daemon.
   * Serializes requests in FIFO order to preserve thread-safe Win32 state & Z-order invariants.
   */
  async send(
    options: WindowsBackgroundPointActionOptions,
    timeoutMs?: number,
  ): Promise<WindowsBackgroundPointActionResult> {
    if (process.platform !== 'win32') {
      return {
        ok: false,
        method: 'unsupported-os',
        detail: 'Win32BgDaemon is only supported on win32',
        error: 'unsupported-os',
      }
    }

    const normalized = normalizeWin32BgOptions(options)
    const effectiveTimeout =
      timeoutMs ??
      (normalized.action === 'launch_background'
        ? 25000
        : normalized.action === 'capture_window'
          ? 12000
          : 15000)

    let releaseTurn!: () => void
    const prevTurn = this.queue
    this.queue = new Promise<void>(r => {
      releaseTurn = r
    })
    await prevTurn

    try {
      const started = await this.ensureStarted()
      if (!started || !this.child || !this.child.stdin || this.child.stdin.destroyed) {
        // Automatic fallback to one-shot spawn if daemon failed to boot
        return await executeWin32BgOneShotAsync(this.resolveRootDir(), normalized, effectiveTimeout)
      }

      this.seq += 1
      const reqId = `r${this.seq}`
      this.setChildReferenced(true)

      return await new Promise<WindowsBackgroundPointActionResult>(resolve => {
        const timer = setTimeout(() => {
          if (this.pending.has(reqId)) {
            this.pending.delete(reqId)
            // Wedged daemon: recycle so the next request gets a clean worker
            this.killNow(`win32-bg-daemon request ${reqId} timed out after ${effectiveTimeout}ms`)
            resolve({
              ok: false,
              method: 'win32-bg-daemon-timeout',
              detail: `background daemon timed out after ${effectiveTimeout}ms`,
              error: 'timeout',
            })
          }
        }, effectiveTimeout)

        this.pending.set(reqId, { id: reqId, resolve, timer })
        try {
          const payloadLine = JSON.stringify({ id: reqId, req: normalized }) + '\n'
          this.child!.stdin!.write(payloadLine, 'utf8')
        } catch (err) {
          this.pending.delete(reqId)
          clearTimeout(timer)
          if (this.pending.size === 0) this.setChildReferenced(false)
          const errText = err instanceof Error ? err.message : String(err)
          this.killNow(errText)
          resolve({
            ok: false,
            method: 'win32-bg-daemon-write-error',
            detail: errText,
            error: errText,
          })
        }
      })
    } finally {
      releaseTurn()
    }
  }

  private killNow(reason: string): void {
    const c = this.child
    this.child = null
    this.isReady = false
    this.daemonPid = undefined
    if (c && !c.killed) {
      try {
        c.kill('SIGKILL')
      } catch {}
    }
    this.failAllPending(reason)
  }

  shutdown(): void {
    const c = this.child
    this.child = null
    this.isReady = false
    this.daemonPid = undefined
    if (c && !c.killed) {
      try {
        c.stdin?.write('__SHUTDOWN__\n')
        c.stdin?.end()
      } catch {}
      setTimeout(() => {
        try {
          if (c.exitCode === null) c.kill('SIGKILL')
        } catch {}
      }, 400).unref()
    }
    this.failAllPending('daemon shutdown')
  }
}

export function executeWin32BgOneShotSync(
  rootDir: string,
  options: WindowsBackgroundPointActionOptions,
  timeoutMs = 12000,
): WindowsBackgroundPointActionResult {
  const normalized = normalizeWin32BgOptions(options)
  const payloadB64 = Buffer.from(JSON.stringify(normalized), 'utf8').toString('base64')
  const { scriptPath, dllPath, wgcDllPath } = ensureWin32BgV6Assets(rootDir)
  const res = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-PayloadB64',
      payloadB64,
      '-DllCachePath',
      dllPath,
      '-Mode',
      'oneshot',
      '-WgcDllCachePath',
      wgcDllPath,
    ],
    {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    },
  )
  return parseWin32BgOutput(res.stdout || '', res.stderr || '', res.status)
}

export async function executeWin32BgOneShotAsync(
  rootDir: string,
  options: WindowsBackgroundPointActionOptions,
  timeoutMs = 15000,
): Promise<WindowsBackgroundPointActionResult> {
  const normalized = normalizeWin32BgOptions(options)
  const payloadB64 = Buffer.from(JSON.stringify(normalized), 'utf8').toString('base64')
  const { scriptPath, dllPath, wgcDllPath } = ensureWin32BgV6Assets(rootDir)
  return await new Promise<WindowsBackgroundPointActionResult>(resolve => {
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-PayloadB64',
        payloadB64,
        '-DllCachePath',
        dllPath,
        '-Mode',
        'oneshot',
        '-WgcDllCachePath',
        wgcDllPath,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        try {
          child.kill('SIGKILL')
        } catch {}
        resolve({
          ok: false,
          method: 'powershell-timeout',
          detail: `background powershell timed out after ${timeoutMs}ms`,
          error: 'timeout',
        })
      }
    }, timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => outChunks.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => errChunks.push(chunk))
    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const errText = err instanceof Error ? err.message : String(err)
      resolve({
        ok: false,
        method: 'powershell-spawn-error',
        detail: errText,
        error: errText,
      })
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        const stdout = Buffer.concat(outChunks).toString('utf8')
        const stderr = Buffer.concat(errChunks).toString('utf8')
        resolve(parseWin32BgOutput(stdout, stderr, code))
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err)
        resolve({
          ok: false,
          method: 'powershell-exception',
          detail: errText,
          error: errText,
        })
      }
    })
  })
}

let sharedDaemon: Win32BgDaemon | null = null
let exitHookRegistered = false

export function getSharedWin32BgDaemon(resolveRootDir: () => string): Win32BgDaemon {
  if (!sharedDaemon) {
    sharedDaemon = new Win32BgDaemon(resolveRootDir)
  }
  if (!exitHookRegistered) {
    exitHookRegistered = true
    const cleanup = (): void => {
      try {
        sharedDaemon?.shutdown()
      } catch {}
    }
    process.once('exit', cleanup)
    process.once('beforeExit', cleanup)
  }
  return sharedDaemon
}

export function shutdownWindowsBgDaemon(): void {
  try {
    sharedDaemon?.shutdown()
  } catch {}
  sharedDaemon = null
}
