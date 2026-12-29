import { privateOrigin } from '../../integrations/acpx/public-update.mjs';
import { redactText } from '../../integrations/collab-core/stream-redaction.mjs';

// Each stored preview is a complete public message, never an individual ACP chunk.
export function publicHistory(record, { limit = 50 } = {}) {
  const history = record?.history ?? [];
  const safeId = id => typeof id === 'string' && id.length > 0 && id.length <= 256 && redactText(id) === id;
  if (!safeId(record?.recordId) || (record.nativeSessionId != null && !safeId(record.nativeSessionId)) ||
      !Array.isArray(history) || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw Object.assign(new Error('Public history unavailable'), { code: 'HISTORY_UNAVAILABLE' });
  const entries = [];
  let remaining = 512 * 1024 - 4096, truncated = history.length > 100;
  for (const item of history.slice(-100).reverse()) {
    if (!['user', 'assistant'].includes(item?.role) || typeof item.textPreview !== 'string' || privateOrigin(item)) continue;
    if (entries.length === limit) { truncated = true; break; }
    const text = redactText(item.textPreview);
    const timestamp = typeof item.timestamp === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(item.timestamp)
      && Number.isFinite(Date.parse(item.timestamp)) ? item.timestamp : null;
    const entry = { role: item.role, timestamp, textPreview: text.slice(0, 4000) };
    remaining -= Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (remaining < 0) { truncated = true; break; }
    truncated ||= text.length > 4000;
    entries.unshift(entry);
  }
  return { ok: true, exitCode: 0, text: '', stopReason: null, truncated,
    rows: [{ id: record.recordId, sessionId: record.nativeSessionId, limit, count: entries.length, entries }] };
}
