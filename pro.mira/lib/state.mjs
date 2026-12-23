// Local snapshot of the three collections, in the same shape the repository's
// canonical state.json uses.
import { ASSISTANT_FIELDS, ITEM_FIELDS, GOAL_FIELDS } from './diff.mjs';

function pick(rec, fields) {
  const out = {};
  for (const f of fields) out[f] = rec[f] === undefined ? null : rec[f];
  return out;
}

function itemRecord(rec) {
  return {
    uid: rec.uid,
    kind: 'item',
    room: rec.room ?? null,
    ...pick(rec, ITEM_FIELDS),
    createdAt: rec.createdAt ?? null,
    updatedAt: rec.updatedAt ?? null,
  };
}

function goalRecord(rec) {
  return {
    uid: rec.uid,
    kind: 'goal',
    room: rec.room ?? null,
    ...pick(rec, GOAL_FIELDS),
    createdAt: rec.createdAt ?? null,
    updatedAt: rec.updatedAt ?? null,
  };
}

function assistantRecord(rec) {
  return {
    id: rec.id,
    ...pick(rec, ASSISTANT_FIELDS),
    updatedAt: rec.updatedAt ?? null,
  };
}

export function buildLocalSnapshot(extracted, { machine, now }) {
  const snap = { schema: 2, machine: machine ?? null, generatedAt: now, assistants: {}, goals: {}, items: {} };
  for (const [id, rec] of Object.entries(extracted.assistants)) snap.assistants[id] = assistantRecord(rec);
  for (const [uid, rec] of Object.entries(extracted.goals)) snap.goals[uid] = goalRecord(rec);
  for (const [uid, rec] of Object.entries(extracted.items)) snap.items[uid] = itemRecord(rec);
  return snap;
}

export function snapshotCounts(snap) {
  const s = snap || {};
  return {
    assistants: Object.keys(s.assistants || {}).length,
    goals: Object.keys(s.goals || {}).length,
    items: Object.keys(s.items || {}).length,
  };
}
