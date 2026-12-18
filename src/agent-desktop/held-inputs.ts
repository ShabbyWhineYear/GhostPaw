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

export type HeldInputKind = 'key' | 'mouse'
export type HeldMouseButton = 'left' | 'right' | 'middle'

export interface HeldInputRecord {
  readonly id: string
  readonly kind: HeldInputKind
  /** Normalized key name (for kind='key') or button name ('left'|'right'|'middle' for kind='mouse') */
  readonly token: string
  readonly sessionId: string
  readonly agentId: string
  readonly windowHandle?: number
  readonly app?: string
  readonly deliveryMode: 'background' | 'headed'
  readonly pressedAtMs: number
}

export interface HeldInputScope {
  readonly sessionId?: string
  readonly agentId?: string
  readonly windowHandle?: number
}

export interface ReleaseHeldInputsResult {
  readonly releasedCount: number
  readonly failedCount: number
  readonly remainingCount: number
  readonly released: readonly HeldInputRecord[]
  readonly errors: readonly string[]
}

export type HeldInputReleaseDispatcher = (record: HeldInputRecord) => Promise<{ ok: boolean; error?: string }>

let nextHeldSeq = 0

function normalizeToken(kind: HeldInputKind, raw: string): string {
  const clean = String(raw || '').trim().toLowerCase()
  if (kind === 'mouse') {
    if (clean === 'right' || clean === 'r' || clean === '2') return 'right'
    if (clean === 'middle' || clean === 'm' || clean === '3') return 'middle'
    return 'left'
  }
  return clean
}

function matchesScope(rec: HeldInputRecord, scope?: HeldInputScope): boolean {
  if (!scope) return true
  if (scope.sessionId !== undefined && rec.sessionId !== scope.sessionId) return false
  if (scope.agentId !== undefined && rec.agentId !== scope.agentId) return false
  if (scope.windowHandle !== undefined && rec.windowHandle !== scope.windowHandle) return false
  return true
}

export class HeldInputTracker {
  private readonly records: HeldInputRecord[] = []

  recordDown(input: {
    readonly kind: HeldInputKind
    readonly token: string
    readonly sessionId: string
    readonly agentId: string
    readonly windowHandle?: number
    readonly app?: string
    readonly deliveryMode?: 'background' | 'headed'
  }): { readonly record: HeldInputRecord; readonly alreadyHeld: boolean } {
    const token = normalizeToken(input.kind, input.token)
    const existing = this.records.find(
      r =>
        r.kind === input.kind &&
        r.token === token &&
        r.sessionId === input.sessionId &&
        r.agentId === input.agentId &&
        r.windowHandle === input.windowHandle,
    )
    if (existing) {
      return { record: existing, alreadyHeld: true }
    }
    nextHeldSeq += 1
    const record: HeldInputRecord = {
      id: `held_${nextHeldSeq}`,
      kind: input.kind,
      token,
      sessionId: input.sessionId,
      agentId: input.agentId,
      windowHandle: input.windowHandle,
      app: input.app,
      deliveryMode: input.deliveryMode ?? 'background',
      pressedAtMs: Date.now(),
    }
    this.records.push(record)
    return { record, alreadyHeld: false }
  }

  recordUp(input: {
    readonly kind: HeldInputKind
    readonly token: string
    readonly sessionId?: string
    readonly agentId?: string
    readonly windowHandle?: number
  }): HeldInputRecord | undefined {
    const token = normalizeToken(input.kind, input.token)
    for (let i = this.records.length - 1; i >= 0; i--) {
      const r = this.records[i]!
      if (r.kind !== input.kind || r.token !== token) continue
      if (input.sessionId !== undefined && r.sessionId !== input.sessionId) continue
      if (input.agentId !== undefined && r.agentId !== input.agentId) continue
      if (input.windowHandle !== undefined && r.windowHandle !== input.windowHandle) continue
      this.records.splice(i, 1)
      return r
    }
    return undefined
  }

  listHeld(scope?: HeldInputScope): HeldInputRecord[] {
    return this.records.filter(r => matchesScope(r, scope))
  }

  hasHeld(scope?: HeldInputScope): boolean {
    return this.records.some(r => matchesScope(r, scope))
  }

  clear(scope?: HeldInputScope): number {
    let removed = 0
    for (let i = this.records.length - 1; i >= 0; i--) {
      if (matchesScope(this.records[i]!, scope)) {
        this.records.splice(i, 1)
        removed += 1
      }
    }
    return removed
  }

  /**
   * Release matching held inputs in strict LIFO reverse dispatch order.
   */
  async releaseAll(
    scope: HeldInputScope | undefined,
    dispatchRelease: HeldInputReleaseDispatcher,
  ): Promise<ReleaseHeldInputsResult> {
    const targets: HeldInputRecord[] = []
    for (let i = this.records.length - 1; i >= 0; i--) {
      const rec = this.records[i]!
      if (matchesScope(rec, scope)) {
        targets.push(rec)
        this.records.splice(i, 1)
      }
    }
    const released: HeldInputRecord[] = []
    const errors: string[] = []
    for (const rec of targets) {
      try {
        const res = await dispatchRelease(rec)
        if (res.ok) {
          released.push(rec)
        } else {
          errors.push(`${rec.kind}:${rec.token}(hwnd=${rec.windowHandle ?? 'none'}): ${res.error || 'release failed'}`)
        }
      } catch (err) {
        errors.push(`${rec.kind}:${rec.token}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return {
      releasedCount: released.length,
      failedCount: errors.length,
      remainingCount: this.records.filter(r => matchesScope(r, scope)).length,
      released,
      errors,
    }
  }
}

export function formatHeldInputsReminder(held: readonly HeldInputRecord[]): string | undefined {
  if (!held || held.length === 0) return undefined
  const items = held.map(h => {
    const target = h.windowHandle ? `w_${h.windowHandle}` : (h.app || 'target')
    return `${h.kind === 'key' ? 'key' : 'mouse'}:${h.token}@${target}(${h.deliveryMode})`
  })
  return `⚠️ Held inputs still pressed across turns: ${items.join(', ')}. Send key_up/mouse_up or action="release_held_inputs" when finished.`
}

export const globalHeldInputTracker = new HeldInputTracker()
