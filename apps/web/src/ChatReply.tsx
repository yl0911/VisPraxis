import { lazy, Suspense } from "react";

const ChatMarkdown = lazy(() => import("./ChatMarkdown"));

export function ChatReply({ text }: { text: string }) {
  return <Suspense fallback={<div className="chat-markdown"><p>{text}</p></div>}>
    <ChatMarkdown text={text} />
  </Suspense>;
}
