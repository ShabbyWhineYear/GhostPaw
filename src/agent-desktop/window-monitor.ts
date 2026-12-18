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
  readonly windowKey: string
  readonly agentId: string
  watchedUntilMs: number
  lastSelfDispatchMs: number
  lastGeometrySig?: string
  lastTitle?: string
  externalHitCount: number
  lastExternalSource?: 'user' | 'other-agent' | 'window-changed'
  lastExternalDetail?: string
  lastExternalAtMs?: number
}

export interface WindowActivityObservation {
  readonly windowKey: string
  readonly agentId: string
  readonly title?: string
  readonly geometrySig?: string
  readonly externalDetected?: boolean
  readonly externalSource?: 'user' | 'other-agent' | 'window-changed'
  readonly externalDetail?: string
}

const DEFAULT_WATCH_TTL_MS = 30_000
const MAX_WATCHED_ENTRIES = 128

export class WindowActivityMonitor {
  private readonly watches = new Map<string, WatchedWindowRecord>()

  private keyOf(agentId: string, windowKey: string): string {
    return `${agentId || 'default'}::${windowKey.trim().toLowerCase()}`
  }

  private pruneExpired(nowMs: number): void {
    if (this.watches.size <= MAX_WATCHED_ENTRIES) return
    for (const [k, v] of this.watches.entries()) {
      if (v.watchedUntilMs < nowMs) this.watches.delete(k)
    }
  }

  /**
   * Mark that `agentId` just observed or acted on `windowKey` (renews 30s watch window).
   * Also notifies OTHER agents currently watching the exact same `windowKey`!
   */
  recordAgentTouch(
    obs: WindowActivityObservation,
    options: { readonly isMutation?: boolean; readonly watchTtlMs?: number } = {},
  ): void {
    const now = Date.now()
    this.pruneExpired(now)
    const normWin = obs.windowKey.trim().toLowerCase()
    if (!normWin) return
    const ttl = Math.max(2_000, options.watchTtlMs ?? DEFAULT_WATCH_TTL_MS)
    const mapKey = this.keyOf(obs.agentId, normWin)
    const prev = this.watches.get(mapKey)

    // Detect external geometry/title change since this agent's last touch (when not caused by our own action)
    let extCount = prev?.externalHitCount ?? 0
    let extSource = prev?.lastExternalSource
    let extDetail = prev?.lastExternalDetail
    let extAt = prev?.lastExternalAtMs

    if (obs.externalDetected) {
      extCount += 1
      extSource = obs.externalSource ?? 'user'
      extDetail = obs.externalDetail || 'external user input detected on target window'
      extAt = now
    } else if (
      prev &&
      !options.isMutation &&
      obs.geometrySig &&
      prev.lastGeometrySig &&
      obs.geometrySig !== prev.lastGeometrySig
    ) {
      extCount += 1
      extSource = 'window-changed'
      extDetail = `window geometry changed (${prev.lastGeometrySig} -> ${obs.geometrySig})`
      extAt = now
    }

    this.watches.set(mapKey, {
      windowKey: normWin,
      agentId: obs.agentId || 'default',
      watchedUntilMs: now + ttl,
      lastSelfDispatchMs: options.isMutation ? now : (prev?.lastSelfDispatchMs ?? 0),
      lastGeometrySig: obs.geometrySig ?? prev?.lastGeometrySig,
      lastTitle: obs.title ?? prev?.lastTitle,
      externalHitCount: extCount,
      lastExternalSource: extSource,
      lastExternalDetail: extDetail,
      lastExternalAtMs: extAt,
    })

    // Cross-agent same-window sentinel: notify any OTHER agent currently watching the same window
    if (options.isMutation) {
      for (const [k, other] of this.watches.entries()) {
        if (k === mapKey) continue
        if (other.windowKey !== normWin || other.watchedUntilMs < now) continue
        other.externalHitCount += 1
        other.lastExternalSource = 'other-agent'
        other.lastExternalDetail = `another agent (${obs.agentId || 'default'}) operated on ${normWin}`
        other.lastExternalAtMs = now
      }
    }
  }

  reportExternalInput(
    windowKey: string,
    source: 'user' | 'other-agent' | 'window-changed',
    detail?: string,
    excludeAgentId?: string,
  ): number {
    const now = Date.now()
    const normWin = windowKey.trim().toLowerCase()
    let notified = 0
    for (const rec of this.watches.values()) {
      if (rec.windowKey !== normWin || rec.watchedUntilMs < now) continue
      if (excludeAgentId && rec.agentId === excludeAgentId) continue
      rec.externalHitCount += 1
      rec.lastExternalSource = source
      rec.lastExternalDetail = detail || `${source} interacted with ${normWin}`
      rec.lastExternalAtMs = now
      notified += 1
    }
    return notified
  }

  /**
   * Consume pending external-activity notice for `(agentId, windowKey)`.
   * Returns undefined if no human or other agent touched THIS exact window.
   */
  consumeNotice(agentId: string, windowKey: string): {
    readonly notice: string
    readonly source: 'user' | 'other-agent' | 'window-changed'
    readonly count: number
  } | undefined {
    const mapKey = this.keyOf(agentId, windowKey)
    const rec = this.watches.get(mapKey)
    if (!rec || rec.externalHitCount <= 0) return undefined
    const source = rec.lastExternalSource ?? 'user'
    const count = rec.externalHitCount
    const detail = rec.lastExternalDetail || `${source} interacted with ${rec.windowKey}`
    rec.externalHitCount = 0
    rec.lastExternalSource = undefined
    rec.lastExternalDetail = undefined
    return {
      source,
      count,
      notice: `⚠️ [WindowActivityMonitor] ${detail} (${count}x since last observation). Re-check snapshot before relying on previous refs.`,
    }
  }
}

export interface SnapshotDiffResult {
  readonly isDiff: boolean
  readonly fallbackReason?: string
  readonly addedCount: number
  readonly updatedCount: number
  readonly removedCount: number
  readonly unchangedCount: number
  readonly lines: readonly string[]
  readonly diffText: string
}

interface CachedSnapshotLines {
  readonly snapshotId: string
  readonly lines: readonly string[]
  readonly byIdentity: ReadonlyMap<string, { readonly idx: number; readonly line: string }>
  readonly savedAtMs: number
}

/**
 * Extract a stable structural identity from a formatted interactive preview line:
 * e.g. `@s123:e5 (button) "确定" [val=""] @(520,340) [480,320 80x40]`
 * Strips the volatile `@snapshotId:` prefix and keeps `bareRef|role|name` so changes
 * in bounds/value/text surface cleanly as `~`, new items as `+`, removed items as `-`.
 */
function parsePreviewIdentity(line: string): { key: string; ref: string; normalizedContent: string } {
  const trimmed = line.trim()
  const refMatch = /^(@[a-z0-9_-]+:)?(e\d+)\s+(\([^)]+\))\s*(.*)$/i.exec(trimmed)
  if (!refMatch) {
    return { key: trimmed, ref: '', normalizedContent: trimmed }
  }
  const bareRef = refMatch[2]!.toLowerCase()
  const role = refMatch[3]!.toLowerCase()
  const rest = refMatch[4] || ''
  const titleMatch = /^"([^"]*)"/.exec(rest)
  const titlePart = titleMatch ? titleMatch[1]! : ''
  // Normalize away volatile snapshot prefix so identical elements across snapshots compare equal
  const normalizedContent = `${bareRef} ${role} ${rest}`
  const key = titlePart ? `${role}::${titlePart}` : `${bareRef}::${role}`
  return { key, ref: `${refMatch[1] || ''}${refMatch[2]}`, normalizedContent }
}

export class SnapshotDiffTracker {
  private readonly cache = new Map<string, CachedSnapshotLines>()
  private readonly maxEntries = 32

  private makeKey(agentId: string, windowKey: string): string {
    return `${agentId || 'default'}::${windowKey.trim().toLowerCase()}`
  }

  /**
   * Record the latest snapshot lines and optionally compute a compact diff against
   * the previous observation of the same `(agentId, windowKey)`.
   */
  observeAndDiff(
    agentId: string,
    windowKey: string,
    snapshotId: string,
    currentLines: readonly string[],
    wantDiff: boolean,
  ): SnapshotDiffResult {
    const key = this.makeKey(agentId, windowKey)
    const prev = this.cache.get(key)

    const curMap = new Map<string, { readonly idx: number; readonly line: string }>()
    const dupCounter = new Map<string, number>()
    const curKeys: string[] = []
    for (let i = 0; i < currentLines.length; i++) {
      const line = currentLines[i]!
      const parsed = parsePreviewIdentity(line)
      const dupIdx = dupCounter.get(parsed.key) ?? 0
      dupCounter.set(parsed.key, dupIdx + 1)
      const uniqueKey = dupIdx === 0 ? parsed.key : `${parsed.key}#${dupIdx}`
      curKeys.push(uniqueKey)
      curMap.set(uniqueKey, { idx: i, line })
    }

    // Update LRU cache
    if (this.cache.has(key)) this.cache.delete(key)
    else if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(key, {
      snapshotId,
      lines: [...currentLines],
      byIdentity: curMap,
      savedAtMs: Date.now(),
    })

    if (!wantDiff) {
      return {
        isDiff: false,
        addedCount: currentLines.length,
        updatedCount: 0,
        removedCount: 0,
        unchangedCount: 0,
        lines: currentLines,
        diffText: currentLines.join('\n'),
      }
    }

    if (!prev || prev.lines.length === 0) {
      return {
        isDiff: false,
        fallbackReason: 'first-observation',
        addedCount: currentLines.length,
        updatedCount: 0,
        removedCount: 0,
        unchangedCount: 0,
        lines: currentLines,
        diffText: currentLines.join('\n'),
      }
    }

    const diffLines: string[] = []
    let addedCount = 0
    let updatedCount = 0
    let removedCount = 0
    let unchangedCount = 0

    for (let i = 0; i < currentLines.length; i++) {
      const uniqueKey = curKeys[i]!
      const line = currentLines[i]!
      const oldEntry = prev.byIdentity.get(uniqueKey)
      if (!oldEntry) {
        addedCount += 1
        diffLines.push(`+ ${line}`)
      } else {
        const oldNorm = parsePreviewIdentity(oldEntry.line).normalizedContent
        const curNorm = parsePreviewIdentity(line).normalizedContent
        if (oldNorm !== curNorm) {
          updatedCount += 1
          diffLines.push(`~ ${line}`)
        } else {
          unchangedCount += 1
        }
      }
    }

    for (const [oldKey, oldEntry] of prev.byIdentity.entries()) {
      if (!curMap.has(oldKey)) {
        removedCount += 1
        diffLines.push(`- ${oldEntry.line}`)
      }
    }

    const fullBytes = Buffer.byteLength(currentLines.join('\n'), 'utf8')
    const diffBody =
      diffLines.length === 0
        ? `(No UI changes detected vs previous snapshot ${prev.snapshotId}; ${unchangedCount} controls unchanged. Use current snapshot ${snapshotId} refs.)`
        : diffLines.join('\n')
    const diffBytes = Buffer.byteLength(diffBody, 'utf8')

    // Mirror official CUA rule: if diff is >= 85% of full tree size, return full tree instead
    if (diffLines.length > 0 && fullBytes > 0 && diffBytes >= fullBytes * 0.85) {
      const fallbackText = `Diff too large. Showing the current tree instead.\n${currentLines.join('\n')}`
      return {
        isDiff: false,
        fallbackReason: 'diff-too-large',
        addedCount,
        updatedCount,
        removedCount,
        unchangedCount,
        lines: currentLines,
        diffText: fallbackText,
      }
    }

    return {
      isDiff: true,
      addedCount,
      updatedCount,
      removedCount,
      unchangedCount,
      lines: diffLines,
      diffText: diffBody,
    }
  }
}

export const globalWindowActivityMonitor = new WindowActivityMonitor()
export const globalSnapshotDiffTracker = new SnapshotDiffTracker()
