// Forces the main thread to delegate code discovery: after SCOUT_GATE_BUDGET read/search calls in one
// user turn without any subagent spawned, further reads are denied with a "spawn scout" reason.
// Modes: reset (UserPromptSubmit) | pre (PreToolUse on Read|Grep|Glob|Bash|PowerShell|Agent|Task|codegraph MCP)
// SCOUT_GATE=block (default) | warn | off; SCOUT_GATE_BUDGET=3.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const mode = process.argv[2]
const gate = process.env.SCOUT_GATE || 'block'
const budgetEnv = process.env.SCOUT_GATE_BUDGET
const budget = budgetEnv && Number.isFinite(Number(budgetEnv)) ? Number(budgetEnv) : 3
// A turn whose reset hook failed must not inherit an exhausted counter forever.
const STALE_MS = 30 * 60 * 1000

// Reads of agent/config files and temp files are not code discovery.
const EXEMPT_PATH = /(^|[\\/])(\.claude|tmp)[\\/]|AppData[\\/]Local[\\/]Temp[\\/]|(^|[\\/])(CLAUDE|AGENTS|MEMORY)\.md$/i
const EXEMPT_ARG = /(^|[\s"'\\/])(\.claude[\\/]|tmp[\\/]|(CLAUDE|AGENTS|MEMORY)\.md\b)|AppData[\\/]Local[\\/]Temp[\\/]/i
const SHELL_READ =
  /^(rtk\s+)?(xargs\s+)?(cat|head|tail|less|more|bat|nl|sed\b.*\s-n|awk|grep|rg|findstr|find|ls|tree|wc|codegraph|read|git\s+(-C\s+\S+\s+)?(show|grep|blame)|get-content|gc|type|select-string|sls|get-childitem|gci|dir)\b/i

let input = {}
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}')
} catch {}

const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd()
const stateDir = join(root, '.claude', '.state')
const base = join(stateDir, `${input.session_id || 'default'}.scout`)
const counterFile = `${base}.json`
// Separate marker file: parallel hooks rewriting the counter can never clear it.
const delegatedFile = `${base}.delegated`

const loadReads = () => {
  try {
    const s = JSON.parse(readFileSync(counterFile, 'utf8'))
    return Date.now() - s.at < STALE_MS ? s.reads : 0
  } catch {
    return 0
  }
}
const saveReads = (reads) => {
  mkdirSync(stateDir, { recursive: true })
  const tmp = `${counterFile}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ reads, at: Date.now() }))
  renameSync(tmp, counterFile)
}
const out = (o) => process.stdout.write(JSON.stringify(o))

function isShellRead(command) {
  // Heredoc bodies are data, not commands: drop each body up to its closing tag.
  const cmd = String(command).replace(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\s*\1\s*(?=\n|$)/g, '')
  return cmd
    .split(/&&|\|\||;|\n/)
    .map((s) => s.split('|')[0].trim())
    .some((s) => {
      // `cat > file` writes; `cat src > file` still reads src.
      if (/^cat\s*>/.test(s)) return false
      const args = s.replace(/\d?>>?\s*\S+/g, '')
      return SHELL_READ.test(args) && !EXEMPT_ARG.test(args)
    })
}

function isRead(tool, ti = {}) {
  if (tool === 'Read' || tool === 'Grep' || tool === 'Glob') {
    return !EXEMPT_PATH.test(ti.file_path || ti.path || '')
  }
  if (tool === 'Bash' || tool === 'PowerShell') return isShellRead(ti.command || '')
  return /codegraph/i.test(tool || '')
}

try {
  if (gate === 'off') process.exit(0)
  if (mode === 'reset') {
    rmSync(delegatedFile, { force: true })
    saveReads(0)
    out({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: `subagent-dispatch: reading/searching more than ${budget} files yourself this turn is blocked until you spawn a subagent. Need to map code? Spawn \`scout\` (or \`Explore\` for a broad sweep) first; implement via \`worker\`; \`reviewer\` after changes.`,
      },
    })
  } else if (mode === 'pre') {
    // Hooks fired inside a subagent carry agent_id; subagents may read freely.
    if (input.agent_id) process.exit(0)
    const tool = input.tool_name
    if (tool === 'Agent' || tool === 'Task') {
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(delegatedFile, '')
      process.exit(0)
    }
    if (existsSync(delegatedFile) || !isRead(tool, input.tool_input)) process.exit(0)
    const reads = loadReads() + 1
    saveReads(reads)
    if (reads <= budget) process.exit(0)
    const reason = `Main thread already made ${budget} read/search calls this turn without delegating. Spawn the \`scout\` agent (or \`Explore\`) with a concrete brief (goal, files/areas, invariants, report as path:line) and work from its report. Spawning any subagent lifts this gate for the rest of the turn. If subagents are unavailable, tell the user; they can set env SCOUT_GATE=off (or warn) in .claude/settings.local.json.`
    out(
      gate === 'warn'
        ? { systemMessage: reason, hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: reason } }
        : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } },
    )
  }
} catch {
  // a hook error must never block the user
}
