#!/usr/bin/env node
// twin-sync MCP server: a host-managed on-demand service started by Mira
// (declared under extensions["pro.mira"].services). It speaks MCP over stdio.
// The shared git repository is the single source of truth: a computer uploads
// its data to it, and pulls its state into this Mira. Nothing merges between
// two computers.
//
//   status       read-only: local counts, repository state, the difference
//   get_config   read-only: current settings
//   set_config   writes: change remote / branch / machineId / chatDir
//   pull         writes: 从仓库同步到本机 (repository -> this Mira)
//   push         writes: 上传本机到仓库 (this Mira -> repository)
import readline from 'node:readline';
import { status, pullFromRepo, pushToRepo, getConfig, setConfig } from '../lib/sync.mjs';

const SERVER_INFO = { name: 'twin-sync', version: '0.2.0' };

const TOOLS = [
  {
    name: 'status',
    description: 'Read-only. Local counts of assistants/items/goals, the shared repository\'s canonical state and counts, the difference between them (only local / only in the repository / changed fields), and the last sync report.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get_config',
    description: 'Read-only. Current twin-sync settings: git repository (remote), branch, machine id, chat directory.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'set_config',
    description: 'Change twin-sync settings (remote git repository URL, branch, this machine id, chat directory). Writes the plugin config file.',
    inputSchema: {
      type: 'object',
      properties: {
        remote: { type: 'string', description: 'git URL of the shared sync repository' },
        branch: { type: 'string', description: 'branch to use' },
        machineId: { type: 'string', description: 'unique name of this machine' },
        chatDir: { type: 'string', description: 'Mira chat directory (default ~/.mirasim/chat)' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'pull',
    description: '从仓库同步到本机: write the shared repository\'s canonical state into this Mira (assistants, items, goals). The repository is the single source of truth; local records that differ are brought to the repository\'s state. Optional `collections` restricts it to some collections only (e.g. ["items"]); the others are left untouched.',
    inputSchema: {
      type: 'object',
      properties: {
        collections: {
          type: 'array',
          items: { type: 'string', enum: ['assistants', 'goals', 'items'] },
          description: 'Only sync these collections; omit to sync all three.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'push',
    description: '上传本机到仓库: replace the shared repository\'s canonical state with this computer\'s current assistants, items and goals. The repository is the single source of truth, so this overwrites what was there. Optional `collections` uploads only those collections and keeps the repository\'s records for the others.',
    inputSchema: {
      type: 'object',
      properties: {
        collections: {
          type: 'array',
          items: { type: 'string', enum: ['assistants', 'goals', 'items'] },
          description: 'Only upload these collections; omit to upload all three.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function callTool(name, args) {
  switch (name) {
    case 'status':
      return status();
    case 'get_config':
      return getConfig();
    case 'set_config': {
      const cfg = setConfig(args || {});
      return { ok: true, config: { ...cfg, repoDir: getConfig().repoDir } };
    }
    case 'pull':
      return await pullFromRepo(args || {});
    case 'push':
      return pushToRepo(args || {});
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (method === undefined) return; // a response to us; ignore
  if (id === undefined) {
    // notification (e.g. notifications/initialized)
    return;
  }
  try {
    if (method === 'initialize') {
      reply(id, {
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }
    if (method === 'ping') {
      reply(id, {});
      return;
    }
    if (method === 'tools/list') {
      reply(id, { tools: TOOLS });
      return;
    }
    if (method === 'tools/call') {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      if (!TOOLS.some((t) => t.name === name)) {
        reply(id, { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true });
        return;
      }
      const result = await callTool(name, args);
      reply(id, {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
        isError: false,
      });
      return;
    }
    if (method === 'resources/list') {
      reply(id, { resources: [] });
      return;
    }
    replyError(id, -32601, `method not found: ${method}`);
  } catch (err) {
    const message = String((err && err.message) || err);
    if (id !== undefined) replyError(id, -32000, message);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (Array.isArray(msg)) msg.forEach((m) => void handle(m));
  else void handle(msg);
});
rl.on('close', () => process.exit(0));
process.on('uncaughtException', (err) => {
  process.stderr.write(`twin-sync: ${err && err.stack ? err.stack : err}\n`);
});
process.on('unhandledRejection', (err) => {
  process.stderr.write(`twin-sync: ${err && err.stack ? err.stack : err}\n`);
});
