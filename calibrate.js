/**
 * Calibrates SCORE_FLOOR — the single most important number in this build.
 *
 * It deploys a temporary probe workflow that reuses the EXACT `Embed Question` and
 * `Search KB` node configuration from agent.deploy.json, so the scores measured here are
 * the scores Gate 1 will see. Copying the config rather than re-implementing it is the
 * point: a probe that embeds differently would calibrate a threshold for a pipeline that
 * does not exist.
 *
 * It also proves `predefinedCredentialType: openAiApi` works against OpenRouter, which
 * could only be confirmed by an actual call.
 *
 * Usage:
 *   node calibrate.js            # deploy probe, run the question set, print the table
 *   node calibrate.js --cleanup  # delete the probe workflow
 */
const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const ROOT = path.resolve(HERE, '..', '..');
const e = JSON.parse(fs.readFileSync(path.join(ROOT, '.mcp.json'), 'utf8')).mcpServers['n8n-local'].env;
const H = { 'X-N8N-API-KEY': e.N8N_API_KEY, 'Content-Type': 'application/json' };
const PROBE_NAME = 'Support · Score Probe (temporary)';
const PROBE_PATH = 'novamart-score-probe';

async function api(method, route, body) {
  const r = await fetch(`${e.N8N_API_URL}/api/v1${route}`, {
    method, headers: H, body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${route} -> ${r.status}\n${t.slice(0, 500)}`);
  return t ? JSON.parse(t) : null;
}

const findProbe = async () =>
  (await api('GET', '/workflows?limit=250')).data.find((w) => w.name === PROBE_NAME);

// ---------------------------------------------------------------- question set
// 10 the knowledge base clearly answers, 10 it clearly does not. The negatives are
// deliberately mixed: some are plausible-but-absent business questions (the hard case),
// not just obvious nonsense.
const COVERED = [
  'How long do I have to request a refund?',
  'How much does the NovaPhone X1 cost?',
  'How long does delivery take in Lagos?',
  'Can I pay after delivery?',
  'What is the bulk price for wireless earbuds?',
  'What are the non-eligible cases for a return?',
  'How long does it take to receive my refund once approved?',
  'What payment methods do you accept?',
  'What is the warranty on the NovaBook Air 14?',
  'Can the support bot approve a refund itself?',
];
const UNCOVERED = [
  'What is the capital of Australia?',
  'How do I reset my email password?',
  'Do you offer an extended warranty plan for three years?',
  'What is your company registration number?',
  'Can I trade in my old phone for credit?',
  'Do you ship internationally to the United Kingdom?',
  'What are your customer service opening hours?',
  'Is there a student discount programme?',
  'Who is the CEO of NovaMart?',
  'What is the recipe for jollof rice?',
];

// ---------------------------------------------------------------- probe workflow
function buildProbe() {
  const agent = JSON.parse(fs.readFileSync(path.join(HERE, 'agent.deploy.json'), 'utf8'));
  const pick = (n) => JSON.parse(JSON.stringify(agent.nodes.find((x) => x.name === n)));

  // Reuse the real nodes verbatim, changing only what must change:
  //  - the question comes from the webhook body instead of the Config node
  //  - no error branches; a failure here should be loud
  const embed = pick('Embed Question');
  embed.position = [240, 0];
  embed.parameters.jsonBody = embed.parameters.jsonBody.replace('$json.question', '$json.body.q');
  delete embed.onError;

  const search = pick('Search KB');
  search.position = [480, 0];
  search.parameters.jsonBody = search.parameters.jsonBody
    .replace("$('Config').first().json.topK", '5');
  delete search.onError;

  return {
    name: PROBE_NAME,
    settings: { executionOrder: 'v1' },
    nodes: [
      {
        id: 'hook', name: 'Probe', type: 'n8n-nodes-base.webhook', typeVersion: 2.1,
        position: [0, 0], webhookId: 'f6a9b7c3-1e2d-4f35-8a6b-0c9d2e4f6789',
        parameters: { httpMethod: 'POST', path: PROBE_PATH, responseMode: 'responseNode', options: {} },
      },
      embed,
      search,
      {
        id: 'score', name: 'Extract Score', type: 'n8n-nodes-base.code', typeVersion: 2,
        position: [720, 0],
        parameters: {
          mode: 'runOnceForAllItems',
          jsCode: [
            'const pts = $input.first().json?.result?.points ?? [];',
            'return [{ json: {',
            "  q: $('Probe').first().json.body.q,",
            '  topScore: pts.length ? pts[0].score : 0,',
            '  top: pts.slice(0, 3).map((p) => ({',
            '    score: Number(p.score.toFixed(4)),',
            "    source: p.payload?.metadata?.source ?? '?',",
            '  })),',
            '}, pairedItem: { item: 0 } }];',
          ].join('\n'),
        },
      },
      {
        id: 'respond', name: 'Respond', type: 'n8n-nodes-base.respondToWebhook',
        typeVersion: 1.5, position: [960, 0],
        parameters: { respondWith: 'firstIncomingItem', options: {} },
      },
    ],
    connections: {
      Probe: { main: [[{ node: 'Embed Question', type: 'main', index: 0 }]] },
      'Embed Question': { main: [[{ node: 'Search KB', type: 'main', index: 0 }]] },
      'Search KB': { main: [[{ node: 'Extract Score', type: 'main', index: 0 }]] },
      'Extract Score': { main: [[{ node: 'Respond', type: 'main', index: 0 }]] },
    },
  };
}

async function ask(q) {
  const r = await fetch(`${e.N8N_API_URL}/webhook/${PROBE_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ q }), signal: AbortSignal.timeout(120000),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`probe ${r.status}: ${t.slice(0, 300)}`);
  return JSON.parse(t);
}

async function main() {
  if (process.argv.includes('--cleanup')) {
    const p = await findProbe();
    if (!p) return console.log('probe not present');
    await api('POST', `/workflows/${p.id}/deactivate`).catch(() => {});
    await api('DELETE', `/workflows/${p.id}`);
    return console.log(`deleted probe ${p.id}`);
  }

  let probe = await findProbe();
  const wf = buildProbe();
  const body = { name: wf.name, nodes: wf.nodes, connections: wf.connections, settings: wf.settings };
  if (probe) { await api('PUT', `/workflows/${probe.id}`, body); }
  else { probe = await api('POST', '/workflows', body); }
  await api('POST', `/workflows/${probe.id}/activate`);
  console.log(`probe ${probe.id} active\n`);

  const rows = [];
  for (const [label, list] of [['covered', COVERED], ['uncovered', UNCOVERED]]) {
    for (const q of list) {
      let res;
      try { res = await ask(q); }
      catch (err) { console.error(`  FAILED "${q}": ${err.message}`); continue; }
      rows.push({ label, q, score: res.topScore, source: res.top?.[0]?.source ?? '-' });
      console.log(`${label.padEnd(9)} ${res.topScore.toFixed(4)}  ${q}`);
    }
  }

  const cov = rows.filter((r) => r.label === 'covered').map((r) => r.score).sort((a, b) => a - b);
  const unc = rows.filter((r) => r.label === 'uncovered').map((r) => r.score).sort((a, b) => b - a);
  console.log('\n---');
  console.log(`covered:   min ${cov[0]?.toFixed(4)}  max ${cov.at(-1)?.toFixed(4)}`);
  console.log(`uncovered: max ${unc[0]?.toFixed(4)}  min ${unc.at(-1)?.toFixed(4)}`);

  const gap = cov[0] - unc[0];
  if (gap > 0) {
    const floor = +(unc[0] + gap / 2).toFixed(3);
    console.log(`\nCLEAN SEPARATION. gap=${gap.toFixed(4)} -> SCORE_FLOOR = ${floor}`);
  } else {
    const overlapping = rows.filter((r) => r.label === 'uncovered' && r.score >= cov[0]);
    console.log(`\nOVERLAP of ${Math.abs(gap).toFixed(4)} - no threshold separates these cleanly.`);
    console.log('Uncovered questions scoring above the weakest covered question:');
    for (const r of overlapping) console.log(`  ${r.score.toFixed(4)}  ${r.q}  -> ${r.source}`);
    console.log('\nPick a floor from the trade-off: higher = fewer wrong answers, more escalations.');
  }

  fs.writeFileSync(path.join(HERE, 'calibration.json'), JSON.stringify(rows, null, 2));
  console.log('\nwrote calibration.json');
}

main().catch((x) => { console.error(x.message); process.exit(1); });
