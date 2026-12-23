// Enforce the deadline even if the transport or UI does not settle after cancellation.
export async function untilAborted(promise, signal) {
  const { promise: cancelled, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    return await Promise.race([promise, cancelled]);
  } finally { signal.removeEventListener('abort', abort); }
}
