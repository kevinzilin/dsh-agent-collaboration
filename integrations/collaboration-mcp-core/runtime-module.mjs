import { RUNTIME_ERROR_CODES } from '../collab-core/error-codes.mjs';

// Only classify errors raised while linking/loading a module. A tool error
// with similar text must never be presented as a startup failure.
export function moduleFailure(error) {
  if (RUNTIME_ERROR_CODES.includes(error?.code)) return Object.assign(new Error('Collaboration runtime unavailable.'), {code:error.code});
  const mismatch = error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ||
    (error?.name === 'SyntaxError' && /does not provide an export named|conflicting star exports/.test(error.message));
  return Object.assign(new Error(mismatch
    ? 'Collaboration modules are incompatible. Check the installation and reload after active work finishes.'
    : 'A collaboration module could not be loaded. Check the installation before resuming.'), {
    code: mismatch ? 'RUNTIME_MODULE_MISMATCH' : 'RUNTIME_MODULE_LOAD_FAILED',
  });
}

export async function loadRuntimeDependency(loading, methods = []) {
  let runtime;
  try { runtime = await loading; }
  catch (error) { throw moduleFailure(error); }
  if (methods.some(name => typeof runtime?.[name] !== 'function'))
    throw Object.assign(new Error('Incompatible collaboration module interface.'), {code:'RUNTIME_MODULE_MISMATCH'});
  return runtime;
}

// Await at module initialization, before the first request. Keep the control
// and monitoring paths available even if an optional execution route is broken.
export async function bindRuntimeModule(loading, methods) {
  let runtime;
  try {
    runtime = await loadRuntimeDependency(loading, methods);
  } catch (error) {
    const {code, message} = error;
    return () => { throw Object.assign(new Error(message), {code}); };
  }
  return () => runtime;
}
