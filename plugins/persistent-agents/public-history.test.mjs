import test from 'node:test';
import assert from 'node:assert/strict';
import { publicHistory } from './public-history.mjs';

const timestamp = '2026-01-01T00:00:00.000Z';
const fixture = history => ({ recordId: 'record', nativeSessionId: 'native', history,
  messages: [{ Agent: { content: [{ Text: 'PRIVATE' }] } }], launcher: ['PRIVATE'] });
const assistant = textPreview => ({ role: 'assistant', timestamp, textPreview });

test('projects only public previews from the owned history, with the compatible envelope', () => {
  const result = publicHistory(fixture([
    null, { role: 'user', timestamp: 'PRIVATE', textPreview: 'password=PRIVATE', raw: 'PRIVATE' },
    { ...assistant('PRIVATE'), _meta: { ns: { hidden: true } } }, { role: 'tool', textPreview: 'PRIVATE' },
    { role: 'assistant', text: 'PRIVATE' }, { ...assistant('answer'), rawOutput: 'PRIVATE' },
  ]));
  assert.deepEqual(result, { ok: true, exitCode: 0, text: '', stopReason: null, truncated: false,
    rows: [{ id: 'record', sessionId: 'native', limit: 50, count: 2, entries: [
      { role: 'user', timestamp: null, textPreview: 'password=[REDACTED]' }, assistant('answer'),
    ] }] });
  assert.equal(publicHistory(fixture([])).rows[0].count, 0);
});

test('retains the newest messages in chronological order and bounds serialized bytes after redaction', () => {
  const history = Array.from({ length: 99 }, (_, i) => assistant(`${i} ` + '\u0000漢'.repeat(4000)));
  const record = fixture([...history, assistant('last')]);
  const all = publicHistory(record, { limit: 100 });
  assert.equal(all.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(all)) <= 512 * 1024);
  assert.ok(all.rows[0].entries.every(row => row.textPreview.length <= 4000));
  const page = publicHistory(record, { limit: 2 }).rows[0];
  assert.equal(page.count, 2);
  assert.ok(page.entries[0].textPreview.startsWith('98 '));
  assert.deepEqual(page.entries[1], assistant('last'));
});

test('invalid limits and malformed records do not disclose the input', () => {
  for (const limit of [0, -1, 101, 1.5, '10'])
    assert.throws(() => publicHistory(fixture([]), { limit }), { code: 'HISTORY_UNAVAILABLE' });
  for (const record of [null, fixture('PRIVATE'), { messages: ['PRIVATE'] },
    { ...fixture([]), nativeSessionId: 'token=PRIVATE' }, { ...fixture([]), recordId: 'x'.repeat(1024) }])
    assert.throws(() => publicHistory(record), e => e.code === 'HISTORY_UNAVAILABLE' && !e.message.includes('PRIVATE'));
});
