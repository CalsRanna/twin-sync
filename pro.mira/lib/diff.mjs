// The repository is the single source of truth. This module compares a
// machine's local snapshot with the repository's canonical state and builds
// the operations that make the machine match the repository ("pull").
// Nothing here touches the disk.
import { same, clone } from './util.mjs';

// `workdir` is a per-computer setting (a folder only that machine has registered),
// so it is deliberately left out: assistant sync never reads, compares or writes it.
export const ASSISTANT_FIELDS = ['name', 'agent', 'model', 'effort', 'skills', 'mcp', 'job'];
export const ITEM_FIELDS = ['text', 'owner', 'labels', 'priority', 'due', 'later', 'closed', 'canceled', 'reason', 'collaborators', 'delegate', 'checks', 'relate', 'parent', 'milestone'];
export const GOAL_FIELDS = ['text', 'due', 'leads', 'channel', 'closed', 'canceled', 'reason', 'labels'];

export const COLLECTIONS = [
  { key: 'assistants', label: '助手', fields: ASSISTANT_FIELDS, idKey: 'id' },
  { key: 'goals', label: '目标', fields: GOAL_FIELDS, idKey: 'uid' },
  { key: 'items', label: '事项', fields: ITEM_FIELDS, idKey: 'uid' },
];

// Built-in assistants this machine never removes on pull (Mira refuses anyway).
export const PRESET_ASSISTANTS = new Set(['matrix']);

export function emptyState() {
  return { schema: 2, machine: null, generatedAt: null, assistants: {}, goals: {}, items: {} };
}

function val(rec, field) {
  const v = rec[field];
  return v === undefined ? null : v;
}

// local vs repo: what only one side has, and which fields differ.
export function compareSnapshots(local, repo) {
  const out = {
    onlyLocal: { assistants: [], goals: [], items: [] },
    onlyRemote: { assistants: [], goals: [], items: [] },
    changed: { assistants: [], goals: [], items: [] },
  };
  for (const col of COLLECTIONS) {
    const lMap = (local && local[col.key]) || {};
    const rMap = (repo && repo[col.key]) || {};
    const ids = new Set([...Object.keys(lMap), ...Object.keys(rMap)]);
    for (const id of ids) {
      const l = lMap[id] || null;
      const r = rMap[id] || null;
      if (l && !r) {
        // A built-in assistant the repository does not have is kept on this
        // machine by a pull anyway; it is not a difference to report.
        if (col.key === 'assistants' && PRESET_ASSISTANTS.has(id)) continue;
        out.onlyLocal[col.key].push(id);
      } else if (!l && r) out.onlyRemote[col.key].push(id);
      else {
        const fields = col.fields.filter((f) => !same(val(l, f), val(r, f)));
        if (fields.length) out.changed[col.key].push({ id, fields });
      }
    }
    for (const kind of ['onlyLocal', 'onlyRemote', 'changed']) {
      out[kind][col.key].sort((a, b) => String(typeof a === 'string' ? a : a.id).localeCompare(String(typeof b === 'string' ? b : b.id)));
    }
  }
  return out;
}

export function counts(compare) {
  let onlyLocal = 0;
  let onlyRemote = 0;
  let changed = 0;
  for (const col of COLLECTIONS) {
    onlyLocal += compare.onlyLocal[col.key].length;
    onlyRemote += compare.onlyRemote[col.key].length;
    changed += compare.changed[col.key].length;
  }
  return { onlyLocal, onlyRemote, changed, toRepo: onlyLocal + changed, toLocal: onlyRemote + changed };
}

export function isEmptyCompare(compare) {
  const c = counts(compare);
  return c.onlyLocal + c.onlyRemote + c.changed === 0;
}

// Operations that make the local machine match the repository state.
// Returns { ops, extras, kept }:
//   ops      – create/update operations for applyOps
//   extras   – local items/goals the repository does not have (cannot be
//              deleted from Mira, so they are left alone and reported)
//   kept     – built-in assistants kept on this machine although absent in the repo
export function planPull(local, repo) {
  const ops = { assistants: [], goals: [], items: [] };
  const extras = [];
  const kept = [];
  for (const col of COLLECTIONS) {
    const lMap = (local && local[col.key]) || {};
    const rMap = (repo && repo[col.key]) || {};
    const ids = new Set([...Object.keys(lMap), ...Object.keys(rMap)]);
    for (const id of ids) {
      const l = lMap[id] || null;
      const r = rMap[id] || null;
      if (r && !l) {
        ops[col.key].push({ op: 'create', id, merged: clone(r) });
        continue;
      }
      if (r && l) {
        const fields = col.fields.filter((f) => !same(val(l, f), val(r, f)));
        if (fields.length) ops[col.key].push({ op: 'update', id, fields, merged: clone(r), local: l });
        continue;
      }
      // local only
      if (col.key === 'assistants') {
        if (PRESET_ASSISTANTS.has(id)) kept.push(id);
        else ops.assistants.push({ op: 'update', id, fields: ['deleted'], merged: { ...clone(l), deleted: true }, local: l });
      } else {
        extras.push({ collection: col.key, id });
      }
    }
  }
  return { ops, extras, kept };
}

export function countOps(ops) {
  let created = 0;
  let updated = 0;
  let removed = 0;
  for (const col of COLLECTIONS) {
    for (const op of ops[col.key] || []) {
      if (op.op === 'create') created++;
      else if (col.key === 'assistants' && op.merged.deleted) removed++;
      else updated++;
    }
  }
  return { created, updated, removed, total: created + updated + removed };
}
