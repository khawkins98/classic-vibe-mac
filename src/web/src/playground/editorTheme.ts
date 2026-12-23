/** editorTheme.ts — colours and chrome for the playground's main editor. */

import { EditorView } from "@codemirror/view";
import { HighlightStyle } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

// HighlightStyle for the playground's main editor (cpp() + rez()).
// Mirrors the warm earth-tone palette m68kHighlight uses in
// lang-m68k.ts so the C source and the Show-Assembly pane feel like
// the same app rather than two unrelated editors. Subdued by
// design — neon IDE colours would clash with the System 7 chrome.
//
// Bug context (#196): the editor wired `cpp()` and `rez()` as
// language packs but never called syntaxHighlighting() on top, so
// the C view rendered monochrome while the assembly view (which
// ships its own HighlightStyle) had colour. This adds the missing
// styling for the main editor.
export const playgroundHighlight = HighlightStyle.define([
  { tag: t.comment,             color: "#7d6f64", fontStyle: "italic" },
  { tag: t.lineComment,         color: "#7d6f64", fontStyle: "italic" },
  { tag: t.blockComment,        color: "#7d6f64", fontStyle: "italic" },
  { tag: t.keyword,             color: "#1c3e8a", fontWeight: "bold" }, // int, return, if, ...
  { tag: t.controlKeyword,      color: "#1c3e8a", fontWeight: "bold" }, // if, while, for, ...
  { tag: t.definitionKeyword,   color: "#1c3e8a", fontWeight: "bold" }, // typedef, struct, ...
  { tag: t.modifier,            color: "#1c3e8a" },                    // static, const, ...
  { tag: t.typeName,            color: "#155a8a" },                    // WindowPtr, Boolean, ...
  { tag: t.string,              color: "#7a3e23" },
  { tag: t.character,           color: "#7a3e23" },                    // 'A', '\n'
  { tag: t.number,              color: "#155a8a" },
  { tag: t.bool,                color: "#155a8a" },
  { tag: t.null,                color: "#155a8a" },
  { tag: t.meta,                color: "#7c4c00" },                    // #include, #define
  { tag: t.processingInstruction, color: "#7c4c00" },
  { tag: t.macroName,           color: "#7c4c00" },                    // FALSE, TRUE
  { tag: t.function(t.variableName), color: "#603895" },                // function calls
  { tag: t.function(t.definition(t.variableName)),
                                color: "#603895", fontWeight: "bold" }, // function definitions
  { tag: t.operator,            color: "#5c4d3c" },
  { tag: t.punctuation,         color: "#5c4d3c" },
  { tag: t.bracket,             color: "#5c4d3c" },
]);

export const playgroundTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "#ffffff",
      color: "#000000",
      fontFamily: '"Monaco", "Andale Mono", "Courier New", monospace',
      fontSize: "12px",
    },
    ".cm-content": {
      // Cursor: a 2px-wide black caret reads clearly on white. The
      // default CM6 caret is 1px and can disappear at a glance —
      // visitors were missing the affordance entirely.
      caretColor: "#000000",
      cursor: "text",  // I-beam over the editable area.
      padding: "8px 0",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftWidth: "2px",
      borderLeftColor: "#000000",
    },
    ".cm-gutters": {
      backgroundColor: "#dddddd",
      color: "#666666",
      border: "none",
      borderRight: "1px solid #000000",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(0,0,0,0.04)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "rgba(0,0,0,0.08)",
    },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection":
      {
        backgroundColor: "#0000aa !important",
        color: "#ffffff",
      },
    // When the editor has focus, draw a subtle period-styled inset
    // border so visitors get unambiguous feedback that they're now
    // in editing mode. Default CM6 outline was suppressed; this
    // replaces it with something that fits the System 7 chrome.
    "&.cm-focused": {
      outline: "none",
      boxShadow: "inset 0 0 0 1px #000000, inset 1px 1px 0 1px #aaaaaa",
    },
    ".cm-scroller": {
      fontFamily: '"Monaco", "Andale Mono", "Courier New", monospace',
      lineHeight: "1.4",
    },
  },
  { dark: false },
);
