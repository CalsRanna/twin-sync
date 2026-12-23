// Drives the plugin page's own script against the real MCP server: a minimal
// DOM stands in for the browser, and space.service.call is wired to the
// server process over stdio. This checks the page's rendering and its
// service-call handling, not Mira's iframe itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import {
  tmpDir, makeChatDir, appendLine, startFakeHost, makeBareRepo, writeDataConfig, SELF,
} from './helpers.mjs';
import { pushToRepo } from '../pro.mira/lib/sync.mjs';

const DIR = path.dirname(new URL(import.meta.url).pathname);
const PAGE = path.join(DIR, '..', 'pro.mira', 'ui', 'page.html');
const SERVER = path.join(DIR, '..', 'pro.mira', 'server', 'mcp-server.mjs');

function extractScript(html) {
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'page has a script');
  return m[1];
}

class El {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this._text = '';
    this.className = '';
    this.hidden = false;
    this.value = '';
    this.style = {};
    this.listeners = {};
    this.classList = { add: () => {}, remove: () => {} };
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  appendChild(c) {
    this.children.push(c);
    return c;
  }
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  click() {
    for (const fn of this.listeners.click || []) fn();
  }
}

function makeDom(ids) {
  const map = new Map();
  for (const id of ids) map.set(id, new El('div'));
  return {
    map,
    document: {
      getElementById: (id) => map.get(id) || null,
      createElement: (tag) => new El(tag),
      createTextNode: (t) => {
        const e = new El('#text');
        e._text = String(t);
        return e;
      },
    },
  };
}

function startServer(env) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  });
  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    stop() {
      child.kill();
    },
  };
}

const IDS = [
  'statePill', 'banner', 'statA', 'statI', 'statG', 'statR', 'repoMeta', 'nLocal', 'nRemote', 'nChanged',
  'listLocal', 'listRemote', 'listChanged', 'pullBtn', 'pushBtn', 'report', 'cfgRemote', 'cfgBranch',
  'cfgMachine', 'cfgChat', 'cfgHint', 'saveBtn', 'history', 'refreshBtn', 'toast',
  'bridgeConduit', 'conduitLabel',
  'filterAll', 'filterAssistants', 'filterItems', 'filterGoals',
  'splitCountAssistants', 'splitDiffAssistants', 'splitPushAssistants', 'splitPullAssistants',
  'splitCountItems', 'splitDiffItems', 'splitPushItems', 'splitPullItems',
  'splitCountGoals', 'splitDiffGoals', 'splitPushGoals', 'splitPullGoals',
];

async function waitFor(predicate, timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = predicate();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('timed out waiting for page state');
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('the page renders repository diff and runs pull and push through the real MCP server', async () => {
  const root = tmpDir('twin-sync-page-');
  const remote = makeBareRepo(root);

  // Another computer already uploaded the repository's canonical state:
  // one goal and one item.
  const seedBase = tmpDir('twin-sync-page-repo-');
  const seedChat = makeChatDir(seedBase);
  const seedData = path.join(seedBase, 'data');
  writeDataConfig(seedData, { remote, branch: 'main', machineId: 'repo-author', chatDir: seedChat });
  appendLine(seedChat, 'items', { kind: 'message', by: 'ai-x', cid: 'goal-r', text: '仓库里的目标\n\n完成条件', card: { type: 'milestone' } });
  appendLine(seedChat, 'items', { kind: 'message', by: 'ai-x', cid: 'item-r', text: '仓库里的事项\n说明', card: { type: 'item', quiet: true, owner: SELF, no: 1 } });
  const oldEnv = process.env.TWIN_SYNC_DATA;
  process.env.TWIN_SYNC_DATA = seedData;
  try {
    const r = await pushToRepo();
    assert.equal(r.ok, true, r.error);
  } finally {
    if (oldEnv === undefined) delete process.env.TWIN_SYNC_DATA;
    else process.env.TWIN_SYNC_DATA = oldEnv;
  }

  // This computer: one local-only item, nothing else.
  const base = tmpDir('twin-sync-page-m-');
  const chatDir = makeChatDir(base);
  const dataDir = path.join(base, 'data');
  writeDataConfig(dataDir, { remote, branch: 'main', machineId: 'page-mac', chatDir });
  const host = startFakeHost(chatDir);
  appendLine(chatDir, 'items', { kind: 'message', by: 'ai-x', cid: 'item-p', text: '本机独有的事项', card: { type: 'item', quiet: true, owner: SELF, no: 2 } });

  const server = startServer({ TWIN_SYNC_DATA: dataDir });
  const dom = makeDom(IDS);
  const env = {
    document: dom.document,
    window: {},
    setTimeout,
    clearTimeout,
    console,
    JSON,
    Date,
    Math,
    String,
    Number,
    Array,
    Object,
    isNaN,
    Promise,
    space: {
      ui: { title: () => {} },
      service: {
        call: (service, tool, args) => {
          assert.equal(service, 'sync');
          return server.request('tools/call', { name: tool, arguments: args || {} });
        },
      },
    },
  };
  env.window = env;
  const html = fs.readFileSync(PAGE, 'utf8');
  vm.runInNewContext(extractScript(html), env);

  const text = (id) => dom.map.get(id).textContent;
  try {
    await waitFor(() => text('statePill') !== '读取中…' && text('statePill') !== '');
    await waitFor(() => text('statePill') === '与仓库有差异');
    assert.equal(text('statA'), '0');
    assert.equal(text('statI'), '1');
    assert.equal(text('statG'), '0');
    assert.match(text('statR'), /助手 0 · 事项 1 · 目标 1/); // the repository's counts
    assert.equal(text('nLocal'), '1');
    assert.equal(text('nRemote'), '2');
    assert.equal(text('nChanged'), '0');
    assert.match(text('listLocal'), /本机独有的事项/);
    assert.match(text('listRemote'), /仓库里的事项/);
    assert.match(text('listRemote'), /仓库里的目标/);
    assert.equal(dom.map.get('cfgRemote').value, remote);
    assert.equal(dom.map.get('cfgMachine').value, 'page-mac');

    // Per-collection diff cards and bridge conduit.
    assert.equal(text('conduitLabel'), '3 项差异');
    assert.equal(text('splitCountItems'), '本机 1 · 仓库 1');
    assert.equal(text('splitCountGoals'), '本机 0 · 仓库 1');
    assert.equal(text('splitDiffItems'), '仅本机 1 · 仅仓库 1');
    assert.equal(text('splitDiffGoals'), '仅仓库 1');
    assert.equal(text('splitDiffAssistants'), '已与仓库一致');

    // Diff collection filter pills slice the rendered list and reset cleanly.
    dom.map.get('filterGoals').click();
    assert.match(text('listRemote'), /仓库里的目标/);
    assert.doesNotMatch(text('listRemote'), /仓库里的事项/);
    dom.map.get('filterAll').click();
    assert.match(text('listRemote'), /仓库里的事项/);
    assert.match(text('listRemote'), /仓库里的目标/);

    // 拉取目标 only: the goal is created; the item is left for later.
    dom.map.get('splitPullGoals').click();
    await waitFor(() => text('statG') === '1' && text('report').includes('上次拉取'));
    assert.equal(text('statI'), '1');
    assert.match(text('report'), /仅同步：目标/);
    assert.equal(text('splitDiffGoals'), '已与仓库一致');
    assert.equal(text('splitDiffItems'), '仅本机 1 · 仅仓库 1');

    // 从仓库同步到本机 (all): creates the remaining item; the local-only item
    // stays and is reported.
    dom.map.get('pullBtn').click();
    await waitFor(() => text('report').includes('本机还有 1 条仓库没有的记录'));
    await waitFor(() => text('statI') === '2' && text('statG') === '1');
    assert.match(text('report'), /新建 1/);
    assert.equal(text('statePill'), '与仓库有差异'); // item-p is still only local
    assert.equal(text('nLocal'), '1');

    // 上传本机到仓库: now the repository equals this computer.
    dom.map.get('pushBtn').click();
    await waitFor(() => text('report').includes('上次上传'));
    await waitFor(() => text('statePill').startsWith('已与仓库一致'));
    assert.equal(text('nLocal'), '0');
    assert.equal(text('nRemote'), '0');
    assert.equal(text('nChanged'), '0');
    assert.match(text('statR'), /助手 0 · 事项 2 · 目标 1/);
    assert.equal(text('conduitLabel'), '已一致');
    assert.match(text('history'), /上传/);
  } finally {
    server.stop();
    host.stop();
  }
});
