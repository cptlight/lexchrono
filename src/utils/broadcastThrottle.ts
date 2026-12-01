/**
 * Batched broadcaster. Collapses high-frequency laser/ink updates to <= 60 Hz,
 * with a short timer fallback: requestAnimationFrame is throttled/paused for
 * occluded windows (e.g. the control window when the preview or stage window is
 * frontmost), which would otherwise delay presentation updates.
 */
export function createRafBroadcaster<T>(emit: (payload: T) => void): (payload: T) => void {
  let pending: T | null = null;
  let scheduled = false;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    scheduled = false;
    if (pending !== null) {
      const payload = pending;
      pending = null;
      emit(payload);
    }
  };

  return (payload: T) => {
    pending = payload;
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(flush);
      // 45ms fallback: keeps latency low even when rAF is suspended.
      timeoutId = setTimeout(flush, 45);
    }
  };
}
