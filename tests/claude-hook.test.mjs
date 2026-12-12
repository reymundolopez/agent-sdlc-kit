import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { toKitPayload, toClaudeOutput } from '../scripts/hooks/claude-pre-tool-use.mjs';
import { evaluatePreToolUse } from '../lib/hooks.mjs';

const TEMPLATE_CFG = JSON.parse(
  readFileSync(new URL('../templates/sdlc.config.json', import.meta.url), 'utf8')
);

function makeRepo(configOverrides = null) {
  const dir = mkdtempSync(join(tmpdir(), 'bv-claude-hook-test-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'test-repo', version: '1.0.0' }), 'utf8');
  if (configOverrides) {
    mkdirSync(join(dir, '.agents'), { recursive: true });
    const cfg = structuredClone(TEMPLATE_CFG);
    Object.assign(cfg, configOverrides);
    if (configOverrides.security) {
      cfg.security = { ...TEMPLATE_CFG.security, ...configOverrides.security };
    }
    writeFileSync(join(dir, '.agents', 'sdlc.config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  }
  return dir;
}

describe('Claude Code PreToolUse adapter (claude-pre-tool-use.mjs)', () => {
  const tempDirs = [];
  const track = (dir) => {
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length) {
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  describe('toKitPayload', () => {
    it('maps Bash to run_command with command, workspacePaths, and conversationId', () => {
      const kit = toKitPayload({
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
        cwd: '/tmp/repo',
        session_id: 'sess-123'
      });
      assert.deepEqual(kit, {
        toolCall: { name: 'run_command', args: { command: 'git status' } },
        workspacePaths: ['/tmp/repo'],
        conversationId: 'sess-123'
      });
    });

    it('maps Read to read_file with offset/limit converted to 1-based inclusive StartLine/EndLine', () => {
      const withRange = toKitPayload({
        tool_name: 'Read',
        tool_input: { file_path: '/tmp/repo/src/a.js', offset: 10, limit: 25 },
        cwd: '/tmp/repo',
        session_id: 'sess-read'
      });
      assert.deepEqual(withRange, {
        toolCall: {
          name: 'read_file',
          args: { AbsolutePath: '/tmp/repo/src/a.js', StartLine: 10, EndLine: 34 }
        },
        workspacePaths: ['/tmp/repo'],
        conversationId: 'sess-read'
      });

      const withoutRange = toKitPayload({
        tool_name: 'Read',
        tool_input: { file_path: '/tmp/repo/src/a.js' },
        cwd: '/tmp/repo',
        session_id: 'sess-read'
      });
      assert.deepEqual(withoutRange.toolCall.args, {
        AbsolutePath: '/tmp/repo/src/a.js',
        StartLine: null,
        EndLine: null
      });
    });

    it('maps Edit, MultiEdit, and Write to edit_file / write_file', () => {
      const edit = toKitPayload({
        tool_name: 'Edit',
        tool_input: { file_path: '/tmp/repo/a.js' },
        cwd: '/tmp/repo',
        session_id: 's1'
      });
      assert.equal(edit.toolCall.name, 'edit_file');
      assert.equal(edit.toolCall.args.AbsolutePath, '/tmp/repo/a.js');

      const multiEdit = toKitPayload({
        tool_name: 'MultiEdit',
        tool_input: { file_path: '/tmp/repo/b.js' },
        cwd: '/tmp/repo',
        session_id: 's1'
      });
      assert.equal(multiEdit.toolCall.name, 'edit_file');
      assert.equal(multiEdit.toolCall.args.AbsolutePath, '/tmp/repo/b.js');

      const write = toKitPayload({
        tool_name: 'Write',
        tool_input: { file_path: '/tmp/repo/c.js' },
        cwd: '/tmp/repo',
        session_id: 's1'
      });
      assert.equal(write.toolCall.name, 'write_file');
      assert.equal(write.toolCall.args.AbsolutePath, '/tmp/repo/c.js');

      assert.equal(toKitPayload({ tool_name: 'Glob', tool_input: { pattern: '*.js' } }), null);
    });
  });

  describe('toClaudeOutput', () => {
    it('maps deny decisions to hookSpecificOutput.permissionDecision="deny" with reason', () => {
      assert.deepEqual(
        toClaudeOutput({ decision: 'deny', reason: 'SECURITY DENY: blocked' }),
        {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'SECURITY DENY: blocked'
          }
        }
      );
    });

    it('maps allow or missing decisions to {}', () => {
      assert.deepEqual(toClaudeOutput({ decision: 'allow' }), {});
      assert.deepEqual(toClaudeOutput(null), {});
    });
  });

  describe('end-to-end evaluatePreToolUse via toKitPayload/toClaudeOutput', () => {
    const runAdapter = (claudePayload) => {
      const kit = toKitPayload(claudePayload);
      return kit ? toClaudeOutput(evaluatePreToolUse(kit)) : {};
    };

    it('(a) unconfigured repo allows .env reads/commands and creates no .bv/ directory', () => {
      const dir = track(makeRepo(null));

      const readOut = runAdapter({
        tool_name: 'Read',
        tool_input: { file_path: join(dir, '.env') },
        cwd: dir,
        session_id: 'claude-unconf-1'
      });
      assert.deepEqual(readOut, {});

      const bashOut = runAdapter({
        tool_name: 'Bash',
        tool_input: { command: 'cat .env.local' },
        cwd: dir,
        session_id: 'claude-unconf-1'
      });
      assert.deepEqual(bashOut, {});
      assert.equal(existsSync(join(dir, '.bv')), false);
    });

    it('(b) mode: "opt-in" with applyOutsideSdlc: true blocks .env and ssh, allows normal commands/reads', () => {
      const dir = track(
        makeRepo({
          enabled: true,
          mode: 'opt-in',
          security: { enabled: true, applyOutsideSdlc: true, blockSsh: true }
        })
      );

      const envReadOut = runAdapter({
        tool_name: 'Read',
        tool_input: { file_path: join(dir, '.env') },
        cwd: dir,
        session_id: 'claude-optin-sec-1'
      });
      assert.equal(envReadOut.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(envReadOut.hookSpecificOutput?.permissionDecisionReason || '', /SECURITY DENY/);

      const envBashOut = runAdapter({
        tool_name: 'Bash',
        tool_input: { command: 'cat .env.local' },
        cwd: dir,
        session_id: 'claude-optin-sec-1'
      });
      assert.equal(envBashOut.hookSpecificOutput?.permissionDecision, 'deny');

      const sshOut = runAdapter({
        tool_name: 'Bash',
        tool_input: { command: 'ssh prod-box "uptime"' },
        cwd: dir,
        session_id: 'claude-optin-sec-1'
      });
      assert.equal(sshOut.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(sshOut.hookSpecificOutput?.permissionDecisionReason || '', /ssh\/scp/i);

      const okReadOut = runAdapter({
        tool_name: 'Read',
        tool_input: { file_path: join(dir, 'package.json'), offset: 1, limit: 20 },
        cwd: dir,
        session_id: 'claude-optin-sec-1'
      });
      assert.deepEqual(okReadOut, {});

      const okBashOut = runAdapter({
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
        cwd: dir,
        session_id: 'claude-optin-sec-1'
      });
      assert.deepEqual(okBashOut, {});
    });

    it('(c) mode: "opt-in" with applyOutsideSdlc: false allows .env outside SDLC', () => {
      const dir = track(
        makeRepo({
          enabled: true,
          mode: 'opt-in',
          security: { enabled: true, applyOutsideSdlc: false }
        })
      );

      const envReadOut = runAdapter({
        tool_name: 'Read',
        tool_input: { file_path: join(dir, '.env') },
        cwd: dir,
        session_id: 'claude-optin-off-1'
      });
      assert.deepEqual(envReadOut, {});

      const envBashOut = runAdapter({
        tool_name: 'Bash',
        tool_input: { command: 'cat .env' },
        cwd: dir,
        session_id: 'claude-optin-off-1'
      });
      assert.deepEqual(envBashOut, {});
    });
  });
});
