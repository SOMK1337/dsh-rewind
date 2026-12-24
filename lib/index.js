import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SnapshotManager } from './snapshots.js'

export const name = 'dsh-rewind'

export const inject = [
  'sessions',
  'agents',
  'sessionQuery',
  'sessionPersistence',
  'sessionController',
  'workspaceRegistry',
  'workingDirectory',
  'fs',
]

const RPC_CHANNEL = '/dsh-rewind'

function isTopLevelSession(session) {
  if (!session?.header) return false
  if (session.header.origin === 'subagent') return false
  if ((session.header.delegationDepth ?? 0) > 0) return false
  return true
}

function extractUserText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function lastUserTitleFromEvents(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type === 'session/title' && ev.data?.title) {
      return ev.data
    }
  }
  return undefined
}

/**
 * Locate the target human user/message event and compute the exact cut boundary
 * strictly before the message entered the inbox / turn.
 */
export function resolveRewindTarget(events, query = {}) {
  const { messageId, seq, turn } = query
  let targetIdx = -1

  if (typeof messageId === 'string' && messageId.length > 0) {
    targetIdx = events.findIndex(
      e => e.type === 'user/message' && e.data?.id === messageId,
    )
  }
  if (targetIdx === -1 && typeof seq === 'number') {
    targetIdx = events.findIndex(
      e => e.type === 'user/message' && e.seq === seq,
    )
  }
  if (targetIdx === -1 && typeof turn === 'number') {
    let curTurn = null
    for (let i = 0; i < events.length; i++) {
      const e = events[i]
      if (e.type === 'turn/start') curTurn = e.data?.turn ?? null
      if (curTurn === turn && e.type === 'user/message' && e.data?.source?.kind === 'user') {
        targetIdx = i
        break
      }
    }
  }
  // Fallback: latest human user/message
  if (targetIdx === -1 && messageId === undefined && seq === undefined && turn === undefined) {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e.type === 'user/message' && e.data?.source?.kind === 'user') {
        targetIdx = i
        break
      }
    }
  }

  if (targetIdx === -1) return undefined

  const targetEvent = events[targetIdx]
  const targetMessageId = targetEvent.data?.id

  // Find enclosing turn/start
  let turnStartIdx = -1
  let targetTurn = typeof turn === 'number' ? turn : undefined
  for (let i = targetIdx; i >= 0; i--) {
    if (events[i].type === 'turn/start') {
      turnStartIdx = i
      targetTurn = events[i].data?.turn
      break
    }
  }

  // Find the inbox splice that queued this exact message before turn/start so the
  // rewound session does NOT inherit the retracted message in its pending queue.
  let cutBeforeIdx = turnStartIdx !== -1 ? turnStartIdx : targetIdx
  if (targetMessageId) {
    for (let i = cutBeforeIdx - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev.type === 'turn/end') break
      if (
        ev.type === 'agent/inbox/spliced'
        && Array.isArray(ev.data?.inserted)
        && ev.data.inserted.some(m => m?.id === targetMessageId)
      ) {
        cutBeforeIdx = i
        break
      }
    }
  }

  // Walk back past any other open-turn events if cutBeforeIdx fell mid-turn
  let cutBoundary = cutBeforeIdx - 1
  if (cutBoundary >= 0) {
    let openTurn = false
    let lastTurnEnd = -1
    for (let i = 0; i <= cutBoundary; i++) {
      if (events[i].type === 'turn/start') openTurn = true
      else if (events[i].type === 'turn/end') {
        openTurn = false
        lastTurnEnd = i
      }
    }
    if (openTurn) {
      cutBoundary = lastTurnEnd
    }
  }

  let hasPriorHumanMessage = false
  for (let i = 0; i <= cutBoundary; i++) {
    const ev = events[i]
    if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
      hasPriorHumanMessage = true
      break
    }
  }

  return {
    targetEvent,
    targetSeq: targetEvent.seq,
    targetMessageId,
    targetTurn,
    turnStartSeq: turnStartIdx !== -1 ? events[turnStartIdx].seq : targetEvent.seq,
    cutBoundary,
    hasPriorHumanMessage,
    retractedText: extractUserText(targetEvent.data?.content),
  }
}

async function saveUndoRecord(storeRoot, record) {
  const dir = join(storeRoot, 'undos')
  await mkdir(dir, { recursive: true })
  const filePath = join(dir, `${record.undoId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
  await writeFile(filePath, JSON.stringify(record, null, 2) + '\n', 'utf8')
}

async function loadUndoRecord(storeRoot, undoId) {
  const filePath = join(storeRoot, 'undos', `${String(undoId).replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
  try {
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return undefined
    throw error
  }
}

function disposeObservation(obs) {
  try {
    if (obs && typeof obs[Symbol.dispose] === 'function') obs[Symbol.dispose]()
    else if (obs && typeof obs.dispose === 'function') obs.dispose()
  } catch {}
}

export function apply(ctx, config = {}) {
  const snapshots = new SnapshotManager({
    storeRoot: config?.storeRoot,
    maxCasBytes: config?.maxCasBytes,
    maxShadowFiles: config?.maxShadowFiles,
  })

  const activeTurns = new Map() // sessionId -> { turn, cwd, hasToolActivity }
  const execToSession = new WeakMap() // ToolExecution -> { sessionId, turn }
  const lastUndoByChild = new Map() // childSessionId -> undoRecord
  const undoLocks = new Set() // sessionId currently executing undo/redo

  const resolveHeader = async (sessionId) => {
    const live = ctx.sessions.get(sessionId)
    if (live) {
      return {
        ...live.header,
        inheritedEventCount: live.inheritedEventCount,
      }
    }
    const stat = await ctx.sessionPersistence.stat(sessionId).catch(() => undefined)
    if (stat?.header) {
      return {
        ...stat.header,
        inheritedEventCount: stat.inheritedEventCount ?? 0,
      }
    }
    return undefined
  }

  // --- 1. Turn & File Snapshot Tracking Hooks ---

  ctx.on('session/event', (session, event) => {
    if (!isTopLevelSession(session)) return
    const remoteHost = ctx.workingDirectory.host(session)
    if (remoteHost !== undefined) return

    if (event.type === 'turn/start') {
      const turn = event.data?.turn
      const cwd = ctx.workingDirectory.get(session) || session.header.cwd
      activeTurns.set(session.id, { turn, cwd, hasToolActivity: false })
      void snapshots.recordTurnStart(session.id, {
        turn,
        turnStartSeq: event.seq,
        cwd,
        parentSession: session.header.parentSession,
        inheritedEventCount: session.inheritedEventCount,
      }).catch((err) => {
        ctx.logger.warn('dsh-rewind: failed to capture turn-start snapshot for %s turn %s: %s', session.id, turn, err)
      })
      return
    }

    if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      const open = activeTurns.get(session.id)
      void snapshots.bindUserMessage(session.id, {
        turn: open?.turn,
        userMessageSeq: event.seq,
        userMessageId: event.data.id,
      }).catch((err) => {
        ctx.logger.warn('dsh-rewind: failed to bind user message %s: %s', event.data?.id, err)
      })
      return
    }

    if (event.type === 'tool/result') {
      const open = activeTurns.get(session.id)
      if (open) open.hasToolActivity = true
      return
    }

    if (event.type === 'workspace-root/change') {
      const open = activeTurns.get(session.id)
      if (open && event.data?.cwd) {
        open.cwd = event.data.cwd
      }
      return
    }

    if (event.type === 'turn/end') {
      const open = activeTurns.get(session.id)
      activeTurns.delete(session.id)
      if (open?.hasToolActivity) {
        void snapshots.recordTurnEnd(session.id, event.data?.turn ?? open.turn, open.cwd).catch(() => {})
      }
    }
  })

  // Barrier: wait for turn-start snapshot before ANY tool (including bash/pwsh) touches disk
  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec?.agent
    if (agent && exec.host === undefined && isTopLevelSession(agent.session)) {
      const remoteHost = ctx.workingDirectory.host(agent.session)
      if (remoteHost === undefined) {
        const open = activeTurns.get(agent.session.id)
        if (open) {
          execToSession.set(exec, { sessionId: agent.session.id, turn: open.turn })
          await snapshots.settleSession(agent.session.id).catch(() => {})
        }
      }
    }
    return next()
  })

  // Supplement: capture gitignored / out-of-repo / non-git files right before file-tool mutation
  for (const intentEvent of ['fs/write-intent', 'fs/edit-intent', 'fs/delete-intent']) {
    ctx.on(intentEvent, async (target, actor, next) => {
      const intent = await next()
      if (actor && actor.host === undefined) {
        const info = execToSession.get(actor)
        if (info) {
          try {
            const absPath = ctx.fs.processPath(target)
            await snapshots.recordPreMutationCapture(info.sessionId, info.turn, absPath)
          } catch (err) {
            ctx.logger.warn('dsh-rewind: pre-mutation capture failed: %s', err)
          }
        }
      }
      return intent
    }, { prepend: true })
  }

  // --- 2. Core Rewind Preview, Execute & Redo Operations ---

  async function findWorkspaceForSession(sessionId, cwd) {
    for (const ws of ctx.workspaceRegistry.list()) {
      if (ws.sessionIds.includes(sessionId)) return ws
    }
    if (cwd) {
      return await ctx.workspaceRegistry.resolveByPath(cwd).catch(() => undefined)
    }
    return undefined
  }

  async function buildPreview(payload, signal) {
    const { sessionId, messageId, seq, turn } = payload ?? {}
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new Error('sessionId is required')
    }

    const liveAgent = ctx.agents.get(sessionId)
    if (liveAgent) {
      await ctx.sessions.flush(liveAgent.session).catch(() => {})
    }

    const obs = await ctx.sessionQuery.observeSession(sessionId, { signal })
    try {
      if (obs.header.origin === 'subagent') {
        throw new Error('Subagent sessions cannot be rewound directly.')
      }
      const resolved = resolveRewindTarget(obs.events, { messageId, seq, turn })
      if (!resolved) {
        throw new Error('Target message not found in session log.')
      }

      const filePreview = await snapshots.previewRevert(
        sessionId,
        {
          turn: resolved.targetTurn,
          userMessageSeq: resolved.targetSeq,
          userMessageId: resolved.targetMessageId,
        },
        { resolveHeader, signal },
      )

      return {
        sessionId,
        targetTurn: resolved.targetTurn,
        targetSeq: resolved.targetSeq,
        targetMessageId: resolved.targetMessageId,
        hasPriorHumanMessage: resolved.hasPriorHumanMessage,
        retractedText: resolved.retractedText,
        available: filePreview.available,
        hasChanges: filePreview.hasChanges,
        coverage: filePreview.coverage,
        cwd: filePreview.cwd ?? obs.header.cwd ?? null,
        reason: filePreview.reason ?? null,
        totalAdded: filePreview.totalAdded,
        totalDeleted: filePreview.totalDeleted,
        files: filePreview.files.map(f => ({
          path: f.path,
          display: f.display,
          status: f.status,
          action: f.action,
          added: f.added,
          deleted: f.deleted,
          binary: Boolean(f.binary),
          oversized: Boolean(f.oversized),
        })),
      }
    } finally {
      disposeObservation(obs)
    }
  }

  async function executeRewind(payload, signal) {
    const {
      sessionId,
      messageId,
      seq,
      turn,
      restoreFiles = true,
    } = payload ?? {}

    if (typeof sessionId !== 'string' || !sessionId) {
      throw new Error('sessionId is required')
    }
    if (undoLocks.has(sessionId)) {
      throw new Error('A rewind operation is already in progress for this session.')
    }
    undoLocks.add(sessionId)

    try {
      // 1. Stop any active run on the source session and flush to disk
      const liveAgent = ctx.agents.get(sessionId)
      if (liveAgent) {
        try {
          liveAgent.cancel({ kind: 'user' }, { keepInbox: false })
        } catch {}
        await liveAgent.whenIdle().catch(() => {})
        await ctx.sessions.flush(liveAgent.session)
      }

      // 2. Observe full source history
      const obs = await ctx.sessionQuery.observeSession(sessionId, { signal })
      let childId
      let resolved
      let cwd
      let agentPreset
      let modelSelection
      let sourceTitle
      let fileResult = null

      try {
        if (obs.header.origin === 'subagent') {
          throw new Error('Subagent sessions cannot be rewound directly.')
        }
        resolved = resolveRewindTarget(obs.events, { messageId, seq, turn })
        if (!resolved) {
          throw new Error('Target message not found in session log.')
        }

        cwd = obs.projections?.values?.workingDirectory ?? obs.header.cwd
        agentPreset = obs.projections?.values?.agentPreset ?? obs.header.agentPreset
        modelSelection = obs.projections?.values?.modelSelection ?? undefined
        sourceTitle = lastUserTitleFromEvents(obs.events)

        // 3. Restore workspace files if requested
        if (restoreFiles) {
          fileResult = await snapshots.restoreToCheckpoint(
            sessionId,
            {
              turn: resolved.targetTurn,
              userMessageSeq: resolved.targetSeq,
              userMessageId: resolved.targetMessageId,
            },
            { resolveHeader, signal, kind: 'undo' },
          )
        }

        // 4. Create the native `origin: 'rewind'` replacement session
        childId = `session-${randomUUID()}`
        if (resolved.hasPriorHumanMessage && resolved.cutBoundary >= 0) {
          const childData = await obs.data.fork(childId, {
            at: resolved.cutBoundary,
            meta: {
              origin: 'rewind',
              parentSession: sessionId,
              ...(agentPreset ? { agentPreset } : {}),
            },
          })
          await childData.close()
        } else {
          // Rewinding Turn 1 -> create a clean empty `origin: 'rewind'` session
          const handle = await ctx.sessionPersistence.create({
            version: 4,
            id: childId,
            createdAt: Date.now(),
            ...(cwd ? { cwd } : {}),
            parentSession: sessionId,
            isSeeded: false,
            origin: 'rewind',
            delegationDepth: 0,
            ...(agentPreset ? { agentPreset } : {}),
          }, { signal })
          await handle.flush({ signal })
          await handle.close()
        }
      } finally {
        disposeObservation(obs)
      }

      // 5. Activate child via SessionController so it gets official ownership, presets & UI broadcasts
      const activated = await ctx.sessionController.resolveAgent(childId)
      if ('error' in activated) {
        throw activated.error
      }
      const childAgent = activated.agent

      // Preserve model selection on clean Turn-1 rewind
      if (!resolved.hasPriorHumanMessage && modelSelection?.provider && modelSelection?.model) {
        try {
          childAgent.model?.select?.(modelSelection)
        } catch {}
      }

      // Preserve explicit user title when rewinding mid-conversation
      if (resolved.hasPriorHumanMessage && sourceTitle?.source?.kind === 'user' && sourceTitle.title) {
        const titles = ctx.get('sessionTitle')
        try {
          const existingTitle = lastUserTitleFromEvents(childAgent.session.readEvents?.() ?? [])
          if (!existingTitle || existingTitle.title !== sourceTitle.title) {
            titles?.rename?.(childAgent.session, sourceTitle.title)
          }
        } catch {}
      }

      // Record snapshot lineage link on childId immediately so chained undos work seamlessly
      const childRecord = await snapshots.ensureSessionRecord(childId, {
        parentSession: sessionId,
        inheritedEventCount: childAgent.session.inheritedEventCount,
      })
      await snapshots.saveSessionRecord(childRecord)

      // 6. Place childId at the exact sidebar slot of sourceId and archive sourceId
      const workspace = await findWorkspaceForSession(sessionId, cwd)
      const wasPinned = ctx.workspaceRegistry.pinnedSessionIds.includes(sessionId)

      if (workspace) {
        await workspace.attachSession(childId)
        await workspace.insertSessionBefore(childId, sessionId).catch(() => {})
      }
      if (wasPinned) {
        await ctx.workspaceRegistry.pinSession(childId).catch(() => {})
      }
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })

      // 7. Persist durable undo record for 1-click Redo
      const undoId = `undo-${Date.now()}-${randomUUID().slice(0, 8)}`
      const undoRecord = {
        version: 1,
        undoId,
        createdAt: Date.now(),
        sourceSessionId: sessionId,
        childSessionId: childId,
        targetTurn: resolved.targetTurn ?? null,
        restoreId: fileResult?.restoreId ?? null,
        wasPinned,
        workspaceId: workspace?.id ?? null,
      }
      await saveUndoRecord(snapshots.storeRoot, undoRecord)
      lastUndoByChild.set(childId, undoRecord)

      return {
        undoId,
        sourceSessionId: sessionId,
        childSessionId: childId,
        targetTurn: resolved.targetTurn ?? null,
        retractedText: resolved.retractedText,
        filesRestored: Boolean(restoreFiles && fileResult?.restoreId),
        restoredCount: fileResult?.restoredCount ?? 0,
        deletedCount: fileResult?.deletedCount ?? 0,
        recreatedCount: fileResult?.recreatedCount ?? 0,
        warnings: fileResult?.warnings ?? [],
        failed: fileResult?.failed ?? [],
      }
    } finally {
      undoLocks.delete(sessionId)
    }
  }

  async function executeRedo(payload, signal) {
    const { undoId, sessionId } = payload ?? {}
    let record = undoId ? await loadUndoRecord(snapshots.storeRoot, undoId) : undefined
    if (!record && sessionId) {
      record = lastUndoByChild.get(sessionId)
    }
    if (!record) {
      throw new Error('No reversible undo record found.')
    }

    const lockKey = record.childSessionId
    if (undoLocks.has(lockKey)) {
      throw new Error('A rewind/redo operation is already in progress.')
    }
    undoLocks.add(lockKey)

    try {
      // Stop any running turn on child
      const liveChild = ctx.agents.get(record.childSessionId)
      if (liveChild) {
        try {
          liveChild.cancel({ kind: 'user' }, { keepInbox: false })
        } catch {}
        await liveChild.whenIdle().catch(() => {})
        await ctx.sessions.flush(liveChild.session).catch(() => {})
      }

      // Restore files from backupSnapshot if files were reverted
      let fileResult = null
      if (record.restoreId) {
        fileResult = await snapshots.redoRestore(record.restoreId, { signal })
      }

      // Unarchive original session, restore pin, archive rewind child
      await ctx.workspaceRegistry.unarchiveSession(record.sourceSessionId)
      if (record.wasPinned) {
        await ctx.workspaceRegistry.pinSession(record.sourceSessionId).catch(() => {})
      }
      await ctx.workspaceRegistry.archiveSession(record.childSessionId, { stopActivity: true }).catch(() => {})
      await ctx.sessionController.resolveAgent(record.sourceSessionId).catch(() => {})

      lastUndoByChild.delete(record.childSessionId)

      return {
        undoId: record.undoId,
        sessionId: record.sourceSessionId,
        archivedChildId: record.childSessionId,
        filesRestored: Boolean(record.restoreId),
        restoredCount: fileResult?.restoredCount ?? 0,
        deletedCount: fileResult?.deletedCount ?? 0,
        recreatedCount: fileResult?.recreatedCount ?? 0,
        warnings: fileResult?.warnings ?? [],
        failed: fileResult?.failed ?? [],
      }
    } finally {
      undoLocks.delete(lockKey)
    }
  }

  // --- 3. Authenticated Connection RPC Channel (/dsh-rewind/*) ---

  ctx.inject(['connection', 'webServer'], (webCtx) => {
    webCtx.connection.rpc.handle(RPC_CHANNEL, async (endpoint, payload, signal, peer) => {
      if (peer?.principal?.kind !== 'owner') {
        return {
          ok: false,
          error: {
            code: 'rewind/forbidden',
            message: 'Only the Host owner may rewind sessions and files.',
            details: {},
          },
        }
      }

      try {
        if (endpoint === 'preview') {
          return { ok: true, value: await buildPreview(payload, signal) }
        }
        if (endpoint === 'execute') {
          return { ok: true, value: await executeRewind(payload, signal) }
        }
        if (endpoint === 'redo') {
          return { ok: true, value: await executeRedo(payload, signal) }
        }
        if (endpoint === 'status') {
          const sid = payload?.sessionId
          const turns = typeof sid === 'string'
            ? await snapshots.collectLineageTurns(sid, resolveHeader)
            : []
          const lastUndo = typeof sid === 'string' ? lastUndoByChild.get(sid) ?? null : null
          return {
            ok: true,
            value: {
              turns: turns.map(t => ({
                turn: t.turn,
                userMessageSeq: t.userMessageSeq,
                userMessageId: t.userMessageId,
                coverage: t.coverage,
                createdAt: t.createdAt,
              })),
              lastUndo: lastUndo ? { undoId: lastUndo.undoId, sourceSessionId: lastUndo.sourceSessionId } : null,
            },
          }
        }
        return {
          ok: false,
          error: { code: 'rewind/not-found', message: `Unknown rewind endpoint: ${endpoint}`, details: {} },
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger.warn('dsh-rewind: RPC %s failed: %s', endpoint, message)
        return {
          ok: false,
          error: {
            code: 'rewind/failed',
            message,
            details: {},
          },
        }
      }
    })
  })

  // --- 4. Slash Command (/undo) ---

  ctx.inject(['commands'], (cmdCtx) => {
    cmdCtx.commands.register({
      name: 'undo',
      description: '撤回对话并还原工作区文件更改（/undo [list | redo | <轮次号> | nofiles]）',
      input: { hint: '[list | redo | <turn>]' },
      async handler({ agent, rawInput, signal }) {
        const arg = rawInput.trim()
        const sessionId = agent.id

        if (arg === 'list') {
          const turns = await snapshots.collectLineageTurns(sessionId, resolveHeader)
          if (turns.length === 0) {
            return { kind: 'success', text: '当前会话尚无已记录的文件快照轮次。' }
          }
          const lines = turns.map(t =>
            `Turn ${t.turn} (seq=${t.userMessageSeq ?? '?'}, 模式=${t.coverage}, 目录=${t.cwd || '-'})`,
          )
          return { kind: 'success', text: `可回滚快照列表：\n${lines.join('\n')}` }
        }

        if (arg === 'redo') {
          try {
            const res = await executeRedo({ sessionId }, signal)
            const total = res.restoredCount + res.deletedCount + res.recreatedCount
            return {
              kind: 'success',
              text: `已恢复撤销，切换回原会话 ${res.sessionId}${res.filesRestored ? `（还原 ${total} 个文件）` : ''}。`,
            }
          } catch (error) {
            return { kind: 'error', text: `恢复撤销失败：${error instanceof Error ? error.message : String(error)}` }
          }
        }

        const restoreFiles = !/\bnofiles\b/i.test(arg)
        const numMatch = /\b(\d+)\b/.exec(arg)
        const turn = numMatch ? Number.parseInt(numMatch[1], 10) : undefined

        try {
          const res = await executeRewind({ sessionId, turn, restoreFiles }, signal)
          const totalFiles = res.restoredCount + res.deletedCount + res.recreatedCount
          const fileMsg = res.filesRestored
            ? `，已还原 ${totalFiles} 个文件更改（恢复 ${res.restoredCount} / 删除新增 ${res.deletedCount} / 重建 ${res.recreatedCount}）`
            : '（未修改文件）'
          return {
            kind: 'success',
            text: `已撤回至 Turn ${res.targetTurn ?? '?'} 之前${fileMsg}。新会话：${res.childSessionId}`,
          }
        } catch (error) {
          return { kind: 'error', text: `撤回失败：${error instanceof Error ? error.message : String(error)}` }
        }
      },
    })
  })

  ctx.logger.info('dsh-rewind: initialized (store=%s)', snapshots.storeRoot)
}
