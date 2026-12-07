import { existsSync } from 'node:fs';
import { resolve, isAbsolute, join, basename } from 'node:path';
import { spawnSync } from 'node:child_process';

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };

function git(repo, args, timeout = 60000) {
  const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: GIT_ENV, timeout });
  return { ok: res.status === 0, out: (res.stdout || '').trim(), err: (res.stderr || '').trim() };
}

/**
 * Fast-forward one repo to its remote default branch when that is safe.
 * Never resets, stashes, checks out, rebases or discards. Returns { repo, status, line }.
 * status: 'synced' | 'current' | 'skipped'
 */
export function syncRepo(repoPath) {
  const name = basename(repoPath);
  const skip = (reason) => ({ repo: name, status: 'skipped', line: `${name}: skipped: ${reason}` });

  if (!existsSync(repoPath) || !git(repoPath, ['rev-parse', '--git-dir']).ok) {
    return skip('not a git repository');
  }

  // Remote default branch (never trust the local origin/HEAD, it can point at a missing branch).
  const head = git(repoPath, ['ls-remote', '--symref', 'origin', 'HEAD']);
  if (!head.ok) return skip(`cannot reach origin (${(head.err.split('\n')[0] || 'ls-remote failed').slice(0, 120)})`);
  const m = head.out.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/m);
  if (!m) return skip('could not determine the remote default branch');
  const branch = m[1];

  // Full fetch so refs/remotes/origin/<branch> is current (not `fetch origin <branch>`).
  const fetch = git(repoPath, ['fetch', 'origin'], 120000);
  if (!fetch.ok) return skip(`fetch failed (${(fetch.err.split('\n')[0] || 'unknown').slice(0, 120)})`);

  const current = git(repoPath, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (!current.ok || current.out !== branch) {
    return skip(`checked out on ${current.ok ? current.out : 'a detached HEAD'}, not ${branch}`);
  }

  const status = git(repoPath, ['status', '--porcelain']);
  if (!status.ok) return skip('could not read working tree status');
  if (status.out) return skip(`working tree has uncommitted or untracked changes (${status.out.split('\n').length} paths)`);

  const remoteRef = `refs/remotes/origin/${branch}`;
  const remoteSha = git(repoPath, ['rev-parse', '--verify', '-q', remoteRef]);
  if (!remoteSha.ok) return skip(`origin/${branch} not found after fetch`);

  const ahead = git(repoPath, ['rev-list', '--count', `${remoteRef}..HEAD`]);
  if (!ahead.ok) return skip('could not compare with origin');
  if (Number(ahead.out) > 0) return skip(`${ahead.out} local commit(s) not on origin/${branch} (ahead or diverged)`);

  const localSha = git(repoPath, ['rev-parse', 'HEAD']).out;
  if (localSha === remoteSha.out) {
    return { repo: name, status: 'current', line: `${name}: already up to date (${branch} ${localSha.slice(0, 7)})` };
  }

  const behind = git(repoPath, ['rev-list', '--count', `HEAD..${remoteRef}`]).out;
  const merge = git(repoPath, ['merge', '--ff-only', remoteRef]);
  if (!merge.ok) return skip(`fast-forward refused (${(merge.err.split('\n')[0] || 'unknown').slice(0, 120)})`);
  const now = git(repoPath, ['rev-parse', 'HEAD']).out;
  return {
    repo: name,
    status: 'synced',
    line: `${name}: synced ${localSha.slice(0, 7)} -> ${now.slice(0, 7)} (${behind} commit${behind === '1' ? '' : 's'}, ${branch})`
  };
}

/** Resolve the repo list: --repo flags > config.syncRepos > defaults, relative to root. */
export function resolveSyncRepos({ root, repos, config }) {
  const list = repos?.length ? repos : config?.syncRepos?.length ? config.syncRepos : ['bv-ososapp', 'bv-blueprint'];
  return list.map((p) => (isAbsolute(p) ? p : join(root, p)));
}

export function syncMain({ root, repos, config }) {
  const paths = resolveSyncRepos({ root: resolve(root), repos, config });
  return paths.map((p) => {
    try {
      return syncRepo(p);
    } catch (e) {
      return { repo: basename(p), status: 'error', line: `${basename(p)}: error: ${e.message}` };
    }
  });
}
