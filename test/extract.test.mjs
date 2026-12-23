import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeChatDir, appendLine, tmpDir, SELF } from './helpers.mjs';
import { extractData } from '../pro.mira/lib/chat.mjs';

function seedRoom(chatDir, room) {
  // a goal, two items (one in the goal), later edits and field lines
  const goal = appendLine(chatDir, room, { kind: 'message', by: 'ai-x', cid: 'g1', text: '目标一\n\n完成条件 A', card: { type: 'milestone' } });
  const a = appendLine(chatDir, room, { kind: 'message', by: 'ai-x', cid: 'i1', text: '事项甲\n说明', card: { type: 'item', quiet: true, owner: SELF, no: 1 } });
  const b = appendLine(chatDir, room, { kind: 'item' in {} ? 'message' : 'message', by: 'ai-x', cid: 'i2', text: '事项乙', card: { type: 'item', quiet: true, no: 2 } });
  appendLine(chatDir, room, { kind: 'milestone', by: 'ai-x', target: a.seq, milestone: goal.seq, cid: 'c1' });
  appendLine(chatDir, room, { kind: 'labels', by: 'ai-x', target: a.seq, labels: ['功能', 'UI'], cid: 'c2' });
  appendLine(chatDir, room, { kind: 'labels', by: 'ai-x', target: a.seq, labels: ['功能'], cid: 'c3' }); // latest wins
  appendLine(chatDir, room, { kind: 'priority', by: 'ai-x', target: a.seq, priority: 'high', cid: 'c4' });
  appendLine(chatDir, room, { kind: 'due', by: 'ai-x', target: goal.seq, due: '2026-02-01', cid: 'c5' });
  appendLine(chatDir, room, { kind: 'leads', by: 'ai-x', target: goal.seq, leads: [SELF], cid: 'c6' });
  appendLine(chatDir, room, { kind: 'labels', by: 'ai-x', target: goal.seq, labels: ['P0'], cid: 'c7' });
  appendLine(chatDir, room, { kind: 'check', by: 'ai-x', target: b.seq, index: 1, on: true, cid: 'c8' });
  appendLine(chatDir, room, { kind: 'edit', by: 'ai-x', target: b.seq, text: '事项乙（改）\n新说明', cid: 'c9' });
  appendLine(chatDir, room, { kind: 'resolve', by: SELF, target: b.seq, on: true, canceled: true, reason: 'duplicate', cid: 'c10' });
  appendLine(chatDir, room, { kind: 'relate', by: 'ai-x', target: b.seq, to: a.seq, rel: 'duplicate', cid: 'c11' });
  appendLine(chatDir, room, { kind: 'later', by: 'ai-x', target: a.seq, later: '2026-03-01', cid: 'c12' });
  appendLine(chatDir, room, { kind: 'delegate', by: 'ai-x', target: a.seq, assistant: 'ai-developer', cid: 'c13' });
  appendLine(chatDir, room, { kind: 'collab', by: 'ai-x', target: a.seq, collaborators: ['usr_bob'], cid: 'c14' });
  // a retracted item and a thread reply must not show up as records
  const r = appendLine(chatDir, room, { kind: 'message', by: 'ai-x', cid: 'i3', text: '撤回了', card: { type: 'item', quiet: true, no: 3 } });
  appendLine(chatDir, room, { kind: 'retract', by: 'ai-x', target: r.seq, cid: 'c15' });
  appendLine(chatDir, room, { kind: 'message', by: 'ai-x', cid: 't1', thread: a.seq, text: '回复不算事项', card: { type: 'item' } });
  return { goal, a, b };
}

test('extract folds items and goals with latest field lines, edits, retracts', () => {
  const base = tmpDir();
  const chatDir = makeChatDir(base, { rooms: ['general', 'items'] });
  const { goal, a, b } = seedRoom(chatDir, 'items');
  fs.writeFileSync(
    path.join(chatDir, 'assistants.json'),
    JSON.stringify({
      assistants: [
        { id: 'dev', name: '小狐', agent: 'claude', model: 'm', effort: 'high', skills: ['s1'], job: '干活', updatedAt: '2026-01-01T00:00:00Z' },
        { id: 'matrix', name: 'Bot', agent: 'claude', job: '协调', updatedAt: '2026-01-01T00:00:00Z' },
      ],
    })
  );
  const d = extractData(chatDir);
  assert.equal(Object.keys(d.items).length, 2);
  assert.equal(Object.keys(d.goals).length, 1);
  assert.equal(d.selfUid, SELF);

  const A = d.items.i1;
  assert.equal(A.text, '事项甲\n说明');
  assert.equal(A.owner, SELF);
  assert.deepEqual(A.labels, ['功能']);
  assert.equal(A.priority, 'high');
  assert.equal(A.milestone, 'g1');
  assert.equal(A.later, '2026-03-01');
  assert.equal(A.delegate, 'developer');
  assert.deepEqual(A.collaborators, ['usr_bob']);
  assert.equal(A.closed, false);
  assert.equal(d.meta.items.i1.seq, a.seq);
  assert.equal(d.meta.items.i1.no, 1);

  const B = d.items.i2;
  assert.equal(B.text, '事项乙（改）\n新说明');
  assert.equal(B.closed, true);
  assert.equal(B.canceled, true);
  assert.equal(B.reason, 'duplicate');
  assert.deepEqual(B.checks, [false, true]);
  assert.deepEqual(B.relate, [{ rel: 'duplicate', to: 'i1' }]);

  const G = d.goals.g1;
  assert.equal(G.text, '目标一\n\n完成条件 A');
  assert.equal(G.due, '2026-02-01');
  assert.deepEqual(G.leads, [SELF]);
  assert.deepEqual(G.labels, ['P0']);
  assert.equal(G.milestone, undefined);
  assert.equal(d.meta.goals.g1.seq, goal.seq);

  assert.equal(d.assistants.dev.skills[0], 's1');
  assert.equal(d.assistants.matrix.skills, null);
  assert.equal(d.assistants.matrix.deleted, false);
});
