import { Node, textblockTypeInputRule } from '@tiptap/core';

/** The lazy KaTeX loader. The dynamic import makes KaTeX its own chunk, fetched only when a note contains math. */
export const loadKatex = (): Promise<typeof import('katex')> => import('katex');

/**
 * Render LaTeX to sanitized HTML. `trust: false` blocks `\href`, `\url`, `\includegraphics` and similar; unsupported input
 * renders as an error span instead of throwing; `strict: 'ignore'` keeps unknown commands quiet.
 */
export async function renderMathToHtml(latex: string, displayMode = true): Promise<string> {
  const katex = await loadKatex();
  return katex.default.renderToString(latex, { displayMode, throwOnError: false, trust: false, strict: 'ignore', output: 'htmlAndMathml' });
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    mathBlock: {
      /** Turn the current text block into a math block, or back into a paragraph when it already is one. */
      toggleMathBlock: () => ReturnType;
    };
  }
}

/**
 * Block math. The LaTeX source is the node's text content (so it is a passage and syncs like any text); the preview is
 * rendered lazily next to it. `toggleMathBlock` and the `$$ ` input rule are the editing entry points.
 */
export const MathBlock = Node.create({
  name: 'mathBlock',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,

  parseHTML() {
    // Priority beats the code block's generic `pre` rule.
    return [{ tag: 'pre[data-math-block]', preserveWhitespace: 'full', priority: 1000 }];
  },

  renderHTML() {
    return ['pre', { 'data-math-block': '' }, ['code', 0]];
  },

  addCommands() {
    return {
      toggleMathBlock:
        () =>
        ({ commands }) =>
          commands.toggleNode(this.name, 'paragraph'),
    };
  },

  addInputRules() {
    // `$$` and a space at the start of an empty text block opens a math block.
    return [textblockTypeInputRule({ find: /^\$\$\s$/, type: this.type })];
  },

  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement('div');
      dom.setAttribute('data-math-block', '');
      const preview = document.createElement('div');
      preview.contentEditable = 'false';
      const source = document.createElement('pre');
      const contentDOM = document.createElement('code');
      source.appendChild(contentDOM);
      dom.append(preview, source);
      let latest = node.textContent;
      const render = (latex: string): void => {
        latest = latex;
        void renderMathToHtml(latex).then(html => {
          if (latest === latex) preview.innerHTML = html;
        });
      };
      render(latest);
      return {
        dom,
        contentDOM,
        // The async preview writes into `dom`; without this ProseMirror reads that mutation as a change, redraws the node view, and the redraw renders again, forever.
        ignoreMutation: mutation => mutation.type !== 'selection' && !contentDOM.contains(mutation.target),
        update: updated => {
          if (updated.type !== node.type) return false;
          if (updated.textContent !== latest) render(updated.textContent);
          return true;
        },
      };
    };
  },
});
