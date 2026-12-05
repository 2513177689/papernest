import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export default function ReadingMarkdown({text, pageCount = 0, onPage}: {
  text: string;
  pageCount?: number;
  onPage?: (page: number) => void;
}) {
  const source = onPage
    ? text.replace(/(^|[^\\])\[第\s*(\d+)\s*页\](?!\()/g, (match, before, number) => {
        const page = Number(number);
        return page >= 1 && page <= pageCount ? before + '[第 ' + page + ' 页](#pdf-page-' + page + ')' : match;
      })
    : text;
  return <div className="reading-markdown"><Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
    img: () => null,
    a: ({href, children}) => {
      const page = href?.match(/^#pdf-page-(\d+)$/);
      if (page && onPage && Number(page[1]) <= pageCount && Number(page[1]) >= 1) {
        return <button type="button" className="citation" onClick={() => onPage(Number(page[1]))}>{children}</button>;
      }
      if (!href || !/^https?:\/\//i.test(href)) return <>{children}</>;
      return <a href={href} target="_blank" rel="noreferrer">{children}</a>;
    },
  }}>{source}</Markdown></div>;
}
