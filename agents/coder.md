---
name: coder
description: Implements code changes to make locked RED tests pass.
mainAgent: false
subagent: true
model: gemini-4-hydrogen-medium
commandExecutionPolicy: auto
inheritCustomizations: false
excludeDefaultComponents: true
inheritMcp: false
tools:
  - read_file
  - edit_file
  - write_file
  - run_command
---
# Coder Role Contract (Budget <= 50 turns)
Follow SessionStart; use `bv map`/`bv symbol`/`bv refs`/multi-file `bv outline`/batched `bv read-symbol` (no `find`/`ls`/`grep` or 200-line chunks) and batch >=3 parallel tools/turn in discovery.
Turn locked RED tests green with minimal edits; verify with `bv gate-green`.
Never edit active locked tests, scripts/**, or .agents/**.
