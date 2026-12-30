import { optionValues, selectionOption } from '../../integrations/collaboration-mcp-core/session-options.mjs';
import { confirmCodexMode } from '../../integrations/acpx/codex-mode.mjs';

function mismatch(message) {
  throw Object.assign(new Error(message), { code: 'CONFIGURATION_MISMATCH' });
}

function snapshot(state) {
  const configOptions = state?.configOptions ?? [];
  if (!Array.isArray(configOptions) || configOptions.some(o => typeof o?.id !== 'string' || !o.id.trim()) ||
      new Set(configOptions.map(o => o.id)).size !== configOptions.length)
    mismatch('Invalid or duplicate native option ID');
  const model = selectionOption({ configOptions }, 'model');
  const effort = selectionOption({ configOptions }, 'thought_level');
  for (const option of [model, effort]) {
    if (option && (typeof option.currentValue !== 'string' || !option.currentValue.trim()))
      mismatch('Missing native selection value');
  }
  if (configOptions.filter(o => o.category === 'model' || o.id === 'model').length > 1 ||
      configOptions.filter(o => o.category === 'thought_level' || o.id === 'reasoning_effort' || o.id === 'thought_level').length > 1 ||
      (model && model === effort)) mismatch('Ambiguous native selection');
  const legacy = model ? undefined : state?.models?.currentModelId ?? state?.currentModelId;
  return { configOptions, model, effort, selection: {
    model: model?.currentValue ?? legacy, reasoningEffort: effort?.currentValue,
  } };
}

function verify({ selection }, expected) {
  for (const key of ['model', 'reasoningEffort']) {
    if (expected?.[key] !== undefined && selection[key] !== expected[key])
      mismatch(`Native response did not confirm ${key}`);
  }
}

export async function configureSelection(client, session, {
  backend, model, reasoningEffort, savedSelection, permissions, confirmMode = false, signal,
} = {}) {
  signal?.throwIfAborted();
  const { sessionId } = session;
  let current = snapshot(session);
  const targetModel = model ?? savedSelection?.model;
  const targetEffort = reasoningEffort ?? (model === undefined || model === savedSelection?.model
    ? savedSelection?.reasoningEffort : undefined);
  const finalExpected = { model: targetModel ?? current.selection.model,
    reasoningEffort: targetEffort ?? current.selection.reasoningEffort };

  // A model switch can replace the effort control and its entire catalog.
  for (const [key, value, explicit] of [
    ['model', targetModel, model !== undefined],
    ['effort', targetEffort, reasoningEffort !== undefined],
  ]) {
    const selKey = key === 'model' ? 'model' : 'reasoningEffort';
    if (value === undefined || (!explicit && current.selection[selKey] === value)) continue;
    const option = current[key];
    const legacy = key === 'model' && !option && Array.isArray(session.models?.availableModels) &&
      session.models.availableModels.some(m => m.modelId === value);
    if (!legacy && (!Array.isArray(option?.options) || !optionValues(option).some(o => o.value === value))) {
      if (key === 'model' && explicit)
        throw Object.assign(new Error('Model not advertised by backend'), { code: 'MODEL_UNSUPPORTED' });
      mismatch(key === 'model' ? 'Model not advertised by backend' : 'Reasoning effort not advertised for this model');
    }
    let response;
    try {
      response = legacy ? await client.setModel(sessionId, value) : await client.setOption(sessionId, option.id, value);
    } catch {
      signal?.throwIfAborted();
      mismatch(`Native ${key} control failed`);
    }
    signal?.throwIfAborted();
    current = snapshot(response);
    if (!legacy && current[key]?.id !== option.id) mismatch(`Missing native ${key} receipt`);
    if (key === 'model') verify(current, targetEffort !== undefined ? { model: targetModel } : finalExpected);
  }
  verify(current, finalExpected);
  if (backend === 'codex' && confirmMode) {
    const response = await confirmCodexMode({ permissions, signal,
      setMode: value => client.setOption(sessionId, 'mode', value) });
    const confirmed = snapshot(response);
    verify(confirmed, current.selection);
    current = confirmed;
  }
  const { configOptions, selection } = current;
  return { configOptions, selection, reportedSelection: { ...selection } };
}
