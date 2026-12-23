// Settings and state files kept in the plugin's own data folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson, writeJsonAtomic, defaultChatDir, defaultMachineId, expandHome } from './util.mjs';

export const DEFAULT_REMOTE = 'https://github.com/CalsRanna/twin-sync-data.git';
export const DEFAULT_BRANCH = 'main';

export function dataDir() {
  const env = process.env.TWIN_SYNC_DATA || process.env.PLUGIN_DATA || '';
  const usable = env && !env.includes('${') ? expandHome(env) : '';
  return usable || path.join(os.homedir(), '.mirasim', 'twin-sync');
}

export function loadConfig() {
  const saved = readJson(path.join(dataDir(), 'config.json'), {}) || {};
  const cfg = {
    remote: typeof saved.remote === 'string' ? saved.remote : DEFAULT_REMOTE,
    branch: typeof saved.branch === 'string' && saved.branch ? saved.branch : DEFAULT_BRANCH,
    machineId: typeof saved.machineId === 'string' && saved.machineId ? saved.machineId : defaultMachineId(),
    chatDir: saved.chatDir ? expandHome(saved.chatDir) : defaultChatDir(),
  };
  return cfg;
}

export function saveConfig(patch) {
  const cur = loadConfig();
  const next = { ...cur };
  if (patch && typeof patch.remote === 'string') next.remote = patch.remote.trim();
  if (patch && typeof patch.branch === 'string' && patch.branch.trim()) next.branch = patch.branch.trim();
  if (patch && typeof patch.machineId === 'string' && patch.machineId.trim()) {
    next.machineId = patch.machineId.trim().replace(/[^A-Za-z0-9._-]+/g, '-');
  }
  if (patch && typeof patch.chatDir === 'string' && patch.chatDir.trim()) next.chatDir = expandHome(patch.chatDir.trim());
  writeJsonAtomic(path.join(dataDir(), 'config.json'), next);
  return next;
}

export function repoDir() {
  return path.join(dataDir(), 'repo');
}

// Kept for backwards compatibility only: base.json belonged to the earlier
// three-way-merge design and is no longer read or written.
export function removeLegacyBase() {
  try {
    fs.rmSync(path.join(dataDir(), 'base.json'), { force: true });
  } catch {
    /* best effort */
  }
}

export function readLastReport() {
  return readJson(path.join(dataDir(), 'last-report.json'), null);
}

export function writeReport(report) {
  writeJsonAtomic(path.join(dataDir(), 'last-report.json'), report);
  try {
    const line = {
      at: report.finishedAt,
      ok: report.ok,
      kind: report.kind,
      created: report.kind === 'pull' && report.summary ? report.summary.created : undefined,
      updated: report.kind === 'pull' && report.summary ? report.summary.updated : undefined,
      removed: report.kind === 'pull' && report.summary ? report.summary.removed : undefined,
      uploaded: report.kind === 'push' ? report.uploaded || undefined : undefined,
      warnings: (report.warnings || []).length,
      collections: report.collections && report.collections.length < 3 ? report.collections : undefined,
      error: report.error || null,
    };
    fs.appendFileSync(path.join(dataDir(), 'history.jsonl'), JSON.stringify(line) + '\n');
  } catch {
    /* history is best effort */
  }
}

export function readHistory(limit = 10) {
  try {
    const lines = fs.readFileSync(path.join(dataDir(), 'history.jsonl'), 'utf8').split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean).reverse();
  } catch {
    return [];
  }
}
