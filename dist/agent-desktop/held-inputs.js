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
let nextHeldSeq = 0;
function normalizeToken(kind, raw) {
    const clean = String(raw || '').trim().toLowerCase();
    if (kind === 'mouse') {
        if (clean === 'right' || clean === 'r' || clean === '2')
            return 'right';
        if (clean === 'middle' || clean === 'm' || clean === '3')
            return 'middle';
        return 'left';
    }
    return clean;
}
function matchesScope(rec, scope) {
    if (!scope)
        return true;
    if (scope.sessionId !== undefined && rec.sessionId !== scope.sessionId)
        return false;
    if (scope.agentId !== undefined && rec.agentId !== scope.agentId)
        return false;
    if (scope.windowHandle !== undefined && rec.windowHandle !== scope.windowHandle)
        return false;
    return true;
}
export class HeldInputTracker {
    records = [];
    recordDown(input) {
        const token = normalizeToken(input.kind, input.token);
        const existing = this.records.find(r => r.kind === input.kind &&
            r.token === token &&
            r.sessionId === input.sessionId &&
            r.agentId === input.agentId &&
            r.windowHandle === input.windowHandle);
        if (existing) {
            return { record: existing, alreadyHeld: true };
        }
        nextHeldSeq += 1;
        const record = {
            id: `held_${nextHeldSeq}`,
            kind: input.kind,
            token,
            sessionId: input.sessionId,
            agentId: input.agentId,
            windowHandle: input.windowHandle,
            app: input.app,
            deliveryMode: input.deliveryMode ?? 'background',
            pressedAtMs: Date.now(),
        };
        this.records.push(record);
        return { record, alreadyHeld: false };
    }
    recordUp(input) {
        const token = normalizeToken(input.kind, input.token);
        for (let i = this.records.length - 1; i >= 0; i--) {
            const r = this.records[i];
            if (r.kind !== input.kind || r.token !== token)
                continue;
            if (input.sessionId !== undefined && r.sessionId !== input.sessionId)
                continue;
            if (input.agentId !== undefined && r.agentId !== input.agentId)
                continue;
            if (input.windowHandle !== undefined && r.windowHandle !== input.windowHandle)
                continue;
            this.records.splice(i, 1);
            return r;
        }
        return undefined;
    }
    listHeld(scope) {
        return this.records.filter(r => matchesScope(r, scope));
    }
    hasHeld(scope) {
        return this.records.some(r => matchesScope(r, scope));
    }
    clear(scope) {
        let removed = 0;
        for (let i = this.records.length - 1; i >= 0; i--) {
            if (matchesScope(this.records[i], scope)) {
                this.records.splice(i, 1);
                removed += 1;
            }
        }
        return removed;
    }
    /**
     * Release matching held inputs in strict LIFO reverse dispatch order.
     */
    async releaseAll(scope, dispatchRelease) {
        const targets = [];
        for (let i = this.records.length - 1; i >= 0; i--) {
            const rec = this.records[i];
            if (matchesScope(rec, scope)) {
                targets.push(rec);
                this.records.splice(i, 1);
            }
        }
        const released = [];
        const errors = [];
        for (const rec of targets) {
            try {
                const res = await dispatchRelease(rec);
                if (res.ok) {
                    released.push(rec);
                }
                else {
                    errors.push(`${rec.kind}:${rec.token}(hwnd=${rec.windowHandle ?? 'none'}): ${res.error || 'release failed'}`);
                }
            }
            catch (err) {
                errors.push(`${rec.kind}:${rec.token}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        return {
            releasedCount: released.length,
            failedCount: errors.length,
            remainingCount: this.records.filter(r => matchesScope(r, scope)).length,
            released,
            errors,
        };
    }
}
export function formatHeldInputsReminder(held) {
    if (!held || held.length === 0)
        return undefined;
    const items = held.map(h => {
        const target = h.windowHandle ? `w_${h.windowHandle}` : (h.app || 'target');
        return `${h.kind === 'key' ? 'key' : 'mouse'}:${h.token}@${target}(${h.deliveryMode})`;
    });
    return `⚠️ Held inputs still pressed across turns: ${items.join(', ')}. Send key_up/mouse_up or action="release_held_inputs" when finished.`;
}
export const globalHeldInputTracker = new HeldInputTracker();
