import { describe, it } from 'node:test';
import assert from 'node:assert';
import { parseIssueMarkdown, VERB_DOCS, runSpawnAsync } from '../lib/verbs.mjs';
import { generatePhasePacket } from '../lib/packets.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

describe('agent-sdlc-kit Verbs & AC Parser Unit Suite', () => {
  it('extracts checkbox acceptance criteria when present', () => {
    const body = `
## Summary
Some overview.

## Acceptance Criteria
- [ ] Cart drawer displays discount toggle
- [x] WhatsApp message includes slogan
- [ ] 30-day payment term default
`;
    const res = parseIssueMarkdown('Feature title', body);
    assert.strictEqual(res.acceptanceCriteria.length, 3);
    assert.strictEqual(res.acceptanceCriteria[0], 'Cart drawer displays discount toggle');
    assert.strictEqual(res.acceptanceCriteria[1], 'WhatsApp message includes slogan');
    assert.strictEqual(res.acceptanceCriteria[2], '30-day payment term default');
  });

  it('extracts bullet points and numbered lists when checkboxes are absent', () => {
    const body = `
Here is feedback from the user:

• User want to be able to load the local version using tailscale
• On http://localhost:5173/caja
  • What is the purpose of the buttons: Todos, Vestidos, Tops
  • The client selection is not clear
  • Remove Simular Venta Rapida
1. First numbered requirement
2. Second numbered requirement
`;
    const res = parseIssueMarkdown('Issue Title', body);
    assert.ok(res.acceptanceCriteria.length >= 6);
    assert.ok(res.acceptanceCriteria.some(ac => ac.includes('load the local version using tailscale')));
    assert.ok(res.acceptanceCriteria.some(ac => ac.includes('What is the purpose of the buttons')));
    assert.ok(res.acceptanceCriteria.some(ac => ac.includes('First numbered requirement')));
  });

  it('extracts target files mentioned in backticks', () => {
    const body = `
Please modify \`apps/spirit/src/components/CajaView.tsx\` and \`apps/backend/src/main.ts\`.
`;
    const res = parseIssueMarkdown('Target Files Test', body);
    assert.ok(res.targetFiles.includes('apps/spirit/src/components/CajaView.tsx'));
    assert.ok(res.targetFiles.includes('apps/backend/src/main.ts'));
  });

  it('scaffolds plan phase packet with Section 1 (ACs) and Section 2 (Architecture)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bv-packet-test-'));
    try {
      const packet = await generatePhasePacket({
        ctx: { bvDir: tmp, codeDir: tmp },
        ledger: { issue: 83, id: 'ISSUE-083' },
        phase: 'plan',
        issueData: {
          title: 'Unified Plan Phase',
          acceptanceCriteria: ['AC-1: Black-Box AC', 'AC-2: Deterministic verification'],
          targetFiles: ['apps/backend/src/main.ts']
        }
      });
      assert.ok(packet.content.includes('# PLAN Phase Packet: ISSUE-083 (#83)'));
      assert.ok(packet.content.includes('## Section 1: Black-Box Acceptance Criteria'));
      assert.ok(packet.content.includes('## Section 2: White-Box Technical Blueprint'));
      assert.ok(packet.content.includes('AC-1: Black-Box AC'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('registers new navigation verbs and updated search/outline docs in VERB_DOCS', () => {
    for (const verb of ['map', 'symbol', 'refs', 'read-symbol']) {
      assert.ok(VERB_DOCS[verb], `Expected VERB_DOCS.${verb} to be defined`);
      assert.ok(VERB_DOCS[verb].summary.length > 0);
      assert.ok(VERB_DOCS[verb].usage.includes(`bv ${verb}`));
    }
    assert.ok(VERB_DOCS.search.usage.includes('--ignore-case'));
    assert.ok(VERB_DOCS.search.usage.includes('--glob'));
    assert.ok(VERB_DOCS.search.usage.includes('--limit'));
    assert.ok(VERB_DOCS.outline.usage.includes('--all'));
    assert.ok(VERB_DOCS.outline.usage.includes('--exported'));
  });

  it('includes map, symbol, refs, read-symbol in sdlc.config.json phases', () => {
    const cfg = JSON.parse(readFileSync(join(process.cwd(), 'templates/sdlc.config.json'), 'utf8'));
    for (const phaseId of ['plan', 'red', 'code', 'verify']) {
      const phase = cfg.phases.find(p => p.id === phaseId);
      assert.ok(phase, `Missing phase ${phaseId}`);
      for (const verb of ['map', 'symbol', 'refs', 'read-symbol']) {
        assert.ok(phase.verbs.includes(verb), `Phase ${phaseId} missing verb ${verb}`);
      }
    }
  });

  it('runSpawnAsync executes commands in parallel and handles non-zero exit & timeout', async () => {
    const t0 = Date.now();
    const [r1, r2, rFail] = await Promise.all([
      runSpawnAsync(process.execPath, ['-e', 'setTimeout(() => console.log("one"), 80)']),
      runSpawnAsync(process.execPath, ['-e', 'setTimeout(() => console.log("two"), 80)']),
      runSpawnAsync(process.execPath, ['-e', 'console.error("err"); process.exit(3)'])
    ]);
    const elapsed = Date.now() - t0;
    assert.strictEqual(r1.status, 0);
    assert.strictEqual(r1.stdout.trim(), 'one');
    assert.strictEqual(r2.status, 0);
    assert.strictEqual(r2.stdout.trim(), 'two');
    assert.strictEqual(rFail.status, 3);
    assert.ok(rFail.stderr.includes('err'));
    assert.ok(elapsed < 400, `Expected parallel execution, took ${elapsed}ms`);

    const rTimeout = await runSpawnAsync(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], { timeout: 50 });
    assert.strictEqual(rTimeout.status, null);
    assert.ok(rTimeout.error && rTimeout.error.message.includes('timed out'));
  });

  it('bin/bv exits 4 on missing args for symbol, refs, read-symbol and 0 on --help', () => {
    const binPath = join(process.cwd(), 'bin/bv');
    for (const verb of ['map', 'symbol', 'refs', 'read-symbol']) {
      const helpRes = spawnSync(process.execPath, [binPath, verb, '--help'], { encoding: 'utf8' });
      assert.strictEqual(helpRes.status, 0, `${verb} --help should exit 0`);
      assert.ok(helpRes.stdout.includes(`bv ${verb}`));
    }
    for (const verb of ['symbol', 'refs', 'read-symbol']) {
      const misuseRes = spawnSync(process.execPath, [binPath, verb], { encoding: 'utf8' });
      assert.strictEqual(misuseRes.status, 4, `${verb} without args should exit 4`);
    }
  });
});
