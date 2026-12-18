/**
 * GhostPaw Same-Window Activity Sentinel & Accessibility Snapshot Diff Engine
 *
 * Adapted architecturally from DeepSeek Harness (`packages/computer-use/cua-windows`
 * WindowInputMonitor / showDiff, MIT License, Copyright (c) 2026 DeepSeek).
 *
 * Key design principle:
 * - Pure background operations on Window B NEVER yield to user input on Window A.
 * - `WindowActivityMonitor` ONLY tracks external human or cross-agent mutations on the
 *   SAME target HWND being observed/controlled, emitting a concise re-observe notice
 *   so stale cached refs are never replayed blindly.
 * - `SnapshotDiffTracker` computes compact `~`/`+`/`-` diffs when `showDiff: true` is
 *   requested for repeated observations of the same window (saving 60–90% tokens across
 *   Windows, macOS, and Linux).
 *
 * @module ghost-paw/agent-desktop/window-monitor
 */
export interface WatchedWindowRecord {
    readonly windowKey: string;
    readonly agentId: string;
    watchedUntilMs: number;
    lastSelfDispatchMs: number;
    lastGeometrySig?: string;
    lastTitle?: string;
    externalHitCount: number;
    lastExternalSource?: 'user' | 'other-agent' | 'window-changed';
    lastExternalDetail?: string;
    lastExternalAtMs?: number;
}
export interface WindowActivityObservation {
    readonly windowKey: string;
    readonly agentId: string;
    readonly title?: string;
    readonly geometrySig?: string;
    readonly externalDetected?: boolean;
    readonly externalSource?: 'user' | 'other-agent' | 'window-changed';
    readonly externalDetail?: string;
}
export declare class WindowActivityMonitor {
    private readonly watches;
    private keyOf;
    private pruneExpired;
    /**
     * Mark that `agentId` just observed or acted on `windowKey` (renews 30s watch window).
     * Also notifies OTHER agents currently watching the exact same `windowKey`!
     */
    recordAgentTouch(obs: WindowActivityObservation, options?: {
        readonly isMutation?: boolean;
        readonly watchTtlMs?: number;
    }): void;
    reportExternalInput(windowKey: string, source: 'user' | 'other-agent' | 'window-changed', detail?: string, excludeAgentId?: string): number;
    /**
     * Consume pending external-activity notice for `(agentId, windowKey)`.
     * Returns undefined if no human or other agent touched THIS exact window.
     */
    consumeNotice(agentId: string, windowKey: string): {
        readonly notice: string;
        readonly source: 'user' | 'other-agent' | 'window-changed';
        readonly count: number;
    } | undefined;
}
export interface SnapshotDiffResult {
    readonly isDiff: boolean;
    readonly fallbackReason?: string;
    readonly addedCount: number;
    readonly updatedCount: number;
    readonly removedCount: number;
    readonly unchangedCount: number;
    readonly lines: readonly string[];
    readonly diffText: string;
}
export declare class SnapshotDiffTracker {
    private readonly cache;
    private readonly maxEntries;
    private makeKey;
    /**
     * Record the latest snapshot lines and optionally compute a compact diff against
     * the previous observation of the same `(agentId, windowKey)`.
     */
    observeAndDiff(agentId: string, windowKey: string, snapshotId: string, currentLines: readonly string[], wantDiff: boolean): SnapshotDiffResult;
}
export declare const globalWindowActivityMonitor: WindowActivityMonitor;
export declare const globalSnapshotDiffTracker: SnapshotDiffTracker;
