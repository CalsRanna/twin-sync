// status / pull / push: ties chat data, the shared git repository and apply.
//
// The repository holds the single source of truth (state.json). There are two
// one-way moves and no machine-to-machine merge:
//   push (上传本机到仓库): this computer's snapshot replaces the repository state
//   pull (从仓库同步到本机): the repository state is written into this Mira
import { extractData, firstLine } from './chat.mjs';
import { buildLocalSnapshot, snapshotCounts } from './state.mjs';
import { compareSnapshots, counts, planPull, countOps, COLLECTIONS } from './diff.mjs';
import { refreshClone, readRepoState, publishState } from './git.mjs';
import { applyOps } from './apply.mjs';
import {
  loadConfig, saveConfig, repoDir, dataDir, removeLegacyBase, readLastReport, writeReport, readHistory,
} from './config.mjs';
import { nowIso } from './util.mjs';

export function getConfig() {
  const cfg = loadConfig();
  return { ...cfg, repoDir: repoDir(), dataDir: dataDir() };
}

function titleOf(collection, id, states) {
  for (const st of states) {
    if (!st) continue;
    const rec = (st[collection] || {})[id];
    if (!rec) continue;
    if (collection === 'assistants') return rec.name || rec.id;
    const t = firstLine(rec.text || '');
    return t || rec.uid || id;
  }
  return id;
}

function emptyCompare() {
  return {
    onlyLocal: { assistants: [], goals: [], items: [] },
    onlyRemote: { assistants: [], goals: [], items: [] },
    changed: { assistants: [], goals: [], items: [] },
  };
}

function explainCompare(cmp, states) {
  const out = emptyCompare();
  for (const col of COLLECTIONS) {
    out.onlyLocal[col.key] = cmp.onlyLocal[col.key].map((id) => ({ id, title: titleOf(col.key, id, states) }));
    out.onlyRemote[col.key] = cmp.onlyRemote[col.key].map((id) => ({ id, title: titleOf(col.key, id, states) }));
    out.changed[col.key] = cmp.changed[col.key].map((c) => ({ id: c.id, fields: c.fields, title: titleOf(col.key, c.id, states) }));
  }
  return out;
}

// Which collections a pull or push touches. Accepts an array (or a comma
// separated string) of 'assistants' | 'goals' | 'items'; absent or empty
// means all three. Keeps the canonical order and rejects unknown names.
export function normalizeCollections(input) {
  const all = COLLECTIONS.map((c) => c.key);
  if (input === undefined || input === null) return all;
  const list = Array.isArray(input) ? input : typeof input === 'string' ? input.split(',') : [];
  const out = [];
  for (const raw of list) {
    const k = String(raw ?? '').trim();
    if (!k) continue;
    if (!all.includes(k)) throw new Error('未知的分类：' + k + '（可选 assistants / goals / items）');
    if (!out.includes(k)) out.push(k);
  }
  if (!out.length) throw new Error('没有指定要同步的分类');
  return all.filter((k) => out.includes(k));
}

// Everything the page shows: local counts, the repository's state, the
// difference between them and what each direction would do.
export function status() {
  const cfg = loadConfig();
  const ext = extractData(cfg.chatDir);
  const snapshot = buildLocalSnapshot(ext, { machine: cfg.machineId, now: nowIso() });
  const out = {
    machineId: cfg.machineId,
    remote: cfg.remote,
    branch: cfg.branch,
    chatDir: cfg.chatDir,
    local: snapshotCounts(snapshot),
    repo: { exists: false, updatedAt: null, updatedBy: null, counts: { assistants: 0, goals: 0, items: 0 } },
    diff: explainCompare(emptyCompare(), [snapshot]),
    pending: { toRepo: 0, toLocal: 0 },
    lastReport: readLastReport(),
    history: readHistory(8),
    at: nowIso(),
    error: null,
  };
  if (!cfg.remote) {
    out.error = '还没有配置共享仓库地址';
    return out;
  }
  try {
    const ref = refreshClone({ remote: cfg.remote, branch: cfg.branch, dir: repoDir() });
    if (!ref.ok) throw new Error('读不到共享仓库：' + (ref.error || '未知错误'));
    const repo = readRepoState(repoDir());
    if (repo) {
      out.repo = {
        exists: true,
        updatedAt: repo.generatedAt || null,
        updatedBy: repo.machine || null,
        counts: snapshotCounts(repo),
      };
      const cmp = compareSnapshots(snapshot, repo);
      const c = counts(cmp);
      out.diff = explainCompare(cmp, [snapshot, repo]);
      out.pending = { toRepo: c.toRepo, toLocal: c.toLocal };
    }
  } catch (err) {
    out.error = String((err && err.message) || err);
  }
  return out;
}

function baseReport(kind, cfg) {
  return {
    ok: false,
    kind,
    startedAt: nowIso(),
    finishedAt: null,
    durationMs: 0,
    machineId: cfg.machineId,
    summary: { created: 0, updated: 0, removed: 0 },
    applied: [],
    warnings: [],
    extras: [],
    kept: [],
    uploaded: null,
    overwritten: null,
    collections: null,
    error: null,
  };
}

function enrichWarnings(warnings, states) {
  return (warnings || []).map((w) => {
    if (w.kind === 'goal') return { ...w, collection: 'goals', title: titleOf('goals', w.uid, states) };
    if (w.kind === 'item') return { ...w, collection: 'items', title: titleOf('items', w.uid, states) };
    if (w.id) return { ...w, collection: 'assistants', title: titleOf('assistants', w.id, states) };
    return w;
  });
}

// 从仓库同步到本机: make this Mira's data match the repository state.
export async function pullFromRepo(opts = {}) {
  const started = Date.now();
  const cfg = loadConfig();
  removeLegacyBase();
  const report = baseReport('pull', cfg);
  try {
    const cols = normalizeCollections(opts.collections);
    const only = new Set(cols);
    report.collections = cols;
    if (!cfg.remote) throw new Error('还没有配置共享仓库地址');
    const ext = extractData(cfg.chatDir);
    const localSnap = buildLocalSnapshot(ext, { machine: cfg.machineId, now: nowIso() });
    const ref = refreshClone({ remote: cfg.remote, branch: cfg.branch, dir: repoDir() });
    if (!ref.ok) throw new Error('读取共享仓库失败：' + (ref.error || '未知错误'));
    const repo = readRepoState(repoDir());
    if (!repo) throw new Error('仓库里还没有同步数据：请先在一台电脑上「上传本机到仓库」');
    const plan = planPull(localSnap, repo);
    // A per-collection pull leaves every other collection alone: no ops, no
    // extras and no kept notes for them.
    for (const col of COLLECTIONS) {
      if (!only.has(col.key)) plan.ops[col.key] = [];
    }
    plan.extras = plan.extras.filter((e) => only.has(e.collection));
    if (!only.has('assistants')) plan.kept = [];
    const c = countOps(plan.ops);
    report.summary = { created: c.created, updated: c.updated, removed: c.removed };
    if (c.total) {
      const res = await applyOps(plan.ops, {
        chatDir: cfg.chatDir,
        selfUid: ext.selfUid,
        users: ext.users,
        rooms: ext.rooms,
        meta: ext.meta,
        waitMs: opts.waitMs,
        runCli: opts.runCli,
      });
      report.applied = res.applied;
      report.warnings = enrichWarnings(res.warnings, [repo, localSnap]);
    }
    report.extras = plan.extras.map((e) => ({ ...e, title: titleOf(e.collection, e.id, [localSnap]) }));
    report.kept = plan.kept;
    report.ok = true;
  } catch (err) {
    report.error = String((err && err.message) || err);
  }
  report.finishedAt = nowIso();
  report.durationMs = Date.now() - started;
  writeReport(report);
  return report;
}

// 上传本机到仓库: this computer's current data becomes the repository's state.
// With opts.collections only those collections are replaced; the rest of the
// repository state stays as it was.
export function pushToRepo(opts = {}) {
  const started = Date.now();
  const cfg = loadConfig();
  removeLegacyBase();
  const report = baseReport('push', cfg);
  try {
    const cols = normalizeCollections(opts.collections);
    const only = new Set(cols);
    report.collections = cols;
    if (!cfg.remote) throw new Error('还没有配置共享仓库地址');
    const ext = extractData(cfg.chatDir);
    const snapshot = buildLocalSnapshot(ext, { machine: cfg.machineId, now: nowIso() });
    const ref = refreshClone({ remote: cfg.remote, branch: cfg.branch, dir: repoDir() });
    if (!ref.ok) throw new Error('读取共享仓库失败：' + (ref.error || '未知错误'));
    const before = readRepoState(repoDir());
    // What will be published: this computer's snapshot, except that a partial
    // upload keeps the repository's records for the collections not chosen.
    const published = { schema: snapshot.schema, machine: snapshot.machine, generatedAt: snapshot.generatedAt, assistants: {}, goals: {}, items: {} };
    for (const col of COLLECTIONS) {
      published[col.key] = only.has(col.key) ? snapshot[col.key] : (before && before[col.key]) || {};
    }
    if (before) {
      const cmp = compareSnapshots(snapshot, before);
      let onlyRepo = 0;
      let changed = 0;
      for (const col of COLLECTIONS) {
        if (!only.has(col.key)) continue;
        onlyRepo += cmp.onlyRemote[col.key].length;
        changed += cmp.changed[col.key].length;
      }
      report.overwritten = { onlyRepo, changed };
    }
    const label = cols.length === COLLECTIONS.length ? '' : ` [${cols.join(',')}]`;
    const res = publishState({
      remote: cfg.remote,
      branch: cfg.branch,
      dir: repoDir(),
      snapshot: published,
      message: `upload: ${cfg.machineId} ${snapshot.generatedAt}${label}`,
    });
    if (!res.ok) throw new Error('上传到仓库失败：' + (res.error || '未知错误'));
    report.uploaded = snapshotCounts(published);
    report.ok = true;
  } catch (err) {
    report.error = String((err && err.message) || err);
  }
  report.finishedAt = nowIso();
  report.durationMs = Date.now() - started;
  writeReport(report);
  return report;
}

export function setConfig(patch) {
  if (patch && typeof patch.remote === 'string' && !patch.remote.trim()) {
    throw new Error('共享仓库地址不能为空');
  }
  return saveConfig(patch);
}
