// Blocks ending the turn if code changed this session and no `reviewer` ran after the last change.
// Modes: baseline (SessionStart) | mark (SubagentStop) | check (Stop)
// REVIEW_GATE_PATHS="frontend/src,backend/src" limits scope; default is the whole repo except .claude/node_modules/dist.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const mode = process.argv[2]
const only = (process.env.REVIEW_GATE_PATHS || '').split(',').map((s) => s.trim()).filter(Boolean)
const PATHSPEC = only.length
  ? only
  : ['.', ':(exclude).claude', ':(exclude)**/node_modules', ':(exclude)**/dist', ':(exclude)**/package-lock.json']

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

function codeHash() {
  const h = createHash('sha256')
  h.update(git('diff', 'HEAD', '--', ...PATHSPEC))
  const untracked = git('ls-files', '--others', '--exclude-standard', '--', ...PATHSPEC)
    .split('\n')
    .filter(Boolean)
    .sort()
  for (const f of untracked) {
    h.update(f)
    try {
      h.update(readFileSync(join(root, f)))
    } catch {}
  }
  return h.digest('hex')
}

const stateDir = join(root, '.claude', '.state')
const stateFile = join(stateDir, `${input.session_id || 'default'}.reviewed`)
const save = (hash) => {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(stateFile, hash)
}

try {
  if (mode === 'baseline') {
    save(codeHash())
  } else if (mode === 'mark') {
    const agent = input.agent_type || input.subagent_type || input.agent_name || ''
    // Plugin agents arrive namespaced (`subagent-dispatch:reviewer`).
    if (agent.split(':').pop() === 'reviewer') save(codeHash())
  } else if (mode === 'check') {
    if (input.stop_hook_active) process.exit(0)
    const reviewed = existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : null
    if (reviewed !== null && reviewed !== codeHash()) {
      process.stdout.write(
        JSON.stringify({
          decision: 'block',
          reason:
            'Code changed this session but no `reviewer` ran after the last change. Spawn the `reviewer` agent (skill subagent-dispatch) before reporting done.',
        }),
      )
    }
  }
} catch {
  // a hook error must never block the user
}
