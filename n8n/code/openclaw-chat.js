'use strict';
// Request/response helpers for the real OpenClaw gateway's OpenAI-compatible
// endpoint: POST {openclaw_base_url}/v1/chat/completions (Bearer gateway token).
// OpenClaw has no task-specific endpoints, so each task (evaluate,
// generate_package, extract_from_email) is a chat turn against the tool-less
// `jobs` agent: the versioned prompt + response JSON schema (+ profile) go in
// the system message and the task input goes in the user message as JSON.

// ---- BEGIN SHARED openclaw-chat ----
const OPENCLAW_AGENT_MODEL = 'openclaw/jobs';

function stripFrontMatter(md) {
  return String(md || '').replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
}

function buildChatRequest(opts) {
  const o = opts || {};
  const parts = [
    stripFrontMatter(o.prompt),
    '## Response JSON schema',
    '```json\n' + JSON.stringify(o.schema) + '\n```',
  ];
  if (o.profile) parts.push('## AppWithAI capability profile (authoritative)\n' + String(o.profile).trim());
  parts.push('Reply with exactly ONE JSON object that matches the schema. No prose, no markdown, no code fences.');
  const input = { ...(o.input || {}) };
  if (o.previousErrors && o.previousErrors.length) input.previous_errors = o.previousErrors;
  const req = {
    model: o.model || OPENCLAW_AGENT_MODEL,
    stream: false,
    temperature: o.temperature === undefined ? 0.2 : o.temperature,
    messages: [
      { role: 'system', content: parts.join('\n\n') },
      { role: 'user', content: JSON.stringify(input) },
    ],
  };
  if (o.maxTokens) req.max_tokens = o.maxTokens;
  return req;
}

function extractJsonObject(text) {
  let t = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  try {
    return JSON.parse(t);
  } catch (e) {
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a === -1 || b <= a) throw new Error('no JSON object in reply');
    return JSON.parse(t.slice(a, b + 1));
  }
}

// Returns { value, model } on success or { error } (never throws).
function parseChatResponse(res) {
  if (!res || typeof res !== 'object') return { error: 'empty response from OpenClaw' };
  if (res.error) return { error: String(res.error.message || res.error) };
  const choice = res.choices && res.choices[0];
  const content = choice && choice.message ? choice.message.content : undefined;
  const text = Array.isArray(content) ? content.map((c) => (c && c.text) || '').join('') : content;
  if (typeof text !== 'string' || !text.trim()) return { error: 'OpenClaw reply had no message content' };
  try {
    const value = extractJsonObject(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'OpenClaw reply is not a JSON object' };
    return { value, model: String(res.model || '') };
  } catch (e) {
    return { error: `OpenClaw reply is not valid JSON: ${e.message}` };
  }
}
// ---- END SHARED openclaw-chat ----

module.exports = { OPENCLAW_AGENT_MODEL, stripFrontMatter, buildChatRequest, extractJsonObject, parseChatResponse };
