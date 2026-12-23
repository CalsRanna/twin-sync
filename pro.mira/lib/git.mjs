// The shared transport: a git repository whose root holds the CANONICAL state
// in state.json. It is the single source of truth: a computer uploads its
// snapshot to replace it, and pulls it to make itself match.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './util.mjs';

function git(args, cwd, { allowFail = true, timeout = 60000 } = {}) {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, out: out.trim() };
  } catch (err) {
    const out = `${err.stdout || ''}${err.stderr || ''}`.trim();
    if (!allowFail) throw new Error(`git ${args[0]} 失败: ${out || err.message}`);
    return { ok: false, out: out || String(err.message || err) };
  }
}

export function ensureClone({ remote, branch, dir }) {
  const hasRepo = fs.existsSync(path.join(dir, '.git'));
  if (!hasRepo) {
    fs.mkdirSync(dir, { recursive: true });
    git(['init', '-b', branch || 'main'], dir, { allowFail: false });
  }
  const remotes = git(['remote'], dir).out.split('\n').filter(Boolean);
  if (!remotes.includes('origin')) {
    git(['remote', 'add', 'origin', remote], dir, { allowFail: false });
  } else {
    const cur = git(['remote', 'get-url', 'origin'], dir).out;
    if (cur !== remote) git(['remote', 'set-url', 'origin', remote], dir, { allowFail: false });
  }
}

// Make the working clone equal to origin/<branch>. Returns { ok, hasRemote, error }.
export function refreshClone({ remote, branch = 'main', dir }) {
  ensureClone({ remote, branch, dir });
  const f = git(['fetch', '--quiet', 'origin', branch], dir);
  if (!f.ok) {
    // A brand-new empty repository has no branch to fetch yet.
    if (/couldn't find remote ref|no such ref|does not exist/i.test(f.out)) return { ok: true, hasRemote: false };
    return { ok: false, hasRemote: false, error: f.out };
  }
  const has = git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], dir);
  if (!has.ok) return { ok: true, hasRemote: false };
  const co = git(['checkout', '--quiet', '-B', branch, `origin/${branch}`], dir);
  if (!co.ok) return { ok: false, hasRemote: true, error: co.out };
  git(['clean', '-fdq'], dir);
  return { ok: true, hasRemote: true };
}

// The repository's canonical state (null when the repository has none yet).
export function readRepoState(dir) {
  const st = readJson(path.join(dir, 'state.json'), null);
  if (!st || typeof st !== 'object') return null;
  if (!st.assistants && !st.goals && !st.items) return null;
  return st;
}

// Replace the repository's canonical state with this snapshot, commit and
// push. Since the repository is the single source of truth, the upload
// overwrites whatever state was there; if another machine pushed in between,
// the loop refreshes and overwrites again.
export function publishState({ remote, branch = 'main', dir, snapshot, message }) {
  const text = JSON.stringify(snapshot, null, 2) + '\n';
  let lastErr = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    const past = refreshClone({ remote, branch, dir });
    if (!past.ok) return { ok: false, error: past.error };
    let removedLegacy = false;
    if (fs.existsSync(path.join(dir, 'machines'))) {
      // Drop the old per-machine layout from an earlier version of the plugin.
      git(['rm', '-r', '--quiet', '--ignore-unmatch', 'machines'], dir);
      removedLegacy = true;
    }
    const abs = path.join(dir, 'state.json');
    let same = false;
    try {
      same = fs.readFileSync(abs, 'utf8') === text;
    } catch {
      same = false;
    }
    if (!same || removedLegacy) {
      fs.writeFileSync(abs, text);
      git(['add', '--', 'state.json'], dir, { allowFail: false });
      const who = git(['config', 'user.name'], dir).out || 'twin-sync';
      const whoMail = git(['config', 'user.email'], dir).out || 'twin-sync@localhost';
      const env = { ...process.env, GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: whoMail, GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: whoMail };
      try {
        execFileSync('git', ['commit', '--quiet', '-m', message || 'sync'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        lastErr = `${err.stdout || ''}${err.stderr || ''}`;
        continue;
      }
    }
    const push = git(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], dir);
    if (push.ok) return { ok: true, pushed: !same || removedLegacy };
    lastErr = push.out;
    // Non-fast-forward (someone else pushed): refresh and overwrite again.
  }
  return { ok: false, error: lastErr };
}
