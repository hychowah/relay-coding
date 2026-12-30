// A read-only text document. Selection is captured from this displayed snapshot, never reread on Ask.
// CodeMirror owns highlighting, keyboard selection, virtualized lines and find; no edit/save extensions.
import { html, useLayoutEffect, useRef, useState } from './ui.js';
import { preserveScroll } from './refresh.js';
import { EditorState, EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  syntaxHighlighting, HighlightStyle, tags, standardKeymap, search, searchKeymap, openSearchPanel,
  javascript, json, python, html as htmlLanguage, css, markdown, rust } from './code-library.js';

function language(file) {
  const ext = file.split('.').at(-1).toLowerCase();
  if (['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx'].includes(ext)) return javascript({ typescript: ['ts', 'tsx'].includes(ext), jsx: ['jsx', 'tsx'].includes(ext) });
  // Own keys only: a file named `constructor` or `__proto__` has no language.
  const languages = { json, py: python, html: htmlLanguage, css, md: markdown, rs: rust };
  return Object.hasOwn(languages, ext) ? languages[ext]() : [];
}
const highlighting = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--code-keyword)' },
  { tag: [tags.string, tags.regexp], color: 'var(--code-string)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--code-number)' },
  { tag: [tags.typeName, tags.className], color: 'var(--code-type)' },
  { tag: tags.comment, color: 'var(--muted)', fontStyle: 'italic' },
  { tag: tags.function(tags.variableName), color: 'var(--code-function)' },
]);
const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--bg)', color: 'var(--text)' },
  '.cm-scroller': { fontFamily: 'var(--mono)', fontSize: '13px', lineHeight: '1.7', overflow: 'auto' },
  '.cm-content': { padding: '16px 0', caretColor: 'var(--accent)' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--muted)', border: 'none' },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '48px', paddingRight: '16px' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--raised)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'var(--tint)' },
  '.cm-panels': { backgroundColor: 'var(--surface)', color: 'var(--text)' },
  '.cm-searchMatch': { backgroundColor: 'var(--tint)', outline: '1px solid var(--accent)' },
});

/** Without `onAsk` it only shows and copies. */
export function CodeView({ identity, file, text, jump, onJump, position, remember, canAsk, onAsk }) {
  const host = useRef(null), reader = useRef(null), callbacks = useRef({ remember, onAsk });
  callbacks.current = { remember, onAsk };
  const [selection, setSelection] = useState(null), [notice, setNotice] = useState('');
  useLayoutEffect(() => {
    const view = new EditorView({ parent: host.current, state: EditorState.create({ doc: text, extensions: [
      EditorState.readOnly.of(true), EditorView.editable.of(false),
      EditorView.contentAttributes.of({ tabindex: '0', 'aria-label': `Read-only code: ${file}` }),
      lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(), theme,
      syntaxHighlighting(highlighting), language(file), search({ top: true }), keymap.of([...standardKeymap, ...searchKeymap]),
      EditorView.updateListener.of((update) => {
        if (!update.selectionSet && !update.docChanged) return;
        const { from, to } = update.state.selection.main;
        setSelection(from === to ? null : { file, from: update.state.doc.lineAt(from).number,
          to: update.state.doc.lineAt(Math.max(from, to - 1)).number, text: update.state.sliceDoc(from, to) });
      }),
    ] }) });
    reader.current = view;
    const release = preserveScroll(`code-position:${identity}`, view.scrollDOM, position,
      (position) => callbacks.current.remember(position));
    return () => {
      release(); reader.current = null; view.destroy();
    };
  }, [file]);
  useLayoutEffect(() => {
    const view = reader.current;
    if (!view.state.doc.eq(view.state.toText(text))) {
      const top = view.scrollDOM.scrollTop, left = view.scrollDOM.scrollLeft;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 } });
      view.scrollDOM.scrollTop = top; view.scrollDOM.scrollLeft = left;
      setSelection(null); setNotice('File updated from disk.');
    }
  }, [text]);
  useLayoutEffect(() => {
    if (!jump?.line) return;
    const view = reader.current, line = view.state.doc.line(Math.min(jump.line, view.state.doc.lines));
    view.dispatch({ selection: { anchor: line.from, head: line.to }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
    onJump();
  }, [jump]);
  const copy = async () => {
    try { await navigator.clipboard.writeText(selection?.text ?? text); setNotice('Copied.'); }
    catch { setNotice('Use your browser’s Copy command on the selected text.'); }
  };
  return html`<div class="code-document">
    <div class="code-tools"><span class="quiet">Read only${selection ? ` · Lines ${selection.from}–${selection.to}` : ''}</span><span class="spacer"></span>
      <button type="button" onClick=${() => openSearchPanel(reader.current)}>Find in file</button>
      <button type="button" onClick=${copy}>${selection ? 'Copy selection' : 'Copy file'}</button>
      ${onAsk && html`<button type="button" disabled=${!canAsk || !selection || selection.text.length > 20_000}
        title=${!canAsk ? 'Select a session in this worktree first.' : 'Add the selected code to the message draft.'}
        onClick=${() => { callbacks.current.onAsk(`Code from ${selection.file}:${selection.from}-${selection.to}\n\n${selection.text}`); setNotice('Added to the message draft. Review it before sending.'); }}>Ask agent</button>`}</div>
    <div class="code-reader" ref=${host}></div>
    <div class="code-status" role="status">${onAsk && selection?.text.length > 20_000 ? 'Select at most 20,000 characters to ask the agent.' : notice || (onAsk ? 'Select code to copy it or ask the agent.' : 'Select code to copy it.')}</div>
  </div>`;
}
