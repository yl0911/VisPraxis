import { useEffect, useMemo, useRef, useState } from "react";
import type { ExecutionInfo, ExecutionResultInfo } from "./App";
import { ChatReply } from "./ChatReply";

type LogEntry = { kind: "进度" | "命令" | "文件" | "异常" | "输出"; text: string; output?: string; exit?: number };
interface RunEvent {
  type?: string;
  text?: string;
  result?: string;
  tool?: string;
  input?: unknown;
  status?: string;
  is_error?: boolean;
  error?: { message?: string };
  item?: {
    id?: string;
    type?: string;
    text?: string;
    content?: string;
    command?: string;
    aggregated_output?: string;
    exit_code?: number;
    changes?: { kind: string; path: string }[];
  };
  message?: string | { content?: { type: string; text?: string; name?: string; input?: { command?: string }; is_error?: boolean; content?: unknown }[] };
}

function runEntries(events: unknown[], conclusion: string) {
  const entries: LogEntry[] = [];
  const commands = new Map<string, number>();
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const data = event as RunEvent;
    const item = data.item;
    const type = data.type;
    if (item?.type === "command_execution") {
      const exit = typeof item.exit_code === "number" ? item.exit_code : undefined;
      const entry: LogEntry = {
        kind: exit ? "异常" : "命令", text: item.command || "执行命令", output: item.aggregated_output, exit,
      };
      const index = item.id ? commands.get(item.id) : undefined;
      if (index !== undefined) entries[index] = entry;
      else {
        if (item.id) commands.set(item.id, entries.length);
        entries.push(entry);
      }
    } else if (item?.type === "file_change" && type === "item.completed") {
      const changes = Array.isArray(item.changes) ? item.changes.map((change) => {
        const action = { add: "新增", update: "修改", delete: "删除" }[change.kind] || change.kind;
        return `${action} ${change.path}`;
      }).join("\n") : "";
      if (changes) entries.push({ kind: "文件", text: changes });
    } else if (type === "tool_call") {
      entries.push({ kind: "命令", text: data.tool || "工具调用", output: JSON.stringify(data.input) });
    } else if (type === "tool_result") {
      entries.push({ kind: data.status === "error" ? "异常" : "输出", text: data.result || "工具已返回" });
    } else if (type === "text" && data.text) {
      entries.push({ kind: "进度", text: data.text });
    } else if (type === "error" || type === "turn.failed" || data.is_error) {
      entries.push({ kind: "异常", text: data.error?.message || (typeof data.message === "string" ? data.message : data.result) || "执行失败" });
    } else if (type === "output") {
      if (data.text) entries.push({ kind: "输出", text: String(data.text) });
    } else {
      const message = data.result || (item && ["agent_message", "assistant_message"].includes(item.type || "") && (item.text || item.content));
      if (message) entries.push({ kind: "进度", text: String(message) });
      if (typeof data.message === "object" && Array.isArray(data.message?.content)) {
        for (const block of data.message.content) {
          if (block.type === "text" && block.text) entries.push({ kind: "进度", text: block.text });
          if (block.type === "tool_use") entries.push({ kind: "命令", text: block.input?.command || block.name || "调用工具" });
          if (block.type === "tool_result") entries.push({ kind: block.is_error ? "异常" : "输出", text: typeof block.content === "string" ? block.content : JSON.stringify(block.content) });
        }
      }
    }
  }
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if ((entry.kind === "进度" || entry.kind === "输出") && entry.text.trim() === conclusion.trim()) {
      entries.splice(index, 1);
      break;
    }
  }
  return entries;
}

export function RunLog({ events, active, conclusion }: { events: unknown[]; active: boolean; conclusion: string }) {
  const entries = useMemo(() => runEntries(events, conclusion), [events, conclusion]);
  const [filter, setFilter] = useState("全部");
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (active && follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [active, entries, filter]);
  if (!entries.length && !active) return null;
  const currentFilter = entries.some((entry) => entry.kind === filter) ? filter : "全部";
  const visible = entries.filter((entry) => currentFilter === "全部" || entry.kind === currentFilter);
  return <details className="run-section run-log" open={active}>
    <summary>执行过程 · {entries.length} 条{events.length >= 1000 && "（最近 1,000 个事件）"}</summary>
    <div className="run-controls">
      {["全部", "进度", "命令", "文件", "异常", "输出"].map((kind) => {
        const count = kind === "全部" ? entries.length : entries.filter((entry) => entry.kind === kind).length;
        return count > 0 && <button key={kind} className="btn" aria-pressed={currentFilter === kind} onClick={() => setFilter(kind)}>{kind} {count}</button>;
      })}
    </div>
    <div className="run-log-list" ref={log} onScroll={(event) => {
      const box = event.currentTarget;
      follow.current = box.scrollHeight - box.scrollTop - box.clientHeight < 32;
    }}>
      {visible.map((entry, index) => <div key={index} className="run-log-entry">
        <b data-kind={entry.kind}>{entry.kind}{entry.exit != null ? ` · 退出码 ${entry.exit}` : ""}</b>
        {entry.kind === "进度" ? <ChatReply text={entry.text} /> : <pre>{entry.text}</pre>}
        {entry.output && <details open={!!entry.exit}><summary>命令输出</summary><pre>{entry.output}</pre></details>}
      </div>)}
      {!visible.length && <p>{active ? "等待执行输出…" : "没有匹配的记录"}</p>}
    </div>
  </details>;
}

export function RunChanges({ result, onReview }: {
  result: ExecutionResultInfo;
  onReview: (path: string, status: "pending" | "approved" | "rejected") => void;
}) {
  const files = result.changed_by_execution ?? result.newly_changed_files ?? [];
  const changes = result.change_details ?? [];
  if (!files.length && !changes.length && !result.diff_patch) return null;
  const approved = changes.filter((file) => result.file_reviews?.[file.path]?.status === "approved").length;
  const rejected = changes.filter((file) => result.file_reviews?.[file.path]?.status === "rejected").length;
  return <details className="run-section">
    <summary>文件改动 · {changes.length || files.length} 个{changes.length > 0 && ` · 待审 ${changes.length - approved - rejected} · 通过 ${approved} · 拒绝 ${rejected}`}</summary>
    {changes.length ? changes.map((file) => {
      const review = result.file_reviews?.[file.path]?.status || "pending";
      return <div className="run-file" key={file.path}>
        <div><b>{file.kind === "created" ? "新增" : file.kind === "deleted" ? "删除" : "修改"}</b> <code>{file.path}</code></div>
        <div className="run-controls">
          <small>{file.before_hash?.slice(0, 8) || "—"} → {file.after_hash?.slice(0, 8) || "—"}</small>
          {(["pending", "approved", "rejected"] as const).map((status) =>
            <button className="btn" key={status} aria-pressed={review === status} onClick={() => onReview(file.path, status)}>
              {{ pending: "待审", approved: "通过", rejected: "拒绝" }[status]}
            </button>)}
        </div>
      </div>;
    }) : files.map((path) => <p key={path}><code>{path}</code></p>)}
    {result.diff_patch && <details>
      <summary>查看代码差异 · {result.diff_patch_file_count || 0} 个文件{result.diff_patch_truncated && " · 已截断"}</summary>
      <p>Git 工作区差异可能包含运行前的改动。</p>
      <pre>{result.diff_patch}</pre>
    </details>}
  </details>;
}

export function RunSnapshot({ execution }: { execution: ExecutionInfo }) {
  const { strategy, dispatch_snapshot: snapshot, resources, workflow, strategy_candidate: candidate } = execution.context ?? {};
  return <details className="run-section">
    <summary>任务配置与执行快照</summary>
    <dl className="run-config">
      <dt>工作目录</dt><dd>{execution.workspace}</dd>
      {strategy && <><dt>关联方案</dt><dd>{strategy.path?.join(" / ") || strategy.name}{strategy.version && ` · ${strategy.version}`}</dd></>}
      {candidate && <><dt>方案候选</dt><dd>{candidate.reason}</dd></>}
      {snapshot && <><dt>Git 提交</dt><dd>{snapshot.git_revision || "未记录"}</dd></>}
      {snapshot?.datasets?.map((dataset) => <div key={dataset.root + dataset.digest}>
        <dt>数据集</dt><dd>{dataset.name} · {dataset.group_count} 组 · <code title={dataset.digest}>{dataset.digest.slice(0, 12)}</code></dd>
      </div>)}
      {!!resources?.length && <><dt>配置资源</dt><dd>{resources.map((resource) => <div key={resource.id}>{resource.name} {resource.dataset_version?.version}</div>)}</dd></>}
      {workflow && <>
        <dt>执行步骤</dt><dd><ol>{workflow.steps.map((step, index) => <li key={index}>{step}</li>)}</ol></dd>
        <dt>验收条件</dt><dd>{workflow.acceptance}</dd>
        <dt>转人工</dt><dd>{workflow.handoff}</dd>
        {workflow.metric && <><dt>指标规则</dt><dd>{workflow.metric.file} · {workflow.metric.key} {workflow.metric.operator} {workflow.metric.threshold}</dd></>}
      </>}
    </dl>
    <details><summary>完整执行提示词</summary><pre>{execution.prompt}</pre></details>
  </details>;
}
