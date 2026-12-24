/**
 * macRoman.mjs — convert editor text to the Mac's 8-bit character set.
 *
 * The editor holds Unicode, but System 7 reads string bytes as Mac Roman.
 * Writing UTF-8 into the toolchain's files turns "About…" into "About‚Ä¶"
 * on screen. Plain .mjs so the Node audits share it with the browser build.
 */

// Characters for bytes 0x80-0xFF, in order.
const HIGH =
  "ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø" +
  "¿¡¬√ƒ≈∆«»…\u00a0ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ\uf8ffÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ";

const BYTE_FOR = new Map([...HIGH].map((ch, i) => [ch, 0x80 + i]));
// 0xDB was the currency sign until Mac OS 8.5 replaced it with the euro.
BYTE_FOR.set("¤", 0xdb);

function byteFor(ch) {
  const code = ch.codePointAt(0);
  return code < 0x80 ? code : BYTE_FOR.get(ch);
}

/** Encode text as Mac Roman. Characters the Mac doesn't have become "?". */
export function encodeMacRoman(text) {
  return Uint8Array.from(text.normalize("NFC"), (ch) => byteFor(ch) ?? 0x3f);
}

/** The distinct characters in `text` that Mac Roman can't represent. */
export function unmappableChars(text) {
  const bad = new Set();
  for (const ch of text.normalize("NFC")) if (byteFor(ch) === undefined) bad.add(ch);
  return [...bad];
}

/** Turn a project label into a legal HFS volume name: no colons or control
 *  characters, at most 27 bytes. `fallback` covers labels with nothing the
 *  Mac can show. */
export function macVolumeName(label, fallback) {
  const clean = (s) =>
    [...s.normalize("NFC").replace(/:/g, "-")]
      .filter((ch) => ch >= " " && byteFor(ch) !== undefined)
      .join("")
      .trim()
      .slice(0, 27)
      .trim();
  return clean(label) || clean(fallback) || "Untitled";
}
