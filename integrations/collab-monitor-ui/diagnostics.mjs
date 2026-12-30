import { failureFields } from '../collab-core/error-codes.mjs';

// Only a recorded public code can select copy. Never interpolate backend
// messages, infer a stage from activity, or treat an uncertain turn as failed.
const diagnosticStages = {
  runtime: ['加载运行环境', 'Runtime loading'],
  workspace: ['工作区检查', 'Workspace check'],
  access: ['权限检查', 'Access check'],
  launch: ['启动执行端', 'Executor launch'],
  auth: ['身份验证', 'Authentication'],
  session: ['会话管理', 'Session management'],
  config: ['会话配置', 'Session configuration'],
  policy: ['策略检查', 'Policy check'],
  transport: ['执行端通信', 'Executor connection'],
  execution: ['任务执行', 'Execution'],
  reply: ['返回回复', 'Reply delivery'],
  journal: ['保存会话记录', 'Saving the session journal'],
  cleanup: ['结束清理', 'Cleanup'],
  initialization: ['初始化', 'Initialization'],
  resume: ['恢复会话', 'Session resume'],
  configure_model: ['设置模型', 'Model selection'],
  configure_effort: ['设置推理强度', 'Reasoning effort'],
  persist: ['保存配置', 'Saving configuration'],
  verify: ['核验配置', 'Verifying configuration'],
};
const diagnosticActions = {
  original: ['请先按任务 ID 核对原任务，避免重复派发。', 'Check the original task ID before sending another request.'],
  reload: ['请先核对原任务，待协作结束后重新加载发起端的协作服务。', 'Check the original task. Once collaboration ends, reload the collaboration service on the sending side.'],
  install: ['请核对运行环境的安装路径和依赖版本。', 'Check the runtime installation path and dependency versions.'],
  launch: ['请核对执行端的安装和启动配置。', 'Check the executor installation and launch settings.'],
  workspace: ['请检查沙箱运行环境和工作区路径。', 'Check the sandbox runtime and workspace path.'],
  permission: ['请检查工作区文件权限。', 'Check workspace permissions.'],
  storage: ['请检查会话目录的可用空间和写入权限。', 'Check free space and write access in the session directory.'],
  approval: ['请核对审批请求和所需权限。', 'Check the approval request and required permissions.'],
  project: ['请核对项目授权和协作方向。', 'Check the project grant and collaboration direction.'],
  activity: ['请查看执行活动。', 'Review tool activity.'],
  chat: ['请查看对话历史。', 'Check the conversation history.'],
  auth: ['请核对执行端的登录状态。', 'Check the sign-in status on the executor.'],
  session: ['请核对原会话、工作目录和启动命令。', 'Check the original session, working directory and launch command.'],
  busy: ['请核对占用该会话的任务，等待其结束。', 'Check which task owns the session and wait for it to finish.'],
  config: ['请核对会话设置与执行端支持的选项。', 'Check the session settings against the options supported by the executor.'],
  model: ['请核对可用模型和本轮指定的模型。', 'Check the requested model against the available models.'],
  policy: ['请核对 DSH 策略和当前工作区授权。', 'Check the DSH policy and current workspace grant.'],
  dsh: ['请核对 DSH 的 ACP 配置和启动环境。', 'Check the DSH ACP configuration and launch environment.'],
  protocol: ['请核对通信两端的版本和连接状态。', 'Check both endpoints for compatible versions and connectivity.'],
  cleanup: ['请确认原任务和执行进程是否已结束。', 'Check whether the original task and executor process have ended.'],
};

// [stage, cause in Chinese, cause in English, next step]. A generic error
// gives no evidence about the stage at which it happened.
const diagnosticCodes = {
  EXECUTION_FAILED: [null, '具体失败原因未保存', 'The specific cause was not saved', 'original'],
  RUNTIME_MODULE_MISMATCH: ['runtime', '协作模块接口不兼容，可能混用了不同版本', 'Collaboration modules are incompatible and may be from different versions', 'reload'],
  RUNTIME_MODULE_LOAD_FAILED: ['runtime', '运行模块加载失败', 'A runtime module could not be loaded', 'install'],
  RUNTIME_PATH_INVALID: ['runtime', '运行文件路径无效', 'The runtime path is invalid', 'install'],
  RUNTIME_PACKAGE_INVALID: ['runtime', '运行包信息无效', 'The runtime package manifest is invalid', 'install'],
  RUNTIME_VERSION_UNSUPPORTED: ['runtime', '运行包版本不受支持', 'The runtime package version is unsupported', 'install'],
  RUNTIME_PLATFORM_UNSUPPORTED: ['runtime', '当前平台不受支持', 'The current platform is unsupported', 'install'],
  DEPENDENCY_MISSING: ['runtime', '缺少运行依赖', 'A runtime dependency is missing', 'install'],
  ACPX_OWNED_RUNTIME_INCOMPATIBLE: ['runtime', 'ACPX 运行环境与协作服务不兼容', 'The ACPX runtime is incompatible with the collaboration service', 'install'],
  WINDOWS_WORKSPACE_GRANT_DENIED: ['access', 'Windows 拒绝沙箱工作区授权（Win32 5），至少一条命令未启动', 'Windows blocked sandbox setup (Win32 5). At least one command did not start', 'permission'],
  WORKSPACE_PROBE_FAILED: ['workspace', '工作区检查失败', 'Workspace check failed', 'workspace'],
  WORKSPACE_PROBE_UNKNOWN: ['workspace', '无法确认工作区检查结果', 'The workspace check was inconclusive', 'workspace'],
  EXTERNAL_PROBE_UNAVAILABLE: ['workspace', '外部执行端无法进行命令探测', 'Command probing is unavailable on the external executor', 'launch'],
  EXTERNAL_LAUNCH_UNAVAILABLE: ['launch', '外部执行端不具备启动条件', 'External launch prerequisites were unavailable', 'launch'],
  CODEX_MODE_UNCONFIRMED: ['config', '未确认 Codex 本轮沙箱模式，未发送任务', 'The Codex sandbox mode was not confirmed. No prompt was sent', 'config'],
  PERMISSION_DENIED: ['access', '操作权限被拒绝', 'Permission denied', 'approval'],
  PERMISSION_CANCELLED: ['access', '审批已取消', 'Approval cancelled', 'approval'],
  TOOL_FAILED_NO_ANSWER: ['execution', '工具执行失败，未返回最终回复', 'A tool failed and no final reply was returned', 'activity'],
  EMPTY_RESPONSE: ['reply', '未返回最终回复', 'No final reply was returned', 'chat'],
  PROJECT_ACCESS_DENIED: ['access', '项目尚未授权或授权已过期', 'Project access was not granted or has expired', 'project'],
  PROJECT_ACCESS_UNSUPPORTED: ['access', '当前协作方向不支持此权限', 'This direction does not support this permission', 'project'],
  AGENT_SPAWN_ENOENT: ['launch', '找不到启动程序或工作目录', 'The executable or working directory was not found', 'launch'],
  AGENT_STARTUP_FAILED: ['launch', '执行端启动失败', 'The executor failed to start', 'launch'],
  AGENT_DISCONNECTED: ['transport', '执行端连接断开', 'The executor disconnected', 'original'],
  AUTH_REQUIRED: ['auth', '执行端需要登录', 'Sign-in is required', 'auth'],
  AUTHENTICATION_FAILED: ['auth', '执行端身份验证失败', 'Authentication failed', 'auth'],
  SESSION_RESUME_REQUIRED: ['resume', '需要恢复原会话', 'The original session must be resumed', 'session'],
  SESSION_LOCKED: ['session', '会话已锁定', 'The session is locked', 'busy'],
  SESSION_OWNER_ACTIVE: ['session', '会话仍被其他进程占用', 'Another process still owns the session', 'busy'],
  SESSION_STATUS_UNKNOWN: ['session', '无法确认会话状态', 'Session status could not be confirmed', 'original'],
  SESSION_ROLLOUT_MISSING: ['resume', '找不到会话历史文件', 'The session history file was not found', 'session'],
  SESSION_MISMATCH: ['session', '会话与请求不匹配', 'The session does not match the request', 'session'],
  SESSION_OUTCOME_UNKNOWN: ['session', '无法确认会话请求结果', 'The session request outcome is uncertain', 'original'],
  CONFIGURATION_FAILED: ['config', '会话配置失败', 'Session configuration failed', 'config'],
  CONFIGURATION_MISMATCH: ['config', '会话配置与请求不一致', 'Session settings differ from the request', 'config'],
  CONFIGURATION_OUTCOME_UNKNOWN: ['config', '无法确认配置是否生效', 'Configuration changes could not be confirmed', 'original'],
  MODEL_UNSUPPORTED: ['execution', '指定模型不受支持', 'The requested model is unsupported', 'model'],
  MODEL_AT_CAPACITY: ['execution', '模型当前繁忙', 'The model is at capacity', 'model'],
  TIMEOUT: [null, '请求超时', 'The request timed out', 'original'],
  ABORTED: [null, '请求已中止', 'The request was aborted', 'original'],
  EXECUTION_TIMEOUT: ['execution', '任务执行超时', 'Execution timed out', 'original'],
  CLEANUP_FAILED: ['cleanup', '未能确认执行环境已清理', 'Executor cleanup was not confirmed', 'cleanup'],
  CLEANUP_TIMEOUT: ['cleanup', '执行环境清理超时', 'Executor cleanup timed out', 'cleanup'],
  TURN_FAILED: ['execution', '执行端报告本轮失败', 'The executor reported a turn failure', 'activity'],
  TURN_INCOMPLETE: ['execution', '本轮未正常结束', 'The turn did not finish normally', 'original'],
  OUTPUT_LIMIT: ['reply', '输出达到限制', 'Output reached its limit', 'chat'],
  ACPX_COMMAND_FAILED: ['execution', 'ACPX 命令失败', 'An ACPX command failed', 'launch'],
  TURN_CANCELLED_AFTER_DENIAL: ['execution', '本轮有操作被拒绝', 'An operation was denied', 'approval'],
  TURN_CANCELLED: ['execution', '执行端中止了本轮，已执行的修改可能保留', 'The executor stopped this turn. Earlier changes may remain', 'activity'],
  DSH_ACP_WORKSPACE_UNAVAILABLE: ['workspace', 'DSH 工作区不可用', 'The DSH workspace is unavailable', 'workspace'],
  DSH_ACP_SESSION_MISMATCH: ['session', 'DSH 会话身份不一致', 'DSH session identity mismatch', 'session'],
  DSH_ACP_SESSION_NOT_FOUND: ['session', '未找到原 DSH 会话', 'The original DSH session was not found', 'session'],
  DSH_ACP_CONTROL_DENIED: ['access', 'DSH 拒绝了会话控制请求', 'DSH denied session control', 'policy'],
  DSH_ACP_CONTROL_BUSY: ['session', 'DSH 会话控制通道忙', 'The DSH control channel is busy', 'busy'],
  DSH_ACP_CONTROL_INVALID: ['config', 'DSH 会话控制请求无效', 'The DSH control request was invalid', 'config'],
  DSH_ACP_CONTROL_UNAVAILABLE: ['access', 'DSH 权限控制不可用', 'DSH permission controls are unavailable', 'dsh'],
  DSH_ACP_CONTROL_MISMATCH: ['access', 'DSH 会话控制信息不一致', 'DSH session control mismatch', 'session'],
  DSH_ACP_FRAME_LIMIT: ['transport', 'DSH 通信消息超出限制', 'DSH message size exceeded the limit', 'protocol'],
  DSH_ACP_SINK_FAILED: ['transport', 'DSH 活动记录传递失败', 'DSH activity delivery failed', 'original'],
  DSH_ACP_RUNTIME_VERSION: ['runtime', 'DSH 运行环境版本异常', 'DSH runtime version error', 'dsh'],
  DSH_ACP_RUNTIME_NOT_FOUND: ['runtime', '未找到 DSH 运行程序', 'The DSH runtime was not found', 'install'],
  DSH_ACP_RUNTIME_PROBE_FAILED: ['runtime', 'DSH 安装检查失败', 'The DSH runtime check failed', 'install'],
  DSH_ACP_RUNTIME_INVALID_CONFIG: ['runtime', 'DSH 运行路径配置无效', 'Invalid DSH runtime settings', 'dsh'],
  DSH_ACP_RUNTIME_INVALID_INSTALLATION: ['runtime', 'DSH 安装信息无效', 'Invalid DSH installation', 'install'],
  DSH_ACP_RUNTIME_PROBE_REQUIRED: ['runtime', 'DSH 安装信息需要验证', 'DSH installation verification is required', 'dsh'],
  DSH_ACP_CONFIG_REQUIRED: ['config', '尚未配置 DSH ACP', 'DSH ACP configuration is required', 'dsh'],
  DSH_ACP_CONFIG_INVALID: ['config', 'DSH ACP 配置无效', 'DSH ACP configuration is invalid', 'dsh'],
  DSH_ACP_CONFIG_UNAVAILABLE: ['config', '无法读取 DSH ACP 配置', 'DSH ACP configuration is unavailable', 'dsh'],
  DSH_ACP_CONFIGURATION_MISMATCH: ['config', 'DSH ACP 配置与请求不一致', 'DSH ACP settings differ from the request', 'dsh'],
  DSH_ACP_MODEL_NOT_ALLOWED: ['config', '指定的 DSH 模型或推理强度不在已批准列表内', 'The requested DSH model or reasoning effort is not in the approved list', 'model'],
  DSH_ACP_POLICY_DENIED: ['policy', 'DSH 策略拒绝了请求', 'DSH policy denied the request', 'policy'],
  DSH_ACP_POLICY_CHANGED: ['policy', 'DSH 策略已变更', 'DSH policy changed', 'policy'],
  DSH_ACP_SESSION_BUSY: ['session', 'DSH 会话正在使用中', 'The DSH session is busy', 'busy'],
  DSH_ACP_SESSION_RETIRED: ['session', 'DSH 会话已停用', 'The DSH session was retired', 'session'],
  DSH_ACP_REQUEST_CONFLICT: ['session', 'DSH 请求与已有记录冲突', 'The DSH request conflicts with an existing record', 'original'],
  DSH_ACP_OUTCOME_UNKNOWN: ['execution', '无法确认 DSH 执行结果', 'The DSH execution outcome is uncertain', 'original'],
  DSH_ACP_LAUNCH_FAILED: ['launch', 'DSH 启动失败', 'DSH failed to start', 'dsh'],
  DSH_ACP_CAPABILITY_MISSING: ['transport', 'DSH 缺少请求所需的 ACP 能力', 'DSH lacks a required ACP capability', 'protocol'],
  DSH_ACP_RPC_ERROR: ['transport', 'DSH 远程调用报错', 'DSH returned an RPC error', 'protocol'],
  DSH_ACP_PROTOCOL_ERROR: ['transport', 'DSH 通信协议异常', 'DSH reported a protocol error', 'protocol'],
  DSH_ACP_TURN_INCOMPLETE: ['execution', 'DSH 本轮未正常结束', 'The DSH turn did not finish normally', 'original'],
  DSH_ACP_CONTROL_UNKNOWN: ['transport', '无法确认 DSH 控制请求结果', 'The DSH control request outcome is uncertain', 'original'],
  DSH_ACP_DISCONNECTED: ['transport', 'DSH 连接断开', 'DSH disconnected', 'original'],
  DSH_ACP_CLEANUP_UNKNOWN: ['cleanup', '无法确认 DSH 是否已清理', 'DSH cleanup could not be confirmed', 'cleanup'],
};

const diagnosticCauses = {
  WINDOWS_TEMP_DENIED: [null, 'Windows 拒绝访问临时目录', 'Windows denied access to the temporary directory', 'approval'],
  WINDOWS_PROCESS_DENIED: [null, 'Windows 拒绝启动进程', 'Windows blocked process creation', 'approval'],
  WINDOWS_PIPE_DENIED: [null, 'Windows 拒绝访问管道', 'Windows denied access to the pipe', 'approval'],
  REQUESTED_MODEL_UNSUPPORTED: diagnosticCodes.MODEL_UNSUPPORTED,
  ACP_MODEL_UNSUPPORTED: diagnosticCodes.MODEL_UNSUPPORTED,
  '-32602': [null, '执行端拒绝了配置参数', 'The executor rejected the parameters', 'config'],
  SESSION_MODEL_REPLAY_FAILED: [null, '未能恢复原模型设置', 'The model setting could not be restored', 'model'],
  SESSION_CONFIG_OPTION_REPLAY_FAILED: [null, '未能恢复原配置项', 'A session option could not be restored', 'config'],
  SESSION_JOURNAL_WRITE_FAILED: ['journal', '会话日志写入失败', 'The session journal could not be written', 'storage'],
  RUNTIME: [null, '运行环境报错', 'The runtime reported an error', 'install'],
  USAGE: [null, '调用方式有误', 'The invocation was invalid', 'config'],
  ENOENT: [null, '找不到文件或目录', 'A file or directory was not found', 'install'],
  EACCES: [null, '访问被拒绝', 'Access was denied', 'permission'],
  EPERM: [null, '操作不被允许', 'The operation was not permitted', 'permission'],
  ENOSPC: [null, '存储空间不足', 'Storage is full', 'storage'],
  EIO: [null, '文件读写错误', 'A file operation failed', 'storage'],
};

export function blockedCommandNotice(language) {
  const i = language === 'en' ? 1 : 0;
  const reason = diagnosticCodes.WINDOWS_WORKSPACE_GRANT_DENIED;
  const latest = reason[1+i];
  return { latest, summary: latest + (i ? '. ' : '。') + diagnosticActions[reason[3]][i] };
}

export function taskDiagnostic(state, details, language = 'zh') {
  if (state !== 'failed' && state !== 'unknown') return;
  const en = language === 'en', i = en ? 1 : 0;
  const fields = details?.schemaVersion === 1 && failureFields(details.failureCode, details.failurePhase, details.failureCauseCode, {state});
  const { failureCode:code, failurePhase:phase, failureCauseCode:cause } = fields || {};
  const recorded = diagnosticCodes[code];
  const reason = diagnosticCauses[cause] ?? diagnosticCodes[cause] ?? recorded;
  const stage = (diagnosticStages[phase] ?? diagnosticStages[code === 'SESSION_OUTCOME_UNKNOWN' ? reason?.[0] : recorded?.[0]])?.[i];
  const outcome = state === 'unknown' ? (en ? 'Outcome unknown' : '执行结果未知') : (en ? 'Task failed' : '任务失败');
  const latest = reason?.[1+i] ?? (state === 'unknown' ? outcome : en ? 'No usable failure reason was recorded' : '未记录可用的失败原因');
  const action = reason?.[3] ?? 'original';
  const advice = [state === 'unknown' && action !== 'original' && diagnosticActions.original[i],
    diagnosticActions[action][i]].filter(Boolean).join(en ? ' ' : '');
  const stopped = code === 'TURN_CANCELLED_AFTER_DENIAL' && diagnosticCodes.TURN_CANCELLED[1+i];
  const context = stopped && cause ? (en ? 'Earlier in this turn, ' : '本轮曾遇到 ') + latest : latest;
  const heading = [outcome, stage, context !== outcome && context, stopped].filter(Boolean).join(' · ');
  const technical = [
    code && (en ? 'Task error code: ' : '任务错误码：') + code,
    cause && (en ? 'Cause code: ' : '原因码：') + cause,
  ].filter(Boolean).join('\n');
  return { code, latest, summary: heading + (en ? '. ' : '。') + advice, technical };
}
