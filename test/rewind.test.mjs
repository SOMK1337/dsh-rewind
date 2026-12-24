import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { SnapshotManager, runGit } from '../lib/snapshots.js'
import { resolveRewindTarget, apply as applyHostPlugin } from '../lib/index.js'

async function testTier1GitRepo() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rw-git-'))
  const store = join(root, '.store')
  const repo = join(root, 'repo')
  await mkdir(repo, { recursive: true })

  try {
    // Init real git repo with initial commit + user's own staged change + .gitignore
    assert.equal((await runGit(['init'], { cwd: repo })).code, 0)
    assert.equal((await runGit(['config', 'user.email', 'test@example.com'], { cwd: repo })).code, 0)
    assert.equal((await runGit(['config', 'user.name', 'Test'], { cwd: repo })).code, 0)

    await writeFile(join(repo, '.gitignore'), '.env\n', 'utf8')
    await writeFile(join(repo, 'app.txt'), 'line1\r\nline2\r\n') // CRLF byte-exact test
    await writeFile(join(repo, 'keep-deleted.txt'), 'original content\n')
    await writeFile(join(repo, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]))
    assert.equal((await runGit(['add', '.'], { cwd: repo })).code, 0)
    assert.equal((await runGit(['commit', '-m', 'init'], { cwd: repo })).code, 0)

    // User's own staged change + gitignored .env before AI turn
    await writeFile(join(repo, 'staged.txt'), 'user staged v1\n')
    assert.equal((await runGit(['add', 'staged.txt'], { cwd: repo })).code, 0)
    await writeFile(join(repo, '.env'), 'SECRET=original\n')

    const mgr = new SnapshotManager({ storeRoot: store })

    // Turn 1 starts -> baseline snapshot
    await mgr.recordTurnStart('sess-1', { turn: 1, turnStartSeq: 0, cwd: repo })
    await mgr.bindUserMessage('sess-1', { turn: 1, userMessageSeq: 2, userMessageId: 'm1' })

    // Verify zero changes right after Turn 1 starts
    const p0 = await mgr.previewRevert('sess-1', { turn: 1 })
    assert.equal(p0.available, true)
    assert.equal(p0.coverage, 'git')
    assert.equal(p0.hasChanges, false)
    assert.equal(p0.files.length, 0)

    // Simulate AI edits in Turn 1: modify CRLF file, modify binary, delete file, add nested file, edit gitignored .env
    await mgr.recordPreMutationCapture('sess-1', 1, join(repo, '.env'))
    await writeFile(join(repo, 'app.txt'), 'modified\n')
    await writeFile(join(repo, 'bin.dat'), Buffer.from([0xaa, 0xbb]))
    await rm(join(repo, 'keep-deleted.txt'))
    await mkdir(join(repo, 'nested', 'dir'), { recursive: true })
    await writeFile(join(repo, 'nested', 'dir', 'new.txt'), 'created by ai\n')
    await writeFile(join(repo, '.env'), 'SECRET=changed_by_ai\n')

    // Turn 2 starts -> second baseline
    await mgr.recordTurnStart('sess-1', { turn: 2, turnStartSeq: 10, cwd: repo })
    await mgr.bindUserMessage('sess-1', { turn: 2, userMessageSeq: 12, userMessageId: 'm2' })
    await writeFile(join(repo, 'turn2.txt'), 'from turn 2\n')

    // Preview reverting to before Turn 1
    const p1 = await mgr.previewRevert('sess-1', { userMessageId: 'm1' })
    assert.equal(p1.available, true)
    assert.equal(p1.hasChanges, true)
    const byDisplay = Object.fromEntries(p1.files.map(f => [f.display, f]))
    assert.equal(byDisplay['app.txt'].action, 'restore')
    assert.equal(byDisplay['bin.dat'].binary, true)
    assert.equal(byDisplay['keep-deleted.txt'].action, 'recreate')
    assert.equal(byDisplay['nested/dir/new.txt'].action, 'delete')
    assert.equal(byDisplay['turn2.txt'].action, 'delete')
    assert.equal(byDisplay['.env'].action, 'restore') // gitignored CAS supplement!

    // Execute targeted restore to before Turn 1
    const res = await mgr.restoreToCheckpoint('sess-1', { userMessageId: 'm1' })
    assert.equal(res.restored, true)
    assert.ok(res.restoreId)
    assert.equal(res.failed.length, 0)

    // Verify exact byte restoration + empty dir pruning + user's .git/index untouched!
    assert.deepEqual(await readFile(join(repo, 'app.txt')), Buffer.from('line1\r\nline2\r\n'))
    assert.deepEqual(await readFile(join(repo, 'bin.dat')), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]))
    assert.equal(await readFile(join(repo, 'keep-deleted.txt'), 'utf8'), 'original content\n')
    assert.equal(existsSync(join(repo, 'nested', 'dir', 'new.txt')), false)
    assert.equal(existsSync(join(repo, 'nested')), false) // pruned!
    assert.equal(existsSync(join(repo, 'turn2.txt')), false)
    assert.equal(await readFile(join(repo, '.env'), 'utf8'), 'SECRET=original\n')

    // User's staged change in real .git/index MUST remain intact!
    const stagedCheck = await runGit(['diff', '--cached', '--name-only'], { cwd: repo })
    assert.equal(stagedCheck.stdout.toString('utf8').trim(), 'staged.txt')

    // Redo! Should bring back ALL Turn 1 + Turn 2 + .env changes bit-for-bit!
    const redoRes = await mgr.redoRestore(res.restoreId)
    assert.equal(redoRes.restored, true)
    assert.equal(await readFile(join(repo, 'app.txt'), 'utf8'), 'modified\n')
    assert.deepEqual(await readFile(join(repo, 'bin.dat')), Buffer.from([0xaa, 0xbb]))
    assert.equal(existsSync(join(repo, 'keep-deleted.txt')), false)
    assert.equal(await readFile(join(repo, 'nested', 'dir', 'new.txt'), 'utf8'), 'created by ai\n')
    assert.equal(await readFile(join(repo, 'turn2.txt'), 'utf8'), 'from turn 2\n')
    assert.equal(await readFile(join(repo, '.env'), 'utf8'), 'SECRET=changed_by_ai\n')

    console.log('PASS: Tier 1 (Real Git repo + CRLF + binary + gitignored CAS + staged preservation + Redo)')
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

async function testTier2ShadowGitNonGitDir() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rw-shadow-'))
  const store = join(root, '.store')
  const ws = join(root, 'default-workspace')
  await mkdir(ws, { recursive: true })

  try {
    await writeFile(join(ws, 'script.py'), 'print("v1")\n')
    const mgr = new SnapshotManager({ storeRoot: store })

    await mgr.recordTurnStart('sess-ng', { turn: 1, turnStartSeq: 0, cwd: ws })
    await mgr.bindUserMessage('sess-ng', { turn: 1, userMessageSeq: 2, userMessageId: 'ng1' })

    // Simulate shell script edits without any git repo in workspace
    await writeFile(join(ws, 'script.py'), 'print("v2")\n')
    await writeFile(join(ws, 'shell_created.txt'), 'hello from pwsh\n')

    const preview = await mgr.previewRevert('sess-ng', { userMessageId: 'ng1' })
    assert.equal(preview.available, true)
    assert.equal(preview.coverage, 'shadow-git')
    assert.equal(preview.hasChanges, true)
    assert.equal(preview.files.length, 2)
    // Must NEVER create .git inside user's workspace!
    assert.equal(existsSync(join(ws, '.git')), false)

    // Test lineage lookup from rewind child session
    const childRec = await mgr.ensureSessionRecord('sess-ng-child', {
      parentSession: 'sess-ng',
      inheritedEventCount: 10,
    })
    await mgr.saveSessionRecord(childRec)
    const lineagePreview = await mgr.previewRevert('sess-ng-child', { userMessageId: 'ng1' })
    assert.equal(lineagePreview.available, true)
    assert.equal(lineagePreview.files.length, 2)

    const restore = await mgr.restoreToCheckpoint('sess-ng-child', { userMessageId: 'ng1' })
    assert.equal(restore.restored, true)
    assert.equal(await readFile(join(ws, 'script.py'), 'utf8'), 'print("v1")\n')
    assert.equal(existsSync(join(ws, 'shell_created.txt')), false)

    const redo = await mgr.redoRestore(restore.restoreId)
    assert.equal(redo.restored, true)
    assert.equal(await readFile(join(ws, 'script.py'), 'utf8'), 'print("v2")\n')
    assert.equal(await readFile(join(ws, 'shell_created.txt'), 'utf8'), 'hello from pwsh\n')

    console.log('PASS: Tier 2 (Non-Git Shadow-Git + rewind lineage inheritance + Redo)')
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

function testRewindTargetResolution() {
  const events = [
    { seq: 0, type: 'model/selection', data: { provider: 'ds', model: 'flash' } },
    { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ id: 'u1' }] } },
    { seq: 2, type: 'turn/start', data: { turn: 1 } },
    { seq: 3, type: 'agent/inbox/spliced', data: { target: 'next-turn', removedCount: 1, inserted: [] } },
    { seq: 4, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 5, type: 'user/message', data: { id: 'u1', content: [{ type: 'text', text: 'first prompt' }], source: { kind: 'user' } } },
    { seq: 6, type: 'assistant/message', data: { turn: 1, step: 1 } },
    { seq: 7, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 8, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 9, type: 'session/title', data: { title: 'My Chat', source: { kind: 'fallback' } } },
    { seq: 10, type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ id: 'u2' }] } },
    { seq: 11, type: 'turn/start', data: { turn: 2 } },
    { seq: 12, type: 'step/start', data: { turn: 2, step: 1 } },
    { seq: 13, type: 'user/message', data: { id: 'u2', content: [{ type: 'text', text: 'second prompt' }], source: { kind: 'user' } } },
    { seq: 14, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ]

  // Rewind Turn 2 -> cuts cleanly at seq 9 (BEFORE seq 10 inbox splice, keeping seq 9 title & Turn 1!)
  const t2 = resolveRewindTarget(events, { messageId: 'u2' })
  assert.equal(t2.targetTurn, 2)
  assert.equal(t2.cutBoundary, 9)
  assert.equal(t2.hasPriorHumanMessage, true)
  assert.equal(t2.retractedText, 'second prompt')

  // Rewind Turn 1 -> cuts cleanly at seq 0, hasPriorHumanMessage = false (triggers clean empty rewind session)
  const t1 = resolveRewindTarget(events, { messageId: 'u1' })
  assert.equal(t1.targetTurn, 1)
  assert.equal(t1.cutBoundary, 0)
  assert.equal(t1.hasPriorHumanMessage, false)
  assert.equal(t1.retractedText, 'first prompt')

  console.log('PASS: resolveRewindTarget (Turn 1 clean reset & Turn 2 pre-inbox cut)')
}

async function testClientBundleContract() {
  const clientCode = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let loaded = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(reg) {
          loaded = reg
        },
      },
    },
    setTimeout,
    clearTimeout,
    AbortController,
    console,
  }
  vm.runInNewContext(clientCode, sandbox, { filename: 'lib/client.js' })
  assert.ok(loaded, 'window.__ModuleLoader__.load was called')
  assert.equal(loaded.id, 'dsh-rewind')
  assert.equal(typeof loaded.factory, 'function')
  assert.equal(typeof loaded.meta, 'function')

  const meta = loaded.meta()
  assert.ok(meta.stylesheets['src/client/dsh-rewind.css'].text().includes('.dsh-rw-action'))

  // Materialize factory with mock shared modules
  const modExports = loaded.factory((spec) => {
    if (spec === 'react') {
      return {
        createElement: (type, props, ...children) => ({ type, props, children }),
        Fragment: Symbol('Fragment'),
        useCallback: fn => fn,
        useEffect: () => {},
      }
    }
    if (spec === '@deepseek-ai/dsh-client-ui-primitives/client') {
      return {
        Modal: () => null,
        Checkbox: () => null,
        Button: () => null,
        Tooltip: () => null,
        Toast: () => null,
        IconWarningOutlineRegular: () => null,
      }
    }
    if (spec === '@deepseek-ai/dsh-client-store') {
      return {
        createSnapshotStore: (init) => {
          let v = init
          return { getSnapshot: () => v, set: (n) => { v = n }, subscribe: () => () => {} }
        },
      }
    }
    throw new Error(`Unexpected browser require: ${spec}`)
  })

  assert.equal(modExports.name, 'dsh-rewind')
  assert.ok(Array.isArray(modExports.inject))
  assert.equal(typeof modExports.apply, 'function')

  const registeredSlots = []
  let localeRegistered = false
  let decoratedCmd = null
  const mockCtx = {
    effect: (fn) => { fn(); return () => {} },
    locale: { register: () => { localeRegistered = true; return () => {} }, getLocale: () => ({ active: 'zh' }) },
    slots: {
      inject: (name, cb) => cb(),
      register: (desc, comp) => { registeredSlots.push({ desc, comp }); return () => {} },
    },
    sessions: { refresh: async () => {}, binding: () => undefined },
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    uiWorkspace: { openSession: () => {} },
    inject: (deps, cb) => {
      if (deps.includes('commandUi')) {
        cb({
          effect: fn => fn(),
          commandUi: { decorate: (d) => { decoratedCmd = d; return () => {} } },
        })
      }
    },
  }
  modExports.apply(mockCtx)
  assert.equal(localeRegistered, true)
  assert.deepEqual(registeredSlots.map(s => s.desc.name), ['conversation.chat.user-actions', 'shell.overlay'])
  assert.equal(decoratedCmd?.name, 'undo')

  console.log('PASS: Client bundle classic-script contract, CSS meta, slots & /undo decorator')
}

async function testEndToEndHostPluginRpcAndCommand() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rw-e2e-'))
  const store = join(root, '.store')
  const wsDir = join(root, 'project')
  await mkdir(wsDir, { recursive: true })

  try {
    await writeFile(join(wsDir, 'main.js'), 'console.log("v1")\n')

    const listeners = new Map()
    const on = (event, fn) => {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    }

    let rpcHandler = null
    let registeredCmd = null
    const archived = []
    const pinned = ['sess-main']
    const attached = ['sess-main']
    const forkedCalls = []
    const persistedCreates = []
    const resolvedAgents = []

    const sessionEvents = [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', data: { id: 'msg-1', content: [{ type: 'text', text: 'first prompt' }], source: { kind: 'user' } } },
      { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { seq: 3, type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ id: 'msg-2' }] } },
      { seq: 4, type: 'turn/start', data: { turn: 2 } },
      { seq: 5, type: 'user/message', data: { id: 'msg-2', content: [{ type: 'text', text: 'change main.js to v2' }], source: { kind: 'user' } } },
      { seq: 6, type: 'tool/result', data: { turn: 2, step: 1 } },
      { seq: 7, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ]

    const liveSession = {
      id: 'sess-main',
      header: { id: 'sess-main', cwd: wsDir, version: 4, isSeeded: false },
      inheritedEventCount: 0,
      readEvents: () => sessionEvents,
    }
    const liveAgent = {
      id: 'sess-main',
      session: liveSession,
      cancel: () => {},
      whenIdle: async () => {},
    }

    const mockWorkspace = {
      id: 'ws-1',
      path: wsDir,
      get sessionIds() { return attached },
      attachSession: async (id) => { attached.unshift(id) },
      insertSessionBefore: async (id, before) => {
        const without = attached.filter(x => x !== id)
        const idx = without.indexOf(before)
        attached.length = 0
        attached.push(...without.slice(0, idx), id, ...without.slice(idx))
      },
    }

    const mockCtx = {
      on,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      get: () => undefined,
      inject: (deps, cb) => {
        if (deps.includes('connection')) {
          cb({
            connection: {
              rpc: {
                handle: (channel, handler) => {
                  assert.equal(channel, '/dsh-rewind')
                  rpcHandler = handler
                },
              },
            },
          })
        }
        if (deps.includes('commands')) {
          cb({
            commands: {
              register: (def) => { registeredCmd = def },
            },
          })
        }
      },
      sessions: {
        get: id => (id === 'sess-main' ? liveSession : undefined),
        flush: async () => {},
      },
      agents: {
        get: id => (id === 'sess-main' ? liveAgent : undefined),
      },
      workingDirectory: {
        get: () => wsDir,
        host: () => undefined,
      },
      fs: {
        processPath: p => p,
      },
      sessionPersistence: {
        stat: async () => undefined,
        create: async (header) => {
          persistedCreates.push(header)
          return { flush: async () => {}, close: async () => {} }
        },
      },
      sessionQuery: {
        observeSession: async () => ({
          header: liveSession.header,
          events: sessionEvents,
          projections: { values: { workingDirectory: wsDir, agentPreset: 'standard' } },
          data: {
            fork: async (childId, opts) => {
              forkedCalls.push({ childId, opts })
              return { close: async () => {} }
            },
          },
          [Symbol.dispose]() {},
        }),
      },
      sessionController: {
        resolveAgent: async (id) => {
          resolvedAgents.push(id)
          return {
            agent: {
              id,
              session: { id, inheritedEventCount: 3, readEvents: () => [] },
              model: { select: () => {} },
            },
          }
        },
      },
      workspaceRegistry: {
        list: () => [mockWorkspace],
        resolveByPath: async () => mockWorkspace,
        get pinnedSessionIds() { return pinned },
        pinSession: async (id) => { if (!pinned.includes(id)) pinned.unshift(id) },
        archiveSession: async (id) => { if (!archived.includes(id)) archived.push(id) },
        unarchiveSession: async (id) => {
          const i = archived.indexOf(id)
          if (i !== -1) archived.splice(i, 1)
        },
      },
    }

    applyHostPlugin(mockCtx, { storeRoot: store })
    assert.ok(rpcHandler, 'RPC handler registered')
    assert.ok(registeredCmd, '/undo command registered')

    // Emit Turn 2 start + user message + tool barrier + file mutation
    for (const fn of listeners.get('session/event') ?? []) {
      fn(liveSession, sessionEvents[4])
      fn(liveSession, sessionEvents[5])
    }
    const execObj = { agent: liveAgent, host: undefined }
    for (const fn of listeners.get('tools/pre-execute') ?? []) {
      await fn(execObj, async () => ({ kind: 'allow' }))
    }
    await writeFile(join(wsDir, 'main.js'), 'console.log("v2")\n')
    await writeFile(join(wsDir, 'extra.js'), 'export const x = 1\n')

    const ownerPeer = { principal: { kind: 'owner' } }
    const guestPeer = { principal: { kind: 'guest' } }

    // Non-owner must be rejected
    const denied = await rpcHandler('preview', { sessionId: 'sess-main', messageId: 'msg-2' }, new AbortController().signal, guestPeer)
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, 'rewind/forbidden')

    // Preview Turn 2
    const previewRes = await rpcHandler('preview', { sessionId: 'sess-main', messageId: 'msg-2' }, new AbortController().signal, ownerPeer)
    assert.equal(previewRes.ok, true)
    assert.equal(previewRes.value.hasChanges, true)
    assert.equal(previewRes.value.files.length, 2)
    assert.equal(previewRes.value.retractedText, 'change main.js to v2')

    // Execute Rewind Turn 2 with file restoration
    const execRes = await rpcHandler(
      'execute',
      { sessionId: 'sess-main', messageId: 'msg-2', restoreFiles: true },
      new AbortController().signal,
      ownerPeer,
    )
    assert.equal(execRes.ok, true)
    assert.equal(execRes.value.filesRestored, true)
    assert.equal(forkedCalls.length, 1)
    assert.equal(forkedCalls[0].opts.at, 2) // cut BEFORE seq 3 inbox splice!
    assert.equal(forkedCalls[0].opts.meta.origin, 'rewind')
    assert.equal(forkedCalls[0].opts.meta.parentSession, 'sess-main')
    assert.equal(archived.includes('sess-main'), true)
    assert.equal(pinned.includes(execRes.value.childSessionId), true)
    assert.equal(await readFile(join(wsDir, 'main.js'), 'utf8'), 'console.log("v1")\n')
    assert.equal(existsSync(join(wsDir, 'extra.js')), false)

    // Redo!
    const redoRes = await rpcHandler(
      'redo',
      { undoId: execRes.value.undoId },
      new AbortController().signal,
      ownerPeer,
    )
    assert.equal(redoRes.ok, true)
    assert.equal(redoRes.value.sessionId, 'sess-main')
    assert.equal(archived.includes('sess-main'), false)
    assert.equal(archived.includes(execRes.value.childSessionId), true)
    assert.equal(await readFile(join(wsDir, 'main.js'), 'utf8'), 'console.log("v2")\n')
    assert.equal(await readFile(join(wsDir, 'extra.js'), 'utf8'), 'export const x = 1\n')

    // /undo list slash command
    const listOut = await registeredCmd.handler({ agent: liveAgent, rawInput: ' list', signal: new AbortController().signal })
    assert.equal(listOut.kind, 'success')
    assert.ok(listOut.text.includes('Turn 2'))

    console.log('PASS: End-to-End Host Plugin (hooks -> RPC preview -> rewind fork -> file restore -> Redo -> /undo)')
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

async function main() {
  await testTier1GitRepo()
  await testTier2ShadowGitNonGitDir()
  testRewindTargetResolution()
  await testClientBundleContract()
  await testEndToEndHostPluginRpcAndCommand()
  assert.equal(typeof applyHostPlugin, 'function')
  console.log('ALL TESTS PASSED')
}

await main()
