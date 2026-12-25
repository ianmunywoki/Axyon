import { Fragment } from 'react';
import '@/app/desk-knowledge.css';
import { articleBlocks, type Inline } from '@/lib/article';

const inline = (parts: Inline[]): React.ReactNode[] => parts.map((p, i) => {
  switch (p.kind) {
    case 'strong': return <strong key={i}>{inline(p.parts)}</strong>;
    case 'em': return <em key={i}>{inline(p.parts)}</em>;
    case 'code': return <code key={i}>{p.text}</code>;
    case 'link': return (
      // The words keep their direction to themselves, so they can't move the site after them.
      <Fragment key={i}>
        <a href={p.href} title={p.href} target="_blank" rel="noopener noreferrer nofollow"><bdi>{p.text}</bdi></a>
        {p.site && <bdi className="article-site">{` (${p.site})`}</bdi>}
      </Fragment>
    );
    default: return <Fragment key={i}>{p.text}</Fragment>;
  }
});

/** An article's text as page elements. React escapes every piece; nothing is ever put in as HTML. */
export function ArticleText({ text }: { text: string }) {
  return (
    <div className="article-text">
      {articleBlocks(text).map((b, i) => {
        switch (b.kind) {
          case 'heading': return b.level === 2 ? <h2 key={i}>{inline(b.parts)}</h2> : <h3 key={i}>{inline(b.parts)}</h3>;
          case 'list': return b.ordered
            ? <ol key={i} start={b.start}>{b.items.map((x, j) => <li key={j}>{inline(x)}</li>)}</ol>
            : <ul key={i}>{b.items.map((x, j) => <li key={j}>{inline(x)}</li>)}</ul>;
          case 'code': return <pre key={i} tabIndex={0}><code>{b.text}</code></pre>;
          default: return <p key={i}>{inline(b.parts)}</p>;
        }
      })}
    </div>
  );
}
