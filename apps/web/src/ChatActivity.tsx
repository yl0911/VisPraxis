import { useEffect, useState } from "react";
import type { ExecutorInfo, TaskAnalysisTurn } from "./App";

const PAGE_SIZE = 3;
const stages = ["独立提案", "交叉评审", "分工", "执行", "复核"];
const stageLabel = (stage: string) => stage === "独立提案" ? "提案" : stage === "交叉评审" ? "评审" : stage;
const clock = (value?: string, seconds = false) => value
  ? new Date(value).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: seconds ? "2-digit" : undefined })
  : "未记录";

function duration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

function summary(turn: TaskAnalysisTurn) {
  if (turn.delivery === "pending") return "进行中";
  if (turn.delivery === "failed") return turn.error || "未完成";
  const text = turn.reply.split("\n").map((line) => line.replace(/^[#>\s-]+|[*`]/g, "").trim())
    .find((line) => line.length > 0 && !line.startsWith("|"));
  return text || "已回复";
}

function Timeline({ turn, executors, open }: {
  turn: TaskAnalysisTurn; executors: ExecutorInfo[]; open: (stage?: string) => void;
}) {
  const [selected, setSelected] = useState<string>();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (turn.delivery !== "pending") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [turn.delivery]);
  const events = turn.meeting || [];
  const name = (id?: string) => executors.find((item) => item.id === id)?.name || id || "AI";
  const start = Date.parse(turn.started_at || "");
  const end = turn.finished_at ? Date.parse(turn.finished_at) : turn.delivery === "pending" ? now : NaN;
  const total = end - start;
  const visibleStages = stages.filter((stage) => events.some((event) => event.stage?.startsWith(stage)
    || stage === "执行" && event.stage?.startsWith("补位 ·")));
  const current = visibleStages.at(-1);
  const focus = selected || current;
  const votes = events.find((event) => event.stage === "决策")?.text?.match(/\d+\/\d+ 票通过/)?.[0];
  const pause = events.find((event) => event.stage === "待确认");
  const completed = events.filter((event) => !event.pending && !event.text?.startsWith("未完成 · ")
    && (event.stage === "执行" || event.stage?.startsWith("补位 ·"))).length;
  const assigned = events.filter((event) => event.stage === "执行" && event.pending).length;
  const spans = events.flatMap((event, index) => {
    if (!event.pending || !event.at) return [];
    const reply = events.slice(index + 1).find((item) => !item.pending && item.stage === event.stage && item.executor === event.executor);
    const from = Date.parse(event.at);
    const to = reply?.at ? Date.parse(reply.at) : end;
    if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
    const stage = event.stage?.startsWith("补位 ·") ? "执行" : event.stage;
    return [{ member: event.executor, from, to, stage, failed: reply?.text?.startsWith("未完成 · "), pending: !reply }];
  });
  const focused = spans.filter((span) => span.stage === focus);
  const last = focused.reduce<typeof spans[number] | undefined>((prev, span) => !prev || span.to > prev.to ? span : prev, undefined);
  const members = turn.participants || [turn.executor || ""];
  const status = turn.delivery === "failed" ? "未完成" : pause ? "待确认" : turn.delivery === "pending"
    ? `${stageLabel(current || "准备")}中` : turn.participants ? "已汇总" : "已回复";
  return <>
    <button className="activity-question" title={turn.input} onClick={() => open()}>{clock(turn.started_at)} · {turn.input}</button>
    <div className="activity-line"><strong>{Number.isFinite(total) ? duration(total) : "时间未记录"}</strong>
      <span>{status}{assigned > 0 && ` · ${completed}/${assigned} 交付`}</span></div>
    {votes && <div className="activity-note">{votes}</div>}
    {total > 0 && <div className="activity-line activity-clock"><time>{clock(turn.started_at, true)}</time>
      <time>{turn.finished_at ? clock(turn.finished_at, true) : "进行中"}</time></div>}
    {members.map((member) => {
      const row = spans.filter((span) => span.member === member);
      const latest = row.at(-1);
      const config = turn.member_settings?.[member];
      const label = config && [config.model, config.reasoning_effort].filter(Boolean).join(" / ");
      return <div key={member} className="activity-member">
        <div className="activity-line"><b title={label || undefined}>{name(member)}</b><span>{latest?.pending && turn.delivery === "pending" ? "进行中"
          : latest?.failed ? "未完成" : turn.participants ? row.length ? `${row.length} 次` : "—" : status}</span></div>
        {total > 0 && <div className="activity-track">
          {!turn.participants && <button aria-label="查看本轮消息" className="activity-span" data-member={member}
            style={{ left: 0, width: "100%" }} onClick={() => open()} />}
          {row.map((span, index) => <button key={index} className="activity-span" data-member={member}
            data-failed={span.failed} data-focus={span.stage === focus}
            aria-label={`${name(member)} · ${span.stage} · ${duration(span.to - span.from)}`}
            title={`${span.stage} · ${duration(span.to - span.from)}`}
            style={{ left: `${Math.max(0, (span.from - start) / total * 100)}%`, width: `${Math.max(0, (span.to - span.from) / total * 100)}%` }}
            onClick={() => { setSelected(span.stage); open(span.stage); }} />)}
        </div>}
      </div>;
    })}
    {visibleStages.length > 0 && <div className="activity-stages">
      {visibleStages.map((stage) => <button key={stage} aria-pressed={stage === focus}
        onClick={() => { setSelected(stage); open(stage); }}>{stageLabel(stage)}</button>)}
    </div>}
    {focus && <div className="activity-note">{stageLabel(focus)}
      {last && ` · ${duration(last.to - Math.min(...focused.map((span) => span.from)))}`}
      {last && !last.pending && focused.length > 1 && ` · ${name(last.member)} 最后返回`}
    </div>}
    {(pause || turn.delivery === "failed") && <p role="alert">{pause?.text || turn.error}</p>}
  </>;
}

export function ChatActivity({ turns, executors, jump }: {
  turns: TaskAnalysisTurn[]; executors: ExecutorInfo[]; jump: (index: number, stage?: string) => void;
}) {
  const [picked, setPicked] = useState<number>();
  const [page, setPage] = useState(0);
  const pages = Math.ceil(turns.length / PAGE_SIZE);
  const currentPage = Math.min(page, Math.max(0, pages - 1));
  const index = picked != null && picked < turns.length ? picked : turns.length - 1;
  const turn = turns[index];
  const newest = turns.length - 1 - currentPage * PAGE_SIZE;
  return <section className="chat-activity" aria-label="协作进度">
    <div className="activity-line"><b>协作进度</b>
      {index < turns.length - 1 && <button onClick={() => { setPicked(undefined); setPage(0); }}>回到最新</button>}
    </div>
    {turn ? <Timeline key={index} turn={turn} executors={executors} open={(stage) => jump(index, stage)} />
      : <span>发送消息后显示进度</span>}
    {turn && <div className="activity-tasks">
      <div className="activity-line"><b>任务 · {turns.length} 轮</b>
        {pages > 1 && <div className="activity-pages">
          <button disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>较新</button>
          <span>{currentPage + 1}/{pages}</span>
          <button disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>较早</button>
        </div>}
      </div>
      {turns.slice(Math.max(0, newest - PAGE_SIZE + 1), newest + 1).reverse().map((item, offset) => {
        const position = newest - offset;
        const result = summary(item);
        return <button key={position} className="activity-task" aria-pressed={index === position}
          title={`${item.input}\n${result}`} onClick={() => setPicked(position === turns.length - 1 ? undefined : position)}>
          <time>{clock(item.started_at)}</time>
          <span><b>{item.input}</b><small>{item.participants ? `${item.participants.length} 人协作` : item.executor} · {result}</small></span>
        </button>;
      })}
    </div>}
  </section>;
}
