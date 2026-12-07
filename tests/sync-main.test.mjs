import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { syncRepo, syncMain } from '../lib/sync-main.mjs';

const sh = (cwd, ...args) => {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

let tmp;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'sync-main-')); });
after(() => rmSync(tmp, { recursive: true, force: true }));

/** Bare remote with default branch `branch`, plus a local clone `name` and a second clone to push new commits. */
function fixture(name, branch = 'main') {
  const remote = join(tmp, `${name}.git`);
  sh(tmp, 'init', '--bare', '-b', branch, remote);
  const seed = join(tmp, `${name}-seed`);
  sh(tmp, 'clone', remote, seed);
  sh(seed, 'checkout', '-B', branch);
  writeFileSync(join(seed, 'a.txt'), '1');
  sh(seed, 'add', '.'); sh(seed, 'commit', '-m', 'one'); sh(seed, 'push', '-u', 'origin', branch);
  sh(remote, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  const local = join(tmp, name);
  sh(tmp, 'clone', remote, local);
  const advance = (n = 1) => {
    for (let i = 0; i < n; i++) {
      writeFileSync(join(seed, `n${Date.now()}${i}.txt`), String(i));
      sh(seed, 'add', '.'); sh(seed, 'commit', '-m', `c${i}`);
    }
    sh(seed, 'push', 'origin', branch);
  };
  return { local, seed, remote, advance };
}

describe('syncRepo', () => {
  it('fast-forwards a clean repo that is behind and reports the range', () => {
    const f = fixture('behind');
    f.advance(2);
    const before = sh(f.local, 'rev-parse', 'HEAD');
    const r = syncRepo(f.local);
    assert.strictEqual(r.status, 'synced');
    assert.match(r.line, /synced [0-9a-f]{7} -> [0-9a-f]{7} \(2 commits, main\)/);
    assert.notStrictEqual(sh(f.local, 'rev-parse', 'HEAD'), before);
    assert.strictEqual(sh(f.local, 'rev-parse', 'HEAD'), sh(f.seed, 'rev-parse', 'HEAD'));
  });

  it('reports already up to date', () => {
    const f = fixture('current');
    assert.strictEqual(syncRepo(f.local).status, 'current');
  });

  it('skips and changes nothing when a tracked file is modified', () => {
    const f = fixture('dirty');
    f.advance();
    writeFileSync(join(f.local, 'a.txt'), 'changed');
    const head = sh(f.local, 'rev-parse', 'HEAD');
    const r = syncRepo(f.local);
    assert.strictEqual(r.status, 'skipped');
    assert.match(r.line, /uncommitted or untracked/);
    assert.strictEqual(sh(f.local, 'rev-parse', 'HEAD'), head);
    assert.strictEqual(spawnSync('cat', [join(f.local, 'a.txt')], { encoding: 'utf8' }).stdout, 'changed');
  });

  it('skips when there is an untracked file', () => {
    const f = fixture('untracked');
    f.advance();
    writeFileSync(join(f.local, 'new.txt'), 'x');
    const r = syncRepo(f.local);
    assert.strictEqual(r.status, 'skipped');
    assert.match(r.line, /uncommitted or untracked/);
  });

  it('skips when on another branch', () => {
    const f = fixture('otherbranch');
    f.advance();
    sh(f.local, 'checkout', '-b', 'feature/x');
    const r = syncRepo(f.local);
    assert.strictEqual(r.status, 'skipped');
    assert.match(r.line, /checked out on feature\/x, not main/);
    assert.strictEqual(sh(f.local, 'symbolic-ref', '--short', 'HEAD'), 'feature/x');
  });

  it('skips when ahead of remote', () => {
    const f = fixture('ahead');
    writeFileSync(join(f.local, 'local.txt'), 'l');
    sh(f.local, 'add', '.'); sh(f.local, 'commit', '-m', 'local');
    const head = sh(f.local, 'rev-parse', 'HEAD');
    const r = syncRepo(f.local);
    assert.strictEqual(r.status, 'skipped');
    assert.match(r.line, /1 local commit/);
    assert.strictEqual(sh(f.local, 'rev-parse', 'HEAD'), head);
  });

  it('skips when diverged', () => {
    const f = fixture('diverged');
    writeFileSync(join(f.local, 'local.txt'), 'l');
    sh(f.local, 'add', '.'); sh(f.local, 'commit', '-m', 'local');
    f.advance();
    const head = sh(f.local, 'rev-parse', 'HEAD');
    const r = syncRepo(f.local);
    assert.strictEqual(r.status, 'skipped');
    assert.strictEqual(sh(f.local, 'rev-parse', 'HEAD'), head);
  });

  it('handles a master default branch even with a stale local main branch', () => {
    const f = fixture('master', 'master');
    sh(f.local, 'branch', 'main'); // stale branch, must not confuse it
    f.advance();
    const r = syncRepo(f.local);
    assert.strictEqual(r.status, 'synced');
    assert.match(r.line, /master\)$/);
  });

  it('is not fooled by a wrong local origin/HEAD', () => {
    const f = fixture('wronghead');
    f.advance();
    sh(f.local, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/dev');
    assert.strictEqual(syncRepo(f.local).status, 'synced');
  });

  it('skips with a reason when origin is unreachable', () => {
    const f = fixture('offline');
    sh(f.local, 'remote', 'set-url', 'origin', join(tmp, 'does-not-exist.git'));
    const r = syncRepo(f.local);
    assert.strictEqual(r.status, 'skipped');
    assert.match(r.line, /cannot reach origin/);
  });
});

describe('syncMain', () => {
  it('a failing repo does not stop the other one', () => {
    const good = fixture('multi-good');
    good.advance();
    const bad = fixture('multi-bad');
    sh(bad.local, 'remote', 'set-url', 'origin', join(tmp, 'gone.git'));
    const out = syncMain({ root: tmp, repos: [bad.local, good.local] });
    assert.deepStrictEqual(out.map((r) => r.status), ['skipped', 'synced']);
  });

  it('skips a path that is not a git repository', () => {
    const out = syncMain({ root: tmp, repos: ['nope'] });
    assert.strictEqual(out[0].status, 'skipped');
  });
});
