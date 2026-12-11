// Synthetic protocol peer only. No DSH runtime or model imports.
import { createInterface } from 'node:readline';
const mode = process.argv[2];
const emit = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const configOptions = [{ id: 'model', type: 'select', currentValue: 'opaque', options: [{ value: 'opaque', name: 'Fixture' }] }];
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') {
    if (mode === 'noise') return process.stdout.write('PRIVATE_RAW_SENTINEL\n');
    emit({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: mode === 'missing-resume' ? { list: {}, close: {} } : { list: {}, close: {}, resume: {} } } } });
  } else if (frame.method === 'session/new') emit({ id: frame.id, result: { sessionId: 'native-fixture', configOptions } });
  else if (frame.method === 'session/set_config_option') {
    emit({ method: 'session/update', params: { sessionId: frame.params.sessionId, update: { sessionUpdate: 'config_option_update', configOptions } } });
    emit({ id: frame.id, result: { configOptions } });
  } else if (frame.method === 'session/prompt') {
    if (mode === 'disconnect') return process.exit(0);
    if (mode === 'permission') {
      globalThis.promptId = frame.id;
      emit({ id: 'permission-1', method: 'session/request_permission', params: { sessionId: frame.params.sessionId, toolCall: { rawInput: 'PRIVATE_SECRET_SENTINEL' }, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] } });
    } else emit({ id: frame.id, result: { stopReason: 'end_turn' } });
  } else if (frame.id === 'permission-1') {
    if (frame.result?.outcome?.optionId !== 'no') process.exit(3);
    emit({ id: globalThis.promptId, result: { stopReason: 'end_turn' } });
  } else if (frame.method === 'session/close') emit({ id: frame.id, result: {} });
});
