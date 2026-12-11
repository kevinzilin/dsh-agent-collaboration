const string = { type: 'string', minLength: 1 };
const childHandle = { ...string, description: 'Required for v2 created sessions; returned by creation_status. Not a native sessionId.' };
const model = { type: 'object', additionalProperties: false, properties: { provider: string, model: string, reasoningEffort: string }, required: ['provider', 'model'] };
const schema = (extra, required) => ({ type: 'object', additionalProperties: false, properties: { pairingId: { ...string, description: 'Non-secret pairing ID issued by the DSH owner UI. Never pass credentials.' }, ...extra }, required: ['pairingId', ...required] });
export const desktopTools = [
  { name: 'dsh_desktop_send', description: 'Fulfil natural-language requests to use DSH; reuse the contextually related authorized desktop session by default and manage handles internally, without requiring the user to name tools. Submit to an owner-paired or ready created DSH desktop session. V2 requires childHandle. Accepted is not completed. Reuse requestId only for identical input; never automatically retry connection loss.', inputSchema: schema({ requestId: string, prompt: string, childHandle }, ['requestId', 'prompt']) },
  { name: 'dsh_desktop_status', description: 'Read the paired DSH job state. V2 requires the same childHandle. No approval or configuration changes.', inputSchema: schema({ jobId: string, childHandle }, ['jobId']), annotations: { readOnlyHint: true } },
  { name: 'dsh_desktop_events', description: 'Read public request-attributed DSH job events. V2 requires childHandle. Never returns raw sessions or private reasoning.', inputSchema: schema({ jobId: string, childHandle, afterSeq: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, ['jobId']), annotations: { readOnlyHint: true } },
  { name: 'dsh_desktop_result', description: 'Read a paired DSH result and attribution limitations. V2 requires childHandle; unknown is not success.', inputSchema: schema({ jobId: string, childHandle }, ['jobId']), annotations: { readOnlyHint: true } },
  { name: 'dsh_desktop_create_session', description: 'Request a real session in the existing DSH Host under an explicit v2 owner creation grant. Fixed workspace/preset/permissions; optional model must be authorized. Creates no prompt. Stable requestId is mandatory; unknown is never automatically retried.', inputSchema: schema({ requestId: string, model }, ['requestId']) },
  { name: 'dsh_desktop_creation_status', description: 'Read a creation operation by its original requestId. Only ready exposes a usable childHandle. Does not rerun creation.', inputSchema: schema({ requestId: string }, ['requestId']), annotations: { readOnlyHint: true } },
  { name: 'dsh_desktop_list_created', description: 'List only creations belonging to this active owner creation grant, not all workspace sessions.', inputSchema: schema({ offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, []), annotations: { readOnlyHint: true } },
  { name: 'dsh_desktop_get_model', description: 'Read the current session-local model of one authorized created session.', inputSchema: schema({ childHandle }, ['childHandle']), annotations: { readOnlyHint: true } },
  { name: 'dsh_desktop_set_model', description: 'Switch an authorized created session while idle, preserving its history. The grant default is only the starting configuration: a model-range grant permits any selected model and its reasoning efforts captured from the catalog at authorization. Legacy grants retain their exact allowed combinations. Never change global defaults or choose a route outside the grant.', inputSchema: schema({ childHandle, model }, ['childHandle', 'model']) },
];
const actions = { create_session: 'create', creation_status: 'createStatus', list_created: 'listCreated', get_model: 'getModel', set_model: 'setModel' };
export function desktopAction(name) {
  if (!desktopTools.some(t => t.name === name)) return null;
  const suffix = name.slice('dsh_desktop_'.length);
  return actions[suffix] ?? suffix;
}
