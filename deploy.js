/**
 * Deploys the two workflows to the local n8n instance over the public REST API.
 *
 * The n8n-mcp MCP server is not reachable from this project (see RESUME.md in
 * the earlier single-document build), so this is the execution path, as that build used too.
 *
 * Reads:
 *   ../../.mcp.json          -> N8N_API_URL and N8N_API_KEY
 *   ./deploy.config.json     -> operatorChatId, approverIds, telegramCredId  (GITIGNORED)
 *   ./ingest.deploy.json, ./agent.deploy.json
 *
 * Writes: nothing to disk. Creates or updates the workflows on the instance.
 *
 * Usage:
 *   node deploy.js            # create or update, leave INACTIVE
 *   node deploy.js --dry-run  # substitute + print a summary, touch nothing
 *
 * Notes recorded the hard way in ../../CLAUDE.md:
 *   - The API rejects settings.binaryMode ("must NOT have additional properties").
 *   - PUT /workflows/:id replaces the nodes array wholesale and SILENTLY DROPS credentials
 *     on any node that arrives without a credentials block. These files carry theirs.
 *   - The instance runs on a large, slow SQLite file. A client-side timeout does NOT mean
 *     the write failed - re-list before retrying.
 */
const fs = require('fs');
const path = require('path');

const DRY = process.argv.includes('--dry-run');
const HERE = __dirname;
const ROOT = path.resolve(HERE, '..', '..');

// ---------------------------------------------------------------- inputs
function readJson(p) {
  if (!fs.existsSync(p)) throw new Error(`missing file: ${p}`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

const mcp = readJson(path.join(ROOT, '.mcp.json'));
const env = mcp.mcpServers?.['n8n-local']?.env ?? {};
const API_URL = env.N8N_API_URL;
const API_KEY = env.N8N_API_KEY;
if (!API_URL || !API_KEY) throw new Error('N8N_API_URL / N8N_API_KEY not found in .mcp.json');

const cfgPath = path.join(HERE, 'deploy.config.json');
if (!fs.existsSync(cfgPath)) {
  console.error(
    'Missing deploy.config.json. Create it (it is gitignored) with:\n\n' +
    JSON.stringify({
      operatorChatId: '-1001234567890',
      approverIds: '111111111,222222222',
      telegramCredId: 'abcdefGHIJKL1234',
    }, null, 2) + '\n\n' +
    'telegramCredId is the id of a `telegramApi` credential holding the bot token.\n' +
    'Create it in the n8n UI (Credentials -> Telegram) - the token must never be\n' +
    'pasted into a node field or into this repo.',
  );
  process.exit(1);
}
const cfg = readJson(cfgPath);
for (const k of ['operatorChatId', 'approverIds', 'telegramCredId']) {
  if (!cfg[k]) throw new Error(`deploy.config.json is missing ${k}`);
}

// ---------------------------------------------------------------- substitution
function substitute(wf) {
  const json = JSON.stringify(wf)
    .split('__OPERATOR_CHAT_ID__').join(cfg.operatorChatId)
    .split('__APPROVER_IDS__').join(cfg.approverIds)
    .split('__TELEGRAM_CRED_ID__').join(cfg.telegramCredId);
  const out = JSON.parse(json);
  const left = JSON.stringify(out).match(/__[A-Z_]+__/g);
  if (left) throw new Error(`unsubstituted placeholders remain: ${[...new Set(left)].join(', ')}`);
  return out;
}

// The API accepts only these top-level keys on create; anything else is a 400.
function apiBody(wf) {
  return { name: wf.name, nodes: wf.nodes, connections: wf.connections, settings: wf.settings };
}

// ---------------------------------------------------------------- api
async function api(method, route, body) {
  const res = await fetch(`${API_URL}/api/v1${route}`, {
    method,
    headers: { 'X-N8N-API-KEY': API_KEY, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}\n${text.slice(0, 800)}`);
  return text ? JSON.parse(text) : null;
}

const linkCount = (wf) => Object.values(wf.connections)
  .flatMap((c) => Object.values(c)).flat().flat().length;

async function main() {
  const targets = [
    { file: 'ingest.deploy.json', wf: substitute(readJson(path.join(HERE, 'ingest.deploy.json'))) },
    { file: 'agent.deploy.json', wf: substitute(readJson(path.join(HERE, 'agent.deploy.json'))) },
  ];

  for (const t of targets) {
    console.log(`\n${t.wf.name}  (${t.file})`);
    console.log(`  ${t.wf.nodes.length} nodes / ${linkCount(t.wf)} links`);
    if (DRY) { console.log('  --dry-run: not deployed'); continue; }

    const existing = (await api('GET', '/workflows?limit=250')).data
      .find((w) => w.name === t.wf.name);

    let id;
    if (existing) {
      await api('PUT', `/workflows/${existing.id}`, apiBody(t.wf));
      id = existing.id;
      console.log(`  updated ${id}`);
    } else {
      id = (await api('POST', '/workflows', apiBody(t.wf))).id;
      console.log(`  created ${id}`);
    }

    // Verify, don't assume. Validation passing means well-formed JSON, not correct wiring:
    // silently dropped links are exactly what it does not catch.
    const live = await api('GET', `/workflows/${id}`);
    const liveLinks = linkCount(live);
    const ok = live.nodes.length === t.wf.nodes.length && liveLinks === linkCount(t.wf);
    console.log(`  verified: ${live.nodes.length} nodes / ${liveLinks} links  ${ok ? 'OK' : 'MISMATCH'}`);
    if (!ok) {
      const want = new Set(t.wf.nodes.map((n) => n.name));
      const got = new Set(live.nodes.map((n) => n.name));
      console.error('  missing nodes:', [...want].filter((n) => !got.has(n)));
      process.exitCode = 1;
    }

    // Credentials survive? A full update drops any node whose credentials block is absent.
    const wantCreds = t.wf.nodes.filter((n) => n.credentials).length;
    const gotCreds = live.nodes.filter((n) => n.credentials && Object.keys(n.credentials).length).length;
    console.log(`  credentials attached: ${gotCreds}/${wantCreds}`);
    if (gotCreds !== wantCreds) process.exitCode = 1;

    console.log(`  active: ${live.active}  (activation is a separate, deliberate step)`);
  }
}

main().catch((e) => { console.error('\nDEPLOY FAILED\n' + e.message); process.exit(1); });
