# bibg-tools

Claude Code marketplace with one plugin: **subagent-dispatch**.

## Install

```
/plugin marketplace add hungtrinhh/claude-subagent-dispatch
/plugin install subagent-dispatch@bibg-tools
```

Restart or run `/reload-plugins`, then check `/hooks` and `/agents`.

## What it ships

| Part | Purpose |
|---|---|
| skill `subagent-dispatch` | When to spawn which subagent and model; briefing template |
| agents `scout` (haiku), `worker` (sonnet), `reviewer` (sonnet) | Read-only mapping, scoped implementation, post-change review |
| hooks `PreToolUse` / `PostToolUse` / `PostToolUseFailure` / `SubagentStop` / `Stop` (review gate) | Block finishing a turn until `reviewer` ran after this session's last code change |
| hooks `UserPromptSubmit` / `PreToolUse` (scout gate) | Deny bulk reads in the main thread until a subagent (`scout`) is spawned this turn |

## Configuration

- `REVIEW_GATE_PATHS="frontend/src,backend/src"` restricts which paths count as code.
- `SCOUT_GATE=warn|off`, `SCOUT_GATE_BUDGET=3` tune the scout gate (set under `env` in `.claude/settings.local.json`).
- Add `.claude/.state/` to `.gitignore`.
- Disable the gate: turn off the plugin or remove it with `/plugin`.

## Layout

```
.claude-plugin/marketplace.json
plugins/subagent-dispatch/
  .claude-plugin/plugin.json
  skills/subagent-dispatch/SKILL.md
  agents/{scout,worker,reviewer}.md
  hooks/hooks.json
  scripts/{review-gate,scout-gate}.mjs
```
