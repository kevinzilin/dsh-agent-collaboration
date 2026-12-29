export function modelOptions(args) {
  // DSH's parameter schema tolerates extra properties. Never silently discard a
  // choice supplied under an internal name and then send on the default model.
  if (['executionConfig', 'reasoningEffort', 'effort'].some(key => Object.hasOwn(args, key))) {
    throw new Error('Use model and reasoning_effort for external agents');
  }
  const {model, reasoning_effort: reasoningEffort} = args;
  // Strict tool callers can populate unselected optional strings with ''.
  const executionConfig = {};
  for (const [key, value] of Object.entries({model, reasoningEffort})) {
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string' || value !== value.trim() || value.length > 256 || /^-|[\x00-\x1f\x7f]/.test(value)) {
      throw new Error(`Invalid ${key === 'model' ? 'model' : 'reasoning_effort'}`);
    }
    executionConfig[key] = value;
  }
  return executionConfig;
}
