import { DSH_ACP_ERROR_CODES } from '../collab-core/error-codes.mjs';

export function fault(code, message) { return Object.assign(new Error(message), { code }); }
export function safeFailure(error, fallback = 'DSH_ACP_FAILED') {
  const value = error?.code;
  const code = DSH_ACP_ERROR_CODES.includes(value) || value === 'AUTHENTICATION_FAILED' || value === 'TIMEOUT' || value === 'ABORTED' ? value : fallback;
  return { code, message: `DSH ACP operation did not complete (${code}); raw backend details withheld.` };
}
