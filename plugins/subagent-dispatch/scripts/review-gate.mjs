// Blocks ending the turn if files changed by THIS session were not reviewed by `reviewer` after their last change.
// Only files the session touched count, so changes made by another session in the same repo never block it.
// Modes: snap (PreToolUse Bash|PowerShell)
//        | track (PostToolUse Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell, PostToolUseFailure Bash|PowerShell)
//        | mark (SubagentStop) | check (Stop)
// A shell command is charged with the files that changed while it ran; commands running longer than
// LONG_CMD_MS (builds, containers) are not, since another session may edit files meanwhile.
// REVIEW_GATE_PATHS="frontend/src,backend/src" limits scope; default is the whole repo except .claude/node_modules/dist.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'

const mode = process.argv[2]
const only = (process.env.REVIEW_GATE_PATHS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean)
const EXCLUDED = /(^|\/)(\.claude|node_modules|dist)(\/|$)|(^|\/)package-lock\.json$/

let input = {}
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}')
} catch {}

const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd()
const git = (...args) =>
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })

const LONG_CMD_MS = 2 * 60 * 1000
const stateDir = join(root, '.claude', '.state')
const sid = input.session_id || 'default'
const base = join(stateDir, sid)
const reviewedFile = `${base}.reviewed`
const touchedFile = `${base}.touched`
const snapFile = input.tool_use_id ? `${base}.snap.${input.tool_use_id}.json` : null

// git status paths are relative to the repo top level, which may sit above the project dir (monorepo).
let top = root
try {
  top = git('rev-parse', '--show-toplevel').trim()
} catch {}
const projectRel = relative(top, root).replaceAll('\\', '/')
const win = process.platform === 'win32'
const norm = (p) => (win ? p.toLowerCase() : p)

const inScope = (rel) => {
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false
  const r = norm(rel)
  const pr = norm(projectRel)
  if (pr && !(r === pr || r.startsWith(`${pr}/`))) return false
  const inProject = projectRel ? rel.slice(projectRel.length + 1) : rel
  return !EXCLUDED.test(inProject) && (!only.length || only.some((p) => inProject === p || inProject.startsWith(`${p}/`)))
}
const toRel = (p) => relative(top, isAbsolute(p) ? p : join(root, p)).replaceAll('\\', '/')
const fileHash = (rel) => {
  try {
    return createHash('sha256').update(readFileSync(join(top, rel))).digest('hex')
  } catch {
    return '<deleted>'
  }
}

// Dirty (modified/added/deleted/untracked) in-scope files, from `git status -z`.
function dirty() {
  const parts = git('status', '--porcelain', '-z', '--untracked-files=all').split('\0')
  const files = []
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]
    if (e.length < 4) continue
    const rel = e.slice(3)
    if (inScope(rel)) files.push(rel)
    if ('RC'.includes(e[0]) || 'RC'.includes(e[1])) i++ // rename/copy: next entry is the old path
  }
  return files
}
const dirtyHashes = () => Object.fromEntries(dirty().map((f) => [f, fileHash(f)]))

const touch = (files) => {
  const rels = files.map(toRel).filter(inScope)
  if (!rels.length) return
  mkdirSync(stateDir, { recursive: true })
  appendFileSync(touchedFile, rels.map((f) => `${f}\n`).join(''))
}

// Hash of this session's touched files that still differ from HEAD; '' when there is nothing to review.
function touchedHash() {
  if (!existsSync(touchedFile)) return ''
  const touched = new Set(readFileSync(touchedFile, 'utf8').split('\n').filter(Boolean).map(norm))
  const live = dirty().filter((f) => touched.has(norm(f))).sort()
  if (!live.length) return ''
  const h = createHash('sha256')
  for (const f of live) h.update(`${f}\0${fileHash(f)}\0`)
  return h.digest('hex')
}

try {
  if (mode === 'snap') {
    if (!snapFile) process.exit(0)
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(snapFile, JSON.stringify(dirtyHashes()))
  } else if (mode === 'track') {
    const ti = input.tool_input || {}
    if (input.tool_name === 'Bash' || input.tool_name === 'PowerShell') {
      // Attribute to this session the files whose content changed while its shell command ran.
      if (!snapFile || !existsSync(snapFile)) process.exit(0)
      const before = JSON.parse(readFileSync(snapFile, 'utf8'))
      const ranMs = Date.now() - statSync(snapFile).mtimeMs
      rmSync(snapFile, { force: true })
      if (ranMs > LONG_CMD_MS) process.exit(0)
      const after = dirtyHashes()
      touch([...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => before[f] !== after[f]))
    } else {
      touch([ti.file_path || ti.notebook_path].filter(Boolean))
    }
  } else if (mode === 'mark') {
    const agent = input.agent_type || input.subagent_type || input.agent_name || ''
    // Plugin agents arrive namespaced (`subagent-dispatch:reviewer`).
    if (agent.split(':').pop() === 'reviewer') {
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(reviewedFile, touchedHash())
    }
  } else if (mode === 'check') {
    if (input.stop_hook_active) process.exit(0)
    // Snapshots of denied or interrupted commands never get a track call.
    for (const f of existsSync(stateDir) ? readdirSync(stateDir) : []) {
      const p = join(stateDir, f)
      try {
        if (f.startsWith(`${basename(base)}.snap.`) && Date.now() - statSync(p).mtimeMs > 60 * 60 * 1000) rmSync(p, { force: true })
      } catch {} // a concurrent track may have removed it
    }
    const current = touchedHash()
    const reviewed = existsSync(reviewedFile) ? readFileSync(reviewedFile, 'utf8') : ''
    if (current && current !== reviewed) {
      process.stdout.write(
        JSON.stringify({
          decision: 'block',
          reason:
            'Files changed by this session were not reviewed after their last change. Spawn the `reviewer` agent (skill subagent-dispatch) before reporting done.',
        }),
      )
    }
  }
} catch {
  // a hook error must never block the user
}
