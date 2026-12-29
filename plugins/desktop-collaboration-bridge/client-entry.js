export function createPairingClient(React) {
  const h = React.createElement;
  const ID = '@local/agent-collaboration/pairing', NS = 'desktopCollaborationBridge';
  const locales = {
    en: { title: 'Desktop pairing', intro: 'Authorize the selected client to queue text tasks in this existing DSH session and read only request-attributed public observations.', scope: 'No steering, cancellation, global access or approval decisions. Pairing alone sends no task.', session: 'Target session', client: 'Authorized client', invalidClient: 'Choose a supported client.', confirm: 'I authorize this client to access this session for 1 hour.', issue: 'Authorize pairing', revoke: 'Revoke', refresh: 'Refresh', empty: 'No active pairings.', pairing: 'Pairing ID', expiry: 'Expires', local: 'Use only the pairing ID in MCP. Credential stays in the local protected pairing file; never paste a token into chat.', loading: 'Reading…', error: 'Operation unavailable', ready: 'Ready', jobs: 'Observed jobs', noJobs: 'No jobs for active pairings.', select: 'Select job', detail: 'Public observations', next: 'Next event page', reset: 'From beginning', gap: 'Observation gap or ambiguous attribution; do not infer success.', unverified: 'Persisted observations are not independent verification. Unknown is not success.', revoked: 'Revoked. Queued or already accepted work is not cancelled.', issued: 'Pairing authorized; no model task was sent.', expired: 'A Host restart expires all grants; create a new pairing explicitly.', permission: 'Authorize Codex or Antigravity to access or create DSH sessions.', fullId: 'Full job ID' },
    zh: { title: '桌面配对', intro: '授权所选客户端向当前已有 DSH 会话排队发送文本任务，并读取可归因于请求的公开观测。', scope: '不授权插队、取消、全局访问或审批决定。单独配对不会发送任务。', session: '目标会话', client: '授权对象', invalidClient: '请选择支持的客户端。', confirm: '我授权此客户端访问当前会话，持续 1 小时。', issue: '确认授权配对', revoke: '撤销', refresh: '刷新', empty: '暂无有效配对。', pairing: '配对 ID', expiry: '到期', local: '在 MCP 中仅使用配对 ID。凭据保留在本机受控配对文件中，切勿把令牌粘贴到聊天。', loading: '读取中…', error: '操作不可用', ready: '就绪', jobs: '任务观测', noJobs: '当前有效配对暂无任务。', select: '选择任务', detail: '公开观测', next: '下一页事件', reset: '从头读取', gap: '观测缺口或归因不明确；不能推断成功。', unverified: '持久化观测并非独立核验，unknown 不代表成功。', revoked: '已撤销。排队中或已经接受的任务不会因此取消。', issued: '已授权配对，未发送模型任务。', expired: 'Host 重启会使全部授权失效，需要重新人工配对。', permission: '授权 Codex 或 Antigravity 访问或创建 DSH 会话。', fullId: '完整任务 ID' },
  };
  Object.assign(locales.en, {
    mode: 'Authorization mode', existingMode: 'Existing session · v1', createMode: 'Create sessions · v2', modesSeparate: 'These are separate grants. Switching this page never extends an existing pairing.',
    createTitle: 'Authorize controlled session creation', createIntro: 'Allow the selected client to create new sessions inside the workspace derived by the Host from this session. Choose the preset, allowed model routes and tools explicitly.',
    workspace: 'Host-verified workspace', preset: 'Preset', choosePreset: 'Choose a preset', routes: 'Allowed model routes', routesHint: 'Select 1–16 routes. Model changes are allowed only among these routes while the created session is idle.', effort: 'Reasoning effort', providerDefault: 'Model default effort (omit override)', defaultModel: 'Default model route', chooseModel: 'Choose a default from the allowed routes',
    policy: 'Execution limits', sandbox: 'File policy', workspaceWrite: 'Workspace write', readOnly: 'Read only', approval: 'Approval behavior', never: 'Never prompt — deny actions needing approval', ask: 'Ask when an approval is needed', policyWarning: 'Workspace-write + never is NOT allow-all. Only the selected tools and workspace scope are authorized; actions requiring approval are denied, not silently approved.',
    tools: 'Allowed tools', toolsHint: 'No tools are selected automatically. Explicitly select at least one tool; an empty list cannot be authorized.', maxSessions: 'Maximum created sessions', maxConcurrent: 'Maximum concurrent sessions', ttl: 'Grant lifetime (minutes)', createConfirm: 'I authorize the exact workspace, preset, routes, tools and limits shown above. This does not upgrade any v1 pairing.', createIssue: 'Authorize creation', createIssued: 'Creation grant authorized. No session or model task was started.', createRevoked: 'Creation grant revoked. Managed sessions retain history but cannot continue executing.',
    safetyTitle: 'Before you authorize', shellWarning: 'Selecting pwsh or bash permits code execution and network requests. Workspace-write is not network isolation.', lifetimeWarning: 'After revoke, expiry or Host restart, managed sessions retain history but cannot continue executing. Renewal and manual takeover are not supported yet.', presetWarning: 'Only reviewed presets are supported; explicit PTC or custom executors are excluded. New sessions use the official native tool executor in their own scope, without changing the preset or global defaults.',
    loadingOptions: 'Loading Host-verified options…', unavailableOptions: 'Creation options are unavailable or invalid. Authorization is disabled; no fallback is used.', retryOptions: 'Reload options', reviewErrors: 'Review the authorization settings', invalidPreset: 'Choose an available preset.', invalidModels: 'Select available model routes and valid effort choices.', invalidDefault: 'Explicitly choose a default model from the allowed routes.', invalidTools: 'Select at least one tool, only from those advertised by the Host.', invalidLimits: 'Use whole-number limits, concurrent ≤ total, and a valid lifetime.', invalidPolicy: 'Choose supported file and approval policies.', confirmRequired: 'Confirm these exact settings before authorizing.',
    creationGrants: 'Creation grants', createdSessions: 'Created sessions', noCreations: 'No created sessions reported for this source session.', state: 'State', sourceSession: 'Authorization source session', optionsChanged: 'Options reloaded. Review and confirm your choices again.', creationUnknown: 'Unknown is not success. A lost request is not retried automatically.', summary: 'Authorization summary', noTools: 'No tools', modelCount: 'Allowed routes', toolCount: 'Allowed tools', recordsUnavailable: 'Creation records are unavailable.', noOptions: 'No eligible options', revokeCreation: 'Revoke creation grant',
  });
  Object.assign(locales.zh, {
    mode: '授权模式', existingMode: '已有会话 · v1', createMode: '创建会话 · v2', modesSeparate: '两种模式是独立授权，切换页面不会扩大已有配对权限。',
    createTitle: '授权受控创建会话', createIntro: '允许所选客户端在 Host 根据当前会话确定的工作区内创建新会话。请明确选择预设、允许的模型路由与工具。',
    workspace: 'Host 核验的工作区', preset: '预设', choosePreset: '请选择预设', routes: '允许的模型路由', routesHint: '选择 1–16 个模型路由。仅在新建会话空闲时，允许在这些路由之间切换模型。', effort: '推理强度', providerDefault: '模型默认强度（不传覆盖值）', defaultModel: '默认模型路由', chooseModel: '请从已允许路由中选择默认模型',
    policy: '执行权限与限额', sandbox: '文件策略', workspaceWrite: '工作区内可写', readOnly: '只读', approval: '审批行为', never: '不弹审批——需审批的动作拒绝执行', ask: '需要审批时询问', policyWarning: 'workspace-write + never 不等于 allow-all。仅授权所选工具与工作区范围；需要审批的动作会被拒绝，不会被默默批准。',
    tools: '工具白名单', toolsHint: '不会自动勾选任何工具。须明确选择至少一个工具，空白名单不能提交授权。', maxSessions: '最多创建会话数', maxConcurrent: '最多并发会话数', ttl: '授权有效期（分钟）', createConfirm: '我确认授权上方显示的工作区、预设、模型路由、工具和限额。这不会升级任何 v1 配对。', createIssue: '确认创建授权', createIssued: '创建授权已生效，未创建会话或发送模型任务。', createRevoked: '创建授权已撤销。受管会话保留历史，但禁止继续执行。',
    safetyTitle: '授权前须知', shellWarning: '勾选 pwsh 或 bash 即允许执行代码及发起网络请求；workspace-write 不是网络隔离。', lifetimeWarning: '撤销、到期或 Host 重启后，受管会话保留历史，但禁止继续执行。目前不支持续期或人工接管。', presetWarning: '仅支持已审核的预设，不支持显式 PTC 或自定义执行器。新建会话在独立作用域固定使用官方 native 工具执行模式，不修改预设或全局默认。',
    loadingOptions: '正在读取 Host 核验的选项…', unavailableOptions: '创建选项不可用或格式不正确。已禁止授权，不会使用替代值。', retryOptions: '重新读取选项', reviewErrors: '请检查授权设置', invalidPreset: '请选择可用预设。', invalidModels: '请选择可用模型路由及有效推理强度。', invalidDefault: '请明确从已允许的路由中选择默认模型。', invalidTools: '请从 Host 提供的工具中至少选择一项。', invalidLimits: '限额须为整数，并发数不超过总数，有效期须在允许范围内。', invalidPolicy: '请选择支持的文件与审批策略。', confirmRequired: '授权前请确认这些确切设置。',
    creationGrants: '创建授权', createdSessions: '已创建会话', noCreations: '当前来源会话暂无已创建会话记录。', state: '状态', sourceSession: '授权来源会话', optionsChanged: '选项已重新读取，请重新检查并确认。', creationUnknown: 'unknown 不代表成功；请求结果丢失时不会自动重试。', summary: '授权摘要', noTools: '无工具', modelCount: '允许的模型路由', toolCount: '允许的工具', recordsUnavailable: '创建记录不可用。', noOptions: '暂无符合条件的选项', revokeCreation: '撤销创建授权',
  });
  Object.assign(locales.en, {
    setupStep: 'Workspace & preset', modelsStep: 'Model access', toolsStep: 'Tool access', policyStep: 'Policy & limits', reviewStep: 'Review & authorize', existingStep: 'Authorize this session', recordsStep: 'Active authorizations', technical: 'Technical identifiers', currentSession: 'Current DSH session', noTask: 'Authorization only · no task is sent', presetHint: 'Choose one reviewed preset. Nothing is preselected.', modelSearch: 'Search model or provider', modelCatalog: 'Browse available models', modelMatches: 'Matching models', noMatches: 'No matching models. Your selected routes are kept below.', selectedModels: 'Allowed routes · choose one default', selectedHint: 'Check models above to allow them, then explicitly choose one default below.', defaultChoice: 'Use as default', removeModel: 'Remove allowed model', notChosen: 'Not chosen', selected: 'Selected', settingsDetails: 'Execution details', limits: 'Session limits', limitsHint: 'Total 1–20 · concurrent 1–4 and no more than total · lifetime 1–60 min', workspaceWriteHint: 'Read and write only within the authorized file scope.', readOnlyHint: 'Read files without write permission.', neverHint: 'Approval-required actions are denied, not approved.', askHint: 'Request approval when the Host requires it.', compactNever: 'Deny approval-required actions', compactAsk: 'Ask when required', confirmationHint: 'Unchecked by default. Any edit clears this confirmation.', tool_read: 'Read text files', tool_read_image: 'View local images', tool_glob: 'Find files by name', tool_grep: 'Search file contents', tool_write: 'Create or replace files', tool_edit: 'Edit existing text', tool_pwsh: 'PowerShell · code and network', tool_bash: 'Shell · code and network', tool_other: 'Host-advertised tool', jobList: 'Choose a job to inspect', activePairings: 'Active pairings', recordDetails: 'Authorization details', workspaceHint: 'Fixed by the Host; this form cannot change the workspace.', reviewHint: 'Review the exact scope below before checking the confirmation.', modeHint: 'Choose the scope, then select Antigravity or Codex. Each needs its own pairing.', minuteUnit: 'min', totalLabel: 'Total', concurrentLabel: 'Concurrent', lifetimeLabel: 'Lifetime', permissionBoundary: 'No steering · no cancellation · no approval decisions', modelLimit: 'Up to 16 allowed routes', selectedTools: 'Selected tools', noModelSelected: 'No model is allowed yet.', noDefaultSelected: 'No default model selected.', allJobs: 'No job selected', allowedLabel: 'Allow', capabilityDetails: 'Preset & lifecycle restrictions', existingIntro: 'Queue text tasks in this session and read request-attributed public observations.', createIntro: 'Create sessions in this workspace, within the model and tool permissions you choose.', existingMode: 'Existing session', createMode: 'Create sessions', routesHint: 'Only these routes may be used. Model changes require an idle created session.',
  });
  Object.assign(locales.zh, {
    setupStep: '工作区与预设', modelsStep: '模型权限', toolsStep: '工具权限', policyStep: '策略与限额', reviewStep: '核对并授权', existingStep: '授权当前会话', recordsStep: '当前授权', technical: '技术标识', currentSession: '当前 DSH 会话', noTask: '仅授权，不发送任务', presetHint: '选择一个已审核预设；不会自动选中。', modelSearch: '搜索模型或提供商', modelCatalog: '浏览可用模型', modelMatches: '匹配模型', noMatches: '没有匹配模型，已勾选的路由仍保留在下方。', selectedModels: '允许名单 · 选择一个默认模型', selectedHint: '先勾选允许使用的模型，再在下方明确单选默认模型。', defaultChoice: '设为默认', removeModel: '移出允许名单', notChosen: '尚未选择', selected: '已选择', settingsDetails: '执行细节', limits: '会话限额', limitsHint: '总数 1–20 · 并发 1–4 且不超过总数 · 有效期 1–60 分钟', workspaceWriteHint: '仅在授权的文件范围内读取与写入。', readOnlyHint: '允许读取文件，不授予写入权限。', neverHint: '需要审批的动作直接拒绝，不会自动批准。', askHint: 'Host 要求审批时，向用户询问。', compactNever: '拒绝需审批的动作', compactAsk: '需要时询问', confirmationHint: '默认不勾选；任何编辑都会清除确认。', tool_read: '读取文本文件', tool_read_image: '查看本地图片', tool_glob: '按名称查找文件', tool_grep: '搜索文件内容', tool_write: '创建或替换文件', tool_edit: '修改已有文本', tool_pwsh: 'PowerShell · 代码与网络', tool_bash: 'Shell · 代码与网络', tool_other: 'Host 提供的工具', jobList: '选择要查看的任务', activePairings: '有效配对', recordDetails: '授权详情', workspaceHint: '由 Host 确定，不能通过此表单修改工作区。', reviewHint: '核对下方确切授权范围，再勾选确认。', modeHint: '选择范围，再选择 Antigravity 或 Codex。每个客户端需单独配对。', minuteUnit: '分钟', totalLabel: '总数', concurrentLabel: '并发', lifetimeLabel: '有效期', permissionBoundary: '不插队 · 不取消 · 不代为审批', modelLimit: '最多允许 16 个路由', selectedTools: '已选工具', noModelSelected: '尚未允许任何模型。', noDefaultSelected: '尚未选择默认模型。', allJobs: '不选择任务', allowedLabel: '允许', capabilityDetails: '预设与生命周期限制', existingIntro: '向当前会话排队发送文本任务，并读取可归因于请求的公开观测。', createIntro: '在此工作区内创建会话，且仅使用你明确授权的模型与工具。', existingMode: '已有会话', createMode: '创建会话', routesHint: '仅能使用允许名单内的路由；新建会话空闲时才允许切换模型。',
  });
  Object.assign(locales.en, { refreshRecords: 'Refresh records', manualRecords: 'Records refresh after authorization or revocation. Use Refresh records for the latest state; this does not reset your choices.' });
  Object.assign(locales.zh, { refreshRecords: '刷新记录', manualRecords: '授权或撤销后会读取记录。查看最新状态请点击“刷新记录”，不会重置当前选项。' });
  Object.assign(locales.en, { observationsUnavailable: 'Observation refresh failed; the previous records are retained', manualObservations: 'Use Refresh for the latest observations. Choosing a job or an event page also refreshes its records.' });
  Object.assign(locales.zh, { observationsUnavailable: '观测刷新失败，已保留上次记录', manualObservations: '查看最新观测请点击“刷新”；选择任务或翻页也会读取对应记录。' });
  Object.assign(locales.zh, {
    workspaceHint: '本授权绑定当前 DSH 会话的工作区，不能在这里填写其他路径。要授权另一个项目，请先打开该项目工作区中的 DSH 会话，再进入此面板。重新读取选项不会切换工作区。',
    presetHint: '这里选择 Agent 的基础角色与能力组合，不是自动填表的授权模板。普通项目开发通常选「标准开发」。',
    presetStandard: '标准开发', presetStandardHint: '通用代码审查、修改与测试。官方预设包含文件读写、搜索、命令行及任务辅助能力；本次实际可用工具仍受下方授权限制。',
    presetMinimal: '精简终端', presetMinimalHint: '以持久终端和少量基础能力为主，不是「更低权限」模式。官方配置不提供标准的文本读取、写入和编辑工具，不能替代标准开发预设。',
    presetCordis: 'DSH 插件开发', presetCordisHint: '面向 DeepSeek Harness 自身的插件、配置与界面定制，包含 Cordis 检查能力。不是普通项目开发的必选项，也不自动获得管理权限。',
    presetUnknownHint: '自定义预设：角色和能力由安装配置决定，请核对其定义。下方授权仍需单独选择。',
    presetScopeHint: '说明基于当前安装版的官方定义；若预设已被自定义，以实际配置为准。可执行工具 = 该预设实际提供的工具 ∩ 下方允许名单，勾选不会补装缺失能力。',
    presetSelectedHint: '切换预设会清空工具选择。请在“工具权限”中重新勾选该预设可用的工具。',
  });
  Object.assign(locales.en, {
    workspaceHint: 'This grant is bound to the current DSH session workspace. To authorize another project, open a DSH session in that workspace first, then return here. Reloading options does not change the workspace.',
    presetHint: 'Choose the Agent role and capability composition, not an authorization autofill template. Standard development usually fits ordinary project work.',
    presetStandard: 'Standard development', presetStandardHint: 'General code review, editing and testing. The shipped preset includes file, search, shell and task helpers; actual tools remain restricted by the grant below.',
    presetMinimal: 'Minimal terminal', presetMinimalHint: 'Persistent-terminal-centered with fewer basic capabilities, not a lower-permission mode. Its shipped configuration omits standard text read/write/edit tools; it is not a substitute for Standard development.',
    presetCordis: 'DSH plugin development', presetCordisHint: 'For customizing DeepSeek Harness plugins, configuration and UI, including Cordis inspection. Not required for ordinary projects and grants no administrative permission by itself.',
    presetUnknownHint: 'Custom preset: inspect its installed definition for roles and capabilities. Authorization below remains a separate choice.',
    presetScopeHint: 'Descriptions reflect shipped definitions; local overrides may differ. Usable tools are the intersection of tools actually supplied by the preset and the allowlist below. Checking a tool does not install it.',
    presetSelectedHint: 'Changing the preset clears tool selections. Select tools available for this preset under Tool access.',
  });
  Object.assign(locales.en, {
    routesHint: 'Select 1–16 models. Each permits every supported non-off effort in the Host authorization snapshot. Models and efforts can be changed while the created session is idle; the default only sets the starting choice. Models with no effort options use no effort parameter.',
    selectedHint: 'Allow models above, then choose a starting model below. Choosing a default does not narrow the allowed models or efforts.',
    selectedModels: 'Allowed models · choose a starting default', defaultChoice: 'Use as starting default', defaultModel: 'Starting default model',
    supportedEfforts: 'Allowed efforts at authorization', snapshotEfforts: 'Allowed efforts · grant snapshot', defaultEffort: 'Starting default effort',
    defaultEffortHint: 'Explicitly choose a starting effort; none is preselected. This does not restrict later changes. Changing the default model clears the effort selection and confirmation.',
    providerDefault: 'No effort override', effortWarning: 'Choose a supported starting effort before authorizing. This form never fills one automatically.',
    noEfforts: 'No configurable effort (parameter omitted)', noSelectableEfforts: 'Unavailable: no supported non-off efforts.',
    snapshotHint: 'Only the exact choices recorded in this grant are shown. Older exact-tuple grants are not expanded, and later catalog additions are not automatically allowed.',
    invalidModels: 'Select 1–16 available models without effort fields in the allowlist.', invalidDefault: 'Choose an allowed default model and an explicit supported non-off effort. Models with no effort options need no effort selection.',
    staleOptions: 'Options changed. No grant was issued. Reload options, select your settings again, then review and confirm the new scope.',
    noPresetTools: 'No preset has verified tools available for authorization. Check your preset and tool configuration, then reload options. You can still review or revoke existing grants.',
    unavailableOptions: 'Creation options are unavailable, invalid, or this Host lacks catalog-efforts-v3 support. Authorization is disabled. Use an updated Host and reload options; no legacy fallback is used.',
    createConfirm: 'I authorize the displayed workspace, preset, models with their snapshot efforts, starting defaults, tools and limits. This does not upgrade any v1 pairing.',
  });
  Object.assign(locales.zh, {
    routesHint: '选择 1–16 个模型。每个模型均允许 Host 授权快照中支持的全部非 off 强度。新建会话空闲时可切换模型和强度；默认值只决定起始选择。无强度选项的模型不传强度参数。',
    selectedHint: '先在上方勾选允许模型，再在下方选择起始默认模型。选择默认值不会缩小允许的模型或强度范围。',
    selectedModels: '允许模型 · 选择起始默认值', defaultChoice: '设为起始默认', defaultModel: '起始默认模型',
    supportedEfforts: '授权时允许的强度', snapshotEfforts: '允许强度 · 授权快照', defaultEffort: '起始默认强度',
    defaultEffortHint: '请明确选择起始强度；不会自动选中。此选择不限制后续切换。更换默认模型会清除强度选择和授权确认。',
    providerDefault: '不覆盖推理强度', effortWarning: '授权前请明确选择受支持的起始强度；本表单不会自动填入。',
    noEfforts: '无可配置强度（不传参数）', noSelectableEfforts: '不可选：没有支持的非 off 强度。',
    snapshotHint: '仅展示此授权实际记录的确切选项。旧版精确元组授权不会被扩大，之后目录新增的强度也不会自动获准。',
    invalidModels: '请选择 1–16 个可用模型，允许名单不得含强度字段。', invalidDefault: '请选择已允许的默认模型，并明确选择其支持的非 off 强度。无强度选项的模型无需选择强度。',
    staleOptions: '选项已变更，本次未授权。请重新读取选项，重新选择设置并核对范围后再次确认。',
    noPresetTools: '暂无经核验且有可授权工具的预设。请检查预设与工具配置，再重新读取选项。仍可查看或撤销已有授权。',
    unavailableOptions: '创建选项不可用、格式不正确，或此 Host 不支持 catalog-efforts-v3。已禁止授权；请使用新版 Host 后重新读取选项，不会回退到旧语义。',
    createConfirm: '我确认授权显示的工作区、预设、模型及快照强度、起始默认值、工具和限额。这不会升级任何 v1 配对。',
  });
  Object.assign(locales.en, {
    createIntro: 'The selected client can create sessions in this workspace, queue text tasks in those sessions and read the corresponding public events and results. Authorizing alone sends no task.',
    managedSession: 'This managed session cannot be paired separately. Use the original creation grant and child handle while active.',
    recordsPending: 'Records have not been retrieved yet.', recordsUnknown: 'Records could not be retrieved. Refresh to check active grants.',
    recordsUnavailable: 'Refresh failed. Showing the last retrieved records.',
  });
  Object.assign(locales.zh, {
    createIntro: '授权后，所选客户端可在此工作区内创建会话，向所建会话排队发送文本任务，并读取对应的公开事件和结果。本次确认不会立即发送任务。',
    managedSession: '此受管会话不能单独配对。请在有效期内使用原创建授权和子会话句柄。',
    recordsPending: '尚未读取记录。', recordsUnknown: '未能读取记录，请刷新以核对有效授权。',
    recordsUnavailable: '刷新失败，仍显示上次读取的记录。',
  });
  function presetCopy(preset, t) {
    const key = ({ standard: 'presetStandard', minimal: 'presetMinimal', cordis: 'presetCordis' })[preset.id];
    return { title: key ? `${t(key)} · ${preset.id}` : preset.label, description: t(key ? `${key}Hint` : 'presetUnknownHint') };
  }
  // All color aliases are from the installed Host theme, not a second theme system.
  const css = `
.dcb-shell,.dcb-shell *{box-sizing:border-box;min-width:0}
.dcb-shell{height:100%;min-height:0;max-width:100%;display:flex;flex-direction:column;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.5;overflow-wrap:anywhere}
.dcb{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:16px 12px 24px;scrollbar-gutter:stable}
.dcb h3,.dcb h4,.dcb p,.dcb pre,.dcb ul{margin:0}
.dcb h3{font-size:16px;line-height:1.4;font-weight:650}.dcb h4{font-size:14px;line-height:1.4;font-weight:650}
.dcb p,.dcb pre{line-height:1.6}.dcb small,.dcb-muted{font-size:12px;color:var(--dsw-alias-label-secondary)}
.dcb pre,.dcb code{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;font:inherit;font-size:12px}
.dcb-shell button,.dcb input{font:inherit}.dcb-shell button{min-height:34px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;padding:7px 10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;white-space:normal;overflow-wrap:anywhere;max-width:100%}
.dcb-shell button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dcb-shell button:disabled{opacity:.5;cursor:not-allowed}.dcb-shell :is(button,input,summary,a,[tabindex]):focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dcb-shell input[type=checkbox],.dcb-shell input[type=radio]{accent-color:var(--dsw-alias-state-business-primary);width:16px;height:16px;flex:0 0 16px;margin:3px 0 0}
.dcb input[type=number],.dcb input[type=search]{display:block;width:100%;max-width:100%;min-width:0;min-height:36px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;padding:8px 10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.dcb input::placeholder{color:var(--dsw-alias-label-secondary)}
.dcb-shell .dcb-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-inverted);border-color:var(--dsw-alias-button-primary-fill);font-weight:600}
.dcb-shell .dcb-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
.dcb-mode{padding:12px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.dcb-segments{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px;padding:4px;border-radius:10px;background:var(--dsw-alias-card-fill)}
.dcb-segments button{background:transparent;border-color:transparent;font-weight:600}
.dcb-segments button[aria-pressed=true]{background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-border-selected)}
.dcb-mode>p{margin:8px 2px 0;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dcb-intro{display:grid;gap:6px;margin-bottom:16px}.dcb-kicker{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dcb-section{margin:0 0 16px;display:grid;gap:12px}.dcb-step{display:flex;gap:8px;align-items:center}
.dcb-step-number{display:inline-flex;align-items:center;justify-content:center;flex:0 0 24px;height:24px;border-radius:8px;background:var(--dsw-alias-card-fill);font-size:12px;font-weight:650;color:var(--dsw-alias-label-secondary)}
.dcb-card,.dcb-record{padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-card-fill);display:grid;gap:8px}
.dcb-workspace{border-left:3px solid var(--dsw-alias-state-business-primary)}
.dcb-row,.dcb-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.dcb-row{justify-content:space-between}.dcb-actions>*{flex:0 1 auto}
.dcb-stack{display:grid;gap:8px}.dcb-grid,.dcb-limits{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:8px}.dcb-limits{grid-template-columns:repeat(auto-fit,minmax(min(100%,110px),1fr))}
.dcb fieldset{min-width:0;width:100%;margin:0;padding:0;border:0}.dcb legend{font-size:13px;font-weight:600;margin:0 0 8px;padding:0}.dcb fieldset>p{margin-bottom:8px}
.dcb-choice{display:flex;align-items:flex-start;gap:8px;padding:10px;border:1px solid var(--dsw-alias-border-l3);border-radius:10px;background:var(--dsw-alias-bg-layer-1);cursor:pointer;min-height:44px}
.dcb-choice:hover{background:var(--dsw-alias-interactive-bg-hover)}.dcb-choice[data-checked=true]{border-color:var(--dsw-alias-border-selected);background:var(--dsw-alias-interactive-bg-active)}
.dcb-choice-copy{display:grid;gap:3px;flex:1}.dcb-choice-title{font-weight:600}.dcb-choice small{display:block}.dcb-choice:has(input:disabled){cursor:not-allowed}
.dcb-badge{display:inline-flex;align-items:center;padding:2px 7px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;font-size:12px;background:var(--dsw-alias-bg-layer-1)}
.dcb details{min-width:0}.dcb summary{cursor:pointer;color:var(--dsw-alias-label-secondary);font-size:12px;padding:6px 0;overflow-wrap:anywhere}.dcb details[open]>summary{margin-bottom:6px}.dcb details>div{min-width:0}
.dcb-model-list,.dcb-job-list{display:grid;gap:6px;max-height:260px;overflow-y:auto;overflow-x:hidden;padding:3px;scrollbar-gutter:stable}
/* Keep checkbox targets stationary while the selected-route summary grows below.
 Content-sized rows prevent constrained grid tracks from squeezing multiline labels. */
.dcb-create{overflow-anchor:none}
.dcb-model-list{height:260px;min-height:260px;grid-auto-rows:max-content;align-content:start;overflow-anchor:none;overscroll-behavior-y:contain}
.dcb-model-list>.dcb-choice{min-height:max-content}
.dcb-model-list .dcb-choice-copy{grid-auto-rows:max-content;align-content:start}
.dcb-model-picker{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:10px}.dcb-model-picker>summary{font-weight:600;color:var(--dsw-alias-label-primary)}
.dcb-selection{display:grid;gap:8px;margin-top:12px}.dcb-selected-route{padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-card-fill);display:grid;gap:6px}
.dcb-selected-route>.dcb-row{align-items:flex-start}.dcb-selected-route .dcb-choice{flex:1;background:transparent;border:0;padding:0;min-height:32px}.dcb-shell .dcb-small-button{font-size:12px;min-height:30px;padding:4px 8px}
.dcb-efforts{display:flex;flex-wrap:wrap;gap:6px}.dcb-efforts .dcb-choice{padding:6px 8px;min-height:32px;font-size:12px}.dcb-efforts input{width:14px;height:14px;flex-basis:14px}
.dcb-field{display:grid;gap:6px}.dcb-field>label{font-weight:600;font-size:12px}.dcb-warning{padding:10px 12px;border-left:3px solid var(--dsw-alias-state-warn-primary);border-radius:0 8px 8px 0;background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-label-primary);font-size:12px;display:grid;gap:6px}
.dcb-error{border-left-color:var(--dsw-alias-state-error-primary)}.dcb a{color:var(--dsw-alias-link)}.dcb ul{padding-left:18px}
.dcb-review{border:1px solid var(--dsw-alias-border-selected);background:var(--dsw-alias-card-fill);border-radius:12px;padding:12px;display:grid;gap:12px}.dcb-summary{display:grid;gap:8px;margin:0}.dcb-summary>div{display:grid;gap:2px}.dcb-summary dt{font-size:12px;color:var(--dsw-alias-label-secondary)}.dcb-summary dd{margin:0;overflow-wrap:anywhere}
.dcb-confirm{display:flex;align-items:flex-start;gap:8px;padding:12px;border:1px solid var(--dsw-alias-border-l3);border-radius:10px;background:var(--dsw-alias-bg-layer-1);cursor:pointer}.dcb-confirm span{display:grid;gap:4px}
.dcb-status{margin:12px 0!important;font-size:12px;color:var(--dsw-alias-label-secondary)}.dcb-empty{padding:12px;border:1px dashed var(--dsw-alias-border-l3);border-radius:10px;color:var(--dsw-alias-label-secondary);font-size:12px}.dcb-records{display:grid;gap:8px;margin-top:16px}.dcb-records h4{margin:8px 0}
.dcb-output{max-height:360px;overflow-y:auto;overflow-x:hidden;display:grid;gap:8px}.dcb-output article{border-top:1px solid var(--dsw-alias-border-l2);padding-top:8px}.dcb-job-list button{text-align:left}.dcb-job-list button[aria-pressed=true]{border-color:var(--dsw-alias-border-selected);background:var(--dsw-alias-interactive-bg-active)}
@media(prefers-reduced-motion:reduce){.dcb-shell *{scroll-behavior:auto}}
`;
  const stepHeading = (number, title) => h('div', { className: 'dcb-step' }, h('span', { className: 'dcb-step-number', 'aria-hidden': true }, number), h('h4', null, title));
  const technical = (title, entries) => h('details', null, h('summary', null, title), h('dl', { className: 'dcb-summary' }, entries.map(([label, value]) => h('div', { key: label }, h('dt', null, label), h('dd', null, h('code', null, value))))));
  const clients = { antigravity: 'Antigravity', codex: 'Codex' };
  const clientName = id => Object.hasOwn(clients, id) ? clients[id] : '—';
  function clientChoices(t, name, selected, busy, change) {
    return h('fieldset', { id: name, disabled: busy, tabIndex: -1 }, h('legend', null, t('client')),
      h('div', { className: 'dcb-grid' }, Object.entries(clients).map(([id, label]) =>
        h('label', { className: 'dcb-choice', key: id, 'data-checked': selected === id },
          h('input', { type: 'radio', name, value: id, checked: selected === id, onChange: () => change(id) }),
          h('span', { className: 'dcb-choice-title' }, label)))));
  }
  // Never associate a previous (possibly other client's) response with a
  // new selection, even while a read is pending or after a failed refresh.
  function selectedDetail(detail, selection) {
    return selection && detail?.events?.jobId === selection && detail?.result?.jobId === selection ? detail : null;
  }
  function Panel({ sessionId, call, useTabInfo, t, clientId, setClientId }) {
    const { tab } = useTabInfo();
    const [snapshot, setState] = React.useState(null);
    const state = snapshot ?? { pairings: [], jobs: [], detail: null };
    const [confirmed, setConfirmed] = React.useState(false), [busy, setBusy] = React.useState(false), [notice, setNotice] = React.useState('');
    const [selection, setSelection] = React.useState(''), [cursor, setCursor] = React.useState(0);
    const [readNotice, setReadNotice] = React.useState('');
    const pending = React.useRef(), pendingAction = React.useRef(''), sequence = React.useRef(0);
    const mounted = React.useRef(false);
    React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; sequence.current++; pending.current?.abort(); }; }, []);
    async function perform(action, extra = {}) {
      const mutation = action !== 'status';
      if (pending.current) {
        if (!mutation || pendingAction.current !== 'status') return;
        // A user mutation may supersede a read, never another mutation.
        pending.current.abort();
      }
      const controller = new AbortController(), own = ++sequence.current;
      pending.current = controller; pendingAction.current = action;
      if (mutation) { setBusy(true); setNotice(''); }
      setReadNotice('');
      let readingRecords = !mutation;
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const selected = state.jobs.find(job => job.jobId === selection);
        const args = action === 'status' ? { sessionId, ...(selected ? { jobId: selection, pairingId: selected.grantId, afterSeq: cursor } : {}), ...extra } : { sessionId, ...extra };
        const value = await call(action, args, controller.signal);
        if (!mounted.current || sequence.current !== own) return;
        if (action === 'status') setState(value);
        else {
          setConfirmed(false); setNotice(`${clientName(extra.clientId)} · ${t(action === 'issue' ? 'issued' : 'revoked')}`);
          readingRecords = true;
          const refreshed = await call('status', { sessionId }, controller.signal);
          if (mounted.current && sequence.current === own) { setState(refreshed); setSelection(''); setCursor(0); }
        }
      } catch (error) {
        if (mounted.current && sequence.current === own) {
          if (readingRecords) setReadNotice(`${t(snapshot ? 'observationsUnavailable' : 'recordsUnknown')}: ${error?.code ?? 'read-failed'}`);
          else { setConfirmed(false); setNotice(error?.code === 'desktop-pairing/managed_session' ? t('managedSession') : `${t('error')}: ${error?.code ?? 'read-failed'}`); }
        }
      } finally {
        clearTimeout(timeout);
        if (pending.current === controller) { pending.current = undefined; pendingAction.current = ''; }
        if (mutation && mounted.current && sequence.current === own) setBusy(false);
      }
    }
    React.useEffect(() => {
      const refresh = () => {
        if (!tab.visible || document.hidden || tab.signal.aborted) { sequence.current++; pending.current?.abort(); pending.current = undefined; setBusy(false); return; }
        void perform('status');
      };
      refresh(); document.addEventListener('visibilitychange', refresh);
      // Observation reads are explicit or selection/visibility driven, never timed polling.
      return () => { document.removeEventListener('visibilitychange', refresh); sequence.current++; pending.current?.abort(); pending.current = undefined; };
    }, [sessionId, tab.visible, tab.signal, selection, cursor]);
    const managed = sessionId.startsWith('collab-created-');
    const detail = selectedDetail(state.detail, selection);
    const page = detail?.events, result = detail?.result;
    return h('section', { className: 'dcb', 'aria-label': t('title') },
      h('header', { className: 'dcb-intro' }, h('span', { className: 'dcb-kicker' }, t('noTask')), h('h3', null, t('existingStep')), h('p', { className: 'dcb-muted' }, t('existingIntro'))),
      h('section', { className: 'dcb-section' }, stepHeading('01', t('session')),
        h('div', { className: 'dcb-card dcb-workspace' }, h('strong', null, t('currentSession')), h('small', null, t('permissionBoundary')), technical(t('technical'), [[t('session'), sessionId]])),
        managed ? h('p', { className: 'dcb-warning' }, t('managedSession')) : clientChoices(t, `dcb-${sessionId}-existing-client`, clientId, busy, id => { setClientId(id); setConfirmed(false); setNotice(''); })),
      !managed && h('section', { className: 'dcb-section dcb-review' }, stepHeading('02', t('reviewStep')), h('p', null, t('scope')), h('p', { className: 'dcb-muted' }, t('expired')),
        h('label', { className: 'dcb-confirm' }, h('input', { type: 'checkbox', checked: confirmed, disabled: busy, onChange: e => setConfirmed(e.target.checked) }), h('span', null, h('strong', null, clientName(clientId)), t('confirm'), h('small', null, t('confirmationHint')))),
        h('div', { className: 'dcb-actions' }, h('button', { type: 'button', className: 'dcb-primary', disabled: !confirmed || busy, onClick: () => perform('issue', { clientId, confirmed: true, expiresInMs: 3600000 }) }, t('issue')), h('button', { type: 'button', disabled: busy, onClick: () => perform('status') }, t('refresh')))),
      h('p', { className: 'dcb-status', role: 'status', 'aria-live': 'polite', 'aria-atomic': true }, busy ? t('loading') : notice || (snapshot ? t('ready') : readNotice ? '' : t('loading'))),
      readNotice && h('p', { className: 'dcb-warning', role: 'status' }, readNotice),
      h('p', { className: 'dcb-muted' }, t('manualObservations')),
      h('p', { className: 'dcb-muted' }, t('local')),
      h('section', { className: 'dcb-records' }, h('h4', null, t('activePairings')), !snapshot ? null : state.pairings.length ? state.pairings.map(pair => h('article', { className: 'dcb-record', key: pair.pairingId }, h('div', { className: 'dcb-row' }, h('strong', null, clientName(pair.clientId)), h('span', { className: 'dcb-badge' }, t('pairing')), h('button', { type: 'button', className: 'dcb-small-button', 'aria-label': `${t('revoke')} · ${clientName(pair.clientId)} · ${pair.pairingId}`, disabled: busy, onClick: () => perform('revoke', { pairingId: pair.pairingId, clientId: pair.clientId }) }, t('revoke'))), h('code', null, pair.pairingId), h('small', null, `${t('expiry')}: ${new Date(pair.expiresAt).toLocaleString()}`))) : h('p', { className: 'dcb-empty' }, t('empty'))),
      h('section', { className: 'dcb-records' }, h('h4', null, t('jobs')), h('p', { className: 'dcb-muted' }, t('unverified')),
        !snapshot ? null : state.jobs.length ? h('div', { className: 'dcb-job-list', role: 'group', 'aria-label': t('jobList') }, h('button', { type: 'button', disabled: busy, 'aria-pressed': !selection, onClick: () => { setSelection(''); setCursor(0); setConfirmed(false); } }, t('allJobs')), state.jobs.map(job => h('button', { type: 'button', key: job.jobId, disabled: busy, 'aria-pressed': selection === job.jobId, onClick: () => { setSelection(job.jobId); setCursor(0); setConfirmed(false); } }, h('span', { className: 'dcb-row' }, clientName(job.clientId), h('code', null, job.jobId.slice(-12)), h('span', { className: 'dcb-badge' }, job.state))))) : h('p', { className: 'dcb-empty' }, t('noJobs')),
        selection && technical(t('technical'), [[t('fullId'), selection]]),
        selection && !detail && !readNotice && h('p', { role: 'status' }, t('loading')),
        page && h('div', { className: 'dcb-stack' }, h('h4', null, t('detail')), (page.gap || page.reset) && h('p', { className: 'dcb-warning' }, t('gap')), h('div', { className: 'dcb-output' }, page.events.map(event => h('article', { key: event.seq }, h('small', null, `#${event.seq} · ${event.kind} · ${event.actor?.role ?? ''}`), h('pre', null, event.payload?.text ?? JSON.stringify(event.payload))))), h('div', { className: 'dcb-actions' }, h('button', { type: 'button', disabled: busy || !page.hasMore, onClick: () => setCursor(page.nextSeq) }, t('next')), h('button', { type: 'button', disabled: busy || cursor === 0, onClick: () => setCursor(0) }, t('reset')))),
        result?.result && h('article', { className: 'dcb-record' }, h('strong', null, result.state), h('pre', null, result.result.answer), h('p', { className: 'dcb-muted' }, t('unverified')))));

  }
  const routeKey = route => JSON.stringify([route.provider, route.model]);
  // Pure display filter: never mutates the catalog or the separate authorization choices.
  function filterModels(models, query = '') {
    const terms = String(query).trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return models.filter(model => { const haystack = `${model.label} ${model.provider} ${model.model}`.toLocaleLowerCase(); return terms.every(term => haystack.includes(term)); });
  }
  const MODEL_SCOPE = 'catalog-efforts-v3';
  const validModelId = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 200 && !value.includes('\0');
  const validEffort = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 64 && !value.includes('\0');
  const blankCreation = () => ({ clientId: 'antigravity', preset: '', allowedModels: [], defaultKey: '', defaultEffort: '', sandbox: 'workspace-write', approval: 'never', toolAllowlist: [], maxSessions: '1', maxConcurrent: '1', minutes: '60', confirmed: false });
  // Every configuration edit invalidates consent. Changing the default route resets
  // only its starting effort, never the allowed models or their snapshot scope.
  function creationEdit(state, patch) {
    const next = { ...state, ...patch, confirmed: false };
    if (next.preset !== state.preset) next.toolAllowlist = [];
    if (next.defaultKey !== state.defaultKey) next.defaultEffort = '';
    return next;
  }
  function validateOptions(value) {
    const text = s => typeof s === 'string' && s.trim().length > 0;
    if (!value || value.protocolVersion !== 2 || value.modelScope !== MODEL_SCOPE || !text(value.workspace?.id) || !text(value.workspace?.path) || !Array.isArray(value.presets) || !Array.isArray(value.models) || typeof value.optionsSnapshot !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.optionsSnapshot)) return null;
    const validTools = tools => Array.isArray(tools) && tools.length > 0 && tools.every(tool => tool && text(tool.name) && text(tool.label)) && new Set(tools.map(tool => tool.name)).size === tools.length;
    if (!value.presets.every(p => p && text(p.id) && text(p.label) && validTools(p.tools)) || !value.models.every(m => m && validModelId(m.provider) && validModelId(m.model) && text(m.label) && Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length <= 32 && m.reasoningEfforts.every(validEffort) && new Set(m.reasoningEfforts).size === m.reasoningEfforts.length)) return null;
    if (new Set(value.presets.map(p => p.id)).size !== value.presets.length || new Set(value.models.map(routeKey)).size !== value.models.length) return null;
    return value;
  }
  // Group actual exact tuples, not the current catalog. In particular, a legacy
  // high-only tuple must never acquire an omitted/low option in the display.
  function groupModelEfforts(models) {
    const groups = new Map();
    for (const model of models ?? []) {
      if (!model || !validModelId(model.provider) || !validModelId(model.model) || (model.reasoningEffort !== undefined && !validEffort(model.reasoningEffort))) continue;
      const key = routeKey(model), effort = model.reasoningEffort ?? '';
      if (!groups.has(key)) groups.set(key, { provider: model.provider, model: model.model, efforts: [] });
      const group = groups.get(key);
      if (!group.efforts.includes(effort)) group.efforts.push(effort);
    }
    return [...groups.values()];
  }
  // Keep an originally empty catalog distinct from an off-only catalog.
  const selectableEfforts = model => model?.reasoningEfforts.filter(effort => effort !== 'off') ?? [];
  const modelSelectable = model => !!model && (model.reasoningEfforts.length === 0 || selectableEfforts(model).length > 0);
  const catalogEfforts = model => !model ? [] : model.reasoningEfforts.length === 0 ? [''] : selectableEfforts(model);
  function catalogModelEfforts(routes, options) {
    return routes.map(route => ({ provider: route.provider, model: route.model, efforts: catalogEfforts(options.models.find(model => routeKey(model) === routeKey(route))) }));
  }
  const formatModelEfforts = (groups, t) => groups.map(group => `${group.provider} / ${group.model} → ${group.efforts.map(effort => effort || t('providerDefault')).join(', ')}`).join('; ');
  function optionsBlocker(options, stale) {
    if (stale) return 'staleOptions';
    if (!options) return 'unavailableOptions';
    return options.presets.length ? null : 'noPresetTools';
  }
  function creationErrors(form, options, includeConfirmation = true) {
    const blocker = optionsBlocker(validateOptions(options), false);
    if (blocker) return [blocker];
    const errors = [];
    if (typeof form.clientId !== 'string' || !Object.hasOwn(clients, form.clientId)) errors.push('invalidClient');
    const preset = options.presets.find(p => p.id === form.preset);
    if (!preset) errors.push('invalidPreset');
    const routesValid = Array.isArray(form.allowedModels) && form.allowedModels.length > 0 && form.allowedModels.length <= 16 && form.allowedModels.every(route => route && Object.keys(route).every(key => ['provider', 'model'].includes(key)) && validModelId(route.provider) && validModelId(route.model) && options.models.some(m => routeKey(m) === routeKey(route) && modelSelectable(m))) && new Set(form.allowedModels.map(routeKey)).size === form.allowedModels.length;
    if (!routesValid) errors.push('invalidModels');
    const defaultModel = options.models.find(model => routeKey(model) === form.defaultKey);
    if (!routesValid || !form.defaultKey || !form.allowedModels.some(m => routeKey(m) === form.defaultKey) || !defaultModel || !catalogEfforts(defaultModel).includes(form.defaultEffort)) errors.push('invalidDefault');
    if (!form.toolAllowlist.length || new Set(form.toolAllowlist).size !== form.toolAllowlist.length || !form.toolAllowlist.every(name => preset?.tools.some(tool => tool.name === name))) errors.push('invalidTools');
    const total = Number(form.maxSessions), concurrent = Number(form.maxConcurrent), minutes = Number(form.minutes);
    if (![total, concurrent, minutes].every(Number.isSafeInteger) || total < 1 || total > 20 || concurrent < 1 || concurrent > Math.min(total, 4) || minutes < 1 || minutes > 60) errors.push('invalidLimits');
    if (!['workspace-write', 'read-only'].includes(form.sandbox) || !['never', 'ask'].includes(form.approval)) errors.push('invalidPolicy');
    if (includeConfirmation && !form.confirmed) errors.push('confirmRequired');
    return errors;
  }
  function creationPayload(sessionId, form, options) {
    if (creationErrors(form, options).length) throw new Error('invalid-creation-form');
    // Workspace id/path come from Host options only for display, NEVER from this request.
    const chosen = form.allowedModels.find(model => routeKey(model) === form.defaultKey);
    return { sessionId, clientId: form.clientId, confirmed: true, preset: form.preset, modelScope: MODEL_SCOPE, optionsSnapshot: options.optionsSnapshot, allowedModels: form.allowedModels.map(({ provider, model }) => ({ provider, model })), defaultModel: { provider: chosen.provider, model: chosen.model, ...(form.defaultEffort !== '' ? { reasoningEffort: form.defaultEffort } : {}) }, sandbox: form.sandbox, approval: form.approval, toolAllowlist: [...form.toolAllowlist], maxSessions: Number(form.maxSessions), maxConcurrent: Number(form.maxConcurrent), expiresInMs: Number(form.minutes) * 60000 };
  }
  function createRequestGate() {
    let generation = 0, active, disposed = false;
    return {
      begin() { if (disposed || active) return null; const controller = new AbortController(), id = ++generation; active = controller; return { signal: controller.signal, current: () => !disposed && id === generation && !controller.signal.aborted, latest: () => !disposed && id === generation, finish() { if (active === controller) active = undefined; }, abort() { controller.abort(); } }; },
      cancel() { generation++; active?.abort(); active = undefined; },
      dispose() { disposed = true; this.cancel(); },
    };
  }
  function CreationPanel({ sessionId, call, useTabInfo, t, clientId, setClientId }) {
    const { tab } = useTabInfo();
    const [form, setForm] = React.useState(() => ({ ...blankCreation(), clientId })), [options, setOptions] = React.useState(null);
    const [records, setRecords] = React.useState(null), [busy, setBusy] = React.useState(false), [notice, setNotice] = React.useState(''), [errors, setErrors] = React.useState([]);
    const [stale, setStale] = React.useState(false), [modelQuery, setModelQuery] = React.useState('');
    const blocker = optionsBlocker(options, stale);
    const [recordsNotice, setRecordsNotice] = React.useState('');
    const gate = React.useRef(null), summary = React.useRef(null), staleHint = React.useRef(null), loaded = React.useRef(false);
    React.useEffect(() => { if (stale) staleHint.current?.focus(); }, [stale]);
    if (!gate.current) gate.current = createRequestGate();
    const edit = patch => { if (patch.clientId) setClientId(patch.clientId); setForm(current => creationEdit(current, patch)); setErrors([]); setNotice(''); };
    async function request(action, extra = {}) {
      const run = gate.current.begin(); if (!run) return;
      setBusy(true); if (action !== 'status') setNotice(''); setRecordsNotice('');
      let readingRecords = false;
      const timeout = setTimeout(() => run.abort(), 15000);
      try {
        if (action === 'load') {
          loaded.current = false; setStale(false); setOptions(null); setForm({ ...blankCreation(), clientId }); setErrors([]);
          // A broken preset or catalog must not hide the independent revoke controls.
          const next = await call('creation-options', { sessionId }, run.signal).then(validateOptions).catch(() => null);
          if (!run.current()) { if (run.latest()) loaded.current = true; return; }
          // Refresh changes the capability catalog: reset choices, never silently replace a route.
          loaded.current = true; setOptions(next);
        } else if (action === 'issue') {
          const found = creationErrors(form, options);
          if (found.length) { setErrors(found); queueMicrotask(() => summary.current?.focus()); return; }
          await call('creation-issue', creationPayload(sessionId, form, options), run.signal);
          if (!run.current()) return;
          setForm(current => ({ ...current, confirmed: false })); setNotice(`${clientName(form.clientId)} · ${t('createIssued')}`);
        } else if (action === 'revoke') {
          await call('creation-revoke', { sessionId, pairingId: extra.pairingId, clientId: extra.clientId }, run.signal);
          if (!run.current()) return;
          setNotice(`${clientName(extra.clientId)} · ${t('createRevoked')}`);
        }
        readingRecords = true;
        const value = await call('creation-status', { sessionId }, run.signal);
        if (!value || !Array.isArray(value.grants) || !Array.isArray(value.creations)) throw new Error('invalid-records');
        if (run.current()) setRecords(value);
      } catch (error) {
        if (run.latest()) {
          if (readingRecords) {
            // A read failure is not a failed grant. Preserve the successful mutation notice,
            // previous records and exact-settings confirmation; never retry a mutation.
            setRecordsNotice(`${t(records ? 'recordsUnavailable' : 'recordsUnknown')} ${error?.code ?? ''}`);
          } else {
            if (action === 'issue' && error?.code === 'desktop-pairing/confirmation_required') {
              // Keep the stale warning until an explicit reload, independent of record actions.
              setStale(true); setOptions(null); setErrors([]);
            } else if (action === 'load') loaded.current = true;
            else setNotice(`${t('error')} ${error?.code ?? ''}`);
            setForm(current => ({ ...current, confirmed: false }));
          }
        }
      } finally { clearTimeout(timeout); const current = run.latest(); run.finish(); if (current) setBusy(false); }
    }
    React.useEffect(() => {
      // Load options once when visible. Records are refreshed only by an explicit read or
      // after a user mutation: background reads must not seize the mutation request gate.
      const refresh = () => {
        if (tab.visible && !document.hidden && !tab.signal.aborted) { if (!loaded.current) void request('load'); }
        else { gate.current.cancel(); setBusy(false); }
      };
      refresh(); document.addEventListener('visibilitychange', refresh);
      const abort = () => { gate.current.cancel(); setBusy(false); }; tab.signal.addEventListener('abort', abort, { once: true });
      return () => { document.removeEventListener('visibilitychange', refresh); tab.signal.removeEventListener('abort', abort); gate.current.cancel(); };
    }, [sessionId, tab.visible, tab.signal]);
    const fieldId = key => `dcb-${sessionId}-${key}`;
    const field = (key, label, node, hint) => h('div', { className: 'dcb-field', key }, h('label', { htmlFor: fieldId(key) }, label), node, hint && h('small', null, hint));
    const errorsId = fieldId('errors');
    const errorTarget = { invalidClient: 'client', invalidPreset: 'preset', invalidModels: 'routes', invalidDefault: 'default-model', invalidTools: 'tools', invalidLimits: 'maxSessions', invalidPolicy: 'sandbox', confirmRequired: 'confirm' };
    const allowedKeys = new Set(form.allowedModels.map(routeKey));
    const visibleModels = filterModels(options?.models ?? [], modelQuery);
    const radioCard = (name, value, label, description, checked, onChange) => h('label', { className: 'dcb-choice', 'data-checked': checked, key: value }, h('input', { type: 'radio', name: fieldId(name), value, checked, disabled: busy, onChange }), h('span', { className: 'dcb-choice-copy' }, h('span', { className: 'dcb-choice-title' }, label), description && h('small', null, description)));
    const summaryRow = (label, value) => h('div', { key: label }, h('dt', null, label), h('dd', null, value));
    const removeModel = key => edit({ allowedModels: form.allowedModels.filter(route => routeKey(route) !== key), defaultKey: form.defaultKey === key ? '' : form.defaultKey });
    const preset = options?.presets.find(p => p.id === form.preset);
    const defaultModel = options?.models.find(model => routeKey(model) === form.defaultKey);
    return h('section', { className: 'dcb dcb-create', 'aria-label': t('createTitle') },
      h('header', { className: 'dcb-intro' }, h('span', { className: 'dcb-kicker' }, t('noTask')), h('h3', null, t('createTitle')), h('p', { className: 'dcb-muted' }, t('createIntro'))),
      blocker && h('div', { className: 'dcb-card' },
        h('p', { role: stale ? 'alert' : 'status', tabIndex: -1, ref: staleHint }, t(!loaded.current ? 'loadingOptions' : blocker)),
        h('button', { type: 'button', disabled: busy, onClick: () => request('load') }, t('retryOptions'))),
      !blocker && h('form', { onSubmit: event => { event.preventDefault(); void request('issue'); }, 'aria-describedby': errors.length ? errorsId : undefined },
        errors.length > 0 && h('div', { id: errorsId, className: 'dcb-warning dcb-error', role: 'alert', tabIndex: -1, ref: summary }, h('strong', null, t('reviewErrors')), h('ul', null, errors.map(error => h('li', { key: error }, h('a', { href: `#${fieldId(errorTarget[error] ?? 'errors')}` }, t(error)))))),
        h('section', { className: 'dcb-section' }, stepHeading('01', t('setupStep')),
          clientChoices(t, fieldId('client'), form.clientId, busy, clientId => edit({ clientId })),
          h('div', { className: 'dcb-card dcb-workspace' }, h('div', { className: 'dcb-row' }, h('strong', null, t('workspace')), h('button', { type: 'button', className: 'dcb-small-button', disabled: busy, onClick: () => request('load') }, t('retryOptions'))), h('pre', null, options.workspace.path), h('small', null, t('workspaceHint')), technical(t('technical'), [[t('workspace'), options.workspace.id], [t('sourceSession'), sessionId]])),
          h('fieldset', { disabled: busy, id: fieldId('preset'), tabIndex: -1 }, h('legend', null, t('preset')), h('p', { className: 'dcb-muted' }, t('presetHint')), h('div', { className: 'dcb-grid' }, options.presets.map(p => { const copy = presetCopy(p, t); return radioCard('preset', p.id, copy.title, copy.description, form.preset === p.id, () => edit({ preset: p.id })); })), h('p', { className: 'dcb-muted' }, t('presetScopeHint')), preset && h('p', { className: 'dcb-card', role: 'status', 'aria-live': 'polite' }, presetCopy(preset, t).title, ' — ', t('presetSelectedHint')))),
        h('section', { className: 'dcb-section' }, stepHeading('02', t('modelsStep')),
          h('fieldset', { disabled: busy, id: fieldId('routes'), tabIndex: -1 }, h('legend', null, t('routes')), h('p', { className: 'dcb-muted' }, t('routesHint')),
            h('details', { className: 'dcb-model-picker', open: true }, h('summary', null, t('modelCatalog'), ' · ', options.models.length),
              h('div', { className: 'dcb-stack' }, field('model-search', t('modelSearch'), h('input', { id: fieldId('model-search'), type: 'search', value: modelQuery, placeholder: t('modelSearch'), onChange: event => { setModelQuery(event.target.value); edit({}); } })),
                h('div', { className: 'dcb-row dcb-muted', role: 'status' }, h('span', null, `${t('modelMatches')}: ${visibleModels.length}`), h('span', null, t('modelLimit'))),
                h('div', { className: 'dcb-model-list' }, visibleModels.map(model => {
                  const key = routeKey(model), chosen = allowedKeys.has(key);
                  return h('label', { className: 'dcb-choice', key, 'data-checked': chosen }, h('input', { type: 'checkbox', checked: chosen, disabled: !modelSelectable(model) || !chosen && form.allowedModels.length >= 16, onChange: event => { if (event.target.checked) edit({ allowedModels: [...form.allowedModels, { provider: model.provider, model: model.model }] }); else removeModel(key); } }), h('span', { className: 'dcb-choice-copy' }, h('span', { className: 'dcb-choice-title' }, model.label), h('small', null, `${model.provider} / ${model.model}`), !modelSelectable(model) && h('small', null, t('noSelectableEfforts'))));
                })), !visibleModels.length && h('p', { className: 'dcb-empty' }, t(options.models.length ? 'noMatches' : 'noOptions')))),
            h('fieldset', { className: 'dcb-selection', id: fieldId('default-model'), tabIndex: -1 }, h('legend', null, t('selectedModels')), h('p', { className: 'dcb-muted' }, t('selectedHint')),
              !form.allowedModels.length && h('p', { className: 'dcb-empty' }, t('noModelSelected')),
              form.allowedModels.map(route => {
                const key = routeKey(route), model = options.models.find(candidate => routeKey(candidate) === key);
                return h('div', { className: 'dcb-selected-route', key }, h('div', { className: 'dcb-row' }, radioCard('default-model', key, model?.label ?? route.model, `${t('defaultChoice')} · ${route.provider}`, form.defaultKey === key, () => edit({ defaultKey: key })), h('button', { type: 'button', className: 'dcb-small-button', disabled: busy, 'aria-label': `${t('removeModel')}: ${model?.label ?? route.model}`, onClick: () => removeModel(key) }, t('removeModel'))),
                  h('p', { className: 'dcb-muted' }, `${t('supportedEfforts')}: ${catalogEfforts(model).map(effort => effort || t('noEfforts')).join(', ')}`));
              }))),
          defaultModel && defaultModel.reasoningEfforts.length > 0 && h('fieldset', { disabled: busy, id: fieldId('default-effort'), tabIndex: -1, 'aria-describedby': fieldId('default-effort-hint') }, h('legend', null, `${t('defaultEffort')} · ${defaultModel.label}`), h('p', { className: 'dcb-muted', id: fieldId('default-effort-hint') }, t('defaultEffortHint')), h('div', { className: 'dcb-efforts' }, selectableEfforts(defaultModel).map(effort => radioCard('default-effort', effort, effort, null, form.defaultEffort === effort, () => edit({ defaultEffort: effort })))), form.defaultEffort === '' && h('p', { className: 'dcb-warning' }, t('effortWarning')))),
        h('section', { className: 'dcb-section' }, stepHeading('03', t('toolsStep')),
          h('fieldset', { disabled: busy, id: fieldId('tools'), tabIndex: -1 }, h('legend', null, t('tools')), h('p', { className: 'dcb-muted' }, t('toolsHint')), h('div', { className: 'dcb-grid' }, preset?.tools.map(tool => {
            const checked = form.toolAllowlist.includes(tool.name), descriptionKey = `tool_${tool.name}`;
            return h('label', { className: 'dcb-choice', key: tool.name, 'data-checked': checked }, h('input', { type: 'checkbox', checked, onChange: event => edit({ toolAllowlist: event.target.checked ? [...form.toolAllowlist, tool.name] : form.toolAllowlist.filter(name => name !== tool.name) }) }), h('span', { className: 'dcb-choice-copy' }, h('span', { className: 'dcb-choice-title' }, tool.label), h('small', null, t(Object.hasOwn(locales.en, descriptionKey) ? descriptionKey : 'tool_other'))));
          })), !preset && h('p', { className: 'dcb-empty' }, t('choosePreset'))), h('p', { className: 'dcb-warning' }, t('shellWarning'))),
        h('section', { className: 'dcb-section' }, stepHeading('04', t('policyStep')),
          h('fieldset', { disabled: busy, id: fieldId('sandbox'), tabIndex: -1 }, h('legend', null, t('sandbox')), h('div', { className: 'dcb-grid' }, radioCard('sandbox', 'workspace-write', t('workspaceWrite'), t('workspaceWriteHint'), form.sandbox === 'workspace-write', () => edit({ sandbox: 'workspace-write' })), radioCard('sandbox', 'read-only', t('readOnly'), t('readOnlyHint'), form.sandbox === 'read-only', () => edit({ sandbox: 'read-only' })))),
          h('fieldset', { disabled: busy }, h('legend', null, t('approval')), h('div', { className: 'dcb-grid' }, radioCard('approval', 'never', t('compactNever'), t('neverHint'), form.approval === 'never', () => edit({ approval: 'never' })), radioCard('approval', 'ask', t('compactAsk'), t('askHint'), form.approval === 'ask', () => edit({ approval: 'ask' })))),
          h('p', { className: 'dcb-warning' }, t('policyWarning')),
          h('fieldset', { disabled: busy }, h('legend', null, t('limits')), h('div', { className: 'dcb-limits' }, ...[['maxSessions', 'maxSessions', 1, 20], ['maxConcurrent', 'maxConcurrent', 1, Math.min(Number(form.maxSessions) || 1, 4)], ['minutes', 'ttl', 1, 60]].map(([key, label, min, max]) => field(key, t(label), h('input', { id: fieldId(key), type: 'number', inputMode: 'numeric', min, max, step: 1, value: form[key], onChange: event => edit({ [key]: event.target.value }), required: true })))), h('p', { className: 'dcb-muted' }, t('limitsHint')))),
        h('section', { className: 'dcb-section dcb-review' }, stepHeading('05', t('reviewStep')), h('p', { className: 'dcb-muted' }, t('reviewHint')),
          h('dl', { className: 'dcb-summary' }, summaryRow(t('client'), clientName(form.clientId)), summaryRow(t('workspace'), options.workspace.path), summaryRow(t('preset'), preset?.label ?? t('notChosen')), summaryRow(t('defaultModel'), defaultModel ? `${defaultModel.label} · ${defaultModel.provider} / ${defaultModel.model}` : t('noDefaultSelected')), summaryRow(t('defaultEffort'), defaultModel ? (defaultModel.reasoningEfforts.length ? form.defaultEffort || t('notChosen') : t('noEfforts')) : t('noDefaultSelected')), summaryRow(`${t('modelCount')} (${form.allowedModels.length})`, form.allowedModels.length ? formatModelEfforts(catalogModelEfforts(form.allowedModels, options), key => t(key === 'providerDefault' ? 'noEfforts' : key)) : t('noModelSelected')), summaryRow(`${t('selectedTools')} (${form.toolAllowlist.length})`, form.toolAllowlist.join(', ') || t('noTools')), summaryRow(t('policy'), `${t(form.sandbox === 'workspace-write' ? 'workspaceWrite' : 'readOnly')} · ${t(form.approval === 'never' ? 'compactNever' : 'compactAsk')}`), summaryRow(t('limits'), `${t('totalLabel')} ${form.maxSessions} · ${t('concurrentLabel')} ${form.maxConcurrent} · ${t('lifetimeLabel')} ${form.minutes} ${t('minuteUnit')}`)),
          h('aside', { className: 'dcb-warning', 'aria-label': t('safetyTitle') }, h('strong', null, t('safetyTitle')), h('p', null, t('createIntro')), h('p', null, t('modesSeparate')), h('p', null, t('lifetimeWarning')), h('details', null, h('summary', null, t('capabilityDetails')), h('p', null, t('presetWarning')))),
          h('label', { className: 'dcb-confirm' }, h('input', { id: fieldId('confirm'), type: 'checkbox', checked: form.confirmed, disabled: busy, onChange: event => setForm(current => ({ ...current, confirmed: event.target.checked })) }), h('span', null, h('strong', null, clientName(form.clientId)), t('createConfirm'), h('small', null, t('confirmationHint')))),
          h('button', { type: 'submit', className: 'dcb-primary', disabled: busy || !form.confirmed }, t('createIssue')))),
      h('p', { className: 'dcb-status', role: 'status', 'aria-live': 'polite' }, busy && loaded.current ? t('loading') : notice),
      h('div', { className: 'dcb-stack dcb-muted' }, h('p', null, t('local')), h('p', null, t('creationUnknown'))),
      h('section', { className: 'dcb-records' }, h('div', { className: 'dcb-row' }, h('h4', null, t('creationGrants')), h('button', { type: 'button', className: 'dcb-small-button', disabled: busy, onClick: () => request('status') }, t('refreshRecords'))), h('p', { className: 'dcb-muted' }, t('manualRecords')), recordsNotice && h('p', { className: 'dcb-warning', role: 'status' }, recordsNotice), !records ? !recordsNotice && h('p', { role: 'status' }, t(busy ? 'loading' : 'recordsPending')) : records.grants.length ? records.grants.map(grant => h('article', { className: 'dcb-record', key: grant.pairingId }, h('div', { className: 'dcb-row' }, h('strong', null, clientName(grant.clientId)), h('span', { className: 'dcb-badge' }, grant.agentPreset), h('button', { type: 'button', className: 'dcb-small-button', 'aria-label': `${t('revokeCreation')} · ${clientName(grant.clientId)} · ${grant.pairingId}`, disabled: busy, onClick: () => request('revoke', { pairingId: grant.pairingId, clientId: grant.clientId }) }, t('revokeCreation'))), h('code', null, grant.pairingId), h('small', null, `${t('expiry')}: ${new Date(grant.expiresAt).toLocaleString()}`),
        h('details', null, h('summary', null, t('recordDetails')), h('dl', { className: 'dcb-summary' }, summaryRow(t('workspace'), grant.workspacePath), summaryRow(t('policy'), `${grant.sandboxMode} / ${grant.approvalPolicy}`), summaryRow(t('defaultModel'), `${grant.defaultModel?.provider ?? ''} / ${grant.defaultModel?.model ?? ''}`), summaryRow(t('defaultEffort'), grant.defaultModel?.reasoningEffort ?? t('providerDefault')), summaryRow(t('snapshotEfforts'), formatModelEfforts(groupModelEfforts(grant.models), t)), summaryRow(t('routes'), t('snapshotHint')), summaryRow(t('tools'), (grant.allowedTools ?? []).join(', ') || t('noTools')), summaryRow(t('limits'), `${t('totalLabel')}: ${grant.maxSessions} · ${t('concurrentLabel')}: ${grant.maxConcurrent}`))))) : h('p', { className: 'dcb-empty' }, t('empty'))),
      h('section', { className: 'dcb-records' }, h('h4', null, t('createdSessions')), !records ? null : records.creations.length ? records.creations.map(creation => h('article', { className: 'dcb-record', key: creation.operationId }, h('strong', null, `${clientName(creation.clientId)} · ${t('state')}: ${creation.state}`), technical(t('technical'), [[t('fullId'), creation.operationId], ...(creation.sessionId ? [[t('session'), creation.sessionId]] : [])]))) : h('p', { className: 'dcb-empty' }, t('noCreations'))));
  }
  function ModePanel(props) {
    const [mode, setMode] = React.useState('existing');
    const [clientId, setClientId] = React.useState('antigravity');
    return h('div', { className: 'dcb-shell' }, h('style', null, css),
      h('div', { className: 'dcb-mode' }, h('div', { className: 'dcb-segments', role: 'group', 'aria-label': props.t('mode') }, ['existing', 'create'].map(value => h('button', { type: 'button', key: value, 'aria-pressed': mode === value, onClick: () => setMode(value) }, props.t(value === 'existing' ? 'existingMode' : 'createMode')))), h('p', null, props.t('modeHint'))),
      h(mode === 'existing' ? Panel : CreationPanel, { ...props, clientId, setClientId, key: `${props.sessionId}:${mode}` }));
  }
  // Keyed boundary: session changes discard confirmation, text, selection and in-flight work.
  function SessionPanel(props) { return h(ModePanel, { ...props, key: props.sessionId }); }
  function Icon() { return h('svg', { width: 20, height: 20, viewBox: '0 0 36 36', 'aria-hidden': true }, h('path', { d: 'M8 10h20v14H8zm5 18h10m-5-4v4M15 15h6m-6 4h6', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinejoin: 'round' })); }
  return {
    inject: ['slots', 'locale', 'sidebarRightTabs', 'connection'],
    apply(ctx) {
      const t = ctx.locale.bind(NS);
      const call = async (action, input, signal) => { const result = await ctx.connection.rpc.call('/api', `desktop-collaboration-owner/${action}`, input, signal); if (!result.ok) throw Object.assign(new Error('Pairing operation failed'), { code: result.error?.code }); return result.value; };
      ctx.effect(() => ctx.locale.register(NS, locales), 'desktop-bridge: locale');
      ctx.effect(() => ctx.sidebarRightTabs.register({ id: ID, kind: 'desktop-collaboration-pairing', title: () => t('title'), guide: [{ id: 'pairing', order: 41, title: () => t('title'), description: () => t('permission'), icon: Icon }] }), 'desktop-bridge: pairing tab');
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: ID, locale: NS, inject: sessionId => ({ sessionId, call }) }, SessionPanel)), 'desktop-bridge: pairing body');
    },
    testing: { locales, css, clientName, selectedDetail, presetCopy, filterModels, blankCreation, creationEdit, validateOptions, optionsBlocker, creationErrors, creationPayload, routeKey, selectableEfforts, modelSelectable, catalogEfforts, groupModelEfforts, catalogModelEfforts, formatModelEfforts, createRequestGate, Panel, CreationPanel, ModePanel, SessionPanel },
  };
}
