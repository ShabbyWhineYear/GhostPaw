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
export declare const WIN32_BG_SCRIPT_VERSION = "v6.0";
export interface WindowsBackgroundPointActionOptions {
    readonly action: 'click' | 'left_click' | 'double_click' | 'triple_click' | 'right_click' | 'type' | 'set_value' | 'clear' | 'toggle' | 'check' | 'uncheck' | 'scroll' | 'key' | 'hotkey' | 'key_down' | 'key_up' | 'mouse_down' | 'mouse_up' | 'release_held_inputs' | 'capture_window' | 'poll_window_activity' | 'ping' | 'restore_no_activate' | 'focus_no_activate' | 'launch_background' | 'move_window_background' | 'resize_window_background' | 'hold_chromium_wake';
    readonly x?: number;
    readonly y?: number;
    readonly width?: number;
    readonly height?: number;
    readonly holdTimeoutMs?: number;
    /** Optional press-and-hold duration in ms for click / left_click / right_click */
    readonly holdMs?: number;
    /** Mouse button for mouse_down / mouse_up ('left' | 'right' | 'middle') */
    readonly mouseButton?: 'left' | 'right' | 'middle';
    /** Output PNG path for capture_window */
    readonly outputPath?: string;
    /** Timeout in ms for WGC frame capture (default 1200) */
    readonly captureTimeoutMs?: number;
    /** Whether to try WGC before PrintWindow (default true) */
    readonly preferWgc?: boolean;
    /**
     * Selective InputGap guard: defaults to `false` (0ms yield for background passthrough).
     * Enable ONLY for shared global resources (clipboard paste, headed physical actions).
     */
    readonly requireInputGap?: boolean;
    readonly inputGapQuietMs?: number;
    readonly inputGapMaxWaitMs?: number;
    /** Recent-input threshold (ms) when checking same-HWND external user activity (default 3000) */
    readonly activityThresholdMs?: number;
    readonly hasExplicitCoord?: boolean;
    readonly text?: string;
    readonly clearFirst?: boolean;
    readonly pressEnter?: boolean;
    readonly key?: string;
    readonly direction?: 'up' | 'down' | 'left' | 'right';
    readonly amount?: number;
    readonly app?: string;
    readonly windowHandle?: number;
    readonly elementName?: string;
    readonly elementRole?: string;
    readonly automationId?: string;
}
export interface WindowsBackgroundPointActionResult {
    readonly ok: boolean;
    readonly method: string;
    readonly detail: string;
    readonly windowTitle?: string;
    readonly elementName?: string;
    readonly elementRole?: string;
    readonly automationId?: string;
    readonly hwnd?: number;
    readonly rootHwnd?: number;
    readonly targetClass?: string;
    readonly ghostWake?: boolean;
    readonly wakeMs?: number;
    readonly screenX?: number;
    readonly screenY?: number;
    readonly clientX?: number;
    readonly clientY?: number;
    readonly width?: number;
    readonly height?: number;
    readonly outputPath?: string;
    readonly blackFrameDetected?: boolean;
    readonly wgcFallbackReason?: string;
    readonly heldCount?: number;
    readonly releasedCount?: number;
    readonly inputGapWaitedMs?: number;
    readonly geometrySig?: string;
    readonly externalActivityDetected?: boolean;
    readonly externalActivityDetail?: string;
    readonly userIdleMs?: number;
    readonly isTargetForeground?: boolean;
    readonly daemonPid?: number;
    readonly elapsedMs?: number;
    readonly error?: string;
}
/**
 * Generates the self-contained PowerShell 5.1 / .NET 4.8 C# 5 script for `GhostPawWin32BgV6`.
 * Supports both `-Mode oneshot` (sync fallback / `hold_chromium_wake`) and `-Mode daemon`
 * (persistent stdin/stdout JSONL engine with Kill-on-Close Job Object & parent watchdog).
 */
export declare function buildWin32BgV6Script(version?: string): string;
export declare function ensureWin32BgV6Assets(rootDir: string): {
    readonly scriptPath: string;
    readonly dllPath: string;
    readonly wgcDllPath: string;
};
export declare function normalizeWin32BgOptions(options: WindowsBackgroundPointActionOptions): WindowsBackgroundPointActionOptions;
export declare function parseWin32BgOutput(stdoutRaw: string, stderrRaw: string, exitStatus: number | null): WindowsBackgroundPointActionResult;
/**
 * Persistent Windows JSONL background worker client.
 * Keeps a single `powershell.exe` + compiled `GhostPawWin32BgV6` DLL hot across calls,
 * auto-recovers from crashes/timeouts, and unrefs when idle so short-lived CLI processes exit cleanly.
 */
export declare class Win32BgDaemon {
    private readonly resolveRootDir;
    private child;
    private readyPromise;
    private isReady;
    private lineBuffer;
    private stderrTail;
    private seq;
    private readonly pending;
    private queue;
    private daemonPid;
    private wgcSupported;
    constructor(resolveRootDir: () => string);
    get status(): {
        readonly alive: boolean;
        readonly ready: boolean;
        readonly pid?: number;
        readonly wgcSupported: boolean;
    };
    private setChildReferenced;
    private failAllPending;
    private ensureStarted;
    /**
     * Dispatch a background action through the warm persistent Win32 daemon.
     * Serializes requests in FIFO order to preserve thread-safe Win32 state & Z-order invariants.
     */
    send(options: WindowsBackgroundPointActionOptions, timeoutMs?: number): Promise<WindowsBackgroundPointActionResult>;
    private killNow;
    shutdown(): void;
}
export declare function executeWin32BgOneShotSync(rootDir: string, options: WindowsBackgroundPointActionOptions, timeoutMs?: number): WindowsBackgroundPointActionResult;
export declare function executeWin32BgOneShotAsync(rootDir: string, options: WindowsBackgroundPointActionOptions, timeoutMs?: number): Promise<WindowsBackgroundPointActionResult>;
export declare function getSharedWin32BgDaemon(resolveRootDir: () => string): Win32BgDaemon;
export declare function shutdownWindowsBgDaemon(): void;
