/**
 * The model's own reasoning goes back with its tool-call turns (December 2026).
 *
 * Offline: stubs global.fetch, makes no network calls, costs nothing.
 * Run:  node test/regression-reasoning.js
 *
 * Before the fix the stream's reasoning_details were dropped, so every step of a run started cold:
 * Gemini lost the thought signature tied to its tool call, and GPT its encrypted reasoning (both
 * seen in live captures through OpenRouter). The shapes below are the ones those captures showed.
 */
const path = require('path');
const ROOT = process.env.VOX_ROOT || path.join(__dirname, '..');
const { runAgent } = require(path.join(ROOT, 'src/backend/agent.js'));
const { consumeSSE, mergeReasoningDetails, withReasoning } = require(path.join(ROOT, 'src/backend/providers/openrouter.js'));
const { stripRaw } = require(path.join(ROOT, 'src/backend/providers/direct.js'));

let pass = 0;
let fail = 0;
const check = (name, cond, got) => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + '  got: ' + JSON.stringify(got)); }
};

function sse(chunks) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode('data: ' + JSON.stringify(ch) + '\n\n'));
      c.enqueue(enc.encode('data: [DONE]\n\n'));
      c.close();
    },
  });
}
async function drain(gen) {
  const events = [];
  for await (const ev of gen) {
    events.push(ev);
    if (ev.type === 'done' || ev.type === 'error' || ev.type === 'cancelled') break;
  }
  return events;
}

const GEMINI_SIG = { type: 'reasoning.encrypted', data: 'c2lnbmF0dXJl', format: 'google-gemini-v1', id: 'call_g1', index: 0 };

async function mergeTests() {
  console.log('\n[1] the stream\'s pieces become whole items');
  const d = [];
  mergeReasoningDetails(d, [{ type: 'reasoning.text', index: 0, text: 'Let me ', format: 'anthropic-claude-v1' }]);
  mergeReasoningDetails(d, [{ type: 'reasoning.text', index: 0, text: 'read it.' }]);
  mergeReasoningDetails(d, [{ type: 'reasoning.text', index: 0, signature: 'SIG' }, { ...GEMINI_SIG, index: 1 }]);
  check('text pieces with one index are joined, the signature kept', d.length === 2 && d[0].text === 'Let me read it.' && d[0].signature === 'SIG' && d[0].format === 'anthropic-claude-v1', d);
  check('an encrypted item arrives whole and stays whole', d[1].data === GEMINI_SIG.data && d[1].id === 'call_g1', d[1]);
  const e = [];
  mergeReasoningDetails(e, [{ type: 'reasoning.summary', summary: 'a' }, { type: 'reasoning.summary', summary: 'b' }]);
  check('items without an index are kept apart', e.length === 2, e);

  const out = await consumeSSE(sse([
    { choices: [{ delta: { reasoning_details: [GEMINI_SIG], tool_calls: [{ index: 0, id: 'call_g1', function: { name: 'read', arguments: '{"path":"a"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]));
  check('the stream reader returns them with the answer', Array.isArray(out.reasoningDetails) && out.reasoningDetails.length === 1 && out.reasoningDetails[0].data === GEMINI_SIG.data, out.reasoningDetails);
}

function wireTests() {
  console.log('\n[2] what goes back, and where');
  const kept = { model: 'google/gemini-3.8-flash', details: [GEMINI_SIG] };
  const msgs = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'old ask' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'read', arguments: '{}' } }], _reasoning: kept },
    { role: 'tool', tool_call_id: 'old', content: 'x' },
    { role: 'user', content: 'new ask' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_g1', type: 'function', function: { name: 'read', arguments: '{}' } }], _reasoning: kept },
    { role: 'tool', tool_call_id: 'call_g1', content: 'y' },
  ];
  const w = withReasoning(msgs, 'google/gemini-3.8-flash');
  check('this run\'s tool-call turn carries it', JSON.stringify(w[5].reasoning_details) === JSON.stringify([GEMINI_SIG]) && !('_reasoning' in w[5]), w[5]);
  check('an earlier run\'s turn does not', !('reasoning_details' in w[2]) && !('_reasoning' in w[2]), w[2]);
  const other = withReasoning(msgs, 'openai/gpt-6-luna');
  check('another model never gets it', other.every((m) => !m.reasoning_details && !m._reasoning), other.map((m) => Object.keys(m)));
  const plain = stripRaw(msgs);
  check('the direct and local routes strip it', plain.every((m) => !m._reasoning && !m.reasoning_details), plain.map((m) => Object.keys(m)));
}

async function agentTest() {
  console.log('\n[3] a run sends the reasoning back on its next step');
  const turns = [
    [{ choices: [{ delta: { reasoning_details: [GEMINI_SIG], tool_calls: [{ index: 0, id: 'call_g1', function: { name: 'todo', arguments: '{"items":["look"],"active":0,"done":[]}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }],
    [{ choices: [{ delta: { content: 'done' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }],
  ];
  let n = 0;
  const sent = [];
  global.fetch = async (_u, init) => { sent.push(JSON.parse(init.body)); return { ok: true, body: sse(turns[Math.min(n++, turns.length - 1)]), text: async () => '' }; };
  const session = { id: 'rsn1', workdir: process.cwd(), messages: [] };
  const model = 'google/gemini-3.8-flash';
  const events = await drain(runAgent({ session, userText: 'go', apiKey: 'k', model, access: 'full', askPermission: async () => true, maxTurns: 3 }));
  check('the run finished', events.some((e) => e.type === 'done'), events.map((e) => e.type).slice(-3));
  const call = session.messages.find((m) => m.role === 'assistant' && m.tool_calls);
  check('the tool-call turn is saved with it, and with the model that wrote it', call && call._reasoning && call._reasoning.model === model && call._reasoning.details[0].id === 'call_g1', call && call._reasoning);
  const second = (sent[1] || { messages: [] }).messages.find((m) => m.role === 'assistant' && m.tool_calls);
  check('the second request sends it back unchanged', second && JSON.stringify(second.reasoning_details) === JSON.stringify([GEMINI_SIG]), second);
  check('the request carries no private fields', JSON.stringify(sent[1] || {}).indexOf('_reasoning') === -1, 'leak');
  const sys = ((sent[0] || { messages: [] }).messages[0] || {}).content || '';
  check('the system prompt asks the model to push back when the code says otherwise', /Think critically/.test(sys) && /stop before changing anything/.test(sys), sys.slice(0, 80));
}

(async () => {
  await mergeTests();
  wireTests();
  await agentTest();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR:', e); process.exit(2); });
