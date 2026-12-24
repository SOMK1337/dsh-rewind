# Changelog

## v1.0.0 (2026-12-24)

### Added
- Native user-message undo action button (`conversation.chat.user-actions`) and confirmation modal (`shell.overlay`) with live workspace file diff preview.
- Native `origin: 'rewind'` session replacement with sidebar slot preservation, pin preservation, Turn-1 blank reset, and source archival.
- 3-tier persistent file snapshot engine (`~/.dsh/workspace-checkpoints/`):
  - Tier 1: Private Git object store + temp index (zero `.git` pollution, CRLF & binary safe).
  - Tier 2: External Shadow-Git for non-Git directories (tracks `bash`/`pwsh` shell edits).
  - Tier 3: SHA-256 binary CAS supplement for gitignored files (e.g., `.env`) and out-of-repo paths.
- Pre-revert durable safety backups with 1-click Redo (`恢复撤销`) in the completion toast.
- Slash commands (`/undo`, `/undo list`, `/undo redo`, `/undo <turn>`, `/undo <turn> nofiles`).
- Automated unit and end-to-end test suite (`node test/rewind.test.mjs`) with GitHub Actions CI.
