```bash
kodr "inspect the project and summarize its purpose, inspect all the files" \
  --model thinkingmachines/inkling-2-mini
```

Result:

```
note context window 1048576 tokens (loaded for thinkingmachines/inkling-2-mini)
tool run_command ls -la && cat package.json
  -> ok exit 0
tool read_file README.md
  -> ok 107 lines
tool read_file NEXT.md
  -> ok 25 lines
tool read_file PROPOSAL.md
  -> ok 345 lines
tool run_command find . -type f -not -path './node_modules/*' -not -path './.git/*' -not -path './.kodr/*' | sort
  -> ok exit 0
tool read_file docs/usage.md
  -> ok 207 lines
tool read_file docs/providers.md
  -> ok 157 lines
tool read_file docs/tui.md
  -> ok 102 lines
tool read_file docs/review.md
  -> ok 111 lines
tool read_file docs/runs.md
  -> ok 167 lines
tool read_file docs/loop.md
  -> ok 292 lines
tool read_file docs/acp.md
  -> ok 407 lines
tool read_file docs/openshell-isolation.md
  -> ok 332 lines
tool run_command wc -l src/*.mjs src/tools/*.mjs bin/*.mjs scripts/*.mjs eval/*.mjs eval/arena/*.mjs eval/support/*.mjs | sort -n
  -> ok exit 0
tool read_file bin/kodr.mjs
  -> ok 6 lines
tool read_file src/cli.mjs
  -> ok 200 lines
tool read_file src/cli.mjs
  -> ok 250 lines
tool read_file src/cli.mjs
  -> ok 250 lines
tool read_file src/cli.mjs
  -> ok 250 lines
tool search ^(export )?(async )?function  (src/cli.mjs)
  -> ok 0 matches
tool run_command grep -nE '^(export )?(async )?function |^const [A-Za-z_]+ = ' src/cli.mjs | head -80
  -> ok exit 0
tool read_file src/harness.mjs
  -> ok 150 lines
tool run_command grep -nE '^(export )?(async )?function |^const [A-Za-z_]+ = ' src/harness.mjs
  -> ok exit 0
tool read_file src/harness.mjs
  -> ok 180 lines
tool read_file src/harness.mjs
  -> ok 200 lines
tool read_file src/harness.mjs
  -> ok 200 lines
tool read_file src/harness.mjs
  -> ok 120 lines
tool run_command grep -nE '^(export )?(async )?function |^const [A-Za-z_]+ = ' src/tool-loop.mjs
  -> ok exit 0
tool run_command grep -nE '^(export )?(async )?function |^const [A-Za-z_]+ = ' src/tool-loop.mjs | head -60; echo ---; file src/tool-loop.mjs
  -> ok exit 0
tool run_command head -c 400 src/tool-loop.mjs | od -c | head -20
  -> ok exit 0
tool run_command grep -nP '[\x00-\x08\x0b\x0c\x0e-\x1f]' src/tool-loop.mjs | head; echo "exit: $?"
  -> ok exit 0
tool run_command LC_ALL=C grep -n '[^\x09\x0a\x0d\x20-\x7e]' src/tool-loop.mjs | head -5; echo ---; LC_ALL=C grep -c '[^\x09\x0a\x0d\x20-\x7e]' src/tool-loop.mjs
  -> ok exit 0
tool run_command grep -nE '^(export )?(async )?function |^const [A-Za-z_]+ = ' src/tool-loop.mjs 2>&1 | head -60
  -> ok exit 0
tool run_command grep -aE '^(export )?(async )?function |^const [A-Za-z_]+ = ' src/tool-loop.mjs | head -60
  -> ok exit 0
tool read_file src/tool-loop.mjs
  -> ok 120 lines
tool run_command grep -aE '^(export )?(async )?function |^const [A-Za-z_]+ = ' src/model.mjs
  -> ok exit 0
tool read_file src/model.mjs
  -> ok 120 lines
tool read_file src/tools/index.mjs
  -> ok 230 lines
tool read_file src/provider.mjs
  -> ok 99 lines
tool read_file src/context.mjs
  -> ok 269 lines
tool read_file src/reporter.mjs
  -> ok 190 lines
tool read_file src/verify.mjs
  -> ok 48 lines
tool read_file src/heal.mjs
  -> ok 229 lines
tool run_command grep -aE '^(export )?(async )?function |^const [A-Za-z_]+ = ' src/compact.mjs src/memory.mjs src/review.mjs src/goal.mjs src/loop.mjs src/shell.mjs src/hooks.mjs src/incident.mjs src/stats.mjs src/skills.mjs src/think.mjs src/verdict.mjs src/commit.mjs src/debug-log.mjs src/doctor.mjs src/env.mjs src/ignore.mjs src/lms.mjs src/loop-adapters.mjs src/loop-git.mjs src/loop-record.mjs src/path-jail.mjs src/prompts.mjs src/retry-wait.mjs src/tool-recovery.mjs 2>&1 | head -150
  -> ok exit 0
tool read_file src/shell.mjs
  -> ok 120 lines
tool read_file src/tools/run-command.mjs
  -> ok 297 lines
tool read_file src/path-jail.mjs
  -> ok 80 lines
tool read_file src/tools/read-file.mjs
  -> ok 284 lines
tool read_file specs/BACKLOG.md
  -> ok 147 lines
tool run_command ls specs/ && echo --- && ls prompts/ examples/ eval/ scripts/ docker/ .github/workflows/
  -> ok exit 0
note stopped after 50 tool turns

---
tokens: 3092096 in / 4330 out
```
