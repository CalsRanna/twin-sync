// Test helpers: a miniature chat directory and a fake Mira host that consumes
// spool drops the way the real host does (numbers them, appends log lines,
// assigns item numbers, refuses bad drops).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const SELF = 'usr_test_me';

export function tmpDir(prefix = 'twin-sync-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function makeChatDir(base, { rooms = ['general', 'items'] } = {}) {
  const dir = path.join(base, 'chat');
  fs.mkdirSync(path.join(dir, 'users', SELF), { recursive: true });
  fs.writeFileSync(path.join(dir, 'users', SELF, 'profile.json'), JSON.stringify({ uid: SELF, name: 'Tester', kind: 'human' }));
  fs.writeFileSync(path.join(dir, 'chat.json'), JSON.stringify({ format: 'mirasim.chat.v1', createdAt: '2026-01-01T00:00:00+08:00' }));
  fs.writeFileSync(path.join(dir, 'assistants.json'), JSON.stringify({ format: 'mirasim.chat.assistants.v1', updatedAt: '2026-01-01T00:00:00+08:00', assistants: [], seeded: [] }, null, 2));
  for (const room of rooms) {
    const logDir = path.join(dir, 'rooms', room, 'log');
    fs.mkdirSync(logDir, { recursive: true });
    const line = { v: 1, seq: 1, ts: '2026-01-01T00:00:00+08:00', by: 'host', kind: 'room', roomKind: room === 'general' ? 'general' : 'items', cid: 'room-' + room };
    fs.writeFileSync(path.join(logDir, '00000001.jsonl'), JSON.stringify(line) + '\n');
  }
  fs.writeFileSync(path.join(dir, 'sequencer.lock'), JSON.stringify({ pid: process.pid, instance: 'test', startedAt: new Date().toISOString(), host: os.hostname() }));
  return dir;
}

export function readLines(chatDir, room) {
  const dir = path.join(chatDir, 'rooms', room, 'log');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort();
  const out = [];
  for (const f of files) {
    for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try {
        out.push(JSON.parse(l));
      } catch {
        /* ignore */
      }
    }
  }
  return out.sort((a, b) => a.seq - b.seq);
}

export function lastSeq(chatDir, room) {
  const lines = readLines(chatDir, room);
  return lines.length ? lines[lines.length - 1].seq : 0;
}

function nextItemNo(chatDir) {
  let max = 0;
  for (const room of fs.readdirSync(path.join(chatDir, 'rooms'))) {
    for (const l of readLines(chatDir, room)) {
      if (l.card && l.card.type === 'item' && typeof l.card.no === 'number') max = Math.max(max, l.card.no);
    }
  }
  return max + 1;
}

export function appendLine(chatDir, room, line) {
  const seq = lastSeq(chatDir, room) + 1;
  const full = { v: 1, seq, ts: new Date().toISOString(), by: SELF, ...line };
  const dir = path.join(chatDir, 'rooms', room, 'log');
  fs.appendFileSync(path.join(dir, '00000001.jsonl'), JSON.stringify(full) + '\n');
  return full;
}

// A fake Mira host: consumes spool/new drops every 40 ms.
export function startFakeHost(chatDir) {
  const newDir = path.join(chatDir, 'spool', 'new');
  const badDir = path.join(chatDir, 'spool', 'bad');
  let timer = null;
  function consume() {
    let files = [];
    try {
      files = fs.readdirSync(newDir).filter((f) => f.endsWith('.json')).sort();
    } catch {
      return;
    }
    for (const f of files) {
      const full = path.join(newDir, f);
      let drop;
      try {
        drop = JSON.parse(fs.readFileSync(full, 'utf8'));
      } catch {
        continue;
      }
      const dropId = f.replace(/\.json$/, '');
      const roomDir = path.join(chatDir, 'rooms', drop.room || '');
      if (!drop.room || !fs.existsSync(roomDir)) {
        fs.mkdirSync(badDir, { recursive: true });
        fs.writeFileSync(path.join(badDir, dropId + '.err'), 'unknown room');
        fs.unlinkSync(full);
        continue;
      }
      const kind = drop.kind || 'message';
      const line = { v: 1, seq: lastSeq(chatDir, drop.room) + 1, ts: new Date().toISOString(), by: drop.by || SELF, kind };
      for (const [k, v] of Object.entries(drop)) {
        if (['room', 'kind', 'v'].includes(k)) continue;
        line[k] = v;
      }
      if (kind === 'message' && line.card && line.card.type === 'item' && line.card.no === undefined) {
        line.card = { ...line.card, no: nextItemNo(chatDir) };
      }
      fs.appendFileSync(path.join(roomDir, 'log', '00000001.jsonl'), JSON.stringify(line) + '\n');
      fs.unlinkSync(full);
    }
  }
  timer = setInterval(consume, 40);
  return {
    consume,
    stop() {
      clearInterval(timer);
    },
  };
}

// A stand-in for `mirasim-chat assistants add|set|remove` that edits
// assistants.json the same way (used in tests, where the real CLI refuses a
// temp chat directory).
export function fakeAssistantCli(chatDir) {
  return (dir, args) => {
    const file = path.join(dir, 'assistants.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const verb = args[1];
    const id = args[2];
    const flag = (name) => {
      const i = args.indexOf('--' + name);
      return i >= 0 ? args[i + 1] : undefined;
    };
    const all = (name) => {
      const out = [];
      args.forEach((a, i) => {
        if (a === '--' + name) out.push(args[i + 1]);
      });
      return out;
    };
    const now = new Date().toISOString();
    if (verb === 'remove') {
      doc.assistants = doc.assistants.filter((a) => a.id !== id);
    } else {
      let cur = doc.assistants.find((a) => a.id === id);
      if (!cur) {
        cur = { id, createdBy: SELF, createdAt: now };
        doc.assistants.push(cur);
      }
      const base = verb === 'add' ? {} : { ...cur };
      for (const k of ['name', 'agent', 'model', 'effort', 'job', 'workdir']) {
        const v = flag(k);
        if (v !== undefined) {
          if (v === '') delete base[k];
          else base[k] = v;
        }
      }
      if (args.includes('--no-skills')) base.skills = [];
      if (all('skill').length) base.skills = all('skill');
      if (args.includes('--no-mcp')) base.mcp = [];
      if (all('mcp').length) base.mcp = all('mcp');
      Object.assign(cur, base, { updatedAt: now });
    }
    doc.updatedAt = now;
    fs.writeFileSync(file, JSON.stringify(doc, null, 2));
    return { ok: true, out: '{"ok":true}' };
  };
}

export function makeBareRepo(dir) {
  const repo = path.join(dir, 'remote.git');
  execFileSync('git', ['init', '--bare', '--initial-branch=main', repo], { stdio: 'ignore' });
  return repo;
}

export function writeDataConfig(dataDir, cfg) {
  fs.mkdirSync(dataDir, { recursive: true });
  const full = { branch: 'main', ...cfg };
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(full, null, 2));
}
