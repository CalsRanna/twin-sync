import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSnapshots, counts, planPull, countOps, emptyState } from '../pro.mira/lib/diff.mjs';
import { buildLocalSnapshot } from '../pro.mira/lib/state.mjs';

const T1 = '2026-01-01T00:00:00Z';

function item(uid, over) {
  return {
    uid, kind: 'item', room: 'items', text: '标题 ' + uid, owner: null, labels: [], priority: null, due: null, later: null,
    closed: false, canceled: false, reason: null, collaborators: [], delegate: null, checks: [], relate: [], parent: null,
    milestone: null, createdAt: T1, updatedAt: T1, ...over,
  };
}
function assistant(id, over) {
  return { id, name: 'A ' + id, agent: 'claude', model: null, effort: null, skills: null, mcp: null, workdir: null, job: null, updatedAt: T1, ...over };
}
function snap({ assistants = [], items = [], goals = [] } = {}) {
  const s = emptyState();
  for (const a of assistants) s.assistants[a.id] = a;
  for (const i of items) s.items[i.uid] = i;
  for (const g of goals) s.goals[g.uid] = { ...item(g.uid, g), kind: 'goal' };
  return s;
}

test('compareSnapshots reports only-local, only-remote and changed fields', () => {
  const local = snap({ items: [item('same'), item('mine'), item('both', { labels: ['a'] })] });
  const repo = snap({ items: [item('same'), item('theirs'), item('both', { labels: ['b'], owner: 'x' })] });
  const cmp = compareSnapshots(local, repo);
  assert.deepEqual(cmp.onlyLocal.items, ['mine']);
  assert.deepEqual(cmp.onlyRemote.items, ['theirs']);
  assert.deepEqual(cmp.changed.items, [{ id: 'both', fields: ['owner', 'labels'] }]);
  assert.deepEqual(counts(cmp), { onlyLocal: 1, onlyRemote: 1, changed: 1, toRepo: 2, toLocal: 2 });
});

test('planPull creates what the repository has, updates what differs, keeps local extras', () => {
  const local = snap({
    assistants: [assistant('dev', { job: 'old' }), assistant('matrix', { name: 'Bot' }), assistant('gone')],
    items: [item('same'), item('both', { labels: ['a'] }), item('local-extra')],
    goals: [],
  });
  const repo = snap({
    assistants: [assistant('dev', { job: 'new' }), assistant('helpdesk')],
    items: [item('same'), item('both', { labels: ['b'] }), item('remote-only')],
  });
  const plan = planPull(local, repo);
  const ops = plan.ops;
  assert.ok(ops.assistants.some((o) => o.op === 'create' && o.id === 'helpdesk'));
  assert.ok(ops.assistants.some((o) => o.op === 'update' && o.id === 'dev' && o.fields.join() === 'job'));
  const goneOp = ops.assistants.find((o) => o.id === 'gone');
  assert.equal(goneOp.op, 'update');
  assert.equal(goneOp.merged.deleted, true);
  assert.deepEqual(plan.kept, ['matrix']); // preset is kept, never removed by a pull
  assert.ok(ops.items.some((o) => o.op === 'create' && o.id === 'remote-only'));
  const bothOp = ops.items.find((o) => o.id === 'both');
  assert.equal(bothOp.op, 'update');
  assert.deepEqual(bothOp.fields, ['labels']);
  assert.deepEqual(bothOp.merged.labels, ['b']);
  assert.deepEqual(plan.extras, [{ collection: 'items', id: 'local-extra' }]);
  assert.ok(!ops.items.some((o) => o.id === 'same'));
  assert.deepEqual(countOps(ops), { created: 2, updated: 2, removed: 1, total: 5 });
});

test('planPull clears a field the repository has as default', () => {
  const local = snap({ items: [item('x', { labels: ['a'], owner: 'me', later: '2026-05-01' })] });
  const repo = snap({ items: [item('x')] });
  const plan = planPull(local, repo);
  const op = plan.ops.items[0];
  assert.deepEqual(op.fields, ['owner', 'labels', 'later']);
  assert.equal(op.merged.owner, null);
  assert.deepEqual(op.merged.labels, []);
});

test('assistant workdir is never synced: snapshots drop it and differences ignore it', () => {
  const local = snap({ assistants: [assistant('dev', { workdir: '/local/Code/foxy' })] });
  const repo = snap({ assistants: [assistant('dev', { workdir: '/other/Spare/foxy', job: 'new' })] });
  const cmp = compareSnapshots(local, repo);
  assert.deepEqual(cmp.changed.assistants, [{ id: 'dev', fields: ['job'] }]);
  const plan = planPull(local, repo);
  assert.deepEqual(plan.ops.assistants[0].fields, ['job']);

  const built = buildLocalSnapshot(
    { assistants: { dev: { id: 'dev', name: '小狐', agent: 'claude', model: null, effort: null, skills: null, mcp: null, workdir: '/local/Code/foxy', job: 'x', updatedAt: T1 } }, goals: {}, items: {} },
    { machine: 'mac-a', now: T1 },
  );
  assert.equal('workdir' in built.assistants.dev, false);
  assert.equal(built.assistants.dev.job, 'x');
});
