import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'

const SCRUBBED_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE',
  'GIT_ATTR_SOURCE',
]

const SHADOW_EXCLUDES = [
  '.git/',
  'node_modules/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.pytest_cache/',
  '.mypy_cache/',
  'dist/',
  'build/',
  'target/',
  '.next/',
  '.nuxt/',
  '.cache/',
  '.dsh/',
  '.DS_Store',
  'Thumbs.db',
]

const SHADOW_SCAN_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  'dist',
  'build',
  'target',
  '.next',
  '.nuxt',
  '.cache',
  '.dsh',
])

const DEFAULT_MAX_CAS_BYTES = 16 * 1024 * 1024 // 16 MiB per uncovered file
const DEFAULT_MAX_SHADOW_FILES = 20_000
const DEFAULT_SHADOW_SCAN_MS = 1_500
const DEFAULT_GIT_TIMEOUT_MS = 30_000
const RETRY_DELAYS_MS = [50, 100, 200]

/** Return default DSH home directory. */
export function resolveDshHome() {
  const configured = process.env.DSH_HOME?.trim()
  return configured ? resolve(configured) : join(homedir(), '.dsh')
}

/** Return default persistent snapshot store root. */
export function resolveStoreRoot(customRoot) {
  return customRoot ? resolve(customRoot) : join(resolveDshHome(), 'workspace-checkpoints')
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex')
}

function safeFileKey(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, '_')
}

function normalizePathKey(p) {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function toPosixDisplay(p) {
  return p.replace(/\\/g, '/')
}

function isWithinRoot(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath)
  if (rel === '') return false
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) return false
  const parts = rel.split(/[\\/]+/)
  if (parts.some(part => part === '.git' || part === '..')) return false
  return true
}

function sleep(ms) {
  return new Promise(resolveTimer => setTimeout(resolveTimer, ms))
}

async function withWinRetry(fn) {
  let lastError
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      const code = error && typeof error === 'object' ? error.code : undefined
      if (attempt < RETRY_DELAYS_MS.length && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
        await sleep(RETRY_DELAYS_MS[attempt])
        continue
      }
      throw error
    }
  }
  throw lastError
}

async function atomicWriteBuffer(targetPath, buffer) {
  await mkdir(dirname(targetPath), { recursive: true })
  const tempPath = join(dirname(targetPath), `.dsh-rewind-${process.pid}-${randomUUID()}.tmp`)
  try {
    await writeFile(tempPath, buffer)
    await withWinRetry(async () => {
      try {
        await rename(tempPath, targetPath)
      } catch (error) {
        const code = error && typeof error === 'object' ? error.code : undefined
        if (process.platform === 'win32' && (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES')) {
          await writeFile(targetPath, buffer)
          await unlink(tempPath).catch(() => {})
          return
        }
        throw error
      }
    })
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

async function atomicWriteJson(targetPath, value) {
  const data = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8')
  await atomicWriteBuffer(targetPath, data)
}

async function readJsonOptional(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw)
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return undefined
    throw error
  }
}

function buildCleanGitEnv(extraEnv = {}) {
  const env = { ...process.env }
  for (const key of SCRUBBED_GIT_ENV_KEYS) {
    delete env[key]
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_LFS_SKIP_SMUDGE = '1'
  env.GIT_NO_LAZY_FETCH = '1'
  env.LC_ALL = 'C'
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return env
}

/** Run git and capture raw stdout/stderr Buffers safely without shell injection or console flashing. */
export function runGit(args, options = {}) {
  const {
    cwd,
    env: extraEnv,
    stdin,
    timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
    signal,
    emptyHooksDir,
  } = options

  const prefixArgs = [
    '-c', 'core.fsmonitor=false',
    '-c', 'core.splitIndex=false',
    '-c', 'core.autocrlf=false',
    '-c', 'core.safecrlf=false',
    '-c', 'core.quotepath=false',
    '-c', 'core.longpaths=true',
  ]
  if (emptyHooksDir) {
    prefixArgs.push('-c', `core.hooksPath=${emptyHooksDir}`)
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', [...prefixArgs, ...args], {
      cwd,
      env: buildCleanGitEnv(extraEnv),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const stdoutChunks = []
    const stderrChunks = []
    let settled = false
    let timer

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      try { child.kill('SIGKILL') } catch {}
      rejectPromise(err)
    }

    const onAbort = () => {
      fail(new Error('git command aborted'))
    }

    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(new Error(`git ${args[0] ?? ''} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
    }

    child.stdout.on('data', chunk => stdoutChunks.push(chunk))
    child.stderr.on('data', chunk => stderrChunks.push(chunk))
    child.on('error', err => fail(err))
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise({
        code: code ?? -1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })

    if (stdin !== undefined) {
      child.stdin.on('error', () => {})
      child.stdin.end(stdin)
    } else {
      child.stdin.end()
    }
  })
}

function isDangerousShadowRoot(dirPath) {
  const resolved = normalizePathKey(dirPath)
  const home = normalizePathKey(homedir())
  if (resolved === home) return true
  const parent = normalizePathKey(dirname(dirPath))
  if (resolved === parent) return true // filesystem root like C:\ or /
  if (process.platform === 'win32') {
    const blocked = [
      process.env.WINDIR,
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.USERPROFILE,
      process.env.APPDATA,
      process.env.LOCALAPPDATA,
    ].filter(Boolean).map(normalizePathKey)
    if (blocked.includes(resolved)) return true
  }
  return false
}

async function exceedsShadowBudget(rootDir, maxFiles = DEFAULT_MAX_SHADOW_FILES, maxMs = DEFAULT_SHADOW_SCAN_MS) {
  const deadline = Date.now() + maxMs
  let count = 0
  const stack = [rootDir]
  while (stack.length > 0) {
    if (Date.now() > deadline) return true
    const current = stack.pop()
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SHADOW_SCAN_SKIP_DIRS.has(entry.name)) continue
        stack.push(join(current, entry.name))
      } else {
        count++
        if (count > maxFiles) return true
      }
    }
  }
  return false
}

/** Parse `git diff-tree -r -z --raw --no-renames` output into structured entries. */
export function parseRawDiffTree(buf) {
  const entries = []
  let pos = 0
  while (pos < buf.length) {
    const metaEnd = buf.indexOf(0, pos)
    if (metaEnd === -1) break
    const meta = buf.subarray(pos, metaEnd).toString('utf8')
    pos = metaEnd + 1
    const pathEnd = buf.indexOf(0, pos)
    if (pathEnd === -1) break
    const filePath = buf.subarray(pos, pathEnd).toString('utf8')
    pos = pathEnd + 1

    const trimmed = meta.startsWith(':') ? meta.slice(1) : meta
    const parts = trimmed.split(' ')
    if (parts.length < 5) continue
    const [oldMode, newMode, oldOid, newOid, status] = parts
    if (oldMode === '160000' || newMode === '160000') continue // skip gitlinks/submodules
    entries.push({
      oldMode,
      newMode,
      oldOid,
      newOid,
      status: status[0],
      path: filePath,
    })
  }
  return entries
}

/** Parse `git diff-tree -r -z --numstat --no-renames` output into a Map<path, { added, deleted, binary }>. */
export function parseNumstat(buf) {
  const map = new Map()
  let pos = 0
  while (pos < buf.length) {
    const end = buf.indexOf(0, pos)
    if (end === -1) break
    const record = buf.subarray(pos, end).toString('utf8')
    pos = end + 1
    if (!record) continue
    const tab1 = record.indexOf('\t')
    if (tab1 === -1) continue
    const tab2 = record.indexOf('\t', tab1 + 1)
    if (tab2 === -1) continue
    const addedStr = record.slice(0, tab1)
    const deletedStr = record.slice(tab1 + 1, tab2)
    const filePath = record.slice(tab2 + 1)
    if (addedStr === '-' || deletedStr === '-') {
      map.set(filePath, { added: 0, deleted: 0, binary: true })
    } else {
      map.set(filePath, {
        added: Number.parseInt(addedStr, 10) || 0,
        deleted: Number.parseInt(deletedStr, 10) || 0,
        binary: false,
      })
    }
  }
  return map
}

/** Parse binary `git cat-file --batch` stdout into Map<oid, Buffer>. */
export function parseCatFileBatch(buf) {
  const result = new Map()
  let pos = 0
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos)
    if (nl === -1) break
    const header = buf.subarray(pos, nl).toString('utf8').trim()
    pos = nl + 1
    if (!header) continue
    const parts = header.split(' ')
    const oid = parts[0]
    if (parts[1] === 'missing') continue
    const byteLength = Number.parseInt(parts[2], 10)
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || pos + byteLength > buf.length) {
      throw new Error(`cat-file --batch parse error at oid ${oid}`)
    }
    result.set(oid, Buffer.from(buf.subarray(pos, pos + byteLength)))
    pos += byteLength
    if (buf[pos] === 10) pos += 1
  }
  return result
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192)
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

function countLinesApprox(buf) {
  if (!buf || buf.length === 0) return 0
  let lines = 1
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 10) lines++
  }
  if (buf[buf.length - 1] === 10) lines--
  return lines
}

function computeSimpleLineStats(beforeBuf, afterBuf) {
  if ((beforeBuf && isBinaryBuffer(beforeBuf)) || (afterBuf && isBinaryBuffer(afterBuf))) {
    return { added: 0, deleted: 0, binary: true }
  }
  if (!beforeBuf) return { added: countLinesApprox(afterBuf), deleted: 0, binary: false }
  if (!afterBuf) return { added: 0, deleted: countLinesApprox(beforeBuf), binary: false }
  const beforeLines = beforeBuf.toString('utf8').split(/\r?\n/)
  const afterLines = afterBuf.toString('utf8').split(/\r?\n/)
  const beforeCounts = new Map()
  for (const line of beforeLines) beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1)
  let shared = 0
  for (const line of afterLines) {
    const n = beforeCounts.get(line) ?? 0
    if (n > 0) {
      shared++
      beforeCounts.set(line, n - 1)
    }
  }
  return {
    added: Math.max(0, afterLines.length - shared),
    deleted: Math.max(0, beforeLines.length - shared),
    binary: false,
  }
}

/**
 * Persistent 3-tier workspace snapshot, diff preview, targeted restore, and redo manager.
 */
export class SnapshotManager {
  constructor(options = {}) {
    this.storeRoot = resolveStoreRoot(options.storeRoot)
    this.maxCasBytes = options.maxCasBytes ?? DEFAULT_MAX_CAS_BYTES
    this.maxShadowFiles = options.maxShadowFiles ?? DEFAULT_MAX_SHADOW_FILES
    this.shadowScanMs = options.shadowScanMs ?? DEFAULT_SHADOW_SCAN_MS
    this.gitAvailablePromise = undefined
    this.emptyHooksDir = join(this.storeRoot, 'empty-hooks')
    this.filterOverrideCache = new Map()
    this.sessionCache = new Map()
    this.repoLocks = new Map()
    this.sessionChains = new Map()
  }

  async ensureStoreDirs() {
    await Promise.all([
      mkdir(this.emptyHooksDir, { recursive: true }),
      mkdir(join(this.storeRoot, 'git-objects'), { recursive: true }),
      mkdir(join(this.storeRoot, 'shadow-git'), { recursive: true }),
      mkdir(join(this.storeRoot, 'cas'), { recursive: true }),
      mkdir(join(this.storeRoot, 'sessions'), { recursive: true }),
      mkdir(join(this.storeRoot, 'restores'), { recursive: true }),
    ])
  }

  async isGitAvailable() {
    if (!this.gitAvailablePromise) {
      this.gitAvailablePromise = runGit(['--version'], { timeoutMs: 5000 })
        .then(r => r.code === 0)
        .catch(() => false)
    }
    return this.gitAvailablePromise
  }

  /** Serialize disk mutations per root directory. */
  withRootLock(rootPath, fn) {
    const key = normalizePathKey(rootPath)
    const prev = this.repoLocks.get(key) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    const tail = next.then(() => {}, () => {})
    this.repoLocks.set(key, tail)
    tail.finally(() => {
      if (this.repoLocks.get(key) === tail) this.repoLocks.delete(key)
    })
    return next
  }

  /** Serialize snapshot tasks per sessionId. */
  enqueueSessionTask(sessionId, fn) {
    const prev = this.sessionChains.get(sessionId) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    const tail = next.then(() => {}, () => {})
    this.sessionChains.set(sessionId, tail)
    tail.finally(() => {
      if (this.sessionChains.get(sessionId) === tail) this.sessionChains.delete(sessionId)
    })
    return next
  }

  async settleSession(sessionId) {
    const pending = this.sessionChains.get(sessionId)
    if (pending) await pending
  }

  sessionFilePath(sessionId) {
    return join(this.storeRoot, 'sessions', `${safeFileKey(sessionId)}.json`)
  }

  restoreFilePath(restoreId) {
    return join(this.storeRoot, 'restores', `${safeFileKey(restoreId)}.json`)
  }

  casBlobPath(hash) {
    return join(this.storeRoot, 'cas', hash.slice(0, 2), hash)
  }

  async loadSessionRecord(sessionId) {
    if (this.sessionCache.has(sessionId)) {
      return this.sessionCache.get(sessionId)
    }
    const disk = await readJsonOptional(this.sessionFilePath(sessionId))
    if (disk) {
      this.sessionCache.set(sessionId, disk)
      return disk
    }
    return undefined
  }

  async saveSessionRecord(record) {
    await this.ensureStoreDirs()
    this.sessionCache.set(record.sessionId, record)
    await atomicWriteJson(this.sessionFilePath(record.sessionId), record)
  }

  async ensureSessionRecord(sessionId, meta = {}) {
    let record = await this.loadSessionRecord(sessionId)
    if (!record) {
      record = {
        version: 1,
        sessionId,
        parentSession: meta.parentSession ?? null,
        inheritedEventCount: meta.inheritedEventCount ?? 0,
        turns: [],
      }
      this.sessionCache.set(sessionId, record)
    } else {
      if (meta.parentSession && !record.parentSession) record.parentSession = meta.parentSession
      if (typeof meta.inheritedEventCount === 'number' && !record.inheritedEventCount) {
        record.inheritedEventCount = meta.inheritedEventCount
      }
    }
    return record
  }

  /** Detect whether `cwd` belongs to a real Git repository. */
  async detectGitRepo(cwd, signal) {
    if (!(await this.isGitAvailable())) return undefined
    if (!cwd || !existsSync(cwd)) return undefined
    const res = await runGit(
      ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-path', 'objects'],
      { cwd, signal, timeoutMs: 8000, emptyHooksDir: this.emptyHooksDir },
    ).catch(() => undefined)
    if (!res || res.code !== 0) return undefined
    const lines = res.stdout.toString('utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    if (lines.length < 3) return undefined
    const repoRoot = resolve(lines[0])
    const gitDir = resolve(lines[1])
    const repoObjects = isAbsolute(lines[2]) ? resolve(lines[2]) : resolve(cwd, lines[2])
    return { repoRoot, gitDir, repoObjects }
  }

  /** Build GIT_CONFIG_COUNT overrides that disable clean/smudge/process filters in a real repo. */
  async getFilterOverrides(repoRoot, signal) {
    const key = normalizePathKey(repoRoot)
    if (this.filterOverrideCache.has(key)) return this.filterOverrideCache.get(key)
    const overrides = {}
    const res = await runGit(
      ['config', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'],
      { cwd: repoRoot, signal, timeoutMs: 5000, emptyHooksDir: this.emptyHooksDir },
    ).catch(() => undefined)
    if (res && res.code === 0) {
      const seenKeys = new Set()
      for (const line of res.stdout.toString('utf8').split(/\r?\n/)) {
        const idx = line.indexOf(' ')
        const configKey = (idx === -1 ? line : line.slice(0, idx)).trim()
        if (configKey) seenKeys.add(configKey)
      }
      let i = 0
      for (const configKey of seenKeys) {
        overrides[`GIT_CONFIG_KEY_${i}`] = configKey
        overrides[`GIT_CONFIG_VALUE_${i}`] = configKey.endsWith('.required') ? 'false' : ''
        i++
      }
      if (i > 0) overrides.GIT_CONFIG_COUNT = String(i)
    }
    this.filterOverrideCache.set(key, overrides)
    return overrides
  }

  /** Ensure bare shadow git dir for a non-git workspace. */
  async ensureShadowRepo(cwd, signal) {
    const canonical = await realpath(cwd).catch(() => resolve(cwd))
    const shadowDir = join(this.storeRoot, 'shadow-git', sha256Hex(normalizePathKey(canonical)))
    if (!existsSync(join(shadowDir, 'HEAD'))) {
      await mkdir(shadowDir, { recursive: true })
      const initRes = await runGit(['init', '--bare', shadowDir], {
        cwd: shadowDir,
        signal,
        timeoutMs: 10_000,
        emptyHooksDir: this.emptyHooksDir,
      })
      if (initRes.code !== 0) {
        throw new Error(`shadow git init failed: ${initRes.stderr.trim()}`)
      }
      await mkdir(join(shadowDir, 'info'), { recursive: true })
      await writeFile(join(shadowDir, 'info', 'exclude'), SHADOW_EXCLUDES.join('\n') + '\n', 'utf8')
    }
    return { shadowDir, canonicalCwd: canonical }
  }

  /**
   * Capture a complete snapshot of `cwd` (Tier 1 git -> Tier 2 shadow-git -> Tier 3 file-tools-only).
   */
  async takeWorkspaceSnapshot(cwd, signal) {
    await this.ensureStoreDirs()
    if (!cwd || !existsSync(cwd)) {
      return {
        coverage: 'file-tools-only',
        cwd: cwd ?? '',
        treeOid: null,
        repoRoot: null,
        gitDir: null,
        repoObjects: null,
        objectDir: null,
        shadowDir: null,
      }
    }

    const canonicalCwd = await realpath(cwd).catch(() => resolve(cwd))
    const repo = await this.detectGitRepo(canonicalCwd, signal)

    // Tier 1: Real Git repository (private object store + temp index -> zero mutation to user's .git)
    if (repo) {
      const objectDir = join(this.storeRoot, 'git-objects', sha256Hex(normalizePathKey(repo.repoRoot)))
      await mkdir(objectDir, { recursive: true })
      const filterOverrides = await this.getFilterOverrides(repo.repoRoot, signal)
      const tempIndex = join(tmpdir(), `dsh-rewind-idx-${process.pid}-${randomUUID()}`)
      try {
        const realIndex = join(repo.gitDir, 'index')
        if (existsSync(realIndex)) {
          const st = await stat(realIndex).catch(() => undefined)
          if (st && st.size > 0) {
            await copyFile(realIndex, tempIndex).catch(() => {})
          }
        }

        const gitEnv = {
          ...filterOverrides,
          GIT_INDEX_FILE: tempIndex,
          GIT_OBJECT_DIRECTORY: objectDir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: repo.repoObjects,
        }

        const addArgs = ['add', '--all', '--ignore-errors', '--', '.']
        if (isWithinRoot(repo.repoRoot, this.storeRoot)) {
          const relStore = toPosixDisplay(relative(repo.repoRoot, this.storeRoot))
          addArgs.push(`:(exclude)${relStore}`)
        }
        const addRes = await runGit(addArgs, {
          cwd: repo.repoRoot,
          env: gitEnv,
          signal,
          emptyHooksDir: this.emptyHooksDir,
        })
        if (addRes.code !== 0 && addRes.code !== 1) {
          throw new Error(`git add failed (${addRes.code}): ${addRes.stderr.trim()}`)
        }

        const treeRes = await runGit(['write-tree'], {
          cwd: repo.repoRoot,
          env: gitEnv,
          signal,
          emptyHooksDir: this.emptyHooksDir,
        })
        if (treeRes.code !== 0) {
          throw new Error(`git write-tree failed: ${treeRes.stderr.trim()}`)
        }

        return {
          coverage: 'git',
          cwd: canonicalCwd,
          treeOid: treeRes.stdout.toString('utf8').trim(),
          repoRoot: repo.repoRoot,
          gitDir: repo.gitDir,
          repoObjects: repo.repoObjects,
          objectDir,
          shadowDir: null,
        }
      } finally {
        await rm(tempIndex, { force: true }).catch(() => {})
      }
    }

    // Tier 2: Non-Git workspace with shadow bare git repo
    if ((await this.isGitAvailable()) && !isDangerousShadowRoot(canonicalCwd)) {
      const tooBig = await exceedsShadowBudget(canonicalCwd, this.maxShadowFiles, this.shadowScanMs)
      if (!tooBig) {
        const { shadowDir } = await this.ensureShadowRepo(canonicalCwd, signal)
        const tempIndex = join(tmpdir(), `dsh-rewind-sidx-${process.pid}-${randomUUID()}`)
        try {
          const gitEnv = {
            GIT_DIR: shadowDir,
            GIT_WORK_TREE: canonicalCwd,
            GIT_INDEX_FILE: tempIndex,
          }
          const addArgs = ['add', '--all', '--ignore-errors', '--', '.']
          if (isWithinRoot(canonicalCwd, this.storeRoot)) {
            const relStore = toPosixDisplay(relative(canonicalCwd, this.storeRoot))
            addArgs.push(`:(exclude)${relStore}`)
          }
          const addRes = await runGit(addArgs, {
            cwd: canonicalCwd,
            env: gitEnv,
            signal,
            emptyHooksDir: this.emptyHooksDir,
          })
          if (addRes.code !== 0 && addRes.code !== 1) {
            throw new Error(`shadow git add failed (${addRes.code}): ${addRes.stderr.trim()}`)
          }
          const treeRes = await runGit(['write-tree'], {
            cwd: canonicalCwd,
            env: gitEnv,
            signal,
            emptyHooksDir: this.emptyHooksDir,
          })
          if (treeRes.code !== 0) {
            throw new Error(`shadow git write-tree failed: ${treeRes.stderr.trim()}`)
          }
          return {
            coverage: 'shadow-git',
            cwd: canonicalCwd,
            treeOid: treeRes.stdout.toString('utf8').trim(),
            repoRoot: canonicalCwd,
            gitDir: shadowDir,
            repoObjects: join(shadowDir, 'objects'),
            objectDir: join(shadowDir, 'objects'),
            shadowDir,
          }
        } catch {
          // Fall through cleanly to Tier 3
        } finally {
          await rm(tempIndex, { force: true }).catch(() => {})
        }
      }
    }

    // Tier 3: File-tools CAS fallback
    return {
      coverage: 'file-tools-only',
      cwd: canonicalCwd,
      treeOid: null,
      repoRoot: canonicalCwd,
      gitDir: null,
      repoObjects: null,
      objectDir: null,
      shadowDir: null,
    }
  }

  /** Canonicalize parent directories (resolves Windows 8.3 short paths) without following a leaf symlink. */
  async canonicalizeFilePath(absPath) {
    const resolved = resolve(absPath)
    const dir = dirname(resolved)
    const leaf = basename(resolved)
    const realDir = await realpath(dir).catch(() => dir)
    return join(realDir, leaf)
  }

  /** Capture a single file into CAS (for gitignored / out-of-repo / Tier 3 files). */
  async captureFileToCas(absPath) {
    await this.ensureStoreDirs()
    const target = await this.canonicalizeFilePath(absPath)
    let st
    try {
      st = await lstat(target)
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        return { kind: 'absent', path: target }
      }
      return { kind: 'unreadable', path: target, error: String(error) }
    }

    if (st.isSymbolicLink()) {
      const linkTarget = await readlink(target)
      return { kind: 'symlink', path: target, target: linkTarget }
    }
    if (!st.isFile()) {
      return { kind: 'non-file', path: target }
    }
    if (st.size > this.maxCasBytes) {
      return { kind: 'oversized', path: target, size: st.size }
    }

    const buf = await readFile(target)
    const hash = sha256Hex(buf)
    const blobPath = this.casBlobPath(hash)
    if (!existsSync(blobPath)) {
      await atomicWriteBuffer(blobPath, buf)
    }
    return {
      kind: 'file',
      path: target,
      sha256: hash,
      size: buf.length,
      mode: st.mode & 0o777,
    }
  }

  async readCasBlob(sha256) {
    return await readFile(this.casBlobPath(sha256))
  }

  /** Record the start of a new turn (called asynchronously when `turn/start` fires). */
  recordTurnStart(sessionId, { turn, turnStartSeq, cwd, parentSession, inheritedEventCount }) {
    return this.enqueueSessionTask(sessionId, async () => {
      const record = await this.ensureSessionRecord(sessionId, { parentSession, inheritedEventCount })
      const existing = record.turns.find(t => t.turn === turn)
      if (existing) return existing

      const snap = await this.takeWorkspaceSnapshot(cwd).catch(() => ({
        coverage: 'file-tools-only',
        cwd: cwd ?? '',
        treeOid: null,
        repoRoot: cwd ?? null,
        gitDir: null,
        repoObjects: null,
        objectDir: null,
        shadowDir: null,
      }))

      const entry = {
        turn,
        turnStartSeq,
        userMessageSeq: null,
        userMessageId: null,
        createdAt: Date.now(),
        cwd: snap.cwd,
        coverage: snap.coverage,
        beforeTreeOid: snap.treeOid,
        afterTreeOid: null,
        repoRoot: snap.repoRoot,
        gitDir: snap.gitDir,
        repoObjects: snap.repoObjects,
        objectDir: snap.objectDir,
        shadowDir: snap.shadowDir,
        captures: {},
      }
      record.turns.push(entry)
      record.turns.sort((a, b) => a.turn - b.turn)
      await this.saveSessionRecord(record)
      return entry
    })
  }

  /** Attach user message seq/id to the currently open turn checkpoint. */
  bindUserMessage(sessionId, { turn, userMessageSeq, userMessageId }) {
    return this.enqueueSessionTask(sessionId, async () => {
      const record = await this.loadSessionRecord(sessionId)
      if (!record) return
      let target = turn !== undefined ? record.turns.find(t => t.turn === turn) : undefined
      if (!target) {
        for (let i = record.turns.length - 1; i >= 0; i--) {
          if (record.turns[i].userMessageSeq === null) {
            target = record.turns[i]
            break
          }
        }
      }
      if (!target) return
      target.userMessageSeq = userMessageSeq
      target.userMessageId = userMessageId
      await this.saveSessionRecord(record)
    })
  }

  /** Capture a file path before its first file-tool mutation in the active turn. */
  recordPreMutationCapture(sessionId, turn, absPath) {
    return this.enqueueSessionTask(sessionId, async () => {
      const record = await this.loadSessionRecord(sessionId)
      if (!record) return
      const target = turn !== undefined
        ? record.turns.find(t => t.turn === turn)
        : record.turns[record.turns.length - 1]
      if (!target) return
      const canonicalPath = await this.canonicalizeFilePath(absPath)
      const key = normalizePathKey(canonicalPath)
      if (Object.hasOwn(target.captures, key)) return
      const captured = await this.captureFileToCas(canonicalPath)
      target.captures[key] = captured
      await this.saveSessionRecord(record)
    })
  }

  /** Record optional post-turn snapshot (useful for detecting manual edits after AI finished). */
  recordTurnEnd(sessionId, turn, cwd) {
    return this.enqueueSessionTask(sessionId, async () => {
      const record = await this.loadSessionRecord(sessionId)
      if (!record) return
      const target = record.turns.find(t => t.turn === turn)
      if (!target || target.coverage === 'file-tools-only') return
      const snap = await this.takeWorkspaceSnapshot(cwd || target.cwd).catch(() => undefined)
      if (snap && snap.treeOid && snap.coverage === target.coverage) {
        target.afterTreeOid = snap.treeOid
        await this.saveSessionRecord(record)
      }
    })
  }

  /**
   * Collect merged turn checkpoints for `sessionId`, walking `parentSession` lineage for inherited turns
   * so multi-step undo works seamlessly across consecutive rewinds!
   */
  async collectLineageTurns(sessionId, resolveHeader) {
    const lineage = []
    const visited = new Set()
    let currentId = sessionId
    let seqCeiling = Infinity

    while (currentId && !visited.has(currentId)) {
      visited.add(currentId)
      const record = await this.loadSessionRecord(currentId)
      const header = resolveHeader ? await resolveHeader(currentId).catch(() => undefined) : undefined
      lineage.push({
        sessionId: currentId,
        record,
        seqCeiling,
      })
      const parentId = record?.parentSession || header?.parentSession
      const inherited = typeof record?.inheritedEventCount === 'number' && record.inheritedEventCount > 0
        ? record.inheritedEventCount
        : (typeof header?.inheritedEventCount === 'number' ? header.inheritedEventCount : Infinity)
      if (!parentId) break
      seqCeiling = Math.min(seqCeiling, inherited)
      currentId = parentId
    }

    // Merge turns from child -> ancestor; child wins on identical turn number
    const byTurn = new Map()
    for (const layer of lineage) {
      if (!layer.record) continue
      for (const t of layer.record.turns) {
        if (t.turnStartSeq >= layer.seqCeiling) continue
        if (!byTurn.has(t.turn)) {
          byTurn.set(t.turn, t)
        }
      }
    }
    return [...byTurn.values()].sort((a, b) => a.turn - b.turn)
  }

  /** Find checkpoint for a target turn/userMessageSeq/userMessageId plus all later turns for CAS merge. */
  async findCheckpoint(sessionId, { turn, userMessageSeq, userMessageId }, resolveHeader) {
    const turns = await this.collectLineageTurns(sessionId, resolveHeader)
    let index = -1
    if (userMessageId) {
      index = turns.findIndex(t => t.userMessageId === userMessageId)
    }
    if (index === -1 && typeof userMessageSeq === 'number') {
      index = turns.findIndex(t => t.userMessageSeq === userMessageSeq)
    }
    if (index === -1 && typeof turn === 'number') {
      index = turns.findIndex(t => t.turn === turn)
    }
    if (index === -1) return undefined
    return {
      checkpoint: turns[index],
      laterTurns: turns.slice(index),
    }
  }

  /** Build git env & cwd for operating on a git/shadow-git snapshot. */
  gitContextFor(snap) {
    if (snap.coverage === 'git') {
      return {
        cwd: snap.repoRoot,
        env: {
          GIT_DIR: snap.gitDir,
          GIT_WORK_TREE: snap.repoRoot,
          GIT_OBJECT_DIRECTORY: snap.objectDir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: snap.repoObjects,
        },
      }
    }
    if (snap.coverage === 'shadow-git') {
      return {
        cwd: snap.repoRoot,
        env: {
          GIT_DIR: snap.shadowDir,
          GIT_WORK_TREE: snap.repoRoot,
        },
      }
    }
    return undefined
  }

  /** Check which absolute paths inside repoRoot are ignored by git (so CAS should own them). */
  async filterIgnoredPaths(snap, relPaths, signal) {
    if (relPaths.length === 0) return new Set()
    const gctx = this.gitContextFor(snap)
    if (!gctx) return new Set(relPaths)
    const stdin = Buffer.from(relPaths.join('\0') + '\0', 'utf8')
    const res = await runGit(['check-ignore', '-z', '--stdin'], {
      cwd: gctx.cwd,
      env: gctx.env,
      stdin,
      signal,
      timeoutMs: 8000,
      emptyHooksDir: this.emptyHooksDir,
    }).catch(() => undefined)
    if (!res || (res.code !== 0 && res.code !== 1)) return new Set()
    const ignored = new Set()
    let pos = 0
    while (pos < res.stdout.length) {
      const end = res.stdout.indexOf(0, pos)
      if (end === -1) break
      const p = res.stdout.subarray(pos, end).toString('utf8')
      if (p) ignored.add(toPosixDisplay(p))
      pos = end + 1
    }
    return ignored
  }

  /** Collect earliest CAS captures across turns >= target that are NOT covered by git/shadow-git. */
  async collectUncoveredCasCaptures(checkpoint, laterTurns, signal) {
    const earliest = new Map()
    for (const t of laterTurns) {
      for (const [key, capture] of Object.entries(t.captures ?? {})) {
        if (!earliest.has(key)) earliest.set(key, capture)
      }
    }
    if (earliest.size === 0) return []
    if (checkpoint.coverage === 'file-tools-only' || !checkpoint.beforeTreeOid) {
      return [...earliest.values()]
    }

    const inside = []
    const outside = []
    for (const capture of earliest.values()) {
      if (checkpoint.repoRoot && isWithinRoot(checkpoint.repoRoot, capture.path)) {
        const rel = toPosixDisplay(relative(checkpoint.repoRoot, capture.path))
        inside.push({ capture, rel })
      } else {
        outside.push(capture)
      }
    }
    const ignored = await this.filterIgnoredPaths(checkpoint, inside.map(x => x.rel), signal)
    const uncovered = [...outside]
    for (const item of inside) {
      if (ignored.has(item.rel)) uncovered.push(item.capture)
    }
    return uncovered
  }

  /**
   * Compute live diff preview: what checking "还原文件更改" will do RIGHT NOW to return disk
   * from live state back to `checkpoint`.
   */
  async previewRevert(sessionId, query, options = {}) {
    const { resolveHeader, signal } = options
    await this.settleSession(sessionId)
    const found = await this.findCheckpoint(sessionId, query, resolveHeader)
    if (!found) {
      return {
        available: false,
        hasChanges: false,
        coverage: 'none',
        cwd: null,
        files: [],
        totalAdded: 0,
        totalDeleted: 0,
        reason: 'no-snapshot',
      }
    }
    const { checkpoint, laterTurns } = found
    return await this.computeDiffFromSnapshot(checkpoint, laterTurns, signal)
  }

  async computeDiffFromSnapshot(targetSnap, laterTurns = [], signal) {
    const files = []
    const seenKeys = new Set()
    let totalAdded = 0
    let totalDeleted = 0
    let liveSnap = null

    if (targetSnap.beforeTreeOid && (targetSnap.coverage === 'git' || targetSnap.coverage === 'shadow-git')) {
      liveSnap = await this.takeWorkspaceSnapshot(targetSnap.cwd, signal)
      if (liveSnap.treeOid && liveSnap.coverage === targetSnap.coverage && liveSnap.treeOid !== targetSnap.beforeTreeOid) {
        const gctx = this.gitContextFor(targetSnap)
        const [rawRes, statRes] = await Promise.all([
          runGit(['diff-tree', '-r', '-z', '--raw', '--no-renames', targetSnap.beforeTreeOid, liveSnap.treeOid], {
            cwd: gctx.cwd,
            env: gctx.env,
            signal,
            emptyHooksDir: this.emptyHooksDir,
          }),
          runGit(['diff-tree', '-r', '-z', '--numstat', '--no-renames', targetSnap.beforeTreeOid, liveSnap.treeOid], {
            cwd: gctx.cwd,
            env: gctx.env,
            signal,
            emptyHooksDir: this.emptyHooksDir,
          }),
        ])
        if (rawRes.code !== 0) {
          throw new Error(`git diff-tree failed: ${rawRes.stderr.trim()}`)
        }
        const rawEntries = parseRawDiffTree(rawRes.stdout)
        const numstats = statRes.code === 0 ? parseNumstat(statRes.stdout) : new Map()

        for (const entry of rawEntries) {
          const absPath = resolve(targetSnap.repoRoot, entry.path)
          seenKeys.add(normalizePathKey(absPath))
          const ns = numstats.get(entry.path) ?? { added: 0, deleted: 0, binary: false }
          const display = targetSnap.cwd && isWithinRoot(targetSnap.cwd, absPath)
            ? toPosixDisplay(relative(targetSnap.cwd, absPath))
            : entry.path
          let status = 'modified'
          let action = 'restore'
          if (entry.status === 'A') {
            status = 'added'
            action = 'delete'
          } else if (entry.status === 'D') {
            status = 'deleted'
            action = 'recreate'
          }
          totalAdded += ns.added
          totalDeleted += ns.deleted
          files.push({
            source: 'git',
            path: entry.path,
            absPath,
            display,
            status,
            action,
            added: ns.added,
            deleted: ns.deleted,
            binary: ns.binary || undefined,
            oldMode: entry.oldMode,
            newMode: entry.newMode,
            oldOid: entry.oldOid,
            newOid: entry.newOid,
            gitStatus: entry.status,
          })
        }
      }
    }

    // Merge uncovered CAS captures
    const uncovered = await this.collectUncoveredCasCaptures(targetSnap, laterTurns, signal)
    for (const capture of uncovered) {
      const key = normalizePathKey(capture.path)
      if (seenKeys.has(key)) continue
      const display = targetSnap.cwd && isWithinRoot(targetSnap.cwd, capture.path)
        ? toPosixDisplay(relative(targetSnap.cwd, capture.path))
        : toPosixDisplay(capture.path)

      let curStat
      try {
        curStat = await lstat(capture.path)
      } catch (error) {
        if (!error || error.code !== 'ENOENT') continue
        curStat = undefined
      }

      if (capture.kind === 'absent') {
        if (!curStat) continue // still absent
        const afterBuf = curStat.isFile() && curStat.size <= this.maxCasBytes
          ? await readFile(capture.path).catch(() => null)
          : null
        const stats = afterBuf ? computeSimpleLineStats(null, afterBuf) : { added: 0, deleted: 0, binary: true }
        totalAdded += stats.added
        files.push({
          source: 'cas',
          path: capture.path,
          absPath: capture.path,
          display,
          status: 'added',
          action: 'delete',
          added: stats.added,
          deleted: 0,
          binary: stats.binary || undefined,
          capture,
        })
      } else if (capture.kind === 'file') {
        if (!curStat) {
          const beforeBuf = await this.readCasBlob(capture.sha256).catch(() => null)
          const stats = beforeBuf ? computeSimpleLineStats(beforeBuf, null) : { added: 0, deleted: 0, binary: true }
          totalDeleted += stats.deleted
          files.push({
            source: 'cas',
            path: capture.path,
            absPath: capture.path,
            display,
            status: 'deleted',
            action: 'recreate',
            added: 0,
            deleted: stats.deleted,
            binary: stats.binary || undefined,
            capture,
          })
        } else if (curStat.isFile()) {
          const curBuf = curStat.size <= this.maxCasBytes ? await readFile(capture.path).catch(() => null) : null
          const curHash = curBuf ? sha256Hex(curBuf) : null
          if (curHash === capture.sha256) continue // unchanged
          const beforeBuf = await this.readCasBlob(capture.sha256).catch(() => null)
          const stats = (beforeBuf && curBuf)
            ? computeSimpleLineStats(beforeBuf, curBuf)
            : { added: 0, deleted: 0, binary: true }
          totalAdded += stats.added
          totalDeleted += stats.deleted
          files.push({
            source: 'cas',
            path: capture.path,
            absPath: capture.path,
            display,
            status: 'modified',
            action: 'restore',
            added: stats.added,
            deleted: stats.deleted,
            binary: stats.binary || undefined,
            capture,
          })
        }
      } else if (capture.kind === 'symlink') {
        const curTarget = curStat?.isSymbolicLink() ? await readlink(capture.path).catch(() => null) : null
        if (curTarget === capture.target) continue
        files.push({
          source: 'cas',
          path: capture.path,
          absPath: capture.path,
          display,
          status: curStat ? 'modified' : 'deleted',
          action: curStat ? 'restore' : 'recreate',
          added: 0,
          deleted: 0,
          capture,
        })
      } else if (capture.kind === 'oversized') {
        files.push({
          source: 'cas',
          path: capture.path,
          absPath: capture.path,
          display,
          status: 'modified',
          action: 'restore',
          added: 0,
          deleted: 0,
          oversized: true,
          capture,
        })
      }
    }

    files.sort((a, b) => a.display.localeCompare(b.display))

    return {
      available: true,
      hasChanges: files.length > 0,
      coverage: targetSnap.coverage,
      cwd: targetSnap.cwd,
      targetSnapshot: {
        coverage: targetSnap.coverage,
        cwd: targetSnap.cwd,
        beforeTreeOid: targetSnap.beforeTreeOid,
        repoRoot: targetSnap.repoRoot,
        gitDir: targetSnap.gitDir,
        repoObjects: targetSnap.repoObjects,
        objectDir: targetSnap.objectDir,
        shadowDir: targetSnap.shadowDir,
      },
      liveTreeOid: liveSnap?.treeOid ?? null,
      files,
      totalAdded,
      totalDeleted,
    }
  }

  /**
   * Perform targeted diff-driven restore to `targetSnap` with mandatory pre-revert safety backup (Redo).
   */
  async restoreToCheckpoint(sessionId, query, options = {}) {
    const { resolveHeader, signal, kind = 'undo' } = options
    await this.settleSession(sessionId)
    const found = await this.findCheckpoint(sessionId, query, resolveHeader)
    if (!found) {
      return {
        restored: false,
        restoreId: null,
        restoredCount: 0,
        deletedCount: 0,
        recreatedCount: 0,
        warnings: ['No workspace snapshot found for target turn.'],
        failed: [],
      }
    }
    const { checkpoint, laterTurns } = found
    return await this.withRootLock(checkpoint.repoRoot || checkpoint.cwd, async () => {
      return await this.executeRestore(sessionId, checkpoint, laterTurns, { kind, signal })
    })
  }

  /**
   * Redo (reverse) a previous restore using its saved `fromSnapshot` (pre-revert safety backup).
   */
  async redoRestore(restoreId, options = {}) {
    const { signal } = options
    const journal = await readJsonOptional(this.restoreFilePath(restoreId))
    if (!journal) {
      throw new Error(`Restore journal "${restoreId}" not found`)
    }
    const backupTarget = journal.fromSnapshot
    const syntheticLaterTurns = [{ captures: journal.fromCasCaptures ?? {} }]
    return await this.withRootLock(backupTarget.repoRoot || backupTarget.cwd, async () => {
      return await this.executeRestore(journal.sessionId, backupTarget, syntheticLaterTurns, {
        kind: 'redo',
        signal,
      })
    })
  }

  async executeRestore(sessionId, targetSnap, laterTurns, { kind, signal }) {
    const diff = await this.computeDiffFromSnapshot(targetSnap, laterTurns, signal)
    if (!diff.hasChanges) {
      return {
        restored: true,
        restoreId: null,
        restoredCount: 0,
        deletedCount: 0,
        recreatedCount: 0,
        warnings: [],
        failed: [],
      }
    }

    // Mandatory pre-revert backup snapshot (= Redo target!)
    const backupLive = await this.takeWorkspaceSnapshot(targetSnap.cwd, signal)
    const fromCasCaptures = {}
    for (const item of diff.files) {
      if (item.source === 'cas') {
        const key = normalizePathKey(item.absPath)
        fromCasCaptures[key] = await this.captureFileToCas(item.absPath)
      }
    }

    const restoreId = `restore-${Date.now()}-${randomUUID().slice(0, 8)}`
    const journal = {
      version: 1,
      restoreId,
      sessionId,
      kind,
      createdAt: Date.now(),
      fromSnapshot: {
        coverage: backupLive.coverage,
        cwd: backupLive.cwd,
        beforeTreeOid: backupLive.treeOid,
        repoRoot: backupLive.repoRoot,
        gitDir: backupLive.gitDir,
        repoObjects: backupLive.repoObjects,
        objectDir: backupLive.objectDir,
        shadowDir: backupLive.shadowDir,
      },
      fromCasCaptures,
      toSnapshot: diff.targetSnapshot,
      status: 'in-progress',
      applied: [],
    }
    await atomicWriteJson(this.restoreFilePath(restoreId), journal)

    const warnings = []
    const failed = []
    let restoredCount = 0
    let deletedCount = 0
    let recreatedCount = 0
    const dirsToPrune = new Set()

    const gitFiles = diff.files.filter(f => f.source === 'git')
    const casFiles = diff.files.filter(f => f.source === 'cas')

    // Batch-fetch all needed git blobs in ONE process
    let blobMap = new Map()
    const neededOids = [
      ...new Set(
        gitFiles
          .filter(f => f.gitStatus === 'M' || f.gitStatus === 'D' || f.gitStatus === 'T')
          .map(f => f.oldOid)
          .filter(oid => oid && !/^0+$/.test(oid)),
      ),
    ]
    if (neededOids.length > 0) {
      const gctx = this.gitContextFor(targetSnap)
      const batchRes = await runGit(['cat-file', '--batch'], {
        cwd: gctx.cwd,
        env: gctx.env,
        stdin: Buffer.from(neededOids.join('\n') + '\n', 'utf8'),
        signal,
        emptyHooksDir: this.emptyHooksDir,
      })
      if (batchRes.code !== 0) {
        throw new Error(`git cat-file --batch failed: ${batchRes.stderr.trim()}`)
      }
      blobMap = parseCatFileBatch(batchRes.stdout)
    }

    // Phase 1: Deletions and type-change removals FIRST (avoids file <-> dir conflicts)
    for (const item of gitFiles) {
      if (item.gitStatus !== 'A' && item.gitStatus !== 'T') continue
      if (!isWithinRoot(targetSnap.repoRoot, item.absPath)) {
        warnings.push(`Skipped unsafe path outside root: ${item.display}`)
        continue
      }
      try {
        await withWinRetry(() => rm(item.absPath, { recursive: item.gitStatus === 'T', force: true }))
        if (item.gitStatus === 'A') {
          deletedCount++
          dirsToPrune.add(dirname(item.absPath))
          journal.applied.push({ path: item.display, action: 'delete', ok: true })
        }
      } catch (error) {
        failed.push({ path: item.display, action: 'delete', error: String(error) })
        journal.applied.push({ path: item.display, action: 'delete', ok: false, error: String(error) })
      }
    }

    // Phase 1b: Prune empty directories left behind by deletions BEFORE Phase 2 writes
    // (prevents EISDIR if a deleted subtree is being replaced by a file at the same path)
    const pruneBase = targetSnap.repoRoot || targetSnap.cwd
    if (pruneBase) {
      const sortedDirs = [...dirsToPrune].sort((a, b) => b.length - a.length)
      for (let dir of sortedDirs) {
        while (dir && isWithinRoot(pruneBase, dir)) {
          try {
            await rmdir(dir)
            dir = dirname(dir)
          } catch {
            break
          }
        }
      }
    }

    // Phase 2: Creations & overwrites from git blobs
    for (const item of gitFiles) {
      if (item.gitStatus !== 'D' && item.gitStatus !== 'M' && item.gitStatus !== 'T') continue
      if (!isWithinRoot(targetSnap.repoRoot, item.absPath)) {
        warnings.push(`Skipped unsafe path outside root: ${item.display}`)
        continue
      }
      const blob = blobMap.get(item.oldOid)
      if (blob === undefined) {
        failed.push({ path: item.display, action: item.action, error: `Missing git object ${item.oldOid}` })
        journal.applied.push({ path: item.display, action: item.action, ok: false, error: 'missing blob' })
        continue
      }
      try {
        await mkdir(dirname(item.absPath), { recursive: true })
        if (item.oldMode === '120000') {
          await withWinRetry(() => rm(item.absPath, { force: true })).catch(() => {})
          await symlink(blob.toString('utf8'), item.absPath)
        } else {
          await atomicWriteBuffer(item.absPath, blob)
          if (process.platform !== 'win32') {
            await chmod(item.absPath, item.oldMode === '100755' ? 0o755 : 0o644).catch(() => {})
          }
        }
        if (item.gitStatus === 'D') recreatedCount++
        else restoredCount++
        journal.applied.push({ path: item.display, action: item.action, ok: true })
      } catch (error) {
        failed.push({ path: item.display, action: item.action, error: String(error) })
        journal.applied.push({ path: item.display, action: item.action, ok: false, error: String(error) })
      }
    }

    // Phase 3: Uncovered CAS entries (gitignored / out-of-repo / Tier 3)
    for (const item of casFiles) {
      const cap = item.capture
      if (!cap) continue
      if (cap.kind === 'oversized') {
        warnings.push(`Skipped oversized file (>16 MiB): ${item.display}`)
        continue
      }
      try {
        if (cap.kind === 'absent') {
          await withWinRetry(() => rm(item.absPath, { force: true }))
          deletedCount++
          journal.applied.push({ path: item.display, action: 'delete', ok: true })
        } else if (cap.kind === 'file') {
          const blob = await this.readCasBlob(cap.sha256)
          await atomicWriteBuffer(item.absPath, blob)
          if (process.platform !== 'win32' && typeof cap.mode === 'number') {
            await chmod(item.absPath, cap.mode).catch(() => {})
          }
          if (item.action === 'recreate') recreatedCount++
          else restoredCount++
          journal.applied.push({ path: item.display, action: item.action, ok: true })
        } else if (cap.kind === 'symlink') {
          await mkdir(dirname(item.absPath), { recursive: true })
          await withWinRetry(() => rm(item.absPath, { force: true })).catch(() => {})
          await symlink(cap.target, item.absPath)
          restoredCount++
          journal.applied.push({ path: item.display, action: item.action, ok: true })
        }
      } catch (error) {
        failed.push({ path: item.display, action: item.action, error: String(error) })
        journal.applied.push({ path: item.display, action: item.action, ok: false, error: String(error) })
      }
    }

    journal.status = failed.length === 0 ? 'completed' : (restoredCount + deletedCount + recreatedCount > 0 ? 'partial' : 'failed')
    await atomicWriteJson(this.restoreFilePath(restoreId), journal)

    return {
      restored: failed.length === 0,
      restoreId,
      restoredCount,
      deletedCount,
      recreatedCount,
      warnings,
      failed,
    }
  }
}
