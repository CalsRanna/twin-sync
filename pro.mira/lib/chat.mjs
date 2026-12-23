// Reading and writing this machine's Mira chat data (~/.mirasim/chat).
//
// Reads are plain files (README.md of the chat directory documents every field).
// Writes go through the chat spool (spool/tmp -> spool/new) or the official
// `mirasim-chat` CLI — never by appending to a room log directly.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { toMs } from './util.mjs';

const ITEM_FIELD_KINDS = new Set([
  'assign', 'labels', 'priority', 'milestone', 'due', 'later', 'resolve', 'collab',
  'relate', 'check', 'delegate', 'parent', 'edit', 'retract', 'purge', 'purged', 'leads', 'channel',
]);

export function listRooms(chatDir) {
  const dir = path.join(chatDir, 'rooms');
  let out = [];
  try {
    out = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
  return out.sort();
}

export function hasRoom(chatDir, room) {
  return listRooms(chatDir).includes(room);
}

// Every complete log line of one room, in seq order. A trailing fragment
// (a line still being written) or an unparsable line is skipped.
export function readRoomLines(chatDir, room) {
  const dir = path.join(chatDir, 'rooms', room, 'log');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort();
  } catch {
    return [];
  }
  const bySeq = new Map();
  for (const f of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (!o || typeof o !== 'object' || typeof o.seq !== 'number') continue;
      if (!bySeq.has(o.seq)) bySeq.set(o.seq, o); // first line with a seq wins
    }
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function readUsers(chatDir) {
  const dir = path.join(chatDir, 'users');
  const users = {};
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return users;
  }
  for (const uid of names) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(dir, uid, 'profile.json'), 'utf8'));
      users[uid] = { uid, name: p.name || '', kind: p.kind || 'human', via: p.via };
    } catch {
      /* a user without a readable profile */
    }
  }
  return users;
}

// The signed-in account this computer uses (setting.json auth.userId).
export function readSelfUid(chatDir) {
  const settingFile = path.join(path.dirname(chatDir), 'setting.json');
  try {
    const s = JSON.parse(fs.readFileSync(settingFile, 'utf8'));
    if (s && s.auth && typeof s.auth.userId === 'string' && s.auth.userId) return s.auth.userId;
  } catch {
    /* fall through */
  }
  const users = readUsers(chatDir);
  const humans = Object.values(users).filter((u) => u.kind === 'human');
  const account = humans.find((u) => u.uid.startsWith('usr_'));
  if (account) return account.uid;
  if (humans.length) return humans[0].uid;
  return '';
}

// The owner id the `mirasim-chat` CLI falls back to when it cannot read the
// signed-in account: "local-" + this computer's user name. A plugin's MCP
// server is a separate process with no copy of the app's master key, so the
// CLI refuses the account uid (`forbidden`) but accepts this one.
export function localOwnerUid() {
  let name = 'user';
  try {
    name = os.userInfo().username || name;
  } catch {
    /* keep the default */
  }
  return 'local-' + name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60);
}

function normAssistant(a) {
  const list = (v) => (Array.isArray(v) && v.length ? [...v] : null);
  return {
    id: a.id,
    name: a.name ?? null,
    agent: a.agent ?? null,
    model: a.model || null,
    effort: a.effort || null,
    skills: list(a.skills),
    mcp: list(a.mcp),
    job: typeof a.job === 'string' && a.job ? a.job : null,
    deleted: false,
    updatedAt: a.updatedAt ?? null,
  };
}

export function readAssistants(chatDir) {
  const file = path.join(chatDir, 'assistants.json');
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
  const out = {};
  for (const a of Array.isArray(raw.assistants) ? raw.assistants : []) {
    if (a && typeof a.id === 'string') out[a.id] = normAssistant(a);
  }
  return out;
}

function firstLine(text) {
  return String(text || '').split('\n')[0];
}

// Fold one room's log into item and goal records.
function foldRoom(room, lines) {
  const roots = new Map(); // seq -> state
  const byUid = { item: new Map(), goal: new Map() };
  for (const line of lines) {
    if (line.kind !== 'message' || line.thread) continue;
    const card = line.card;
    if (!card || (card.type !== 'item' && card.type !== 'milestone')) continue;
    const kind = card.type === 'item' ? 'item' : 'goal';
    const uid = typeof line.cid === 'string' && line.cid ? line.cid : `local:${room}:${line.seq}`;
    const state = {
      uid,
      seq: line.seq,
      kind,
      room,
      text: typeof line.text === 'string' ? line.text : '',
      createdAt: line.ts,
      updatedAt: line.ts,
      retracted: false,
      purged: false,
      no: kind === 'item' ? card.no ?? null : null,
      owner: card.owner ?? null,
      labels: Array.isArray(card.labels) ? [...card.labels] : [],
      priority: card.priority ?? null,
      due: card.due ?? null,
      later: card.later ?? null,
      closed: false,
      canceled: false,
      reason: null,
      collaborators: [],
      delegate: null,
      checks: [],
      relate: new Map(), // toSeq -> rel
      parentSeq: card.parent ?? null,
      milestoneSeq: card.milestone ?? null,
      leads: [],
      channel: null,
    };
    roots.set(line.seq, state);
    byUid[kind].set(uid, state);
  }

  for (const line of lines) {
    if (!line.kind || line.kind === 'message' || line.kind === 'room') continue;
    const target = line.target;
    if (typeof target !== 'number') continue;
    const rec = roots.get(target);
    if (!rec) continue;
    const ts = line.ts;
    switch (line.kind) {
      case 'edit':
        if (typeof line.text === 'string') rec.text = line.text;
        rec.updatedAt = ts;
        break;
      case 'retract':
        rec.retracted = true;
        break;
      case 'purge':
        rec.purged = true;
        break;
      case 'purged':
        break;
      default:
        if (!ITEM_FIELD_KINDS.has(line.kind)) break;
        applyField(rec, line);
        rec.updatedAt = ts;
    }
  }

  const items = {};
  const goals = {};
  const meta = { items: {}, goals: {} };
  for (const rec of roots.values()) {
    if (rec.retracted || rec.purged) continue;
    if (rec.kind === 'item') {
      meta.items[rec.uid] = { room: rec.room, seq: rec.seq, no: rec.no };
      const relate = [];
      for (const [toSeq, rel] of rec.relate.entries()) {
        const t = roots.get(toSeq);
        if (t && t.kind === 'item') relate.push({ rel, to: t.uid });
      }
      relate.sort((a, b) => (a.to + a.rel).localeCompare(b.to + b.rel));
      const parentRec = rec.parentSeq != null ? roots.get(rec.parentSeq) : null;
      const msRec = rec.milestoneSeq != null ? roots.get(rec.milestoneSeq) : null;
      const helper = (v) => (v === '' ? null : v);
      items[rec.uid] = {
        uid: rec.uid,
        kind: 'item',
        room: rec.room,
        text: rec.text,
        owner: helper(rec.owner),
        labels: rec.labels,
        priority: helper(rec.priority),
        due: helper(rec.due),
        later: helper(rec.later),
        closed: !!rec.closed,
        canceled: !!rec.canceled,
        reason: helper(rec.reason),
        collaborators: rec.collaborators,
        delegate: rec.delegate ? String(rec.delegate).replace(/^ai-/, '') : null,
        checks: rec.checks.map((c) => !!c),
        relate,
        parent: parentRec ? parentRec.uid : null,
        milestone: msRec ? msRec.uid : null,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      };
    } else {
      meta.goals[rec.uid] = { room: rec.room, seq: rec.seq };
      const helper = (v) => (v === '' ? null : v);
      goals[rec.uid] = {
        uid: rec.uid,
        kind: 'goal',
        room: rec.room,
        text: rec.text,
        due: helper(rec.due),
        leads: rec.leads,
        channel: helper(rec.channel),
        closed: !!rec.closed,
        canceled: !!rec.canceled,
        reason: helper(rec.reason),
        labels: rec.labels,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      };
    }
  }
  return { items, goals, meta };
}

function applyField(rec, line) {
  switch (line.kind) {
    case 'assign':
      rec.owner = line.owner ?? null;
      break;
    case 'labels':
      rec.labels = Array.isArray(line.labels) ? [...line.labels] : [];
      break;
    case 'priority':
      rec.priority = line.priority ?? null;
      break;
    case 'milestone':
      if (rec.kind === 'item') rec.milestoneSeq = line.milestone ?? null;
      break;
    case 'due':
      rec.due = line.due ?? null;
      break;
    case 'later':
      if (rec.kind === 'item') rec.later = line.later ?? null;
      break;
    case 'leads':
      if (rec.kind === 'goal') rec.leads = Array.isArray(line.leads) ? [...line.leads] : [];
      break;
    case 'channel':
      if (rec.kind === 'goal') rec.channel = line.channel ?? null;
      break;
    case 'resolve':
      if (line.on === true) {
        rec.closed = true;
        rec.canceled = !!line.canceled;
        rec.reason = line.reason ?? null;
      } else {
        rec.closed = false;
        rec.canceled = false;
        rec.reason = null;
      }
      break;
    case 'collab':
      if (rec.kind === 'item') rec.collaborators = Array.isArray(line.collaborators) ? [...line.collaborators] : [];
      break;
    case 'delegate':
      if (rec.kind === 'item') rec.delegate = line.assistant ?? null;
      break;
    case 'check':
      if (rec.kind === 'item' && Number.isInteger(line.index) && line.index >= 0) {
        while (rec.checks.length <= line.index) rec.checks.push(false);
        rec.checks[line.index] = !!line.on;
      }
      break;
    case 'relate':
      if (rec.kind === 'item' && typeof line.to === 'number') {
        if (line.rel) rec.relate.set(line.to, line.rel);
        else rec.relate.delete(line.to);
      }
      break;
    case 'parent':
      if (rec.kind === 'item') rec.parentSeq = line.parent ?? null;
      break;
    default:
      break;
  }
}

// Everything this machine holds of the three kinds.
export function extractData(chatDir) {
  const rooms = listRooms(chatDir);
  const allItems = {};
  const allGoals = {};
  const meta = { items: {}, goals: {} };
  for (const room of rooms) {
    const lines = readRoomLines(chatDir, room);
    if (!lines.length) continue;
    const res = foldRoom(room, lines);
    Object.assign(allItems, res.items);
    Object.assign(allGoals, res.goals);
    Object.assign(meta.items, res.meta.items);
    Object.assign(meta.goals, res.meta.goals);
  }
  return {
    assistants: readAssistants(chatDir),
    items: allItems,
    goals: allGoals,
    meta,
    rooms,
    users: readUsers(chatDir),
    selfUid: readSelfUid(chatDir),
  };
}

// ---- writing -----------------------------------------------------------

let dropCounter = 0;

function nextDropId() {
  dropCounter = (dropCounter + 1) % 1000000;
  const ms = String(Date.now()).padStart(14, '0');
  const seq = String(dropCounter).padStart(6, '0');
  return `${ms}-${process.pid}-${seq}`;
}

// Drop one JSON object into the chat spool (atomic rename into spool/new).
// Returns the spool id; a refusal by the host later lands in spool/bad/<id>.err.
export function spoolDrop(chatDir, drop) {
  const tmpDir = path.join(chatDir, 'spool', 'tmp');
  const newDir = path.join(chatDir, 'spool', 'new');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(newDir, { recursive: true });
  const id = nextDropId();
  const tmp = path.join(tmpDir, `${id}.json`);
  fs.writeFileSync(tmp, JSON.stringify(drop) + '\n');
  fs.renameSync(tmp, path.join(newDir, `${id}.json`));
  return id;
}

export function badDropReason(chatDir, dropId) {
  try {
    return fs.readFileSync(path.join(chatDir, 'spool', 'bad', `${dropId}.err`), 'utf8').trim();
  } catch {
    return null;
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Wait until the host has appended lines carrying the given cids (or the drops
// are refused). Returns { found: Map(cid -> line), refused: [{cid, reason}], missing: [cid] }.
export async function waitForDrops(chatDir, room, drops, { timeoutMs = 15000, pollMs = 200 } = {}) {
  const wanted = new Map(); // cid -> dropId
  for (const d of drops) wanted.set(d.cid, d.dropId);
  const found = new Map();
  const refused = [];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lines = readRoomLines(chatDir, room);
    for (const line of lines) {
      if (line.cid && wanted.has(line.cid) && !found.has(line.cid)) found.set(line.cid, line);
    }
    for (const [cid, dropId] of wanted) {
      if (found.has(cid)) {
        wanted.delete(cid);
        continue;
      }
      const why = badDropReason(chatDir, dropId);
      if (why) {
        refused.push({ cid, reason: why });
        wanted.delete(cid);
      }
    }
    const missing = [...wanted.keys()];
    if (!missing.length || Date.now() >= deadline) return { found, refused, missing };
    await sleep(pollMs);
  }
}

// Run the official `mirasim-chat` CLI (used for assistants add/set/remove,
// which writes assistants.json the same way the app does).
export function runChatCli(chatDir, args, { timeoutMs = 20000 } = {}) {
  const launcher = path.join(chatDir, 'bin', 'mirasim-chat');
  const env = { ...process.env };
  // Never let an agent session's identity leak into a command that acts as the
  // signed-in owner of this computer.
  for (const k of ['MIRASIM_SESSION_KEY', 'MIRASIM_CHAT_TOOL']) delete env[k];
  try {
    const out = execFileSync(launcher, args, { encoding: 'utf8', timeout: timeoutMs, env, maxBuffer: 8 * 1024 * 1024 });
    return { ok: true, out };
  } catch (err) {
    return { ok: false, out: (err.stdout || '') + (err.stderr || ''), message: err.message };
  }
}

export function assistantCliArgs(verb, id, rec, chatDir, selfUid, changed) {
  const args = ['assistants', verb];
  if (verb !== 'list') args.push(String(id).replace(/^ai-/, ''));
  if (verb === 'add' || verb === 'set') {
    const keys = changed ? new Set(changed) : null;
    const wants = (k) => !keys || keys.has(k);
    for (const k of ['name', 'agent']) {
      if (wants(k) && rec[k] !== null && rec[k] !== undefined && rec[k] !== '') args.push(`--${k}`, String(rec[k]));
    }
    for (const k of ['model', 'effort']) {
      if (!wants(k)) continue;
      if (verb === 'add') {
        if (rec[k]) args.push(`--${k}`, String(rec[k]));
      } else {
        args.push(`--${k}`, rec[k] === null || rec[k] === undefined ? '' : String(rec[k]));
      }
    }
    if (wants('job')) {
      if (verb === 'set' || rec.job) args.push('--job', rec.job === null || rec.job === undefined ? '' : String(rec.job));
    }
    if (wants('skills')) {
      if (Array.isArray(rec.skills) && rec.skills.length) for (const s of rec.skills) args.push('--skill', String(s));
      else if (verb === 'set') args.push('--no-skills');
    }
    if (wants('mcp')) {
      if (Array.isArray(rec.mcp) && rec.mcp.length) for (const m of rec.mcp) args.push('--mcp', String(m));
      else if (verb === 'set') args.push('--no-mcp');
    }
  }
  if (chatDir) args.push('--dir', chatDir);
  if (selfUid) args.push('--as', selfUid);
  args.push('--json');
  return args;
}

export { firstLine, toMs };
