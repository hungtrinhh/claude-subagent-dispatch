---
name: subagent-dispatch
description: >
  Decide when and how to spawn subagents (scout, worker, reviewer, Explore,
  Plan) and which model (haiku/sonnet/opus) each should use. Use when: editing
  code in 2+ files, touching a feature not yet read this session, a task has
  several independent steps, after ANY code change (before reporting done), or
  the user says "use subagents", "in parallel", "review it", "map the code".
  Do NOT use for pure Q&A, edits to a single known file, typos, or a single
  shell command.
---

# subagent-dispatch

The main thread owns decisions and integrates results. Agents do the heavy or
read-intensive work.

## Pick agent and model

| Situation | Agent | Model |
|---|---|---|
| Map files/call paths, impact check before editing | `scout` | haiku |
| Broad sweep across many directories/naming conventions | `Explore` | haiku |
| Design, several architectural options | `Plan` | sonnet |
| Implement a step with a clear file scope | `worker` | sonnet |
| Review a diff after changes | `reviewer` | sonnet |

This plugin ships `scout`, `worker`, `reviewer`. They may appear namespaced as
`subagent-dispatch:scout` etc.; a project-level agent of the same name wins.

Model rule: haiku = read/search; sonnet = write code, design, review. Always pass
`model` explicitly. opus only for truly hard work (security, races, cross-cutting
changes, unclear root cause after a failed try, design with real trade-offs), with
the reason in one line of the brief.

## Workflow

1. **Related code not read yet (2+ files)** -> spawn `scout` first. Do not grep in bulk yourself.
2. **Direction unclear** -> `Plan` (or plan mode) before editing.
3. **2+ independent steps with no shared files** -> several `worker`s in the SAME message. Never let two workers edit the same file.
4. **Main thread** integrates and resolves overlaps (shared types, routing, config).
5. **After any code change (except a typo/one-liner)** -> spawn `reviewer` before reporting done.
6. **Verify**: run the project's build/lint/test commands; for UI changes check the runtime in a browser. If something was not verified, say so.

## Briefing an agent

Agents cannot see the conversation. The prompt must include:
- The goal in one sentence, plus why.
- Files/directories it may touch (worker) or should map (scout).
- What is already known or ruled out, and relevant invariants from the project's CLAUDE.md/AGENTS.md.
- Report format: `path:line`, terse.

## Enforcement (bundled hooks)

The plugin registers these hooks automatically; nothing to install:
- Review gate (`review-gate.mjs`):
  - `PostToolUse` (Edit/Write/MultiEdit/NotebookEdit) -> record the edited file as touched by this session;
    `PreToolUse`/`PostToolUse` (Bash/PowerShell) -> files whose content changed while the command ran count as touched too.
    Only this session's files count, so another session editing the same repo never blocks it. Shell commands
    running longer than 2 minutes (builds, containers) are not charged, since others may edit files meanwhile.
  - `SubagentStop` -> if the agent is `reviewer`, record the hash of the touched files at review time.
  - `Stop` -> if touched files (still differing from HEAD) changed since the last review, block ending the turn
    and require a `reviewer` run.
- Scout gate (`scout-gate.mjs`):
  - `UserPromptSubmit` -> reset the per-turn read counter and inject a one-line reminder.
  - `PreToolUse` (Read/Grep/Glob, read-like Bash/PowerShell, CodeGraph MCP, Agent) -> after `SCOUT_GATE_BUDGET`
    (default 3) read/search calls in the main thread with no subagent spawned this turn, deny further reads with a
    "spawn scout" reason. Any Agent call lifts the gate for the turn; calls inside subagents (`agent_id`) and reads of
    `.claude/`, temp, `CLAUDE.md`/`AGENTS.md` are not counted. Only the first command of a pipe is checked
    (`build | tail` is fine) and heredoc bodies are ignored.

Environment (set under `env` in `.claude/settings.local.json`): `SCOUT_GATE=warn` only warns, `off` disables the
scout gate; `REVIEW_GATE_PATHS="src,lib"` limits the review gate to those paths
(default: whole repo except `.claude`, `node_modules`, `dist`). State lives in
`.claude/.state/` (gitignore it). A hook error never blocks the user.

## When NOT to use agents

Pure Q&A, an edit to a single known file, a typo, one shell command. Extra
spawns cost tokens without improving accuracy.
