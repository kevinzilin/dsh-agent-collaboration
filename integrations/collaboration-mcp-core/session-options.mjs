// Stored selections can be read without loading an ACP client or a launcher.
export function optionValues(option) {
  return (option?.options ?? []).flatMap(o => Array.isArray(o.options) ? o.options : [o]).filter(o => typeof o.value === 'string');
}
export function selectionOption(session, category) {
  return session.configOptions?.find(o => o.category === category)
    ?? session.configOptions?.find(o => category === 'model' ? o.id === 'model' : /^(reasoning_effort|thought_level|effort|thinking_level)$/.test(o.id));
}
