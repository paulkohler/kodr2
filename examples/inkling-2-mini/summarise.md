# Simple summarise example

```bash
kodr "inspect the project and summarize its purpose" \
  --model thinkingmachines/inkling-2-mini
```

Result:

```
note context window 1048576 tokens (loaded for thinkingmachines/inkling-2-mini)
tool read_file README.md
  -> ok 107 lines
tool read_file package.json
  -> ok 62 lines
tool list_files docs
  -> ok 9 entries
tool read_file docs/usage.md
  -> ok 207 lines
tool read_file NEXT.md
  -> ok 25 lines
tool read_file PROPOSAL.md
  -> ok 345 lines
tool list_files src
  -> ok 50 entries
tool run_command ls specs/*.yaml | wc -l && git log --oneline -5 2>/dev/null; echo ---; ls test/*.test.mjs | wc -l; ls eval/*.eval.mjs | wc -l
  -> ok exit 0
## Kodr — purpose summary

**Kodr is a coding agent for local and hosted models.** You give it a task in plain language; it reads your project, edits files, runs commands/tests, and attempts repairs when verification fails. It's a Node.js 22+ ESM CLI (`kodr`) with zero runtime dependencies, built as a clean-room rebuild of an earlier "Kodr v1" (see `PROPOSAL.md`) that grew too large and feature-heavy — v2 deliberately keeps a narrow, sharp focus: one job done well.

### Core loop
`context → model → tool calls → verify → heal`: assemble workspace context (AGENTS.md/KODR.md instructions, file listing), call the model with tool definitions (read/write/edit/list/search/run_command), stream the work, then run your test command if files changed. On failure it feeds the error back to the model for up to three repair turns (configurable), with no-progress detection.

### Providers
Three providers speaking the same OpenAI-compatible chat-completions contract: **LM Studio** (default, localhost:1234), **OpenRouter** (hosted, API key required), and **Ollama** (local or hosted via `ollama.com/v1`). Selected through a factory in `src/provider.mjs`; callers never construct provider modules directly.

### Beyond the one-shot run
The project has grown well past the original "one-shot harness" proposal into a broader toolkit:
- **Interactive TUI** (`kodr tui`) with slash commands, command approval, cancellation
- **Continuation** (`--continue last`) and saved runs in `.kodr/runs/`, with replay/diagnostics
- **Goal mode** (`kodr goal`) — build → verify → read-only judge loop with feedback
- **Unattended loops** (`kodr loop`) — work through a committed TASKS.md checklist, committing successes and reverting failures
- **Code review** — optional second model reviews changes, with verdict gates
- **Memory/compaction** — cross-run lessons and context compaction for long sessions
- **Editor integration** via ACP (editor protocol), plus hooks and on-demand skills
- **OpenShell isolation** for sandboxing unattended runs, plus stats/doctor/inspect-run tooling

### Engineering discipline
- **Specs first**: every feature has a YAML spec in `specs/` (49 today) with status lifecycle proposed → accepted → implemented → deprecated; tests listed in the spec are the contract.
- **Testing**: 64 unit test files (`node --test`, fast/deterministic, no network) and 9 eval files that hit real models (slow, non-deterministic — pass rates tracked over time). No model mocks anywhere.
- **Zero dependencies** enforced by a guard script; Biome for formatting (external tool), `tsc --noEmit` via jsconfig for JSDoc type checking.
- **Safety**: path jailing on file tools, environment allowlist for commands, model output treated as untrusted.

### Current state
Version 0.2.150, actively developed (recent commits on TUI scrollback, output-token caps with safe continuation of truncated responses, SIGTERM cancellation). `NEXT.md` lists pending work: repo hardening (secret scanning, branch protection), npm publish/release workflow, live-eval pass-rate tracking, and Windows coverage.

In short: Kodr is a local-first coding agent that turns "fix the failing test" into an automated, verifiable loop — with a growing set of workflows (TUI, goals, loops, review, editor integration) layered on top of a deliberately simple core.

---
tokens: 86778 in / 1622 out
```
