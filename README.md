# Business Knowledge + Customer Support RAG

A customer support bot on Telegram, answering from a multi-document
business knowledge base. It refuses to guess: every answer passes a **retrieval-score gate**
and a **model self-assessment gate**, and anything failing either becomes a logged ticket
with a human operator in the loop.

Upgrade of an earlier single-document RAG build, which stays in place as the reference
implementation. The comparison table below says what changed and why.

---

## Status — live and tested

| | |
|---|---|
| `Support · Ingest Knowledge` | `u7TmNd0cHXgmiGoz` · deployed, **inactive** (activate to use the form) · 7 nodes / 6 links |
| `Support · Telegram Agent` | `1pUPUSSJjsStV5vw` · deployed, **ACTIVE** · 30 nodes / 41 links |
| `Support · Score Probe (temporary)` | `OMQzI5TYfCBkaxsf` · deployed, **inactive** — recreated by `calibrate.js` |
| Qdrant `business_kb` | **6 chunks** from 5 documents, `size: 1536`, `distance: Cosine` |
| Postgres `support_tickets` | created, owned by `rag_assistant`, 4 test rows |
| Public URL | a `cloudflared` quick tunnel — the hostname **changes on every restart**, see [Infrastructure](#infrastructure) |
| Operator buttons | **tested live 2026-12-18**: *Queue for later* → ticket `queued`; *I will answer this* → reply relayed, ticket `answered` |

Everything is verified end-to-end, including the human half of the human-in-the-loop, which
was tapped by hand on 2026-12-18. See [Operator test](#operator-test-2026-12-18).

---

## What changed from the old build

| | the single-document build | this |
|---|---|---|
| Surface | Chat Trigger (n8n's built-in test chat) | Telegram, a real customer channel |
| Knowledge | one PDF, collection `documents` | 5 PDFs + category, collection `business_kb` |
| Citations | page number only — `metadata.source` was the literal string `"blob"` | real document title + page |
| Re-upload | duplicated every chunk | purges the old version first (verified) |
| Session | Chat Trigger's `sessionId` | per-Telegram-chat `sessionKey` |
| Wrong answers | delivered confidently | caught by two gates, escalated to a human |
| Failures | silent | error branch on every fallible node |
| Gaps | invisible | every escalation logged with its reason and score |

---

## Architecture

### `Support · Ingest Knowledge` — 7 nodes / 6 links

```
Upload Knowledge  (Form: Document Title, Category, PDF)
    │
Purge Old Version  (HTTP → Qdrant delete by metadata.doc_id, neverError)
    │
Restore Upload  (Code — re-attaches the PDF binary the HTTP node dropped)
    │
Store in Knowledge Base  (Qdrant insert → business_kb)
    ├── ai_embedding ── Embeddings    openai/text-embedding-3-small
    └── ai_document ─── PDF Loader    + metadata: source, category, doc_id
                            └── ai_textSplitter ── Chunk Splitter  1000 / 200
```

### `Support · Telegram Agent` — 30 nodes / 41 links

```
Telegram Trigger  (updates: message)
    │
Guard  ── not text / bot / "/command" ──▶ dropped, costs nothing
    │
Config  (scoreFloor 0.30, topK 5, operatorChatId, approverIds, chatId, question, userLabel)
    │
Embed Question (HTTP → OpenRouter /embeddings)  →  Search KB (HTTP → Qdrant /points/query)
    │
Score Gate  (Code — topScore, contextBlock, sources)
    │
Relevant Docs Found?  ── false ────────────────────────▶ Mark · No Relevant Docs
    │ true                                                        │
Support Agent  (agent 3.1)                                        │
    ├── ai_languageModel ── OpenRouter Chat Model  deepseek/deepseek-v4-pro
    ├── ai_memory ───────── Support Memory         customKey = telegram chat id
    ├── ai_tool ─────────── search_kb              retrieve-as-tool, topK 5
    │                            └── ai_embedding ── Embeddings
    └── ai_outputParser ─── Answer Schema  ◀── ai_languageModel ── OpenRouter Chat Model
    │                       {answer, confidence, needs_human, citations}
Answer Trustworthy?  ── false ─────▶ Mark · Low Confidence ───────┤
    │ true                                                        │
Send Answer                                                       ▼
                                                            Log Ticket (RETURNING id)
                                                                  │
                                                            Tell Customer Waiting
                                                                  │
                                                            Offer To Operator
                                                            (sendAndWait, approval,
                                                             in-chat buttons, 24h limit)
                                              ┌───────────────────┴──────────────┐
                                        approved                            declined
                                              │                                  │
                                    Ask For Answer                        Queue Ticket
                                    (sendAndWait, freeText)                       │
                                    Relay To Customer            Tell Customer Queued
                                    Close Ticket
```

Error outputs from `Embed Question`, `Search KB`, `Score Gate`, `Support Agent`,
`Log Ticket`, `Offer To Operator` and every Telegram send converge on:

```
Mark · System Error ─▶ Log System Error ─▶ Apologise To Customer ─▶ Alert Operator
```

---

## The two gates, and why both are needed

`calibrate.js` measured 10 questions the knowledge base answers against 10 it does not.
**The ranges overlap. No similarity threshold separates them.**

| | min | max |
|---|---|---|
| covered (10) | 0.3512 | 0.6093 |
| uncovered (10) | 0.0918 | **0.5328** |

Three uncovered questions landed inside the covered range:

| score | question | top retrieval |
|---|---|---|
| 0.3771 | What are your customer service opening hours? | Customer FAQ |
| 0.3889 | Is there a student discount programme? | Pricing & Discounts |
| **0.5328** | Who is the CEO of NovaMart? | Pricing & Discounts |

These are the plausible-but-absent case. The embedding can say *"this question is about
pricing"*; it cannot say *"the answer is not in there"*. **Gate 1 alone would have answered
all three**, and a floor high enough to block them (>0.5328) would reject 9 of the 10 real
questions.

So the gates have different jobs:

- **Gate 1 (`scoreFloor = 0.30`)** is a cheap noise filter that must never reject a real
  question. It sits 0.05 below the weakest covered question and above the highest cleanly-
  rejectable miss (0.2982). On the calibration set it rejects 6 of 10 misses **with no LLM
  call at all**, and passes all 10 real questions.
- **Gate 2** catches what Gate 1 structurally cannot. Verified live: "Who is the CEO of
  NovaMart?" passed Gate 1 at 0.5328, and the agent returned `confidence: low,
  citations: 0` → escalated.

Re-run `node calibrate.js` whenever the knowledge base changes materially. This was measured
against only 6 chunks from 5 one-page documents; the numbers are not portable.

---

## Decisions, and why

**A new collection, not `documents`.** The old collection turned out to hold 4,539 chunks of
a 982-page medical/sonography textbook — the previous README claimed it was never created.
Business policies indexed alongside it would poison retrieval for both.

**`Restore Upload` is the one unavoidable Code node.** The HTTP purge replaces the item with
its response body, dropping the uploaded PDF, and no expression can restore binary data.

**Three `Mark ·` Set nodes converging on one `Log Ticket`.** Each escalation path normalises
itself to the same three fields, so `Log Ticket` has a single input contract instead of
defensive expressions guessing which path it is on. A union-type normaliser, not the "Set
node feeding one consumer" antipattern.

**One workflow, not a sub-workflow for escalation.** Escalation needs the chat id, question,
score, context and draft answer, all resolvable via `$('Node').first()` only inside the same
execution. Threading eight fields through a typed sub-workflow input — and putting a
`sendAndWait` in a *child* execution the parent then waits on — adds failure modes without
removing any.

**No `parse_mode` on customer messages.** Model prose containing a stray `_` or `*` makes
Telegram reject the whole message with `can't parse entities`, and the bot would look like it
had gone silent. Plain text always delivers. (Operator messages get no such choice — see the
traps below.)

**`continueErrorOutput`, never `continueRegularOutput`.** An item emitted from a node that
failed under `continueRegularOutput` carries the failure with it, and the next node with an
error output routes it to the error branch even though it succeeded. The one exception is
`Log System Error`, whose two outputs both converge on the same node so it cannot mislead.

---

## Traps

Read out of the running container (n8n 2.32.6) or hit during live testing.

### Found by reading node source

- **`appendAttribution` defaults to `true`** at telegram typeVersion ≥ 1.1
  (`GenericFunctions.js:28`) — for `sendMessage` *and* `sendAndWait`. Unset, every message
  carries an n8n footer. [verify.js](verify.js) fails the build if a customer-facing send omits it.
- **`sendAndWait` has ONE output**, not two. The decision arrives as `$json.data.approved`
  (boolean) or `$json.data.text` (`utils/sendAndWait/utils.js:400,424`). An IF node branches.
- **`chatApproval` works for `responseType: 'approval'` only**, and requires public HTTPS.
- **`outputParserStructured` 1.3 reads `inputSchema`**, not `jsonSchema` (≤ 1.1 only).
- **A structured output object nests under `output`.** `$json.output.confidence`, never
  `$json.confidence` — the top level returns `undefined` with no error.
- **`memoryPostgresChat` needs `sessionIdType: 'customKey'` here.** A Telegram update carries
  no `sessionId`, so the default would collapse every customer into one shared conversation.
- **`vectorStoreQdrant` ≥ 1.3 derives the tool name from the NODE NAME.** The node is named
  `search_kb` and the system prompt says `search_kb`.
- **`documentDefaultDataLoader` `textSplittingMode` exists only at `@version: 1.1`.**
- **Postgres `queryReplacement` splits a plain string on commas** — an expression resolving
  to an **array** is the only form that survives a question containing a comma
  (`executeQuery.operation.js:56-63`). `undefined` elements are *skipped*, shifting `$1..$n`.
- **The `openAiApi` credential imposes no URL restriction** (`OpenAiApi.credentials.js:74`),
  so `predefinedCredentialType` works verbatim against OpenRouter. Confirmed by live call.

### Found the hard way, during testing

- **`autoFix: true` gives the output parser a REQUIRED `ai_languageModel` input.** Its
  `inputs[]` is a computed expression keyed on `autoFix`. Without a model wired to the
  *parser* (not just the agent), every single message fails with "A Model sub-node must be
  connected and enabled". `verify.js` now checks this.
- **`sendAndWait` HARDCODES `parse_mode: 'Markdown'`** (`GenericFunctions.js:180`) and only
  HTML-escapes the message — it does not escape Markdown. A customer question containing an
  unmatched `_ * [` or backtick makes Telegram reject the **entire escalation**, so the
  operator silently never receives the ticket. Every interpolated value in a `sendAndWait`
  message now goes through the `md()` escaper in [build-workflows.js](build-workflows.js).
- **TelegramTrigger ≥ v2 authenticates callers.** It registers a secret with `setWebhook` and
  403s anything without a matching `X-Telegram-Bot-Api-Secret-Token`. It is
  `` `${workflowId}_${nodeId}` `` stripped to `[A-Za-z0-9_-]`
  (`GenericFunctions.js:161`). Good news: the publicly-tunnelled webhook is not open.
- **The approval buttons' `callback_data` is HMAC-signed** with the instance's
  `hmacSignatureSecret`. A button tap cannot be forged — the HITL step genuinely requires a human.
- **A table created as `postgres` is unusable by n8n.** The credential connects as
  `rag_assistant`; inserts failed with `permission denied for table support_tickets`, which
  surfaced on the node's *error* output, so escalations silently diverted to the system-error
  path and the operator was never asked. [schema.sql](schema.sql) now sets ownership.
- **The first insert into a brand-new Qdrant collection can fail.** Qdrant logged
  `PUT /collections/business_kb` taking **16.1 s** on this stack, which blew the client's
  timeout — the collection was created, then the run errored. Re-running succeeded in 1.1 s.
  **If a first ingest into a new collection fails, just run it again.**
- **`EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` was set on this instance**, so a successful run
  left no record and an older failure looked like the current one. Now `all` while testing.
- **`GET /api/v1/executions` is not sorted by recency.** Take the highest `id` explicitly;
  reading `data[0]` gives you an arbitrary older run.

### Verified against the live services

- `POST /points/query` returns `result.points[]` with `score`, `payload.content`,
  `payload.metadata.source`, `payload.metadata.loc.pageNumber` — every field `Score Gate` reads.
- Nested payload filters resolve: `metadata.source == "blob"` matched 4,539 of 4,539; a
  nonexistent value matched 0.
- Qdrant needs **no auth** here, so the two raw HTTP nodes carry no credential.
- A random 1536-dim vector scores ~0.05 against real text.

---

## Test results

| Test | Result |
|---|---|
| Happy path — "How long do I have to request a refund?" | score 0.5127, gate 1 PASS, `confidence: high`, 1 citation, gate 2 PASS → **answered**, cited *Refund & Returns Policy (p.1)* |
| Happy path with arithmetic — bulk price for 6 earbuds | score 0.3872 → **answered** "₦80,000 each … ₦480,000 total", cited *Pricing & Discounts (p.1)* |
| **Gate 2 catch** — "Who is the CEO of NovaMart?" | score 0.5328 (**passes any usable floor**), agent called `search_kb`, returned `confidence: low, citations: 0` → **escalated**, ticket #2 |
| **Gate 1 catch** — "What is the capital of Australia?" | score 0.0918 → rejected. Node trace shows **no chat model, no agent, no parser** — zero LLM cost. Ticket #3 |
| `needs_human` — "*NovaBook_Air* [order] failing … 50% refund?" | agent set `needs_human: true` for a named-order refund → escalated, ticket #5. Markdown-hostile input delivered intact |
| Guard — `/start` | stops at Guard. No embedding, no LLM, no ticket |
| Guard — photo with no text | stops at Guard |
| Ingest — 5 PDFs | 6 chunks, `metadata.source` a real title (not `"blob"`), `category` correct |
| Dedup — re-upload Customer FAQ | stayed at 2 chunks / 6 total, did not double |
| Memory | `support_chat_histories` auto-created and owned by `rag_assistant` |
| Escalation → `waiting` | 4 executions correctly parked in `waiting` with buttons posted |

Ticket #4 (`C:/Program Files/Git/start`) is an artifact of a test where Git Bash rewrote the
`/start` argument into a Windows path. Harmless; delete it if you like.

---

## Operator test (2026-12-18)

The one step a script cannot do, because each button's callback is HMAC-signed: a person tapping
the operator buttons. Done by hand on 2026-12-18 with two questions no document covers, so both
stopped at Gate 1 (`no_relevant_docs`) without a chat-model call.

| Question | Operator tapped | Ticket | Customer got |
|---|---|---|---|
| "What is the capital of France?" | **I will answer this**, typed "Paris" | #11 → `answered`, `operator_answer = 'Paris'` | *"Answered by our team: Paris"* |
| "What is the capital of Australia?" | **Queue for later** | #10 → `queued` | a message that the team will follow up |

Checked afterwards with `SELECT id, status, operator_answer FROM support_tickets;`.

---

## Build and deploy

```bash
node build-workflows.js   # regenerate the four JSON files - edit THIS, not the JSON
node verify.js            # static checks; must pass before deploying
node deploy.js --dry-run  # substitute placeholders, print a summary, touch nothing
node deploy.js            # create or update on the instance
node calibrate.js         # re-measure SCORE_FLOOR after the KB changes
node test-bot.js "..."    # drive the live bot and report which gate fired
```

`verify.js` fails the build on: dangling connections, orphan nodes, `$('Typo')` references,
cross-node `.item` usage, reading `$json.confidence` instead of `$json.output.confidence`, an
`autoFix` parser with no model wired, a missing `appendAttribution: false`, mismatched
embedding models between the two workflows, and credentials leaking into the committed export.

### Files

```
build-workflows.js     generator - edit this, not the JSON
verify.js              static checks, run before every deploy
deploy.js              REST-API deploy (n8n-mcp is unreachable from this project)
calibrate.js           deploys a probe, measures SCORE_FLOOR, writes calibration.json
test-bot.js            posts synthetic Telegram updates, reports gate decisions
schema.sql             support_tickets DDL + ownership
calibration.json       the 20-question measurement behind SCORE_FLOOR
ingest.workflow.json   export, no credentials       agent.workflow.json
ingest.deploy.json     + credential ids             agent.deploy.json
deploy.config.json     GITIGNORED - operator chat ids and the telegram credential id.
                       Copy deploy.config.example.json and fill it in.
```

The n8n instance is the source of truth for anything live; these files are the design record.

---

## Infrastructure

n8n was recreated with `WEBHOOK_URL` pointing at a cloudflared quick tunnel. The exact command
is [`.backup/recreate-n8n.sh`](../../.backup/recreate-n8n.sh); the pre-change config is captured in
`.backup/n8n-container.json`. Two deliberate changes beyond `WEBHOOK_URL`, both approved:
`--restart unless-stopped` (was `no`) and `EXECUTIONS_DATA_SAVE_ON_SUCCESS=all` (was `none`).

**The quick tunnel is the weak point.** Its hostname changes every time the `cloudflared-n8n`
container restarts, and when it does the bot goes deaf until you:

1. read the new URL from `docker logs cloudflared-n8n`,
2. update `TUNNEL_URL` in `.backup/recreate-n8n.sh` and re-run it,
3. open the workflow in n8n and re-save it so the trigger re-registers with Telegram.

A **named** Cloudflare tunnel with a stable hostname (free account + a domain) removes this
entirely and is the right fix if the bot is meant to stay up.

Local DNS on this machine returns only AAAA records for `*.trycloudflare.com` and the host has
no IPv6 egress, so curling the tunnel from here needs
`--resolve <host>:443:<A-record>`. Telegram's resolvers are unaffected.

---

## Known gaps

- **No reranking and no hybrid search.** Retrieval is pure dense cosine, top-5.
- **No per-category filtering.** `category` is on every chunk but nothing queries by it yet;
  a Text Classifier in front of `Search KB` would let billing questions search billing docs.
- **No payload index on `metadata.doc_id`.** Qdrant scans unindexed payload fields. Fine at
  6 chunks; add an index past ~100k points.
- **The operator can only answer once per ticket.** There is no back-and-forth thread.
- **Calibration is 20 questions against 6 chunks.** Treat the floor as provisional until the
  real knowledge base is in.
- **n8n's SQLite database is ~156 MB and slow** (API calls swing 0.9 s → 32 s,
  `Database ping failed` in the logs). A client-side timeout does not mean the write failed.
