/**
 * Drives the live Telegram agent by POSTing synthetic Telegram updates to its webhook,
 * then reads back the execution to report which gate fired and why.
 *
 * `n8n_test_workflow` cannot run a Telegram-triggered workflow at all, and messaging the
 * bot by hand tells you the outcome but not the retrieval score or the model's confidence.
 * This posts the same payload shape Telegram does, so the workflow cannot tell the
 * difference - the bot's replies are real messages to a real chat.
 *
 * Usage:
 *   node test-bot.js "How long do I have to request a refund?"
 *   node test-bot.js --last          # just re-read the most recent execution
 */
const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const ROOT = path.resolve(HERE, '..', '..');
const e = JSON.parse(fs.readFileSync(path.join(ROOT, '.mcp.json'), 'utf8')).mcpServers['n8n-local'].env;
const H = { 'X-N8N-API-KEY': e.N8N_API_KEY };

const WF_ID = '1pUPUSSJjsStV5vw';
const WEBHOOK = 'd4e7f5b1-ae6c-4b24-cf5d-9a8c1b3e4567';
// TelegramTrigger >= v2 authenticates the caller: it registers a secret with setWebhook and
// rejects anything without a matching X-Telegram-Bot-Api-Secret-Token header with a 403.
// getSecretToken() derives it as `${workflowId}_${nodeId}`, stripped to [A-Za-z0-9_-]
// (Telegram/GenericFunctions.js:161). Worth knowing: it means the publicly-tunnelled
// webhook is not an open endpoint.
const SECRET = `${WF_ID}_tg-trigger`.replace(/[^a-zA-Z0-9_-]+/g, '');
const CUSTOMER = JSON.parse(fs.readFileSync(path.join(HERE, 'deploy.config.json'), 'utf8'))
  .approverIds.split(',')[0].trim();   // the operator's own DM doubles as the test customer

let updateId = Math.floor(Date.now() / 1000);

async function send(text) {
  const body = {
    update_id: ++updateId,
    message: {
      message_id: updateId,
      from: { id: Number(CUSTOMER), is_bot: false, first_name: 'TestCustomer', username: 'test_customer' },
      chat: { id: Number(CUSTOMER), type: 'private', first_name: 'TestCustomer' },
      date: Math.floor(Date.now() / 1000),
      text,
    },
  };
  const r = await fetch(`${e.N8N_API_URL}/webhook/${WEBHOOK}/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': SECRET },
    body: JSON.stringify(body), signal: AbortSignal.timeout(300000),
  });
  return { status: r.status, body: (await r.text()).slice(0, 200) };
}

async function latestExecution() {
  const l = await (await fetch(`${e.N8N_API_URL}/api/v1/executions?limit=50&workflowId=${WF_ID}`, { headers: H })).json();
  if (!l.data?.length) return null;
  // This API does not sort by recency - pick the highest id explicitly.
  const newest = l.data.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
  return (await (await fetch(`${e.N8N_API_URL}/api/v1/executions/${newest.id}?includeData=true`, { headers: H })).json());
}

function report(d) {
  const rd = d?.data?.resultData;
  if (!rd) return console.log('  no execution data');
  const run = rd.runData || {};
  const out = (n) => run[n]?.[0]?.data?.main?.[0]?.[0]?.json;

  console.log(`  execution ${d.id}  status=${d.status}  last=${rd.lastNodeExecuted}`);

  const sg = out('Score Gate');
  if (sg) {
    console.log(`  topScore      ${Number(sg.topScore).toFixed(4)}   (floor 0.30)`);
    console.log(`  gate 1        ${sg.passedRetrievalGate ? 'PASS' : 'REJECT -> escalate (no LLM call)'}`);
    if (sg.sources?.length) {
      console.log('  retrieved     ' + sg.sources.slice(0, 3)
        .map((s) => `${s.source}${s.page ? ` p.${s.page}` : ''} ${Number(s.score).toFixed(3)}`).join(' | '));
    }
  }

  const ag = out('Support Agent');
  if (ag?.output) {
    const o = ag.output;
    console.log(`  confidence    ${o.confidence}   needs_human=${o.needs_human}   citations=${(o.citations || []).length}`);
    console.log(`  gate 2        ${run['Send Answer'] ? 'PASS -> answered' : 'REJECT -> escalate'}`);
    console.log(`  answer        ${String(o.answer).replace(/\s+/g, ' ').slice(0, 200)}`);
    if (o.citations?.length) {
      console.log('  cited         ' + o.citations.map((c) => `${c.source}${c.page ? ` (p.${c.page})` : ''}`).join('; '));
    }
  }

  const ticket = out('Log Ticket');
  if (ticket?.id) console.log(`  ticket        #${ticket.id} logged`);

  for (const [name, runs] of Object.entries(run)) {
    for (const r of runs) if (r.error) console.log(`  ERROR [${name}] ${(r.error.message || '').slice(0, 200)}`);
  }
  console.log('  nodes run     ' + Object.keys(run).join(' -> '));
}

(async () => {
  if (process.argv.includes('--last')) return report(await latestExecution());
  const q = process.argv[2];
  if (!q) throw new Error('give a question as the first argument');
  console.log(`\nQ: ${q}`);
  // The Telegram trigger acks immediately and the workflow continues async, so poll for an
  // execution newer than the one that existed before the send. An agent turn plus two HTTP
  // calls takes well over the 4s I first allowed.
  const before = (await latestExecution())?.id ?? 0;
  const res = await send(q);
  console.log(`  webhook ${res.status}`);
  let d = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    d = await latestExecution();
    if (d && Number(d.id) > Number(before) && d.status !== 'running') break;
    d = null;
  }
  if (!d) return console.log('  timed out waiting for a new execution');
  report(d);
})().catch((x) => { console.error('FAILED:', x.message); process.exit(1); });
