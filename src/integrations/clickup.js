'use strict';
// src/integrations/clickup.js — minimal ClickUp API client (Node core fetch,
// no SDK). Only what release automation needs:
//
//   v3 Chat (public, marked experimental by ClickUp):
//     POST /api/v3/workspaces/{wid}/chat/channels/location   find-or-create
//          the channel tied to a Space/Folder/List (200 existing, 201 new)
//     POST /api/v3/workspaces/{wid}/chat/channels/{cid}/messages
//          { type:"message", content, content_format:"text/md" }, ≤40k chars
//   v2 Tasks (stable) — fallback when Chat isn't available on the plan:
//     POST /api/v2/task/{task_id}/comment  { comment_text, notify_all }
//
// Auth: personal token `pk_…` in the Authorization header WITHOUT "Bearer"
// (ClickUp rejects Bearer-prefixed personal tokens with OAUTH_019).
//
// Every failure becomes a ClickUpError carrying `retryable`, so the release
// dispatcher can decide between backoff and dead-lettering without knowing
// HTTP details.

const config = require('../lib/config');

const MAX_MESSAGE_CHARS = 40000;

class ClickUpError extends Error {
  constructor(message, { status = null, code = null, retryable = false, staleTarget = false } = {}) {
    super(message);
    this.name = 'ClickUpError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    // 404 on a cached channel/task id: the target was deleted or moved.
    this.staleTarget = staleTarget;
  }
}

function isConfigured() {
  return Boolean(config.CLICKUP_API_TOKEN && config.CLICKUP_WORKSPACE_ID);
}

/** Low-level request with timeout and error classification. */
async function request(method, pathname, body) {
  if (!config.CLICKUP_API_TOKEN) {
    throw new ClickUpError('CLICKUP_API_TOKEN is not set', { retryable: false, code: 'not_configured' });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.CLICKUP_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(`${config.CLICKUP_API_BASE}${pathname}`, {
      method,
      headers: {
        Authorization: config.CLICKUP_API_TOKEN,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    // Network error / DNS / timeout — always worth retrying.
    throw new ClickUpError(`network error: ${e.name === 'AbortError' ? 'timeout' : e.message}`,
      { retryable: true, code: 'network' });
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }

  if (res.ok) return { status: res.status, json };

  const code = json && (json.ECODE || json.code || json.error_code) || null;
  const detail = json && (json.err || json.message || json.error) || text.slice(0, 200);
  const status = res.status;
  // 429 + 5xx: transient. 408 too. 401/403: token/permission problem — a
  // human must fix it, retrying only burns the rate limit. 400/422: our
  // payload is wrong — also permanent. 404: stale target (caller decides).
  const retryable = status === 429 || status === 408 || status >= 500;
  throw new ClickUpError(`ClickUp ${method} ${pathname.replace(/\/[^/]*$/, '/…')} → ${status}: ${detail}`,
    { status, code, retryable, staleTarget: status === 404 });
}

/** Pull an id out of either the v3 `{ data: {…} }` envelope or a bare object. */
function pickId(json) {
  if (!json) return null;
  const obj = json.data && typeof json.data === 'object' ? json.data : json;
  return obj.id != null ? String(obj.id) : null;
}

/**
 * Find-or-create the chat channel attached to a Space/Folder/List.
 * Idempotent on ClickUp's side, so it is safe to call before every send
 * when no channel id is cached yet.
 */
async function resolveLocationChannel({ type, id, visibility = 'PRIVATE' }) {
  if (!['space', 'folder', 'list'].includes(type)) {
    throw new ClickUpError(`invalid location type "${type}"`, { code: 'bad_location' });
  }
  if (!id) throw new ClickUpError('location id required', { code: 'bad_location' });
  const wid = encodeURIComponent(config.CLICKUP_WORKSPACE_ID);
  const { json } = await request('POST', `/api/v3/workspaces/${wid}/chat/channels/location`, {
    location: { type, id: String(id) },
    visibility,
  });
  const channelId = pickId(json);
  if (!channelId) throw new ClickUpError('ClickUp returned no channel id', { retryable: true, code: 'no_id' });
  return channelId;
}

/** Post a markdown message to a chat channel. Returns the message id (may be null). */
async function postChatMessage(channelId, markdown) {
  const wid = encodeURIComponent(config.CLICKUP_WORKSPACE_ID);
  const { json } = await request('POST',
    `/api/v3/workspaces/${wid}/chat/channels/${encodeURIComponent(channelId)}/messages`, {
      type: 'message',
      content: truncate(markdown),
      content_format: 'text/md',
    });
  return pickId(json);
}

/** Fallback: comment on a task (v2). Markdown isn't rendered there, so plain text. */
async function postTaskComment(taskId, text, { notifyAll = true } = {}) {
  const { json } = await request('POST', `/api/v2/task/${encodeURIComponent(taskId)}/comment`, {
    comment_text: truncate(text),
    notify_all: notifyAll,
  });
  return pickId(json);
}

function truncate(s) {
  const str = String(s);
  return str.length <= MAX_MESSAGE_CHARS ? str : `${str.slice(0, MAX_MESSAGE_CHARS - 20)}\n…(truncated)`;
}

/** Markdown → plain text good enough for task comments: [t](u) → "t: u". */
function mdToPlain(md) {
  return String(md)
    .replace(/\[((?:\\.|[^\]\\])+)\]\(([^)\s]+)\)/g, (_, label, url) => `${label.replace(/\\(.)/g, '$1')}: ${url}`)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, '$1$2');
}

module.exports = {
  ClickUpError, isConfigured, resolveLocationChannel, postChatMessage, postTaskComment,
  mdToPlain, MAX_MESSAGE_CHARS,
};
