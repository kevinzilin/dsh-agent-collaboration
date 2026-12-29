import { isPrivateUpdate } from '../../integrations/acpx/public-update.mjs';

// Diagnostic hint only. The prompt receipt and permission decision are checked
// independently. Never copy a path, terminal text or approval justification.
function classify(text) {
  // An output delta ending in "5" may still be the start of code 50.
  if (/CreateProcessAsUserW failed:\s*5(?=\W)/i.test(text)) return 'WINDOWS_PROCESS_DENIED';
  if (/PermissionError:\s*\[WinError 5\][^\n]{0,512}[\\/](?:Temp|tmp)[\\/]/i.test(text)) return 'WINDOWS_TEMP_DENIED';
  if (/Access to the path ['"]\\\\\.\\pipe\\[^\r\n]{1,512} is denied/i.test(text)) return 'WINDOWS_PIPE_DENIED';
  if (/PermissionError:\s*\[WinError 5\][^\r\n]{0,512}(?:\\\\\.\\pipe\\|\\\\\\\\\.\\\\pipe\\\\)/i.test(text)) return 'WINDOWS_PIPE_DENIED';
  if (/(?:asyncio[\\/]windows_utils\.py|multiprocessing[\\/]connection\.py)[\s\S]{0,1024}PermissionError:\s*\[WinError 5\]/i.test(text)) return 'WINDOWS_PIPE_DENIED';
}

export function createWindowsEvidence() {
  const commands = new Map();
  let last;
  return {
    observe(message, hidden = isPrivateUpdate(message)) {
      const u = message.params?.update;
      if (!u?.toolCallId) return;
      if (hidden) {
        commands.delete(u.toolCallId);
        if (last?.id === u.toolCallId) last = undefined;
        return;
      }
      if (u.sessionUpdate === 'tool_call' && u.kind === 'execute' && commands.size < 128)
        commands.set(u.toolCallId, {});
      const current = commands.get(u.toolCallId);
      if (!current) return;
      const data = (u._meta?.terminal_output_delta ?? u._meta?.terminal_output)?.data;
      if (typeof data === 'string' && !current.code) {
        const text = (current.tail ?? '') + data;
        current.code = classify(text);
        current.tail = text.slice(-1280);
      }
      if (u.status === 'completed' || u.status === 'failed') {
        // A successful command can print source code or search matches.
        // A denial without output preserves the preceding failed diagnostic.
        if (u.status === 'completed') last = undefined;
        else if (current.tail) last = {id:u.toolCallId,code:current.code ?? classify(current.tail + '\n')};
        commands.delete(u.toolCallId);
      }
    },
    cause: () => last?.code,
  };
}
