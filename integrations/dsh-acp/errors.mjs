export function fault(code, message) { return Object.assign(new Error(message), { code }); }
export function safeFailure(error) {
  const code = typeof error?.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'DSH_ACP_FAILED';
  return { code, message: `DSH ACP operation did not complete (${code}); raw backend details withheld.` };
}
