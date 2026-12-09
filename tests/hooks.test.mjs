import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  evaluateSessionStart,
  evaluatePreToolUse,
  evaluatePostToolUse,
  evaluatePreInvocation,
  evaluateStop,
  checkTurnBudget
} from '../lib/hooks.mjs';
import { computeFileBlobHash } from '../lib/core.mjs';

describe('agent-sdlc-kit Hook Enforcement & TDD Unit Suite', () => {
  let tmpWorkspace;

  before(() => {
    tmpWorkspace = mkdtempSync(join(tmpdir(), 'bv-hooks-test-'));
    mkdirSync(join(tmpWorkspace, '.agents'), { recursive: true });
    mkdirSync(join(tmpWorkspace, '.bv', 'state'), { recursive: true });
    mkdirSync(join(tmpWorkspace, 'apps', 'backend', 'src'), { recursive: true });
    writeFileSync(
      join(tmpWorkspace, 'package.json'),
      JSON.stringify({ name: 'test-repo', version: '1.0.0' }),
      'utf8'
    );
    const tplCfg = JSON.parse(readFileSync(new URL('../templates/sdlc.config.json', import.meta.url), 'utf8'));
    tplCfg.enabled = true;
    tplCfg.mode = 'always';
    tplCfg.security = { ...(tplCfg.security || {}), enabled: true, applyOutsideSdlc: true };
    writeFileSync(
      join(tmpWorkspace, '.agents', 'sdlc.config.json'),
      JSON.stringify(tplCfg, null, 2),
      'utf8'
    );
  });

  after(() => {
    rmSync(tmpWorkspace, { recursive: true, force: true });
  });

  it('Always-On Security Denies: blocks mysql, pm2, sudo, printenv, env, and .env* across ALL sessions', () => {
    const forbiddenCommands = [
      'mysql -u root -p',
      'pm2 restart bv-backend',
      'sudo rm -rf /tmp/x',
      'printenv',
      'env',
      'cat .env.local',
      'cat apps/backend/.env',
      'infisical secrets get ADMIN_PASSWORD',
      'cat ~/.bv-admin-env',
      'bv ledger && bv verify'
    ];

    for (const cmd of forbiddenCommands) {
      const res = evaluatePreToolUse(
        {
          conversationId: 'adhoc-chat-1',
          workspacePaths: [tmpWorkspace],
          toolCall: { name: 'run_command', args: { CommandLine: cmd } }
        },
        tmpWorkspace
      );
      assert.strictEqual(res.decision, 'deny', `Expected command "${cmd}" to be denied`);
      assert.ok(res.reason && res.reason.includes('SECURITY DENY'), `Expected SECURITY DENY reason for "${cmd}"`);
    }
  });

  it('Selective SSH/SCP/SFTP Scoping: blocks ssh/scp/sftp and /.ssh/ only inside restricted workspaces', () => {
    const sshCommands = ['ssh linode "uptime"', 'scp file.txt user@host:/tmp/', 'sftp user@host'];

    // 1. Inside /Users/reymundolopez/BV (via workspacePaths, payload.cwd, or startDir) -> DENY
    for (const cmd of sshCommands) {
      const viaWs = evaluatePreToolUse({
        conversationId: 'bv-chat-1',
        workspacePaths: ['/Users/reymundolopez/BV/bv-ososapp'],
        toolCall: { name: 'run_command', args: { CommandLine: cmd } }
      });
      assert.strictEqual(viaWs.decision, 'deny', `Expected "${cmd}" to be denied in BV subdir`);

      const viaCwd = evaluatePreToolUse({
        conversationId: 'bv-chat-2',
        cwd: '/Users/reymundolopez/BV',
        toolCall: { name: 'run_command', args: { CommandLine: cmd } }
      });
      assert.strictEqual(viaCwd.decision, 'deny', `Expected "${cmd}" to be denied via payload.cwd`);

      const viaStartDir = evaluatePreToolUse(
        {
          conversationId: 'bv-chat-3',
          toolCall: { name: 'run_command', args: { CommandLine: cmd } }
        },
        '/Users/reymundolopez/BV'
      );
      assert.strictEqual(viaStartDir.decision, 'deny', `Expected "${cmd}" to be denied via startDir`);
    }

    const bvSshRead = evaluatePreToolUse({
      conversationId: 'bv-chat-4',
      cwd: '/Users/reymundolopez/BV',
      toolCall: { name: 'read_file', args: { Path: '/Users/reymundolopez/.ssh/config' } }
    });
    assert.strictEqual(bvSshRead.decision, 'deny', 'Expected /.ssh/ read to be denied inside BV');

    // 2. Outside /Users/reymundolopez/BV (including sibling prefix BV-other) -> ALLOW
    for (const outsideDir of ['/Users/reymundolopez/other-project', '/Users/reymundolopez/BV-other', tmpWorkspace]) {
      for (const cmd of [...sshCommands, 'ftp files.example.com']) {
        const res = evaluatePreToolUse(
          {
            conversationId: 'other-chat-1',
            cwd: outsideDir,
            toolCall: { name: 'run_command', args: { CommandLine: cmd } }
          },
          outsideDir
        );
        assert.strictEqual(res.decision, 'allow', `Expected "${cmd}" to be allowed in ${outsideDir}`);
      }

      const otherSshRead = evaluatePreToolUse({
        conversationId: 'other-chat-2',
        cwd: outsideDir,
        toolCall: { name: 'read_file', args: { Path: '/Users/reymundolopez/.ssh/config' } }
      });
      assert.strictEqual(otherSshRead.decision, 'allow', `Expected /.ssh/ read to be allowed in ${outsideDir}`);
    }

    // 3. Opt-in extra restricted directory via BV_SSH_BLOCK_DIRS -> DENY
    process.env.BV_SSH_BLOCK_DIRS = tmpWorkspace;
    try {
      const optInRes = evaluatePreToolUse({
        conversationId: 'optin-chat-1',
        cwd: tmpWorkspace,
        toolCall: { name: 'run_command', args: { CommandLine: 'ssh prod-box' } }
      });
      assert.strictEqual(optInRes.decision, 'deny', 'Expected ssh to be denied when workspace is in BV_SSH_BLOCK_DIRS');
    } finally {
      delete process.env.BV_SSH_BLOCK_DIRS;
    }
  });

  it('Always-On File Security Denies: blocks reading/writing .env* (except .env.schema) on both CLI and IDE tool names', () => {
    for (const tool of ['read_file', 'view_file', 'edit_file', 'write_file', 'replace_file_content', 'write_to_file']) {
      const badEnvRes = evaluatePreToolUse(
        {
          conversationId: 'adhoc-chat-2',
          workspacePaths: [tmpWorkspace],
          toolCall: { name: tool, args: { Path: '.env.local', AbsolutePath: '/tmp/.env.local' } }
        },
        tmpWorkspace
      );
      assert.strictEqual(badEnvRes.decision, 'deny', `Expected ${tool} on .env.local to be denied`);

      const schemaAllowedRes = evaluatePreToolUse(
        {
          conversationId: 'adhoc-chat-2',
          workspacePaths: [tmpWorkspace],
          toolCall: { name: tool, args: { Path: '.env.schema', AbsolutePath: join(tmpWorkspace, '.env.schema') } }
        },
        tmpWorkspace
      );
      assert.strictEqual(schemaAllowedRes.decision, 'allow', `Expected ${tool} on .env.schema to be allowed`);
    }
  });

  it('Interactive Chat Safety Scoping: normal ad-hoc chats get 0 tokens on SessionStart and are not locked by SDLC role rules', () => {
    const startRes = evaluateSessionStart(
      {
        conversationId: 'normal-user-chat',
        workspacePaths: [tmpWorkspace]
      },
      tmpWorkspace
    );
    assert.deepStrictEqual(startRes, {}, 'Ad-hoc chat SessionStart must return {} (0 tokens)');

    const stopRes = evaluateStop(
      {
        conversationId: 'normal-user-chat',
        workspacePaths: [tmpWorkspace],
        terminationReason: 'NO_TOOL_CALL'
      },
      tmpWorkspace
    );
    assert.deepStrictEqual(stopRes, {}, 'Ad-hoc chat Stop must never block');
  });

  it('Active SDLC Session: enforces >200 line read guard, duplicate read guard, QA vs Coder path locks, and Stop continuation', () => {
    const sdlcConvId = 'sdlc-conv-99';
    const lockedTestRel = 'verify-issue-099.test.mjs';
    const lockedTestFull = join(tmpWorkspace, lockedTestRel);
    writeFileSync(lockedTestFull, '// locked test\nprocess.exit(1);\n', 'utf8');
    const lockedBlob = computeFileBlobHash(lockedTestFull);

    // Create a 250-line source file
    const bigFileRel = 'apps/backend/src/big.service.ts';
    const bigFileFull = join(tmpWorkspace, bigFileRel);
    writeFileSync(
      bigFileFull,
      Array.from({ length: 250 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n'),
      'utf8'
    );

    // Activate issue 99 in RED phase first
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ACTIVE_ISSUE'),
      JSON.stringify({ issue: 99, activeConversationId: sdlcConvId, phase: 'red' }),
      'utf8'
    );
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ISSUE-99.json'),
      JSON.stringify({
        issue: 99,
        id: 'ISSUE-099',
        branch: 'feature/issue-099',
        phase: 'red',
        activeConversationId: sdlcConvId,
        attempts: {},
        failureHashes: {},
        red: null,
        green: null
      }),
      'utf8'
    );

    // 1. SessionStart injects <= 1.5 KB brief
    const ssRes = evaluateSessionStart({ conversationId: sdlcConvId, workspacePaths: [tmpWorkspace] }, tmpWorkspace);
    const msg = ssRes.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(msg.includes('Role: qa') && msg.includes('ISSUE-099'), 'SessionStart injects role brief');
    assert.ok(Buffer.byteLength(msg, 'utf8') <= 1536, 'SessionStart brief is <= 1.5 KB');

    // 2. QA in RED phase cannot edit apps/backend/src/big.service.ts
    const qaEditSrc = evaluatePreToolUse(
      {
        conversationId: sdlcConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'edit_file', args: { Path: bigFileRel } }
      },
      tmpWorkspace
    );
    assert.strictEqual(qaEditSrc.decision, 'deny', 'QA must be denied editing source files');

    // QA CAN edit verify-issue-099.test.mjs
    const qaEditTest = evaluatePreToolUse(
      {
        conversationId: sdlcConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'edit_file', args: { Path: lockedTestRel } }
      },
      tmpWorkspace
    );
    assert.strictEqual(qaEditTest.decision, 'allow', 'QA is allowed to edit test files in RED phase');

    // 3. Transition to CODE phase with locked RED test
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ISSUE-99.json'),
      JSON.stringify({
        issue: 99,
        id: 'ISSUE-099',
        branch: 'feature/issue-099',
        phase: 'code',
        activeConversationId: sdlcConvId,
        attempts: {},
        failureHashes: {},
        red: {
          tests: [lockedTestRel],
          blobHashes: { [lockedTestRel]: lockedBlob },
          treeHash: 'abc1234',
          failing: 1
        },
        green: null
      }),
      'utf8'
    );

    // Coder cannot edit locked RED test (tested with both CLI edit_file and IDE replace_file_content)
    for (const editTool of ['edit_file', 'replace_file_content']) {
      const coderEditLocked = evaluatePreToolUse(
        {
          conversationId: sdlcConvId,
          workspacePaths: [tmpWorkspace],
          toolCall: { name: editTool, args: { Path: lockedTestRel, TargetFile: lockedTestFull } }
        },
        tmpWorkspace
      );
      assert.strictEqual(coderEditLocked.decision, 'deny', `Coder must be denied editing locked RED test via ${editTool}`);
      assert.ok(coderEditLocked.reason.includes('locked RED test'));
    }

    // Coder CAN edit apps/backend/src/big.service.ts
    const coderEditSrc = evaluatePreToolUse(
      {
        conversationId: sdlcConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'edit_file', args: { Path: bigFileRel } }
      },
      tmpWorkspace
    );
    assert.strictEqual(coderEditSrc.decision, 'allow', 'Coder is allowed to edit apps/** source files');

    // 4. Whole-file read of 250-line file is denied; bounded read (L1-L50) is allowed once, then denied on duplicate read
    const wholeRead = evaluatePreToolUse(
      {
        conversationId: sdlcConvId,
        stepIdx: 10,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'read_file', args: { Path: bigFileRel } }
      },
      tmpWorkspace
    );
    assert.strictEqual(wholeRead.decision, 'deny', 'Whole-file read > 200 lines must be denied');
    assert.ok(wholeRead.reason.includes('bv outline'), 'Denial reason names bv outline');

    const boundedRead1 = evaluatePreToolUse(
      {
        conversationId: sdlcConvId,
        stepIdx: 11,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'read_file', args: { Path: bigFileRel, StartLine: 1, EndLine: 50 } }
      },
      tmpWorkspace
    );
    assert.strictEqual(boundedRead1.decision, 'allow', 'First bounded read <= 200 lines is allowed');

    const boundedRead2 = evaluatePreToolUse(
      {
        conversationId: sdlcConvId,
        stepIdx: 12,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'view_file', args: { AbsolutePath: bigFileFull, StartLine: 1, EndLine: 50 } }
      },
      tmpWorkspace
    );
    assert.strictEqual(boundedRead2.decision, 'deny', 'Second identical file+range read must be denied as duplicate');
    assert.ok(boundedRead2.reason.includes('Already read at step 11'));

    // 5. Polling / non-bv commands in CODE phase are denied with exact bv replacement
    const pnpmTest = evaluatePreToolUse(
      {
        conversationId: sdlcConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'run_command', args: { CommandLine: 'pnpm test' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(pnpmTest.decision, 'deny');
    assert.strictEqual(pnpmTest.reason, 'Use: bv gate-green');

    const sleepPoll = evaluatePreToolUse(
      {
        conversationId: sdlcConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'run_command', args: { CommandLine: 'sleep 5' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(sleepPoll.decision, 'deny');
    assert.ok(sleepPoll.reason.includes('is prohibited'));

    // 6. PreInvocation budget warning at >= 60% of maxTurns (50 * 0.6 = 30)
    const preInvEarly = evaluatePreInvocation(
      { conversationId: sdlcConvId, workspacePaths: [tmpWorkspace], invocationNum: 10 },
      tmpWorkspace
    );
    assert.deepStrictEqual(preInvEarly, {}, 'Below 60% maxTurns returns {} (0 tokens)');

    const preInvLate = evaluatePreInvocation(
      { conversationId: sdlcConvId, workspacePaths: [tmpWorkspace], invocationNum: 36 },
      tmpWorkspace
    );
    assert.ok(
      preInvLate.injectSteps?.[0]?.ephemeralMessage?.includes('Turn budget warning (36/50)'),
      'At >= 60% maxTurns injects ephemeral warning'
    );

    // 7. Stop hook continues when ledger.green is null on NO_TOOL_CALL, but never blocks on USER_CANCELED
    const stopCanceled = evaluateStop(
      { conversationId: sdlcConvId, workspacePaths: [tmpWorkspace], terminationReason: 'USER_CANCELED' },
      tmpWorkspace
    );
    assert.deepStrictEqual(stopCanceled, {}, 'Stop never blocks on USER_CANCELED');

    const stopPremature = evaluateStop(
      { conversationId: sdlcConvId, workspacePaths: [tmpWorkspace], terminationReason: 'NO_TOOL_CALL' },
      tmpWorkspace
    );
    assert.strictEqual(stopPremature.decision, 'continue', 'Stop continues when ledger:green exit condition is unmet');
    assert.ok(stopPremature.reason.includes('bv gate-green'));

    // 8. BV_HOOKS=off human kill switch bypasses all hooks
    process.env.BV_HOOKS = 'off';
    try {
      const killSwitchRes = evaluatePreToolUse(
        {
          conversationId: sdlcConvId,
          workspacePaths: ['/Users/reymundolopez/BV'],
          toolCall: { name: 'run_command', args: { CommandLine: 'ssh linode' } }
        },
        '/Users/reymundolopez/BV'
      );
      assert.strictEqual(killSwitchRes.decision, 'allow', 'BV_HOOKS=off bypasses hook enforcement');
    } finally {
      delete process.env.BV_HOOKS;
    }
  });

  it('Read Guard: same step replayed by a duplicated hook is not a duplicate; SessionStart resets the guard', () => {
    const convId = 'sdlc-conv-99';
    const rel = 'apps/backend/src/guard-replay.ts';
    writeFileSync(join(tmpWorkspace, rel), 'export const replay = 1;\n', 'utf8');
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ACTIVE_ISSUE'),
      JSON.stringify({ issue: 99, activeConversationId: convId, phase: 'code' }),
      'utf8'
    );
    const read = stepIdx =>
      evaluatePreToolUse(
        {
          conversationId: convId,
          stepIdx,
          workspacePaths: [tmpWorkspace],
          toolCall: { name: 'read_file', args: { Path: rel, StartLine: 1, EndLine: 1 } }
        },
        tmpWorkspace
      );

    assert.strictEqual(read(300).decision, 'allow', 'first read allowed');
    assert.strictEqual(read(300).decision, 'allow', 'same step replayed (hook registered twice) is allowed');
    assert.strictEqual(read(301).decision, 'deny', 'a later identical read is still a duplicate');

    evaluateSessionStart({ conversationId: convId, workspacePaths: [tmpWorkspace] }, tmpWorkspace);
    assert.strictEqual(read(302).decision, 'allow', 'after SessionStart the guard is reset for this conversation');
    assert.strictEqual(read(303).decision, 'deny', 'duplicates are caught again after the reset');
  });

  it('Hook Scoping & Single-Exit Lifecycle: protects root orchestrator and locks completed subagents', () => {
    const orchestratorConvId = 'root-orchestrator-conv-101';
    const subagentConvId = 'subagent-coder-conv-101';
    const issueNum = 101;

    // Activate issue 101 with orchestrator and subagent recorded
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ACTIVE_ISSUE'),
      JSON.stringify({
        issue: issueNum,
        orchestratorConversationId: orchestratorConvId,
        activeConversationId: subagentConvId,
        phase: 'code'
      }),
      'utf8'
    );
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', `ISSUE-${issueNum}.json`),
      JSON.stringify({
        issue: issueNum,
        id: 'ISSUE-101',
        branch: 'feature/issue-101',
        phase: 'code',
        orchestratorConversationId: orchestratorConvId,
        activeConversationId: subagentConvId,
        attempts: {},
        red: { tests: ['verify-issue-101.test.mjs'] },
        green: null,
        comments: {}
      }),
      'utf8'
    );

    // 1. Root orchestrator NEVER receives turn budget warning at high turn count
    const orchPreInv = checkTurnBudget(
      {
        conversationId: orchestratorConvId,
        workspacePaths: [tmpWorkspace],
        invocationNum: 50,
        lastUserInput: 'orchestrate issue 101'
      },
      tmpWorkspace
    );
    assert.deepStrictEqual(orchPreInv, {}, 'Root orchestrator must never receive turn budget warnings');

    // 2. Subagent DOES receive turn budget warning at >= 60% of maxTurns (60 * 0.6 = 36)
    const subPreInv = checkTurnBudget(
      {
        conversationId: subagentConvId,
        workspacePaths: [tmpWorkspace],
        invocationNum: 36,
        lastUserInput: 'ISSUE-101 phase=code implement feature'
      },
      tmpWorkspace
    );
    assert.ok(
      subPreInv.injectSteps?.[0]?.ephemeralMessage?.includes('Turn budget warning (36/50)'),
      'Subagent must receive turn budget warning'
    );

    // 3. Root orchestrator Stop NEVER blocked on NO_TOOL_CALL even when phase exit is unmet
    const orchStop = evaluateStop(
      {
        conversationId: orchestratorConvId,
        workspacePaths: [tmpWorkspace],
        terminationReason: 'NO_TOOL_CALL',
        lastUserInput: 'orchestrate issue 101'
      },
      tmpWorkspace
    );
    assert.deepStrictEqual(orchStop, {}, 'Root orchestrator Stop must never block or return continue decision');

    // 4. Subagent Stop DOES return continue when phase exit condition is unmet
    const subStop = evaluateStop(
      {
        conversationId: subagentConvId,
        workspacePaths: [tmpWorkspace],
        terminationReason: 'NO_TOOL_CALL',
        lastUserInput: 'ISSUE-101 phase=code'
      },
      tmpWorkspace
    );
    assert.strictEqual(subStop.decision, 'continue', 'Subagent Stop continues when exit condition is unmet');

    // 5. Single-Exit Subagent Guard:
    // Mark exit verb (green) satisfied and post green comment
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', `ISSUE-${issueNum}.json`),
      JSON.stringify({
        issue: issueNum,
        id: 'ISSUE-101',
        branch: 'feature/issue-101',
        phase: 'code',
        orchestratorConversationId: orchestratorConvId,
        activeConversationId: subagentConvId,
        attempts: {},
        red: { tests: ['verify-issue-101.test.mjs'] },
        green: { tests: ['verify-issue-101.test.mjs'], durationMs: 120 },
        comments: { coder: { postedAt: new Date().toISOString() } }
      }),
      'utf8'
    );

    // Subsequent chat prompt to this subagent session must be blocked with terminate behavior
    const blockedPrompt = evaluatePreInvocation(
      {
        conversationId: subagentConvId,
        workspacePaths: [tmpWorkspace],
        invocationNum: 1,
        lastUserInput: 'Can you also fix this other thing?'
      },
      tmpWorkspace
    );
    assert.strictEqual(blockedPrompt.terminationBehavior, 'terminate', 'Subagent chat prompt after exit must terminate');
    assert.ok(
      blockedPrompt.injectSteps?.[0]?.errorMessage?.userMessage?.includes('BLOCKED'),
      'ErrorMessage explains single-exit lifecycle block'
    );

    // Tool call in completed subagent session is denied
    const blockedTool = evaluatePreToolUse(
      {
        conversationId: subagentConvId,
        workspacePaths: [tmpWorkspace],
        lastUserInput: 'ISSUE-101 phase=code',
        toolCall: { name: 'run_command', args: { CommandLine: 'bv gate-green' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(blockedTool.decision, 'deny', 'Tool call in completed subagent session must be denied');
    assert.ok(blockedTool.reason.includes('SINGLE-EXIT LOCK'), 'Denial reason notes SINGLE-EXIT LOCK');
  });

  it('Planner Role & Plan Phase: allows plan packet write, denies source file edits', () => {
    const planConvId = 'subagent-planner-conv-102';
    const issueNum = 102;
    const planPacketRel = `.bv/packets/ISSUE-${issueNum}/plan.md`;
    const srcFileRel = 'apps/backend/src/big.service.ts';

    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ACTIVE_ISSUE'),
      JSON.stringify({
        issue: issueNum,
        activeConversationId: planConvId,
        phase: 'plan'
      }),
      'utf8'
    );
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', `ISSUE-${issueNum}.json`),
      JSON.stringify({
        issue: issueNum,
        id: 'ISSUE-102',
        branch: 'feature/issue-102',
        phase: 'plan',
        activeConversationId: planConvId,
        attempts: {}
      }),
      'utf8'
    );

    // Planner can write plan packet
    const planWrite = evaluatePreToolUse(
      {
        conversationId: planConvId,
        workspacePaths: [tmpWorkspace],
        lastUserInput: 'ISSUE-102 phase=plan',
        toolCall: { name: 'write_file', args: { Path: planPacketRel } }
      },
      tmpWorkspace
    );
    assert.strictEqual(planWrite.decision, 'allow', 'Planner is allowed to write plan.md');

    // Planner cannot edit source files
    const srcWrite = evaluatePreToolUse(
      {
        conversationId: planConvId,
        workspacePaths: [tmpWorkspace],
        lastUserInput: 'ISSUE-102 phase=plan',
        toolCall: { name: 'write_file', args: { Path: srcFileRel } }
      },
      tmpWorkspace
    );
    assert.strictEqual(srcWrite.decision, 'deny', 'Planner is forbidden from modifying source files');
  });

  it('Orchestrator Wakeup After Subagent Completion: root orchestrator is never blocked by PreInvocation after planner completes', () => {
    const orchConvId = '9e0d840d-dd19-4352-9637-dd0973c47081';
    const plannerConvId = 'e611ed0a-a02e-436a-8b05-2cfb8ee61f2c';
    const issueNum = 84;
    const planDir = join(tmpWorkspace, '.bv', 'packets', `ISSUE-${issueNum}`);
    mkdirSync(planDir, { recursive: true });
    writeFileSync(join(planDir, 'plan.md'), '# PLAN Phase Packet: ISSUE-084\n', 'utf8');

    // Simulate state right after planner finished `bv post-comment plan` (even if orchestratorConversationId was not in initial ledger)
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ACTIVE_ISSUE'),
      JSON.stringify({
        issue: issueNum,
        id: 'ISSUE-084',
        branch: 'feature/issue-084-user-feedback-session-3',
        phase: 'plan',
        activeConversationId: null
      }),
      'utf8'
    );
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', `ISSUE-${issueNum}.json`),
      JSON.stringify({
        issue: issueNum,
        id: 'ISSUE-084',
        branch: 'feature/issue-084-user-feedback-session-3',
        phase: 'plan',
        activeConversationId: null,
        comments: { plan: { postedAt: new Date().toISOString() } },
        completedPhases: { plan: { completedAt: new Date().toISOString(), conversationId: null } }
      }),
      'utf8'
    );

    // 1. Orchestrator invoked subagent (PostToolUse records orchestratorConversationId)
    evaluatePostToolUse(
      {
        conversationId: orchConvId,
        workspacePaths: [tmpWorkspace],
        lastUserInput: 'Orchestrate #84',
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'planner' } }
      },
      tmpWorkspace
    );

    // 2. Planner subagent runs post-comment plan (PostToolUse records plannerConvId in activeConversationId & completedConversations)
    evaluatePostToolUse(
      {
        conversationId: plannerConvId,
        workspacePaths: [tmpWorkspace],
        lastUserInput: 'You are the `planner` subagent for GitHub Issue #84.',
        toolCall: { name: 'run_command', args: { CommandLine: 'bv post-comment plan' } }
      },
      tmpWorkspace
    );

    // 3. Planner subagent IS blocked from subsequent chat turns
    const subWakeup = evaluatePreInvocation(
      {
        conversationId: plannerConvId,
        workspacePaths: [tmpWorkspace],
        invocationNum: 15,
        lastUserInput: 'Another prompt to planner'
      },
      tmpWorkspace
    );
    assert.strictEqual(subWakeup.terminationBehavior, 'terminate', 'Completed planner subagent must be terminated on subsequent turns');

    // 4. Root orchestrator wakes up on subagent report message and MUST NOT be blocked
    const orchWakeup = evaluatePreInvocation(
      {
        conversationId: orchConvId,
        workspacePaths: [tmpWorkspace],
        invocationNum: 5,
        lastUserInput: '# Planner Phase Report: ISSUE-084 (#84)\nThe plan phase packet has been generated.'
      },
      tmpWorkspace
    );
    assert.deepStrictEqual(orchWakeup, {}, 'Root orchestrator wakeup must never be blocked after subagent completes phase');

    // 5. Root orchestrator can transition phase to red
    const orchSetPhase = evaluatePreToolUse(
      {
        conversationId: orchConvId,
        workspacePaths: [tmpWorkspace],
        lastUserInput: '# Planner Phase Report: ISSUE-084 (#84)',
        toolCall: { name: 'run_command', args: { CommandLine: 'bv set-phase red' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(orchSetPhase.decision, 'allow', 'Root orchestrator is allowed to run bv set-phase red');
  });

  it('Per-session read tracking: uses .bv/state/reads-<safeConvId>.jsonl without reading calls.jsonl and resets on SessionStart', () => {
    const rawConvId = 'conv/perf:test*103';
    const safeConvId = 'conv_perf_test_103';
    const readsPath = join(tmpWorkspace, '.bv', 'state', `reads-${safeConvId}.jsonl`);
    const callsPath = join(tmpWorkspace, '.bv', 'calls.jsonl');
    const rel = 'apps/backend/src/per-session-reads.ts';
    writeFileSync(join(tmpWorkspace, rel), 'export const perf = true;\n', 'utf8');
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ACTIVE_ISSUE'),
      JSON.stringify({ issue: 103, activeConversationId: rawConvId, phase: 'code' }),
      'utf8'
    );
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ISSUE-103.json'),
      JSON.stringify({ issue: 103, id: 'ISSUE-103', branch: 'feature/issue-103', phase: 'code', activeConversationId: rawConvId, attempts: {} }),
      'utf8'
    );
    // Corrupt calls.jsonl to prove read_file does not parse calls.jsonl
    writeFileSync(callsPath, '{NOT_VALID_JSON\n', 'utf8');

    const doRead = stepIdx =>
      evaluatePreToolUse(
        {
          conversationId: rawConvId,
          stepIdx,
          workspacePaths: [tmpWorkspace],
          toolCall: { name: 'read_file', args: { Path: rel, StartLine: 1, EndLine: 1 } }
        },
        tmpWorkspace
      );

    assert.strictEqual(doRead(1).decision, 'allow', 'first read allowed');
    assert.ok(existsSync(readsPath), 'per-conversation reads file created with sanitized convId');
    assert.strictEqual(doRead(1).decision, 'allow', 'same stepIdx replay is allowed');
    assert.strictEqual(doRead(2).decision, 'deny', 'second read at different stepIdx is denied');

    evaluateSessionStart({ conversationId: rawConvId, workspacePaths: [tmpWorkspace] }, tmpWorkspace);
    assert.strictEqual(readFileSync(readsPath, 'utf8'), '', 'SessionStart clears per-conversation reads file');
    assert.strictEqual(doRead(3).decision, 'allow', 'read allowed again after SessionStart reset');
  });

  it('Model routing enforcement: enforces sdlc.phaseCfg.model on invoke_subagent and swarm add', () => {
    const orchConvId = 'orch-model-routing-104';
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ACTIVE_ISSUE'),
      JSON.stringify({ issue: 104, phase: 'plan', orchestratorConversationId: orchConvId }),
      'utf8'
    );
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ISSUE-104.json'),
      JSON.stringify({ issue: 104, id: 'ISSUE-104', branch: 'feature/issue-104', phase: 'plan', orchestratorConversationId: orchConvId, attempts: {} }),
      'utf8'
    );

    // Plan phase (model: 'inherit') denies non-inherit model
    const badPlanSub = evaluatePreToolUse(
      {
        conversationId: orchConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'planner', Model: 'gemini-2.5-flash' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(badPlanSub.decision, 'deny', 'Plan phase denies non-inherit Model on invoke_subagent');
    assert.ok(badPlanSub.reason.includes('SDLC MODEL ROUTING'), 'Reason mentions SDLC MODEL ROUTING');

    const badPlanSwarm = evaluatePreToolUse(
      {
        conversationId: orchConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'swarm', args: { action: 'add', name: 'planner', model: 'gemini-2.5-flash' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(badPlanSwarm.decision, 'deny', 'Plan phase denies non-inherit model on swarm add');

    const goodPlanSub = evaluatePreToolUse(
      {
        conversationId: orchConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'planner', Model: 'inherit' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(goodPlanSub.decision, 'allow', 'Plan phase allows Model: inherit');

    // Code phase (model: 'gemini-4-hydrogen-medium') requires hydrogen on swarm add
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ACTIVE_ISSUE'),
      JSON.stringify({ issue: 104, phase: 'code', orchestratorConversationId: orchConvId }),
      'utf8'
    );
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ISSUE-104.json'),
      JSON.stringify({ issue: 104, id: 'ISSUE-104', branch: 'feature/issue-104', phase: 'code', orchestratorConversationId: orchConvId, attempts: {} }),
      'utf8'
    );

    const badCodeSwarm = evaluatePreToolUse(
      {
        conversationId: orchConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'swarm', args: { action: 'add', name: 'coder', model: 'other-model' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(badCodeSwarm.decision, 'deny', 'Code phase denies non-hydrogen model on swarm add');

    const goodCodeSwarm = evaluatePreToolUse(
      {
        conversationId: orchConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'swarm', args: { action: 'add', name: 'coder', model: 'gemini-4-hydrogen-medium' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(goodCodeSwarm.decision, 'allow', 'Code phase allows gemini-4-hydrogen-medium on swarm add');
  });

  it('Turn budget enforcement: warns at 60%, final-turn directive at 100%, hard cap terminates at > maxTurns + 2', () => {
    const subConvId = 'sub-budget-105';
    const orchConvId = 'orch-budget-105';
    // red phase in templates/sdlc.config.json has maxTurns: 20
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ACTIVE_ISSUE'),
      JSON.stringify({ issue: 105, phase: 'red', activeConversationId: subConvId, orchestratorConversationId: orchConvId }),
      'utf8'
    );
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ISSUE-105.json'),
      JSON.stringify({
        issue: 105,
        id: 'ISSUE-105',
        branch: 'feature/issue-105',
        phase: 'red',
        activeConversationId: subConvId,
        orchestratorConversationId: orchConvId,
        attempts: {}
      }),
      'utf8'
    );

    const under = checkTurnBudget({ conversationId: subConvId, workspacePaths: [tmpWorkspace], invocationNum: 11, lastUserInput: 'ISSUE-105' }, tmpWorkspace);
    assert.deepStrictEqual(under, {}, 'Below 60% returns {}');

    const warn60 = checkTurnBudget({ conversationId: subConvId, workspacePaths: [tmpWorkspace], invocationNum: 12, lastUserInput: 'ISSUE-105' }, tmpWorkspace);
    assert.ok(warn60.injectSteps?.[0]?.ephemeralMessage?.includes('Turn budget warning (12/20)'), '60% returns Turn budget warning');
    assert.strictEqual(warn60.terminationBehavior, undefined, '60% does not terminate');

    const final100 = checkTurnBudget({ conversationId: subConvId, workspacePaths: [tmpWorkspace], invocationNum: 20, lastUserInput: 'ISSUE-105' }, tmpWorkspace);
    assert.ok(final100.injectSteps?.[0]?.ephemeralMessage?.includes('FINAL TURN (20/20)'), '100% returns FINAL TURN directive');
    assert.ok(final100.injectSteps?.[0]?.ephemeralMessage?.includes('bv write-red'), 'FINAL TURN includes exit verb');
    assert.strictEqual(final100.terminationBehavior, undefined, '100% does not terminate yet');

    const grace22 = checkTurnBudget({ conversationId: subConvId, workspacePaths: [tmpWorkspace], invocationNum: 22, lastUserInput: 'ISSUE-105' }, tmpWorkspace);
    assert.ok(grace22.injectSteps?.[0]?.ephemeralMessage?.includes('FINAL TURN (22/20)'), 'maxTurns + 2 still gives FINAL TURN');

    const hardCap = checkTurnBudget({ conversationId: subConvId, workspacePaths: [tmpWorkspace], invocationNum: 23, lastUserInput: 'ISSUE-105' }, tmpWorkspace);
    assert.strictEqual(hardCap.terminationBehavior, 'terminate', '> maxTurns + 2 terminates session');
    assert.ok(hardCap.injectSteps?.[0]?.errorMessage?.userMessage?.includes('TURN BUDGET EXCEEDED'), 'Hard cap returns errorMessage for orchestrator');
  });

  it('Navigation verbs: map, symbol, refs, read-symbol are allowed for subagents regardless of sdlc.config.json', () => {
    const subConvId = 'sub-nav-106';
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ACTIVE_ISSUE'),
      JSON.stringify({ issue: 106, phase: 'red', activeConversationId: subConvId }),
      'utf8'
    );
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ISSUE-106.json'),
      JSON.stringify({ issue: 106, id: 'ISSUE-106', branch: 'feature/issue-106', phase: 'red', activeConversationId: subConvId, attempts: {} }),
      'utf8'
    );

    for (const verb of ['map', 'symbol', 'refs', 'read-symbol']) {
      const res = evaluatePreToolUse(
        {
          conversationId: subConvId,
          workspacePaths: [tmpWorkspace],
          lastUserInput: 'ISSUE-106',
          toolCall: { name: 'run_command', args: { CommandLine: `bv ${verb} foo` } }
        },
        tmpWorkspace
      );
      assert.strictEqual(res.decision, 'allow', `Expected bv ${verb} to be allowed`);
    }
  });

  it('Batch Round mode: opt-in round: prompt and spawned subagents bypass SDLC locks while keeping security denies', () => {
    const rootConvId = 'root-batch-201';
    const childConvId = 'child-batch-201';
    const grandChildConvId = 'grandchild-batch-201';
    // Stale active issue ledger in review phase (would normally lock subagents to review-static only)
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ACTIVE_ISSUE'),
      JSON.stringify({ issue: 201, phase: 'review' }),
      'utf8'
    );
    writeFileSync(
      join(tmpWorkspace, '.bv', 'state', 'ISSUE-201.json'),
      JSON.stringify({ issue: 201, id: 'ISSUE-201', branch: 'feature/issue-201', phase: 'review', attempts: {} }),
      'utf8'
    );

    // 1. Root turn 1 with `round:` prefix suppresses SDLC SessionStart banner and persists batch marker
    const startRes = evaluateSessionStart(
      { conversationId: rootConvId, workspacePaths: [tmpWorkspace], lastUserInput: 'round: fix 5 spirit UI items' },
      tmpWorkspace
    );
    assert.deepStrictEqual(startRes, {}, 'Batch round SessionStart should not inject SDLC active banner');

    // 2. Root turn 2 without `round:` prefix stays in batch mode and can spawn subagents without model routing block
    const spawnRes = evaluatePreToolUse(
      {
        conversationId: rootConvId,
        workspacePaths: [tmpWorkspace],
        lastUserInput: 'proceed with wave 2',
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Wave Worker', Model: 'flash' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(spawnRes.decision, 'allow', 'Root in batch mode may spawn subagents freely');

    // 3. Spawned subagent inherits batch mode via parentConversationId: plain shell + edits allowed, Stop not trapped
    const childCmd = evaluatePreToolUse(
      {
        conversationId: childConvId,
        parentConversationId: rootConvId,
        workspacePaths: [tmpWorkspace],
        lastUserInput: 'Implement item 3 on branch fb/03-pricing',
        toolCall: { name: 'run_command', args: { CommandLine: 'pnpm round gate' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(childCmd.decision, 'allow', 'Spawned subagent in batch mode may run pnpm round gate');

    const childEdit = evaluatePreToolUse(
      {
        conversationId: childConvId,
        parentConversationId: rootConvId,
        workspacePaths: [tmpWorkspace],
        lastUserInput: 'Implement item 3',
        toolCall: { name: 'edit_file', args: { Path: 'apps/spirit/src/App.tsx' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(childEdit.decision, 'allow', 'Spawned subagent in batch mode may edit app files even when stale ledger is in review');

    const childStop = evaluateStop(
      {
        conversationId: childConvId,
        parentConversationId: rootConvId,
        workspacePaths: [tmpWorkspace],
        terminationReason: 'NO_TOOL_CALL'
      },
      tmpWorkspace
    );
    assert.deepStrictEqual(childStop, {}, 'Spawned subagent Stop hook must not trap in stale ledger exit condition');

    // 4. Grandchild subagent also inherits batch mode
    const grandChildCmd = evaluatePreToolUse(
      {
        conversationId: grandChildConvId,
        parentConversationId: childConvId,
        workspacePaths: [tmpWorkspace],
        lastUserInput: 'Run specs',
        toolCall: { name: 'run_command', args: { CommandLine: 'git status' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(grandChildCmd.decision, 'allow', 'Nested grandchild subagent inherits batch mode');

    // 5. Always-on security denies STILL block spawned subagents in batch mode
    const childEnv = evaluatePreToolUse(
      {
        conversationId: childConvId,
        parentConversationId: rootConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'read_file', args: { Path: '.env' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(childEnv.decision, 'deny', 'Always-on .env deny must remain active in batch mode');

    const childMysql = evaluatePreToolUse(
      {
        conversationId: childConvId,
        parentConversationId: rootConvId,
        workspacePaths: [tmpWorkspace],
        toolCall: { name: 'run_command', args: { CommandLine: 'mysql -u root' } }
      },
      tmpWorkspace
    );
    assert.strictEqual(childMysql.decision, 'deny', 'Always-on mysql deny must remain active in batch mode');

    for (const blocked of ['pnpm prod:refresh', 'pnpm prod:photos', 'pnpm dev:pull-prod', 'pkill node', 'killall node']) {
      const r = evaluatePreToolUse(
        {
          conversationId: childConvId,
          parentConversationId: rootConvId,
          workspacePaths: [tmpWorkspace],
          toolCall: { name: 'run_command', args: { CommandLine: blocked } }
        },
        tmpWorkspace
      );
      assert.strictEqual(r.decision, 'deny', `Expected "${blocked}" to remain denied in batch mode`);
    }

    // 6. Re-entering SDLC via /orchestrate clears batch mode
    const reenter = evaluateSessionStart(
      { conversationId: rootConvId, workspacePaths: [tmpWorkspace], lastUserInput: '/orchestrate 201' },
      tmpWorkspace
    );
    assert.ok(reenter.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('ISSUE-201'), 'Re-entering /orchestrate restores SDLC mode');
  });

  it('Unconfigured workspace: all 5 hooks are no-ops, security/SDLC are off, and no .bv/ directory is created', () => {
    const cleanDir = mkdtempSync(join(tmpdir(), 'bv-unconfigured-'));
    try {
      const startRes = evaluateSessionStart({ conversationId: 'clean-1', workspacePaths: [cleanDir] }, cleanDir);
      assert.deepStrictEqual(startRes, {});

      for (const cmd of ['mysql -u root', 'rm -rf ./dist', 'cat .env', 'ssh host', 'printenv']) {
        const preCmd = evaluatePreToolUse(
          { conversationId: 'clean-1', workspacePaths: [cleanDir], toolCall: { name: 'run_command', args: { CommandLine: cmd } } },
          cleanDir
        );
        assert.strictEqual(preCmd.decision, 'allow', `Expected "${cmd}" to be allowed in unconfigured repo`);
      }

      const preRead = evaluatePreToolUse(
        { conversationId: 'clean-1', workspacePaths: [cleanDir], toolCall: { name: 'read_file', args: { Path: '.env' } } },
        cleanDir
      );
      assert.strictEqual(preRead.decision, 'allow');

      const preWrite = evaluatePreToolUse(
        { conversationId: 'clean-1', workspacePaths: [cleanDir], toolCall: { name: 'edit_file', args: { Path: '.env.local' } } },
        cleanDir
      );
      assert.strictEqual(preWrite.decision, 'allow');

      assert.deepStrictEqual(
        evaluatePostToolUse({ conversationId: 'clean-1', workspacePaths: [cleanDir], toolCall: { name: 'run_command', args: {} } }, cleanDir),
        {}
      );
      assert.deepStrictEqual(
        evaluatePreInvocation({ conversationId: 'clean-1', workspacePaths: [cleanDir], invocationNum: 99 }, cleanDir),
        {}
      );
      assert.deepStrictEqual(
        evaluateStop({ conversationId: 'clean-1', workspacePaths: [cleanDir], terminationReason: 'NO_TOOL_CALL' }, cleanDir),
        {}
      );
      assert.strictEqual(existsSync(join(cleanDir, '.bv')), false, 'Unconfigured workspace must not create .bv/');
    } finally {
      rmSync(cleanDir, { recursive: true, force: true });
    }
  });

  it('Disabled workspace (enabled: false or mode: off): all 5 hooks are no-ops and no .bv/ is created', () => {
    const offDir = mkdtempSync(join(tmpdir(), 'bv-disabled-'));
    try {
      mkdirSync(join(offDir, '.agents'), { recursive: true });
      writeFileSync(join(offDir, '.agents', 'sdlc.config.json'), JSON.stringify({ enabled: false, mode: 'off' }), 'utf8');

      assert.deepStrictEqual(evaluateSessionStart({ conversationId: 'off-1', workspacePaths: [offDir] }, offDir), {});
      assert.strictEqual(
        evaluatePreToolUse(
          { conversationId: 'off-1', workspacePaths: [offDir], toolCall: { name: 'read_file', args: { Path: '.env' } } },
          offDir
        ).decision,
        'allow'
      );
      assert.deepStrictEqual(
        evaluatePostToolUse({ conversationId: 'off-1', workspacePaths: [offDir], toolCall: { name: 'read_file', args: {} } }, offDir),
        {}
      );
      assert.strictEqual(existsSync(join(offDir, '.bv')), false, 'Disabled workspace must not create .bv/');
    } finally {
      rmSync(offDir, { recursive: true, force: true });
    }
  });

  it('Task-scoped mode (opt-in): normal chats are unrestricted; /orchestrate or bv start-issue activates SDLC for conversation + subagents', () => {
    const optDir = mkdtempSync(join(tmpdir(), 'bv-optin-'));
    try {
      mkdirSync(join(optDir, '.agents'), { recursive: true });
      mkdirSync(join(optDir, '.bv', 'state'), { recursive: true });
      mkdirSync(join(optDir, 'apps', 'api'), { recursive: true });
      writeFileSync(join(optDir, 'package.json'), JSON.stringify({ name: 'optin-app' }), 'utf8');

      const tpl = JSON.parse(readFileSync(new URL('../templates/sdlc.config.json', import.meta.url), 'utf8'));
      tpl.mode = 'opt-in';
      tpl.security.applyOutsideSdlc = false;
      tpl.telemetry = { enabled: true, onlyDuringSdlc: true };
      writeFileSync(join(optDir, '.agents', 'sdlc.config.json'), JSON.stringify(tpl, null, 2), 'utf8');

      // Active ledger exists on disk from a previous task
      writeFileSync(join(optDir, '.bv', 'state', 'ACTIVE_ISSUE'), JSON.stringify({ issue: 301, phase: 'code' }), 'utf8');
      writeFileSync(
        join(optDir, '.bv', 'state', 'ISSUE-301.json'),
        JSON.stringify({ id: 'ISSUE-301', issue: 301, phase: 'code', branch: 'feat/301', red: { tests: ['a.test.mjs'] }, attempts: {} }),
        'utf8'
      );
      const longFile = Array.from({ length: 220 }, (_, i) => `const x${i} = ${i};`).join('\n');
      writeFileSync(join(optDir, 'apps', 'api', 'big.ts'), longFile, 'utf8');

      // 1. Normal ad-hoc chat in opt-in repo: no SessionStart injection, .env & >200-line reads allowed, no telemetry
      const adhocStart = evaluateSessionStart({ conversationId: 'normal-chat', workspacePaths: [optDir], lastUserInput: 'explain auth' }, optDir);
      assert.deepStrictEqual(adhocStart, {});
      assert.strictEqual(
        evaluatePreToolUse({ conversationId: 'normal-chat', workspacePaths: [optDir], toolCall: { name: 'read_file', args: { Path: '.env' } } }, optDir).decision,
        'allow'
      );
      assert.strictEqual(
        evaluatePreToolUse({ conversationId: 'normal-chat', workspacePaths: [optDir], toolCall: { name: 'read_file', args: { Path: 'apps/api/big.ts' } } }, optDir).decision,
        'allow'
      );
      evaluatePostToolUse({ conversationId: 'normal-chat', workspacePaths: [optDir], toolCall: { name: 'read_file', args: {} } }, optDir);
      assert.strictEqual(existsSync(join(optDir, '.bv', 'calls.jsonl')), false, 'onlyDuringSdlc skips calls.jsonl for normal chats');

      // 2. Explicit opt-in prompt (/orchestrate) activates SDLC for this conversation + child subagent
      const sdlcStart = evaluateSessionStart(
        { conversationId: 'sdlc-root', workspacePaths: [optDir], lastUserInput: '/orchestrate issue 301' },
        optDir
      );
      assert.ok(sdlcStart.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('ISSUE-301'));

      const subRead = evaluatePreToolUse(
        { conversationId: 'sdlc-child', parentConversationId: 'sdlc-root', workspacePaths: [optDir], toolCall: { name: 'read_file', args: { Path: 'apps/api/big.ts' } } },
        optDir
      );
      assert.strictEqual(subRead.decision, 'deny', 'Child subagent of opted-in conversation inherits SDLC read guard');

      // 3. Opt-out prompt ([NO-SDLC]) clears opt-in state
      const optOutStart = evaluateSessionStart(
        { conversationId: 'sdlc-root', workspacePaths: [optDir], lastUserInput: '[NO-SDLC] just answer a quick question' },
        optDir
      );
      assert.deepStrictEqual(optOutStart, {});

      // 4. applyOutsideSdlc: true enforces security denies on normal chats while keeping SDLC locks off
      tpl.security.applyOutsideSdlc = true;
      writeFileSync(join(optDir, '.agents', 'sdlc.config.json'), JSON.stringify(tpl, null, 2), 'utf8');
      assert.strictEqual(
        evaluatePreToolUse({ conversationId: 'normal-chat-2', workspacePaths: [optDir], toolCall: { name: 'read_file', args: { Path: '.env' } } }, optDir).decision,
        'deny'
      );
      assert.strictEqual(
        evaluatePreToolUse({ conversationId: 'normal-chat-2', workspacePaths: [optDir], toolCall: { name: 'read_file', args: { Path: 'apps/api/big.ts' } } }, optDir).decision,
        'allow'
      );
    } finally {
      rmSync(optDir, { recursive: true, force: true });
    }
  });

  it('Configurable enforcement.coderAllowedPaths allows custom source directories', () => {
    const customDir = mkdtempSync(join(tmpdir(), 'bv-custom-paths-'));
    try {
      mkdirSync(join(customDir, '.agents'), { recursive: true });
      mkdirSync(join(customDir, '.bv', 'state'), { recursive: true });
      mkdirSync(join(customDir, 'src'), { recursive: true });
      writeFileSync(join(customDir, 'package.json'), JSON.stringify({ name: 'custom-app' }), 'utf8');

      const tpl = JSON.parse(readFileSync(new URL('../templates/sdlc.config.json', import.meta.url), 'utf8'));
      tpl.mode = 'always';
      tpl.enforcement = { maxReadLines: 200, dedupeReads: true, coderAllowedPaths: ['src/'] };
      writeFileSync(join(customDir, '.agents', 'sdlc.config.json'), JSON.stringify(tpl, null, 2), 'utf8');
      writeFileSync(join(customDir, '.bv', 'state', 'ACTIVE_ISSUE'), JSON.stringify({ issue: 401, phase: 'code' }), 'utf8');
      writeFileSync(
        join(customDir, '.bv', 'state', 'ISSUE-401.json'),
        JSON.stringify({ id: 'ISSUE-401', issue: 401, phase: 'code', branch: 'feat/401', red: { tests: [] }, attempts: {} }),
        'utf8'
      );

      const allowSrc = evaluatePreToolUse(
        { conversationId: 'subagent-coder-1', isSubagent: true, workspacePaths: [customDir], toolCall: { name: 'edit_file', args: { Path: 'src/index.ts' } } },
        customDir
      );
      assert.strictEqual(allowSrc.decision, 'allow');

      const denyOther = evaluatePreToolUse(
        { conversationId: 'subagent-coder-1', isSubagent: true, workspacePaths: [customDir], toolCall: { name: 'edit_file', args: { Path: 'docs/readme.md' } } },
        customDir
      );
      assert.strictEqual(denyOther.decision, 'deny');
      assert.match(denyOther.reason, /src\//);
    } finally {
      rmSync(customDir, { recursive: true, force: true });
    }
  });
});
