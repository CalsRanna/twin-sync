// Applies merged changes to this machine's Mira data.
//
// Assistants go through the official `mirasim-chat assistants add|set|remove`
// command. Items and goals are written as chat spool drops (the documented way
// to write lines: the host numbers, checks and appends them). Every drop
// carries a cid so a retry is idempotent and the reply can be found again.
import fs from 'node:fs';
import path from 'node:path';
import { spoolDrop, waitForDrops, runChatCli, assistantCliArgs, localOwnerUid } from './chat.mjs';
import { sha1 } from './util.mjs';

function dropCid(uid, kind, payload) {
  return 'sync:' + sha1(uid + '|' + kind + '|' + JSON.stringify(payload)).slice(0, 20);
}

function pickRoom(rooms, desired) {
  if (desired && rooms.includes(desired)) return desired;
  if (rooms.includes('items')) return 'items';
  if (rooms.includes('general')) return 'general';
  return desired || 'general';
}

function clean(v) {
  // Drop undefined keys so "absent" really means absent on the wire.
  const out = {};
  for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = x;
  return out;
}

// The CLI refuses the signed-in account uid when its process has no copy of the
// app's master key (a plugin's MCP server is such a process): roleOf(account)
// falls back to "member" because the account cannot be decrypted. The CLI then
// accepts only the local owner id instead (`--as local-<user>`), so retry the
// same command as that owner when the first attempt was refused as forbidden.
function runCliAsOwner(runCli, chatDir, args) {
  const res = runCli(chatDir, args);
  if (res.ok) return res;
  const text = String(res.out || '') + '\n' + String(res.message || '');
  if (!/forbidden/.test(text)) return res;
  const localUid = localOwnerUid();
  const retry = [...args];
  const i = retry.indexOf('--as');
  if (i >= 0) {
    if (retry[i + 1] === localUid) return res;
    retry[i + 1] = localUid;
  } else {
    const j = retry.indexOf('--json');
    retry.splice(j >= 0 ? j : retry.length, 0, '--as', localUid);
  }
  return runCli(chatDir, retry);
}

// The JSON document the CLI prints (after any `[mirasim] …` notice lines).
function cliJson(res) {
  const text = String(res.out || '');
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(text.slice(a, b + 1));
  } catch {
    return null;
  }
}

function removeFlag(args, name, value) {
  const out = [...args];
  let changed = false;
  for (let i = 0; i < out.length - 1; i++) {
    if (out[i] !== '--' + name) continue;
    if (value !== undefined && out[i + 1] !== String(value)) continue;
    out.splice(i, 2);
    changed = true;
    i -= 2;
  }
  return changed ? out : null;
}

// The assistants CLI checks every field against THIS computer (installed
// agents, that agent's model menu, skills). A record pulled from the other
// computer can name a model that only exists there. Instead of leaving the
// assistant uncreated, drop just the fields the CLI refused and retry, and say
// what was changed. (workdir is never synced, so it never reaches the CLI.)
export function runAssistantCli(runCli, ctx, args) {
  let cur = [...args];
  const notes = [];
  const droppedFields = [];
  for (let round = 0; round < 8; round++) {
    const res = runCliAsOwner(runCli, ctx.chatDir, cur);
    if (res.ok) return { res, args: cur, notes, droppedFields };
    const j = cliJson(res);
    if (!j || j.reason !== 'invalid' || !Array.isArray(j.problems) || !j.problems.length) return { res, args: cur, notes, droppedFields };
    let next = cur;
    let progressed = false;
    for (const prob of j.problems) {
      const f = prob.field;
      const v = prob.value;
      if (f === 'workdir') {
        // workdir is never synced, so a stale record that still names one is
        // simply dropped without a note.
        next = removeFlag(next, f, v);
        if (next) { progressed = true; droppedFields.push(f); }
      } else if (['model', 'effort', 'fallbackModel', 'chatEffort', 'credit'].includes(f)) {
        next = removeFlag(next, f, v);
        if (next) { progressed = true; droppedFields.push(f); notes.push(`${f} ${v} 本机不支持，改用默认`); }
      } else if (f === 'skills' || f === 'mcp') {
        next = removeFlag(next, f === 'skills' ? 'skill' : 'mcp', v);
        if (next) { progressed = true; notes.push(`${f} ${v} 本机没有，已略过`); }
      }
    }
    if (!progressed || !next) return { res, args: cur, notes, droppedFields };
    cur = next;
  }
  return { res: runCliAsOwner(runCli, ctx.chatDir, cur), args: cur, notes, droppedFields };
}

export function applyAssistants(ops, ctx) {
  const report = { applied: [], warnings: [] };
  if (!ops.length) return report;
  const runCli = ctx.runCli || runChatCli;
  for (const op of ops) {
    const rec = op.merged;
    const id = op.id;
    try {
      if (op.op === 'create') {
        if (rec.deleted) continue;
        const args = assistantCliArgs('add', id, rec, ctx.chatDir, ctx.selfUid, null);
        const r = runAssistantCli(runCli, ctx, args);
        if (r.res.ok) {
          report.applied.push({ id, action: 'added', ...(r.notes.length ? { adjusted: r.notes } : {}) });
        } else {
          report.warnings.push({ id, action: 'add', message: cliMessage(r.res) });
        }
        continue;
      }
      // update
      if (rec.deleted && !op.local.deleted) {
        const args = assistantCliArgs('remove', id, rec, ctx.chatDir, ctx.selfUid, null);
        const res = runCliAsOwner(runCli, ctx.chatDir, args);
        if (res.ok) report.applied.push({ id, action: 'removed' });
        else report.warnings.push({ id, action: 'remove', message: cliMessage(res) });
        continue;
      }
      const usable = op.fields.filter((f) => f !== 'deleted' && f !== 'workdir');
      if (!usable.length) continue;
      const args = assistantCliArgs('set', id, rec, ctx.chatDir, ctx.selfUid, usable);
      const r = runAssistantCli(runCli, ctx, args);
      if (r.res.ok) {
        const skipped = new Set(r.droppedFields);
        const done = usable.filter((f) => !skipped.has(f));
        report.applied.push({ id, action: 'updated', fields: done, ...(r.notes.length ? { adjusted: r.notes } : {}) });
      } else {
        report.warnings.push({ id, action: 'set', message: cliMessage(r.res) });
      }
    } catch (err) {
      report.warnings.push({ id, action: op.op, message: String(err && err.message ? err.message : err) });
    }
  }
  return report;
}

function cliMessage(res) {
  const text = String(res.out || res.message || '')
    .split('\n')
    .filter((l) => !l.startsWith('[mirasim]'))
    .join('\n')
    .trim();
  const j = cliJson(res);
  if (j && j.reason === 'invalid' && Array.isArray(j.problems)) {
    return '本机校验未通过：' + j.problems.map((p) => `${p.field} ${p.value ?? ''} ${p.code}`.trim()).join('；');
  }
  return text.length > 600 ? text.slice(0, 600) + '…' : text || '命令失败';
}

// Build spool drops for one record and send them.
async function applyItemsAndGoals(ops, ctx) {
  const report = { applied: [], warnings: [] };
  const goalSeq = new Map(); // goal uid -> local seq
  const itemSeq = new Map(); // item uid -> local seq
  const itemRoom = new Map();
  const meta = ctx.meta || { goals: {}, items: {} };
  for (const [uid, m] of Object.entries(meta.goals || {})) goalSeq.set(uid, m.seq);
  for (const [uid, m] of Object.entries(meta.items || {})) {
    itemSeq.set(uid, m.seq);
    itemRoom.set(uid, m.room);
  }
  const rooms = ctx.rooms || [];
  const by = ctx.selfUid;
  const pending = []; // {room, cid, dropId, what}
  const send = (room, drop, what) => {
    const dropId = spoolDrop(ctx.chatDir, drop);
    pending.push({ room, cid: drop.cid, dropId, what });
  };

  // ---- goals: create roots first --------------------------------------
  const goalCreates = ops.goals.filter((o) => o.op === 'create' && !o.merged.deleted);
  if (goalCreates.length) {
    const rootDrops = [];
    for (const op of goalCreates) {
      const rec = op.merged;
      const room = pickRoom(rooms, rec.room);
      const card = clean({ type: 'milestone', due: rec.due || undefined });
      const drop = clean({ room, by, cid: rec.uid, kind: 'message', text: rec.text || '', card });
      const dropId = spoolDrop(ctx.chatDir, drop);
      rootDrops.push({ room, cid: rec.uid, dropId, uid: rec.uid });
    }
    // Wait for the host to number them (grouped by room).
    const byRoom = new Map();
    for (const d of rootDrops) {
      if (!byRoom.has(d.room)) byRoom.set(d.room, []);
      byRoom.get(d.room).push(d);
    }
    for (const [room, drops] of byRoom) {
      const res = await waitForDrops(ctx.chatDir, room, drops, { timeoutMs: ctx.waitMs ?? 15000 });
      for (const d of drops) {
        const line = res.found.get(d.cid);
        if (line) {
          goalSeq.set(d.uid, line.seq);
          report.applied.push({ kind: 'goal', uid: d.uid, action: 'created', address: `${room}#${line.seq}` });
        } else {
          const why = (res.refused.find((r) => r.cid === d.cid) || {}).reason;
          report.warnings.push({ kind: 'goal', uid: d.uid, action: 'create', message: why || 'Mira 未在限定时间内写入（host 没在运行？）' });
        }
      }
    }
  }

  // ---- items: create roots -------------------------------------------
  const itemCreates = ops.items.filter((o) => o.op === 'create');
  if (itemCreates.length) {
    const rootDrops = [];
    for (const op of itemCreates) {
      const rec = op.merged;
      const room = pickRoom(rooms, rec.room);
      const card = { type: 'item', quiet: true };
      const drop = clean({ room, by, cid: rec.uid, kind: 'message', text: rec.text || '', card });
      const dropId = spoolDrop(ctx.chatDir, drop);
      rootDrops.push({ room, cid: rec.uid, dropId, uid: rec.uid });
    }
    const byRoom = new Map();
    for (const d of rootDrops) {
      if (!byRoom.has(d.room)) byRoom.set(d.room, []);
      byRoom.get(d.room).push(d);
    }
    for (const [room, drops] of byRoom) {
      const res = await waitForDrops(ctx.chatDir, room, drops, { timeoutMs: ctx.waitMs ?? 15000 });
      for (const d of drops) {
        const line = res.found.get(d.cid);
        if (line) {
          itemSeq.set(d.uid, line.seq);
          itemRoom.set(d.uid, room);
          report.applied.push({ kind: 'item', uid: d.uid, action: 'created', address: `${room}#${line.seq}` });
        } else {
          const why = (res.refused.find((r) => r.cid === d.cid) || {}).reason;
          report.warnings.push({ kind: 'item', uid: d.uid, action: 'create', message: why || 'Mira 未在限定时间内写入（host 没在运行？）' });
        }
      }
    }
  }

  // ---- goals: field lines -------------------------------------------
  const sendGoalField = (rec, seq, room) => {
    const push = (kind, payload, extra = {}) => {
      const cid = dropCid(rec.uid, kind, { seq, payload });
      send(room, clean({ room, by, kind, target: seq, cid, ...payload, ...extra }), { kind: 'goal', uid: rec.uid, field: kind });
    };
    if (rec.leads && rec.leads.length) push('leads', { leads: rec.leads });
    if (rec.labels && rec.labels.length) push('labels', { labels: rec.labels });
    if (rec.closed) push('resolve', { on: true, ...(rec.canceled ? { canceled: true } : {}), ...(rec.reason ? { reason: rec.reason } : {}) });
    if (rec.channel) {
      if (rec.channel === 'general' || rooms.includes(rec.channel)) push('channel', { channel: rec.channel });
      else report.warnings.push({ kind: 'goal', uid: rec.uid, action: 'channel', message: `本机没有频道 ${rec.channel}，已跳过` });
    }
  };

  for (const op of ops.goals) {
    const rec = op.merged;
    if (op.op === 'create') {
      if (!goalSeq.has(rec.uid)) continue;
      const seq = goalSeq.get(rec.uid);
      const room = pickRoom(rooms, rec.room);
      // Root already carried due; fields need the seq.
      sendGoalField(rec, seq, room);
      continue;
    }
    if (!goalSeq.has(rec.uid)) continue;
    const seq = goalSeq.get(rec.uid);
    const room = pickRoom(rooms, rec.room);
    const f = new Set(op.fields);
    if (f.has('text')) send(room, clean({ room, by, kind: 'edit', target: seq, text: rec.text || '', cid: dropCid(rec.uid, 'edit', { seq, text: rec.text }) }), { kind: 'goal', uid: rec.uid, field: 'text' });
    if (f.has('due')) send(room, clean({ room, by, kind: 'due', target: seq, due: rec.due || undefined, cid: dropCid(rec.uid, 'due', { seq, due: rec.due }) }), { kind: 'goal', uid: rec.uid, field: 'due' });
    if (f.has('leads')) send(room, clean({ room, by, kind: 'leads', target: seq, leads: rec.leads || [], cid: dropCid(rec.uid, 'leads', { seq, leads: rec.leads }) }), { kind: 'goal', uid: rec.uid, field: 'leads' });
    if (f.has('labels')) send(room, clean({ room, by, kind: 'labels', target: seq, labels: rec.labels || [], cid: dropCid(rec.uid, 'labels', { seq, labels: rec.labels }) }), { kind: 'goal', uid: rec.uid, field: 'labels' });
    if (f.has('channel')) {
      if (rec.channel && rec.channel !== 'general' && !rooms.includes(rec.channel)) report.warnings.push({ kind: 'goal', uid: rec.uid, action: 'channel', message: `本机没有频道 ${rec.channel}，已跳过` });
      else send(room, clean({ room, by, kind: 'channel', target: seq, channel: rec.channel || undefined, cid: dropCid(rec.uid, 'channel', { seq, channel: rec.channel }) }), { kind: 'goal', uid: rec.uid, field: 'channel' });
    }
    if (f.has('closed') || f.has('canceled') || f.has('reason')) {
      send(room, clean({ room, by, kind: 'resolve', target: seq, on: !!rec.closed, canceled: rec.closed && rec.canceled ? true : undefined, reason: rec.closed && rec.reason ? rec.reason : undefined, cid: dropCid(rec.uid, 'resolve', { seq, on: !!rec.closed, canceled: !!rec.canceled, reason: rec.reason || null }) }), { kind: 'goal', uid: rec.uid, field: 'resolve' });
    }
  }

  // ---- items: field lines -------------------------------------------
  for (const op of ops.items) {
    const rec = op.merged;
    if (!itemSeq.has(rec.uid)) continue;
    const seq = itemSeq.get(rec.uid);
    const room = itemRoom.get(rec.uid) || pickRoom(rooms, rec.room);
    const local = op.local || {};
    const f = op.op === 'create' ? new Set(['owner', 'labels', 'priority', 'due', 'later', 'closed', 'canceled', 'reason', 'collaborators', 'delegate', 'checks', 'relate', 'parent', 'milestone'].filter((k) => {
      const v = rec[k];
      if (k === 'closed') return !!v;
      // canceled / reason only mean something on a closed item: `canceled: false`
      // on a new, open item must not become a resolve drop (the host drops a
      // resolve on an item that is not closed, and the wait then times out).
      if (k === 'canceled' || k === 'reason') return !!rec.closed && !!v;
      if (Array.isArray(v)) return v.length > 0 || (k === 'checks' && v.some(Boolean)) || (k === 'relate' && v.length > 0);
      return v !== null && v !== undefined && v !== '';
    })) : new Set(op.fields);
    if (f.has('text')) {
      send(room, clean({ room, by, kind: 'edit', target: seq, text: rec.text || '', cid: dropCid(rec.uid, 'edit', { seq, text: rec.text }) }), { kind: 'item', uid: rec.uid, field: 'text' });
    }
    const field = (kind, payload) => {
      send(room, clean({ room, by, kind, target: seq, cid: dropCid(rec.uid, kind, { seq, payload }), ...payload }), { kind: 'item', uid: rec.uid, field: kind });
    };
    if (f.has('owner')) {
      if (rec.owner) field('assign', { owner: rec.owner });
      else if (op.op === 'update' && local.owner) field('assign', {}); // clear the owner
    }
    if (f.has('labels')) field('labels', { labels: rec.labels || [] });
    if (f.has('priority')) field('priority', { priority: rec.priority || undefined });
    if (f.has('due')) field('due', { due: rec.due || undefined });
    if (f.has('later')) field('later', { later: rec.later || undefined });
    // A resolve line is only meaningful when the item is (or was, locally) closed:
    // reopening needs on:false, closing needs on:true. Sending on:true for an
    // already-closed item or on:false for an open one is a no-op the host does
    // not log, which would only look like a failed write.
    const needResolve = (!!rec.closed || (op.op === 'update' && !!local.closed)) && (f.has('closed') || f.has('canceled') || f.has('reason'));
    if (needResolve) {
      field('resolve', { on: !!rec.closed, canceled: rec.closed && rec.canceled ? true : undefined, reason: rec.closed && rec.reason ? rec.reason : undefined });
    }
    if (f.has('collaborators')) field('collab', { collaborators: rec.collaborators || [] });
    if (f.has('delegate')) field('delegate', { assistant: rec.delegate ? 'ai-' + String(rec.delegate).replace(/^ai-/, '') : undefined });
    if (f.has('milestone')) {
      const mSeq = rec.milestone ? goalSeq.get(rec.milestone) : null;
      if (rec.milestone && !mSeq) {
        if (op.op === 'create' || local.milestone !== rec.milestone) report.warnings.push({ kind: 'item', uid: rec.uid, action: 'milestone', message: '关联的目标还没在本机建立，已跳过' });
      } else field('milestone', { milestone: mSeq || undefined });
    }
    if (f.has('parent')) {
      const pSeq = rec.parent ? itemSeq.get(rec.parent) : null;
      if (rec.parent && !pSeq) report.warnings.push({ kind: 'item', uid: rec.uid, action: 'parent', message: '上级事项还没在本机建立，已跳过' });
      else field('parent', { parent: pSeq || undefined });
    }
    if (f.has('checks')) {
      const want = rec.checks || [];
      const had = local.checks || [];
      const n = Math.max(want.length, op.op === 'create' ? 0 : had.length);
      for (let i = 0; i < n; i++) {
        const w = !!want[i];
        const h = !!had[i];
        if (w !== h) field('check', { index: i, on: w });
      }
    }
    if (f.has('relate')) {
      const want = rec.relate || [];
      const had = op.op === 'create' ? [] : local.relate || [];
      const key = (r) => r.to + '#' + r.rel;
      const wantKeys = new Set(want.map(key));
      const hadKeys = new Set(had.map(key));
      const hadTos = new Set(had.map((r) => r.to));
      for (const r of want) {
        if (hadKeys.has(key(r))) continue;
        if (hadTos.has(r.to)) {
          // rel changed for the same target: undo then set
          const toSeq = itemSeq.get(r.to);
          if (toSeq) field('relate', { to: toSeq, rel: undefined });
        }
        const toSeq = itemSeq.get(r.to);
        if (toSeq) field('relate', { to: toSeq, rel: r.rel });
        else report.warnings.push({ kind: 'item', uid: rec.uid, action: 'relate', message: '关联的事项还没在本机建立，已跳过' });
      }
      for (const r of had) {
        if (wantKeys.has(key(r))) continue;
        const toSeq = itemSeq.get(r.to);
        if (toSeq) field('relate', { to: toSeq, rel: undefined });
      }
      void hadKeys;
    }
  }

  // ---- wait for the field drops --------------------------------------
  if (pending.length) {
    const byRoom = new Map();
    for (const p of pending) {
      if (!byRoom.has(p.room)) byRoom.set(p.room, []);
      byRoom.get(p.room).push(p);
    }
    for (const [room, drops] of byRoom) {
      const res = await waitForDrops(ctx.chatDir, room, drops, { timeoutMs: ctx.waitMs ?? 15000 });
      for (const d of drops) {
        if (res.found.has(d.cid)) report.applied.push({ ...d.what, action: 'field-written' });
        else {
          const why = (res.refused.find((r) => r.cid === d.cid) || {}).reason;
          report.warnings.push({ ...d.what, action: 'field-write', message: why || 'Mira 未在限定时间内写入（host 没在运行？）' });
        }
      }
    }
  }
  return report;
}

export async function applyOps(ops, ctx) {
  const assistants = applyAssistants(ops.assistants || [], ctx);
  const rest = await applyItemsAndGoals({ goals: ops.goals || [], items: ops.items || [] }, ctx);
  const warnings = [...assistants.warnings, ...rest.warnings];
  return {
    assistants,
    goals: { applied: rest.applied.filter((a) => a.kind === 'goal'), warnings: warnings.filter((w) => w.kind === 'goal') },
    items: { applied: rest.applied.filter((a) => a.kind === 'item'), warnings: warnings.filter((w) => w.kind === 'item') },
    applied: [...assistants.applied, ...rest.applied],
    warnings,
  };
}
