import { useLayoutEffect, useRef } from "react";

/**
 * A ref holding the latest committed value, for async handlers that must act
 * on the state as it is when they resume (not as it was when they started).
 * The ref is updated in a layout effect, so it holds the newest render's
 * value before paint — before any event handler, timeout, promise
 * continuation or later effect can read it (a passive effect would lag one
 * commit behind).
 */
export function useLatest<T>(value: T) {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
