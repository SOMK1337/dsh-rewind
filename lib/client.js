window.__ModuleLoader__.load({
  id: 'dsh-rewind',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
    const clientStore = require('@deepseek-ai/dsh-client-store')

    const { createElement: h, Fragment, useCallback, useEffect } = React
    const {
      Modal,
      Checkbox,
      Button,
      Tooltip,
      Toast,
      IconWarningOutlineRegular,
    } = primitives
    const { createSnapshotStore } = clientStore

    const NS = 'dsh-rewind'
    const RPC_CHANNEL = '/dsh-rewind'

    const zh = {
      'action.undo': '撤销到此消息之前',
      'modal.title': '确认撤销',
      'modal.close': '关闭',
      'modal.cancel': '取消',
      'modal.confirm': '确认 ↵',
      'modal.confirming': '撤销中...',
      'modal.loading': '正在检查工作区文件更改...',
      'modal.noChanges': '此撤销操作不会产生任何代码更改。',
      'modal.hasChanges': '此撤销操作将撤回该消息及之后的对话，并可还原以下 {count} 个文件的更改：',
      'modal.noSnapshot': '此消息发送于快照记录之前，暂无可还原的文件快照；仍可撤回对话内容。',
      'modal.checkbox.restoreFiles': '还原文件更改',
      'modal.checkbox.putBack': '将该消息内容放回输入框',
      'modal.coverage.fileToolsOnly': '当前目录未使用 Git 快照，仅追踪文件编辑工具修改过的文件。',
      'modal.badge.delete': '删除新增',
      'modal.badge.restore': '恢复修改',
      'modal.badge.recreate': '重新创建',
      'modal.badge.binary': '二进制',
      'modal.badge.oversized': '超大跳过',
      'toast.undoneNoFiles': '已撤回该消息及之后的对话',
      'toast.undoneWithFiles': '已撤回对话并还原 {count} 个文件更改',
      'toast.redoAction': '恢复撤销',
      'toast.redoneNoFiles': '已恢复撤销前的对话',
      'toast.redoneWithFiles': '已恢复撤销前的对话及 {count} 个文件更改',
      'toast.redoFailed': '恢复撤销失败：{message}',
      'error.generic': '操作失败：{message}',
    }

    const en = {
      'action.undo': 'Undo to before this message',
      'modal.title': 'Confirm Undo',
      'modal.close': 'Close',
      'modal.cancel': 'Cancel',
      'modal.confirm': 'Confirm ↵',
      'modal.confirming': 'Undoing...',
      'modal.loading': 'Checking workspace file changes...',
      'modal.noChanges': 'This undo action will not make any code changes.',
      'modal.hasChanges': 'This will rewind this message and later turns, and can restore changes in {count} file(s):',
      'modal.noSnapshot': 'No file snapshot was recorded for this message; conversation rewind is still available.',
      'modal.checkbox.restoreFiles': 'Restore file changes',
      'modal.checkbox.putBack': 'Put message text back in input box',
      'modal.coverage.fileToolsOnly': 'Using file-tool snapshot mode for this directory (shell edits are not tracked).',
      'modal.badge.delete': 'Delete added',
      'modal.badge.restore': 'Restore',
      'modal.badge.recreate': 'Recreate',
      'modal.badge.binary': 'Binary',
      'modal.badge.oversized': 'Oversized',
      'toast.undoneNoFiles': 'Rewound message and following turns',
      'toast.undoneWithFiles': 'Rewound conversation and restored {count} file(s)',
      'toast.redoAction': 'Redo',
      'toast.redoneNoFiles': 'Restored previous conversation',
      'toast.redoneWithFiles': 'Restored previous conversation and {count} file(s)',
      'toast.redoFailed': 'Redo failed: {message}',
      'error.generic': 'Operation failed: {message}',
    }

    function fmt(template, vars) {
      if (!vars) return template
      return String(template).replace(/\{(\w+)\}/g, (_, k) =>
        Object.hasOwn(vars, k) ? String(vars[k]) : `{${k}}`,
      )
    }

    function UndoArrowIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.35',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M5.75 7.75 2.75 4.75l3-3' }),
        h('path', { d: 'M3 4.75h6.25a3.75 3.75 0 1 1 0 7.5H6' }),
      )
    }

    function UserUndoButton(props) {
      const { sessionId, messageId, useChat, useSession, openRewind, t } = props

      const isSubagent = useSession((s) => s != null && s.subagent !== null)
      const userNode = useChat((snapshot) => {
        if (!snapshot || !snapshot.nodes) return undefined
        for (const node of snapshot.nodes.values()) {
          if (node.kind === 'user' && node.data && node.data.messageId === messageId) {
            return node
          }
        }
        return undefined
      })

      const onClick = useCallback(() => {
        if (!userNode) return
        const turn = userNode.location && userNode.location.turn
          ? userNode.location.turn.turn
          : undefined
        openRewind({
          sessionId,
          messageId,
          seq: userNode.data ? userNode.data.seq : undefined,
          turn,
        })
      }, [openRewind, sessionId, messageId, userNode])

      if (isSubagent || !userNode) return null

      const label = t('action.undo')
      return h(
        Tooltip,
        { label, side: 'bottom' },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-rw-action',
            'aria-label': label,
            onClick,
          },
          h(UndoArrowIcon),
        ),
      )
    }

    function FileDiffList({ files, t }) {
      return h(
        'div',
        { className: 'dsh-rw-file-list' },
        files.map((file) => {
          const badgeKey = file.oversized
            ? 'modal.badge.oversized'
            : file.action === 'delete'
              ? 'modal.badge.delete'
              : file.action === 'recreate'
                ? 'modal.badge.recreate'
                : 'modal.badge.restore'
          const badgeClass = file.oversized
            ? 'dsh-rw-badge dsh-rw-badge-warn'
            : file.action === 'delete'
              ? 'dsh-rw-badge dsh-rw-badge-del'
              : file.action === 'recreate'
                ? 'dsh-rw-badge dsh-rw-badge-add'
                : 'dsh-rw-badge dsh-rw-badge-mod'

          const statsNodes = []
          if (file.binary) {
            statsNodes.push(
              h('span', { key: 'bin', className: 'dsh-rw-stat-muted' }, t('modal.badge.binary')),
            )
          } else {
            if (file.added > 0) {
              statsNodes.push(
                h('span', { key: 'add', className: 'dsh-rw-stat-add' }, `+${file.added}`),
              )
            }
            if (file.deleted > 0) {
              statsNodes.push(
                h('span', { key: 'del', className: 'dsh-rw-stat-del' }, `-${file.deleted}`),
              )
            }
          }

          return h(
            'div',
            { key: file.path, className: 'dsh-rw-file-row', title: file.display },
            h('span', { className: badgeClass }, t(badgeKey)),
            h('span', { className: 'dsh-rw-file-path' }, file.display),
            statsNodes.length > 0 ? h('span', { className: 'dsh-rw-file-stats' }, statsNodes) : null,
          )
        }),
      )
    }

    function RewindOverlay(props) {
      const {
        useDialog,
        useToast,
        setRestoreFiles,
        setPutBack,
        closeDialog,
        confirmDialog,
        dismissToast,
        runRedo,
        t,
      } = props

      const dialog = useDialog((s) => s)
      const toast = useToast((s) => s)

      const onKeyDownCapture = useCallback((event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
          if (dialog.open && !dialog.loading && !dialog.busy) {
            const tag = event.target && event.target.tagName
            if (tag !== 'BUTTON') {
              event.preventDefault()
              confirmDialog()
            }
          }
        }
      }, [dialog.open, dialog.loading, dialog.busy, confirmDialog])

      let description = ''
      if (dialog.loading) {
        description = t('modal.loading')
      } else if (dialog.preview) {
        if (!dialog.preview.available) {
          description = t('modal.noSnapshot')
        } else if (!dialog.preview.hasChanges) {
          description = t('modal.noChanges')
        } else {
          description = fmt(t('modal.hasChanges'), { count: dialog.preview.files.length })
        }
      }

      const canToggleFiles = !dialog.loading && !dialog.busy && (!dialog.preview || dialog.preview.available)
      const showFileList = !dialog.loading && dialog.preview && dialog.preview.hasChanges && dialog.preview.files.length > 0
      const showFileToolsHint = !dialog.loading && dialog.preview && dialog.preview.coverage === 'file-tools-only' && dialog.preview.available

      const footer = h(
        'div',
        { className: 'dsh-rw-footer' },
        h(
          Button,
          {
            variant: 'ghost',
            disabled: dialog.busy,
            onClick: closeDialog,
          },
          t('modal.cancel'),
        ),
        h(
          Button,
          {
            variant: 'primary',
            disabled: dialog.loading || dialog.busy || Boolean(dialog.fatalError),
            onClick: confirmDialog,
            'data-modal-autofocus': true,
          },
          dialog.busy ? t('modal.confirming') : t('modal.confirm'),
        ),
      )

      return h(
        Fragment,
        null,
        h(
          Modal,
          {
            open: dialog.open,
            onClose: dialog.busy ? () => {} : closeDialog,
            title: t('modal.title'),
            closeLabel: t('modal.close'),
            description,
            footer,
            className: 'dsh-rw-modal',
            onKeyDownCapture,
          },
          h(
            'div',
            { className: 'dsh-rw-body' },
            showFileList ? h(FileDiffList, { files: dialog.preview.files, t }) : null,
            showFileToolsHint
              ? h('p', { className: 'dsh-rw-hint' }, t('modal.coverage.fileToolsOnly'))
              : null,
            h(
              'div',
              { className: 'dsh-rw-checks' },
              h(Checkbox, {
                checked: dialog.preview && !dialog.preview.available ? false : dialog.restoreFiles,
                disabled: !canToggleFiles,
                onChange: setRestoreFiles,
                label: t('modal.checkbox.restoreFiles'),
              }),
              h(Checkbox, {
                checked: dialog.putBackInInput,
                disabled: dialog.busy,
                onChange: setPutBack,
                label: t('modal.checkbox.putBack'),
              }),
            ),
            dialog.error
              ? h('p', { className: 'dsh-rw-error', role: 'alert' }, dialog.error)
              : null,
          ),
        ),
        toast
          ? h(Toast, {
            key: toast.seq,
            text: toast.text,
            tone: toast.tone === 'success' ? 'success' : undefined,
            icon: toast.tone === 'error' ? h(IconWarningOutlineRegular) : undefined,
            holdMs: toast.holdMs ?? 8000,
            actions: toast.undoId
              ? [{
                prefix: ' ',
                label: t('toast.redoAction'),
                onClick: () => runRedo(toast.undoId, toast.seq),
              }]
              : undefined,
            onDone: () => dismissToast(toast.seq),
          })
          : null,
      )
    }

    const INITIAL_DIALOG = Object.freeze({
      open: false,
      loading: false,
      busy: false,
      target: null,
      preview: null,
      restoreFiles: true,
      putBackInInput: true,
      error: null,
      fatalError: false,
    })

    exports.name = 'dsh-rewind'
    exports.inject = ['slots', 'sessions', 'connection', 'uiWorkspace', 'locale']

    exports.apply = function apply(ctx) {
      ctx.effect(
        () => ctx.locale.register(NS, { zh, en }),
        'dsh-rewind: locale dictionaries',
      )

      const dialogStore = createSnapshotStore(INITIAL_DIALOG)
      const toastStore = createSnapshotStore(null)
      let toastSeq = 0
      let previewAbort = null

      function showToast(payload) {
        toastSeq += 1
        toastStore.set({ ...payload, seq: toastSeq })
      }

      function dismissToast(seq) {
        const cur = toastStore.getSnapshot()
        if (cur && cur.seq === seq) toastStore.set(null)
      }

      function translate(key, vars) {
        try {
          const active = typeof ctx.locale.getLocale === 'function'
            ? ctx.locale.getLocale().active
            : 'zh'
          const dict = String(active).toLowerCase().startsWith('zh') ? zh : en
          return fmt(dict[key] ?? en[key] ?? zh[key] ?? key, vars)
        } catch {
          return fmt(zh[key] ?? key, vars)
        }
      }

      function prefillDraft(sessionId, text) {
        if (!text) return
        const conv = ctx.get ? ctx.get('conversation') : ctx.conversation
        if (!conv || !conv.input || typeof conv.input.requestDraftInitialization !== 'function') return
        let attempts = 0
        const tryApply = () => {
          attempts += 1
          try {
            const binding = ctx.sessions.binding(sessionId)
            if (binding) {
              conv.input.requestDraftInitialization(binding, {
                prompt: text,
                whenDraftExists: 'replace',
              })
              return
            }
          } catch {
            // Session binding may not be retained yet right after openSession
          }
          if (attempts < 12) {
            setTimeout(tryApply, 60)
          }
        }
        setTimeout(tryApply, 40)
      }

      function closeDialog() {
        if (previewAbort) {
          previewAbort.abort()
          previewAbort = null
        }
        dialogStore.set(INITIAL_DIALOG)
      }

      function openRewind(target) {
        if (previewAbort) {
          previewAbort.abort()
          previewAbort = null
        }
        const ac = new AbortController()
        previewAbort = ac

        dialogStore.set({
          open: true,
          loading: true,
          busy: false,
          target,
          preview: null,
          restoreFiles: true,
          putBackInInput: true,
          error: null,
          fatalError: false,
        })

        ctx.connection.rpc
          .call(RPC_CHANNEL, 'preview', target, ac.signal)
          .then((res) => {
            if (previewAbort !== ac || ac.signal.aborted) return
            if (!res.ok) {
              dialogStore.set({
                ...dialogStore.getSnapshot(),
                loading: false,
                error: fmt(translate('error.generic'), { message: res.error.message }),
                fatalError: true,
              })
              return
            }
            const preview = res.value
            dialogStore.set({
              ...dialogStore.getSnapshot(),
              loading: false,
              preview,
              restoreFiles: Boolean(preview.available),
              error: null,
              fatalError: false,
            })
          })
          .catch((err) => {
            if (previewAbort !== ac || ac.signal.aborted) return
            const msg = err instanceof Error ? err.message : String(err)
            dialogStore.set({
              ...dialogStore.getSnapshot(),
              loading: false,
              error: fmt(translate('error.generic'), { message: msg }),
              fatalError: true,
            })
          })
      }

      async function confirmDialog() {
        const state = dialogStore.getSnapshot()
        if (!state.open || state.loading || state.busy || !state.target) return
        dialogStore.set({ ...state, busy: true, error: null })

        try {
          const shouldRestoreFiles = Boolean(
            state.restoreFiles && state.preview && state.preview.available && state.preview.hasChanges,
          )
          const res = await ctx.connection.rpc.call(RPC_CHANNEL, 'execute', {
            ...state.target,
            restoreFiles: shouldRestoreFiles,
          })
          if (!res.ok) {
            dialogStore.set({
              ...dialogStore.getSnapshot(),
              busy: false,
              error: fmt(translate('error.generic'), { message: res.error.message }),
            })
            return
          }

          const data = res.value
          const putBack = state.putBackInInput
          closeDialog()

          await ctx.sessions.refresh().catch(() => {})
          ctx.uiWorkspace.openSession(data.childSessionId)

          if (putBack && data.retractedText) {
            prefillDraft(data.childSessionId, data.retractedText)
          }

          const totalFiles = (data.restoredCount || 0) + (data.deletedCount || 0) + (data.recreatedCount || 0)
          const text = data.filesRestored && totalFiles > 0
            ? translate('toast.undoneWithFiles', { count: totalFiles })
            : translate('toast.undoneNoFiles')

          showToast({
            tone: 'success',
            text,
            undoId: data.undoId,
            holdMs: 9000,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          dialogStore.set({
            ...dialogStore.getSnapshot(),
            busy: false,
            error: fmt(translate('error.generic'), { message: msg }),
          })
        }
      }

      async function runRedo(undoId, seq) {
        dismissToast(seq)
        try {
          const res = await ctx.connection.rpc.call(RPC_CHANNEL, 'redo', { undoId })
          if (!res.ok) {
            showToast({
              tone: 'error',
              text: translate('toast.redoFailed', { message: res.error.message }),
              holdMs: 6000,
            })
            return
          }
          const data = res.value
          await ctx.sessions.refresh().catch(() => {})
          ctx.uiWorkspace.openSession(data.sessionId)

          const totalFiles = (data.restoredCount || 0) + (data.deletedCount || 0) + (data.recreatedCount || 0)
          showToast({
            tone: 'success',
            text: data.filesRestored && totalFiles > 0
              ? translate('toast.redoneWithFiles', { count: totalFiles })
              : translate('toast.redoneNoFiles'),
            holdMs: 5000,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          showToast({
            tone: 'error',
            text: translate('toast.redoFailed', { message: msg }),
            holdMs: 6000,
          })
        }
      }

      // 1. User-message undo icon button right next to the Copy button
      ctx.slots.inject('conversation.chat.user-actions', () =>
        ctx.slots.register(
          {
            name: 'conversation.chat.user-actions',
            id: 'dsh-rewind',
            order: 10,
            locale: NS,
            inject: () => ({ openRewind }),
          },
          UserUndoButton,
        ),
      )

      // 2. Root-level confirmation Modal + persistent Redo Toast across session switches
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'dsh-rewind-overlay',
            order: 20,
            locale: NS,
            inject: () => ({
              hooks: {
                dialog: dialogStore,
                toast: toastStore,
              },
              setRestoreFiles: (checked) => {
                dialogStore.set({ ...dialogStore.getSnapshot(), restoreFiles: checked })
              },
              setPutBack: (checked) => {
                dialogStore.set({ ...dialogStore.getSnapshot(), putBackInInput: checked })
              },
              closeDialog,
              confirmDialog,
              dismissToast,
              runRedo,
            }),
          },
          RewindOverlay,
        ),
      )

      // 3. Slash command `/undo` opens the confirmation modal on the latest turn
      ctx.inject(['commandUi'], (scope) => {
        scope.effect(
          () => scope.commandUi.decorate({
            name: 'undo',
            available: () => true,
            ui: {
              kind: 'action',
              run: (session) => {
                openRewind({ sessionId: session.sessionId })
              },
            },
          }),
          'dsh-rewind: /undo modal decorator',
        )
      })

      ctx.effect(() => () => {
        if (previewAbort) previewAbort.abort()
      }, 'dsh-rewind: cleanup')
    }

    return module.exports
  },
  meta: () => ({
    stylesheets: {
      'src/client/dsh-rewind.css': {
        text: () => `
.dsh-rw-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.dsh-rw-action svg {
  flex: none;
  width: calc(15px + var(--dsh-content-font-delta, 0px));
  height: calc(15px + var(--dsh-content-font-delta, 0px));
}
@media (hover: hover) {
  .dsh-rw-action:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}
.dsh-rw-action:disabled {
  cursor: default;
  opacity: 0.4;
}
.dsh-rw-modal {
  max-width: 480px;
}
.dsh-rw-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.dsh-rw-checks {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh-rw-file-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 200px;
  overflow-y: auto;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  border: var(--dsh-hairline-width, 1px) solid var(--dsw-alias-border-l2);
}
.dsh-rw-file-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  line-height: 18px;
  min-width: 0;
}
.dsh-rw-file-path {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  color: var(--dsw-alias-label-primary);
}
.dsh-rw-file-stats {
  flex: none;
  display: inline-flex;
  gap: 6px;
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  font-size: 11px;
}
.dsh-rw-stat-add {
  color: var(--dsw-alias-state-success-primary, #16a34a);
}
.dsh-rw-stat-del {
  color: var(--dsw-alias-state-error-primary, #dc2626);
}
.dsh-rw-stat-muted {
  color: var(--dsw-alias-label-tertiary);
}
.dsh-rw-badge {
  flex: none;
  padding: 1px 6px;
  border-radius: var(--dsw-radius-xs, 4px);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
}
.dsh-rw-badge-del {
  background: var(--dsw-alias-file-diff-deleted-bg, rgba(220, 38, 38, 0.12));
  color: var(--dsw-alias-state-error-primary, #dc2626);
}
.dsh-rw-badge-add {
  background: var(--dsw-alias-file-diff-added-bg, rgba(22, 163, 74, 0.12));
  color: var(--dsw-alias-state-success-primary, #16a34a);
}
.dsh-rw-badge-mod {
  background: var(--dsw-alias-interactive-bg-hover, rgba(37, 99, 235, 0.1));
  color: var(--dsw-alias-state-business-primary, #2563eb);
}
.dsh-rw-badge-warn {
  background: var(--dsw-alias-state-warn-tertiary, rgba(217, 119, 6, 0.12));
  color: var(--dsw-alias-state-warn-primary, #d97706);
}
.dsh-rw-hint {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-rw-error {
  margin: 0;
  font-size: 13px;
  line-height: 18px;
  color: var(--dsw-alias-label-error, #dc2626);
}
.dsh-rw-footer {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
  width: 100%;
}
`,
      },
    },
  }),
})
