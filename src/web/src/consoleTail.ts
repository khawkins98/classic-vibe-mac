/**
 * consoleTail.ts — what's new in the cvm_log() file since the last look.
 *
 * Comparing sizes isn't enough: an app can call cvm_log_reset() and write
 * as much again before the next check. So compare the content: if the old
 * text is still the start of the file, the rest is new; otherwise the file
 * was restarted and all of it is.
 */
export function consoleTail(
  previous: Uint8Array,
  current: Uint8Array,
): { bytes: Uint8Array; reset: boolean } | null {
  const reset =
    current.length < previous.length || previous.some((byte, i) => byte !== current[i]);
  if (!reset && current.length === previous.length) return null;
  return { bytes: current.slice(reset ? 0 : previous.length), reset };
}
