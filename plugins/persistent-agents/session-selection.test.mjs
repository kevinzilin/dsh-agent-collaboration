import test from 'node:test';
import assert from 'node:assert/strict';
import { configureSelection } from './session-selection.mjs';

const option = (id, currentValue, values = [], category) => ({ id, category, currentValue, type: 'select',
  options: [{ name: 'group', options: values.map(value => ({ value })) }] });
const model = value => option('model', value, ['a', 'b']);
const effort = value => option('reasoning_effort', value, ['low', 'high']);
const session = { sessionId: 's', configOptions: [model('a'), effort('low')] };
const mismatch = { code: 'CONFIGURATION_MISMATCH' };

for (const [backend, id, category] of [['codex', 'reasoning_effort'], ['antigravity', 'thought_level'],
  ['antigravity', 'native-level', 'thought_level']]) {
  test(`${backend} ${id}: model supplies the fresh effort catalog before mode confirmation`, async () => {
    const calls = [];
    const level = value => option(id, value, ['medium', 'max'], category);
    const final = [model('b'), level('max')];
    const confirmed = [...final, option('mode', 'workspace-write')];
    const client = { async setOption(...args) {
      calls.push(args);
      return { configOptions: [[model('b'), level('medium')], final, confirmed][calls.length - 1] };
    } };
    const result = await configureSelection(client, session, { backend, model: 'b', reasoningEffort: 'max',
      permissions: 'approve-writes', confirmMode: true });
    const expected = [['s', 'model', 'b'], ['s', id, 'max']];
    if (backend === 'codex') expected.push(['s', 'mode', 'workspace-write']);
    assert.deepEqual(calls, expected);
    const selection = { model: 'b', reasoningEffort: 'max' };
    assert.deepEqual(result, { configOptions: backend === 'codex' ? confirmed : final, selection, reportedSelection: selection });
  });
}

test('partial changes preserve the other setting and never invoke mode during configure', async () => {
  for (const [request, id, value, expected] of [
    [{ model: 'b' }, 'model', 'b', [model('b'), effort('low')]],
    [{ reasoningEffort: 'high' }, 'reasoning_effort', 'high', [model('a'), effort('high')]],
  ]) {
    const calls = [];
    const client = { setOption(...args) { calls.push(args); return { configOptions: expected }; } };
    await configureSelection(client, session, { ...request, backend: 'codex' });
    assert.deepEqual(calls, [['s', id, value]]);
    await assert.rejects(configureSelection({ setOption: () => ({ configOptions: [model('b'), effort('high')] }) },
      session, request), mismatch);
  }
});

test('resume replays only changed preferences unless explicitly requested', async () => {
  const low = { model: 'a', reasoningEffort: 'low' };
  const high = { model: 'a', reasoningEffort: 'high' };
  const both = { model: 'b', reasoningEffort: 'high' };
  const raise = ['s', 'reasoning_effort', 'high'];
  const switchModel = ['s', 'model', 'b'];
  for (const [savedSelection, request, expected, controls] of [
    [low, {}, low, []],
    [high, {}, high, [raise]],
    [high, high, high, [['s', 'model', 'a'], raise]],
    [high, { model: 'a' }, high, [['s', 'model', 'a'], raise]],
    [both, {}, both, [switchModel, raise]],
    [high, { model: 'b' }, { model: 'b', reasoningEffort: 'low' }, [switchModel]],
  ]) {
    const calls = [];
    const configOptions = structuredClone(session.configOptions);
    const client = { setOption(...args) {
      calls.push(args);
      configOptions.find(o => o.id === args[1]).currentValue = args[2];
      return { configOptions };
    } };
    const result = await configureSelection(client, session, { savedSelection, ...request });
    assert.deepEqual(calls, controls);
    assert.deepEqual(result.selection, expected);
  }
});

test('model replay resets initially matching effort and triggers effort replay', async () => {
  const loaded = { sessionId: 's', configOptions: [model('a'), effort('high')] };
  const savedSelection = { model: 'b', reasoningEffort: 'high' };
  const calls = [];
  const client = { setOption(...args) {
    calls.push(args);
    const level = args[1] === 'model' ? 'medium' : args[2];
    return { configOptions: [model('b'), option('reasoning_effort', level, ['medium', 'high'])] };
  } };
  const result = await configureSelection(client, loaded, { savedSelection });
  assert.deepEqual(calls, [['s', 'model', 'b'], ['s', 'reasoning_effort', 'high']]);
  assert.deepEqual(result.selection, savedSelection);
});

test('unadvertised, unconfirmed or failed replay is a configuration mismatch', async () => {
  for (const savedSelection of [{ model: 'missing' }, { reasoningEffort: 'missing' }])
    await assert.rejects(configureSelection({}, session, { savedSelection }), mismatch);
  const savedSelection = { model: 'a', reasoningEffort: 'high' };
  for (const setOption of [() => session, () => { throw Error('rejected'); }])
    await assert.rejects(configureSelection({ setOption }, session, { savedSelection }), mismatch);
});

test('reject unsupported choices, duplicate IDs, missing and inconsistent receipts', async () => {
  await assert.rejects(configureSelection({}, session, { model: 'missing' }), { code: 'MODEL_UNSUPPORTED' });
  await assert.rejects(configureSelection({}, session, { reasoningEffort: 'missing' }), mismatch);
  await assert.rejects(configureSelection({}, { configOptions: [model('a'), model('a')] }), mismatch);
  await assert.rejects(configureSelection({}, { configOptions: [model('a'), effort(undefined)] }), mismatch);
  for (const result of [undefined, {}, session, { configOptions: [model('b')] },
    { configOptions: [model('b'), effort('low'), effort('low')] }]) {
    await assert.rejects(configureSelection({ setOption: () => result }, session, { model: 'b' }), mismatch);
  }
});

test('configOptions model is authoritative over compound legacy models.currentModelId', async () => {
  for (const [id, modelId, level, currentModelId] of [
    ['reasoning_effort', 'gpt-6.3-astra', 'medium', 'gpt-6.3-astra[medium]'],
    ['thought_level', 'gemini-4-neon', 'high', 'gemini-4-neon-high'],
  ]) {
    const native = {
      sessionId: 's',
      models: { currentModelId },
      configOptions: [
        option('model', modelId, [modelId], 'model'),
        option(id, level, [level], 'thought_level'),
      ],
    };
    const result = await configureSelection({}, native);
    assert.deepEqual(result.selection, { model: modelId, reasoningEffort: level });
  }
});

test('Codex mode must be confirmed and retain both settings, even without explicit requests', async () => {
  const mode = option('mode', 'read-only');
  for (const configOptions of [[], [mode, mode], [option('mode', 'agent-full-access')],
    [mode], [mode, model('b'), effort('low')], [mode, model('a'), effort('high')]]) {
    const client = { setOption: () => ({ configOptions }) };
    await assert.rejects(configureSelection(client, session, { backend: 'codex', confirmMode: true }),
      configOptions.filter(o => o === mode).length === 1 ? mismatch : { code: 'CODEX_MODE_UNCONFIRMED' });
  }
});

test('legacy set_model only for advertised models and only with native evidence', async () => {
  const legacy = { sessionId: 's', models: { currentModelId: 'a', availableModels: [{ modelId: 'b' }] } };
  const calls = [];
  const client = { setModel(...args) { calls.push(args); return { models: { currentModelId: 'b' } }; } };
  const result = await configureSelection(client, legacy, { model: 'b' });
  assert.equal(result.reportedSelection.model, 'b');
  await assert.rejects(configureSelection(client, legacy, { model: 'c' }), { code: 'MODEL_UNSUPPORTED' });
  assert.deepEqual(calls, [['s', 'b']]);
  await assert.rejects(configureSelection({ setModel: () => ({}) }, legacy, { model: 'b' }), mismatch);
});

test('abort after model control stops effort and mode', async () => {
  const controller = new AbortController();
  const calls = [];
  const client = { setOption(_, id) { calls.push(id); controller.abort(); return session; } };
  await assert.rejects(configureSelection(client, session, { backend: 'codex', confirmMode: true,
    model: 'b', reasoningEffort: 'high', signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(calls, ['model']);
});
