/**
 * Anti-stuck timeout guard for online Guest End-Phase excess-hand discard confirmation.
 * If the Host does not acknowledge/advance the revision within the timeout window,
 * the Guest's "กำลังส่ง…" lock clears so they can retry without reloading.
 */
export const END_PHASE_DISCARD_SUBMIT_TIMEOUT_MS = 6500;

export const END_PHASE_DISCARD_TIMEOUT_MESSAGE_TH =
  'ไม่ได้รับการตอบกลับจากเจ้าของห้อง — กรุณากดยืนยันการทิ้งอีกครั้ง';

export interface EndPhaseDiscardTimeoutTimers {
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

export function startEndPhaseDiscardTimeoutGuard(
  onTimeout: () => void,
  timeoutMs: number = END_PHASE_DISCARD_SUBMIT_TIMEOUT_MS,
  timers: EndPhaseDiscardTimeoutTimers = {}
): () => void {
  const schedule = timers.setTimeoutFn ?? globalThis.setTimeout;
  const cancel = timers.clearTimeoutFn ?? globalThis.clearTimeout;
  let active = true;
  const handle = schedule(() => {
    if (!active) return;
    active = false;
    onTimeout();
  }, timeoutMs);
  return () => {
    if (!active) return;
    active = false;
    cancel(handle);
  };
}
