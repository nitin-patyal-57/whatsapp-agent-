import { config } from './config.js';

function stripFences(text) {
  return String(text).replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
}

export function parseJsonLoose(text) {
  const cleaned = stripFences(text);
  try { return JSON.parse(cleaned); } catch { /* keep trying */ }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { /* give up */ }
  }
  throw new Error('Model did not return JSON: ' + cleaned.slice(0, 200));
}

const GROQ_FALLBACK_MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'];

export function createLlm(cfg = config.llm, fetchImpl = fetch) {
  const isSarvam = /sarvam\.ai/.test(cfg.baseUrl || '');
  const isGroq = /api\.groq\.com/.test(cfg.baseUrl || '');

  async function callModel(model, messages, opts = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
    try {
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` };
      if (isSarvam) headers['api-subscription-key'] = cfg.apiKey;
      const res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages,
          temperature: opts.temperature ?? cfg.temperature,
          max_tokens: opts.maxTokens ?? 900
        }),
        signal: controller.signal
      });
      const body = await res.text();
      if (!res.ok) {
        const err = new Error(`LLM error ${res.status}: ${body.slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }
      let data;
      try { data = JSON.parse(body); } catch { throw new Error('LLM returned non-JSON: ' + body.slice(0, 200)); }
      let text = data?.choices?.[0]?.message?.content;
      if (!text) throw new Error('LLM returned an empty reply: ' + body.slice(0, 200));
      text = String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      if (!text) throw new Error('LLM returned an empty reply after reasoning.');
      return text;
    } catch (err) {
      if (err.name === 'AbortError') throw new Error(`LLM timed out after ${cfg.timeoutMs}ms`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function chat(messages, opts = {}) {
    if (!cfg.apiKey) {
      throw new Error('LLM_API_KEY is missing. Add it to .env (Sarvam: dashboard -> API keys).');
    }
    const candidates = isGroq
      ? [cfg.model, ...GROQ_FALLBACK_MODELS.filter((m) => m !== cfg.model)]
      : [cfg.model];
    let lastErr;
    for (const model of candidates) {
      try {
        return await callModel(model, messages, opts);
      } catch (err) {
        lastErr = err;
        const retryable = err.status === 429 || err.status === 404 || /empty reply/i.test(err.message);
        if (!isGroq || !retryable) throw err;
      }
    }
    throw lastErr;
  }

  async function extractEvents(text, meta = {}) {
    const when = new Date(meta.ts || Date.now()).toISOString();
    const system =
      'You extract structured events from WhatsApp group messages. ' +
      'Return ONLY a JSON object, no prose, no markdown.';
    const user = `Message sent at ${when} in group "${meta.groupName || 'unknown'}" by ${meta.senderName || 'someone'}:
"""${text}"""

Return JSON shaped exactly like:
{"events":[{"kind":"meeting|deadline|payment|task|decision|poll|announcement","title":"short summary","who":"person(s) involved or null","when_text":"date/time as said in the message or null","due_date":"YYYY-MM-DD or null","amount":number or null,"currency":"INR or null","status":"proposed|confirmed|done|cancelled","confidence":0.0-1.0}]}

Rules:
- Only real commitments, decisions, deadlines, payments, meetings, tasks or polls. Casual chat yields {"events":[]}.
- Resolve relative dates (kal, tomorrow, parso, next Monday) against the message date.
- Keep "title" under 100 characters, in the language the message uses.
- Never invent a date, amount or person that is not stated or clearly implied.`;

    const raw = await chat(
      [{ role: 'system', content: system }, { role: 'user', content: user }],
      { temperature: 0, maxTokens: 700 }
    );
    const parsed = parseJsonLoose(raw);
    const events = Array.isArray(parsed?.events) ? parsed.events : [];
    return events
      .filter((e) => e && e.title)
      .map((e) => ({
        kind: e.kind ?? 'task',
        title: String(e.title).slice(0, 200),
        who: e.who ?? null,
        whenText: e.when_text ?? e.whenText ?? null,
        dueDate: e.due_date ?? e.dueDate ?? null,
        amount: typeof e.amount === 'number' ? e.amount : null,
        currency: e.currency ?? null,
        status: e.status ?? null,
        confidence: typeof e.confidence === 'number' ? e.confidence : null
      }));
  }

  async function draftReply({ persona, groupName, history = [], incoming, senderName, language }) {
    const lines = history
      .map((m) => `${m.group_name ? `[${m.group_name}] ` : ''}${m.sender_name || 'someone'}: ${m.text}`)
      .join('\n');
    const system = persona + (language && language !== 'auto' ? `\nAlways reply in ${language}.` : '');
    const user = `Chat: ${groupName || 'DM'}
Relevant stored messages:
${lines || '(none)'}

${senderName || 'Someone'} just wrote: "${incoming}"

Write only the reply text. No quotes, no "Reply:" prefix.`;
    return chat(
      [{ role: 'system', content: system }, { role: 'user', content: user }],
      { temperature: 0.4, maxTokens: 300 }
    );
  }

  async function answerQuestion({ question, context, today }) {
    const system =
      'You answer questions using ONLY the stored WhatsApp data supplied below. ' +
      'If the answer is not in the data, say clearly that it is not in the stored messages, ' +
      'and say what is missing. Never guess. Quote the sender and date when you cite something. ' +
      'Answer in the same language as the question. Be concise.';
    const user = `Today is ${today || new Date().toISOString().slice(0, 10)}.

--- STORED DATA ---
${context || '(no matching data)'}
--- END DATA ---

Question: ${question}`;
    return chat(
      [{ role: 'system', content: system }, { role: 'user', content: user }],
      { temperature: 0.2, maxTokens: 800 }
    );
  }

  async function extractMeetingDetails(text, meta = {}) {
    const system =
      'You analyze WhatsApp messages to detect meeting requests. ' +
      'Return ONLY a JSON object, no prose, no markdown.';
    const user = `Message: """${text}"""
Sent at: ${meta.ts || Date.now()}
Today's date: ${meta.today || new Date().toISOString().slice(0, 10)}
Timezone: ${meta.timezone || 'Asia/Kolkata'}

Determine if this is a meeting request. If yes, extract:
- is_meeting: true/false
- title: short meeting title (under 100 chars)
- when_text: the date/time as said in the message
- date: YYYY-MM-DD (resolve relative dates like "tomorrow", "kal", "next Monday")
- duration_min: suggested duration in minutes (default 30)

Rules:
- Only detect genuine meeting requests, not casual chat
- Resolve relative dates against today's date
- If not a meeting request, return {"is_meeting": false}
- Keep title under 100 characters`;

    const raw = await chat(
      [{ role: 'system', content: system }, { role: 'user', content: user }],
      { temperature: 0.1, maxTokens: 500 }
    );
    const parsed = parseJsonLoose(raw);
    return parsed;
  }

  return { chat, extractEvents, extractMeetingDetails, draftReply, answerQuestion };
}
