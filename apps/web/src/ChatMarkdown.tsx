import { memo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const components: Components = {
  a: ({ href, children }) => href ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>,
  img: ({ alt }) => alt ? <span>{alt}</span> : null,
  table: ({ children }) => <div className="chat-markdown-table" tabIndex={0}><table>{children}</table></div>,
};
const plugins = [remarkGfm];

export default memo(function ChatMarkdown({ text }: { text: string }) {
  return <div className="chat-markdown">
    <Markdown remarkPlugins={plugins} components={components} skipHtml>{text}</Markdown>
  </div>;
});
