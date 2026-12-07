import { parseMarkdownBlocks, tokenizeInline } from "./markdown-parse.ts";

function renderInline(text: string) {
  return tokenizeInline(text).map((tok, i) => {
    if (tok.kind === "code") return <code key={i}>{tok.text}</code>;
    if (tok.kind === "bold") return <strong key={i}>{tok.text}</strong>;
    if (tok.kind === "italic") return <em key={i}>{tok.text}</em>;
    if (tok.kind === "link") return <a key={i} href={tok.href} rel="noopener noreferrer" target="_blank">{tok.label}</a>;
    return <span key={i}>{tok.text}</span>;
  });
}

export function SafeMarkdown({ text }: { text: string }) {
  const blocks = parseMarkdownBlocks(text);
  return (
    <div class="context markdown">
      {blocks.map((b, idx) => {
        if (b.kind === "code") return <pre key={idx}><code>{b.text}</code></pre>;
        if (b.kind === "heading") return b.level === 1 ? <h3 key={idx}>{renderInline(b.text)}</h3> : <h4 key={idx}>{renderInline(b.text)}</h4>;
        if (b.kind === "ul") return <ul key={idx}>{b.items.map((item, j) => <li key={j}>{renderInline(item)}</li>)}</ul>;
        if (b.kind === "ol") return <ol key={idx}>{b.items.map((item, j) => <li key={j}>{renderInline(item)}</li>)}</ol>;
        return (
          <p key={idx}>
            {b.lines.map((line, j) => (
              <span key={j}>{j > 0 ? <br /> : null}{renderInline(line)}</span>
            ))}
          </p>
        );
      })}
    </div>
  );
}
