import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

type MdNode = {type: string; value?: string; children?: MdNode[]};

/**
 * 中文加粗补丁：CommonMark 的规则里，结尾的 ** 前面是标点、后面紧跟文字时不算加粗，
 * 所以模型常写的“**一句话总结：**这篇论文……”会原样露出星号。
 * 解析完以后，把文本节点里还剩下的成对 **…** 换成加粗节点（代码块、行内代码不处理）。
 */
function remarkCjkStrong() {
  const pattern = /\*\*([^*\n]+?)\*\*/g;
  function split(value: string): MdNode[] {
    const out: MdNode[] = [];
    let last = 0;
    for (const match of value.matchAll(pattern)) {
      const at = match.index ?? 0;
      if (at > last) out.push({type: 'text', value: value.slice(last, at)});
      out.push({type: 'strong', children: [{type: 'text', value: match[1]}]});
      last = at + match[0].length;
    }
    if (last < value.length) out.push({type: 'text', value: value.slice(last)});
    return out;
  }
  function walk(node: MdNode) {
    if (!node.children) return;
    node.children = node.children.flatMap(child => {
      if (child.type === 'text' && child.value?.includes('**')) return split(child.value);
      if (child.type !== 'code' && child.type !== 'inlineCode') walk(child);
      return [child];
    });
  }
  return (tree: MdNode) => walk(tree);
}

export default function ReadingMarkdown({text, pageCount = 0, onPage, className = ''}: {
  text: string;
  pageCount?: number;
  onPage?: (page: number) => void;
  className?: string;
}) {
  const source = onPage
    ? text.replace(/(^|[^\\])\[第\s*(\d+)\s*页\](?!\()/g, (match, before, number) => {
        const page = Number(number);
        return page >= 1 && page <= pageCount ? before + '[第 ' + page + ' 页](#pdf-page-' + page + ')' : match;
      })
    : text;
  return <div className={'reading-markdown' + (className ? ' ' + className : '')}><Markdown skipHtml remarkPlugins={[remarkGfm, remarkCjkStrong]} components={{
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
