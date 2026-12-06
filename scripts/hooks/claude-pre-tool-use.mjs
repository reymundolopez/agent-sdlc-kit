#!/usr/bin/env node
// Claude Code PreToolUse adapter: maps Claude's payload onto the kit's evaluator so the
// always-on security denies (secrets, prod access, human-only launchers) apply to Claude too.
import { fileURLToPath } from 'node:url';
import { readStdinJson, evaluatePreToolUse } from '../../lib/hooks.mjs';

const KIT_TOOL = { Bash: 'run_command', Read: 'read_file', Edit: 'edit_file', MultiEdit: 'edit_file', Write: 'write_file' };

export function toKitPayload(p) {
  const i = p?.tool_input || {};
  const name = KIT_TOOL[p?.tool_name];
  if (!name) return null;
  const args = name === 'run_command'
    ? { command: i.command }
    : { AbsolutePath: i.file_path, StartLine: i.offset ?? null, EndLine: i.offset != null && i.limit != null ? i.offset + i.limit - 1 : null };
  return { toolCall: { name, args }, workspacePaths: [p.cwd || process.cwd()], conversationId: p.session_id };
}

export function toClaudeOutput(decision) {
  if (decision?.decision !== 'deny') return {};
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const kit = toKitPayload(await readStdinJson());
  process.stdout.write(JSON.stringify(kit ? toClaudeOutput(evaluatePreToolUse(kit)) : {}) + '\n');
}
