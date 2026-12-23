/**
 * inputBatch.ts — how much queued Mac input fits in one hand-off.
 *
 * The emulator's input buffer holds one mouse position, one state per
 * button and one key event. Anything that would overwrite an earlier
 * event in the same hand-off has to wait for the next one: a fast tap's
 * press and release would otherwise merge into "released", and the Mac
 * would never see the click.
 */
export type InputEvent =
  | { type: "mousemove"; x: number; y: number }
  | { type: "mousedown"; button: number }
  | { type: "mouseup"; button: number }
  | { type: "keydown"; keyCode: number; modifiers: number }
  | { type: "keyup"; keyCode: number; modifiers: number };

/**
 * Number of events, from the front of the queue, to send together.
 * Consecutive moves collapse into the last one. Moves and button changes
 * go separately, so the pointer has arrived before the press.
 */
export function inputBatchLength(queue: readonly InputEvent[]): number {
  let mouse: "move" | "button" | undefined;
  let key = false;
  for (const [i, ev] of queue.entries()) {
    if (ev.type === "keydown" || ev.type === "keyup") {
      if (key) return i;
      key = true;
    } else {
      const kind = ev.type === "mousemove" ? "move" : "button";
      if (mouse === "button" || (mouse && mouse !== kind)) return i;
      mouse = kind;
    }
  }
  return queue.length;
}
