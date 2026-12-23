// Per-collection sync: push / pull can name a subset of
// assistants | goals | items; the other collections are left untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  tmpDir, makeChatDir, appendLine, startFakeHost, fakeAssistantCli, makeBareRepo, writeDataConfig, SELF,
} from './helpers.mjs';
import { extractData } from '../pro.mira/lib/chat.mjs';
import { pullFromRepo, pushToRepo, normalizeCollections } from '../pro.mira/lib/sync.mjs';
import { readRepoState, refreshClone } from '../pro.mira/lib/git.mjs';

function machine(name, remote) {
  const base = tmpDir('twin-sync-col-' + name + '-');
  const chatDir = makeChatDir(base);
  const dataDir = path.join(base, 'data');
  writeDataConfig(dataDir, { remote, branch: 'main', machineId: name, chatDir });
  const host = startFakeHost(chatDir);
  return { name, base, chatDir, dataDir, host, runCli: fakeAssistantCli(chatDir) };
}

function as(m, fn) {
  const old = process.env.TWIN_SYNC_DATA;
  process.env.TWIN_SYNC_DATA = m.dataDir;
  const restore = () => {
    if (old === undefined) delete process.env.TWIN_SYNC_DATA;
    else process.env.TWIN_SYNC_DATA = old;
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (e) {
    restore();
    throw e;
  }
}

const pull = (m, collections) => as(m, () => pullFromRepo({ waitMs: 4000, runCli: m.runCli, ...(collections ? { collections } : {}) }));
const push = (m, collections) => as(m, () => pushToRepo(collections ? { collections } : {}));

function repoState(m) {
  const cfg = JSON.parse(fs.readFileSync(path.join(m.dataDir, 'config.json'), 'utf8'));
  refreshClone({ remote: cfg.remote, branch: 'main', dir: path.join(m.dataDir, 'repo') });
  return readRepoState(path.join(m.dataDir, 'repo'));
}

function seedA(m) {
  const asf = path.join(m.chatDir, 'assistants.json');
  const doc = JSON.parse(fs.readFileSync(asf, 'utf8'));
  doc.assistants = [
    { id: 'dev', name: '小狐', agent: 'claude', job: '写代码', createdBy: SELF, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'matrix', name: '协调者', agent: 'claude', job: '协调', createdBy: 'host', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
  ];
  fs.writeFileSync(asf, JSON.stringify(doc, null, 2));
  const g = appendLine(m.chatDir, 'items', { kind: 'message', by: 'ai-dev', cid: 'goal-a', text: '目标甲\n\n完成条件', card: { type: 'milestone' } });
  appendLine(m.chatDir, 'items', { kind: 'leads', by: SELF, target: g.seq, leads: [SELF], cid: 'gl-1' });
  appendLine(m.chatDir, 'items', { kind: 'message', by: 'ai-dev', cid: 'item-a1', text: '事项一', card: { type: 'item', quiet: true, no: 1 } });
  appendLine(m.chatDir, 'items', { kind: 'message', by: 'ai-dev', cid: 'item-a2', text: '事项二', card: { type: 'item', quiet: true, no: 2 } });
}

test('normalizeCollections accepts a subset, empty means all, and rejects unknown names', () => {
  assert.deepEqual(normalizeCollections(undefined), ['assistants', 'goals', 'items']);
  assert.deepEqual(normalizeCollections(['items']), ['items']);
  assert.deepEqual(normalizeCollections('goals,assistants'), ['assistants', 'goals']);
  assert.throws(() => normalizeCollections(['nope']), /未知的分类/);
  assert.throws(() => normalizeCollections([]), /没有指定/);
});

test('push with collections only replaces those collections in the repository', async () => {
  const root = tmpDir('twin-sync-col-e2e-');
  const remote = makeBareRepo(root);
  const A = machine('mac-a', remote);
  try {
    seedA(A);
    assert.equal((await push(A)).ok, true);

    // A changes one thing in each collection.
    const asf = path.join(A.chatDir, 'assistants.json');
    const doc = JSON.parse(fs.readFileSync(asf, 'utf8'));
    doc.assistants.push({ id: 'newbie', name: '新人', agent: 'claude', job: '帮忙', createdBy: SELF, createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' });
    fs.writeFileSync(asf, JSON.stringify(doc, null, 2));
    appendLine(A.chatDir, 'items', { kind: 'message', by: SELF, cid: 'item-a3', text: '事项三', card: { type: 'item', quiet: true, no: 3 } });
    appendLine(A.chatDir, 'items', { kind: 'message', by: SELF, cid: 'goal-a2', text: '目标乙\n\n条件', card: { type: 'milestone' } });

    const r = await push(A, ['assistants']);
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.collections, ['assistants']);
    assert.deepEqual(r.uploaded, { assistants: 3, goals: 1, items: 2 });
    const st = repoState(A);
    assert.equal(st.assistants.newbie.name, '新人');
    assert.deepEqual(Object.keys(st.goals), ['goal-a']); // goals not uploaded
    assert.deepEqual(Object.keys(st.items).sort(), ['item-a1', 'item-a2']); // items not uploaded
    assert.equal(st.machine, 'mac-a');
  } finally {
    A.host.stop();
  }
});

test('pull with collections writes only those collections into this computer', async () => {
  const root = tmpDir('twin-sync-col-e2e-');
  const remote = makeBareRepo(root);
  const A = machine('mac-a', remote);
  const B = machine('mac-b', remote);
  try {
    seedA(A);
    assert.equal((await push(A)).ok, true);

    // B first pulls only items: goals and assistants stay absent on B.
    const r1 = await pull(B, ['items']);
    assert.equal(r1.ok, true, r1.error);
    assert.deepEqual(r1.collections, ['items']);
    let b = extractData(B.chatDir);
    assert.deepEqual(Object.keys(b.items).sort(), ['item-a1', 'item-a2']);
    assert.deepEqual(Object.keys(b.goals), []);
    assert.deepEqual(Object.keys(b.assistants), []);

    // Then only goals.
    const r2 = await pull(B, ['goals']);
    assert.equal(r2.ok, true, r2.error);
    b = extractData(B.chatDir);
    assert.deepEqual(Object.keys(b.goals), ['goal-a']);
    assert.deepEqual(Object.keys(b.assistants), []);

    // Finally assistants; built-in matrix in the repo is created, dev too.
    const r3 = await pull(B, ['assistants']);
    assert.equal(r3.ok, true, r3.error);
    b = extractData(B.chatDir);
    assert.ok(b.assistants.dev);
    assert.ok(b.assistants.matrix);
  } finally {
    A.host.stop();
    B.host.stop();
  }
});

test('an unknown collection fails the report without touching anything', async () => {
  const root = tmpDir('twin-sync-col-bad-');
  const remote = makeBareRepo(root);
  const A = machine('mac-a', remote);
  try {
    seedA(A);
    assert.equal((await push(A)).ok, true);
    const r = await pull(A, ['nope']);
    assert.equal(r.ok, false);
    assert.match(r.error, /未知的分类/);
  } finally {
    A.host.stop();
  }
});
