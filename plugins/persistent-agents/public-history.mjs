import { createStreamRedactor, redactText } from '../../integrations/collab-core/stream-redaction.mjs';

// This is a projection of sessions/show, NEVER the CLI's flattened history:
// acpx 0.23 incorporates private and tool blocks in its textPreview.
const MAX_PREVIEW = 8192;
const MAX_RESPONSE_BYTES = 512 * 1024; // DSH's outer JSON collection budget is 1 MiB.
const MAX_TEXT = 16 * 1024 * 1024;
const MAX_BLOCKS = 100000;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const oneKey = (obj, key) => object(obj) && Object.hasOwn(obj, key) && Object.keys(obj).length === 1;
const safeId = id => typeof id === 'string' && /^[a-z0-9._:-]{1,160}$/i.test(id) && redactText(id) === id;
function unavailable() {
  return Object.assign(new Error('Public history is unavailable.'), {code:'HISTORY_UNAVAILABLE'});
}
function project(record, limit) {
  if (record?.schema !== 'acpx.session.v1' || !safeId(record.acpxRecordId) || !safeId(record.acpSessionId) ||
      !Number.isInteger(limit) || limit < 1 || limit > 100 || !Array.isArray(record.messages) || record.messages.length > MAX_BLOCKS) throw unavailable();
  // Like the old preview this is the conversation timestamp, not a claim that
  // the native backend supplied a separate timestamp for each message.
  const stamp = record.updated_at;
  const timestamp = typeof stamp === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(stamp) && Number.isFinite(Date.parse(stamp)) ? stamp : null;
  const entries=[];
  let truncated=false, blocks=0, total=0, stream, priorRole, preview='';
  function append(value) {
    const room=MAX_PREVIEW-preview.length;
    if (value.length>room) truncated=true;
    if (room>0) preview+=value.slice(0,room);
  }
  function emit() {
    const textPreview=preview.trim();
    if (textPreview) {
      entries.push({role:priorRole,timestamp,textPreview});
      if (entries.length>limit) entries.shift();
    }
    preview='';
  }
  for (const message of record.messages) {
    const role=oneKey(message,'User')?'user':oneKey(message,'Agent')?'assistant':null;
    if (!role) continue;
    const body=role==='user'?message.User:message.Agent;
    const keys=role==='user'?['id','content']:['content','tool_results'];
    if (!object(body) || Object.keys(body).some(k=>!keys.includes(k)) || !Array.isArray(body.content)) continue;
    blocks+=body.content.length;
    if (blocks>MAX_BLOCKS) throw unavailable();
    let first=true;
    for (const part of body.content) {
      if (!oneKey(part,'Text') || typeof part.Text!=='string' || !part.Text) continue;
      total+=part.Text.length;
      if (total>MAX_TEXT) throw unavailable();
      if (first) {
        // acpx can store consecutive user_message_chunk events as separate User
        // entries. Preserve redactor state across them, even across a limit cut.
        if (stream && priorRole!==role) { append(stream.finish()); stream=null; }
        emit();
        stream??=createStreamRedactor();
        priorRole=role;
        first=false;
      }
      append(stream.push(part.Text));
    }
  }
  if (stream) append(stream.finish());
  emit();
  // Retain the newest complete previews, reserving space for the envelope.
  let remaining=MAX_RESPONSE_BYTES-1024;
  for (let i=entries.length-1; i>=0; i--) {
    remaining-=Buffer.byteLength(JSON.stringify(entries[i]))+1;
    if (remaining<0) { truncated=true; entries.splice(0,i+1); break; }
  }
  const row={id:record.acpxRecordId,sessionId:record.acpSessionId,limit,count:entries.length,entries};
  return {ok:true,exitCode:0,rows:[row],text:'',stopReason:null,truncated};
}

/** Caller owns exact record/scope checks and must also sanitize transport errors. */
export function publicHistory(record, limit=10) {
  try { return project(record,limit); }
  catch { throw unavailable(); } // No input, nested cause, path or original exception.
}
