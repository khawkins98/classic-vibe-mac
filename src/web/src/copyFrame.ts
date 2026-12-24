/**
 * copyFrame.ts — copy changed pixels from the emulator's shared video buffer
 * into canvas ImageData.
 *
 * Both hold 4 bytes per pixel in R, G, B order; only the emulator's fourth
 * byte isn't usable as alpha. (This used to swap red and blue, on the wrong
 * assumption that BasiliskII's wasm build writes BGRA.) Copying only the dirty
 * rect matters because most frames change a small corner of the screen.
 */
export function copyFrame(
  src: Uint8Array,
  dst: Uint8ClampedArray,
  width: number,
  rect: { top: number; left: number; bottom: number; right: number },
): void {
  for (let y = rect.top; y < rect.bottom; y++) {
    let i = (y * width + rect.left) * 4;
    const end = (y * width + rect.right) * 4;
    for (; i < end; i += 4) {
      dst[i] = src[i]!;
      dst[i + 1] = src[i + 1]!;
      dst[i + 2] = src[i + 2]!;
      dst[i + 3] = 0xff;
    }
  }
}
