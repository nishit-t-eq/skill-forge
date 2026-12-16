import Markdown from 'react-markdown';

/** Markdown as safe content: raw HTML is never rendered, images are left out, links open in a new tab. */
export function MarkdownView({ text }: { text: string }) {
  return (
    <article className="space-y-3 text-base text-fg">
      <Markdown
        disallowedElements={['img']}
        unwrapDisallowed
        components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" /> }}
      >
        {text}
      </Markdown>
    </article>
  );
}
