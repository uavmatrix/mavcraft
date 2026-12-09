// A small Markdown renderer for applet descriptions: headings, paragraphs,
// lists, code blocks, tables, inline code, bold, italics and links. It builds
// React elements (never raw HTML), and links open in the system browser.
import { parseMarkdown, parseInline, type MdBlock, type MdInline } from "../lib/markdown";
import { openExternal } from "../lib/help";

function inline(nodes: MdInline[]): React.ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case "text":
        return n.v;
      case "code":
        return (
          <code key={i} className="num text-[11.5px] px-1 rounded-sm bg-raised text-fg">
            {n.v}
          </code>
        );
      case "strong":
        return (
          <strong key={i} className="font-semibold text-fg">
            {inline(n.c)}
          </strong>
        );
      case "em":
        return <em key={i}>{inline(n.c)}</em>;
      case "link":
        return (
          <a
            key={i}
            href={n.href}
            className="text-primary hover:underline"
            onClick={(e) => {
              e.preventDefault();
              if (/^https:\/\//.test(n.href)) void openExternal(n.href);
            }}
          >
            {inline(n.c)}
          </a>
        );
    }
  });
}

function block(b: MdBlock, i: number): React.ReactNode {
  switch (b.t) {
    case "h": {
      const cls = b.level <= 1 ? "text-[15px] font-semibold text-fg pt-1" : b.level === 2 ? "text-[13px] font-semibold text-fg pt-2" : "text-[12px] font-semibold text-fg pt-1";
      return (
        <h3 key={i} className={cls}>
          {inline(parseInline(b.text))}
        </h3>
      );
    }
    case "p":
      return <p key={i}>{inline(parseInline(b.text))}</p>;
    case "list": {
      const Tag = b.ordered ? "ol" : "ul";
      return (
        <Tag key={i} className={`${b.ordered ? "list-decimal" : "list-disc"} ps-5 space-y-0.5 marker:text-dim`}>
          {b.items.map((it, j) => (
            <li key={j}>{inline(parseInline(it))}</li>
          ))}
        </Tag>
      );
    }
    case "code":
      return (
        <pre key={i} className="num text-[11.5px] leading-[17px] bg-panel border border-line rounded px-3 py-2 overflow-x-auto whitespace-pre">
          {b.text}
        </pre>
      );
    case "table":
      return (
        <div key={i} className="overflow-x-auto">
          <table className="w-full text-[11.5px]">
            <thead>
              <tr className="text-start text-dim border-b border-line">
                {b.head.map((h, j) => (
                  <th key={j} className="font-normal py-1 pe-4">
                    {inline(parseInline(h))}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r, j) => (
                <tr key={j} className="border-b border-line/60">
                  {r.map((c, k) => (
                    <td key={k} className="py-1 pe-4 align-top">
                      {inline(parseInline(c))}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

export function Markdown({ text, skipTitle }: { text: string; skipTitle?: boolean }) {
  let blocks = parseMarkdown(text);
  if (skipTitle && blocks[0]?.t === "h") blocks = blocks.slice(1);
  return <div className="text-[12.5px] leading-relaxed text-fg/90 space-y-2.5">{blocks.map(block)}</div>;
}
