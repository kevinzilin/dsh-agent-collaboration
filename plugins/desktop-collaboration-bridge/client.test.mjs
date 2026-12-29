import test from 'node:test';
import assert from 'node:assert/strict';
import { createPairingClient } from './client-entry.js';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('./client-entry.js', import.meta.url), 'utf8');
const api = createPairingClient({}).testing;
const plain = value => JSON.parse(JSON.stringify(value));
const options = { protocolVersion: 2, modelScope: 'catalog-efforts-v3', optionsSnapshot: 'x'.repeat(43), workspace: { id: 'workspace-fixture', path: 'C:\\fixture' },
  presets: [{ id: 'developer', label: 'Developer', tools: [{ name: 'read', label: 'Read files' }, { name: 'edit', label: 'Edit files' }] }, { id: 'minimal', label: 'Minimal', tools: [{ name: 'pwsh', label: 'PowerShell' }] }],
  models: [{ provider: 'provider-a', model: 'model-a', label: 'Model A', reasoningEfforts: ['low', 'high'] }, { provider: 'provider-b', model: 'model-b', label: 'Model B', reasoningEfforts: [] }] };
function valid() { return { ...api.blankCreation(), preset: 'developer', allowedModels: [{ provider: 'provider-a', model: 'model-a' }], defaultKey: api.routeKey(options.models[0]), defaultEffort: 'low', toolAllowlist: ['read'], confirmed: true }; }

test('preset help explains actual roles without granting or autofilling permissions', () => {
  const t = key => api.locales.zh[key];
  assert.match(api.presetCopy({ id: 'standard', label: 'standard' }, t).title, /标准开发/);
  assert.match(api.presetCopy({ id: 'minimal', label: 'minimal' }, t).description, /不是.*更低权限/);
  assert.match(api.presetCopy({ id: 'cordis', label: 'cordis' }, t).description, /不自动获得管理权限/);
  assert.match(api.presetCopy({ id: 'custom', label: 'Custom' }, t).description, /自定义/);
  const form = api.blankCreation();
  const changed = api.creationEdit(form, { preset: 'standard' });
  assert.deepEqual(plain(changed.allowedModels), []); assert.deepEqual(plain(changed.toolAllowlist), []);
  assert.equal(changed.defaultKey, ''); assert.equal(changed.confirmed, false);
  assert.match(t('presetSelectedHint'), /切换预设会清空工具选择/);
  assert.match(t('workspaceHint'), /重新读取选项不会切换工作区/);
});
test('v2 never preselects model/preset/tools or grants consent', () => {
  const form = api.blankCreation(); assert.equal(form.confirmed, false); assert.equal(form.preset, ''); assert.equal(form.defaultKey, '');
  assert.deepEqual(plain(form.allowedModels), []); assert.deepEqual(plain(form.toolAllowlist), []);
  assert.equal(form.sandbox, 'workspace-write'); assert.equal(form.approval, 'never');
  assert.ok(api.creationErrors(form, options).includes('invalidDefault'));
});
test('every configuration change invalidates prior confirmation', () => {
  const form = valid();
  for (const key of ['preset', 'allowedModels', 'defaultKey', 'defaultEffort', 'sandbox', 'approval', 'toolAllowlist', 'maxSessions', 'maxConcurrent', 'minutes']) assert.equal(api.creationEdit(form, { [key]: form[key] }).confirmed, false, key);
  assert.equal(form.confirmed, true, 'input is not mutated');
});
test('each mode shows client names, clears consent on change and revokes by the recorded client', () => {
  assert.equal(api.locales.en.client, 'Authorized client'); assert.equal(api.locales.zh.client, '授权对象');
  assert.equal(api.clientName('codex'), 'Codex'); assert.equal(api.clientName('antigravity'), 'Antigravity');
  const changed = api.creationEdit(valid(), { clientId: 'codex' });
  assert.equal(changed.confirmed, false);
  assert.throws(() => api.creationPayload('s', changed, options));
  assert.equal(api.creationPayload('s', { ...changed, confirmed: true }, options).clientId, 'codex');
  for (const clientId of ['Codex', 'other', null, undefined, ['codex'], 'constructor']) {
    assert.throws(() => api.creationPayload('s', { ...valid(), clientId }, options));
  }
  assert.match(source, /setClientId\(id\); setConfirmed\(false\)/);
  assert.match(source, /perform\('issue', \{ clientId, confirmed: true/);
  assert.match(source, /form\.clientId, busy, clientId => edit\(\{ clientId \}\)/);
  assert.match(source, /summaryRow\(t\('client'\), clientName\(form\.clientId\)\)/);
  for (const key of ['pair', 'grant']) {
    assert.ok(source.includes(`clientName(${key}.clientId)`));
    assert.ok(source.includes(`pairingId: ${key}.pairingId, clientId: ${key}.clientId`));
  }
});
test('status refresh cannot show stale job details under another client or an empty selection', () => {
  const detail = { events: { jobId: 'ag-job' }, result: { jobId: 'ag-job' } };
  assert.equal(api.selectedDetail(detail, 'ag-job'), detail);
  for (const selection of ['codex-job', '', undefined]) assert.equal(api.selectedDetail(detail, selection), null);
  assert.equal(api.selectedDetail({ ...detail, events: { jobId: 'codex-job' } }, 'codex-job'), null);
  assert.match(source, /setForm\(\{ \.\.\.blankCreation\(\), clientId \}\)/);
  assert.match(api.locales.en.createIntro, /queue text tasks.*public events and results/);
  assert.match(api.locales.zh.createIntro, /发送文本任务.*公开事件和结果/);
});
test('preset changes clear tools and consent; validation uses only the target tool list', () => {
  const form = valid(), changed = api.creationEdit(form, { preset: 'minimal' });
  assert.deepEqual(plain(changed.toolAllowlist), []); assert.equal(changed.confirmed, false);
  assert.equal(changed.defaultKey, form.defaultKey);
  assert.throws(() => api.creationPayload('s', { ...form, preset: 'minimal' }, options));
  assert.doesNotThrow(() => api.creationPayload('s', { ...changed, toolAllowlist: ['pwsh'], confirmed: true }, options));
  for (const tools of [undefined, [], [null], [{ name: 'read', label: 'R' }, { name: 'read', label: 'R' }]]) {
    assert.equal(api.validateOptions({ ...options, presets: [{ ...options.presets[0], tools }], tools: options.presets[0].tools }), null);
  }
  assert.match(source, /preset\?\.tools.map\(tool/);
});
test('stale and empty-preset forms block authorization but keep record controls and explicit recovery', () => {
  const empty = { ...options, presets: [] };
  assert.equal(api.optionsBlocker(options, false), null);
  assert.equal(api.optionsBlocker(null, true), 'staleOptions');
  assert.equal(api.optionsBlocker(empty, false), 'noPresetTools');
  assert.deepEqual(plain(api.creationErrors(valid(), empty)), ['noPresetTools']);
  assert.throws(() => api.creationPayload('s', valid(), empty));
  assert.match(api.locales.zh.staleOptions, /未授权.*重新读取.*重新选择.*再次确认/);
  assert.match(api.locales.zh.noPresetTools, /检查预设与工具配置.*重新读取.*撤销/);
  const panel = source.slice(source.indexOf('function CreationPanel('), source.indexOf('function ModePanel('));
  assert.match(panel, /if \(stale\) staleHint.current\?\.focus\(\)/);
  assert.match(panel, /tabIndex: -1, ref: staleHint/);
  assert.match(panel, /'desktop-pairing\/confirmation_required'[\s\S]+setStale\(true\); setOptions\(null\)/);
  assert.equal(panel.match(/setStale\(false\)/g).length, 1, 'only explicit reload dismisses stale notice');
  assert.match(panel, /!blocker && h\('form'/);
  assert.match(panel, /disabled: busy, onClick: \(\) => request\('status'\)/);
  assert.match(panel, /disabled: busy, onClick: \(\) => request\('revoke'/);
});
test('creation payload excludes workspace paths and separates route scope from starting effort', () => {
  const form = valid(); form.defaultEffort = 'high';
  const payload = api.creationPayload('source-session', form, options);
  assert.deepEqual(plain(payload), { sessionId: 'source-session', clientId: 'antigravity', confirmed: true, preset: 'developer', modelScope: 'catalog-efforts-v3', optionsSnapshot: options.optionsSnapshot, allowedModels: [{ provider: 'provider-a', model: 'model-a' }], defaultModel: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }, sandbox: 'workspace-write', approval: 'never', toolAllowlist: ['read'], maxSessions: 1, maxConcurrent: 1, expiresInMs: 3600000 });
  assert.equal('cwd' in payload, false); assert.equal('workspace' in payload, false); assert.equal('token' in payload, false);
  assert.throws(() => api.creationPayload('source-session', { ...valid(), defaultEffort: '' }, options));
});
test('invalid catalogs, unavailable routes and bounds fail closed', () => {
  for (const bad of [null, {}, { ...options, protocolVersion: 1 }, { ...options, workspace: {} }, { ...options, models: [{ ...options.models[0], reasoningEfforts: null }] }, { ...options, models: [options.models[0], options.models[0]] }]) assert.equal(api.validateOptions(bad), null);
  assert.equal(api.validateOptions(options), options);
  for (const patch of [{ preset: 'unavailable' }, { defaultKey: '' }, { defaultKey: api.routeKey(options.models[1]) }, { allowedModels: [{ provider: 'provider-a', model: 'model-a', reasoningEffort: 'invented' }] }, { toolAllowlist: [] }, { toolAllowlist: ['unlisted'] }, { maxSessions: '21' }, { maxConcurrent: '5' }, { maxConcurrent: '2' }, { minutes: '0' }, { minutes: '61' }, { maxSessions: '1.5' }, { sandbox: 'danger-full-access' }, { approval: 'allow-all' }, { confirmed: false }]) assert.throws(() => api.creationPayload('source-session', { ...valid(), ...patch }, options));
});
test('default model changes reset only starting effort and consent; removal resets too', () => {
  const form = { ...valid(), defaultEffort: 'high', allowedModels: options.models.map(({ provider, model }) => ({ provider, model })) };
  const other = api.creationEdit(form, { defaultKey: api.routeKey(options.models[1]), defaultEffort: 'high' });
  assert.equal(other.defaultEffort, ''); assert.equal(other.confirmed, false);
  assert.deepEqual(plain(other.allowedModels), form.allowedModels);
  const same = api.creationEdit(form, { defaultKey: form.defaultKey });
  assert.equal(same.defaultEffort, 'high'); assert.equal(same.confirmed, false);
  const removed = api.creationEdit(form, { allowedModels: form.allowedModels.slice(1), defaultKey: '' });
  assert.equal(removed.defaultEffort, ''); assert.equal(removed.defaultKey, '');
  assert.equal(api.creationEdit(form, { preset: 'developer' }).defaultEffort, 'high');
  assert.equal(form.defaultEffort, 'high', 'input not mutated');
});
test('every non-off snapshot effort is allowed independently from the explicit default', () => {
  const catalog = { ...options, models: [{ ...options.models[0], reasoningEfforts: ['off', 'none', 'low', 'high'] }, options.models[1]] };
  const form = valid();
  const scope = api.catalogModelEfforts(form.allowedModels, catalog);
  assert.deepEqual(plain(scope[0].efforts), ['none', 'low', 'high']);
  for (const defaultEffort of ['none', 'low', 'high']) {
    const payload = api.creationPayload('s', { ...form, defaultEffort }, catalog);
    assert.deepEqual(plain(payload.allowedModels), form.allowedModels);
    assert.equal(payload.defaultModel.reasoningEffort, defaultEffort || undefined);
    assert.equal(Object.hasOwn(payload.defaultModel, 'reasoningEffort'), defaultEffort !== '');
  }
  for (const defaultEffort of ['', 'off', 'invented', undefined, null, 0]) assert.throws(() => api.creationPayload('s', { ...form, defaultEffort }, catalog));
  const unsupported = { ...form, allowedModels: [form.allowedModels[0], { provider: 'provider-b', model: 'model-b' }], defaultKey: api.routeKey(options.models[1]), defaultEffort: 'high' };
  assert.throws(() => api.creationPayload('s', unsupported, catalog));
  assert.doesNotThrow(() => api.creationPayload('s', { ...unsupported, defaultEffort: '' }, catalog));
});
test('capability absence fails closed on both options and payload, without legacy fallback', () => {
  for (const optionsSnapshot of [null, '', undefined, 'malformed', 'x'.repeat(44)]) {
    assert.throws(() => api.creationPayload('s', valid(), { ...options, optionsSnapshot }));
  }
  for (const modelScope of [undefined, null, '', 'exact-tuples', 'catalog-efforts-v1', 'catalog-efforts-v2', 'catalog-efforts-v4']) {
    const catalog = { ...options, modelScope };
    assert.equal(api.validateOptions(catalog), null);
    assert.deepEqual(plain(api.creationErrors(valid(), catalog)), ['unavailableOptions']);
    assert.throws(() => api.creationPayload('s', valid(), catalog));
  }
  assert.match(api.locales.en.unavailableOptions, /updated Host and reload options/);
  assert.match(api.locales.zh.unavailableOptions, /新版 Host 后重新读取/);
});
test('model identities and snapshot effort bounds reject malformed data and tuple allowlists', () => {
  for (const reasoningEfforts of [Array.from({ length: 33 }, (_, n) => `e${n}`), ['low', 'low'], [''], [' '], ['x'.repeat(65)], ['bad\0effort'], [null]]) {
    assert.equal(api.validateOptions({ ...options, models: [{ ...options.models[0], reasoningEfforts }] }), null);
  }
  const maximum = { ...options, models: [{ ...options.models[0], reasoningEfforts: Array.from({ length: 32 }, (_, n) => `e${n}`) }] };
  assert.equal(api.validateOptions(maximum), maximum);
  for (const model of [null, { ...options.models[0], provider: ' ' }, { ...options.models[0], model: 'x'.repeat(201) }, { ...options.models[0], provider: 'x'.repeat(201) }]) assert.equal(api.validateOptions({ ...options, models: [model] }), null);
  const maxIdentity = { ...options, models: [{ ...options.models[0], provider: 'p'.repeat(200), model: 'm'.repeat(200) }] };
  assert.equal(api.validateOptions(maxIdentity), maxIdentity);
  assert.doesNotThrow(() => api.creationPayload('s', { ...valid(), allowedModels: [{ provider: maxIdentity.models[0].provider, model: maxIdentity.models[0].model }], defaultKey: api.routeKey(maxIdentity.models[0]) }, maxIdentity));
  for (const extra of [{ reasoningEffort: 'high' }, { reasoningEffort: undefined }, { reasoningEfforts: ['high'] }, { label: 'extra' }]) assert.throws(() => api.creationPayload('s', { ...valid(), allowedModels: [{ ...valid().allowedModels[0], ...extra }] }, options));
  const catalog = { ...options, models: Array.from({ length: 17 }, (_, n) => ({ ...options.models[0], model: `m${n}` })) };
  assert.equal(api.validateOptions(catalog), catalog, 'catalog is not limited to 16 rows');
  const form = { ...valid(), allowedModels: catalog.models.slice(0, 16).map(({ provider, model }) => ({ provider, model })), defaultKey: api.routeKey(catalog.models[0]) };
  assert.doesNotThrow(() => api.creationPayload('s', form, catalog));
  assert.throws(() => api.creationPayload('s', { ...form, allowedModels: [...form.allowedModels, { provider: 'provider-a', model: 'm16' }] }, catalog));
  assert.throws(() => api.creationPayload('s', { ...valid(), allowedModels: [valid().allowedModels[0], valid().allowedModels[0]] }, options));
});
test('grant grouping shows only recorded snapshot tuples, preserving narrow legacy scopes', () => {
  const a = { provider: 'p', model: 'a' }, b = { provider: 'p', model: 'b' };
  const models = [a, { ...a, reasoningEffort: 'none' }, { ...a, reasoningEffort: 'off' }, { ...a, reasoningEffort: 'low' }, { ...a, reasoningEffort: 'high' }, { ...b, reasoningEffort: 'high' }, { ...a, reasoningEffort: 'low' }];
  const before = JSON.stringify(models), groups = api.groupModelEfforts(models);
  assert.deepEqual(plain(groups), [{ ...a, efforts: ['', 'none', 'off', 'low', 'high'] }, { ...b, efforts: ['high'] }]);
  assert.equal(JSON.stringify(models), before);
  assert.deepEqual(plain(api.groupModelEfforts([{ ...b, reasoningEffort: 'high' }])), [{ ...b, efforts: ['high'] }]);
  assert.deepEqual(plain(api.groupModelEfforts(undefined)), []);
  assert.equal(api.formatModelEfforts(groups, key => api.locales.en[key]), 'p / a → No effort override, none, off, low, high; p / b → high');
});
test('default effort uses its own radio group while allowed models display supported strengths', () => {
  assert.match(source, /radioCard\('default-effort'/);
  assert.match(source, /edit\(\{ defaultEffort: effort \}\)/);
  assert.doesNotMatch(source, /radioCard\(`effort-/);
  assert.match(source, /t\('supportedEfforts'\)/);
  assert.match(source, /groupModelEfforts\(grant.models\)/);
  assert.match(source, /summaryRow\(t\('defaultEffort'\)/);
  assert.match(api.locales.en.routesHint, /default only sets the starting choice/);
  assert.match(api.locales.zh.routesHint, /空闲时可切换模型和强度/);
  for (const locale of [api.locales.en, api.locales.zh]) {
    assert.ok(locale.noEfforts.length > 10);
    assert.ok(locale.noSelectableEfforts.length > 10);
    assert.ok(locale.snapshotHint.length > 20);
  }
  assert.match(source, /defaultModel && defaultModel.reasoningEfforts.length > 0 && h\('fieldset'/);
  assert.match(source, /selectableEfforts\(defaultModel\).map\(effort => radioCard\('default-effort'/);
  assert.doesNotMatch(source, /\['', \.\.\.defaultModel.reasoningEfforts\]/);
  assert.match(source, /disabled: !modelSelectable\(model\)/);
  assert.match(api.locales.en.effortWarning, /never fills one automatically/);
  assert.match(api.locales.zh.effortWarning, /不会自动填入/);
});
test('request generation aborts late results on hidden/mode/session changes; no retries', () => {
  const gate = api.createRequestGate(), first = gate.begin(); assert.ok(first); assert.equal(gate.begin(), null);
  gate.cancel(); assert.equal(first.signal.aborted, true); assert.equal(first.current(), false); assert.equal(first.latest(), false);
  const second = gate.begin(); first.finish(); assert.equal(gate.begin(), null); assert.equal(second.current(), true);
  second.abort(); assert.equal(second.current(), false); assert.equal(second.latest(), true, 'timeout can show unknown/error and release busy state');
  second.finish(); gate.dispose(); assert.equal(gate.begin(), null);
});
test('source retains keyed session and mode boundaries for independent v1/v2 consent', () => {
  assert.match(source, /function SessionPanel\(props\) \{ return h\(ModePanel, \{ \.\.\.props, key: props\.sessionId \}\)/);
  assert.ok(source.includes('key: `${props.sessionId}:${mode}`'));
  assert.match(source, /mode === 'existing' \? Panel : CreationPanel/);
});
test('locales match, consent copy is explicit and no credential rendering or auto issue paths exist', () => {
  assert.deepEqual(Object.keys(api.locales.en).sort(), Object.keys(api.locales.zh).sort());
  assert.match(api.locales.en.policyWarning, /NOT allow-all/); assert.match(api.locales.zh.policyWarning, /不等于 allow-all/);
  assert.match(api.locales.en.routesHint, /idle/); assert.match(api.locales.zh.modesSeparate, /独立授权/);
  assert.match(api.locales.en.shellWarning, /code execution and network requests/); assert.match(api.locales.zh.shellWarning, /不是网络隔离/);
  assert.match(api.locales.en.lifetimeWarning, /revoke, expiry or Host restart/); assert.match(api.locales.zh.lifetimeWarning, /不支持续期或人工接管/);
  assert.match(api.locales.en.presetWarning, /explicit PTC or custom executors are excluded/); assert.match(api.locales.zh.presetWarning, /官方 native 工具执行模式/);
  assert.match(api.locales.en.presetWarning, /without changing the preset or global defaults/); assert.match(api.locales.zh.presetWarning, /不修改预设或全局默认/);
  const creationStart = source.indexOf('function CreationPanel(');
  const warning = source.indexOf("h('aside', { className: 'dcb-warning'", creationStart);
  const confirmation = source.indexOf("h('label', { className: 'dcb-confirm'", creationStart);
  assert.ok(creationStart > 0 && warning > creationStart && warning < confirmation, 'creation safety summary precedes its own consent');
  for (const key of ['shellWarning', 'lifetimeWarning', 'presetWarning']) assert.ok(source.slice(creationStart, confirmation).includes(`t('${key}')`), `${key} rendered before creation consent`);
  assert.doesNotMatch(source, /dangerouslySetInnerHTML|\.token|Bearer|tools\.register|innerHTML/);
  assert.match(source.slice(creationStart, warning), /const found = creationErrors\(form, options\);\s*if \(found\.length\) \{[^}]*return; \}\s*await call\('creation-issue', validatedPayload\(sessionId, form, options\), run\.signal\)/);
  assert.match(source, /call\('creation-options', \{ sessionId \}/);
});
test('model search preserves authorization and uses provider/model multiword matching', () => {
  const catalog = [...options.models, { provider: 'Provider-C', model: 'other', label: 'Model C', reasoningEfforts: [] }];
  const before = JSON.stringify(catalog), form = valid();
  assert.deepEqual(plain(api.filterModels(catalog, 'PROVIDER-C other')), [catalog[2]]);
  assert.deepEqual(plain(api.filterModels(catalog, 'missing')), []);
  assert.equal(api.filterModels(catalog, '').length, 3);
  assert.equal(JSON.stringify(catalog), before);
  assert.equal(api.creationPayload('s', form, options).allowedModels.length, 1);
  assert.doesNotMatch(source, /h\(['"]select['"]/);
  assert.match(source, /form\.allowedModels\.map\(route =>/);
});
test('existing-session observation reads cannot clear mutation feedback or block an explicit action', () => {
  const panel = source.slice(source.indexOf('function Panel('), source.indexOf('const routeKey'));
  assert.doesNotMatch(panel, /setInterval\(/);
  assert.match(panel, /pendingAction\.current !== 'status'/);
  assert.match(panel, /if \(mutation\) \{ setBusy\(true\); setNotice\(''\); \}/);
  assert.match(panel, /if \(readingRecords\) setReadNotice/);
});
test('creation records refresh is explicit and does not erase mutation feedback', () => {
  const creation = source.slice(source.indexOf('function CreationPanel('), source.indexOf('function ModePanel('));
  assert.doesNotMatch(creation, /setInterval\(/);
  assert.match(creation, /recordsNotice/);
  assert.match(creation, /request\('status'\)/);
  assert.match(creation, /t\('refreshRecords'\)/);
});
test('model picker reserves stable height and content-sized rows without selection scroll effects', () => {
  assert.match(api.css, /\.dcb-create\{overflow-anchor:none\}/);
  assert.match(api.css, /\.dcb-model-list\{height:260px;min-height:260px;grid-auto-rows:max-content;align-content:start;overflow-anchor:none;/);
  assert.match(api.css, /\.dcb-model-list>\.dcb-choice\{min-height:max-content\}/);
  assert.match(source, /key, 'data-checked': chosen/);
  assert.doesNotMatch(source, /scrollIntoView|scrollTo\(/);
});
test('redesign uses scoped host-theme controls and shrinkable sidebar layouts', () => {
  assert.ok(api.css.includes('--dsw-alias-label-primary'));
  assert.match(api.css, /min-width:0/); assert.match(api.css, /overflow-wrap:anywhere/);
  assert.match(api.css, /focus-visible/); assert.match(api.css, /minmax\(0,1fr\)/);
  assert.doesNotMatch(api.css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|@import|https?:/i);
  assert.match(source, /type: 'radio'/); assert.match(source, /'aria-pressed': mode === value/);
  assert.match(source, /className: 'dcb-summary'/);
});


test('empty catalog permits omitted without radio options; off-only is unavailable rather than empty', () => {
  for (const efforts of [[], ['off'], ['off', 'low', 'high']]) {
    const model = { ...options.models[0], reasoningEfforts: efforts };
    const catalog = { ...options, models: [model] };
    const before = JSON.stringify(catalog);
    assert.equal(api.validateOptions(catalog), catalog);
    assert.deepEqual(plain(api.selectableEfforts(model)), efforts.filter(e => e !== 'off'));
    assert.equal(api.modelSelectable(model), efforts.length !== 1);
    for (const defaultEffort of ['', 'off', 'low', 'high']) {
      const form = { ...valid(), defaultEffort };
      if (!efforts.length && defaultEffort === '' || efforts.length > 1 && ['low', 'high'].includes(defaultEffort)) {
        const payload = api.creationPayload('s', form, catalog);
        assert.equal(payload.defaultModel.reasoningEffort, defaultEffort || undefined);
      } else assert.throws(() => api.creationPayload('s', form, catalog));
    }
    assert.deepEqual(plain(api.catalogModelEfforts(valid().allowedModels, catalog)[0].efforts), !efforts.length ? [''] : efforts.filter(e => e !== 'off'));
    assert.equal(JSON.stringify(catalog), before);
  }
  const offOnly = { ...options.models[0], model: 'off-only', reasoningEfforts: ['off'] };
  assert.throws(() => api.creationPayload('s', { ...valid(), allowedModels: [...valid().allowedModels, { provider: offOnly.provider, model: offOnly.model }] }, { ...options, models: [...options.models, offOnly] }), 'off-only cannot hide in non-default allowlist');
  assert.equal(api.blankCreation().defaultEffort, '');
  const selected = api.creationEdit(api.blankCreation(), { defaultKey: api.routeKey(options.models[0]) });
  assert.equal(selected.defaultEffort, ''); assert.equal(selected.confirmed, false);
});
