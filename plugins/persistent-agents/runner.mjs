import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { mkdir, open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
export function classifyCliError(value) {
  const text = typeof value === 'string' ? value : value?.message ?? value?.error?.message ?? value?.data?.details ?? String(value ?? '');
  if (/selected model is at capacity|model is at capacity/i.test(text)) return ['MODEL_AT_CAPACITY', text];
  if (/401\s+unauthorized|missing bearer|authentication required|not authenticated/i.test(text)) return ['AUTHENTICATION_FAILED', text];
  if (/no rollout found for thread id|no archived rollout found for thread id/i.test(text)) return ['SESSION_ROLLOUT_MISSING', text];
  return null;
}

import { resolveAcpxPaths } from '../../integrations/acpx/runtime-paths.mjs';
export function validate(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('Input object required');
  if (a.stream !== undefined && typeof a.stream !== 'boolean') throw new Error('stream must be boolean');
  if (a.stream === true && a.action !== 'send') throw new Error('stream is only supported for send');
  if (a.onEvent !== undefined && typeof a.onEvent !== 'function') throw new Error('onEvent must be a function');
  if (a.onEvents !== undefined && typeof a.onEvents !== 'function') throw new Error('onEvents must be a function');
  if (a.signal !== undefined && (typeof a.signal?.addEventListener !== 'function' || typeof a.signal?.aborted !== 'boolean')) throw new Error('signal must be an AbortSignal');
  if (!['codex','antigravity'].includes(a.backend)) throw new Error('Invalid backend');
  if (!['ensure','configure','send','status','history','trace','summary','close','cancel'].includes(a.action)) throw new Error('Invalid action');
  if (a.session === undefined) a.session = 'default';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(a.session)) throw new Error('session must be 1-64 letters/digits/_/-');
  if (typeof a.cwd !== 'string' || !a.cwd) throw new Error('cwd required');
  if (a.action === 'send' && (typeof a.prompt !== 'string' || !a.prompt.trim())) throw new Error('prompt required');
  if (a.autoEnsure !== undefined && typeof a.autoEnsure !== 'boolean') throw new Error('autoEnsure must be boolean');
  for (const key of ['model','reasoning_effort','mode']) if (a[key] !== undefined && (typeof a[key] !== 'string' || !a[key].trim() || a[key].startsWith('-'))) throw new Error('Invalid '+key);
  if (a.action==='send' && ['model','reasoning_effort','mode'].some(k=>a[k]!==undefined)) throw new Error('Use configure before send');
  if (a.mode !== undefined) throw new Error('Mode changes are not exposed: this acpx backend does not provide reliable live mode confirmation. Approval policy is not a sandbox.');
  if (a.permissions !== undefined && !['approve-reads','deny-all','approve-all'].includes(a.permissions)) throw new Error('Invalid permissions');
  if (a.timeout !== undefined && (!Number.isInteger(a.timeout)||a.timeout<10||a.timeout>1800)) throw new Error('timeout must be 10..1800 seconds');
  if (a.executionTimeout !== undefined && (!Number.isInteger(a.executionTimeout)||a.executionTimeout<10||a.executionTimeout>86400)) throw new Error('executionTimeout must be 10..86400 seconds');
  if (a.limit !== undefined && (!Number.isInteger(a.limit) || a.limit < 1 || a.limit > 100)) throw new Error('limit must be 1..100');
}
export function summarizeShow(row) {
  return {recordId:row.acpxRecordId, nativeSessionId:row.acpSessionId, name:row.name,cwd:row.cwd,closed:row.closed,
    model:row.acpx?.current_model_id, currentMode:row.acpx?.current_mode_id, desiredMode:row.acpx?.desired_mode_id, desiredOptions:row.acpx?.desired_config_options,
    configOptions:(row.acpx?.config_options??[]).filter(o=>['model','thought_level','mode'].includes(o.category)),
    messageCount:row.messages?.length,lastAgentExitAt:row.lastAgentExitAt,sessionOrigin:row.acpx?.session_origin};
}
export function assertNotAborted(a) {
  if (a.signal?.aborted) throw Object.assign(new Error('Operation aborted before CLI admission'), { code: 'ABORTED' });
}
export function serializeError(error) {
  return { ok: false, code: error?.code ?? 'RUNNER_FAILED', error: error?.message ?? String(error), details: error?.details ?? null };
}
export function outputFrame(type, value, stream = false) {
  if (!stream) return value;
  if (type === 'error') return { schemaVersion: 1, type, error: { code: value.code, message: value.error, details: value.details } };
  return { schemaVersion: 1, type, [type]: value };
}
export async function run(a, execute, deps = {}) {
  validate(a);
  assertNotAborted(a);
  if (a.action === 'trace' || a.action === 'summary') {
    const readTrace = deps.readTrace ?? (await import('./trace-store.mjs')).readTrace;
    return readTrace(a);
  }
  const rawExecute = execute ?? executeCli;
  // Recheck after each async phase, not only before ensure: a cancellation during
  // show/status must never advance to a later configuration mutation.
  execute = argv => { assertNotAborted(a); return rawExecute(argv); };
  const prefix=['--cwd',a.cwd,'--format','json','--timeout',String(a.timeout??180),'--ttl','30','--non-interactive-permissions','deny','--'+(a.permissions??'approve-reads')];
  const cmd=async tail=>execute([...prefix,a.backend,...tail]);
  if(a.action==='ensure') {
    if(['model','reasoning_effort','mode'].some(k=>a[k]!==undefined))throw new Error('Use configure after ensure');
    const ensured=await cmd(['sessions','ensure','--name',a.session]);
    // Unlike ensure, show uses exact cwd; reject accidentally inherited parent scope.
    await cmd(['sessions','show',a.session]);
    return ensured;
  }
  // Controls may walk to a parent directory in acpx. Pin exact scope before any mutation.
  let exact;
  if(['configure','cancel','close','send'].includes(a.action)){
    if (a.action === 'send' && a.autoEnsure !== false) {
      // Persistent-by-default callers may omit an explicit ensure. This is
      // still creation-only: an existing record is never reset or rebound.
      await cmd(['sessions','ensure','--name',a.session]);
    }
    const shown=await cmd(['sessions','show',a.session]);exact=shown.rows.find(r=>r.schema==='acpx.session.v1');
    if(!exact || exact.closed || resolve(exact.cwd).toLowerCase()!==resolve(a.cwd).toLowerCase())throw new Error('EXACT_SESSION_REQUIRED');
  }
  if(a.action==='configure') {
    if(!['model','reasoning_effort'].some(k=>a[k]!==undefined))throw new Error('Provide model or reasoning_effort');
    const checkIdle = async () => {
      const status=await cmd(['status','-s',a.session]);
      assertNotAborted(a);
      const rows=status.rows.filter(r=>r.action==='status_snapshot');
      const current=rows.length===1 ? rows[0] : null;
      if(!current || current.acpxRecordId!==exact.acpxRecordId || current.acpxSessionId!==exact.acpSessionId ||
        (exact.agentSessionId && current.agentSessionId!==exact.agentSessionId)) throw Object.assign(new Error('Session status/identity is unknown; inspect before configure'),{code:'SESSION_STATUS_UNKNOWN'});
      // acpx 0.23 alive reports owner health, NOT prompt activity. Never infer
      // idle from queueDepth=0 (active prompt is not included in queueDepth).
      if(current.status==='alive')throw Object.assign(new Error('Session owner remains active or in its idle cooldown; wait for TTL release (normally 30s), then inspect again'),{code:'SESSION_OWNER_ACTIVE'});
      if(current.status!=='idle')throw Object.assign(new Error('Session is not confirmed idle; inspect before configure'),{code:'SESSION_STATUS_UNKNOWN'});
    };
    await checkIdle();
    const cfgResult=await execute(['--cwd',a.cwd,'--format','json','config','show']);
    const cfg=cfgResult.rows.find(r=>r.agents);
    if(!cfg?.agents?.[a.backend]?.argv)throw new Error('Explicit shared launcher configuration required');
    if(cfg.authMethods?.length || cfg.permissionPolicy)throw new Error('Custom auth/policy requires explicit shared integration; refusing implicit change');
    const strictConfigure=deps.strictConfigure ?? (await import('./shared-send.mjs')).strictConfigure;
    const snapshot=await strictConfigure({...a,record:exact,argv:cfg.agents[a.backend].argv,
      cliConfig:{authPolicy:cfg.authPolicy,nonInteractivePermissions:cfg.nonInteractivePermissions},checkIdle});
    assertNotAborted(a);
    return {ok:true,action:'configured',session:summarizeShow(snapshot)};
  }
  if(a.action==='send'){
    const cfgResult=await execute(['--cwd',a.cwd,'--format','json','config','show']);
    const cfg=cfgResult.rows.find(r=>r.agents);
    const argv=cfg?.agents?.[a.backend]?.argv;
    if(!argv)throw new Error('Explicit shared launcher configuration required');
    if(cfg.authMethods?.length || cfg.permissionPolicy)throw new Error('Custom auth/policy requires explicit shared integration; refusing implicit change');
    const sharedSend = deps.sharedSend ?? (await import('./shared-send.mjs')).sharedSend;
    const saveTrace = deps.saveTrace ?? (await import('./trace-store.mjs')).saveTrace;
    assertNotAborted(a);
    try {
      const result = await sharedSend({...a,record:exact,argv,cliConfig:{authPolicy:cfg.authPolicy,nonInteractivePermissions:cfg.nonInteractivePermissions}});
      if (result?.traceAvailable) {
        try { await saveTrace(a, result); }
        catch (traceError) { result.traceWarning = traceError.message; }
      }
      return result;
    } catch (sendError) {
      if (sendError?.details?.traceAvailable) {
        try { await saveTrace(a, sendError.details); }
        catch (traceError) { sendError.details.traceWarning = traceError.message; }
      }
      throw sendError;
    }
  }
  if(a.action==='status') {
    const status=await cmd(['status','-s',a.session]);
    const show=await cmd(['sessions','show',a.session]);
    return {ok:true,status:status.rows,session:summarizeShow(show.rows.find(r=>r.schema==='acpx.session.v1')??{})};
  }
  if(a.action==='history')return cmd(['sessions','history',a.session,'--limit',String(a.limit??10)]);
  if(a.action==='close')return cmd(['sessions','close',a.session]);
  return cmd(['cancel','-s',a.session]);
  async function executeCli(argv) {
    const cli=(deps.resolveAcpxPaths ?? resolveAcpxPaths)().cli;
    const p=(deps.spawn ?? spawn)(process.execPath,[cli,...argv],{cwd:a.cwd,stdio:['pipe','pipe','pipe'],windowsHide:true});
    const rows=[];let text='',stopReason=null,error=null,bytes=0,stderr='';
    const lineReader=createInterface({input:p.stdout});
    lineReader.on('line',line=>{bytes+=Buffer.byteLength(line);if(bytes>16*1024*1024){error='OUTPUT_LIMIT';return;}let r;try{r=JSON.parse(line)}catch{return;}
      if(r.method==='session/update') {const u=r.params?.update;if(u?.sessionUpdate==='agent_message_chunk'&&u.content?.type==='text')text+=u.content.text;return;}
      if(r.result?.stopReason)stopReason=r.result.stopReason;
      if(r.error)error=r.error;
      if(r.type==='error')error=r;
      if(r.action||r.schema||(!r.jsonrpc&&r.type!=='event'))rows.push(r);
    });
    p.stderr.on('data',b=>{stderr=(stderr+b.toString()).slice(-4000)});
    if(a.action==='send'&&argv.includes('--file'))p.stdin.end(a.prompt);else p.stdin.end();
    const code=await new Promise((resolve,reject)=>{p.on('error',reject);p.on('close',resolve)});
    if(code!==0||error){const details={exitCode:code,error,rows:rows.slice(-4),message:stderr.slice(-1500),partialText:text.slice(-16000)};const classified=classifyCliError(details.message)||classifyCliError(details.error)||classifyCliError(details.rows);const err=new Error(classified?.[1]??'ACPX_COMMAND_FAILED');err.code=classified?.[0]??error?.code??'ACPX_COMMAND_FAILED';err.details=details;throw err;}
    if(argv.includes('prompt') && stopReason!=='end_turn'){const err=new Error('ACPX_NON_COMPLETED');err.code='ACPX_NON_COMPLETED';err.details={stopReason,text:text.slice(-16000)};throw err;}
    return {ok:true,exitCode:code,rows,text:text.slice(-64000),stopReason,truncated:text.length>64000};
  }
}

export async function withSessionLock(a,fn){
 validate(a);
 assertNotAborted(a);
 if(!['ensure','configure','send','close'].includes(a.action))return fn();
 const dir=join(homedir(),'.acpx','dsh-locks');await mkdir(dir,{recursive:true});
 const key=createHash('sha256').update([a.backend,resolve(a.cwd).toLowerCase(),a.session].join('\n')).digest('hex');
 const path=join(dir,key+'.lock');let fd;
 try{fd=await open(path,'wx');await fd.writeFile(JSON.stringify({pid:process.pid,session:a.session,cwd:a.cwd,createdAt:new Date().toISOString()}));}
 catch(e){if(e.code==='EEXIST')throw new Error('SESSION_LOCKED: another shared runner owns this session; inspect before retrying. Stale lock requires explicit verification.');throw e;}
 try{return await fn()}finally{await fd.close();await unlink(path)}
}
// Injectable wire boundary: tests exercise actual frames without HOME locks,
// installed runtime imports, CLI subprocesses, or user trace writes.
export async function handleRequest(line, options = {}) {
  const write = options.write ?? (frame => new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(frame) + '\n', error => error ? reject(error) : resolve());
  }));
  let stream = false;
  try {
    const a = JSON.parse(line);
    // Validate serialized input BEFORE replacing fields. A caller may not smuggle
    // an onEvent/signal object or truthy string into the in-memory API.
    validate(a);
    if (a.signal !== undefined || a.onEvent !== undefined || a.onEvents !== undefined) throw new Error('signal/onEvent/onEvents are in-memory only');
    stream = a.stream === true;
    a.signal = options.signal;
    if (stream) a.onEvent = event => write(outputFrame('event', event, true));
    const result = await (options.withSessionLock ?? withSessionLock)(a, () => (options.run ?? run)(a));
    await write(outputFrame('result', result, stream));
    return true;
  } catch (error) {
    await write(outputFrame('error', serializeError(error), stream));
    return false;
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
 const controller=new AbortController();const rl=createInterface({input:process.stdin});let started=false;
 rl.on('line',line=>{
  if(started){try{if(JSON.parse(line).cancel===true)controller.abort()}catch{}return;}
  if(!line.trim())return;started=true;
  handleRequest(line,{signal:controller.signal}).then(ok=>{if(!ok)process.exitCode=1;})
   .catch(()=>{process.exitCode=1;}) // A broken stdout cannot carry another error frame.
   .finally(()=>{rl.close();process.stdin.destroy();});
 });
}
