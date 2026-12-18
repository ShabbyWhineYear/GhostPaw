/**
 * GhostPaw Held-Input Tracker & Reverse-Order Auto-Release Engine
 *
 * Adapted architecturally from DeepSeek Harness (`packages/computer-use/cua`,
 * MIT License, Copyright (c) 2026 DeepSeek).
 *
 * Tracks every explicitly held keyboard key (`key_down`) and mouse button (`mouse_down`)
 * across tool calls and turns per `(sessionId, agentId, windowHandle)`, and guarantees
 * LIFO reverse-order release on `release_held_inputs`, action failure/timeout, or process exit.
 *
 * @module ghost-paw/agent-desktop/held-inputs
 */
export type HeldInputKind = 'key' | 'mouse';
export type HeldMouseButton = 'left' | 'right' | 'middle';
export interface HeldInputRecord {
    readonly id: string;
    readonly kind: HeldInputKind;
    /** Normalized key name (for kind='key') or button name ('left'|'right'|'middle' for kind='mouse') */
    readonly token: string;
    readonly sessionId: string;
    readonly agentId: string;
    readonly windowHandle?: number;
    readonly app?: string;
    readonly deliveryMode: 'background' | 'headed';
    readonly pressedAtMs: number;
}
export interface HeldInputScope {
    readonly sessionId?: string;
    readonly agentId?: string;
    readonly windowHandle?: number;
}
export interface ReleaseHeldInputsResult {
    readonly releasedCount: number;
    readonly failedCount: number;
    readonly remainingCount: number;
    readonly released: readonly HeldInputRecord[];
    readonly errors: readonly string[];
}
export type HeldInputReleaseDispatcher = (record: HeldInputRecord) => Promise<{
    ok: boolean;
    error?: string;
}>;
export declare class HeldInputTracker {
    private readonly records;
    recordDown(input: {
        readonly kind: HeldInputKind;
        readonly token: string;
        readonly sessionId: string;
        readonly agentId: string;
        readonly windowHandle?: number;
        readonly app?: string;
        readonly deliveryMode?: 'background' | 'headed';
    }): {
        readonly record: HeldInputRecord;
        readonly alreadyHeld: boolean;
    };
    recordUp(input: {
        readonly kind: HeldInputKind;
        readonly token: string;
        readonly sessionId?: string;
        readonly agentId?: string;
        readonly windowHandle?: number;
    }): HeldInputRecord | undefined;
    listHeld(scope?: HeldInputScope): HeldInputRecord[];
    hasHeld(scope?: HeldInputScope): boolean;
    clear(scope?: HeldInputScope): number;
    /**
     * Release matching held inputs in strict LIFO reverse dispatch order.
     */
    releaseAll(scope: HeldInputScope | undefined, dispatchRelease: HeldInputReleaseDispatcher): Promise<ReleaseHeldInputsResult>;
}
export declare function formatHeldInputsReminder(held: readonly HeldInputRecord[]): string | undefined;
export declare const globalHeldInputTracker: HeldInputTracker;
