/**
 * Static checks on the generated workflow JSON, run BEFORE anything is deployed.
 *
 * These catch the class of mistake that `validate_workflow` does not: a connection or an
 * expression naming a node that does not exist. n8n accepts both silently - a dangling
 * connection is dropped on import, and `$('Typo').first()` fails only at runtime, on a
 * customer's message.
 *
 * Usage: node verify.js
 */
const fs = require('fs');

const FILES = ['ingest.workflow.json', 'agent.workflow.json'];

// Sub-node connection types: these attach to a parent's input, not a main data line.
const AI_TYPES = new Set([
  'ai_embedding', 'ai_document', 'ai_textSplitter', 'ai_languageModel',
  'ai_memory', 'ai_tool', 'ai_outputParser',
]);

// Only n8n expressions (strings starting with "=") and Code-node bodies carry references.
// Code comments are stripped first: a comment mentioning $('Node').item is documentation,
// not a live reference, and flagging it trains you to ignore the checker.
function expressionStrings(wf) {
  const out = [];
  for (const n of wf.nodes) {
    const walk = (v) => {
      if (typeof v === 'string') {
        if (v.startsWith('=')) out.push(v);
      } else if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          if (k === 'jsCode' && typeof x === 'string') {
            out.push(x.replace(/\/\/.*/g, ''));   // drop // comments
          } else walk(x);
        }
      }
    };
    walk(n.parameters);
  }
  return out;
}

let failures = 0;
const fail = (file, msg) => { console.error(`  FAIL [${file}] ${msg}`); failures++; };

for (const file of FILES) {
  const wf = JSON.parse(fs.readFileSync(file, 'utf8'));
  const names = new Set(wf.nodes.map((n) => n.name));
  console.log(`\n${file}  —  ${wf.nodes.length} nodes`);

  // 1. Duplicate node names. n8n keys connections by name, so a duplicate silently
  //    merges two nodes' wiring.
  const seen = new Set();
  for (const n of wf.nodes) {
    if (seen.has(n.name)) fail(file, `duplicate node name: ${n.name}`);
    seen.add(n.name);
  }

  // 2. Every connection endpoint - source and target - must be a real node.
  let linkCount = 0;
  const targeted = new Set();
  for (const [src, byType] of Object.entries(wf.connections)) {
    if (!names.has(src)) fail(file, `connection from unknown node: ${src}`);
    for (const [type, outputs] of Object.entries(byType)) {
      for (const branch of outputs) {
        for (const link of branch) {
          linkCount++;
          targeted.add(link.node);
          if (!names.has(link.node)) fail(file, `${src} -> unknown node: ${link.node}`);
          if (link.type !== type) fail(file, `${src} -> ${link.node}: type ${type} != ${link.type}`);
        }
      }
    }
  }
  console.log(`  ${linkCount} links`);

  // 3. Every node must be reachable. A sub-node (model, memory, tool, parser, embeddings,
  //    loader, splitter) is never a connection TARGET - it is the source of an ai_* link
  //    into its parent - so being an ai_* source counts as attached.
  const aiSources = new Set(
    Object.entries(wf.connections)
      .filter(([, byType]) => Object.keys(byType).some((t) => AI_TYPES.has(t)))
      .map(([src]) => src),
  );
  for (const n of wf.nodes) {
    const isTrigger = /trigger/i.test(n.type);
    if (!isTrigger && !targeted.has(n.name) && !aiSources.has(n.name)) {
      fail(file, `orphan node (nothing connects to it): ${n.name}`);
    }
  }

  const exprs = expressionStrings(wf);

  // 4. Every $('Node Name') reference in every expression must resolve.
  for (const e of exprs) {
    for (const m of e.matchAll(/\$\('([^']+)'\)/g)) {
      if (!names.has(m[1])) fail(file, `expression references unknown node: $('${m[1]}')`);
    }
  }

  // 5. Cross-node `.item` breaks wherever item counts change and no pairedItem is set.
  //    Score Gate collapses N points to 1, so .first() is the correct form throughout.
  for (const e of exprs) {
    if (/\)\s*\.item/.test(e)) fail(file, `cross-node .item reference: ${e.slice(0, 80)}`);
  }

  // 6. A structured-output object is nested under `output`. Reading the top level returns
  //    undefined with no error, which would silently pass every answer through the gate.
  //    Only the node consuming the agent's output can make this mistake; a Set node that
  //    republishes a field named `confidence` is then read as $json.confidence legitimately.
  const parserParent = new Set(
    Object.entries(wf.connections)
      .filter(([src]) => wf.nodes.find((n) => n.name === src)?.type.endsWith('outputParserStructured'))
      .flatMap(([, byType]) => (byType.ai_outputParser ?? []).flat().map((l) => l.node)),
  );
  const gates = Object.entries(wf.connections)
    .filter(([src]) => parserParent.has(src))
    .flatMap(([, byType]) => (byType.main ?? []).flat().map((l) => l.node));
  for (const g of gates) {
    const node = wf.nodes.find((n) => n.name === g);
    const blob = JSON.stringify(node?.parameters ?? {});
    for (const field of ['confidence', 'needs_human', 'citations', 'answer']) {
      if (blob.includes(`$json.${field}`)) {
        fail(file, `${g} reads $json.${field} - a parsed object nests under $json.output.${field}`);
      }
    }
  }

  // 6b. An output parser with autoFix has a REQUIRED ai_languageModel input - its inputs[]
  //     is a computed expression keyed on the autoFix parameter. Missing it throws
  //     "A Model sub-node must be connected and enabled" on every execution.
  const modelTargets = new Set(
    Object.values(wf.connections)
      .flatMap((byType) => (byType.ai_languageModel ?? []).flat().map((l) => l.node)),
  );
  for (const n of wf.nodes) {
    if (n.type.endsWith('outputParserStructured') && n.parameters.autoFix && !modelTargets.has(n.name)) {
      fail(file, `${n.name}: autoFix requires an ai_languageModel connection, none found`);
    }
  }

  // 7. Sub-nodes must attach to a parent that actually accepts that connection type.
  for (const [src, byType] of Object.entries(wf.connections)) {
    for (const type of Object.keys(byType)) {
      if (!AI_TYPES.has(type) && type !== 'main') fail(file, `${src}: unknown connection type ${type}`);
    }
  }

  // 8. Customer-facing Telegram sends must disable the n8n attribution footer, which
  //    defaults to TRUE at typeVersion >= 1.1.
  for (const n of wf.nodes) {
    if (n.type === 'n8n-nodes-base.telegram' && n.parameters.operation !== 'sendAndWait') {
      if (n.parameters.additionalFields?.appendAttribution !== false) {
        fail(file, `${n.name}: appendAttribution not disabled (defaults to true)`);
      }
    }
  }

  // 9. The two Embeddings nodes must use the same model, or the vector spaces differ and
  //    retrieval fails silently.
  const models = wf.nodes.filter((n) => n.type.endsWith('embeddingsOpenAi')).map((n) => n.parameters.model);
  if (new Set(models).size > 1) fail(file, `embedding models differ: ${models.join(' vs ')}`);

  // 10. No credentials in the committed export.
  if (JSON.stringify(wf).includes('"credentials"')) fail(file, 'export contains credentials');
}

// 11. Cross-file: ingest and agent must embed with the SAME model.
const modelOf = (f) => JSON.parse(fs.readFileSync(f, 'utf8')).nodes
  .filter((n) => n.type.endsWith('embeddingsOpenAi')).map((n) => n.parameters.model)[0];
const [mi, ma] = FILES.map(modelOf);
console.log(`\ncross-file embedding model: ingest=${mi} agent=${ma}`);
if (mi !== ma) fail('cross-file', `ingest embeds with ${mi} but agent queries with ${ma}`);

// 12. Cross-file: same collection.
const collOf = (f) => JSON.parse(fs.readFileSync(f, 'utf8')).nodes
  .filter((n) => n.type.endsWith('vectorStoreQdrant')).map((n) => n.parameters.qdrantCollection.value)[0];
const [ci, ca] = FILES.map(collOf);
console.log(`cross-file collection:     ingest=${ci} agent=${ca}`);
if (ci !== ca) fail('cross-file', `ingest writes ${ci} but agent reads ${ca}`);

console.log(failures === 0 ? '\nAll static checks passed.' : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
