// Shared wire contract; no credentials, native arbitrary RPC or sessionId input.
export const PROTOCOL_VERSION = 2;

export const isDesktopClient = value => value === 'antigravity' || value === 'codex';
// Only omitted owner fields use the legacy default. Wire requests must identify
// their client explicitly; never coerce null, empty or unknown values.
export function ownerClient(input) {
  if (!Object.hasOwn(input, 'clientId')) return 'antigravity';
  if (!isDesktopClient(input.clientId)) throw Object.assign(new Error('Invalid desktop client (INVALID_INPUT).'), { code: 'INVALID_INPUT' });
  return input.clientId;
}
export const CREATION_ACTIONS = Object.freeze(['create', 'createStatus', 'listCreated', 'getModel', 'setModel']);
export const ACTION_FIELDS = Object.freeze({
  send: ['requestId', 'prompt', 'childHandle'],
  status: ['jobId', 'childHandle'],
  events: ['jobId', 'afterSeq', 'limit', 'childHandle'],
  result: ['jobId', 'childHandle'],
  create: ['requestId', 'model'],
  createStatus: ['requestId'],
  listCreated: ['offset', 'limit'],
  getModel: ['childHandle'],
  setModel: ['childHandle', 'model'],
});
export const PUBLIC_ERRORS = Object.freeze(['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'INVALID_BODY', 'GRANT_SCOPE_MISMATCH', 'REQUEST_CONFLICT', 'SESSION_BUSY', 'BRIDGE_UNAVAILABLE', 'MODEL_NOT_ALLOWED', 'MODEL_UNAVAILABLE', 'CREATION_LIMIT', 'CREATION_UNAVAILABLE', 'PROTOCOL_MISMATCH']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identity = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
const validModelField = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !value.includes('\0');
export const validEffort = value => validModelField(value, 64);
export function validModel(value) {
  return object(value) && Object.keys(value).every(k => ['provider', 'model', 'reasoningEffort'].includes(k)) &&
    validModelField(value.provider, 200) && validModelField(value.model, 200) &&
    (value.reasoningEffort === undefined || validEffort(value.reasoningEffort));
}
export const sameModel = (a, b) => a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort;
export function validateActionArgs(action, args, { creation = false } = {}) {
  const fail = () => { throw Object.assign(new Error('Unsupported desktop request.'), { code: 'INVALID_BODY' }); };
  if (!ACTION_FIELDS[action] || !object(args) || Object.keys(args).some(k => !ACTION_FIELDS[action].includes(k))) fail();
  if (!creation && (CREATION_ACTIONS.includes(action) || args.childHandle !== undefined)) fail();
  if (creation && !CREATION_ACTIONS.includes(action) && !identity(args.childHandle)) fail();
  if (['getModel', 'setModel'].includes(action) && !identity(args.childHandle)) fail();
  if (['send', 'create', 'createStatus'].includes(action) && (!identity(args.requestId) || args.requestId.length > 128)) fail();
  if (action === 'send' && (typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 200000 || args.prompt.includes('\0'))) fail();
  if (['status', 'events', 'result'].includes(action) && !identity(args.jobId)) fail();
  if ((action === 'setModel' || args.model !== undefined) && !validModel(args.model)) fail();
  for (const k of ['afterSeq', 'offset']) if (args[k] !== undefined && (!Number.isSafeInteger(args[k]) || args[k] < 0)) fail();
  if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > (action === 'listCreated' ? 100 : 200))) fail();
}
