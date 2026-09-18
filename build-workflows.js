/**
 * Generates the two "Business Knowledge + Customer Support RAG" workflow JSON files.
 *
 * Every typeVersion and parameter name below was read from the node source inside the
 * running n8n container (2.32.6), not from memory. Findings that shaped this build:
 *
 *   - telegramTrigger versions [1..1.5], default 1.5; telegram versions [1,1.1,1.2]
 *   - telegram `additionalFields.appendAttribution` DEFAULTS TO TRUE at >= 1.1
 *     (GenericFunctions.js:28). Left unset, every customer reply carries an n8n footer.
 *   - sendAndWait has ONE output. Approval -> {json:{data:{approved:bool}}};
 *     freeText -> {json:{data:{text:string}}}  (utils/sendAndWait/utils.js:400,424)
 *   - chatApproval (in-chat buttons) exists for responseType 'approval' ONLY, and
 *     requires the instance to be reachable over public HTTPS (Telegram/hitl/descriptions.js)
 *   - outputParserStructured 1.3 reads `inputSchema` (NOT `jsonSchema`, which is <= 1.1)
 *     when schemaType === 'manual'
 *   - memoryPostgresChat 1.4 takes sessionIdType 'fromInput'|'customKey' + sessionKey.
 *     There is no sessionId on a Telegram update, so customKey is mandatory here.
 *   - vectorStoreQdrant >= 1.3 derives the LLM-visible tool name from the NODE NAME via
 *     nodeNameToToolName(); the `toolName` parameter is dead.
 *   - documentDefaultDataLoader 1.1 `options.metadata.metadataValues[]` is how chunks get
 *     a real source name. Without it, metadata.source is the literal string "blob".
 *   - postgres 2.7 `options.queryReplacement`: at nodeVersion >= 2.5 a single expression
 *     resolving to an ARRAY is pushed element-wise, so values containing commas survive
 *     (executeQuery.operation.js:56-63). A comma-separated string would corrupt questions.
 *     Elements that are `undefined` are SKIPPED, silently shifting $1..$n - hence the
 *     `?? null` on every element below.
 *   - if 2.3 uses filter version 3.
 */
const fs = require('fs');

// ---------------------------------------------------------------- config
const CRED = {
  qdrant:     { id: 'oK4lfXuPo4d34x9b', name: 'Local Qdrant' },
  embeddings: { id: 'q8MtFXqKnz9NUi9M', name: 'OpenRouter (OpenAI-compatible)' },
  openrouter: { id: 'zrETA1O6eoO0xBUF', name: 'Lord Bruts OpenRouter' },
  postgres:   { id: 'ZsaQcex9vfGYchBl', name: 'RAG Assistant Postgres' },
  telegram:   { id: '__TELEGRAM_CRED_ID__', name: 'Support Bot (Telegram)' },
};

const COLLECTION      = 'business_kb';   // NOT `documents` - that holds an unrelated medical textbook
const EMBEDDING_MODEL = 'openai/text-embedding-3-small';
const CHAT_MODEL      = 'deepseek/deepseek-v4-pro';
const CHUNK_SIZE      = 1000;
const CHUNK_OVERLAP   = 200;
const TOP_K           = 5;
const MEMORY_TABLE    = 'support_chat_histories';
const QDRANT_BASE     = 'http://host.docker.internal:6333'; // container-name DNS does not work here
const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';

// CALIBRATED 2026-08-20 against 10 covered + 10 uncovered questions (calibration.json).
// Covered scored 0.3512-0.6093; uncovered 0.0918-0.5328. The ranges OVERLAP, so no floor
// separates them - three topically-adjacent misses ("who is the CEO", "student discount",
// "opening hours") outscore the weakest real question. That is Gate 2's job, not Gate 1's.
//
// So Gate 1 is tuned as a cheap noise filter that must never reject a real question:
// 0.30 sits 0.05 below the weakest covered question and above the highest cleanly-
// rejectable miss (0.2982). On this set it rejects 6 of 10 misses with no LLM call and
// passes all 10 real questions through.
//
// Re-run `node calibrate.js` whenever the knowledge base changes materially - this was
// measured against only 6 chunks from 5 one-page documents.
const SCORE_FLOOR = 0.30;

// Placeholders substituted at deploy time; real ids never enter the committed export.
const OPERATOR_CHAT_ID = '__OPERATOR_CHAT_ID__';
const APPROVER_IDS     = '__APPROVER_IDS__';

// One slug definition, shared by the purge filter and the Code node, so they cannot drift.
const slugExpr = (src) =>
  src + ".toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')";

// ================================================================ ingest
const ingest = {
  name: 'Support · Ingest Knowledge',
  settings: { executionOrder: 'v1' },
  nodes: [
    {
      id: 'form-trigger', name: 'Upload Knowledge',
      type: 'n8n-nodes-base.formTrigger', typeVersion: 2.6, position: [0, 0],
      webhookId: 'c3d6e4a0-9d5b-4a13-be4c-8f7b0a2d3456',
      parameters: {
        formTitle: 'Add to the business knowledge base',
        formDescription:
          'Upload a PDF. It is split into chunks, embedded, and stored in Qdrant so the ' +
          'support bot can answer from it. Re-uploading the same title replaces the old version.',
        formFields: { values: [
          { fieldLabel: 'Document Title', fieldType: 'text', requiredField: true,
            placeholder: 'e.g. Refund Policy 2026' },
          { fieldLabel: 'Category', fieldType: 'dropdown', requiredField: true,
            // Matches the NovaMart document set exactly. These strings land verbatim in
            // metadata.category on every chunk, so changing one orphans previously
            // ingested chunks under the old label - re-upload those documents if you do.
            fieldOptions: { values: [
              { option: 'Products' }, { option: 'Pricing' }, { option: 'Policies' },
              { option: 'Shipping' }, { option: 'General' },
            ] } },
          { fieldLabel: 'Document', fieldType: 'file',
            acceptFileTypes: '.pdf', multipleFiles: false, requiredField: true },
        ] },
        options: {},
      },
    },
    {
      // Deletes chunks from a previous upload of the same title, so re-uploading replaces
      // rather than duplicates (the gap called out in RAG-EXPLAINED section 9).
      // neverError: a 404 on the very first upload (collection not created yet) is an
      // expected state, not a failure.
      id: 'purge', name: 'Purge Old Version',
      type: 'n8n-nodes-base.httpRequest', typeVersion: 4.4, position: [240, 0],
      parameters: {
        method: 'POST',
        url: QDRANT_BASE + '/collections/' + COLLECTION + '/points/delete?wait=true',
        sendBody: true,
        specifyBody: 'json',
        jsonBody:
          "={{ JSON.stringify({ filter: { must: [ { key: 'metadata.doc_id', match: { value: " +
          slugExpr("$json['Document Title']") + ' } } ] } }) }}',
        options: { response: { response: { neverError: true } } },
      },
    },
    {
      // The HTTP node above replaces the item with its response body, dropping the uploaded
      // PDF. No expression can restore binary, so this Code node re-attaches it and publishes
      // the three metadata values the loader needs. The one unavoidable Code node here.
      id: 'restore', name: 'Restore Upload',
      type: 'n8n-nodes-base.code', typeVersion: 2, position: [480, 0],
      parameters: {
        mode: 'runOnceForAllItems',
        jsCode: [
          "const upload = $('Upload Knowledge').first();",
          "const title = upload.json['Document Title'];",
          '',
          'return [{',
          '  json: {',
          '    source: title,',
          "    category: upload.json['Category'],",
          '    doc_id: ' + slugExpr('title') + ',',
          '  },',
          '  binary: upload.binary,',
          '  pairedItem: { item: 0 },',
          '}];',
        ].join('\n'),
      },
    },
    {
      id: 'qdrant-insert', name: 'Store in Knowledge Base',
      type: '@n8n/n8n-nodes-langchain.vectorStoreQdrant', typeVersion: 1.3, position: [740, 0],
      parameters: {
        mode: 'insert',
        // resourceLocator in 'id' mode: insert auto-creates the collection, and the 'list'
        // picker cannot select one that does not exist yet.
        qdrantCollection: { __rl: true, mode: 'id', value: COLLECTION },
        options: {},
      },
      credentials: { qdrantApi: CRED.qdrant },
    },
    {
      // Must stay byte-identical to the agent workflow's Embeddings node. A different model
      // means a different vector space and retrieval fails SILENTLY.
      id: 'embeddings', name: 'Embeddings',
      type: '@n8n/n8n-nodes-langchain.embeddingsOpenAi', typeVersion: 1.2, position: [600, 240],
      parameters: { model: EMBEDDING_MODEL, options: {} },
      credentials: { openAiApi: CRED.embeddings },
    },
    {
      // typeVersion pinned to 1.1: `textSplittingMode` exists ONLY there and is silently
      // ignored on any other version, which would hand you default splitting.
      id: 'pdf-loader', name: 'PDF Loader',
      type: '@n8n/n8n-nodes-langchain.documentDefaultDataLoader', typeVersion: 1.1, position: [820, 240],
      parameters: {
        dataType: 'binary',
        binaryMode: 'allInputData',   // don't depend on the form's binary key name
        loader: 'pdfLoader',
        textSplittingMode: 'custom',
        options: {
          splitPages: true,
          // THE upgrade over the old build: without this, metadata.source is the literal
          // string "blob" and a citation could only ever be a bare page number.
          metadata: { metadataValues: [
            { name: 'source',   value: "={{ $('Restore Upload').first().json.source }}" },
            { name: 'category', value: "={{ $('Restore Upload').first().json.category }}" },
            { name: 'doc_id',   value: "={{ $('Restore Upload').first().json.doc_id }}" },
          ] },
        },
      },
    },
    {
      id: 'splitter', name: 'Chunk Splitter',
      type: '@n8n/n8n-nodes-langchain.textSplitterRecursiveCharacterTextSplitter',
      typeVersion: 1, position: [820, 460],
      parameters: { chunkSize: CHUNK_SIZE, chunkOverlap: CHUNK_OVERLAP, options: {} },
    },
  ],
  connections: {
    'Upload Knowledge':  { main:            [[{ node: 'Purge Old Version',       type: 'main',            index: 0 }]] },
    'Purge Old Version': { main:            [[{ node: 'Restore Upload',          type: 'main',            index: 0 }]] },
    'Restore Upload':    { main:            [[{ node: 'Store in Knowledge Base', type: 'main',            index: 0 }]] },
    'Embeddings':        { ai_embedding:    [[{ node: 'Store in Knowledge Base', type: 'ai_embedding',    index: 0 }]] },
    'PDF Loader':        { ai_document:     [[{ node: 'Store in Knowledge Base', type: 'ai_document',     index: 0 }]] },
    'Chunk Splitter':    { ai_textSplitter: [[{ node: 'PDF Loader',              type: 'ai_textSplitter', index: 0 }]] },
  },
};

// ================================================================ agent
const SYSTEM_MESSAGE = [
  'You are the customer support assistant for this business. You answer strictly from the',
  'business knowledge base, and you are judged on honesty, not on sounding helpful.',
  '',
  'Rules:',
  '1. Passages retrieved for this question are already in the user message. Read them first.',
  '2. Call the `search_kb` tool when the supplied passages are not enough, when the question',
  '   has several parts, or when a follow-up refers to something not in them. Never answer',
  '   from prior knowledge - only from retrieved text.',
  '3. Cite every claim. Each retrieved passage carries `source` (the document title) and',
  '   `loc.pageNumber`. Put them in the `citations` array.',
  '4. Set `confidence` honestly:',
  '   - "high"   the retrieved text directly and completely answers the question',
  '   - "medium" it partly answers it, or you had to infer a step',
  '   - "low"    it is related but does not actually answer it',
  '   Do not inflate this. An escalated question costs the business far less than a',
  '   confident wrong answer to a customer.',
  '5. Set `needs_human` to true for anything the knowledge base cannot settle: account',
  '   specifics, refunds or payments for a named customer, complaints, legal or medical',
  '   questions, or anything where being wrong causes real harm.',
  '6. If the passages do not answer the question, say so plainly in `answer`, set',
  '   `confidence` to "low", and leave `citations` empty. Do not fill the gap.',
  '7. Write `answer` as a direct reply to the customer: plain text, no markdown, warm and',
  '   brief. It is sent to them verbatim.',
].join('\n');

const ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    answer:      { type: 'string', description: 'The reply to send the customer, plain text.' },
    confidence:  { type: 'string', enum: ['high', 'medium', 'low'] },
    needs_human: { type: 'boolean', description: 'True if a human must handle this.' },
    citations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'Document title from metadata.source' },
          page:   { type: 'number', description: 'Page number from metadata.loc.pageNumber' },
        },
        required: ['source'],
      },
    },
  },
  required: ['answer', 'confidence', 'needs_human', 'citations'],
};

// Every escalation path funnels into one Log Ticket node, so each path first normalises
// itself to the same three fields. Three Set nodes converging on a shared consumer is a
// union-type normaliser, not the "Set feeding one node" antipattern.
const mark = (id, name, pos, reason, draft, conf) => ({
  id, name, type: 'n8n-nodes-base.set', typeVersion: 3.5, position: pos,
  parameters: {
    mode: 'manual',
    assignments: { assignments: [
      { id: 'a1', name: 'escalation_reason', type: 'string', value: reason },
      { id: 'a2', name: 'draft_answer',      type: 'string', value: draft },
      { id: 'a3', name: 'confidence',        type: 'string', value: conf },
    ] },
    includeOtherFields: false,
    options: {},
  },
});

// chatId / question / operator ids all come from Config, which is the single place to
// retune the bot. Referenced by 9 downstream nodes, so it is a legitimate Set node.
const cfg = (field) => "$('Config').first().json." + field;
// sendAndWait HARDCODES parse_mode: 'Markdown' (Telegram/GenericFunctions.js:180) and only
// HTML-escapes the message - it does NOT escape Markdown syntax. A customer question or an
// LLM draft containing an unmatched _ * ` or [ therefore makes Telegram reject the ENTIRE
// escalation with "can't parse entities", and the operator silently never receives the
// ticket. Every interpolated value in a sendAndWait message goes through this.
const md = (expr) => "String(" + expr + " ?? '').replace(/[_*`\\[\\]]/g, '\\\\$&')";

const telegramSend = (id, name, pos, chatIdExpr, textExpr) => ({
  id, name, type: 'n8n-nodes-base.telegram', typeVersion: 1.2, position: pos,
  parameters: {
    // No parse_mode: model prose containing a stray _ or * makes Telegram reject the whole
    // message with "can't parse entities", which would look like the bot going silent.
    chatId: chatIdExpr,
    text: textExpr,
    additionalFields: { appendAttribution: false },
  },
  credentials: { telegramApi: CRED.telegram },
  onError: 'continueErrorOutput',
});

const agent = {
  name: 'Support · Telegram Agent',
  settings: { executionOrder: 'v1' },
  nodes: [
    {
      id: 'tg-trigger', name: 'Telegram Trigger',
      type: 'n8n-nodes-base.telegramTrigger', typeVersion: 1.5, position: [0, 0],
      webhookId: 'd4e7f5b1-ae6c-4b24-cf5d-9a8c1b3e4567',
      parameters: { updates: ['message'], additionalFields: {} },
      credentials: { telegramApi: CRED.telegram },
    },
    {
      // Drops non-text messages, bot chatter and slash commands before they cost an
      // embedding call. Telegram Trigger has no built-in allowlist.
      id: 'guard', name: 'Guard',
      type: 'n8n-nodes-base.if', typeVersion: 2.3, position: [220, 0],
      parameters: {
        conditions: {
          options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 3 },
          combinator: 'and',
          conditions: [
            { id: 'g1', leftValue: '={{ $json.message.text }}',
              rightValue: '', operator: { type: 'string', operation: 'notEmpty', singleValue: true } },
            { id: 'g2', leftValue: '={{ $json.message.text }}',
              rightValue: '/', operator: { type: 'string', operation: 'notStartsWith' } },
            { id: 'g3', leftValue: '={{ $json.message.from.is_bot }}',
              rightValue: false, operator: { type: 'boolean', operation: 'false', singleValue: true } },
          ],
        },
        options: { looseTypeValidation: true },
      },
    },
    {
      id: 'config', name: 'Config',
      type: 'n8n-nodes-base.set', typeVersion: 3.5, position: [460, -60],
      parameters: {
        mode: 'manual',
        assignments: { assignments: [
          { id: 'c1', name: 'chatId',     type: 'number', value: '={{ $json.message.chat.id }}' },
          { id: 'c2', name: 'question',   type: 'string', value: '={{ $json.message.text }}' },
          { id: 'c3', name: 'userLabel',  type: 'string',
            value: "={{ $json.message.from.username ? '@' + $json.message.from.username : ($json.message.from.first_name || 'unknown') }}" },
          { id: 'c4', name: 'scoreFloor', type: 'number', value: SCORE_FLOOR },
          { id: 'c5', name: 'topK',       type: 'number', value: TOP_K },
          { id: 'c6', name: 'operatorChatId', type: 'string', value: OPERATOR_CHAT_ID },
          { id: 'c7', name: 'approverIds',    type: 'string', value: APPROVER_IDS },
        ] },
        includeOtherFields: false,
        options: {},
      },
    },
    {
      // openAiApi imposes no URL restriction - its authenticate() only sets the Bearer
      // header (OpenAiApi.credentials.js:74), so it works verbatim against OpenRouter.
      id: 'embed-q', name: 'Embed Question',
      type: 'n8n-nodes-base.httpRequest', typeVersion: 4.4, position: [700, -60],
      parameters: {
        method: 'POST',
        url: OPENROUTER_BASE + '/embeddings',
        authentication: 'predefinedCredentialType',
        nodeCredentialType: 'openAiApi',
        sendBody: true,
        specifyBody: 'json',
        jsonBody: "={{ JSON.stringify({ model: '" + EMBEDDING_MODEL + "', input: $json.question }) }}",
        options: {},
      },
      credentials: { openAiApi: CRED.embeddings },
      retryOnFail: true, maxTries: 2, waitBetweenTries: 2000,
      onError: 'continueErrorOutput',
    },
    {
      id: 'search-kb', name: 'Search KB',
      type: 'n8n-nodes-base.httpRequest', typeVersion: 4.4, position: [940, -60],
      parameters: {
        method: 'POST',
        url: QDRANT_BASE + '/collections/' + COLLECTION + '/points/query',
        sendBody: true,
        specifyBody: 'json',
        // No neverError here: a 404 means the collection was never ingested, which is a
        // real misconfiguration and should reach the system-error path loudly.
        jsonBody: '={{ JSON.stringify({ query: $json.data[0].embedding, limit: ' +
          cfg('topK') + ', with_payload: true }) }}',
        options: {},
      },
      retryOnFail: true, maxTries: 2, waitBetweenTries: 2000,
      onError: 'continueErrorOutput',
    },
    {
      id: 'score-gate', name: 'Score Gate',
      type: 'n8n-nodes-base.code', typeVersion: 2, position: [1180, -60],
      parameters: {
        mode: 'runOnceForAllItems',
        jsCode: [
          "const cfg = $('Config').first().json;",
          'const points = $input.first().json?.result?.points ?? [];',
          '',
          'const chunks = points.map((p) => ({',
          "  score:    p.score ?? 0,",
          "  content:  p.payload?.content ?? '',",
          "  source:   p.payload?.metadata?.source ?? 'unknown',",
          '  category: p.payload?.metadata?.category ?? null,',
          '  page:     p.payload?.metadata?.loc?.pageNumber ?? null,',
          '}));',
          '',
          '// Qdrant returns points already sorted by descending score.',
          'const topScore = chunks.length ? chunks[0].score : 0;',
          '',
          'const contextBlock = chunks',
          "  .map((c, i) => `[${i + 1}] ${c.source}${c.page ? ` (p. ${c.page})` : ''}\\n${c.content}`)",
          "  .join('\\n\\n---\\n\\n')",
          '  .slice(0, 6000);',
          '',
          '// pairedItem is mandatory: this node collapses N points to 1 item, and without it',
          "// every downstream $('Node').item reference loses the trail.",
          'return [{',
          '  json: {',
          '    question: cfg.question,',
          '    chatId: cfg.chatId,',
          '    userLabel: cfg.userLabel,',
          '    topScore,',
          '    passedRetrievalGate: topScore >= cfg.scoreFloor,',
          '    matchCount: chunks.length,',
          '    sources: chunks.map((c) => ({ source: c.source, page: c.page, score: c.score })),',
          '    contextBlock,',
          '  },',
          '  pairedItem: { item: 0 },',
          '}];',
        ].join('\n'),
      },
      onError: 'continueErrorOutput',
    },
    {
      // GATE 1 - deterministic. Rejects here cost one embedding call and no LLM call at all.
      id: 'gate1', name: 'Relevant Docs Found?',
      type: 'n8n-nodes-base.if', typeVersion: 2.3, position: [1420, -60],
      parameters: {
        conditions: {
          options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 3 },
          combinator: 'and',
          conditions: [
            { id: 'r1', leftValue: '={{ $json.passedRetrievalGate }}',
              rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } },
          ],
        },
        options: {},
      },
    },
    {
      id: 'support-agent', name: 'Support Agent',
      type: '@n8n/n8n-nodes-langchain.agent', typeVersion: 3.1, position: [1680, -160],
      parameters: {
        promptType: 'define',
        text: [
          '=Customer question: {{ $json.question }}',
          '',
          'Passages retrieved from the knowledge base (top match score {{ $json.topScore.toFixed(3) }}):',
          '{{ $json.contextBlock }}',
        ].join('\n'),
        hasOutputParser: true,
        options: { systemMessage: SYSTEM_MESSAGE },
      },
      onError: 'continueErrorOutput',
    },
    {
      id: 'chat-model', name: 'OpenRouter Chat Model',
      type: '@n8n/n8n-nodes-langchain.lmChatOpenRouter', typeVersion: 1, position: [1500, 120],
      parameters: { model: CHAT_MODEL, options: {} },
      credentials: { openRouterApi: CRED.openrouter },
    },
    {
      // customKey is MANDATORY: a Telegram update carries no sessionId, so 'fromInput'
      // would collapse every customer into one shared conversation - wrong, and a leak.
      id: 'memory', name: 'Support Memory',
      type: '@n8n/n8n-nodes-langchain.memoryPostgresChat', typeVersion: 1.4, position: [1660, 120],
      parameters: {
        sessionIdType: 'customKey',
        sessionKey: "={{ $('Telegram Trigger').first().json.message.chat.id }}",
        tableName: MEMORY_TABLE,
        contextWindowLength: 6,
      },
      credentials: { postgres: CRED.postgres },
    },
    {
      // The LLM-visible tool name comes from THIS NODE NAME (nodeNameToToolName) at
      // typeVersion >= 1.3. The system message says `search_kb` - keep them in sync.
      id: 'kb-tool', name: 'search_kb',
      type: '@n8n/n8n-nodes-langchain.vectorStoreQdrant', typeVersion: 1.3, position: [1840, 120],
      parameters: {
        mode: 'retrieve-as-tool',
        toolDescription:
          'Search the business knowledge base for passages relevant to a customer question. ' +
          'Input should be a natural-language search query. Returns the most similar chunks ' +
          'along with their document title (metadata.source), category, and page number.',
        qdrantCollection: { __rl: true, mode: 'id', value: COLLECTION },
        topK: TOP_K,
        includeDocumentMetadata: true,
        options: {},
      },
      credentials: { qdrantApi: CRED.qdrant },
    },
    {
      // Byte-identical to the ingest workflow's Embeddings node. See the note there.
      id: 'embeddings-q', name: 'Embeddings',
      type: '@n8n/n8n-nodes-langchain.embeddingsOpenAi', typeVersion: 1.2, position: [1840, 340],
      parameters: { model: EMBEDDING_MODEL, options: {} },
      credentials: { openAiApi: CRED.embeddings },
    },
    {
      // schemaType 'manual' + inputSchema, so the confidence enum is actually enforced.
      // At typeVersion 1.3 the parameter is `inputSchema`; `jsonSchema` is <= 1.1 only.
      id: 'answer-schema', name: 'Answer Schema',
      type: '@n8n/n8n-nodes-langchain.outputParserStructured', typeVersion: 1.3, position: [2020, 120],
      parameters: {
        schemaType: 'manual',
        autoFix: true,
        inputSchema: JSON.stringify(ANSWER_SCHEMA, null, 2),
      },
    },
    {
      // GATE 2. NOTE $json.output.* - a structured output parser nests under `output`
      // exactly like a plain Agent response. Reading $json.confidence returns undefined
      // with no error, which would silently pass every answer.
      id: 'gate2', name: 'Answer Trustworthy?',
      type: 'n8n-nodes-base.if', typeVersion: 2.3, position: [1940, -160],
      parameters: {
        conditions: {
          options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 3 },
          combinator: 'and',
          conditions: [
            { id: 't1', leftValue: '={{ $json.output.confidence }}', rightValue: 'high',
              operator: { type: 'string', operation: 'equals' } },
            { id: 't2', leftValue: '={{ $json.output.needs_human }}', rightValue: false,
              operator: { type: 'boolean', operation: 'false', singleValue: true } },
            { id: 't3', leftValue: '={{ ($json.output.citations || []).length }}', rightValue: 0,
              operator: { type: 'number', operation: 'gt' } },
          ],
        },
        options: {},
      },
    },
    telegramSend('send-answer', 'Send Answer', [2200, -260], '={{ ' + cfg('chatId') + ' }}',
      "={{ $json.output.answer + ($json.output.citations.length ? '\\n\\n\\u2014 ' + " +
      "$json.output.citations.map(c => c.page ? c.source + ' (p. ' + c.page + ')' " +
      ": c.source).join('; ') : '') }}"),

    // ---------------- escalation ----------------
    mark('mark-nodocs', 'Mark · No Relevant Docs', [1680, 60], 'no_relevant_docs', '', ''),
    mark('mark-lowconf', 'Mark · Low Confidence', [2200, -60], 'low_confidence',
      '={{ $json.output.answer }}', '={{ $json.output.confidence }}'),
    {
      id: 'log-ticket', name: 'Log Ticket',
      type: 'n8n-nodes-base.postgres', typeVersion: 2.7, position: [2460, 60],
      parameters: {
        operation: 'executeQuery',
        query: [
          'INSERT INTO support_tickets',
          '  (telegram_chat_id, telegram_user, question, top_score, retrieved_context,',
          '   draft_answer, confidence, escalation_reason)',
          'VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          'RETURNING id;',
        ].join('\n'),
        // Single expression resolving to an array -> each element becomes one $n, so a
        // question containing commas is NOT split. `?? null` everywhere because an
        // `undefined` element is skipped, which would shift every later placeholder.
        options: { queryReplacement: '={{ [' + [
          cfg('chatId') + ' ?? null',
          cfg('userLabel') + ' ?? null',
          cfg('question') + ' ?? null',
          "$('Score Gate').first().json.topScore ?? null",
          "$('Score Gate').first().json.contextBlock ?? null",
          '($json.draft_answer || null)',
          '($json.confidence || null)',
          '$json.escalation_reason',
        ].join(', ') + '] }}' },
      },
      credentials: { postgres: CRED.postgres },
      onError: 'continueErrorOutput',
    },
    telegramSend('tell-waiting', 'Tell Customer Waiting', [2700, 60], '={{ ' + cfg('chatId') + ' }}',
      "=I don't want to guess on this one — let me check with the team and come back to you."),
    {
      id: 'offer-operator', name: 'Offer To Operator',
      type: 'n8n-nodes-base.telegram', typeVersion: 1.2, position: [2940, 60],
      parameters: {
        operation: 'sendAndWait',
        chatId: '={{ ' + cfg('operatorChatId') + ' }}',
        message: [
          '=\u{1F514} Ticket #{{ $(\'Log Ticket\').first().json.id }} — {{ $json.escalation_reason }}',
          '',
          'From: {{ ' + md(cfg('userLabel')) + ' }}',
          'Question: {{ ' + md(cfg('question')) + ' }}',
          '',
          'Top match score: {{ $(\'Score Gate\').first().json.topScore.toFixed(3) }}',
          'Sources found: {{ ' + md("$('Score Gate').first().json.sources.map(s => s.source).join(', ')") + " || 'none' }}",
          '',
          'Draft the bot refused to send: {{ ' + md('$json.draft_answer') + " || '(none - nothing relevant retrieved)' }}",
        ].join('\n'),
        responseType: 'approval',
        approvalOptions: { values: {
          approvalType: 'double',
          approveLabel: 'I will answer this',
          disapproveLabel: 'Queue for later',
        } },
        // In-chat buttons instead of a browser link. Requires public HTTPS on this instance.
        chatApproval: true,
        chatApprovalOptions: {
          approverIds: '={{ ' + cfg('approverIds') + ' }}',
          unauthorizedReplyText: 'Only support staff can take tickets.',
          postDecisionBehavior: 'showOutcome',
        },
        options: {
          appendAttribution: false,   // defaults to true here too, same as sendMessage
          limitWaitTime: { values: {
            limitType: 'afterTimeInterval', resumeAmount: 24, resumeUnit: 'hours',
          } },
        },
      },
      credentials: { telegramApi: CRED.telegram },
      onError: 'continueErrorOutput',
    },
    {
      // sendAndWait has ONE output; the decision arrives as data.approved.
      id: 'took-it', name: 'Operator Took It?',
      type: 'n8n-nodes-base.if', typeVersion: 2.3, position: [3180, 60],
      parameters: {
        conditions: {
          options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 3 },
          combinator: 'and',
          conditions: [
            { id: 'k1', leftValue: '={{ $json.data.approved }}', rightValue: true,
              operator: { type: 'boolean', operation: 'true', singleValue: true } },
          ],
        },
        options: { looseTypeValidation: true },
      },
    },
    {
      id: 'ask-answer', name: 'Ask For Answer',
      type: 'n8n-nodes-base.telegram', typeVersion: 1.2, position: [3420, -40],
      parameters: {
        operation: 'sendAndWait',
        chatId: '={{ ' + cfg('operatorChatId') + ' }}',
        message: "=Ticket #{{ $('Log Ticket').first().json.id }} — type the reply to send " +
          '{{ ' + md(cfg('userLabel')) + ' }}. It goes to the customer verbatim.',
        responseType: 'freeText',
        options: {
          appendAttribution: false,   // defaults to true here too, same as sendMessage
          limitWaitTime: { values: {
            limitType: 'afterTimeInterval', resumeAmount: 24, resumeUnit: 'hours',
          } },
        },
      },
      credentials: { telegramApi: CRED.telegram },
      onError: 'continueErrorOutput',
    },
    telegramSend('relay', 'Relay To Customer', [3660, -40], '={{ ' + cfg('chatId') + ' }}',
      '=Answered by our team:\n\n{{ $json.data.text }}'),
    {
      id: 'close-ticket', name: 'Close Ticket',
      type: 'n8n-nodes-base.postgres', typeVersion: 2.7, position: [3900, -40],
      parameters: {
        operation: 'executeQuery',
        query: "UPDATE support_tickets SET status = 'answered', operator_answer = $1, " +
          'answered_at = now() WHERE id = $2;',
        options: { queryReplacement: "={{ [ $('Ask For Answer').first().json.data.text ?? null, " +
          "$('Log Ticket').first().json.id ] }}" },
      },
      credentials: { postgres: CRED.postgres },
      onError: 'continueErrorOutput',
    },
    {
      id: 'queue-ticket', name: 'Queue Ticket',
      type: 'n8n-nodes-base.postgres', typeVersion: 2.7, position: [3420, 180],
      parameters: {
        operation: 'executeQuery',
        query: "UPDATE support_tickets SET status = 'queued' WHERE id = $1;",
        options: { queryReplacement: "={{ [ $('Log Ticket').first().json.id ] }}" },
      },
      credentials: { postgres: CRED.postgres },
      onError: 'continueErrorOutput',
    },
    telegramSend('tell-queued', 'Tell Customer Queued', [3660, 180], '={{ ' + cfg('chatId') + ' }}',
      "=Our team will follow up with you on this shortly — thanks for your patience."),

    // ---------------- system errors ----------------
    mark('mark-error', 'Mark · System Error', [1180, 320], 'system_error', '', ''),
    {
      id: 'log-error', name: 'Log System Error',
      type: 'n8n-nodes-base.postgres', typeVersion: 2.7, position: [1420, 320],
      parameters: {
        operation: 'executeQuery',
        query: [
          'INSERT INTO support_tickets',
          '  (telegram_chat_id, telegram_user, question, escalation_reason)',
          'VALUES ($1, $2, $3, $4)',
          'RETURNING id;',
        ].join('\n'),
        options: { queryReplacement: '={{ [' + [
          cfg('chatId') + ' ?? null',
          cfg('userLabel') + ' ?? null',
          cfg('question') + ' ?? null',
          "'system_error'",
        ].join(', ') + '] }}' },
      },
      credentials: { postgres: CRED.postgres },
      onError: 'continueRegularOutput',
    },
    telegramSend('apologise', 'Apologise To Customer', [1660, 320], '={{ ' + cfg('chatId') + ' }}',
      "=Something went wrong on our side and I couldn't check that for you. Our team has been " +
      'notified and will follow up.'),
    telegramSend('alert-operator', 'Alert Operator', [1900, 320], '={{ ' + cfg('operatorChatId') + ' }}',
      "=\u{26A0} Support bot failure — ticket #{{ $('Log System Error').first().json.id ?? 'unlogged' }}\n\n" +
      'From: {{ ' + cfg('userLabel') + ' }}\nQuestion: {{ ' + cfg('question') + ' }}\n\n' +
      'The customer has been told. Check the execution log.'),
  ],
  connections: {
    'Telegram Trigger':      { main: [[{ node: 'Guard', type: 'main', index: 0 }]] },
    // Guard output 1 (false) is deliberately dead-ended: non-text, bots and slash
    // commands are dropped without costing an embedding call.
    'Guard':                 { main: [[{ node: 'Config', type: 'main', index: 0 }], []] },
    'Config':                { main: [[{ node: 'Embed Question', type: 'main', index: 0 }]] },
    'Embed Question':        { main: [
      [{ node: 'Search KB', type: 'main', index: 0 }],
      [{ node: 'Mark · System Error', type: 'main', index: 0 }],
    ] },
    'Search KB':             { main: [
      [{ node: 'Score Gate', type: 'main', index: 0 }],
      [{ node: 'Mark · System Error', type: 'main', index: 0 }],
    ] },
    'Score Gate':            { main: [
      [{ node: 'Relevant Docs Found?', type: 'main', index: 0 }],
      [{ node: 'Mark · System Error', type: 'main', index: 0 }],
    ] },
    'Relevant Docs Found?':  { main: [
      [{ node: 'Support Agent', type: 'main', index: 0 }],
      [{ node: 'Mark · No Relevant Docs', type: 'main', index: 0 }],
    ] },
    'Support Agent':         { main: [
      [{ node: 'Answer Trustworthy?', type: 'main', index: 0 }],
      [{ node: 'Mark · System Error', type: 'main', index: 0 }],
    ] },
    // The model feeds the agent AND the parser. `autoFix: true` gives outputParserStructured
    // a REQUIRED ai_languageModel input (its inputs[] is a computed expression keyed on
    // autoFix) which it uses to re-ask the model when the first response fails the schema.
    // Without it the parser throws "A Model sub-node must be connected and enabled" and the
    // agent fails on every single message.
    'OpenRouter Chat Model': { ai_languageModel: [[
      { node: 'Support Agent', type: 'ai_languageModel', index: 0 },
      { node: 'Answer Schema', type: 'ai_languageModel', index: 0 },
    ]] },
    'Support Memory':        { ai_memory:        [[{ node: 'Support Agent', type: 'ai_memory',        index: 0 }]] },
    'search_kb':             { ai_tool:          [[{ node: 'Support Agent', type: 'ai_tool',          index: 0 }]] },
    'Answer Schema':         { ai_outputParser:  [[{ node: 'Support Agent', type: 'ai_outputParser',  index: 0 }]] },
    'Embeddings':            { ai_embedding:     [[{ node: 'search_kb',     type: 'ai_embedding',     index: 0 }]] },
    'Answer Trustworthy?':   { main: [
      [{ node: 'Send Answer', type: 'main', index: 0 }],
      [{ node: 'Mark · Low Confidence', type: 'main', index: 0 }],
    ] },
    'Send Answer':           { main: [[], [{ node: 'Mark · System Error', type: 'main', index: 0 }]] },
    'Mark · No Relevant Docs': { main: [[{ node: 'Log Ticket', type: 'main', index: 0 }]] },
    'Mark · Low Confidence':   { main: [[{ node: 'Log Ticket', type: 'main', index: 0 }]] },
    'Log Ticket':            { main: [
      [{ node: 'Tell Customer Waiting', type: 'main', index: 0 }],
      [{ node: 'Mark · System Error', type: 'main', index: 0 }],
    ] },
    'Tell Customer Waiting': { main: [
      [{ node: 'Offer To Operator', type: 'main', index: 0 }],
      [{ node: 'Offer To Operator', type: 'main', index: 0 }],
    ] },
    'Offer To Operator':     { main: [
      [{ node: 'Operator Took It?', type: 'main', index: 0 }],
      [{ node: 'Mark · System Error', type: 'main', index: 0 }],
    ] },
    'Operator Took It?':     { main: [
      [{ node: 'Ask For Answer', type: 'main', index: 0 }],
      [{ node: 'Queue Ticket',   type: 'main', index: 0 }],
    ] },
    'Ask For Answer':        { main: [
      [{ node: 'Relay To Customer', type: 'main', index: 0 }],
      [{ node: 'Queue Ticket',      type: 'main', index: 0 }],
    ] },
    // Error output does NOT close the ticket: if the relay failed the customer never
    // received the answer, so it must stay open and shout.
    'Relay To Customer':     { main: [
      [{ node: 'Close Ticket', type: 'main', index: 0 }],
      [{ node: 'Mark · System Error', type: 'main', index: 0 }],
    ] },
    'Queue Ticket':          { main: [[{ node: 'Tell Customer Queued', type: 'main', index: 0 }]] },
    'Mark · System Error':     { main: [[{ node: 'Log System Error', type: 'main', index: 0 }]] },
    'Log System Error':      { main: [[{ node: 'Apologise To Customer', type: 'main', index: 0 }]] },
    'Apologise To Customer': { main: [
      [{ node: 'Alert Operator', type: 'main', index: 0 }],
      [{ node: 'Alert Operator', type: 'main', index: 0 }],
    ] },
  },
};

// ---------------------------------------------------------------- emit
// The deployable copy keeps credential ids; the committed export must not (CLAUDE.md).
function stripCreds(wf) {
  return JSON.parse(JSON.stringify(wf, (k, v) => (k === 'credentials' ? undefined : v)));
}

// Guard against the trap recorded in the parent CLAUDE.md: cross-node `.item` references
// break wherever item counts change, and Score Gate collapses N points into 1.
function assertNoItemRefs(wf) {
  const hits = [];
  JSON.stringify(wf, (k, v) => {
    if (typeof v === 'string' && v.includes(').item.json')) hits.push(v.slice(0, 90));
    return v;
  });
  if (hits.length) {
    throw new Error('Refusing to write: cross-node `.item.json` found. Use .first().\n' +
      hits.join('\n'));
  }
}

[ingest, agent].forEach(assertNoItemRefs);

fs.writeFileSync('ingest.deploy.json', JSON.stringify(ingest, null, 2));
fs.writeFileSync('agent.deploy.json', JSON.stringify(agent, null, 2));
fs.writeFileSync('ingest.workflow.json', JSON.stringify(stripCreds(ingest), null, 2));
fs.writeFileSync('agent.workflow.json', JSON.stringify(stripCreds(agent), null, 2));

const links = (wf) => Object.values(wf.connections)
  .flatMap((c) => Object.values(c)).flat().flat().length;
console.log('wrote 4 files');
console.log('ingest:', ingest.nodes.length, 'nodes /', links(ingest), 'links');
console.log('agent: ', agent.nodes.length, 'nodes /', links(agent), 'links');
