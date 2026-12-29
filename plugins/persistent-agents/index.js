import { modelOptions } from '../agent-collaboration/model-options.mjs';
import { createRequire } from 'node:module';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { createCollaborationReader } from '../../integrations/collab-core/index.mjs';
import { notificationOf } from '../../integrations/collab-core/wait-jobs.mjs';
import { collaborationRoot } from '../../integrations/antigravity-codex-mcp/collaboration.mjs';
import { runBatch, validateBatch } from './batch.mjs';
import { publicOperationError, publicSelection } from '../../integrations/collab-core/projection.mjs';
import { accessField, accessTools, authorizeExternalAccess, authorizeFullApproval, queryAccess } from '../../integrations/collaboration-mcp-core/access.mjs';
import { projectAccess as readProjectAccess } from '../../integrations/collaboration-mcp-core/project-grants.mjs';
export const name='persistent-external-agents';
export const inject=['tools','subagents','subprocess','workingDirectory','profileContext'];
const here=dirname(fileURLToPath(import.meta.url));

// DSH takes a property DSL. queryAccess enforces the full JSON Schema bounds.
function accessParameters({ properties, required }) {
  return Object.fromEntries(Object.entries(properties).map(([key, field]) => {
    const { type, description, minimum, maximum } = field;
    const parameter = { type, description };
    if (field.enum) parameter.enum = field.enum;
    if (required.includes(key)) parameter.required = true;
    if (minimum !== undefined && maximum !== undefined) parameter.description += ` Range: ${minimum}..${maximum}.`;
    return [key, parameter];
  }));
}

export async function apply(ctx,config,deps={}){
 if(ctx.profileContext?.name==='acp' || process.env.DSH_ACP_CONTROL_FD==='3')return;
 const req=createRequire(join(config.runtimeDir,'package.json'));
 const defineTool=deps.defineTool??(await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-tools')).href)).defineTool;
 const subprocessRunHandle=deps.subprocessRunHandle??(await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-subagent')).href)).subprocessRunHandle;
 const spawn=(args,worker='runner.mjs',receipt=false)=>ctx.subprocess.spawn({
   argv:[config.node,join(here,worker),...(receipt?['--receipt']:[])],cwd:args.cwd,
   env:{ELECTRON_RUN_AS_NODE:'1',...(deps.root&&{DSH_COLLAB_ROOT:deps.root})},graceMs:3000,
   stdio:{stdin:'pipe',stdout:{maxBytes:1024*1024},stderr:receipt?'pipe':{maxBytes:8000}}
 });
 function result(child,action){return child.done.then(out=>{
   const stream=child.collected.stdout.readFrom(0);if(stream.lossy)throw new Error('Persistent agent output limit exceeded');
   let v;try{v=JSON.parse(stream.text)}catch{throw new Error('Persistent agent runner failed without a valid result (exit '+out.exitCode+')')}
   if(out.exitCode!==0||!v.ok){
     if(action==='send'&&v.jobId)v.details={...v.details,jobId:v.jobId,jobState:v.jobState};
     const safe=publicOperationError(v,action);
     throw Object.assign(new Error(safe.error),{code:safe.code,details:{ok:false,...safe}});
   }
   return v;
 });}
 async function cleanup(child){child.terminate();await child.waitForExit();}
 async function control(args,signal){
   signal?.throwIfAborted();const child=spawn(args);child.stdin.end(JSON.stringify(args)+'\n');
   const timer=setTimeout(()=>child.terminate(),((args.timeout??60)*4+15)*1000);
   const abort=()=>child.terminate();signal?.addEventListener('abort',abort,{once:true});
   try{return await result(child,args.action)}finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);await cleanup(child)}

 }
 for (const {name,description,inputSchema} of accessTools('dsh')) {
   const parameters=accessParameters(inputSchema);
   ctx.tools.register(defineTool({name,description,parameters,output:{schema:{type:'json'},render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}]},isConcurrencySafe:()=>true,
     async execute(args,exec){
       if(!exec.agent)throw new Error('Requires caller');
       exec.signal.throwIfAborted();
       return queryAccess('dsh',name,args,{...deps.accessDeps,node:config.node,signal:exec.signal});
     }}));
 }
 const provider='local-persistent-acpx';
 const root=deps.root??collaborationRoot();
 const reader=createCollaborationReader({root,sourceBackend:'dsh',
   canAccess:job=>job.sourceBackend==='dsh'&&job.transport==='acp'});
 const outputOf=value=>[{type:'text',text:JSON.stringify(value)}];
 const unknown='Persistent ACPX outcome is unknown. Inspect the original job and session. Do not resubmit.';
 function startBatch(request){
   const {items,mode,timeoutMs}=request.agentOptions.batch;
   const observer=new AbortController();
   const signal=AbortSignal.any([request.signal,observer.signal]);
   function startItem(item){
     const a={...item.agentOptions,cwd:item.cwd,prompt:item.prompt,action:'send',
       requestId:randomUUID(),hostSessionId:request.parent.id};
     const child=spawn(a,'collaboration-worker.mjs',true);
     // Drain stderr independently. stdout remains a single final JSON frame.
     const lines=createInterface({input:child.stderr});
     return new Promise((resolve,reject)=>{
       lines.on('line',line=>{
         if(line.startsWith('accepted:'))resolve({jobId:line.slice('accepted:'.length)});
       });
       lines.once('error',reject);
       lines.once('close',()=>reject(new Error('Worker closed before admission')));
       child.done.catch(reject);
       child.stdin.once('error',reject);
       child.stdin.end(JSON.stringify(a)+'\n');
     });
   }
   const result=runBatch({items,mode,timeoutMs,signal,reader,root,startItem}).then(value=>{
     const output=outputOf(value);
     if(value.notifications.some(n=>n.state==='unknown'))return {stopReason:'error',output,diagnostic:unknown};
     if(value.timedOut||value.notifications.some(n=>n.state!=='completed'))
       return {stopReason:'error',output,diagnostic:'Inspect original jobs with external_subagent_result. Pending jobs were not cancelled. Do not resubmit.'};
     return {stopReason:'completed',output};
   },()=>({stopReason:signal.aborted?'aborted':'error',output:[],diagnostic:'Batch observation stopped. Inspect original sessions. Do not resubmit.'}));
   // DSH disposes the activation after delivery. It owns only the observer.
   return {id:randomUUID(),result,async dispose(){observer.abort();await result;}};
 }
 ctx.subagents.registerProvider({name:provider,capabilities:{agentOptions:true,agentPreset:false,outputSchema:false,depthLimit:false},inheritsParentContext:false,
  async start(request){
   request.signal.throwIfAborted();
   if(request.agentOptions?.batch)return startBatch(request);
   // The DSH parent owns the sidebar session. Never take this from tool input.
   const a={...request.agentOptions,hostSessionId:request.parent?.id,cwd:request.cwd,action:'send',requestId:randomUUID(),prompt:request.prompt.filter(p=>p.type==='text').map(p=>p.text).join('\n')};
   const child=spawn(a,'collaboration-worker.mjs');child.stdin.write(JSON.stringify(a)+'\n');let aborting=false;let cancelTimer;let settled=false;
   const requestCancel=()=>{if(settled||aborting)return;aborting=true;try{child.stdin.write('{"cancel":true}\n')}catch{}cancelTimer=setTimeout(()=>child.terminate(),15000);};
   request.signal.addEventListener('abort',requestCancel,{once:true});
   if(request.signal.aborted)requestCancel();
   const timer=a.executionTimeout===undefined?undefined:setTimeout(requestCancel,(a.executionTimeout+60)*1000);
   function deliver(v){
     const {jobId,jobState}=v.ok?v:v.details??v;
     const state=jobState??(v.ok?'completed':'failed');
     const notification=request.parent&&jobId?notificationOf({jobId,state}):undefined;
     const output=outputOf({...v,notification});
     if(state==='unknown')return {stopReason:'error',output,diagnostic:unknown};
     if(!v.ok||state!=='completed')return {stopReason:aborting?'aborted':'error',output,
       diagnostic:'Persistent ACPX operation did not complete. Inspect status/history before retrying; no automatic retry.'};
     return {stopReason:'completed',output};
   }
   const completion=result(child,'send').then(deliver,e=>deliver(e.details??{code:e.code,error:e.message}))
     .finally(()=>{settled=true;clearTimeout(timer);clearTimeout(cancelTimer);request.signal.removeEventListener('abort',requestCancel)});
   return subprocessRunHandle({id:randomUUID(),result:completion,signal:request.signal,onAbort:requestCancel,requestCancel,teardown:async()=>{clearTimeout(cancelTimer);await cleanup(child)}});
  }
 });
 const common={backend:{type:'string',required:true,enum:['codex','antigravity'],description:'Backend.'},session:{type:'string',description:'Persistent session name, 1-64 letters/digits/_/-. Defaults to default scoped by exact cwd; persistent continuity is the default.'},cwd:{type:'string',description:'Exact project directory. Defaults to this session directory; no implicit sharing across directories.'}};
 ctx.tools.register(defineTool({name:'external_session',description:'Manage shared acpx persistent sessions used by DSH and Antigravity. ensure creates only if absent; configure changes model/effort in the same confirmed-idle session, including sessions with history, without generation. A healthy owner may need its TTL (30s) to expire; running/unknown sessions are rejected; status/history inspect; cancel requests interruption of the current turn (only DSH jobs in this exact session, cancelling is unconfirmed); close retires the session (not just disconnect). Never use ensure to reset an existing session. One caller should own a session at a time.',parameters:{...common,action:{type:'string',required:true,enum:['ensure','configure','status','history','trace','summary','cancel','close'],description:'Operation.'},model:{type:'string',description:'configure only: native model ID; query list_external_agent_models first.'},reasoning_effort:{type:'string',description:'configure only: exact model-supported effort.'},limit:{type:'integer',description:'history/trace/summary only: 1..100 recent events or records.'}},output:{schema:{type:'json'},render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}]},isConcurrencySafe:()=>false,
 async execute(args,exec){
   // The host may accept extra keys. Never let a control request smuggle a
   // send, privileged approval policy or alternate collaboration store.
   const {action, backend, session='default', limit}=args;
   if(!['ensure','configure','status','history','trace','summary','cancel','close'].includes(action) ||
      Object.keys(args).some(key=>!['action','backend','session','cwd','model','reasoning_effort','limit'].includes(key))) {
     throw new Error('Invalid persistent session control');
   }
   const cwd=resolve(await ctx.workingDirectory.ensure(exec.agent,exec.signal),args.cwd??'.');
   const {model, reasoningEffort}=modelOptions(args);
   return control({action,backend,session,cwd,timeout:60,model,reasoning_effort:reasoningEffort,limit},exec.signal);
 }
 }));
 const sendParameters={...common,
  model:{type:'string',description:'Exact native ID from list_external_agent_models for this backend, set before the first prompt or on confirmed idle. Omit or use an empty string to keep the session choice or native default.'},
  reasoning_effort:{type:'string',description:'Exact effort supported by the selected or current model. Omit or use an empty string for no override.'},
  access: {...accessField, description:'Default read. Use review for inspection, develop only with a project grant, full only with explicit user consent and a live full grant.'},
  prompt:{type:'string',required:true,description:'Task or follow-up message. With read-only access, Codex can use local read-only commands in its verified sandbox. Antigravity uses built-in readers.'},description:{type:'string',required:true,description:'Short task label.'},timeout:{type:'integer',description:'Observation hint in seconds, 10..1800 (default 180); it does not cancel backend execution.'}};
 const activationOutput={schema:{type:'object',additionalProperties:false,properties:{kind:{type:'string',required:true},name:{type:'string',required:true}}},render:(_a,v)=>[{type:'text',text:'started persistent turn '+v.name}]};
 async function prepare(args,exec){
   if(!exec.agent)throw new Error('Requires caller');
   if(Object.hasOwn(args,'permissions') || Object.hasOwn(args,'permissionMode')) throw new Error('Use access only for DSH delegation');
   // The resolved request includes adapter defaults. model.current() is the next step's choice.
   const sender=publicSelection(exec.agent.session?.requestHeader?.()?.config ?? exec.agent.model?.current?.());
   const cwd=resolve(await ctx.workingDirectory.ensure(exec.agent,exec.signal),args.cwd??'.');
   const {permissions}=await authorizeExternalAccess('dsh',args.backend,{access:'read',...args,cwd},deps.accessDeps?.projectAccess);
   const executionConfig=modelOptions(args);
   const agentOptions={backend:args.backend,session:args.session??'default',autoEnsure:true,
     timeout:args.timeout??180,permissions};
   if(Object.keys(executionConfig).length)agentOptions.executionConfig=executionConfig;
   if(agentOptions.permissions==='approve-all'){
     await authorizeFullApproval(cwd,args.backend,deps.accessDeps);
     const grants=await (deps.accessDeps?.projectAccess??readProjectAccess)({sourceBackend:'dsh',backend:args.backend,cwd}).catch(()=>null);
     if(grants?.unsandboxedDevelop===true){
       agentOptions.monitorFull=true;
       if(sender)agentOptions.sender=sender;
     }
   } else if(sender)agentOptions.sender=sender;
   return {cwd,agentOptions,prompt:args.prompt};
 }
 async function activate(exec,label,{cwd,agentOptions,prompt}){
   const started=await ctx.subagents.startActivation({provider,parent:exec.agent,prompt:[{type:'text',text:prompt}],
     label,cwd,agentOptions,signal:exec.signal,delivery:'parent'});
   return {kind:'activation',name:started.name};
 }
 ctx.tools.register(defineTool({name:'external_subagent_send',description:'Persistent external subagent tool. Handle ordinary requests such as use Codex to review this project without requiring tool names or session IDs from the user. Infer continuity from conversation and project: reuse the related session for follow-ups, choose a new persistent label for a genuinely independent task; do not open a new session to bypass busy or unknown outcomes. Maintain identifiers internally. Send a turn to a persistent external session. Persistent continuity is the default: the named session is created if absent and then resumed for later turns. Returns a DSH task name; result arrives later. Use external_session only when you need explicit status/configure/history/cancel/close. For follow-up call this again with the same backend/session/cwd, not send_message on the task. No automatic model fallback or retry. Timeout/cancellation: inspect status/history before repeating.',
   parameters:sendParameters,output:activationOutput,isConcurrencySafe:()=>false,
   async execute(args,exec){return activate(exec,args.description,await prepare(args,exec));}
 }));

 // The batch and its result lookup are exposed on activation-capable hosts.
 if(typeof ctx.subagents.startActivation!=='function')return;
 ctx.tools.register(defineTool({
   name:'external_subagent_result',description:'Read public DSH ACP job state and result by jobId. Inspect unknown outcomes without resubmitting.',
   parameters:{jobId:{type:'string',required:true,description:'Original job ID.'}},
   output:{schema:{type:'json'},render:(_a,v)=>outputOf(v)},isConcurrencySafe:()=>true,
   async execute({jobId},exec){
     if(!exec.agent)throw new Error('Requires caller');
     exec.signal.throwIfAborted();
     return reader.result(jobId);
   }
 }));
 ctx.tools.register(defineTool({
   name:'external_subagent_batch',
   description:'Start 1..8 independent persistent turns in parallel. Use separate sessions. Receive one summary, then read external_subagent_result by jobId. ANY and observation timeout leave pending jobs running. Never automatically retry.',
   parameters:{
     tasks:{type:'array',required:true,items:{type:'object',properties:sendParameters,additionalProperties:false}},
     mode:{type:'string',enum:['all','any'],description:'Wait for all (default) or any admitted job.'},
     timeout:{type:'integer',description:'Observation timeout in seconds (default 900).'}
   },output:activationOutput,isConcurrencySafe:()=>false,
   async execute({tasks,mode='all',timeout=900},exec){
     const timeoutMs=timeout*1000;
     validateBatch(tasks,mode,timeoutMs);
     const items=await Promise.all(tasks.map(task=>prepare(task,exec)));
     return activate(exec,'Persistent batch',{prompt:'Observe persistent turns',agentOptions:{batch:{items,mode,timeoutMs}}});
   }
 }));
}
