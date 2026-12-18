import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

test('1. GhostPaw Neon Hollow Cursor asset (Candidate A shape + C colorway) is valid 34x34 RGBA PNG', async () => {
  const mod = await import(join(ROOT, 'dist', 'index.js'))
  assert.deepEqual(mod.GHOSTPAW_CURSOR_HOTSPOT, { x: 11, y: 11 })
  assert.deepEqual(mod.STAR_CURSOR_HOTSPOT, { x: 11, y: 11 })
  assert.ok(typeof mod.GHOSTPAW_CURSOR_PNG_BASE64 === 'string' && mod.GHOSTPAW_CURSOR_PNG_BASE64.length > 1000)

  const pngBuf = Buffer.from(mod.GHOSTPAW_CURSOR_PNG_BASE64, 'base64')
  // PNG magic header: 89 50 4E 47 0D 0A 1A 0A
  assert.equal(pngBuf[0], 0x89)
  assert.equal(pngBuf[1], 0x50)
  assert.equal(pngBuf[2], 0x4e)
  assert.equal(pngBuf[3], 0x47)
  // IHDR width & height at bytes 16..24
  const width = pngBuf.readUInt32BE(16)
  const height = pngBuf.readUInt32BE(20)
  assert.equal(width, 34)
  assert.equal(height, 34)

  const cursorPath = mod.ensureStarCursorAsset()
  assert.ok(existsSync(cursorPath), 'Cursor PNG should be written to ~/.ghostpaw/assets/')
})

test('2. DeepSeek Harness (dsh) Cordis plugin apply() registers agent_desktop & computer tools and systemPrompt', async () => {
  const mod = await import(join(ROOT, 'dist', 'index.js'))
  const registeredTools = new Map()
  const promptSections = []

  const fakeCtx = {
    inject(_deps, cb) {
      cb(fakeCtx)
    },
    tools: {
      register(def) {
        registeredTools.set(def.name, def)
        return () => registeredTools.delete(def.name)
      },
    },
    systemPrompt: {
      section(sec) {
        promptSections.push(sec)
      },
    },
  }

  mod.apply(fakeCtx, { enableSystemPrompt: true })
  assert.ok(registeredTools.has('agent_desktop'), 'agent_desktop tool must be registered')
  assert.ok(registeredTools.has('computer'), 'computer tool must be registered')
  assert.equal(promptSections.length, 1)
  assert.equal(promptSections[0].name, 'ghost-paw:background-computer-use')
})

test('3. Standard MCP stdio server responds to initialize and tools/list', async () => {
  const cliPath = join(ROOT, 'dist', 'cli.js')
  const child = spawn(process.execPath, [cliPath, 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const responses = []
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('MCP server test timed out'))
    }, 5000)

    let buf = ''
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        responses.push(JSON.parse(line))
        if (responses.length >= 2) {
          clearTimeout(timer)
          child.kill()
          resolve()
        }
      }
    })

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }) + '\n',
    )
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }) + '\n',
    )
  })

  assert.equal(responses[0].id, 1)
  assert.equal(responses[0].result.serverInfo.name, 'ghost-paw')
  assert.equal(responses[1].id, 2)
  const toolNames = responses[1].result.tools.map(t => t.name)
  assert.ok(toolNames.includes('agent_desktop'))
  assert.ok(toolNames.includes('computer'))
})

test('4. DSH market-index.json conforms to @deepseek-ai/dsh-plugin-market Format 1 schema', () => {
  const marketJson = JSON.parse(readFileSync(join(ROOT, 'market-index.json'), 'utf8'))
  assert.equal(marketJson.format, 1)
  assert.ok(Array.isArray(marketJson.objects) && marketJson.objects.length === 1)
  const obj = marketJson.objects[0]
  assert.equal(obj.name, 'ghost-paw')
  assert.equal(obj.version, '0.2.0')
  assert.ok(obj.locales['zh-CN'].title.includes('GhostPaw'))
  assert.ok(obj.locales['en-US'].title.includes('GhostPaw'))
})

test('5. macOS Universal native helper (ghostpaw-macos-helper) is bundled and functional on darwin', async () => {
  const mod = await import(join(ROOT, 'dist', 'index.js'))
  const helperFile = join(ROOT, 'native', 'darwin-universal', 'ghostpaw-macos-helper')
  assert.ok(existsSync(helperFile), 'native/darwin-universal/ghostpaw-macos-helper must exist in package')
  assert.equal(typeof mod.resolveMacosNativeHelperPath, 'function')
  assert.equal(typeof mod.executeMacosBackgroundPointAction, 'function')

  if (process.platform === 'darwin') {
    const resolved = mod.resolveMacosNativeHelperPath()
    assert.ok(resolved && existsSync(resolved), 'resolveMacosNativeHelperPath() must resolve on darwin')
    const statusRes = await mod.executeAgentDesktopAction({ action: 'status' })
    assert.equal(statusRes.ok, true)
    assert.equal(statusRes.data.platform, 'macos')
    assert.ok(statusRes.data.trusted === true || statusRes.data.trusted === 1 || statusRes.data.trusted === false || statusRes.data.trusted === 0)
  }
})

test('6. Windows GhostPawWin32BgV6 persistent daemon, WGC capture, LIFO held inputs, selective InputGap & V5 invariants', async () => {
  const mod = await import(join(ROOT, 'dist', 'index.js'))
  const cuDist = readFileSync(join(ROOT, 'dist', 'computer-use', 'index.js'), 'utf8')

  assert.equal(mod.WIN32_BG_SCRIPT_VERSION, 'v6.0')
  const ps = mod.buildWin32BgV6Script()

  // V5 invariants preserved 100%
  assert.ok(ps.includes('public static class GhostPawWin32BgV6'), 'Must define GhostPawWin32BgV6 class')
  assert.ok(!ps.includes('GhostPawWin32BgV4'), 'Must not leave stale GhostPawWin32BgV4 references')
  assert.ok(!ps.includes('GhostPawWin32BgV5'), 'Must not leave stale GhostPawWin32BgV5 references')
  assert.ok(ps.includes('SetProcessDpiAwarenessContext(new IntPtr(-4))'), 'Must enable Per-Monitor V2 DPI awareness')
  assert.ok(ps.includes('!IsWindowEnabled(child)'), 'ResolveDeepestChild must skip WS_DISABLED children')
  assert.ok(ps.includes('Intermediate D3D Window'), 'ResolveDeepestChild must exclude Intermediate D3D Window black hole')
  assert.ok(ps.includes('BeginChromiumGhostWake('), 'Must zero-flicker ghost-wake 100%-occluded Chromium windows')
  assert.ok(ps.includes('EndChromiumGhostWake('), 'Must guarantee restoration in finally block')
  assert.ok(ps.includes('GetNearestVisibleWindowAbove('), 'Must anchor Z-order against real visible window above')
  assert.ok(ps.includes('IsZoomed($rootHwnd)'), 'restore_no_activate must handle maximized windows too')
  assert.ok(ps.includes("$act -eq 'hold_chromium_wake'"), 'Must support hold_chromium_wake for occluded UIA recovery')
  assert.ok(ps.includes('win32-bg-os-hotkey-unsupported'), 'Must explicitly reject OS-global Alt+Tab in background passthrough')

  // V6 Phase 1 upgrades
  assert.ok(ps.includes("if ($Mode -eq 'daemon')"), 'Must support persistent JSONL daemon mode')
  assert.ok(ps.includes('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE'), 'Must bind Win32 Kill-on-Close Job Object')
  assert.ok(ps.includes('StartParentWatchdog'), 'Must run parent-PID watchdog thread to prevent orphan daemons')
  assert.ok(ps.includes('public static class GhostPawWgcCaptureV6'), 'Must embed zero-SDK WGC D3D11 capture helper')
  assert.ok(ps.includes('IsCursorCaptureEnabled = false'), 'WGC capture must hide physical cursor')
  assert.ok(ps.includes('PrintWindow(hwnd, hdc, 2)'), 'Must fall back to PrintWindow(PW_RENDERFULLCONTENT=2)')
  assert.ok(ps.includes('IsMostlyBlackFrame('), 'Must detect black capture frames and trigger ghost-wake recapture')
  assert.ok(ps.includes('ReleaseAllHeldInputs('), 'Must track and LIFO-release held keys/buttons on exit')
  assert.ok(ps.includes('if ($req.requireInputGap -eq $true)'), 'InputGap must be strictly opt-in (0ms wait for background passthrough)')
  assert.ok(ps.includes('WaitForSelectiveInputGap('), 'Must support selective GetLastInputInfo wait when opted in')
  assert.ok(ps.includes('externalActivityDetected'), 'Must report per-HWND same-window external activity')

  // Validate C# brace balance for BOTH GhostPawWin32BgV6 and GhostPawWgcCaptureV6
  const checkBalanced = (label, code) => {
    let depth = 0
    for (const ch of code) {
      if (ch === '{') depth++
      else if (ch === '}') depth--
      assert.ok(depth >= 0, `${label} brace depth must never go negative`)
    }
    assert.equal(depth, 0, `${label} braces must be balanced`)
  }
  const csStart = ps.indexOf('$csCode = @"\n') + '$csCode = @"\n'.length
  const csEnd = ps.indexOf('\n"@', csStart)
  checkBalanced('GhostPawWin32BgV6', ps.slice(csStart, csEnd))

  const wgcStart = ps.indexOf('$wgcCsCode = @"\n') + '$wgcCsCode = @"\n'.length
  const wgcEnd = ps.indexOf('\n"@', wgcStart)
  checkBalanced('GhostPawWgcCaptureV6', ps.slice(wgcStart, wgcEnd))

  // Validate computer-use async dispatch & error propagation
  assert.ok(cuDist.includes('executeWindowsBackgroundPointActionAsync'), 'computer-use must dispatch Win32 bg actions asynchronously')
  assert.ok(cuDist.includes('ok: actionOk'), 'computer-use must propagate bgRes.ok failures instead of hardcoding ok: true')
  assert.ok(cuDist.includes('后台透传落点'), 'computer-use summary must clarify occluded target HWND vs foreground desktop screenshot')
})

test('7. HeldInputTracker enforces strict LIFO reverse-order release, deduplication & scope isolation', async () => {
  const mod = await import(join(ROOT, 'dist', 'index.js'))
  const tracker = new mod.HeldInputTracker()

  // Press Shift, Ctrl, then Left Mouse on window 100; plus Alt on window 200 (different agent)
  const r1 = tracker.recordDown({ kind: 'key', token: 'Shift', sessionId: 's1', agentId: 'a1', windowHandle: 100 })
  assert.equal(r1.alreadyHeld, false)
  const r1Dup = tracker.recordDown({ kind: 'key', token: 'shift', sessionId: 's1', agentId: 'a1', windowHandle: 100 })
  assert.equal(r1Dup.alreadyHeld, true)

  tracker.recordDown({ kind: 'key', token: 'ctrl', sessionId: 's1', agentId: 'a1', windowHandle: 100 })
  tracker.recordDown({ kind: 'mouse', token: 'left', sessionId: 's1', agentId: 'a1', windowHandle: 100 })
  tracker.recordDown({ kind: 'key', token: 'alt', sessionId: 's1', agentId: 'a2', windowHandle: 200 })

  const reminder = mod.formatHeldInputsReminder(tracker.listHeld({ sessionId: 's1', agentId: 'a1' }))
  assert.ok(reminder && reminder.includes('key:shift') && reminder.includes('mouse:left'))

  // Release only agent a1 in strict LIFO order: mouse:left -> key:ctrl -> key:shift
  const order = []
  const rel = await tracker.releaseAll({ sessionId: 's1', agentId: 'a1' }, async rec => {
    order.push(`${rec.kind}:${rec.token}`)
    return { ok: true }
  })
  assert.deepEqual(order, ['mouse:left', 'key:ctrl', 'key:shift'])
  assert.equal(rel.releasedCount, 3)
  assert.equal(rel.failedCount, 0)
  assert.equal(rel.remainingCount, 0)

  // Agent a2's held key on window 200 must remain untouched
  const a2Held = tracker.listHeld({ sessionId: 's1', agentId: 'a2' })
  assert.equal(a2Held.length, 1)
  assert.equal(a2Held[0].token, 'alt')
})

test('8. WindowActivityMonitor isolates unrelated windows and alerts only on same-HWND external mutation', async () => {
  const mod = await import(join(ROOT, 'dist', 'index.js'))
  const mon = new mod.WindowActivityMonitor()

  // Agent A watches Window B (hwnd:200); Agent B mutates Window A (hwnd:100) -> ZERO notice for Agent A!
  mon.recordAgentTouch({ windowKey: 'hwnd:200', agentId: 'agent-a', geometrySig: '0,0,800x600' }, { isMutation: false })
  mon.recordAgentTouch({ windowKey: 'hwnd:100', agentId: 'agent-b', geometrySig: '10,10,600x400' }, { isMutation: true })
  assert.equal(mon.consumeNotice('agent-a', 'hwnd:200'), undefined, 'Unrelated window activity must NEVER trigger notice')

  // External human input reported on unrelated Window A -> still ZERO notice for Agent A on Window B!
  mon.reportExternalInput('hwnd:100', 'user', 'human typing in window A')
  assert.equal(mon.consumeNotice('agent-a', 'hwnd:200'), undefined)

  // Now Agent B mutates the EXACT same Window B (hwnd:200) -> Agent A MUST be alerted once!
  mon.recordAgentTouch({ windowKey: 'hwnd:200', agentId: 'agent-b' }, { isMutation: true })
  const notice1 = mon.consumeNotice('agent-a', 'hwnd:200')
  assert.ok(notice1 && notice1.source === 'other-agent' && notice1.notice.includes('agent-b'))
  assert.equal(mon.consumeNotice('agent-a', 'hwnd:200'), undefined, 'Notice must be cleared after consumption')

  // Unexpected geometry resize detected on Window B -> alerts Agent A
  mon.recordAgentTouch({ windowKey: 'hwnd:200', agentId: 'agent-a', geometrySig: '50,50,1024x768' }, { isMutation: false })
  const notice2 = mon.consumeNotice('agent-a', 'hwnd:200')
  assert.ok(notice2 && notice2.source === 'window-changed' && notice2.notice.includes('1024x768'))
})

test('9. SnapshotDiffTracker computes compact +/~/- diffs and falls back at >=85% churn', async () => {
  const mod = await import(join(ROOT, 'dist', 'index.js'))
  const diffTracker = new mod.SnapshotDiffTracker()

  const snap1 = [
    '@s1:e1 (button) "Save" @(100,50) [80,35 40x30]',
    '@s1:e2 (textfield) "Search" [val=""] @(250,50) [150,35 200x30]',
    '@s1:e3 (button) "Cancel" @(400,50) [380,35 40x30]',
    '@s1:e4 (button) "Help" @(460,50) [440,35 40x30]',
    '@s1:e5 (checkbox) "Remember" @(520,50) [500,35 40x30]',
  ]
  const first = diffTracker.observeAndDiff('a1', 'hwnd:300', 's1', snap1, true)
  assert.equal(first.isDiff, false)
  assert.equal(first.fallbackReason, 'first-observation')

  // Second snapshot: only textfield value changed + one new toast button added
  const snap2 = [
    '@s2:e1 (button) "Save" @(100,50) [80,35 40x30]',
    '@s2:e2 (textfield) "Search" [val="hello"] @(250,50) [150,35 200x30]',
    '@s2:e3 (button) "Cancel" @(400,50) [380,35 40x30]',
    '@s2:e4 (button) "Help" @(460,50) [440,35 40x30]',
    '@s2:e5 (checkbox) "Remember" @(520,50) [500,35 40x30]',
    '@s2:e6 (button) "Clear" @(340,50) [330,35 20x20]',
  ]
  const second = diffTracker.observeAndDiff('a1', 'hwnd:300', 's2', snap2, true)
  assert.equal(second.isDiff, true)
  assert.equal(second.updatedCount, 1)
  assert.equal(second.addedCount, 1)
  assert.equal(second.removedCount, 0)
  assert.equal(second.unchangedCount, 4)
  assert.ok(second.diffText.includes('~ @s2:e2'))
  assert.ok(second.diffText.includes('+ @s2:e6'))

  // Third snapshot: completely different dialog -> >=85% churn -> falls back to full tree!
  const snap3 = [
    '@s3:e1 (button) "Confirm Delete" @(300,200) [240,180 120x40]',
    '@s3:e2 (button) "Abort" @(450,200) [400,180 100x40]',
  ]
  const third = diffTracker.observeAndDiff('a1', 'hwnd:300', 's3', snap3, true)
  assert.equal(third.isDiff, false)
  assert.equal(third.fallbackReason, 'diff-too-large')
  assert.ok(third.diffText.includes('Diff too large. Showing the current tree instead.'))
})

test('10. agent_desktop tool schema exposes Phase 1 actions and options', async () => {
  const mod = await import(join(ROOT, 'dist', 'index.js'))
  const tools = mod.createGhostPawStandaloneTools()
  const ad = tools.get('agent_desktop')
  assert.ok(ad)
  const actions = ad.parameters.properties.action.enum
  for (const act of ['key_down', 'key_up', 'mouse_down', 'mouse_up', 'release_held_inputs']) {
    assert.ok(actions.includes(act), `action enum must include ${act}`)
  }
  for (const prop of ['holdMs', 'mouseButton', 'showDiff', 'requireInputGap']) {
    assert.ok(prop in ad.parameters.properties, `parameters must include ${prop}`)
  }
})
