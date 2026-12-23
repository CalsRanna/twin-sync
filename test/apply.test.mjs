// Regressions for writes that did not land during a pull:
//  - a new, open item must not emit a resolve on:false drop (the host does not
//    log a no-op resolve, so the wait timed out and the pull warned);
//  - the assistants CLI refuses the account uid when this process has no copy
//    of the app's master key (forbidden); retry as the local owner id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpDir, makeChatDir, startFakeHost, readLines, SELF } from './helpers.mjs';
import { applyOps } from '../pro.mira/lib/apply.mjs';
import { localOwnerUid } from '../pro.mira/lib/chat.mjs';

function openItem(uid, extra = {}) {
  return {
    uid,
    kind: 'item',
    room: 'items',
    text: '一个没关闭的事项',
    owner: null,
    labels: [],
    priority: null,
    due: null,
    later: null,
    closed: false,
    canceled: false,
    reason: null,
    collaborators: [],
    delegate: null,
    checks: [],
    relate: [],
    parent: null,
    milestone: null,
    ...extra,
  };
}

test('pulling a new open item writes no resolve line and reports no warnings', async () => {
  const base = tmpDir('twin-sync-apply-');
  const chatDir = makeChatDir(base);
  const host = startFakeHost(chatDir);
  try {
    const rec = openItem('item-open', { labels: ['功能'], priority: 'high' });
    const res = await applyOps(
      { assistants: [], goals: [], items: [{ op: 'create', uid: rec.uid, merged: rec, local: null }] },
      { chatDir, selfUid: SELF, rooms: ['general', 'items'], meta: { goals: {}, items: {} }, waitMs: 4000, runCli: () => ({ ok: false, out: '' }) },
    );
    assert.deepEqual(res.warnings, []);
    const lines = readLines(chatDir, 'items');
    assert.equal(lines.filter((l) => l.kind === 'resolve').length, 0);
    assert.equal(lines.filter((l) => l.kind === 'labels').length, 1);
    assert.equal(lines.filter((l) => l.kind === 'priority').length, 1);
  } finally {
    host.stop();
  }
});

test('pulling a new closed item still writes its resolve line', async () => {
  const base = tmpDir('twin-sync-apply-');
  const chatDir = makeChatDir(base);
  const host = startFakeHost(chatDir);
  try {
    const rec = openItem('item-closed', { closed: true, canceled: true, reason: 'declined' });
    const res = await applyOps(
      { assistants: [], goals: [], items: [{ op: 'create', uid: rec.uid, merged: rec, local: null }] },
      { chatDir, selfUid: SELF, rooms: ['general', 'items'], meta: { goals: {}, items: {} }, waitMs: 4000, runCli: () => ({ ok: false, out: '' }) },
    );
    assert.deepEqual(res.warnings, []);
    const resolve = readLines(chatDir, 'items').filter((l) => l.kind === 'resolve');
    assert.equal(resolve.length, 1);
    assert.equal(resolve[0].on, true);
    assert.equal(resolve[0].canceled, true);
    assert.equal(resolve[0].reason, 'declined');
  } finally {
    host.stop();
  }
});

test('assistants CLI refused as forbidden is retried as the local owner', async () => {
  const calls = [];
  const runCli = (dir, args) => {
    calls.push(args);
    const as = args[args.indexOf('--as') + 1];
    if (as !== localOwnerUid()) {
      return { ok: false, out: '{\n  "ok": false,\n  "reason": "forbidden"\n}\n' };
    }
    return { ok: true, out: '{"ok":true}' };
  };
  const merged = { id: 'dev', name: '小狐', agent: 'claude', model: 'claude-opus-5-6', effort: 'high', skills: null, mcp: null, workdir: null, job: '写代码' };
  const res = await applyOps(
    { assistants: [{ op: 'create', id: 'dev', merged, local: null }], goals: [], items: [] },
    { chatDir: tmpDir('twin-sync-cli-'), selfUid: SELF, rooms: [], meta: { goals: {}, items: {} }, runCli },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0][calls[0].indexOf('--as') + 1], SELF);
  assert.equal(calls[1][calls[1].indexOf('--as') + 1], localOwnerUid());
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.assistants.applied, [{ id: 'dev', action: 'added' }]);
});

test('assistants CLI: a model that only exists on the other machine is dropped and retried; workdir is never passed', async () => {
  const calls = [];
  const runCli = (dir, args) => {
    calls.push(args);
    const val = (name) => (args.includes('--' + name) ? args[args.indexOf('--' + name) + 1] : undefined);
    const problems = [];
    if (val('model') === 'only-remote-model') problems.push({ field: 'model', code: 'not-offered', value: 'only-remote-model' });
    if (problems.length) return { ok: false, out: JSON.stringify({ ok: false, reason: 'invalid', problems }) };
    return { ok: true, out: '{"ok":true}' };
  };
  const merged = { id: 'dev', name: '小狐', agent: 'claude', model: 'only-remote-model', effort: 'high', skills: null, mcp: null, workdir: '/other/Spare/foxy', job: '写代码' };
  const res = await applyOps(
    { assistants: [{ op: 'create', id: 'dev', merged, local: null }], goals: [], items: [] },
    { chatDir: tmpDir('twin-sync-cli-'), selfUid: SELF, rooms: [], meta: { goals: {}, items: {} }, runCli },
  );
  assert.deepEqual(res.warnings, []);
  assert.equal(res.assistants.applied.length, 1);
  assert.equal(res.assistants.applied[0].action, 'added');
  const notes = res.assistants.applied[0].adjusted.join('\n');
  assert.match(notes, /only-remote-model/);
  for (const args of calls) assert.equal(args.includes('--workdir'), false);
  const last = calls[calls.length - 1];
  assert.equal(last.includes('--model'), false);
});

test('assistants CLI: a workdir problem from a CLI that still checks it is dropped silently, not mapped', async () => {
  const calls = [];
  const runCli = (dir, args) => {
    calls.push(args);
    if (args.includes('--workdir')) {
      const v = args[args.indexOf('--workdir') + 1];
      return { ok: false, out: JSON.stringify({ ok: false, reason: 'invalid', problems: [{ field: 'workdir', code: 'not-found', value: v }] }) };
    }
    return { ok: true, out: '{"ok":true}' };
  };
  const res = await applyOps(
    { assistants: [{ op: 'create', id: 'dev', merged: { id: 'dev', name: '小狐', agent: 'claude', model: null, effort: null, skills: null, mcp: null, workdir: '/x/y', job: 'x' }, local: null }], goals: [], items: [] },
    { chatDir: tmpDir('twin-sync-cli-'), selfUid: SELF, rooms: [], meta: { goals: {}, items: {} }, runCli },
  );
  assert.deepEqual(res.warnings, []);
  assert.equal(res.assistants.applied.length, 1);
  assert.equal(res.assistants.applied[0].adjusted, undefined);
});

test('assistants CLI: an unresolvable problem (agent not installed) is reported, not retried forever', async () => {
  let calls = 0;
  const runCli = () => {
    calls += 1;
    return { ok: false, out: '{"ok":false,"reason":"invalid","problems":[{"field":"agent","code":"not-installed","value":"nosuch"}]}' };
  };
  const merged = { id: 'dev', name: '小狐', agent: 'nosuch', model: null, workdir: null, job: 'x' };
  const res = await applyOps(
    { assistants: [{ op: 'create', id: 'dev', merged, local: null }], goals: [], items: [] },
    { chatDir: tmpDir('twin-sync-cli-'), selfUid: SELF, rooms: [], meta: { goals: {}, items: {} }, runCli },
  );
  assert.equal(calls, 1);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0].message, /本机校验未通过/);
  assert.match(res.warnings[0].message, /agent/);
});
