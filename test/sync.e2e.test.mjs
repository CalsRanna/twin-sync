// End-to-end: the shared bare git repository is the single source of truth.
// Computer -> repository is `push`; repository -> computer is `pull`.
// Each simulated machine has its own chat directory and fake host consuming
// spool drops.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  tmpDir, makeChatDir, appendLine, startFakeHost, fakeAssistantCli, makeBareRepo, writeDataConfig, SELF,
} from './helpers.mjs';
import { extractData } from '../pro.mira/lib/chat.mjs';
import { pullFromRepo, pushToRepo, status } from '../pro.mira/lib/sync.mjs';
import { readRepoState, refreshClone } from '../pro.mira/lib/git.mjs';

function machine(name, remote) {
  const base = tmpDir('twin-sync-' + name + '-');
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

const pull = (m) => as(m, () => pullFromRepo({ waitMs: 4000, runCli: m.runCli }));
const push = (m) => as(m, () => pushToRepo());
const st = (m) => as(m, () => status());

function repoState(m) {
  const res = as(m, () => {
    refreshClone({ remote: JSON.parse(fs.readFileSync(path.join(m.dataDir, 'config.json'), 'utf8')).remote, branch: 'main', dir: path.join(m.dataDir, 'repo') });
    return readRepoState(path.join(m.dataDir, 'repo'));
  });
  return res;
}

function seedMachineA(m) {
  const asf = path.join(m.chatDir, 'assistants.json');
  const doc = JSON.parse(fs.readFileSync(asf, 'utf8'));
  doc.assistants = [
    { id: 'dev', name: '小狐', agent: 'claude', model: 'claude-opus-5-6', effort: 'high', skills: ['review-code'], workdir: '/Users/a/Code/foxy', job: '写代码', createdBy: SELF, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'matrix', name: '协调者', agent: 'claude', job: '协调', createdBy: 'host', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
  ];
  fs.writeFileSync(asf, JSON.stringify(doc, null, 2));

  const g = appendLine(m.chatDir, 'items', { kind: 'message', by: 'ai-dev', cid: 'goal-a', text: '目标甲\n\n完成条件', card: { type: 'milestone' } });
  appendLine(m.chatDir, 'items', { kind: 'leads', by: SELF, target: g.seq, leads: [SELF], cid: 'gl-1' });
  appendLine(m.chatDir, 'items', { kind: 'labels', by: SELF, target: g.seq, labels: ['P0'], cid: 'gl-2' });
  const i1 = appendLine(m.chatDir, 'items', { kind: 'message', by: 'ai-dev', cid: 'item-a1', text: '事项一\n说明一', card: { type: 'item', quiet: true, owner: SELF, no: 1 } });
  const i2 = appendLine(m.chatDir, 'items', { kind: 'message', by: 'ai-dev', cid: 'item-a2', text: '事项二', card: { type: 'item', quiet: true, no: 2 } });
  appendLine(m.chatDir, 'items', { kind: 'milestone', by: SELF, target: i1.seq, milestone: g.seq, cid: 'ml-1' });
  appendLine(m.chatDir, 'items', { kind: 'labels', by: SELF, target: i1.seq, labels: ['功能', 'UI'], cid: 'lb-1' });
  appendLine(m.chatDir, 'items', { kind: 'priority', by: SELF, target: i1.seq, priority: 'high', cid: 'pr-1' });
  appendLine(m.chatDir, 'items', { kind: 'later', by: SELF, target: i2.seq, later: '2026-06-01', cid: 'lt-1' });
  appendLine(m.chatDir, 'items', { kind: 'check', by: SELF, target: i2.seq, index: 0, on: true, cid: 'ck-1' });
  return { g, i1, i2 };
}

test('computer -> repository -> computer: upload, pull, edit, upload, pull', async () => {
  const root = tmpDir('twin-sync-e2e-');
  const remote = makeBareRepo(root);
  const A = machine('mac-a', remote);
  const B = machine('mac-b', remote);
  try {
    seedMachineA(A);

    // Nothing in the repository yet.
    let sa = await st(A);
    assert.equal(sa.error, null);
    assert.equal(sa.repo.exists, false);
    assert.equal(sa.local.assistants, 2);
    assert.equal(sa.local.goals, 1);
    assert.equal(sa.local.items, 2);

    // A uploads: its data becomes the repository's canonical state.
    const ra = await push(A);
    assert.equal(ra.ok, true, ra.error);
    assert.deepEqual(ra.uploaded, { assistants: 2, goals: 1, items: 2 });
    const repo1 = repoState(A);
    assert.equal(repo1.machine, 'mac-a');
    assert.equal(Object.keys(repo1.goals).length, 1);
    assert.equal(Object.keys(repo1.items).length, 2);
    sa = await st(A);
    assert.equal(sa.pending.toRepo + sa.pending.toLocal, 0);
    assert.equal(sa.repo.exists, true);
    assert.equal(sa.repo.updatedBy, 'mac-a');

    // B pulls: the repository state is written into B's Mira data.
    const rb = await pull(B);
    assert.equal(rb.ok, true, rb.error);
    assert.deepEqual(rb.summary, { created: 5, updated: 0, removed: 0 });
    const bData = extractData(B.chatDir);
    assert.equal(Object.keys(bData.assistants).length, 2);
    assert.equal(bData.assistants.dev.job, '写代码');
    assert.deepEqual(bData.assistants.dev.skills, ['review-code']);
    // workdir is per computer: not stored in the repository and not written to B.
    assert.equal('workdir' in repo1.assistants.dev, false);
    assert.equal(bData.assistants.dev.workdir, undefined);
    const bGoal = bData.goals['goal-a'];
    assert.equal(bGoal.text, '目标甲\n\n完成条件');
    assert.deepEqual(bGoal.leads, [SELF]);
    assert.deepEqual(bGoal.labels, ['P0']);
    assert.equal(bGoal.room, 'items');
    assert.equal(bData.items['item-a1'].text, '事项一\n说明一');
    assert.deepEqual(bData.items['item-a1'].labels, ['功能', 'UI']);
    assert.equal(bData.items['item-a1'].priority, 'high');
    assert.equal(bData.items['item-a1'].owner, SELF);
    assert.equal(bData.items['item-a1'].milestone, 'goal-a');
    assert.equal(bData.items['item-a2'].later, '2026-06-01');
    assert.deepEqual(bData.items['item-a2'].checks, [true]);
    assert.ok(bData.meta.items['item-a1'].no > 0);
    const sb = await st(B);
    assert.equal(sb.pending.toRepo + sb.pending.toLocal, 0);

    // B edits locally: edits, a new item, closes the goal, changes an
    // assistant, removes one assistant and adds another.
    const bi = appendLine(B.chatDir, 'items', { kind: 'message', by: SELF, cid: 'item-b1', text: 'B 新增事项', card: { type: 'item', quiet: true, owner: SELF, no: 3 } });
    const bA1 = bData.meta.items['item-a1'];
    appendLine(B.chatDir, 'items', { kind: 'labels', by: SELF, target: bA1.seq, labels: ['功能', 'B加'], cid: 'b-lb' });
    appendLine(B.chatDir, 'items', { kind: 'milestone', by: SELF, target: bi.seq, milestone: bData.meta.goals['goal-a'].seq, cid: 'b-ml' });
    const bg = bData.meta.goals['goal-a'];
    appendLine(B.chatDir, 'items', { kind: 'resolve', by: SELF, target: bg.seq, on: true, cid: 'b-res' });
    const bAsf = path.join(B.chatDir, 'assistants.json');
    const bdoc = JSON.parse(fs.readFileSync(bAsf, 'utf8'));
    bdoc.assistants = bdoc.assistants.filter((a) => a.id !== 'matrix');
    bdoc.assistants.find((a) => a.id === 'dev').job = '写代码（B 改）';
    bdoc.assistants.push({ id: 'helpdesk', name: '客服', agent: 'claude', job: '答疑', createdBy: SELF, createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' });
    fs.writeFileSync(bAsf, JSON.stringify(bdoc, null, 2));

    // Before uploading, B sees the difference to the repository.
    const sb2 = await st(B);
    assert.equal(sb2.pending.toRepo > 0, true);
    assert.deepEqual(sb2.diff.onlyLocal.items.map((x) => x.id), ['item-b1']);
    assert.deepEqual(sb2.diff.onlyRemote.assistants.map((x) => x.id), ['matrix']);
    assert.ok(sb2.diff.changed.items.some((x) => x.id === 'item-a1' && x.fields.includes('labels')));

    const rb2 = await push(B);
    assert.equal(rb2.ok, true, rb2.error);
    assert.deepEqual(rb2.uploaded, { assistants: 2, goals: 1, items: 3 });
    assert.equal(rb2.overwritten.changed > 0, true);

    // A pulls: repository wins.
    const ra2 = await pull(A);
    assert.equal(ra2.ok, true, ra2.error);
    assert.equal(ra2.extras.length, 0, JSON.stringify(ra2.extras));
    assert.deepEqual(ra2.kept, ['matrix']); // preset assistant is never removed by a pull
    const aData = extractData(A.chatDir);
    assert.equal(aData.items['item-b1'].text, 'B 新增事项');
    assert.equal(aData.items['item-b1'].milestone, 'goal-a');
    assert.deepEqual(aData.items['item-a1'].labels, ['功能', 'B加']);
    assert.equal(aData.goals['goal-a'].closed, true);
    assert.equal(aData.assistants.dev.job, '写代码（B 改）');
    assert.equal(aData.assistants.helpdesk.name, '客服');
    assert.ok(aData.assistants.matrix);
    const sa2 = await st(A);
    assert.equal(sa2.pending.toRepo + sa2.pending.toLocal, 0);

    // A clears a field and uploads; B's pull clears it too.
    const aA1 = aData.meta.items['item-a1'];
    appendLine(A.chatDir, 'items', { kind: 'labels', by: SELF, target: aA1.seq, labels: [], cid: 'a-clear' });
    assert.equal((await push(A)).ok, true);
    const rb3 = await pull(B);
    assert.equal(rb3.ok, true, rb3.error);
    assert.deepEqual(extractData(B.chatDir).items['item-a1'].labels, []);

    // A local record the repository does not have stays local on pull and is
    // reported as an extra; uploading it brings it into the repository.
    appendLine(A.chatDir, 'items', { kind: 'message', by: SELF, cid: 'item-extra', text: '只在本机', card: { type: 'item', quiet: true, owner: SELF, no: 9 } });
    const ra3 = await pull(A);
    assert.equal(ra3.ok, true, ra3.error);
    assert.deepEqual(ra3.extras.map((e) => e.id), ['item-extra']);
    assert.ok(extractData(A.chatDir).items['item-extra']);
    assert.equal((await push(A)).ok, true);
    assert.equal((await pull(B)).ok, true);
    assert.equal(extractData(B.chatDir).items['item-extra'].text, '只在本机');
  } finally {
    A.host.stop();
    B.host.stop();
  }
});

test('pull onto an empty machine with an empty repository reports that the repository has no data yet', async () => {
  const root = tmpDir('twin-sync-empty-');
  const remote = makeBareRepo(root);
  const A = machine('mac-a', remote);
  try {
    const r = await pull(A);
    assert.equal(r.ok, false);
    assert.match(r.error, /仓库里还没有同步数据/);
    const s = await st(A);
    assert.equal(s.error, null);
    assert.equal(s.repo.exists, false);
  } finally {
    A.host.stop();
  }
});

test('config can be changed through setConfig', async () => {
  const { setConfig } = await import('../pro.mira/lib/sync.mjs');
  const root = tmpDir('twin-sync-cfg-');
  const dataDir = path.join(root, 'data');
  writeDataConfig(dataDir, { remote: 'https://example.com/x/y.git', branch: 'main', machineId: 'm1', chatDir: '/tmp/x' });
  const old = process.env.TWIN_SYNC_DATA;
  process.env.TWIN_SYNC_DATA = dataDir;
  try {
    const cfg = setConfig({ machineId: 'new name!' });
    assert.equal(cfg.machineId, 'new-name-');
    assert.throws(() => setConfig({ remote: '  ' }));
  } finally {
    if (old === undefined) delete process.env.TWIN_SYNC_DATA;
    else process.env.TWIN_SYNC_DATA = old;
  }
});
