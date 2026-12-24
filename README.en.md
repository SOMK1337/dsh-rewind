<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
  <img alt="dsh-rewind — Time-travel message rewind and file rollback for DeepSeek Harness" src="assets/hero-dark.svg" width="100%">
</picture>

<br/>
<br/>

<p>
  <a href="https://github.com/SOMK1337/dsh-rewind/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/SOMK1337/dsh-rewind/ci.yml?branch=main&style=flat-square&label=tests&color=2563eb" alt="CI Status"/>
  </a>
  <a href="https://github.com/SOMK1337/dsh-rewind/releases">
    <img src="https://img.shields.io/github/v/release/SOMK1337/dsh-rewind?style=flat-square&color=1e293b&label=release" alt="Release"/>
  </a>
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.3.0--rc.1-1e293b?style=flat-square" alt="DeepSeek Harness Compatibility"/>
  <img src="https://img.shields.io/badge/runtime%20deps-0-16a34a?style=flat-square" alt="Zero Runtime Dependencies"/>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-1e293b?style=flat-square" alt="MIT License"/>
  </a>
</p>

<p>
  <a href="README.md">简体中文</a> &nbsp;&middot;&nbsp; <strong>English</strong>
</p>

</div>

---

**`dsh-rewind`** is a native message-rewind and workspace file-rollback plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (Desktop & Web). Inspired by Antigravity's undo workflow, it adds an undo trigger to every user message alongside a live diff confirmation modal—rolling back **both conversation context and workspace files** in one atomic step, with lossless **one-click Redo**.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/ui-preview-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/ui-preview-light.svg">
  <img alt="dsh-rewind UI Preview" src="assets/ui-preview-dark.svg" width="100%">
</picture>
</div>

---

## Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Native UI Slot &amp; Theme Integration</strong><br/>
      Mounts directly into <code>conversation.chat.user-actions</code> and <code>shell.overlay</code> using DeepSeek Harness's native <code>Modal</code>, <code>Checkbox</code>, <code>Tooltip</code>, and <code>Toast</code> primitives—automatically adapting to light and dark themes.
    </td>
    <td width="50%" valign="top">
      <strong>Live Workspace Diff Preview</strong><br/>
      Computes the exact delta between the target turn's pre-execution checkpoint and live disk state on open, displaying per-file actions (<code>Restore</code> / <code>Delete added</code> / <code>Recreate</code>) and line stats before touching disk.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>3-Tier Snapshot Engine · Zero .git Pollution</strong><br/>
      Uses a private Git object store and temporary index in Git repos so your real <code>.git/index</code>, <code>HEAD</code>, and staged changes stay untouched. Automatically falls back to external Shadow-Git for non-Git folders and CAS for gitignored files like <code>.env</code>.
    </td>
    <td width="50%" valign="top">
      <strong>Native <code>origin: 'rewind'</code> &amp; 1-Click Redo</strong><br/>
      Preserves append-only session log invariants by replacing the sidebar slot with an <code>origin: 'rewind'</code> child session and archiving the source. Every restore writes a durable pre-revert safety backup powering instant Redo.
    </td>
  </tr>
</table>

---

## Installation

Zero runtime dependencies and no build step required—install directly from GitHub via `dsh plugin`:

### Windows (DeepSeek Harness Desktop)

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add github:SOMK1337/dsh-rewind
```

### Web / CLI (Cross-Platform)

```bash
npx -y @deepseek-ai/dsh plugin --profile web add github:SOMK1337/dsh-rewind
```

### Uninstall

```bash
npx -y @deepseek-ai/dsh plugin --profile web remove dsh-rewind
```

Restart DeepSeek Harness Desktop / Web after installing. Existing turns sent prior to installation can still rewind conversation history; every new turn automatically records a workspace checkpoint.

---

## Architecture

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
  <img alt="dsh-rewind Architecture" src="assets/architecture-dark.svg" width="100%">
</picture>
</div>

### 3-Tier Snapshot Coverage

Snapshots persist under `~/.dsh/workspace-checkpoints/` (respecting `$DSH_HOME`) and walk `parentSession` lineage so chained multi-step undos work seamlessly across rewinds and restarts:

| Tier | Workspace Type | Coverage | Safety Isolation |
| :--- | :--- | :--- | :--- |
| **Tier 1 · Private Git** | Git repositories | Full worktree (binaries, CRLF, shell scripts) | Private `GIT_OBJECT_DIRECTORY` + temp `GIT_INDEX_FILE`, `core.autocrlf=false`, hooks/filters disabled |
| **Tier 2 · Shadow-Git** | Plain non-Git folders | Full workspace including `bash` / `pwsh` edits | External bare repo under `~/.dsh/workspace-checkpoints/shadow-git/`; never writes `.git` into your folder |
| **Tier 3 · Binary CAS** | Gitignored files (`.env`), out-of-repo paths, or oversized dirs | File-tool mutations (`write`, `edit`, `apply_patch`, `str_replace_editor`) | Pre-mutation SHA-256 byte capture via `{ prepend: true }` `fs/*-intent` hooks |

### Targeted Diff-Driven Restoration

- **Zero TTFT Overhead**: Baseline snapshots start asynchronously on `turn/start` in parallel with LLM TTFT, gated by a `tools/pre-execute` barrier so no tool can race ahead of the baseline.
- **No `git reset --hard` or `git clean -fd`**: Computes exact changes via `git diff-tree -r -z --raw --no-renames`, fetches needed blobs in a single `git cat-file --batch` binary stream, deletes newly created files and prunes empty directories before atomic writes, and retries transient Windows `EBUSY`/`EPERM` locks.

---

## Slash Commands & RPC

| Command | Action |
| :--- | :--- |
| `/undo` | Open the confirmation modal targeting the latest user message |
| `/undo list` | List recorded checkpoint turns (including inherited rewind lineage) |
| `/undo <turn>` | Rewind directly to before `<turn>` and restore files |
| `/undo <turn> nofiles` | Rewind conversation only without modifying files |
| `/undo redo` | Reverse the most recent rewind (both session and files) |

Owner-authenticated RPC endpoints mounted on `/dsh-rewind`: `preview`, `execute`, `redo`, `status`.

---

## Development & Testing

Requires Node.js `>= 20` and `git`:

```bash
npm test
```

---

## License

[MIT](LICENSE)
