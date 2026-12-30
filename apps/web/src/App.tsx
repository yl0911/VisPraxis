import { CapabilityCard, CapabilityDialog, CapabilityFields, capabilityTypeClass, categoryTagStyle, nameField, notesField } from "./CapabilityUI";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChatReply } from "./ChatReply";
import { ChatActivity } from "./ChatActivity";
import { RunLog, RunChanges, RunSnapshot } from "./RunRecord";
import { MonitorCenter, MonitorEditor, MonitorCondition, MonitorStatus, ObservationText, ReportSelector, useMonitors, type Monitor, type Observation, type MonitorTrigger, type MonitorCheck, type TriggerForm } from "./Monitors";
import { WebhookEditor, type WebhookConfig } from "./Webhook";
import { RedisImageEditor, type RedisImageConfig } from "./RedisImages";
import {
  Activity,
  Archive,
  ArrowRight,
  BarChart3,
  Box,
  Boxes,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Cloud,
  Database,
  Download,
  Eraser,
  Eye,
  FileCheck2,
  FileInput,
  Folder,
  FolderTree,
  GitBranch,
  Grid2X2,
  HardDrive,
  ImageIcon,
  Import,
  LayoutDashboard,
  Link,
  List,
  LockKeyhole,
  MonitorCog,
  PackageCheck,
  Pencil,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Scissors,
  Search,
  Send,
  Server,
  Settings,
  SlidersHorizontal,
  TableProperties,
  Terminal,
  TestTube2,
  Trash2,
  WandSparkles,
  Sparkles,
  Workflow,
  X,
  XCircle,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type {
  DashboardSummary,
  DataSource,
  ImageRecord,
  PredictionStatus,
} from "@vispraxis/contracts";

interface Payload {
  summary: DashboardSummary;
  sources: DataSource[];
  images: ImageRecord[];
}
export interface ExecutorInfo {
  id: string;
  name: string;
  description: string;
  available: boolean;
  executable?: string | null;
  supports_parallel: boolean;
}
interface CliChatEvent {
  kind: string;
  at?: string;
  executor?: string;
  stage?: string;
  pending?: boolean;
  isolated?: boolean;
  text?: string;
  output?: string;
  exit_code?: number;
  truncated?: boolean;
}

async function readChatResponse(response: Response, onEvent: (event: CliChatEvent) => void) {
  if (!response.headers.get("content-type")?.includes("application/x-ndjson") || !response.body) {
    return response.json();
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("CLI 连接中断，未收到执行结论");
      buffer += value;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const event = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (event.kind === "result") return event.payload;
        if (event.kind === "error") throw new Error(event.text);
        if (event.kind !== "heartbeat") onEvent(event);
        newline = buffer.indexOf("\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export interface TaskAnalysisTurn {
  started_at?: string;
  finished_at?: string;
  member_settings?: Record<string, { model?: string; reasoning_effort?: string }>;
  participants?: string[];
  meeting?: CliChatEvent[];
  observation?: Observation;
  events?: CliChatEvent[];
  delivery?: "pending" | "failed";
  error?: string;
  executor?: string;
  resumed?: boolean;
  handoff_count?: number;
  input: string;
  reply: string;
}

function MeetingHistory({ turn, executors }: { turn: TaskAnalysisTurn; executors: ExecutorInfo[] }) {
  const entries = turn.meeting || [];
  return <div className="meeting-history">
    {entries.map((entry, index) => {
      const name = executors.find((item) => item.id === entry.executor)?.name || entry.executor;
      if (entry.pending && entries.slice(index + 1).some((next) => next.stage === entry.stage && next.executor === entry.executor)) return null;
      if (entry.pending) return <small key={index}>{name} · {entry.stage} · {turn.delivery === "failed" ? "已中断" : "进行中"}</small>;
      if (entry.stage === "复核" && entry.text === turn.reply) return null;
      const failed = entry.text?.startsWith("未完成 · ");
      const show = turn.delivery === "pending" || failed || ["决策", "合并", "待确认", "任务转交", "补位完成", "阶段统计"].includes(entry.stage || "");
      return <details key={index} data-stage={entry.stage} open={show}>
        <summary>{entry.stage}{name && ` · ${name}`}{failed && " · 未完成"}</summary>
        <ChatReply text={entry.text || ""} />
      </details>;
    })}
  </div>;
}

function ChatExecutionEvents({ turn }: { turn: TaskAnalysisTurn }) {
  const reply = turn.reply.trim();
  const events = (turn.events ?? []).filter((event) => {
    if (event.kind === "delta") return false;
    if (turn.delivery || event.kind !== "message" || !event.text) return true;
    return event.text.trim() !== reply && !(event.truncated && reply.startsWith(event.text));
  });
  if (!events.length) return null;

  return <details className="chat-codex-events" open={turn.delivery === "pending"}>
    <summary>执行过程 · {events.length}</summary>
    {events.map((event, index) => <div className="chat-codex-event" key={index}>
      {event.kind === "message" ? <ChatReply text={event.text ?? ""} /> : <>
        <small>{event.kind === "command_started" ? "运行命令" : event.kind === "command_finished" ? `命令结束 · 退出码 ${event.exit_code ?? "—"}` : event.text}</small>
        {event.kind.startsWith("command_") && event.text && <pre><code>{event.text}</code></pre>}
        {event.output && <pre>{event.output}</pre>}
      </>}
    </div>)}
  </details>;
}

interface StrategyPromptProposal {
  turnIndex?: number;
  strategy_id: string;
  version: string;
  before: string;
  prompt: string;
  reason: string;
}

interface WorkflowProposal {
  turnIndex?: number;
  missing?: string[];
  goal: string;
  steps: string[];
  acceptance: string;
  handoff: string;
  reusablePrompt: string;
}

interface StoredTaskChat {
  turns: TaskAnalysisTurn[];
  proposal?: WorkflowProposal;
  strategyProposal?: StrategyPromptProposal;
  branchId?: string;
}

interface NativeSession {
  id: string;
  executor: string;
  branchId?: string | null;
}

const cardFields = {
  goal: "任务目标", steps: "执行步骤", acceptance: "验收条件", handoff: "转人工条件", reusablePrompt: "标准提示词",
} as const;
type CardField = keyof typeof cardFields;

function SolutionPromptDiff({ before, prompt }: StrategyPromptProposal) {
  const previous = before.split("\n");
  const next = prompt.split("\n");
  let start = 0;
  while (start < previous.length && previous[start] === next[start]) start++;
  let tail = 0;
  while (tail < Math.min(previous.length, next.length) - start && previous.at(-tail - 1) === next.at(-tail - 1)) tail++;
  const render = (lines: string[], kind: "before" | "after") => <pre>
    {lines.slice(0, start).join("\n")}{start > 0 && "\n"}
    <mark className={kind}>{lines.slice(start, lines.length - tail).join("\n")}</mark>
    {tail > 0 && "\n"}{tail > 0 && lines.slice(-tail).join("\n")}
  </pre>;
  return <>
    <p>原文</p>{render(previous, "before")}
    <p>候选内容</p>{render(next, "after")}
  </>;
}

function TaskProposalPreview({ current, proposal, busy, canRun, onApply }: {
  current: WorkflowProposal;
  proposal: WorkflowProposal;
  busy: boolean;
  canRun: boolean;
  onApply: (card: WorkflowProposal, run: boolean) => void;
}) {
  const [excluded, setExcluded] = useState<CardField[]>([]);
  const changed = (Object.keys(cardFields) as CardField[]).filter((field) => String(current[field]) !== String(proposal[field]));
  const selected = changed.filter((field) => !excluded.includes(field));
  const card = { ...current };
  for (const field of selected) Object.assign(card, { [field]: proposal[field] });
  const display = (value: string | string[]) => Array.isArray(value) ? value.join("\n") : value;
  const complete = card.goal.trim() && card.steps.length && card.acceptance.trim() && card.handoff.trim();
  return <div className="task-chat-proposal">
    <b>任务卡建议 · {changed.length ? `${changed.length} 项变更` : "与当前任务卡一致"}</b>
    {proposal.missing?.length ? <p>待补充：{proposal.missing.join("、")}</p> : null}
    {changed.map((field) => <details key={field} open={field === "goal"}>
      <summary>
        <label><input type="checkbox" checked={!excluded.includes(field)} onChange={(event) =>
          setExcluded(event.target.checked ? excluded.filter((item) => item !== field) : [...excluded, field])
        } />{cardFields[field]}</label>
      </summary>
      {display(current[field]) && <pre>{`原值\n${display(current[field])}`}</pre>}
      <pre>{`建议\n${display(proposal[field])}`}</pre>
    </details>)}
    <div className="chat-task-actions">
      <button type="button" className="btn" disabled={busy || !selected.length || !card.goal.trim()} onClick={() => onApply(card, false)}>保存所选到任务卡</button>
      {canRun && <button type="button" className="btn primary" disabled={busy || !complete || !!proposal.missing?.length}
        onClick={() => onApply(card, true)}>按当前权限执行</button>}
    </div>
  </div>;
}

function readTaskChat(key: string): StoredTaskChat | undefined {
  try {
    const stored = window.localStorage.getItem(key);
    if (!stored) return;
    const chat = JSON.parse(stored);
    if (Array.isArray(chat?.turns)) return chat;
  } catch {
    return undefined;
  }
}

function storeTaskChat(key: string, chat: StoredTaskChat) {
  try {
    window.localStorage.setItem(key, JSON.stringify(chat));
  } catch {
    // Keep the in-memory conversation available if local storage is unavailable.
  }
}

export interface ExecutionInfo {
  started_at?: string | null;
  finished_at?: string | null;
  id: string;
  title: string;
  prompt: string;
  executor_id: string;
  workspace: string;
  handoff_reason?: string;
  status: "draft" | "queued" | "starting" | "running" | "stopping" | "completed" | "failed" | "cancelled" | "interrupted";
  created_at: string;
  error?: string | null;
  permission_mode: "read_only" | "workspace_write";
  project_id?: string | null;
  parent_execution_id?: string | null;
  run_session_id?: string | null;
  run_resumed?: boolean;
  decision_status?: "pending" | "accepted" | "rejected";
  decision_note?: string;
  decided_at?: string | null;
  is_baseline?: boolean | number;
  context?: { monitor_check?: MonitorCheck; strategy_candidate?: StrategyPromptProposal; candidate_result?: { published: boolean; detail: string; version?: string }; reusable_prompt?: string; analysis_turns?: TaskAnalysisTurn[]; metric_result?: { passed: boolean; detail: string; value?: number }; dispatch_snapshot?: { queued_at: string; datasets?: { name: string; root: string; group_count: number; digest: string }[]; git_revision: string | null; git_status: string; executor_path: string | null }; workflow?: { monitor_trigger?: MonitorTrigger; steps: string[]; acceptance: string; handoff: string; metric?: { file: string; key: string; operator: ">=" | "<="; threshold: number } }; resources?: ContextOption[]; strategy?: { id: string; name: string; version?: string; prompt?: string; kind?: "main" | "child" | "special"; parent_id?: string | null; main_id?: string; main_name?: string; path?: string[]; learning_count?: number }; trigger?: { source: string; label: string }; optimization?: { mode: "diagnose" | "optimize" | "extend" | "validate"; request: string; contract_version: number }; authorization?: { mode: "supervised" | "autonomous"; allow_strategy_updates?: boolean; allow_capability_generation?: boolean } };
}
type WorkspaceFocus = { projectId: string; executionId: string; revision: number; panel?: "chat" | "run" };

const executionStatusLabels: Record<ExecutionInfo["status"], string> = {
  draft: "草稿", queued: "排队中", starting: "启动中", running: "运行中", stopping: "正在停止",
  completed: "已完成", failed: "执行失败", cancelled: "已取消", interrupted: "已中断",
};

interface ProjectInfo {
  id: string;
  name: string;
  path: string;
  git_branch?: string | null;
  created_at: string;
  context?: { resources?: ContextOption[] };
}
interface ProjectSelection {
  projects: ProjectInfo[];
  activeProjectId: string;
  projectStatus: "loading" | "ready" | "error";
  onSelectProject: (id: string) => void;
}
interface StrategyInfo {
  id: string;
  project_id: string;
  name: string;
  summary: string;
  prompt: string;
  executor_id: string;
  permission_mode: "read_only" | "workspace_write";
  context: { resources?: ContextOption[]; partition_origin?: PartitionOrigin; business_sources?: Partial<SolutionSources>; solution_key?: string };
  source_execution_id?: string | null;
  parent_strategy_id?: string | null;
  strategy_kind: "main" | "child" | "special";
  method_summary: string;
  outputs: string[];
  learnings?: { execution_id: string; created_at: string; problem: string; evidence: string[]; action: string; validation: string; conclusion: string }[];
  created_at: string;
  updated_at: string;
}
interface ContextOption {
  id: string;
  kind: "source" | "dataset" | "capability";
  name: string;
  summary: string;
  count?: number;
  path?: string;
  type?: string;
  invocation?: string;
  runtime?: string;
  entrypoints?: string[];
  source_location?: string;
  branches?: string[];
  dataset_version?: { category: string; branch: string; version: string };
}
export interface ExecutionResultInfo {
  execution_id: string;
  status: string;
  exit_code?: number | null;
  final_message: string;
  event_count: number;
  changed_files: string[];
  newly_changed_files: string[];
  changed_by_execution?: string[];
  change_details?: { path: string; kind: "created" | "modified" | "deleted"; before_hash?: string | null; after_hash?: string | null }[];
  diff_patch?: string;
  diff_patch_truncated?: boolean;
  diff_patch_file_count?: number;
  file_reviews?: Record<string, { status: "approved" | "rejected"; reviewed_at: string }>;
  diff_stat: string;
  error?: string | null;
  decision_record?: {
    problem: string;
    evidence: string[];
    action: string;
    validation: string;
    conclusion: string;
  };
}
interface ExecutionLineageItem {
  id: string;
  title: string;
  status: string;
  created_at: string;
  executor_id: string;
  permission_mode: string;
  resource_count: number;
  exit_code?: number | null;
  changed_count: number;
  is_current: boolean;
  decision_status: "pending" | "accepted" | "rejected";
  is_baseline: boolean;
}
interface ExecutionFamily {
  id: string;
  title: string;
  version_count: number;
  version_ids: string[];
  latest_id: string;
  latest_status: ExecutionInfo["status"];
  baseline_id?: string | null;
  baseline_version?: number | null;
  running_count: number;
  executor_id: string;
  permission_mode: string;
}
interface ExecutionComparison {
  current_id: string;
  parent_id: string;
  prompt_changed: boolean;
  executor_changed: boolean;
  permission_changed: boolean;
  resources_added: ContextOption[];
  resources_removed: ContextOption[];
  parent: { status: string; exit_code?: number | null; changed_count: number; event_count: number; final_message: string };
  current: { status: string; exit_code?: number | null; changed_count: number; event_count: number; final_message: string };
}
export interface ExecutionPreflight {
  execution_id: string;
  ready: boolean;
  checks: { id: string; label: string; ok: boolean; detail: string }[];
  warnings: string[];
  missing_resources: { id: string; name: string; path: string }[];
  git_status: string;
}

type View = "overview" | "preprocess" | "solutions" | "models" | "postprocess";
const taskNames = {
  localization: "检测",
  segmentation: "切割",
  matching: "分类",
  analysis: "分析",
};
const nav = [
  ["overview", "本机工作台", LayoutDashboard],
  ["preprocess", "数据中心", ImageIcon],
  ["models", "能力中心", Boxes],
  ["solutions", "解决方案", Workflow],
] as const;
const subNav: Record<View, string[]> = {
  overview: ["工作台"],
  preprocess: ["数据管理", "数据源", "数据同步", "数据集", "标注/编辑"],
  solutions: ["解决方案"],
  models: ["能力资产", "接入与生成", "监控服务", "使用记录"],
  postprocess: ["结果资产", "人工复核", "收纳规则", "导出任务"],
};
const defaultDataPage = subNav.preprocess.indexOf("数据源");
const viewDescriptions: Record<View, string> = {
  overview: "本地项目数据与能力的一体化工作区",
  preprocess: "数据来源、标准化信息与处理资产",
  solutions: "复用项目开发方案与查看实际运行",
  models: "全局可调用的模型、算法、脚本、工具与服务资产",
  postprocess: "处理结果、复核与导出任务",
};
const solutions = [
  [
    "产线 B 表面缺陷检测",
    "检测",
    "v2.4.1",
    "YOLOv11-seg",
    "生产图像归档",
    "98.2%",
    "运行中",
  ],
  [
    "零件边界精细切割",
    "切割",
    "v1.8.3",
    "SAM 2 + Refiner",
    "专家案例目录",
    "95.7%",
    "运行中",
  ],
  [
    "异常样本自动聚类",
    "聚类",
    "v0.9.6",
    "DINOv2 + HDBSCAN",
    "生产实时流",
    "91.3%",
    "评估中",
  ],
];

function VisPraxisMark({ className = "" }: { className?: string }) {
  return (
    <span className={`vispraxis-mark ${className}`.trim()} aria-hidden="true">
      <svg viewBox="0 0 72 72">
        <path className="mark-eye" d="M8 36c7.5-12 16.8-18 28-18s20.5 6 28 18c-7.5 12-16.8 18-28 18S15.5 48 8 36Z" />
        <circle className="mark-iris" cx="36" cy="36" r="10" />
        <path className="mark-route" d="M36 26v-8m0 28v8m10-18h10M26 36H16" />
        <circle cx="36" cy="14" r="2.5" />
        <circle cx="60" cy="36" r="2.5" />
        <circle cx="36" cy="58" r="2.5" />
        <circle cx="12" cy="36" r="2.5" />
      </svg>
    </span>
  );
}

function executionDisplayTitle(title: string, execution?: ExecutionInfo) {
  if (title.length <= 32) return title;
  const strategyName = execution?.context?.strategy?.name;
  const configuredMode = execution?.context?.optimization?.mode;
  const inferredMode = title.includes("诊断") ? "diagnose" : title.includes("扩展") ? "extend" : title.includes("验证") ? "validate" : title.includes("优化") ? "optimize" : undefined;
  const mode = configuredMode || inferredMode;
  const modeLabel = mode ? ({ diagnose: "诊断", optimize: "优化", extend: "扩展", validate: "验证" } as const)[mode] : "任务";
  return strategyName ? `${strategyName} · ${modeLabel}` : `${title.slice(0, 26)}…`;
}

export function App() {
  const [data, setData] = useState<Payload>();
  const [view, setView] = useState<View>("overview");
  const [subPage, setSubPage] = useState(0);
  const [dataPage, setDataPage] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [filter, setFilter] = useState<PredictionStatus | "all">("all");
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [workspaceFocus, setWorkspaceFocus] = useState<WorkspaceFocus>();
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [projectStatus, setProjectStatus] = useState<ProjectSelection["projectStatus"]>("loading");
  const [selectedProjectId, setSelectedProjectId] = useState(() => window.localStorage.getItem("vispraxis:current-project") || "");
  const activeProjectId = projects.find((project) => project.id === selectedProjectId)?.id || projects[0]?.id || "";
  const selectProject = (id: string) => {
    setWorkspaceFocus(undefined);
    setSelectedProjectId(id);
  };
  const projectSelection: ProjectSelection = { projects, activeProjectId, projectStatus, onSelectProject: selectProject };

  useEffect(() => {
    const request = new AbortController();
    fetch("/api/projects", { signal: request.signal })
      .then((response) => response.ok ? response.json() : Promise.reject())
      .then((payload: { items: ProjectInfo[] }) => {
        if (request.signal.aborted) return;
        setProjects(payload.items);
        setProjectStatus("ready");
      })
      .catch(() => { if (!request.signal.aborted) setProjectStatus("error"); });
    return () => request.abort();
  }, []);
  useEffect(() => {
    if (projectStatus === "ready") window.localStorage.setItem("vispraxis:current-project", activeProjectId);
  }, [activeProjectId, projectStatus]);

  const saveProject = (project: ProjectInfo, select: boolean) => {
    setProjects((items) => items.some((item) => item.id === project.id)
      ? items.map((item) => item.id === project.id ? project : item)
      : [...items, project]);
    setProjectStatus("ready");
    if (select) selectProject(project.id);
  };

  useEffect(() => {
    fetch("/api/dashboard")
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((v: Payload) => {
        setData(v);
        setSelectedId(v.images[0]?.id);
      })
      .catch(() => setNotice("数据加载失败"));
  }, []);
  const images = useMemo(
    () =>
      data?.images.filter(
        (x) =>
          (filter === "all" || x.prediction === filter) &&
          (!search ||
            [x.filename, x.sourceName, ...x.problemTags]
              .join(" ")
              .toLowerCase()
              .includes(search.toLowerCase())),
      ) ?? [],
    [data, filter, search],
  );
  async function review(status: "verified" | "incorrect" | "captured") {
    if (!data || !selectedId) return;
    const r = await fetch(`/api/images/${selectedId}/review`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    const item = (await r.json()) as ImageRecord;
    setData({
      ...data,
      images: data.images.map((x) => (x.id === item.id ? item : x)),
    });
    setNotice(
      status === "captured"
        ? "已收纳到案例库，可用于新方案评估"
        : "复核结果已记录",
    );
  }
  if (!data)
    return (
      <main className="loading">
        <RefreshCw className="spin" />
        正在连接视觉数据中枢
      </main>
    );
  const selected = data.images.find((x) => x.id === selectedId) ?? images[0];
  const dataCenterActive = !settingsOpen && view === "preprocess";
  const workspaceActive = !settingsOpen && view === "overview";
  const openDataCenter = () => {
    setDataPage((current) => current ?? defaultDataPage);
    setView("preprocess");
  };
  return (
    <div className="shell handheld-shell">
      <aside className="sidebar">
        <div className="brand" title="VisPraxis 像素程序员与机器人">
          <span className="sidebar-mascot" role="img" aria-label="戴眼镜的程序员在台式电脑前敲代码，旁边站着一个小机器人" />
          <strong>VisPraxis</strong>
        </div>
        <nav aria-label="主导航">
          {nav.map(([id, label], index) => (
            <button
              className={!settingsOpen && view === id ? "active" : ""}
              onClick={() => {
                setSettingsOpen(false);
                if (id === "preprocess") {
                  openDataCenter();
                  return;
                }
                if (id === "overview") setWorkspaceFocus(undefined);
                setView(id);
                setSubPage(0);
              }}
              key={id}
              data-section={id}
              title={label}
              aria-label={label}
              aria-current={!settingsOpen && view === id ? "page" : undefined}
            >
              <span className="sidebar-pixel-icon" style={{ backgroundPosition: `-${(index + 1) * 32}px 0` }} aria-hidden="true" />
              <span className="handheld-nav-label">{id === "overview" ? "工作台" : label}</span>
            </button>
          ))}
        </nav>
        <footer>
          <span className="handheld-grille" aria-hidden="true" />
          <button className={settingsOpen ? "active" : ""} onClick={() => setSettingsOpen(true)} title="系统设置" aria-label="系统设置"><Settings size={20} /></button>
        </footer>
      </aside>
      <main className="workspace" data-view={settingsOpen ? "settings" : view}>
        <LocalWorkspace
          key={activeProjectId}
          {...projectSelection}
          active={workspaceActive}
          data={data}
          focus={workspaceFocus?.projectId === activeProjectId ? workspaceFocus : undefined}
          onSaveProject={saveProject}
          onRemoveProject={(project) => {
            setProjects((items) => items.filter((item) => item.id !== project.id));
            setNotice(`已移除本地项目「${project.name}」`);
          }}
          openData={openDataCenter}
          openCapabilities={() => { setView("models"); setSubPage(0); }}
        />
        {settingsOpen ? <SystemSettings /> : <>
        {view === "solutions" && <SolutionCenter key={activeProjectId} {...projectSelection} openProjectWorkspace={() => {
          setWorkspaceFocus(undefined);
          setView("overview");
          setSubPage(0);
        }} openWorkspace={(projectId, executionId, panel) => {
          setSelectedProjectId(projectId);
          setWorkspaceFocus({ projectId, executionId, panel, revision: Date.now() });
          setView("overview");
          setSubPage(0);
        }} />}
        {view === "models" && <div className="center-page"><nav className="center-horizontal-nav"><span><Boxes size={16} /><b>能力中心</b></span><div>{subNav.models.map((label, index) => <button className={subPage === index ? "active" : ""} onClick={() => setSubPage(index)} key={label}>{label}</button>)}</div></nav><section className="center-page-content">{subPage < 3 ? <CapabilityCenter page={subPage} /> : <Reserved title={subNav.models[subPage]} />}</section></div>}
        {view === "postprocess" &&
          (subPage === 0 ? (
            <Postprocess />
          ) : (
            <Reserved title={subNav[view][subPage]} />
          ))}
        </>}
        {dataPage !== null && <div className="center-page" hidden={!dataCenterActive}>
          <nav className="center-horizontal-nav" aria-label="数据中心功能">
            <span><ImageIcon size={16} /><b>数据中心</b></span>
            <div>{subNav.preprocess.map((label, index) => <button type="button" className={dataPage === index ? "active" : ""}
              aria-pressed={dataPage === index} onClick={() => setDataPage(index)} key={label}>{label}</button>)}</div>
          </nav>
          <ImageDataCenter page={dataPage} active={dataCenterActive} />
        </div>}
      </main>
      {notice && (
        <div className="toast">
          <CircleCheck size={16} />
          {notice}
          <button onClick={() => setNotice("")}>
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

function LocalWorkspace({
  active,
  data,
  focus,
  projects,
  activeProjectId,
  projectStatus,
  onSelectProject,
  onSaveProject,
  onRemoveProject,
  openData,
  openCapabilities,
}: ProjectSelection & {
  active: boolean;
  data: Payload;
  focus?: WorkspaceFocus;
  onSaveProject: (project: ProjectInfo, select: boolean) => void;
  onRemoveProject: (project: ProjectInfo) => void;
  openData: () => void;
  openCapabilities: () => void;
}) {
  const activeProject = projects.find((item) => item.id === activeProjectId);
  const [executors, setExecutors] = useState<ExecutorInfo[]>([]);
  const [activeExecutor, setActiveExecutor] = useState("codex");
  const [peers, setPeers] = useState<string[]>([]);
  const participants = [activeExecutor, ...peers];
  const meetingMode = peers.length > 0;
  const [prompt, setPrompt] = useState("");
  const [optimizationMode, setOptimizationMode] = useState<"diagnose" | "optimize" | "extend" | "validate">("optimize");
  const [permissionMode, setPermissionMode] = useState<"read_only" | "workspace_write">("read_only");
  const [fullAuthorization, setFullAuthorization] = useState(false);
  const [executions, setExecutions] = useState<ExecutionInfo[]>([]);
  const [executionFamilies, setExecutionFamilies] = useState<ExecutionFamily[]>([]);
  const [selectedExecution, setSelectedExecution] = useState<string>();
  const [taskMessage, setTaskMessage] = useState("");
  const [executionLog, setExecutionLog] = useState<{ id: string; events: unknown[]; error?: string }>();
  const [executionResult, setExecutionResult] = useState<ExecutionResultInfo | null>(null);
  const [executionLineage, setExecutionLineage] = useState<ExecutionLineageItem[]>([]);
  const [executionComparison, setExecutionComparison] = useState<ExecutionComparison | null>(null);
  const [detailRevision, setDetailRevision] = useState(0);
  const [executionPreflight, setExecutionPreflight] = useState<ExecutionPreflight | null>(null);
  const [decisionNote, setDecisionNote] = useState("");
  const [contextOptions, setContextOptions] = useState<ContextOption[]>([]);
  const [contextLoading, setContextLoading] = useState(false);
  const [selectedContexts, setSelectedContexts] = useState<ContextOption[]>(() => activeProject?.context?.resources || []);
  const [contextPicker, setContextPicker] = useState<"project-data" | "project-capability" | "draft-data" | "draft-capability" | null>(null);
  const [contextSearch, setContextSearch] = useState("");
  const [capabilityPage, setCapabilityPage] = useState(0);
  const pickerIsCapability = contextPicker?.endsWith("capability") ?? false;
  const capabilityPickerSearch = useCapabilitySearch({ query: contextSearch, page: capabilityPage, enabled: pickerIsCapability });
  const [draftResources, setDraftResources] = useState<ContextOption[]>([]);
  const [newTaskResources, setNewTaskResources] = useState<ContextOption[] | null>(null);
  const [newChatRevision, setNewChatRevision] = useState(0);
  const [projectPicker, setProjectPicker] = useState(false);
  const [removingProject, setRemovingProject] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [projectPath, setProjectPath] = useState("");
  const [projectRoots, setProjectRoots] = useState<string[]>([]);
  const [projectParent, setProjectParent] = useState<string | null>(null);
  const [projectDirectories, setProjectDirectories] = useState<{ name: string; path: string }[]>([]);
  const [taskQuery, setTaskQuery] = useState("");
  const [taskFilter, setTaskFilter] = useState<"all" | "queued" | "active" | "draft" | "verified" | "attention">("all");
  const [renamingFamilyId, setRenamingFamilyId] = useState("");
  const [renameValue, setRenameValue] = useState("");
  const [leftPaneWidth, setLeftPaneWidth] = useState(260);
  const [rightPaneWidth, setRightPaneWidth] = useState(280);
  const [dismissedStrategySuggestions, setDismissedStrategySuggestions] = useState<Set<string>>(new Set());
  const [solutionPlacement, setSolutionPlacement] = useState<{ parents: StrategyInfo[]; target: string; name: string }>();
  const [savingSolution, setSavingSolution] = useState(false);
  const [solutionPlacementError, setSolutionPlacementError] = useState("");
  const loadExecutions = async (projectId = activeProjectId, preserveNewTask = true, includeId = selectedExecution, signal?: AbortSignal) => {
    if (!projectId) return [];
    const projectQuery = `?project_id=${encodeURIComponent(projectId)}`;
    const [executionPayload, familyPayload]: [{ items: ExecutionInfo[] }, { items: ExecutionFamily[] }] = await Promise.all([
      fetch(`/api/executions${projectQuery}${includeId ? `&include_id=${encodeURIComponent(includeId)}` : ""}`, { signal })
        .then((response) => response.ok ? response.json() : Promise.reject()),
      fetch(`/api/execution-families${projectQuery}`, { signal }).then((response) => response.ok ? response.json() : Promise.reject()),
    ]);
    if (signal?.aborted) return [];
    setExecutions(executionPayload.items);
    setExecutionFamilies(familyPayload.items);
    setSelectedExecution((current) => {
      if (current && executionPayload.items.some((item) => item.id === current)) return current;
      if (!current && preserveNewTask) return undefined;
      return familyPayload.items[0]?.latest_id;
    });
    return executionPayload.items;
  };
  useEffect(() => {
    const request = new AbortController();
    let checking = false;
    const refreshExecutors = async () => {
      if (checking || document.hidden) return;
      checking = true;
      try {
        const response = await fetch("/api/executors", { signal: request.signal, cache: "no-store" });
        if (!response.ok) return;
        const { items }: { items: ExecutorInfo[] } = await response.json();
        if (request.signal.aborted) return;
        setExecutors(items);
        const firstAvailable = items.find((item) => item.available);
        if (firstAvailable) setActiveExecutor((current) => items.some((item) => item.id === current && item.available) ? current : firstAvailable.id);
      } catch {
        // Keep the last known state while the API restarts.
      } finally {
        checking = false;
      }
    };
    void refreshExecutors();
    const timer = window.setInterval(refreshExecutors, 10000);
    window.addEventListener("focus", refreshExecutors);
    document.addEventListener("visibilitychange", refreshExecutors);
    return () => {
      request.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshExecutors);
      document.removeEventListener("visibilitychange", refreshExecutors);
    };
  }, []);
  useEffect(() => {
    if (!activeProjectId) return;
    setFullAuthorization(window.localStorage.getItem(`vispraxis:autonomy:${activeProjectId}`) === "full");
  }, [activeProjectId]);
  useEffect(() => {
    if (!activeProjectId || !active) return;
    const request = new AbortController();
    loadExecutions(activeProjectId, true, focus?.executionId ?? selectedExecution, request.signal).then((items) => {
      if (request.signal.aborted || !focus) return;
      if (items.some((item) => item.id === focus.executionId)) {
        setSelectedExecution(focus.executionId);
        setTaskPanel(focus.panel ?? "chat");
        setTaskMessage(focus.panel === "run" ? "" : "已打开方案关联的 Chat");
      } else {
        setTaskMessage("此任务不在当前项目中");
      }
    }).catch(() => {
      if (!request.signal.aborted) setTaskMessage(focus ? "方案任务读取失败" : "任务记录读取失败");
    });
    return () => request.abort();
  }, [activeProjectId, focus?.revision, active]);
  useEffect(() => {
    if (!executions.some((item) => ["queued", "starting", "running", "stopping"].includes(item.status))) return;
    const timer = window.setInterval(() => loadExecutions(activeProjectId, true).catch(() => undefined), 1800);
    return () => window.clearInterval(timer);
  }, [executions, selectedExecution]);
  const currentExecution = executions.find((item) => item.id === selectedExecution);
  const taskResources = currentExecution?.status === "draft" ? draftResources : newTaskResources ?? selectedContexts;
  useEffect(() => {
    setNewTaskResources(null);
  }, [activeProjectId]);

  useEffect(() => setDecisionNote(currentExecution?.decision_note || ""), [currentExecution?.id, currentExecution?.decision_note]);
  useEffect(() => {
    if (!currentExecution || currentExecution.status !== "draft") return;
    setDraftResources(currentExecution.context?.resources || []);
  }, [currentExecution?.id]);
  useEffect(() => {
    if (!currentExecution || currentExecution.status !== "draft") { setExecutionPreflight(null); return; }
    const controller = new AbortController();
    setExecutionPreflight(null);
    fetch(`/api/executions/${currentExecution.id}/preflight`, { signal: controller.signal })
      .then((response) => response.ok ? response.json() : Promise.reject())
      .then((payload: ExecutionPreflight) => { if (!controller.signal.aborted) setExecutionPreflight(payload); })
      .catch(() => { if (!controller.signal.aborted) setTaskMessage("运行前检查失败"); });
    return () => controller.abort();
  }, [currentExecution?.id, currentExecution?.status, detailRevision]);
  useEffect(() => {
    if (!selectedExecution) { setExecutionLog(undefined); setExecutionResult(null); setExecutionLineage([]); setExecutionComparison(null); return; }
    const controller = new AbortController();
    const loadDetail = () => Promise.allSettled([
      fetch(`/api/executions/${selectedExecution}/events?tail=1000`, { signal: controller.signal }).then((response) => response.ok ? response.json() : Promise.reject()),
      fetch(`/api/executions/${selectedExecution}/result`, { signal: controller.signal }).then((response) => response.ok ? response.json() : Promise.reject()),
      fetch(`/api/executions/${selectedExecution}/lineage`, { signal: controller.signal }).then((response) => response.ok ? response.json() : Promise.reject()),
      fetch(`/api/executions/${selectedExecution}/comparison`, { signal: controller.signal }).then((response) => response.ok ? response.json() : Promise.reject()),
    ]).then(([eventsPayload, resultPayload, lineagePayload, comparisonPayload]) => {
      if (controller.signal.aborted) return;
      const failed = [eventsPayload.status, resultPayload.status].includes("rejected");
      setExecutionLog({
        id: selectedExecution,
        events: eventsPayload.status === "fulfilled" ? eventsPayload.value.items : [],
        error: failed ? "部分运行记录读取失败" : undefined,
      });
      setExecutionResult(resultPayload.status === "fulfilled" ? resultPayload.value.result : null);
      setExecutionLineage(lineagePayload.status === "fulfilled" ? lineagePayload.value.items : []);
      setExecutionComparison(comparisonPayload.status === "fulfilled" ? comparisonPayload.value.comparison : null);
    });
    loadDetail();
    const active = currentExecution && ["queued", "starting", "running", "stopping"].includes(currentExecution.status);
    const timer = active ? window.setInterval(loadDetail, 1800) : undefined;
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [selectedExecution, currentExecution?.status, detailRevision]);
  const [strategySync, setStrategySync] = useState<{ executionId: string; name: string }>();
  const linkedStrategy = currentExecution?.context?.strategy;
  const syncedStrategyName = strategySync?.executionId === currentExecution?.id ? strategySync?.name : undefined;
  useEffect(() => {
    if (currentExecution?.status !== "completed" || !currentExecution.project_id) return;
    const controller = new AbortController();
    fetch(`/api/strategies?project_id=${encodeURIComponent(currentExecution.project_id)}`, { signal: controller.signal })
      .then((response) => response.ok ? response.json() : Promise.reject())
      .then((payload: { items: StrategyInfo[] }) => {
        const strategy = payload.items.find((item) => item.source_execution_id === currentExecution.id
          || item.learnings?.some((learning) => learning.execution_id === currentExecution.id));
        if (strategy && !controller.signal.aborted) setStrategySync({ executionId: currentExecution.id, name: strategy.name });
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [currentExecution?.id, currentExecution?.status, currentExecution?.project_id]);



  const [workflowSteps, setWorkflowSteps] = useState("");
  const [workflowAcceptance, setWorkflowAcceptance] = useState("");
  const [workflowHandoff, setWorkflowHandoff] = useState("");
  const [workflowAiBusy, setWorkflowAiBusy] = useState(false);
  const [codexModel, setCodexModel] = useState("");
  const [codexEffort, setCodexEffort] = useState("");
  const [claudeModel, setClaudeModel] = useState("");
  const [claudeEffort, setClaudeEffort] = useState("");
  const [codexModels, setCodexModels] = useState<{ id: string; label: string; default: boolean; efforts: string[]; default_effort?: string }[]>([]);
  const [codexCatalogFailed, setCodexCatalogFailed] = useState(false);
  const needsCodexModels = participants.includes("codex");
  useEffect(() => {
    if (!needsCodexModels) return;
    const controller = new AbortController();
    fetch("/api/executors/codex/models", { signal: controller.signal })
      .then((response) => response.ok ? response.json() : Promise.reject())
      .then((payload) => { setCodexModels(payload.items); setCodexCatalogFailed(false); })
      .catch(() => { if (!controller.signal.aborted) setCodexCatalogFailed(true); });
    return () => controller.abort();
  }, [needsCodexModels]);
  const defaultCodexModel = codexModels.find((item) => item.default);
  const selectedCodexModel = codexModels.find((item) => item.id === codexModel) ?? defaultCodexModel;
  const codexEfforts = selectedCodexModel?.efforts ?? [];

  const [attachChatContext, setAttachChatContext] = useState(false);
  const [chatRunBusy, setChatRunBusy] = useState(false);
  const [analysisTurns, setAnalysisTurns] = useState<TaskAnalysisTurn[]>([]);
  const [analysisMessage, setAnalysisMessage] = useState("");
  const [editingTurn, setEditingTurn] = useState<{ index: number; previousInput: string }>();
  const [chatBranchId, setChatBranchId] = useState<string>();
  const [nativeSessions, setNativeSessions] = useState<NativeSession[]>([]);
  const [restoringChat, setRestoringChat] = useState(false);
  const branchSessions = nativeSessions.filter((session) => (session.branchId || undefined) === chatBranchId);
  const nativeSession = branchSessions.find((session) => session.executor === activeExecutor);
  const [analysisError, setAnalysisError] = useState("");
  const newChatFailure = useRef<{ id: string; input: string; detail: string } | null>(null);
  const [taskPanel, setTaskPanel] = useState<"chat" | "card" | "run">("chat");
  const [activityOpen, setActivityOpen] = useState(false);
  const chatHistoryRef = useRef<HTMLDivElement>(null);
  const chatInputRef = useRef<HTMLTextAreaElement>(null);
  const chatSolutionPreviewRef = useRef<HTMLDetailsElement>(null);
  const chatTaskProposalRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const history = chatHistoryRef.current;
    if (history) history.scrollTop = history.scrollHeight;
  }, [analysisTurns, workflowAiBusy, taskPanel]);

  const [reusablePrompt, setReusablePrompt] = useState("");
  const [workflowProposal, setWorkflowProposal] = useState<WorkflowProposal>();
  const [strategyPromptProposal, setStrategyPromptProposal] = useState<StrategyPromptProposal>();
  const [applyingStrategyPrompt, setApplyingStrategyPrompt] = useState(false);
  const [useCandidate, setUseCandidate] = useState(false);
  const openSavedCard = useRef<string | undefined>(undefined);
  const canEditTaskCard = !currentExecution || currentExecution.status === "draft";
  const [chatTaskId, setChatTaskId] = useState("");
  const chatTask = executions.find((item) => item.id === chatTaskId);
  const workflowAiRequest = useRef<AbortController | null>(null);
  const manuallyStoppedChat = useRef<AbortController | null>(null);
  const [metricFile, setMetricFile] = useState("");
  const [metricKey, setMetricKey] = useState("");
  const [metricOperator, setMetricOperator] = useState<">=" | "<=">(">=");
  const [metricThreshold, setMetricThreshold] = useState("");
  const [monitorId, setMonitorId] = useState("");
  const [report, setReport] = useState({ query: "health", at: "" });
  const [monitorRule, setMonitorRule] = useState<TriggerForm>();
  const monitors = useMonitors();
  const publishedMonitors = monitors.items.filter((item) => item.status === "published" && item.url);
  const reportSelected = publishedMonitors.some((item) => item.id === monitorId && item.kind === "usage");
  const workflowExecutionId = currentExecution?.id;
  const taskChatKey = `vispraxis:task-chat:${activeProjectId || "workspace"}:${workflowExecutionId || "new"}`;
  useEffect(() => setActivityOpen(false), [taskChatKey, taskPanel]);
  useEffect(() => {
    const draft = currentExecution?.status === "draft" ? currentExecution : undefined;
    if (draft) {
      setPermissionMode(draft.permission_mode);
      setOptimizationMode(draft.context?.optimization?.mode ?? "optimize");
      if (draft.context?.strategy || draft.context?.authorization) {
        setFullAuthorization(draft.permission_mode === "workspace_write" && draft.context.authorization?.mode === "autonomous");
      }
    }
    const saved = currentExecution?.context?.workflow;
    const openCard = !!draft && openSavedCard.current === draft.id;
    if (openCard) openSavedCard.current = undefined;
    const storedChat = readTaskChat(taskChatKey);
    const turns = storedChat?.turns ?? currentExecution?.context?.analysis_turns ?? [];
    const previousExecutor = turns.at(-1)?.executor || currentExecution?.executor_id;
    if (previousExecutor) setActiveExecutor(previousExecutor);
    setPeers(turns.at(-1)?.participants?.filter((id) => id !== previousExecutor) || []);
    setEditingTurn(undefined);
    setChatBranchId(storedChat?.branchId);
    setTaskPanel(openCard ? "card" : focus?.executionId === currentExecution?.id && focus?.panel === "run" ? "run" : "chat");
    setAttachChatContext(false);
    setWorkflowProposal(storedChat?.proposal);
    setStrategyPromptProposal(storedChat?.strategyProposal);
    setUseCandidate(!!draft?.context?.strategy_candidate);
    setAnalysisTurns(turns.map((turn) => turn.delivery === "pending"
      ? { ...turn, delivery: "failed", error: "此消息的回复未保存，可以编辑重发。" }
      : turn));
    const failure = newChatFailure.current;
    const draftFailure = failure?.id === draft?.id ? failure : null;
    if (draftFailure) newChatFailure.current = null;
    setAnalysisMessage(draftFailure?.input ?? "");
    setAnalysisError(draftFailure?.detail ?? "");
    setReusablePrompt(currentExecution?.context?.reusable_prompt || "");
    setWorkflowSteps(saved?.steps.join("\n") ?? "");
    setWorkflowAcceptance(saved?.acceptance ?? "");
    setWorkflowHandoff(saved?.handoff ?? "");
    setMetricFile(saved?.metric?.file ?? "");
    setMetricKey(saved?.metric?.key ?? "");
    setMetricOperator(saved?.metric?.operator ?? ">=");
    setMetricThreshold(saved?.metric ? String(saved.metric.threshold) : "");
    setMonitorId("");
    const rule = saved?.monitor_trigger;
    setMonitorRule(rule ? { ...rule, threshold: String(rule.threshold), interval_seconds: String(rule.interval_seconds) } : undefined);
    setPrompt(currentExecution?.context?.optimization?.request ?? (draft?.context?.strategy ? "" : draft?.prompt ?? ""));
  }, [taskChatKey, newChatRevision]);
  useEffect(() => () => {
    workflowAiRequest.current?.abort();
  }, [activeProjectId, workflowExecutionId, newChatRevision]);
  useEffect(() => {
    setNativeSessions([]);
    if (!workflowExecutionId) {
      setRestoringChat(false);
      return;
    }
    const request = new AbortController();
    setRestoringChat(true);
    fetch(`/api/executions/${workflowExecutionId}/chat`, { signal: request.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("无法读取任务会话");
        const state = await response.json();
        if (request.signal.aborted) return;
        setNativeSessions(state.sessions);
        const local = readTaskChat(taskChatKey);
        const branch = state.branchId || undefined;
        if (local && state.turns && local.branchId === branch) {
          const restored = local.turns.map((turn) => {
            const saved = state.turns.find((item: TaskAnalysisTurn) => item.input === turn.input && item.reply === turn.reply
              && item.executor === turn.executor && item.started_at);
            return saved ? { ...turn, started_at: saved.started_at, finished_at: saved.finished_at,
              meeting: saved.meeting, member_settings: saved.member_settings } : turn;
          });
          setAnalysisTurns(restored);
        } else if (!local || state.turns && local.branchId !== branch) {
          setChatBranchId(branch);
          const executor = state.turns?.at(-1)?.executor || state.sessions[0]?.executor;
          if (executor) setActiveExecutor(executor);
          setPeers(state.turns?.at(-1)?.participants?.filter((id: string) => id !== executor) || []);
          if (state.turns) {
            const turns = state.turns.map((turn: TaskAnalysisTurn) => turn.delivery === "pending" && !state.running
              ? { ...turn, delivery: "failed", error: "上轮对话中断" } : turn);
            setAnalysisTurns(turns);
            storeTaskChat(taskChatKey, { turns, branchId: branch });
          }
        }
        if (state.running) setTaskMessage("此任务已有一轮对话在执行");
      })
      .catch(() => { if (!request.signal.aborted) setAnalysisError("任务会话读取失败，请重新打开任务"); })
      .finally(() => { if (!request.signal.aborted) setRestoringChat(false); });
    return () => request.abort();
  }, [taskChatKey, workflowExecutionId]);
  const beginNewChat = () => {
    workflowAiRequest.current?.abort();
    setSelectedExecution(undefined);
    setNewTaskResources(null);
    setPermissionMode("read_only");
    setFullAuthorization(false);
    storeTaskChat(`vispraxis:task-chat:${activeProjectId || "workspace"}:new`, { turns: [] });
    setNewChatRevision((revision) => revision + 1);
    setTaskMessage("");
  };
  const editChatTurn = (index: number) => {
    const turn = analysisTurns[index];
    if (!turn || workflowAiBusy || turn.delivery === "pending") return;
    setEditingTurn({ index, previousInput: editingTurn?.previousInput ?? analysisMessage });
    setAnalysisMessage(turn.input);
    setMonitorId(turn.observation?.id || "");
    setReport({ query: turn.observation?.field || "health", at: turn.observation?.at || "" });
    chatInputRef.current?.focus();
  };
  const analyzeWorkflow = async (organize?: "task" | "solution") => {
    if (restoringChat || (organize && editingTurn)) return;
    const nativeChat = !organize;
    const model = activeExecutor === "claude" ? claudeModel : activeExecutor === "codex" ? codexModel.trim() : "";
    const effort = activeExecutor === "claude" ? claudeEffort : activeExecutor === "codex" && codexEfforts.includes(codexEffort) ? codexEffort : "";
    const requestHint = analysisMessage.trim();
    const input = organize === "solution"
      ? `根据当前对话和已有证据，提出更新当前关联方案的建议。${requestHint ? `本轮补充要求：${requestHint}` : ""}`
      : organize === "task" ? `根据当前对话整理本轮任务卡。${requestHint ? `本轮补充要求：${requestHint}` : ""}` : requestHint;
    const meeting = nativeChat && meetingMode;
    const memberSettings = {
      codex: { model: codexModel.trim() || undefined, reasoning_effort: codexEfforts.includes(codexEffort) ? codexEffort : undefined },
      claude: { model: claudeModel || undefined, reasoning_effort: claudeEffort || undefined },
    };
    const selectedSettings = Object.fromEntries(Object.entries(memberSettings).filter(([id]) => participants.includes(id)));
    if (!input || !(meeting ? participants : [activeExecutor]).every((id) => executors.some((executor) => executor.id === id && executor.available))) return;
    const retainedTurns = editingTurn ? analysisTurns.slice(0, editingTurn.index) : analysisTurns;
    const goal = editingTurn || chatBranchId
      ? retainedTurns[0]?.input || input || prompt.trim()
      : prompt.trim() || workflowProposal?.goal || retainedTurns[0]?.input || input;
    if (!goal || workflowAiBusy || (!input && retainedTurns.length)) return;
    if (!activeProjectId) {
      setAnalysisError("请先选择或导入本地项目。");
      return;
    }
    const branchId = editingTurn ? crypto.randomUUID().replaceAll("-", "") : chatBranchId;
    const keep = (turnIndex?: number) => !editingTurn || (turnIndex != null && turnIndex < editingTurn.index);
    const chat: StoredTaskChat = {
      turns: retainedTurns, branchId,
      proposal: keep(workflowProposal?.turnIndex) ? workflowProposal : undefined,
      strategyProposal: keep(strategyPromptProposal?.turnIndex) ? strategyPromptProposal : undefined,
    };
    const completedTurns = retainedTurns.filter((turn) => !turn.delivery);
    const historyText = (turns: TaskAnalysisTurn[]) => turns.slice(-4)
      .map((turn) => `用户：${turn.input.slice(0, 1200)}\n${turn.executor || "AI"}：${turn.reply.slice(0, 1600)}`).join("\n\n");
    const retainedHistory = historyText(completedTurns);
    const lastSeen = !editingTurn && nativeSession ? completedTurns.map((turn) => turn.executor).lastIndexOf(activeExecutor) : -1;
    const legacyHistory = lastSeen < 0 ? retainedHistory : historyText(completedTurns.slice(lastSeen + 1));
    if (editingTurn) {
      setEditingTurn(undefined);
      setChatBranchId(branchId);
      setWorkflowProposal(chat.proposal);
      setStrategyPromptProposal(chat.strategyProposal);
      if (!chat.strategyProposal) setUseCandidate(false);
    }
    const previousRun = currentExecution?.parent_execution_id
      ? executions.find((item) => item.id === currentExecution.parent_execution_id)
      : undefined;
    const runEvidence = !canEditTaskCard ? currentExecution : previousRun;
    const conversation = [
      runEvidence
        ? `关联执行：${runEvidence.status}。已知结果：${(executionResult?.execution_id === runEvidence.id ? executionResult.final_message : "")?.slice(0, 1800) || runEvidence.error || "未向 Chat 提供执行结论"}`
        : "本轮尚无执行证据。",
      runEvidence?.context?.metric_result?.detail,
      ...retainedTurns.filter((turn) => turn.observation).slice(-3).map((turn) => `历史监控读数：${JSON.stringify(turn.observation)}`),
      executionResult?.execution_id === runEvidence?.id && executionResult?.decision_record
        ? `执行证据：${JSON.stringify(executionResult.decision_record).slice(0, 1400)}` : "",
      reusablePrompt.trim() ? `现有标准提示词：${reusablePrompt.slice(0, 2200)}` : "",
      workflowSteps.trim() || workflowAcceptance.trim() || workflowHandoff.trim()
        ? `当前任务卡：\n${workflowSteps}\n验收：${workflowAcceptance}\n转人工：${workflowHandoff}`
        : "",
      retainedHistory,
    ].filter(Boolean).join("\n").slice(0, 8000);
    setAnalysisError("");
    const request = new AbortController();
    workflowAiRequest.current = request;
    const sentInput = input || goal;
    const pending: TaskAnalysisTurn = { input: sentInput, reply: "", delivery: "pending", executor: activeExecutor,
      participants: meeting ? participants : undefined, meeting: meeting ? [] : undefined,
      started_at: new Date().toISOString(), member_settings: meeting ? selectedSettings : undefined };
    const sentTurns = [...retainedTurns, pending];
    setAnalysisTurns(sentTurns);
    setAnalysisMessage("");
    storeTaskChat(taskChatKey, { ...chat, turns: sentTurns });
    setWorkflowAiBusy(true);
    setTaskMessage("");
    const strategy = currentExecution?.context?.strategy;
    const resources = !canEditTaskCard ? currentExecution.context?.resources ?? [] : taskResources;
    const events: CliChatEvent[] = [];
    let newDraft: ExecutionInfo | undefined;
    let conversationKey = taskChatKey;
    const markFailed = (detail: string) => {
      const turns = [...retainedTurns, { ...pending, delivery: "failed" as const, error: detail, events: [...events], finished_at: new Date().toISOString() }];
      storeTaskChat(conversationKey, { ...chat, turns });
      setAnalysisTurns(turns);
      if (newDraft) newChatFailure.current = { id: newDraft.id, input: sentInput, detail };
    };
    try {
      if (!currentExecution) {
        const created = await fetch("/api/executions", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt: goal, executor_id: activeExecutor, project_id: activeProjectId,
            permission_mode: fullAuthorization ? "workspace_write" : permissionMode,
            context: { resources, authorization: { mode: fullAuthorization ? "autonomous" : "supervised" } },
          }),
          signal: request.signal,
        });
        const payload = await created.json();
        if (!created.ok) throw new Error(typeof payload.detail === "string" ? payload.detail : "新任务创建失败");
        newDraft = payload as ExecutionInfo;
        conversationKey = `vispraxis:task-chat:${activeProjectId}:${newDraft.id}`;
        storeTaskChat(conversationKey, { ...chat, turns: sentTurns });
        if (!request.signal.aborted) storeTaskChat(taskChatKey, { turns: [] });
      }
      const executionId = currentExecution?.id || newDraft?.id;
      const response = await fetch(nativeChat ? `/api/chat/${activeExecutor}` : "/api/workflow-drafts/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(nativeChat ? {
          message: input, execution_id: executionId, project_id: activeProjectId,
          participants: meeting ? participants : undefined,
          member_settings: meeting ? selectedSettings : undefined,
          capability_ids: resources.filter((item) => item.kind === "capability").slice(0, 30).map((item) => item.id),
          monitor_id: monitorId || undefined,
          monitor_query: reportSelected ? report.query : undefined,
          monitor_at: reportSelected ? report.at || undefined : undefined,
          chat_branch_id: branchId, retained_history: (meeting ? retainedHistory : legacyHistory) || undefined,
          retain_turns: editingTurn ? retainedTurns.length : undefined,
          permission_mode: fullAuthorization ? "workspace_write" : permissionMode,
          model: meeting ? undefined : model || undefined, reasoning_effort: meeting ? undefined : effort || undefined, attach_context: attachChatContext,
        } : {
          intent: organize, goal, message: input || goal, conversation, execution_id: executionId, project_id: activeProjectId,
          model: model || undefined, reasoning_effort: effort || undefined,
          chat_branch_id: branchId,
          executor_id: activeExecutor, stream: true,
          resource_ids: resources.slice(0, 30).map((item) => item.id),
          project: activeProject?.name, strategy: (strategy?.path?.join(" / ") || strategy?.name)?.slice(0, 200),
          resources: resources.slice(0, 30).map((item) => item.name.slice(0, 200)),
        }),
        signal: request.signal,
      });
      const payload = await readChatResponse(response, (event) => {
        if (request.signal.aborted) return;
        if (event.kind === "session" && event.text && !event.isolated) {
          const session = { id: event.text, executor: event.executor || activeExecutor, branchId };
          setNativeSessions((items) => [session, ...items.filter((item) => item.id !== session.id)]);
          return;
        }
        if (meeting) {
          if (event.kind !== "meeting") return;
          pending.meeting = [...(pending.meeting || []), event];
          const turns = [...retainedTurns, { ...pending }];
          setAnalysisTurns(turns);
          storeTaskChat(conversationKey, { ...chat, turns });
          return;
        }
        const last = events.at(-1);
        if (event.kind === "delta" && last?.kind === "delta") last.text = (last.text || "") + event.text;
        else events.push(event);
        const turns = [...retainedTurns, { ...pending, events: events.slice(-30) }];
        setAnalysisTurns(turns);
        storeTaskChat(conversationKey, { ...chat, turns });
      });
      if (request.signal.aborted) return;
      if (!response.ok) {
        const detail = typeof payload.detail === "string" ? payload.detail : "AI 分析失败";
        markFailed(detail);
        setAnalysisError(detail);
        setTaskMessage("任务分析未完成");
        return;
      }
      const proposal = Array.isArray(payload.steps) ? {
        turnIndex: retainedTurns.length, goal: payload.goal || goal, steps: payload.steps, acceptance: payload.acceptance,
        handoff: payload.handoff, reusablePrompt: payload.reusable_prompt || "", missing: payload.missing,
      } : undefined;
      const reply = proposal
        ? [payload.analysis, proposal.steps.map((step: string, index: number) => `${index + 1}. ${step}`).join("\n"), `验收：${proposal.acceptance}`, `转人工：${proposal.handoff}`].filter(Boolean).join("\n\n")
        : payload.analysis;
      const nextTurns = [...retainedTurns, { input: input || goal, reply, executor: payload.executor_id, resumed: payload.resumed,
        participants: pending.participants, meeting: pending.meeting,
        started_at: pending.started_at, finished_at: new Date().toISOString(), member_settings: pending.member_settings,
        handoff_count: payload.handoff_count, observation: payload.observation, events: events.filter((event) => event.kind !== "delta").slice(-30) }];
      setAnalysisTurns(nextTurns);
      if (proposal) chat.proposal = proposal;
      if (payload.strategy_change) {
        chat.strategyProposal = { ...payload.strategy_change, turnIndex: retainedTurns.length };
        setUseCandidate(false);
      }
      storeTaskChat(conversationKey, { ...chat, turns: nextTurns });
      setWorkflowProposal(chat.proposal);
      setStrategyPromptProposal(chat.strategyProposal);
      if (nativeChat) {
        setAttachChatContext(false);
        setMonitorId("");
      }
      setTaskMessage(proposal ? "任务建议已生成，可从对话生成或补充任务卡" : "");
    } catch (error) {
      if (manuallyStoppedChat.current === request) {
        markFailed("本轮 CLI 执行已停止");
      } else if (!request.signal.aborted) {
        const detail = error instanceof Error ? error.message : "AI 分析请求失败";
        markFailed(detail);
        setAnalysisError(detail);
        setTaskMessage("任务分析未完成");
      }
    } finally {
      if (newDraft && (!request.signal.aborted || manuallyStoppedChat.current === request)) {
        const created = newDraft;
        setExecutions((items) => items.some((item) => item.id === created.id) ? items : [created, ...items]);
        setSelectedExecution(created.id);
        setNewTaskResources(null);
        void loadExecutions(activeProjectId).catch(() => setTaskMessage("任务列表刷新失败"));
      }
      if (manuallyStoppedChat.current === request) manuallyStoppedChat.current = null;
      setWorkflowAiBusy(false);
    }
  };
  const applyStrategyPromptProposal = async () => {
    if (!strategyPromptProposal || !currentExecution || applyingStrategyPrompt) return;
    const { strategy_id, version, prompt: strategyPrompt, reason } = strategyPromptProposal;
    setApplyingStrategyPrompt(true);
    setAnalysisError("");
    try {
      const response = await fetch(`/api/strategies/${strategy_id}/prompt-changes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ execution_id: currentExecution.id, version, prompt: strategyPrompt, reason }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(typeof payload.detail === "string" ? payload.detail : "策略修改失败");
      storeTaskChat(taskChatKey, { turns: analysisTurns, proposal: workflowProposal, branchId: chatBranchId });
      setStrategyPromptProposal(undefined);
      setUseCandidate(false);
      if (reusablePrompt === strategyPromptProposal.before) setReusablePrompt(payload.prompt);
      setTaskMessage(`已发布「${payload.name}」的新版本，下一轮 Chat 将收到更新。`);
    } catch (error) {
      setAnalysisError(error instanceof Error ? error.message : "策略修改失败");
    } finally {
      setApplyingStrategyPrompt(false);
    }
  };
  const submitDraft = async (
    action: "start" | "save" | "enqueue" = "start",
    proposal?: WorkflowProposal,
    verifyCandidate = useCandidate,
  ) => {
    const value = (proposal?.goal || prompt || (!canEditTaskCard ? currentExecution?.title : "") || "").trim();
    if (!value) return;
    if (!activeProjectId) { setTaskMessage("请先导入本地项目"); return; }
    const modeLabel = { diagnose: "诊断问题", optimize: "持续优化", extend: "扩展能力", validate: "验证回归" }[optimizationMode];
    const resourceNames = "由 Agent 从数据中心与能力中心按项目业务边界动态检索；禁止为了完成流程强行匹配，未找到时必须明确报告缺失资产";
    const draft = currentExecution?.status === "draft" ? currentExecution : undefined;
    const executionPermission = fullAuthorization ? "workspace_write" : permissionMode;
    const autonomous = fullAuthorization && executionPermission === "workspace_write";
    const executionTemplate = (proposal?.reusablePrompt ?? reusablePrompt).trim();
    const metricConfigured = !!(metricFile.trim() || metricKey.trim() || metricThreshold.trim());
    const metric = metricConfigured ? { file: metricFile.trim(), key: metricKey.trim(), operator: metricOperator, threshold: Number(metricThreshold) } : undefined;
    if (metric && (!metric.file || !metric.key || !metricThreshold.trim() || !Number.isFinite(metric.threshold))) {
      setTaskMessage("请填写指标文件、指标字段和数字阈值");
      return;
    }
    const monitorTrigger = monitorRule ? { ...monitorRule, threshold: Number(monitorRule.threshold), interval_seconds: Number(monitorRule.interval_seconds) } : undefined;
    if (monitorRule && monitorTrigger) {
      if (!publishedMonitors.some((item) => item.id === monitorRule.monitor_id && item.version === monitorRule.version)) {
        setTaskMessage("请重新选择有效的监控服务");
        return;
      }
      if (!monitorRule.threshold.trim() || !Number.isFinite(monitorTrigger.threshold) || !Number.isInteger(monitorTrigger.interval_seconds)
        || monitorTrigger.interval_seconds < 5 || monitorTrigger.interval_seconds > 86400) {
        setTaskMessage("请填写数字阈值和 5 至 86400 秒的检查间隔");
        return;
      }
    }
    const workflow = { metric, monitor_trigger: monitorTrigger, steps: proposal?.steps ?? workflowSteps.split("\n").map((step) => step.trim()).filter(Boolean), acceptance: proposal?.acceptance ?? workflowAcceptance.trim(), handoff: proposal?.handoff ?? workflowHandoff.trim() };
    const configured = workflow.steps.length || workflow.acceptance || workflow.handoff || metricConfigured || monitorTrigger;
    const workflowPrompt = configured ? `\n\n【本轮流程配置】\n步骤：\n${workflow.steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}\n验收条件：${workflow.acceptance}\n转人工条件：${workflow.handoff}\n触发转人工条件时停止后续变更，并记录证据和待决事项。` : "";
    if ((configured || action === "enqueue") && (!workflow.steps.length || !workflow.acceptance || !workflow.handoff) && !(action === "save" && monitorTrigger)) {
      setTaskMessage("请填写执行步骤、验收条件和转人工条件");
      return;
    }
    const candidate = verifyCandidate ? strategyPromptProposal ?? draft?.context?.strategy_candidate : undefined;
    let reference = linkedStrategy;
    if (reference) {
      const response = await fetch(`/api/strategies/${reference.id}/execution-reference?project_id=${encodeURIComponent(activeProjectId)}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: candidate ? JSON.stringify({ ...candidate, execution_id: currentExecution?.id }) : undefined,
      });
      const payload = await response.json();
      if (!response.ok) {
        setTaskMessage(typeof payload.detail === "string" ? payload.detail : "无法读取方案版本");
        return;
      }
      reference = payload;
    }
    const strategyBase = reference ? `\n\n【${candidate ? "待验证方案候选" : "关联方案"}】\n${reference.prompt}\n\n以本轮具体任务为准。` : "";
    const autonomyContract = autonomous ? "\n7. 自治授权：可在项目范围内直接修改或新增代码、参数、策略、脚本与工具集，并在验证有效后自动沉淀；不得越出当前项目和本地资产范围。" : "";
    const compiledPrompt = `${value.split("\n")[0]}\n\n【VisPraxis 优化执行契约 v1】\n任务类型：${modeLabel}\n用户本轮具体任务：${value}\n项目：${activeProject?.name || "当前项目"}\n可用上下文：${resourceNames}${strategyBase}\n\n必须按以下闭环推进：\n1. 现状与证据：读取项目代码、已有资源和历史结果，说明问题在哪里；不要先假设解决方案。\n2. 方案与取舍：给出优先方案、备选方案、适用条件和失败边界。\n3. 落地动作：在权限范围内完成分析、参数调整、代码修改或新增模块；无法执行时给出可直接执行的步骤。\n4. 验证：使用对应数据或测试验证，记录基线、变化、失败样本与未覆盖范围。\n5. 结论：明确本轮是否有效，产出文件或配置在哪里，是否值得设为新基准。\n6. 下一轮：提出最小且明确的后续动作，并说明是否需要更新项目策略、数据或工具。${autonomyContract}\n\n最终输出必须包含：问题、证据、方案、动作、验证、结论、产出、下一轮建议、策略变化建议。${workflowPrompt}${executionTemplate ? `\n\n【可复用执行模板】\n${executionTemplate}` : ""}`;
    const context = {
      ...currentExecution?.context,
      dispatch_snapshot: undefined, metric_result: undefined, candidate_result: undefined, monitor_check: undefined,
      strategy_candidate: candidate,
      analysis_turns: analysisTurns.filter((turn) => !turn.delivery).slice(-8).map((turn) => ({ executor: turn.executor, resumed: turn.resumed, observation: turn.observation, input: turn.input.slice(0, 1200), reply: turn.reply.slice(0, 1800) })),
      reusable_prompt: executionTemplate || undefined,
      strategy: reference,
      resources: canEditTaskCard ? taskResources : currentExecution?.context?.resources ?? [],
      trigger: { source: reference ? "strategy_chat" : "manual_chat", label: reference ? "从方案进入 Chat" : "人工从 Chat 发起" },
      optimization: { mode: optimizationMode, request: value, contract_version: 1 },
      workflow: configured ? workflow : undefined,
      authorization: { mode: autonomous ? "autonomous" : "supervised", allow_strategy_updates: autonomous, allow_capability_generation: autonomous },
    };
    const response = await fetch(draft ? `/api/executions/${draft.id}/draft` : "/api/executions", {
      method: draft ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: compiledPrompt, executor_id: activeExecutor, permission_mode: executionPermission, project_id: activeProjectId, parent_execution_id: draft ? undefined : currentExecution?.id, context }),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      setTaskMessage(typeof payload.detail === "string" ? payload.detail : "任务草稿保存失败");
      return;
    }
    const created = await response.json() as ExecutionInfo;
    const savedChat = { turns: analysisTurns, proposal: proposal ? undefined : workflowProposal, strategyProposal: strategyPromptProposal, branchId: chatBranchId };
    storeTaskChat(`vispraxis:task-chat:${activeProjectId || "workspace"}:${created.id}`, savedChat);
    if (proposal) {
      setWorkflowProposal(undefined);
      setPrompt(proposal.goal);
      setReusablePrompt(proposal.reusablePrompt);
      setWorkflowSteps(proposal.steps.join("\n"));
      setWorkflowAcceptance(proposal.acceptance);
      setWorkflowHandoff(proposal.handoff);
    }
    if (action === "save" && (proposal || verifyCandidate)) {
      openSavedCard.current = created.id === currentExecution?.id ? undefined : created.id;
      setTaskPanel("card");
    }
    setExecutions((items) => [created, ...items.filter((item) => item.id !== created.id)]);
    setDetailRevision((revision) => revision + 1);
    setSelectedExecution(created.id);
    setNewTaskResources(null);
    if (action === "save") {
      await loadExecutions(activeProjectId);
      setTaskMessage("任务配置已保存为草稿");
      return;
    }
    setPrompt("");
    const started = await fetch(`/api/executions/${created.id}/${action}`, { method: "POST" });
    if (!started.ok) { const payload = await started.json().catch(() => ({})); setTaskMessage(payload.detail || "优化任务启动失败"); await loadExecutions(); return; }
    if (monitorTrigger) setTaskPanel("run");
    setTaskMessage(action === "enqueue" ? "任务已加入值班队列" : "任务已提交给 Agent 执行");
    await loadExecutions();
  };
  const saveCard = async (action: "start" | "save" | "enqueue", card?: WorkflowProposal, verifyCandidate = useCandidate) => {
    const permission = fullAuthorization ? "workspace_write" : permissionMode;
    if (chatRunBusy || workflowAiBusy || applyingStrategyPrompt) return;
    if (card && action === "start" && !fullAuthorization && permission === "workspace_write" && !window.confirm(
      `允许 ${activeExecutor} 在「${activeProject?.name || "当前项目"}」工作区内按这条任务建议修改文件？`,
    )) return;
    setChatRunBusy(true);
    try {
      await submitDraft(action, card, verifyCandidate);
    } catch (error) {
      setTaskMessage(error instanceof Error ? error.message : "任务卡保存失败");
    } finally {
      setChatRunBusy(false);
    }
  };
  const openContextPicker = async (kind: "data" | "capability", target: "project" | "draft" = "project") => {
    setContextPicker(`${target}-${kind}`); setContextSearch("");
    setCapabilityPage(0);
    setContextOptions([]);
    if (kind === "capability") {
      setContextLoading(false);
      capabilityPickerSearch.refresh();
      return;
    }
    setContextLoading(true);
    try {
      const response = await fetch("/api/task-context/options");
      if (!response.ok) { setTaskMessage("资源上下文读取失败"); return; }
      const payload = await response.json() as { sources: ContextOption[]; datasets: ContextOption[] };
      setContextOptions([...payload.datasets, ...payload.sources]);
    } finally {
      setContextLoading(false);
    }
  };
  const toggleContext = async (option: ContextOption) => {
    if (contextPicker?.startsWith("draft-")) {
      const next = taskResources.some((item) => item.id === option.id)
        ? taskResources.filter((item) => item.id !== option.id)
        : [...taskResources, option];
      if (currentExecution?.status === "draft") setDraftResources(next);
      else setNewTaskResources(next);
      return;
    }
    const next = selectedContexts.some((item) => item.id === option.id) ? selectedContexts.filter((item) => item.id !== option.id) : [...selectedContexts, option];
    setSelectedContexts(next);
    if (!activeProjectId) return;
    const response = await fetch(`/api/projects/${activeProjectId}/context`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ context: { resources: next } }) });
    if (!response.ok) { setTaskMessage("项目资源保存失败"); return; }
    const updated = await response.json() as ProjectInfo;
    onSaveProject(updated, false);
    setTaskMessage("项目默认资源已保存");
  };
  const browseProjectDirectory = async (path?: string) => {
    if (!path) {
      const payload = await fetch("/api/filesystem/roots").then((response) => response.json()) as { items: string[] };
      setProjectRoots(payload.items); setProjectPath(""); setProjectParent(null); setProjectDirectories([]); return;
    }
    const response = await fetch(`/api/filesystem/directories?path=${encodeURIComponent(path)}`);
    if (!response.ok) { setTaskMessage("项目目录读取失败"); return; }
    const payload = await response.json() as { path: string; parent: string | null; items: { name: string; path: string }[] };
    setProjectPath(payload.path); setProjectParent(payload.parent); setProjectDirectories(payload.items);
  };
  const registerProject = async () => {
    if (!projectPath) return;
    const response = await fetch("/api/projects", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: projectPath, name: projectName || null }) });
    const payload = await response.json();
    if (!response.ok) { setTaskMessage(payload.detail || "项目添加失败"); return; }
    const project = payload as ProjectInfo;
    onSaveProject(project, true);
    setProjectPicker(false);
    setProjectName("");
  };
  const removeCurrentProject = async () => {
    if (!activeProject || removingProject || workflowAiBusy) return;
    if (!window.confirm(`移除本地项目「${activeProject.name}」？VisPraxis 中属于该项目的方案、Chat 任务和执行日志会删除，磁盘上的项目文件会保留。`)) return;
    setRemovingProject(true);
    try {
      const response = await fetch(`/api/projects/${activeProject.id}`, { method: "DELETE" });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(typeof payload.detail === "string" ? payload.detail : "项目移除失败");
      }
      onRemoveProject(activeProject);
    } catch (error) {
      setTaskMessage(error instanceof Error ? error.message : "项目移除失败");
    } finally {
      setRemovingProject(false);
    }
  };
  const changeExecution = async (execution: ExecutionInfo, action: "start" | "cancel") => {
    setTaskMessage(action === "start" ? "正在启动执行器..." : "正在停止任务...");
    const response = await fetch(`/api/executions/${execution.id}/${action}`, { method: "POST" });
    if (!response.ok) { const payload = await response.json().catch(() => ({})); setTaskMessage(payload.detail || "任务操作失败"); return; }
    setTaskMessage(action === "start" ? "任务已开始运行" : "正在停止任务");
    await loadExecutions(activeProjectId, action === "cancel");
  };
  const deleteExecution = async (execution: ExecutionInfo) => {
    if (!window.confirm(`删除任务“${execution.title}”？任务记录和本地执行日志会被移除；已经沉淀到策略的记忆不会受影响。`)) return;
    const response = await fetch(`/api/executions/${execution.id}`, { method: "DELETE" });
    if (!response.ok) { const payload = await response.json().catch(() => ({})); setTaskMessage(payload.detail || "任务删除失败"); return; }
    setSelectedExecution(undefined);
    setTaskMessage("任务已删除");
    await loadExecutions(activeProjectId);
  };
  const renameExecution = async (execution: ExecutionInfo) => {
    const title = renameValue.trim();
    if (!title) return;
    const response = await fetch(`/api/executions/${execution.id}/title`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title }) });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) { setTaskMessage(payload.detail || "任务重命名失败"); return; }
    setRenamingFamilyId(""); setRenameValue("");
    await loadExecutions(activeProjectId);
    setTaskMessage("任务名称已更新");
  };
  const learnStrategy = async (execution: ExecutionInfo) => {
    const strategyId = execution.context?.strategy?.id;
    if (!strategyId) return;
    setTaskMessage("正在将本轮结果沉淀到来源策略...");
    const response = await fetch(`/api/strategies/${strategyId}/learn/${execution.id}`, { method: "POST" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.detail || "策略记忆更新失败");
    setTaskMessage(`已沉淀到策略：${execution.context?.strategy?.name}`);
  };
  async function acceptStrategySuggestion(execution: ExecutionInfo, placement?: { target: string; name: string }) {
    if (execution.context?.strategy?.id) {
      await learnStrategy(execution);
      setStrategySync({ executionId: execution.id, name: execution.context.strategy.name });
      setDismissedStrategySuggestions((items) => new Set(items).add(execution.id));
      return;
    }
    if (!placement) {
      const response = await fetch(`/api/strategies?project_id=${encodeURIComponent(execution.project_id || activeProjectId)}`);
      const payload = await response.json().catch(() => ({})) as { items?: StrategyInfo[]; detail?: string };
      if (!response.ok) throw new Error(payload.detail || "无法读取项目业务分组");
      setSolutionPlacementError("");
      setSolutionPlacement({ parents: (payload.items || []).filter((item) => item.strategy_kind === "main"), target: "", name: "" });
      return;
    }
    const request = execution.context?.optimization?.request || execution.title;
    const candidate = placement.name.trim();
    const main = solutionPlacement?.parents.find((item) => item.id === placement.target);
    if (!candidate || (placement.target !== "new-main" && !main)) throw new Error("请先确认所属业务分组和方案名称");
    const record = executionResult?.decision_record;
    const template = execution.context?.reusable_prompt?.trim();
    const promptText = `${template ? `${template}\n\n【已验证的执行记录】\n` : ""}任务范围：${request}\n已验证动作：${record?.action || "参考本次 Chat 执行记录"}\n验证方法：${record?.validation || "按本次任务的测试与数据进行回归"}\n当前结论：${record?.conclusion || executionResult?.final_message || "保留本次执行结论"}\n再次执行时先读取最新数据与项目现状，再复用有效方法，不得无依据重复失败动作。`;
    const createResponse = await fetch("/api/strategies", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project_id: execution.project_id || activeProjectId, name: candidate, summary: `由 Chat 任务“${executionDisplayTitle(execution.title, execution)}”沉淀`, prompt: promptText, executor_id: execution.executor_id, permission_mode: execution.permission_mode, context: { resources: execution.context?.resources || [], workflow: execution.context?.workflow, reusable_prompt: template }, source_execution_id: execution.id, strategy_kind: main ? "child" : "main", parent_strategy_id: main?.id || null, method_summary: record?.action || "按任务证据持续优化", outputs: executionResult?.changed_by_execution || [] }) });
    const payload = await createResponse.json().catch(() => ({}));
    if (!createResponse.ok) throw new Error(payload.detail || "策略生成失败");
    setSolutionPlacement(undefined);
    setDismissedStrategySuggestions((items) => new Set(items).add(execution.id));
    setStrategySync({ executionId: execution.id, name: payload.name || candidate });
    setTaskMessage(`已生成${main ? ` ${main.name} 下的` : ""}策略：${candidate}`);
  }
  const duplicateExecution = async (execution: ExecutionInfo) => {
    setTaskMessage("正在复用任务快照...");
    const response = await fetch(`/api/executions/${execution.id}/duplicate`, { method: "POST" });
    if (!response.ok) { setTaskMessage("任务快照复用失败"); return; }
    const created = await response.json() as ExecutionInfo;
    await loadExecutions(activeProjectId);
    setSelectedExecution(created.id);
    setTaskMessage("已按原快照创建新草稿，可确认后运行");
  };
  const retryExecution = async (execution: ExecutionInfo) => {
    setTaskMessage("正在生成重试草稿...");
    const response = await fetch(`/api/executions/${execution.id}/retry`, { method: "POST" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) { setTaskMessage(payload.detail || "重试草稿创建失败"); return; }
    const created = payload as ExecutionInfo;
    await loadExecutions(activeProjectId);
    setSelectedExecution(created.id);
    setTaskMessage("已保留失败证据并生成重试草稿，请调整后运行");
  };
  const updateDecision = async (execution: ExecutionInfo, status: "pending" | "accepted" | "rejected") => {
    const response = await fetch(`/api/executions/${execution.id}/decision`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status, note: decisionNote }) });
    if (!response.ok) { setTaskMessage("决策记录保存失败"); return; }
    const updated = await response.json() as ExecutionInfo;
    setExecutions((items) => items.map((item) => item.id === updated.id ? updated : item));
    setExecutionLineage((items) => items.map((item) => ({ ...item, decision_status: item.id === updated.id ? status : item.decision_status, is_baseline: status === "accepted" ? item.id === updated.id : item.id === updated.id ? false : item.is_baseline })));
    setTaskMessage(status === "accepted" ? "已设为当前基准，旧版本仍保留" : status === "rejected" ? "已标记为不采用" : "已标记为待观察");
  };
  const reviewFile = async (execution: ExecutionInfo, path: string, status: "pending" | "approved" | "rejected") => {
    const response = await fetch(`/api/executions/${execution.id}/file-review`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, status }) });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) { setTaskMessage(payload.detail || "文件审核状态保存失败"); return; }
    setExecutionResult(payload as ExecutionResultInfo);
    setTaskMessage(status === "approved" ? "已标记文件通过" : status === "rejected" ? "已标记文件拒绝" : "已恢复为待审核");
  };
  const executionPermissionControls = <div className="task-permission-controls">
    <label>执行权限
      <select value={fullAuthorization ? "autonomous" : permissionMode}
        onChange={(event) => {
          const next = event.target.value;
          const autonomous = next === "autonomous";
          setFullAuthorization(autonomous);
          setPermissionMode(next === "read_only" ? "read_only" : "workspace_write");
          if (activeProjectId) window.localStorage.setItem(`vispraxis:autonomy:${activeProjectId}`, autonomous ? "full" : "supervised");
        }}>
        <option value="read_only">只读分析</option>
        <option value="workspace_write">允许修改工作区</option>
        <option value="autonomous">全权授权</option>
      </select>
    </label>
  </div>;
  const executionById = new Map(executions.map((execution) => [execution.id, execution]));
  const taskStatuses = executionFamilies.map((family) => {
    const latest = executionById.get(family.latest_id);
    const category = latest?.handoff_reason ? "attention"
      : latest?.context?.metric_result?.passed ? "verified"
      : family.latest_status === "queued" ? "queued"
      : family.running_count > 0 ? "active"
      : family.latest_status === "draft" ? "draft" : undefined;
    return { family, category };
  });
  const taskFilterMeta = [
    { id: "all", label: "全部" },
    { id: "attention", label: "待人工" },
    { id: "queued", label: "排队中" },
    { id: "active", label: "运行中" },
    { id: "verified", label: "已验收" },
    { id: "draft", label: "草稿" },
  ] as const;
  const visibleExecutionFamilies = taskStatuses.filter(({ family, category }) => {
    const query = taskQuery.trim().toLowerCase();
    return (taskFilter === "all" || category === taskFilter)
      && (!query || `${family.title} ${family.executor_id}`.toLowerCase().includes(query));
  }).map(({ family }) => family);
  const pickerSelectedContexts = contextPicker?.startsWith("draft-") ? taskResources : selectedContexts;
  const pickerLoading = pickerIsCapability ? capabilityPickerSearch.loading : contextLoading;
  const visibleContextOptions: ContextOption[] = pickerIsCapability
    ? (capabilityPickerSearch.result?.items || []).map(({ id, name, summary, type, invocation, runtime, entrypoints, source_location, monitor, redis_images, webhook }) => ({
        id, name, summary, type, kind: "capability",
        ...(!monitor && !redis_images && !webhook ? { invocation, runtime, entrypoints, source_location } : {}),
      }))
    : contextOptions.filter((option) => !contextSearch.trim() || `${option.name} ${option.summary} ${option.type || ""}`.toLowerCase().includes(contextSearch.trim().toLowerCase()));
  const optimizationModes = [
    { id: "diagnose" as const, label: "诊断", description: "先找到真实原因，不急于修改" },
    { id: "optimize" as const, label: "优化", description: "基于现状迭代并验证效果" },
    { id: "extend" as const, label: "扩展", description: "增加模块、工具或新的处理路径" },
    { id: "validate" as const, label: "验证", description: "复测已有方案并决定是否升级" },
  ];
  const detailResources = canEditTaskCard ? taskResources : currentExecution?.context?.resources ?? [];
  const cardValues: WorkflowProposal = {
    goal: prompt || (!canEditTaskCard ? currentExecution?.title || "" : ""),
    steps: workflowSteps.split("\n").map((step) => step.trim()).filter(Boolean),
    acceptance: workflowAcceptance, handoff: workflowHandoff, reusablePrompt,
  };
  const candidateResult = currentExecution?.context?.candidate_result;
  const candidate = strategyPromptProposal ?? currentExecution?.context?.strategy_candidate;
  const publishedCandidate = candidateResult?.published && currentExecution?.context?.strategy_candidate;
  const pendingSolution = publishedCandidate && publishedCandidate.version === strategyPromptProposal?.version
    && publishedCandidate.prompt === strategyPromptProposal?.prompt ? undefined : strategyPromptProposal;
  const detailGoal = canEditTaskCard ? workflowProposal?.goal || prompt.trim() || analysisTurns[0]?.input
    : currentExecution?.context?.optimization?.request || currentExecution?.title;
  const chatPermission = fullAuthorization ? "全权授权" : permissionMode === "workspace_write" ? "允许修改" : "只读分析";
  const taskPermission = currentExecution?.context?.authorization?.mode === "autonomous" ? "全权授权"
    : currentExecution?.permission_mode === "workspace_write" ? "允许修改" : "只读分析";
  const executionIsActive = !!currentExecution && ["queued", "starting", "running", "stopping"].includes(currentExecution.status);
  const latestChatTurn = analysisTurns.at(-1);
  const solutionName = linkedStrategy ? linkedStrategy.path?.join(" / ") || linkedStrategy.name : syncedStrategyName;
  const runResult = executionResult?.execution_id === currentExecution?.id ? executionResult : null;
  const metricResult = currentExecution?.context?.metric_result;
  const runTrigger = currentExecution?.context?.workflow?.monitor_trigger;
  const monitorCheck = currentExecution?.context?.monitor_check;
  const dispatchSnapshot = currentExecution?.context?.dispatch_snapshot;
  const needsHandoff = currentExecution?.handoff_reason;
  const runIssue = !needsHandoff && currentExecution?.decision_status !== "rejected"
    && currentExecution?.decision_status !== "accepted" && currentExecution?.error;
  const blockedPreflight = currentExecution?.status === "draft" && executionPreflight?.execution_id === currentExecution.id
    && !executionPreflight.ready ? executionPreflight : null;
  const showChatSuggestions = taskPanel === "chat" && !editingTurn && !workflowAiBusy;
  const chatFailure = showChatSuggestions && latestChatTurn?.delivery === "failed" ? latestChatTurn : null;
  const hasChatSuggestion = showChatSuggestions && (pendingSolution || workflowProposal);
  const canSuggestSolution = currentExecution?.status === "completed" && !!runResult && !syncedStrategyName && !candidateResult?.published
    && (!dispatchSnapshot || !!currentExecution.is_baseline) && !needsHandoff && !dismissedStrategySuggestions.has(currentExecution.id);
  const showSolutionFollowUp = taskPanel !== "run" && canSuggestSolution && metricResult?.passed;
  const versionHistory = executionLineage.some((item) => item.is_current && item.id === currentExecution?.id) ? executionLineage : [];
  const previousVersion = executionComparison?.current_id === currentExecution?.id ? executionComparison : null;
  const runLog = executionLog?.id === currentExecution?.id ? executionLog : undefined;
  const runPreflight = executionPreflight?.execution_id === currentExecution?.id ? executionPreflight : null;
  const runConclusion = runResult?.final_message?.trim() || runResult?.decision_record?.conclusion || "";
  const runDuration = currentExecution?.started_at && currentExecution.finished_at
    ? (Date.parse(currentExecution.finished_at) - Date.parse(currentExecution.started_at)) / 1000 : null;
  const runVersion = versionHistory.findIndex((item) => item.is_current) + 1;
  const runNeedsRetry = currentExecution && ["failed", "cancelled", "interrupted"].includes(currentExecution.status);
  const selectTask = (id: string) => {
    if (id !== selectedExecution) setTaskMessage("");
    setSelectedExecution(id);
  };
  const resizePane = (event: React.PointerEvent<HTMLDivElement>, side: "left" | "right") => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = side === "left" ? leftPaneWidth : rightPaneWidth;
    const move = (pointerEvent: PointerEvent) => {
      const delta = pointerEvent.clientX - startX;
      if (side === "left") setLeftPaneWidth(Math.min(380, Math.max(210, startWidth + delta)));
      else setRightPaneWidth(Math.min(420, Math.max(230, startWidth - delta)));
    };
    const stop = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", stop); };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", stop);
  };
  return (
    <div className="agent-workspace" hidden={!active} style={{ "--left-pane": `${leftPaneWidth}px`, "--right-pane": `${rightPaneWidth}px` } as React.CSSProperties}>
      <aside className="agent-rail">
        <div className="agent-brand"><span><b>视抉 <em>工作台</em></b><small>VisPraxis Workspace</small></span></div>
        <header><span><FolderTree size={18} /></span><div><b>本地项目</b><small>导入、切换或移除项目</small></div><button title="添加本地项目" aria-label="添加本地项目" disabled={removingProject} onClick={() => { setProjectPicker(true); browseProjectDirectory(); }}><Plus size={15} /></button></header>
        <div className="project-switch">
          <FolderTree size={13} /><span>当前项目</span>
          <select aria-label="当前项目" title={activeProject?.path} value={activeProjectId} disabled={!activeProject || removingProject} onChange={(event) => onSelectProject(event.target.value)}>
            {!activeProject && <option value="">{projectStatus === "loading" ? "正在读取项目" : projectStatus === "error" ? "项目读取失败" : "尚未导入项目"}</option>}
            {projects.map((project) => <option value={project.id} key={project.id} title={project.path}>{project.name}</option>)}
          </select>
          {activeProject && <>
            <small title={activeProject.path}>{activeProject.git_branch || "本地目录"} · {executionFamilies.length} 个任务</small>
            <button type="button" className="btn project-remove" disabled={removingProject || workflowAiBusy} aria-label="移除当前项目" title="移除当前项目" onClick={removeCurrentProject}><Trash2 size={13} /></button>
          </>}
        </div>
        <div className="project-resource-summary"><button onClick={openData}><Database size={12} /><span><b>数据资产</b><small>AI 按需匹配</small></span></button><button onClick={openCapabilities}><Boxes size={12} /><span><b>能力资产</b><small>Agent 按需调用</small></span></button></div>
        <div className="task-browser-tools">
          <label><Search size={13} /><input value={taskQuery} onChange={(event) => setTaskQuery(event.target.value)} placeholder="检索任务" />{taskQuery && <button title="清空检索" onClick={() => setTaskQuery("")}><X size={11} /></button>}</label>
          <div>{taskFilterMeta.map((item) => <button className={taskFilter === item.id ? "active" : ""} onClick={() => setTaskFilter(item.id)} key={item.id}>{item.label}<em>{item.id === "all" ? executionFamilies.length : taskStatuses.filter((task) => task.category === item.id).length}</em></button>)}</div>
        </div>
        <button className={`task-session ${!currentExecution ? "active" : ""}`} disabled={!activeProject || removingProject} onClick={beginNewChat}><i /><span><b>新任务</b><small>尚未开始执行</small></span></button>
        <div className="task-session-list">{visibleExecutionFamilies.map((family) => { const latest = executionById.get(family.latest_id); const active = !!selectedExecution && family.version_ids.includes(selectedExecution); const conciseTitle = executionDisplayTitle(family.title, latest); const isRenaming = renamingFamilyId === family.id; return <div className={`task-session ${active ? "active" : ""}`} key={family.id}><button onClick={() => selectTask(family.latest_id)}><i className={family.latest_status} /><span>{isRenaming ? <input className="task-rename-input" autoFocus value={renameValue} maxLength={80} onClick={(event) => event.stopPropagation()} onChange={(event) => setRenameValue(event.target.value)} onKeyDown={(event) => { event.stopPropagation(); if (event.key === "Enter" && latest) renameExecution(latest); if (event.key === "Escape") setRenamingFamilyId(""); }} /> : <b title={family.title}>{conciseTitle}</b>}<small>{family.executor_id} · {family.version_count} 个版本 · {latest?.handoff_reason ? "待人工" : latest?.context?.metric_result?.passed ? "已验收" : family.baseline_version ? `基准 V${family.baseline_version}` : executionStatusLabels[family.latest_status]}</small></span></button>{latest && isRenaming ? <button className="task-edit active" title="保存名称" onClick={() => renameExecution(latest)}><Check size={11} /></button> : latest && <button className="task-edit" title="重命名任务" onClick={() => { setRenamingFamilyId(family.id); setRenameValue(conciseTitle); }}><Pencil size={11} /></button>}{latest && ["queued", "starting", "running"].includes(latest.status) && <button className="task-run stop" title="停止任务" onClick={() => changeExecution(latest, "cancel")}><X size={12} /></button>}{latest && !["queued", "starting", "running", "stopping"].includes(latest.status) && <button className="task-delete" title={latest.status === "draft" ? "删除草稿任务" : "删除任务记录"} onClick={() => deleteExecution(latest)}><Trash2 size={11} /></button>}</div>; })}{executionFamilies.length > 0 && visibleExecutionFamilies.length === 0 && <div className="task-browser-empty"><Search size={16} /><b>没有匹配任务</b><small>调整检索词或状态筛选</small></div>}</div>
        <footer><span><HardDrive size={13} />所有记录仅保存在本机</span></footer>
      </aside>

      <div className="pane-resizer" role="separator" aria-label="调整任务列表宽度" onPointerDown={(event) => resizePane(event, "left")} />

      <section data-panel={taskPanel} className={`agent-chat ${!currentExecution ? "empty" : currentExecution.status === "draft" ? "editing-draft" : ""}`}>
        <header>
          <div><span><Terminal size={17} /></span><div><b title={currentExecution?.title || "新任务"}>{currentExecution ? executionDisplayTitle(currentExecution.title, currentExecution) : "新任务"}</b><small title={activeProject?.path || ""}>{currentExecution ? `${activeProject?.name || "本地项目"} · ${executionStatusLabels[currentExecution.status]}` : activeProject ? `基于 ${activeProject.name} 创建任务` : "先选择本地项目，再描述任务"}</small></div></div>
          <div className="executor-switch">
            {executors.map((executor) => {
              const session = branchSessions.find((item) => item.executor === executor.id);
              return (
              <button key={executor.id} className={participants.includes(executor.id) ? "active" : ""}
                aria-pressed={participants.includes(executor.id)}
                disabled={!executor.available || workflowAiBusy || restoringChat}
                title={!executor.available ? `未检测到 ${executor.name}，将自动重新检测` : workflowAiBusy ? "本轮对话正在执行，结束后可切换" : session ? `会话 ID ${session.id}` : executor.description}
                onClick={() => {
                  if (taskPanel !== "chat") { setActiveExecutor(executor.id); setPeers([]); return; }
                  if (executor.id === activeExecutor) {
                    if (peers.length) { setActiveExecutor(peers[0]); setPeers(peers.slice(1)); }
                  } else {
                    setPeers(peers.includes(executor.id) ? peers.filter((id) => id !== executor.id) : [...peers, executor.id]);
                  }
                }}>
                <i className={executor.available ? "online" : ""} />
                <span>{executor.name}{session && <small>{session.id.slice(-8)}</small>}</span>
              </button>
              );
            })}
          </div>
        </header>
        <nav className="task-panel-tabs workspace-view-tabs" aria-label="任务工作区">
          <button type="button" className="btn" aria-pressed={taskPanel === "chat"} onClick={() => setTaskPanel("chat")}><Terminal size={13} />Chat</button>
          <button type="button" className="btn" aria-pressed={taskPanel === "card"} onClick={() => setTaskPanel("card")}><FileCheck2 size={13} />任务卡</button>
          <button type="button" className="btn" aria-pressed={taskPanel === "run"} disabled={!currentExecution} onClick={() => setTaskPanel("run")}><Activity size={13} />运行记录</button>
          {taskPanel === "chat" && <button type="button" className="btn activity-toggle" aria-expanded={activityOpen}
            onClick={() => setActivityOpen(!activityOpen)}>协作进度</button>}
          {taskPanel === "chat" && meetingMode && <span className="native-session">头脑风暴 · {participants.length} 人
            <button className="btn" disabled={workflowAiBusy} onClick={() => setPeers([])}>仅保留 {executors.find((item) => item.id === activeExecutor)?.name}</button>
          </span>}
          {taskPanel === "chat" && !meetingMode && nativeSession && <span className="native-session" title={nativeSession.id}>
            {activeExecutor === "codex" && /^[a-f0-9-]{36}$/i.test(nativeSession.id)
              ? <a href={`codex://threads/${nativeSession.id}`}>打开 Codex 会话</a>
              : <span>已关联会话</span>}
            <button type="button" className="btn" title="复制会话 ID" onClick={() => {
              void navigator.clipboard.writeText(nativeSession.id).then(() => setTaskMessage("已复制会话 ID"), () => setTaskMessage(nativeSession.id));
            }}>{nativeSession.id.slice(-8)}</button>
          </span>}
        </nav>
        {currentExecution && taskPanel === "run" && <div className="run-record" key={currentExecution.id}>
          <section className="run-section run-summary">
            <header>
              <div className="run-controls">
                <strong className="run-state" data-status={currentExecution.status}>{executionStatusLabels[currentExecution.status]}</strong>
                {runVersion > 0 && <b>V{runVersion}</b>}
                {!!currentExecution.is_baseline && <b>当前基准</b>}
                {needsHandoff && <b className="run-warning">待人工处理</b>}
                {currentExecution.decision_status === "rejected" && <b>不采用</b>}
              </div>
              <div className="run-controls">
                <button className="btn" onClick={() => setTaskPanel("chat")}>继续对话</button>
                {canEditTaskCard && <button className="btn" onClick={() => setTaskPanel("card")}>编辑任务卡</button>}
                {runNeedsRetry && <button className="btn" onClick={() => retryExecution(currentExecution)}>生成重试草稿</button>}
                {currentExecution.status === "completed" && <button className="btn" onClick={() => duplicateExecution(currentExecution)}>再次执行 · 新草稿</button>}
              </div>
            </header>
            <h3>{currentExecution.context?.optimization?.request || currentExecution.title}</h3>
            <div className="run-meta">
              <span>{executors.find((item) => item.id === currentExecution.executor_id)?.name || currentExecution.executor_id}</span>
              <span>{taskPermission}</span>
              {currentExecution.run_session_id && <span title={currentExecution.run_session_id}>
                {currentExecution.run_resumed ? "续接执行会话" : "新执行会话"} · {currentExecution.run_session_id.slice(-8)}
              </span>}
              {currentExecution.started_at && <time dateTime={currentExecution.started_at}>开始于 {new Date(currentExecution.started_at).toLocaleString()}</time>}
              {runDuration != null && runDuration >= 0 && <span>耗时 {runDuration.toFixed(1)} 秒</span>}
              {runResult?.exit_code != null && <span>退出码 {runResult.exit_code}</span>}
            </div>
            {taskMessage && (executionIsActive || !["任务已加入值班队列", "任务已提交给 Agent 执行"].includes(taskMessage)) && <p role="status">{taskMessage}</p>}
            {runLog?.error && <div className="run-controls">
              <span className="run-warning">{runLog.error}</span>
              <button className="btn" onClick={() => setDetailRevision((revision) => revision + 1)}>重新加载</button>
            </div>}
            {currentExecution.status === "draft" && <div className="run-preflight">
              <header>
                <b>运行前检查 · {!runPreflight ? "等待结果" : runPreflight.ready ? "通过" : "存在阻断项"}</b>
                <button className="btn" onClick={() => setDetailRevision((revision) => revision + 1)}>重新检查</button>
              </header>
              {runPreflight?.checks.map((check) => <div key={check.id}>
                <b className={check.ok ? "run-success" : "run-warning"}>{check.ok ? "通过" : "失败"} · {check.label}</b>
                <span>{check.detail}</span>
              </div>)}
              {runPreflight?.missing_resources.map((item) => <p key={item.id}>缺失资源 · {item.name} · {item.path}</p>)}
              {runPreflight?.warnings.map((warning) => <p key={warning}>{warning}</p>)}
            </div>}
            {runTrigger && currentExecution.status !== "draft" && <MonitorStatus rule={runTrigger} check={monitorCheck} />}
            {metricResult && <div className="run-outcome">
              <b className={metricResult.passed ? "run-success" : "run-warning"}>
                {metricResult.passed ? "指标验收通过" : metricResult.value == null ? "指标未核验" : "指标未通过"}
              </b>
              <span>{metricResult.detail}</span>
            </div>}
            {candidateResult && <p className={candidateResult.published ? "run-success" : "run-warning"}>{candidateResult.detail}</p>}
            {currentExecution.context?.strategy_candidate && !candidateResult && <p>使用方案候选 · {currentExecution.context.strategy_candidate.reason}</p>}
            {(needsHandoff || currentExecution.error) && (needsHandoff || currentExecution.error) !== metricResult?.detail &&
              <p className="run-warning">{needsHandoff || currentExecution.error}</p>}
            {needsHandoff && currentExecution.context?.workflow?.acceptance && <p>验收条件 · {currentExecution.context.workflow.acceptance}</p>}
          </section>
          {runConclusion && runConclusion !== currentExecution.error && <section className="run-section">
            <b>{currentExecution.status === "completed" ? "执行结论" : "最后回复"}</b>
            <ChatReply text={runConclusion} />
          </section>}
          {runResult && <RunChanges result={runResult} onReview={(path, status) => void reviewFile(currentExecution, path, status)} />}
          {runResult && <section className="run-section run-decision">
            <b>采用情况</b>
            <input aria-label="决策说明" value={decisionNote} onChange={(event) => setDecisionNote(event.target.value)} maxLength={500} placeholder="记录采用或放弃的原因（可选）" />
            <div className="run-controls">
              <button className="btn" aria-pressed={currentExecution.decision_status === "pending"} onClick={() => updateDecision(currentExecution, "pending")}>待观察</button>
              {currentExecution.status === "completed" && <button className="btn" aria-pressed={!!currentExecution.is_baseline} onClick={() => updateDecision(currentExecution, "accepted")}>{needsHandoff ? "确认验收并采用" : "设为基准"}</button>}
              <button className="btn" aria-pressed={currentExecution.decision_status === "rejected"} onClick={() => updateDecision(currentExecution, "rejected")}>不采用</button>
            </div>
            {syncedStrategyName && <p>已回写方案 · {syncedStrategyName}</p>}
            {canSuggestSolution && <div className="run-controls">
              <button className="btn" onClick={() => void acceptStrategySuggestion(currentExecution).catch((error) => setTaskMessage(error instanceof Error ? error.message : "方案回写失败"))}>
                {linkedStrategy ? "写入方案迭代记录" : "生成方案"}
              </button>
              {!fullAuthorization && <button className="btn" onClick={() => setDismissedStrategySuggestions((items) => new Set(items).add(currentExecution.id))}>暂不处理</button>}
            </div>}
          </section>}
          <RunLog events={runLog?.events ?? []} active={executionIsActive} conclusion={runConclusion} />
          <RunSnapshot execution={currentExecution} />
        </div>}
        {taskPanel !== "run" && <section className={`chat-composer task-config-panel ${taskPanel === "chat" ? "task-chat-panel" : ""}`}>
          {canEditTaskCard && taskPanel === "card" && <>
          <div className="optimization-mode-picker">{optimizationModes.map((mode) => <button className={optimizationMode === mode.id ? "active" : ""} title={mode.description} onClick={() => setOptimizationMode(mode.id)} key={mode.id}>{mode.label}</button>)}</div>
          <div className="task-config">
            <h2>核心任务与授权</h2>
            <small>{linkedStrategy ? `关联方案：${linkedStrategy.path?.join(" / ") || linkedStrategy.name}` : "新业务线验证后，可从执行结果生成方案。"}</small>
            {candidate && <div className="task-card-candidate">
              <label><input type="checkbox" checked={useCandidate} onChange={(event) => setUseCandidate(event.target.checked)} />使用方案候选进行验证</label>
              {useCandidate && <small>加入队列并配置指标后，全权授权下验收通过才会自动发布。</small>}
            </div>}
            <p>{currentExecution?.context?.strategy?.name || activeProject?.name || "当前工作区"}</p>
            <div className="task-config-resources">
              {taskResources.map((resource) => <span key={resource.id}>{resource.name}</span>)}
                <button type="button" className="btn" onClick={() => openContextPicker("data", "draft")}>选择数据</button>
                <button type="button" className="btn" onClick={() => openContextPicker("capability", "draft")}>选择能力</button>
              <button type="button" className="btn" onClick={openData}>数据中心</button>
              <button type="button" className="btn" onClick={openCapabilities}>能力中心</button>
            </div>
          <label>任务目标<textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="描述本轮要处理的问题或希望达到的结果" /></label>
            <details open={!!reusablePrompt}>
              <summary>供后续 AI 复用的标准提示词</summary>
              <textarea aria-label="标准提示词" value={reusablePrompt} onChange={(event) => setReusablePrompt(event.target.value)} rows={4} />
            </details>
            <label>执行步骤（每行一步）<textarea value={workflowSteps} onChange={(event) => setWorkflowSteps(event.target.value)} rows={3} /></label>
            <div className="task-card-conditions">
              <label>验收条件<textarea value={workflowAcceptance} onChange={(event) => setWorkflowAcceptance(event.target.value)} rows={2} /></label>
              <label>转人工条件<textarea value={workflowHandoff} onChange={(event) => setWorkflowHandoff(event.target.value)} rows={2} /></label>
            </div>
            <MonitorCondition items={publishedMonitors.filter((item) => item.kind !== "usage")} value={monitorRule} onChange={setMonitorRule} />
            <details>
              <summary>指标验收（可选，仅值班任务）</summary>
              <label>项目内 JSON 路径<input value={metricFile} onChange={(event) => setMetricFile(event.target.value)} placeholder="reports/metrics.json" /></label>
              <label>指标字段<input value={metricKey} onChange={(event) => setMetricKey(event.target.value)} placeholder="accuracy" /></label>
              <label>比较方式<select value={metricOperator} onChange={(event) => setMetricOperator(event.target.value as ">=" | "<=")}><option value=">=">大于等于</option><option value="<=">小于等于</option></select></label>
              <label>阈值<input type="number" step="any" value={metricThreshold} onChange={(event) => setMetricThreshold(event.target.value)} /></label>
            </details>
          </div>

          <div><span>{executionPermissionControls}</span><small>{taskMessage || (currentExecution?.status === "draft" && currentExecution.context?.strategy ? "请补充本轮具体任务后发送" : `AI 自动匹配全局资产 · ${executors.find((item) => item.id === activeExecutor)?.name || "未检测到 CLI"}`)}</small><div className="task-submit-actions">
            <button type="button" className="btn" disabled={!prompt.trim() || workflowAiBusy || chatRunBusy} onClick={() => void saveCard("save")}>保存草稿</button>
            <button type="button" className="btn" disabled={!prompt.trim() || workflowAiBusy || chatRunBusy || !!monitorRule} onClick={() => void saveCard("start")}>立即运行</button>
            <button type="button" className="btn primary" disabled={!prompt.trim() || workflowAiBusy || chatRunBusy} onClick={() => void saveCard("enqueue")}>加入值班队列</button>
          </div></div>
          </>}
          {taskPanel === "card" && !canEditTaskCard && currentExecution && <div className="task-config">
            <h2>本次运行的任务卡</h2>
            <p>{currentExecution.context?.optimization?.request || currentExecution.title}</p>
            {currentExecution.context?.workflow && <>
              <ol>{currentExecution.context.workflow.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
              <p><b>验收条件</b> {currentExecution.context.workflow.acceptance}</p>
              <p><b>转人工条件</b> {currentExecution.context.workflow.handoff}</p>
            </>}
            {currentExecution.context?.reusable_prompt && <details>
              <summary>标准提示词</summary>
              <pre className="task-card-template">{currentExecution.context.reusable_prompt}</pre>
            </details>}
            <button type="button" className="btn" onClick={() => setTaskPanel("chat")}>继续在 Chat 中补充</button>
          </div>}
          {taskPanel === "chat" && <div className="task-analysis-chat">
            <header className="task-chat-header">
              <div><h2>任务对话</h2><small>{currentExecution?.context?.strategy?.name || activeProject?.name || "当前工作区"}</small></div>
              {executions.length > 0 && <details className="chat-task-tools">
                <summary>操作已有任务</summary>
                <div className="chat-task-actions">
              <label>选择任务<select value={chatTaskId} onChange={(event) => setChatTaskId(event.target.value)}>
                <option value="">选择当前项目中的任务</option>
                {executions.map((item) => <option key={item.id} value={item.id}>{executionDisplayTitle(item.title, item)}</option>)}
              </select></label>
              {chatTask && <>
                <button type="button" className="btn" onClick={() => selectTask(chatTask.id)}>打开任务</button>
                <button type="button" className="btn" onClick={() => duplicateExecution(chatTask)}>复用为草稿</button>
                {["failed", "cancelled", "interrupted"].includes(chatTask.status) && <button type="button" className="btn" onClick={() => retryExecution(chatTask)}>生成重试草稿</button>}
                {["queued", "running"].includes(chatTask.status) && <button type="button" className="btn" onClick={() => {
                  if (window.confirm(`停止任务“${executionDisplayTitle(chatTask.title, chatTask)}”？`)) void changeExecution(chatTask, "cancel");
                }}>停止任务</button>}
              </>}
                </div>
              </details>}
            </header>
            <p className="chat-strategy-link">{linkedStrategy
              ? `本轮优化「${linkedStrategy.path?.join(" / ") || linkedStrategy.name}」。验证后将结论回写到来源策略。`
              : "如果确认这是新业务线，验证后请从执行结果生成新策略。"}</p>
            <div className="task-analysis-history" ref={chatHistoryRef} role="log" aria-label="任务对话记录">
              {!analysisTurns.length && !workflowAiBusy && <div className="task-chat-empty">
                <div className="task-chat-portal" aria-hidden="true"><span className="sidebar-mascot" /></div>
                <h3>想解决什么问题？</h3>
                <p>告诉 AI 你看到的现象、想达到的结果，或者手头有哪些样本。</p>
              </div>}
              {analysisTurns.map((turn, index) => <div className="task-analysis-turn" key={index} data-turn={index}>
                <div className="task-analysis-user">
                  <p>{turn.input}</p>
                  <button type="button" className="chat-edit-message" disabled={workflowAiBusy || turn.delivery === "pending"} onClick={() => editChatTurn(index)}>编辑重发</button>
                </div>
                <div className="task-analysis-ai">
                  {turn.participants ? <><small>头脑风暴 · {turn.participants.length} 人</small><MeetingHistory turn={turn} executors={executors} /></> :
                    <small>{executors.find((item) => item.id === turn.executor)?.name ?? (turn.executor === "codex" ? "Codex CLI" : turn.executor || "AI 分析")}{turn.resumed ? " · 已续接会话" : ""}{turn.handoff_count ? ` · 补充 ${turn.handoff_count} 轮对话` : ""}</small>}
                  <ChatExecutionEvents turn={turn} />
                  {turn.observation && <div className="chat-observation">
                    <ObservationText sample={turn.observation} />
                    {typeof turn.observation.value === "number" && canEditTaskCard && !workflowAiBusy && <button type="button" className="btn" onClick={() => {
                      const sample = turn.observation!;
                      setMonitorRule({ monitor_id: sample.id, version: sample.version, operator: "<", threshold: "", interval_seconds: "60" });
                      setTaskPanel("card");
                    }}>设置触发条件</button>}
                  </div>}
                  {turn.delivery && turn.events?.at(-1)?.kind === "delta" && <ChatReply text={turn.events.at(-1)?.text || ""} />}
                  {turn.delivery === "pending" && !turn.participants && turn.events?.at(-1)?.kind !== "delta" && <small role="status">正在等待回复…</small>}
                  {turn.delivery === "failed" && <small role="alert">{turn.error || "发送失败，可以编辑重发"}</small>}
                  {!turn.delivery && !turn.meeting?.some((entry) => entry.stage === "待确认" && entry.text === turn.reply) && <ChatReply text={turn.reply} />}
                </div>
              </div>)}
              {pendingSolution && !editingTurn && <section className="task-chat-strategy-change">
                <b>方案变更草稿 · {solutionName}</b>
                <p>{pendingSolution.reason}</p>
                <details ref={chatSolutionPreviewRef}><summary>查看修改前后</summary>
                  <p>原版本 · {pendingSolution.version}</p>
                  <SolutionPromptDiff {...pendingSolution} />
                </details>
                <div className="chat-task-actions">
                  <button type="button" className="btn primary" disabled={applyingStrategyPrompt || workflowAiBusy || chatRunBusy || executionIsActive} onClick={() => {
                    if (canEditTaskCard) {
                      setUseCandidate(true);
                      setTaskPanel("card");
                    } else void saveCard("save", undefined, true);
                  }}>{canEditTaskCard ? "用候选验证" : "创建下一版验证任务"}</button>
                  <button type="button" className="btn" disabled={applyingStrategyPrompt || workflowAiBusy || chatRunBusy || executionIsActive} onClick={applyStrategyPromptProposal}>{applyingStrategyPrompt ? "正在发布…" : "手动发布到方案"}</button>
                </div>
              </section>}
              {workflowProposal && !editingTurn && <div ref={chatTaskProposalRef}>
                <TaskProposalPreview key={workflowProposal.turnIndex} current={cardValues} proposal={workflowProposal}
                  busy={workflowAiBusy || chatRunBusy || applyingStrategyPrompt || executionIsActive} canRun={!executionIsActive && !monitorRule}
                  onApply={(card, run) => void saveCard(run ? "start" : "save", card)} />
              </div>}
            </div>
            {!canEditTaskCard && currentExecution && <div className={`chat-run-status ${currentExecution.status}`} role="status" aria-live="polite">
              <div>
                <strong>{currentExecution.handoff_reason ? "待人工处理" : executionStatusLabels[currentExecution.status]}</strong>
                <span>{executors.find((item) => item.id === currentExecution.executor_id)?.name || currentExecution.executor_id}</span>
                {currentExecution.finished_at && <time dateTime={currentExecution.finished_at}>
                  结束于 {new Date(currentExecution.finished_at).toLocaleTimeString()}
                </time>}
                {currentExecution.handoff_reason || currentExecution.error || currentExecution.context?.metric_result ? <p>
                  {currentExecution.handoff_reason || currentExecution.error || currentExecution.context?.metric_result?.detail}
                </p> : !executionIsActive && runResult?.status === currentExecution.status && <p>
                  修改 {runResult.changed_by_execution?.length ?? runResult.newly_changed_files.length} 个文件
                  {runResult.exit_code != null ? ` · 退出码 ${runResult.exit_code}` : ""}
                </p>}
              </div>
              <button type="button" className="btn" onClick={() => setTaskPanel("run")}>查看运行记录</button>
            </div>}
            <div className="task-chat-composer">
              {editingTurn && <div className="chat-edit-notice">
                <small role="status">编辑第 {editingTurn.index + 1} 轮。重发会替换这一轮及之后的对话。</small>
                <button type="button" className="btn" onClick={() => {
                  setAnalysisMessage(editingTurn.previousInput);
                  setEditingTurn(undefined);
                }}>取消编辑</button>
              </div>}
              {analysisError ? <p role="alert">{analysisError}</p> : taskMessage && (canEditTaskCard || !["任务已提交给 Agent 执行", "任务已加入值班队列"].includes(taskMessage)) && <small role="status">{taskMessage}</small>}
              <form onSubmit={(event) => { event.preventDefault(); void analyzeWorkflow(); }}>
                <textarea ref={chatInputRef} aria-label="给 AI 的消息" disabled={!activeProject || removingProject} value={analysisMessage} onChange={(event) => setAnalysisMessage(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                      event.preventDefault();
                      void analyzeWorkflow();
                    }
                  }}
                  placeholder={!activeProject ? "导入本地项目后开始 Chat" : analysisTurns.length ? "补充条件、回答问题或调整方案" : "描述问题，让 AI 帮你拆解成任务"} rows={2} />
                <div>
                  <small>Enter 发送 · Shift+Enter 换行</small>
                  {workflowAiBusy && <button type="button" className="btn" onClick={() => {
                    const active = workflowAiRequest.current;
                    if (active) {
                      manuallyStoppedChat.current = active;
                      active.abort();
                    }
                  }}>停止本轮</button>}
                  <button type="button" className="btn" disabled={!!editingTurn || workflowAiBusy || !analysisTurns.some((turn) => !turn.delivery)} onClick={() => void analyzeWorkflow("task")}>整理任务卡</button>
                  {linkedStrategy && <button type="button" className="btn" disabled={!!editingTurn || workflowAiBusy || !analysisTurns.some((turn) => !turn.delivery)} onClick={() => void analyzeWorkflow("solution")}>整理方案变更</button>}
                  <button type="submit" className="btn primary" disabled={!activeProject || removingProject || workflowAiBusy || restoringChat || !analysisMessage.trim() || !participants.every((id) => executors.some((item) => item.id === id && item.available))}>
                    <Send size={14} />{editingTurn ? "确认重发" : meetingMode ? "发起讨论" : "发送"}{fullAuthorization || permissionMode === "workspace_write" ? meetingMode ? " · 独立副本" : "并允许修改" : ""}
                  </button>
                </div>
              </form>
              <div className="chat-permission-row">
                {executionPermissionControls}
                {meetingMode && <small>并行分工 · 写入仅限独立副本</small>}
                {publishedMonitors.length > 0 && <label className="chat-model-setting">监控
                    <select aria-label="本轮监控服务" value={monitorId} disabled={workflowAiBusy} onChange={(event) => {
                      setMonitorId(event.target.value);
                      setReport({ query: "health", at: "" });
                    }}>
                      <option value="">本轮不读取</option>
                      {publishedMonitors.map((item) => <option key={item.id} value={item.id}>{item.name}{item.field ? ` · ${item.field}` : ""}</option>)}
                    </select>
                  </label>}
                {reportSelected && <ReportSelector {...report} disabled={workflowAiBusy} change={(query, at) => setReport({ query, at })} />}
                {monitors.error && <small>{monitors.error}</small>}
                <label><input type="checkbox" checked={attachChatContext} onChange={(event) => setAttachChatContext(event.target.checked)} disabled={!currentExecution} /> 本轮附带已保存的任务与方案</label>
                <details className="member-settings">
                  <summary><b>本轮设置</b>
                    {participants.map((id) => <span key={id}>{id === "codex" ? `Codex · ${codexModel || "默认"} / ${codexEffort || "默认"}`
                      : id === "claude" ? `CC · ${claudeModel || "默认"} / ${claudeEffort || "默认"}` : "DSH · 本地配置"}</span>)}
                  </summary>
                  <fieldset disabled={workflowAiBusy}>
                {participants.includes("codex") && <div className="member-settings-row">
                  <b>Codex</b>
                  <label className="chat-model-setting">模型 {codexCatalogFailed
                    ? <input value={codexModel} onChange={(event) => { setCodexModel(event.target.value); setCodexEffort(""); }} placeholder="默认或输入模型 ID" maxLength={100} />
                    : <select aria-label="Codex 模型" value={codexModel} onChange={(event) => { setCodexModel(event.target.value); setCodexEffort(""); }}>
                      <option value="">Codex 默认</option>
                      {codexModels.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
                    </select>}</label>
                  <label className="chat-model-setting">推理强度
                    <select aria-label="Codex 推理强度" value={codexEffort} onChange={(event) => setCodexEffort(event.target.value)} disabled={!codexEfforts.length}>
                      <option value="">默认{selectedCodexModel?.default_effort && ` · ${selectedCodexModel.default_effort}`}</option>
                      {codexEfforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
                    </select>
                  </label>
                  {codexCatalogFailed && <small>模型列表读取失败，可沿用 Codex 默认配置。</small>}
                </div>}
                {participants.includes("claude") && <div className="member-settings-row">
                  <b>Claude Code</b>
                  <label className="chat-model-setting">模型
                    <select aria-label="Claude Code 模型" value={claudeModel} onChange={(event) => setClaudeModel(event.target.value)}>
                      <option value="">Claude 默认</option>
                      {["sonnet", "opus", "haiku"].map((model) => <option key={model} value={model}>{model}</option>)}
                    </select>
                  </label>
                  <label className="chat-model-setting">推理强度
                    <select aria-label="Claude Code 推理强度" value={claudeEffort} onChange={(event) => setClaudeEffort(event.target.value)}>
                      <option value="">默认</option>
                      {["low", "medium", "high", "xhigh", "max"].map((effort) => <option key={effort} value={effort}>{effort}</option>)}
                    </select>
                  </label>
                </div>}
                {participants.includes("dsh") && <div className="member-settings-row"><b>DSH</b><small>模型与推理强度由 DSH 本地配置管理</small></div>}
                  </fieldset>
                </details>
              </div>
            </div>
          </div>}
        </section>}
      </section>

      <div className="pane-resizer right" role="separator" aria-label="调整信息面板宽度" onPointerDown={(event) => resizePane(event, "right")} />

      <aside className={`workspace-context${activityOpen ? " activity-open" : ""}`} aria-label="本轮状态">
        <header><b>{taskPanel === "chat" ? "对话记录" : "本轮状态"}</b>
          <button className="btn activity-toggle" onClick={() => setActivityOpen(false)}>关闭</button>
        </header>
        {taskPanel === "chat" && <ChatActivity key={taskChatKey} turns={analysisTurns} executors={executors}
          jump={(index, stage) => {
            setActivityOpen(false);
            const turn = chatHistoryRef.current?.querySelector<HTMLElement>(`[data-turn="${index}"]`);
            const entry = stage && Array.from(turn?.querySelectorAll<HTMLDetailsElement>("[data-stage]") || [])
              .find((item) => item.dataset.stage === stage);
            if (entry) entry.open = true;
            (entry || turn)?.scrollIntoView({ block: "start" });
          }} />}
        {currentExecution && currentExecution.status !== "draft" && <section className="task-context-progress">
          <h3><Activity size={15} />任务运行</h3>
          <dl className="task-context-status" role="status">
            <div>
              <dt>任务运行</dt><dd data-state={needsHandoff ? "failed" : currentExecution.status}>{needsHandoff ? "待人工" : executionStatusLabels[currentExecution.status]}</dd>
            </div>
          </dl>
          {metricResult && <div className="task-context-result">
            <b>{metricResult.passed ? "指标验收通过" : metricResult.value != null ? "指标未通过" : "指标未核验"}</b>
            {metricResult.detail !== needsHandoff && <p>{metricResult.detail}</p>}
          </div>}
          {runTrigger && <MonitorStatus rule={runTrigger} check={monitorCheck} />}
          {runResult && <p>本次修改 {runResult.changed_by_execution?.length ?? runResult.newly_changed_files.length} 个文件{runResult.exit_code != null ? ` · 退出码 ${runResult.exit_code}` : ""}</p>}
          {!needsHandoff && !runIssue && !showSolutionFollowUp && taskPanel !== "run" &&
            <button type="button" className="btn" onClick={() => setTaskPanel("run")}>查看运行记录</button>}
        </section>}
        {(needsHandoff || runIssue || blockedPreflight || chatFailure || hasChatSuggestion || showSolutionFollowUp) && <section className="task-context-next">
          <h3><CircleAlert size={15} />下一步</h3>
          {(needsHandoff || runIssue) && <div className="task-context-item">
            <b>{needsHandoff ? "需要人工处理" : "检查任务执行"}</b>
            <p>{needsHandoff || runIssue}</p>
            {taskPanel !== "run" && <button type="button" className="btn" onClick={() => setTaskPanel("run")}>查看运行记录</button>}
          </div>}
          {chatFailure && <div className="task-context-item">
            <b>本轮 Chat 未完成</b>
            {chatFailure.error && <p>{chatFailure.error}</p>}
            <button type="button" className="btn" onClick={() => editChatTurn(analysisTurns.length - 1)}>编辑重发本轮</button>
          </div>}
          {blockedPreflight && <div className="task-context-item">
            <b>已保存任务的预检未通过</b>
            <p>{blockedPreflight.checks.filter((check) => !check.ok).map((check) => check.label).join("、")}</p>
            {blockedPreflight.missing_resources.length > 0 && <p>资源缺失：{blockedPreflight.missing_resources.slice(0, 2).map((resource) => resource.name).join("、")}{blockedPreflight.missing_resources.length > 2 ? ` 等 ${blockedPreflight.missing_resources.length} 项` : ""}</p>}
            {taskPanel !== "run" && <button type="button" className="btn" onClick={() => setTaskPanel("run")}>查看预检详情</button>}
          </div>}
          {showChatSuggestions && pendingSolution && <div className="task-context-item">
            <b>有方案变更建议</b>
            <button type="button" className="btn" onClick={() => {
              const preview = chatSolutionPreviewRef.current;
              if (!preview) return;
              preview.open = true;
              preview.querySelector("summary")?.focus();
            }}>查看方案变更</button>
          </div>}
          {showChatSuggestions && workflowProposal && <div className="task-context-item">
            <b>有任务卡建议</b>
            <button type="button" className="btn" onClick={() => chatTaskProposalRef.current?.querySelector("button")?.focus()}>查看任务卡建议</button>
          </div>}
          {showSolutionFollowUp && <div className="task-context-item">
            <b>有通过指标验收的执行结果</b>
            <button type="button" className="btn" onClick={() => setTaskPanel("run")}>查看可沉淀结果</button>
          </div>}
        </section>}
        {activeProject && <section className="task-detail-summary">
          <details className="task-context-disclosure" key={taskChatKey}>
            <summary>方案与资源{detailResources.length > 0 ? ` · ${detailResources.length} 项` : ""}</summary>
            <p className="task-context-solution">{solutionName || "未关联方案"}</p>
            {candidateResult && <p>{candidateResult.detail}</p>}
            {!candidateResult && currentExecution?.context?.strategy_candidate && <p>本任务使用方案候选</p>}
            <dl>
              <dt>项目</dt><dd title={activeProject.path}>{activeProject.name}</dd>
              <dt>Chat 权限</dt><dd>{chatPermission}</dd>
              {!canEditTaskCard && <><dt>任务权限</dt><dd>{taskPermission}</dd></>}
              {detailGoal && <><dt>任务目标</dt><dd className="task-detail-goal">{detailGoal}</dd></>}
            </dl>
            {detailResources.length > 0 && <ul className="task-detail-resources">{detailResources.map((resource) => <li key={resource.id}>
              {resource.kind === "capability" ? <Boxes size={12} /> : <Database size={12} />}
              <span>{resource.name}{resource.dataset_version && <small>数据集版本 · {resource.dataset_version.version}</small>}</span>
            </li>)}</ul>}
          </details>
        </section>}
        {(dispatchSnapshot || versionHistory.length > 1 || previousVersion) && <section className="task-context-versions">
          <details className="task-context-disclosure" key={taskChatKey}>
            <summary>版本与执行快照</summary>
            {dispatchSnapshot && <div className="task-context-snapshot">
              <p>Git 提交 <code title={dispatchSnapshot.git_revision || undefined}>{dispatchSnapshot.git_revision?.slice(0, 12) || "未记录"}</code></p>
              {dispatchSnapshot.datasets?.map((dataset) => <p key={`${dataset.root}:${dataset.digest}`}>{dataset.name} · {dataset.group_count} 组 · <code title={dataset.digest}>{dataset.digest.slice(0, 12)}</code></p>)}
            </div>}
            {versionHistory.length > 1 && <div className="execution-lineage"><div>{versionHistory.map((item, index) => <button type="button"
              className={`${item.is_current ? "current" : ""} ${item.is_baseline ? "baseline" : ""}`} aria-current={item.is_current ? "true" : undefined}
              onClick={() => selectTask(item.id)} key={item.id}>
              <i className={item.status} /><b>V{index + 1}</b><small>{executionStatusLabels[item.status as ExecutionInfo["status"]] || item.status} · 修改 {item.changed_count}{item.is_baseline ? " · 当前基准" : item.decision_status === "rejected" ? " · 不采用" : ""}</small>
            </button>)}</div></div>}
            {previousVersion && <article className="version-comparison">
              <b>与上一版本对比</b>
              <div>
                <span className={previousVersion.prompt_changed ? "changed" : ""}>提示词 {previousVersion.prompt_changed ? "已调整" : "未变化"}</span>
                <span className={previousVersion.permission_changed ? "changed" : ""}>权限 {previousVersion.permission_changed ? "已调整" : "未变化"}</span>
                <span className={previousVersion.executor_changed ? "changed" : ""}>执行器 {previousVersion.executor_changed ? "已调整" : "未变化"}</span>
              </div>
              <p>修改文件 {previousVersion.parent.changed_count} → {previousVersion.current.changed_count} · 退出码 {previousVersion.parent.exit_code ?? "—"} → {previousVersion.current.exit_code ?? "—"}</p>
            </article>}
          </details>
        </section>}
      </aside>
      {solutionPlacement && currentExecution && <div className="import-backdrop" onMouseDown={(event) => {
        if (event.target === event.currentTarget && !savingSolution) setSolutionPlacement(undefined);
      }}>
        <section className="strategy-editor solution-placement-panel" role="dialog" aria-modal="true" aria-label="确认业务归属">
          <header><b>确认业务归属</b></header>
          <div>
            <label>所属分组<select value={solutionPlacement.target} disabled={savingSolution} onChange={(event) => setSolutionPlacement({ ...solutionPlacement, target: event.target.value })}>
              <option value="">请选择</option>
              {solutionPlacement.parents.map((item) => <option key={item.id} value={item.id}>{item.name} 下新增子方案</option>)}
              <option value="new-main">新建业务大类</option>
            </select></label>
            <label>方案名称<input maxLength={160} value={solutionPlacement.name} disabled={savingSolution} onChange={(event) => setSolutionPlacement({ ...solutionPlacement, name: event.target.value })} /></label>
          </div>
          {solutionPlacementError && <p role="alert">{solutionPlacementError}</p>}
          <footer><button className="btn" disabled={savingSolution} onClick={() => setSolutionPlacement(undefined)}>取消</button>
            <button className="btn primary" disabled={savingSolution || !solutionPlacement.target || !solutionPlacement.name.trim()} onClick={async () => {
              setSavingSolution(true);
              setSolutionPlacementError("");
              try { await acceptStrategySuggestion(currentExecution, solutionPlacement); }
              catch (error) { setSolutionPlacementError(error instanceof Error ? error.message : "方案保存失败"); }
              finally { setSavingSolution(false); }
            }}>{savingSolution ? "保存中…" : "保存方案"}</button>
          </footer>
        </section>
      </div>}
      {contextPicker && <div className="context-picker-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setContextPicker(null); }}><section className="context-picker"><header><span>{pickerIsCapability ? <Boxes size={18} /> : <Database size={18} />}<div><b>{pickerIsCapability ? "添加能力上下文" : "添加数据上下文"}</b><small>{contextPicker.startsWith("draft-") ? "选择本次任务使用的资源" : "保存为项目默认资源，用于后续新任务"}</small></div></span><button onClick={() => setContextPicker(null)}><X size={15} /></button></header><label><Search size={14} /><input value={contextSearch} maxLength={300} onChange={(event) => { setContextSearch(event.target.value); setCapabilityPage(0); }} aria-label="查询资源" placeholder={pickerIsCapability ? "名称、用途或运行环境" : "检索名称或说明"} /></label><div className="context-option-list">{!pickerLoading && visibleContextOptions.map((option) => { const selected = pickerSelectedContexts.some((item) => item.id === option.id); return <button className={selected ? "selected" : ""} onClick={() => toggleContext(option)} key={option.id}><i>{option.kind === "capability" ? <Boxes size={15} /> : <Database size={15} />}</i><span><b>{option.name}</b><small>{option.kind === "capability" ? `${option.type || "能力"} · ${option.invocation || "未填写调用方式"}` : option.dataset_version ? "数据集版本" : option.kind === "dataset" ? "标准数据集" : "原始数据源"}</small><p>{option.summary}</p></span><em>{selected ? <Check size={14} /> : <Plus size={14} />}</em></button>; })}{pickerLoading && <p className="context-picker-empty">正在整理资源上下文…</p>}{capabilityPickerSearch.error && <p role="alert">{capabilityPickerSearch.error}</p>}{!pickerLoading && !capabilityPickerSearch.error && visibleContextOptions.length === 0 && <p className="context-picker-empty">没有匹配的资源</p>}</div>{capabilityPickerSearch.result && <CapabilitySearchPaging page={capabilityPage} total={capabilityPickerSearch.result.total} pageSize={20} onChange={setCapabilityPage} />}<footer><span>已选择 <b>{pickerSelectedContexts.length}</b> 项</span><button onClick={() => setContextPicker(null)}>完成</button></footer></section></div>}
      {projectPicker && <div className="context-picker-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setProjectPicker(false); }}><section className="context-picker project-picker"><header><span><FolderTree size={18} /><div><b>添加本地项目</b><small>项目目录是 Agent 的固定工作范围，默认使用目录名</small></div></span><button onClick={() => setProjectPicker(false)}><X size={15} /></button></header><div className="project-fields"><label><span>项目名称（可选）</span><input value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder={projectPath ? projectPath.split(/[\\/]/).filter(Boolean).at(-1) : "默认使用目录名称"} /></label><label><span>项目目录</span><input value={projectPath} onChange={(event) => setProjectPath(event.target.value)} placeholder="选择或输入本地目录" /></label></div><nav><button disabled={!projectParent} onClick={() => projectParent && browseProjectDirectory(projectParent)}><ChevronLeft size={13} />上一级</button><button onClick={() => browseProjectDirectory()}><HardDrive size={13} />磁盘</button></nav><div className="project-directory-list">{!projectPath ? projectRoots.map((root) => <button onClick={() => browseProjectDirectory(root)} key={root}><HardDrive size={14} /><span>{root}</span><ChevronRight size={13} /></button>) : projectDirectories.length ? projectDirectories.map((entry) => <button onClick={() => browseProjectDirectory(entry.path)} key={entry.path}><Folder size={14} /><span>{entry.name}</span><ChevronRight size={13} /></button>) : <p>当前目录没有可见子目录，可直接添加此目录</p>}</div><footer><code>{projectPath || "请选择项目目录"}</code><button disabled={!projectPath} onClick={registerProject}>添加项目</button></footer></section></div>}
    </div>
  );
}

interface StrategyPromptRevision {
  id: string;
  execution_id: string;
  before_prompt: string;
  after_prompt: string;
  reason: string;
  created_at: string;
}

interface SolutionSources {
  grouping_key: string;
  grouping_rule: string;
  source_files: string[];
  dataset_category: string;
  dataset_branch: string;
}

interface SolutionBusinessContext {
  project: { name: string; root: string };
  configured_sources: Partial<SolutionSources>;
  grouping_key: string;
  grouping_rule: string;
  partition_origin?: PartitionOrigin | null;
  source_files: { path: string; available: boolean }[];
  source_candidates: string[];
  children: { name: string; kind: string }[];
  data: {
    category: string;
    branch: string;
    root: string | null;
    explicit_mapping: boolean;
    partition_mapping?: boolean;
    note: string;
    matches: { branch: string; count: number; versions: { name: string; count: number }[] }[];
  };
  capabilities: { id: string; name: string; type: string; summary: string }[];
}

function SolutionContextPanel({ strategy, onClose, onSave }: {
  strategy: StrategyInfo;
  onClose: () => void;
  onSave: (updated: StrategyInfo) => void;
}) {
  const [business, setBusiness] = useState<SolutionBusinessContext>();
  const [fields, setFields] = useState({ grouping_key: "", grouping_rule: "", files: "", dataset_category: "", dataset_branch: "" });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const request = new AbortController();
    fetch(`/api/strategies/${strategy.id}/business-context`, { signal: request.signal })
      .then((response) => {
        if (!response.ok) throw new Error("无法读取方案上下文");
        return response.json() as Promise<SolutionBusinessContext>;
      })
      .then((result) => {
        if (request.signal.aborted) return;
        const own = result.configured_sources;
        setFields({
          grouping_key: own.grouping_key || "", grouping_rule: own.grouping_rule || "",
          files: own.source_files?.join("\n") || "",
          dataset_category: own.dataset_category || "", dataset_branch: own.dataset_branch || "",
        });
        setBusiness(result);
      })
      .catch(() => { if (!request.signal.aborted) setError("无法读取方案上下文"); });
    return () => request.abort();
  }, [strategy.id]);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    const { files, ...values } = fields;
    try {
      const response = await fetch(`/api/strategies/${strategy.id}/business-context`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...values, version: strategy.updated_at, source_files: files.split("\n").map((line) => line.trim()).filter(Boolean) }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(typeof payload.detail === "string" ? payload.detail : "保存失败，请检查来源文件和字段长度");
      onSave(payload as StrategyInfo);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  return <div className="import-backdrop" onMouseDown={(event) => {
    if (event.target === event.currentTarget && !saving) onClose();
  }}>
    <section className="strategy-editor strategy-history-panel solution-context-panel" role="dialog" aria-modal="true" aria-label="方案上下文">
      <header><span><b>方案上下文</b><small>{strategy.name}</small></span>
        <button type="button" className="btn" aria-label="关闭方案上下文" disabled={saving} onClick={onClose}><X size={16} /></button>
      </header>
      <div className="strategy-history-list">
        {error && <p role="alert">{error}</p>}
        {!business && !error && <p role="status">正在读取项目来源与资源…</p>}
        {business && <>
          <p>{business.project.name} · <code>{business.project.root}</code></p>
          <fieldset disabled={saving}>
            <legend>划分依据</legend>
            <label>分组字段<input maxLength={80} value={fields.grouping_key} onChange={(event) => setFields({ ...fields, grouping_key: event.target.value })} placeholder={business.grouping_key || "例如 question 或 models"} /></label>
            <label>划分规则<textarea maxLength={2000} rows={2} value={fields.grouping_rule} onChange={(event) => setFields({ ...fields, grouping_rule: event.target.value })} placeholder={business.grouping_rule || "说明从哪个入口取键、如何拆分子类型"} /></label>
            <label>项目来源文件（每行一个相对路径）<textarea rows={3} value={fields.files} onChange={(event) => setFields({ ...fields, files: event.target.value })} placeholder="例如 docs/overview.md" /></label>
            {business.source_files.length > 0 && <ul>{business.source_files.map((file) => <li key={file.path}>{file.path}{file.available ? "" : " · 已找不到"}</li>)}</ul>}
            {business.source_files.length === 0 && <p>尚未记录经确认的来源文件。</p>}
            {business.source_candidates.length > 0 && <details><summary>按名称找到的候选文件 · {business.source_candidates.length}</summary>
              <ul>{business.source_candidates.map((path) => <li key={path}><code>{path}</code> <button type="button" className="btn" disabled={fields.files.split("\n").includes(path)} onClick={() => setFields((current) => ({ ...current, files: [current.files.trim(), path].filter(Boolean).join("\n") }))}>加入来源</button></li>)}</ul>
            </details>}
          </fieldset>
          {business.partition_origin && <details>
            <summary>业务划分来源</summary>
            <p>分析范围 · {business.partition_origin.scope}</p>
            <ul>{business.partition_origin.evidence.map((item, index) => <li key={index}><code>{item.path}:{item.line}</code> · {item.excerpt}</li>)}</ul>
            {business.partition_origin.unresolved.length > 0 && <ul>{business.partition_origin.unresolved.map((item, index) => <li key={index}>{item}</li>)}</ul>}
          </details>}
          <fieldset disabled={saving}>
            <legend>标准数据匹配</legend>
            <label>数据大类<input maxLength={160} value={fields.dataset_category} onChange={(event) => setFields({ ...fields, dataset_category: event.target.value })} placeholder={business.data.category} /></label>
            <label>数据分支<input maxLength={160} value={fields.dataset_branch} onChange={(event) => setFields({ ...fields, dataset_branch: event.target.value })} placeholder={business.data.branch || "沿用业务范围"} /></label>
            <p>{business.data.note || (business.data.explicit_mapping ? "按已配置的映射匹配" : business.data.partition_mapping ? "按业务划分标识匹配" : "当前按方案名称匹配")}</p>
            {business.data.root && <p>标准目录 <code>{business.data.root}</code></p>}
            {business.data.matches.length === 0 && <p>标准目录没有匹配记录。</p>}
            {business.data.matches.length > 0 && <details><summary>查看匹配的 {business.data.matches.length} 个数据分支及版本</summary>
              <ul>{business.data.matches.map((match) => <li key={match.branch}>
                <b>{match.branch}</b> · {match.count} 组
                <small>{match.versions.map((item) => `${item.name}（${item.count} 组）`).join("、")}</small>
              </li>)}</ul>
            </details>}
          </fieldset>
          <details><summary>能力中心已发布 · {business.capabilities.length}</summary>
            {business.capabilities.length ? <ul>{business.capabilities.map((item) => <li key={item.id}>{item.name} · {item.type}{item.summary && <small>{item.summary}</small>}</li>)}</ul> : <p>暂无已发布能力。</p>}
          </details>
        </>}
      </div>
      <footer><button type="button" className="btn" disabled={saving} onClick={onClose}>取消</button>
        <button type="button" className="btn primary" disabled={saving || !business} onClick={save}>{saving ? "保存中…" : "保存上下文"}</button>
      </footer>
    </section>
  </div>;
}

interface EvidenceLocation {
  path: string;
  line: number;
  excerpt: string;
}

interface PartitionEvidence extends EvidenceLocation {
  located: boolean;
}

interface PartitionOrigin {
  scope: string;
  group_key: string;
  child_key?: string | null;
  evidence: EvidenceLocation[];
  unresolved: string[];
}

interface PartitionChild {
  key: string;
  evidence: PartitionEvidence[];
  dataset_match: boolean;
}

interface PartitionGroup {
  key: string;
  grouping_key: string;
  rule: string;
  evidence: PartitionEvidence[];
  dataset_match: boolean;
  children: PartitionChild[];
}

interface PartitionPreview {
  scope: string;
  groups: PartitionGroup[];
  unresolved: string[];
}

function solutionKey(strategy: StrategyInfo) {
  const origin = strategy.context.partition_origin;
  return (strategy.strategy_kind === "main" ? origin?.group_key : origin?.child_key) || strategy.context.solution_key || strategy.name;
}

function StrategyPartitionPanel({ project, strategies, visible, reference, initialScope, returnToForm, onClose, onUse }: {
  project: ProjectInfo;
  strategies: StrategyInfo[];
  visible: boolean;
  reference?: StrategyInfo;
  initialScope?: string;
  returnToForm?: boolean;
  onClose: () => void;
  onUse: (preview: PartitionPreview, group: PartitionGroup, child?: PartitionChild, parentId?: string) => void;
}) {
  const [scope, setScope] = useState(initialScope || "");
  const [preview, setPreview] = useState<PartitionPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const inspect = async () => {
    setBusy(true);
    setError("");
    setPreview(undefined);
    try {
      const response = await fetch(`/api/projects/${project.id}/strategy-partition/preview`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
          scope, reference_strategy_id: reference?.id,
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(typeof payload.detail === "string" ? payload.detail : "划分分析失败");
      setPreview(payload);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "划分分析失败");
    } finally {
      setBusy(false);
    }
  };

  const evidenceLocations = (items: PartitionEvidence[]) => items.map((item, index) => <div key={index}>
    <small>{item.located ? "已定位" : "证据未核对"} · <code title={item.excerpt}>{item.path}:{item.line}</code></small>
  </div>);

  return <div className="import-backdrop partition-backdrop" hidden={!visible} onMouseDown={(event) => {
    if (event.target === event.currentTarget && !busy) onClose();
  }}>
    <section className="strategy-editor strategy-history-panel strategy-partition-panel" role="dialog" aria-modal="true" aria-label="预览业务划分">
      <header><span><b>预览业务划分</b><small>{project.name}</small></span>
        <button type="button" className="btn" aria-label="关闭划分预览" disabled={busy} onClick={onClose}><X size={16} /></button>
      </header>
      <div className="strategy-history-list">
        {reference && <p>参考主方案 <b>{reference.name}</b>。Codex 沿用它的划分思路，并在目标源码中核对新方案的依据。</p>}
        <label>分析范围<input value={scope} onChange={(event) => setScope(event.target.value)}
          placeholder={reference ? "用一句话指定要分析的一个或多个业务、模块或目录" : "例如模型注册模块，或留空检查整个项目"}
          maxLength={500} disabled={busy} /></label>
        {!reference && <p>Codex 只读检查项目入口和分派规则。选中已定位的候选可填写新方案。</p>}
        {busy && <p role="status">正在读取代码和文档…</p>}
        {error && <p role="alert">{error}</p>}
        {preview && !preview.groups.length && <p>没有找到能形成分组的项目证据。</p>}
        {preview && <p>结果范围 · {preview.scope}</p>}
        {preview?.groups.map((group) => {
          const existing = strategies.find((item) => item.strategy_kind === "main" && solutionKey(item) === group.key);
          return <article key={group.key}>
          <header><b>{group.key}</b><small>{existing ? `已保存为「${existing.name}」` : "新候选大类"} · {group.children.length} 个候选子类</small></header>
          <p>划分字段 <code>{group.grouping_key}</code> · {group.rule}</p>
          {evidenceLocations(group.evidence)}
          {!existing && (group.evidence.some((item) => item.located)
            ? <button type="button" className="btn partition-use" onClick={() => onUse(preview, group)}>新建主方案</button>
            : <p>找到来源行后可新建主方案。</p>)}
          {group.children.length > 0 && <details>
            <summary>查看子类、代码证据和数据匹配</summary>
            {!existing && <p>先保存主方案，再添加它的子方案。</p>}
            <ul>{group.children.map((child) => {
              const saved = existing && strategies.some((item) => item.strategy_kind === "child" && item.parent_strategy_id === existing.id
                && solutionKey(item) === child.key);
              return <li key={child.key}>
              <b>{child.key}</b> <small>{saved ? "已保存" : "候选"} · {child.dataset_match ? "标准数据同名匹配" : "未查到同名数据"}</small>
              {evidenceLocations(child.evidence)}
              {existing && !saved && child.evidence.some((item) => item.located) &&
                <button type="button" className="btn partition-use" onClick={() => onUse(preview, group, child, existing.id)}>新建子方案</button>}
            </li>; })}</ul>
          </details>}
        </article>; })}
        {preview?.unresolved.length ? <div><b>待确认</b><ul>{preview.unresolved.map((item, index) => <li key={index}>{item}</li>)}</ul></div> : null}
      </div>
      <footer><button type="button" className="btn" onClick={onClose} disabled={busy}>{returnToForm ? "返回新建方案" : "关闭"}</button>
        <button type="button" className="btn primary" onClick={inspect} disabled={busy || (!!reference && !scope.trim())}>{busy ? "分析中…" : "开始分析"}</button></footer>
    </section>
  </div>;
}

interface ChildFillPreview {
  version: string;
  revision: string;
  grouping_key: string;
  source_files: string[];
  missing: { key: string; evidence: EvidenceLocation[] }[];
  registered_count: number;
  unlocated: { key: string; name: string }[];
}

function SolutionChildFillPanel({ strategy, onClose, onEdit, onSave }: {
  strategy: StrategyInfo;
  onClose: () => void;
  onEdit: () => void;
  onSave: (items: StrategyInfo[], skipped: string[]) => void;
}) {
  const batchLimit = 120;
  const [preview, setPreview] = useState<ChildFillPreview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [scanning, setScanning] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [scanVersion, setScanVersion] = useState(0);
  const route = `/api/strategies/${strategy.id}/children`;

  useEffect(() => {
    const request = new AbortController();
    fetch(`${route}/preview`, { signal: request.signal }).then(async (response) => {
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "扫描子方案失败");
      if (!request.signal.aborted) setPreview(result);
    }).catch((failure) => {
      if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : "扫描子方案失败");
    }).finally(() => { if (!request.signal.aborted) setScanning(false); });
    return () => request.abort();
  }, [route, scanVersion]);

  const rescan = () => {
    setScanning(true);
    setPreview(undefined);
    setSelected([]);
    setError("");
    setScanVersion((version) => version + 1);
  };

  const save = async () => {
    if (!preview || !selected.length || saving) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`${route}/fill`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: preview.version, revision: preview.revision, keys: selected }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "补全子方案失败");
      onSave(result.items, result.skipped);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "补全子方案失败");
    } finally {
      setSaving(false);
    }
  };

  return <div className="import-backdrop" onMouseDown={(event) => {
    if (event.target === event.currentTarget && !saving) onClose();
  }}>
    <section className="strategy-editor strategy-history-panel partition-fill-panel" role="dialog" aria-modal="true" aria-label="补全子方案">
      <header><span><b>补全子方案</b><small>{strategy.name}</small></span>
        <button type="button" className="btn" disabled={saving} aria-label="关闭补全子方案" onClick={onClose}><X size={16} /></button>
      </header>
      <div className="strategy-history-list">
        {scanning && <p role="status">正在扫描主方案已登记的来源…</p>}
        {error && <p role="alert">{error}</p>}
        {preview && <>
          <p>分组字段 <code>{preview.grouping_key}</code> · {preview.source_files.length} 个来源文件 · {preview.registered_count} 个已登记 · {preview.missing.length} 个可补全</p>
          <details><summary>查看扫描范围</summary>
            <ul>{preview.source_files.map((file) => <li key={file}>{file}</li>)}</ul>
            <p>扫描 Python 文件中的显式字符串比较和静态登记表。</p>
          </details>
          {preview.missing.length > 0 ? <>
            <div className="partition-fill-actions">
              <button type="button" className="btn" disabled={saving} onClick={() => setSelected(preview.missing.slice(0, batchLimit).map((candidate) => candidate.key))}>
                {preview.missing.length > batchLimit ? `选择前 ${batchLimit} 项` : "全选"}
              </button>
              <button type="button" className="btn" disabled={saving || !selected.length} onClick={() => setSelected([])}>清空选择</button>
            </div>
            <ul className="partition-fill-list">{preview.missing.map((candidate) => {
              const checked = selected.includes(candidate.key);
              return <li key={candidate.key}>
                <label>
                  <input type="checkbox" checked={checked} disabled={saving || (!checked && selected.length >= batchLimit)} onChange={(event) => {
                    setSelected(event.target.checked ? [...selected, candidate.key] : selected.filter((key) => key !== candidate.key));
                  }} />
                  <span><b>{candidate.key}</b><small>{candidate.evidence.map((item) => `${item.path}:${item.line}`).join(" · ")}</small></span>
                </label>
              </li>;
            })}</ul>
          </> : <p>本次扫描没有发现可补全的子方案。</p>}
          {preview.unlocated.length > 0 && <details>
            <summary>{preview.unlocated.length} 个已登记子方案未在本次扫描中定位</summary>
            <ul>{preview.unlocated.map((item) => <li key={item.key}><code>{item.key}</code> · {item.name}</li>)}</ul>
          </details>}
        </>}
      </div>
      <footer>
        {!preview && !scanning && <button type="button" className="btn" onClick={onEdit}>编辑主方案</button>}
        <button type="button" className="btn" disabled={scanning || saving} onClick={rescan}>重新扫描</button>
        <button type="button" className="btn primary" disabled={scanning || saving || !selected.length} onClick={save}>
          {saving ? "正在补全…" : selected.length ? `补全 ${selected.length} 项` : "补全所选"}
        </button>
      </footer>
    </section>
  </div>;
}

type OpenSolutionWorkspace = (projectId: string, executionId: string, panel?: "chat" | "run") => void;

function SolutionRunHistory({ strategy, onClose, openWorkspace }: {
  strategy: StrategyInfo;
  onClose: () => void;
  openWorkspace: OpenSolutionWorkspace;
}) {
  const limit = 20;
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<ExecutionInfo[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    const request = new AbortController();
    setState("loading");
    fetch(`/api/strategies/${strategy.id}/runs?limit=${limit}&offset=${offset}`, { signal: request.signal })
      .then((response) => {
        if (!response.ok) throw new Error("运行历史读取失败");
        return response.json() as Promise<{ items: ExecutionInfo[]; has_more: boolean }>;
      })
      .then((payload) => {
        if (request.signal.aborted) return;
        setItems(payload.items);
        setHasMore(payload.has_more);
        setState("ready");
      })
      .catch(() => { if (!request.signal.aborted) setState("error"); });
    return () => request.abort();
  }, [strategy.id, offset]);

  return <div className="import-backdrop" onMouseDown={(event) => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <section className="strategy-editor strategy-history-panel solution-run-dialog" role="dialog" aria-modal="true" aria-label="方案运行历史">
      <header>
        <span><b>运行历史</b><small>{strategy.name}{strategy.strategy_kind === "main" ? " · 含子方案" : ""}</small></span>
        <button className="btn" type="button" aria-label="关闭运行历史" onClick={onClose}><X size={16} /></button>
      </header>
      <div className="strategy-history-list" aria-busy={state === "loading"}>
        {state === "loading" && <p role="status">正在读取运行记录…</p>}
        {state === "error" && <p role="alert">运行历史读取失败，请重新打开后重试。</p>}
        {state === "ready" && !items.length && <p>还没有关联的任务运行记录。</p>}
        {state === "ready" && items.map((run) => <article key={run.id} className="solution-run-entry">
          <div>
            <b title={run.title}>{executionDisplayTitle(run.title, run)}</b>
            <small>{run.context?.strategy?.name} · {run.executor_id} · {new Date(run.finished_at || run.created_at).toLocaleString()}</small>
            {run.context?.metric_result && <p>{run.context.metric_result.passed ? "验收通过" : "验收未通过"} · {run.context.metric_result.detail}</p>}
            {(run.error || run.handoff_reason) && <p>{run.error || run.handoff_reason}</p>}
          </div>
          <span className={`solution-run-status ${run.status}`}>{executionStatusLabels[run.status]}</span>
          <button type="button" className="btn" onClick={() => openWorkspace(strategy.project_id, run.id, "run")}>查看运行记录</button>
        </article>)}
      </div>
      <footer>
        {offset > 0 && <button className="btn" type="button" disabled={state === "loading"} onClick={() => setOffset(offset - limit)}>上一页</button>}
        {hasMore && <button className="btn" type="button" disabled={state !== "ready"} onClick={() => setOffset(offset + limit)}>下一页</button>}
        <button className="btn" type="button" onClick={onClose}>关闭</button>
      </footer>
    </section>
  </div>;
}

function SolutionCenter({ projects, activeProjectId: projectId, projectStatus, onSelectProject, openWorkspace, openProjectWorkspace }: ProjectSelection & {
  openWorkspace: OpenSolutionWorkspace;
  openProjectWorkspace: () => void;
}) {
  const [strategies, setStrategies] = useState<StrategyInfo[]>([]);
  const [recentRuns, setRecentRuns] = useState<ExecutionInfo[]>([]);
  const [loadingSolutions, setLoadingSolutions] = useState(Boolean(projectId));
  const [catalogError, setCatalogError] = useState("");
  const [query, setQuery] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [historyStrategy, setHistoryStrategy] = useState<StrategyInfo>();
  const [runHistoryStrategy, setRunHistoryStrategy] = useState<StrategyInfo>();
  const [contextStrategy, setContextStrategy] = useState<StrategyInfo>();
  const [editingStrategy, setEditingStrategy] = useState<StrategyInfo>();
  const [fillStrategy, setFillStrategy] = useState<StrategyInfo>();
  const [partitionSession, setPartitionSession] = useState<{
    project: ProjectInfo; reference?: StrategyInfo; initialScope?: string; returnToForm?: boolean;
  }>();
  const [referenceId, setReferenceId] = useState("");
  const [partitionDraft, setPartitionDraft] = useState<{ origin: PartitionOrigin; datasetMatch: boolean }>();
  const [strategyHistory, setStrategyHistory] = useState<StrategyPromptRevision[]>([]);
  const [historyState, setHistoryState] = useState<"loading" | "ready" | "error">("loading");
  const emptyForm = {
    name: "", summary: "", prompt: "", executor_id: "codex", permission_mode: "read_only" as "read_only" | "workspace_write",
    strategy_kind: "main" as "main" | "child" | "special", parent_strategy_id: "", method_summary: "", outputs: "",
    grouping_key: "", grouping_rule: "", source_files: "", dataset_category: "", dataset_branch: "",
  };
  const [form, setForm] = useState(emptyForm);

  useEffect(() => {
    if (!projectId) return;
    const request = new AbortController();
    const projectQuery = `?project_id=${encodeURIComponent(projectId)}`;
    setCatalogError("");
    setLoadingSolutions(true);
    fetch(`/api/strategies${projectQuery}`, { signal: request.signal }).then((response) => {
      if (!response.ok) throw new Error("方案读取失败");
      return response.json() as Promise<{ items: StrategyInfo[] }>;
    }).then((payload) => {
      if (!request.signal.aborted) setStrategies(payload.items);
    }).catch(() => { if (!request.signal.aborted) setCatalogError("方案列表读取失败，请重新打开解决方案。"); })
      .finally(() => { if (!request.signal.aborted) setLoadingSolutions(false); });
    fetch(`/api/executions${projectQuery}`, { signal: request.signal }).then((response) => {
      if (!response.ok) throw new Error("运行摘要读取失败");
      return response.json() as Promise<{ items: ExecutionInfo[] }>;
    }).then((payload) => {
      if (!request.signal.aborted) setRecentRuns(payload.items.filter((run) => run.status !== "draft"));
    }).catch(() => undefined);
    return () => request.abort();
  }, [projectId]);

  useEffect(() => {
    if (!historyStrategy) return;
    const request = new AbortController();
    fetch(`/api/strategies/${historyStrategy.id}/prompt-changes`, { signal: request.signal })
      .then((response) => response.ok ? response.json() : Promise.reject())
      .then((payload: { items: StrategyPromptRevision[] }) => {
        if (request.signal.aborted) return;
        setStrategyHistory(payload.items);
        setHistoryState("ready");
      })
      .catch(() => { if (!request.signal.aborted) setHistoryState("error"); });
    return () => request.abort();
  }, [historyStrategy]);

  const activeProject = projects.find((item) => item.id === projectId);
  const mainStrategies = strategies.filter((item) => item.strategy_kind === "main");
  const latestRuns = new Map<string, ExecutionInfo>();
  for (const run of recentRuns) {
    const reference = run.context?.strategy;
    if (!reference) continue;
    for (const id of [reference.id, reference.main_id]) {
      if (id && !latestRuns.has(id)) latestRuns.set(id, run);
    }
  }
  const search = query.trim().toLowerCase();
  const matchesQuery = (strategy: StrategyInfo) => `${strategy.name} ${strategy.summary}`.toLowerCase().includes(search);
  const visibleGroups = mainStrategies.flatMap((strategy) => {
    const children = strategies.filter((item) => item.parent_strategy_id === strategy.id);
    const visibleChildren = !search || matchesQuery(strategy) ? children : children.filter(matchesQuery);
    return !search || matchesQuery(strategy) || visibleChildren.length ? [{ strategy, children, visibleChildren }] : [];
  });

  const openCreate = (kind: StrategyInfo["strategy_kind"] = "main", parent = "") => {
    setReferenceId("");
    setEditingStrategy(undefined);
    setPartitionDraft(undefined);
    setForm({ ...emptyForm, strategy_kind: kind, parent_strategy_id: parent });
    setFeedback(undefined);
    setOpen(true);
  };

  const openEdit = (strategy: StrategyInfo) => {
    const sources = strategy.context.business_sources;
    setEditingStrategy(strategy);
    setPartitionDraft(undefined);
    setFillStrategy(undefined);
    setFeedback(undefined);
    setForm({
      name: strategy.name, summary: strategy.summary, prompt: strategy.prompt, executor_id: strategy.executor_id,
      permission_mode: strategy.permission_mode, strategy_kind: strategy.strategy_kind,
      parent_strategy_id: strategy.parent_strategy_id || "", method_summary: strategy.method_summary,
      outputs: strategy.outputs.join("\n"), grouping_key: sources?.grouping_key || "", grouping_rule: sources?.grouping_rule || "",
      source_files: sources?.source_files?.join("\n") || "", dataset_category: sources?.dataset_category || "",
      dataset_branch: sources?.dataset_branch || "",
    });
    setOpen(true);
  };

  const usePartition = (preview: PartitionPreview, group: PartitionGroup, child?: PartitionChild, parentId = "") => {
    const candidate = child || group;
    const evidence = candidate.evidence.filter((item) => item.located).map(({ path, line, excerpt }) => ({ path, line, excerpt }));
    const unlocated = candidate.evidence.filter((item) => !item.located).map((item) => `尚未定位候选依据 ${item.path}:${item.line}`);
    const origin = {
      scope: preview.scope, group_key: group.key, child_key: child?.key, evidence,
      unresolved: [...new Set([...unlocated, ...preview.unresolved])].slice(0, 30),
    };
    const fileEvidence = child ? child.evidence : [...group.evidence, ...group.children.flatMap((item) => item.evidence)];
    if (partitionSession?.returnToForm) setPartitionSession({ ...partitionSession, returnToForm: false });
    setEditingStrategy(undefined);
    setPartitionDraft({ origin, datasetMatch: candidate.dataset_match });
    setForm({
      ...emptyForm,
      name: candidate.key,
      summary: child ? `核对并开发 ${group.key} 下注册为 ${child.key} 的分支。` : `按 ${group.grouping_key} 开发和迭代 ${group.key}。`,
      executor_id: partitionSession?.reference?.executor_id || emptyForm.executor_id,
      strategy_kind: child ? "child" : "main",
      parent_strategy_id: parentId,
      grouping_key: group.grouping_key,
      grouping_rule: group.rule,
      source_files: [...new Set(fileEvidence.filter((item) => item.located).map((item) => item.path))].join("\n"),
      prompt: [
        child ? `在 ${group.key} 内按划分规则定位注册键 ${child.key}，将本轮工作限定在这个分支。` : `根据 ${group.grouping_key} 定位 ${group.key} 的项目入口和相关子项。`,
        "先读取方案来源文件，按当前代码复核划分依据。按 Chat 本轮要求检查、修改或测试，遵循当轮权限。",
        "记录实际执行的检查、文件依据和待验证项。使用标准数据前核对适用范围与版本。",
      ].join("\n"),
      outputs: "文件依据、检查结果、待验证项",
    });
    setFeedback(undefined);
    setOpen(true);
  };

  async function saveStrategy() {
    if (!activeProject || !form.name.trim() || !form.prompt.trim() || busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const { grouping_key, grouping_rule, source_files, dataset_category, dataset_branch, outputs, strategy_kind, parent_strategy_id, ...values } = form;
      const businessSources = {
        grouping_key: grouping_key.trim(), grouping_rule: grouping_rule.trim(),
        source_files: source_files.split("\n").map((line) => line.trim()).filter(Boolean),
        dataset_category: dataset_category.trim(), dataset_branch: dataset_branch.trim(),
      };
      const fields = { ...values, outputs: outputs.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean) };
      const hasSources = Object.values(businessSources).some((value) => value.length > 0);
      const body = editingStrategy
        ? { ...fields, version: editingStrategy.updated_at, business_sources: businessSources }
        : {
            ...fields, project_id: projectId, strategy_kind, parent_strategy_id: strategy_kind === "main" ? null : parent_strategy_id,
            context: {
              ...activeProject.context,
              ...(hasSources ? { business_sources: businessSources } : {}),
              ...(partitionDraft ? { partition_origin: partitionDraft.origin } : {}),
            },
          };
      const response = await fetch(editingStrategy ? `/api/strategies/${editingStrategy.id}` : "/api/strategies", {
        method: editingStrategy ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(typeof payload.detail === "string" ? payload.detail : "方案保存失败");
      const saved = payload as StrategyInfo;
      setStrategies((items) => editingStrategy ? items.map((item) => item.id === saved.id ? saved : item) : [saved, ...items]);
      const parentId = saved.parent_strategy_id;
      if (parentId) setExpandedGroups((groups) => new Set([...groups, parentId]));
      setQuery("");
      setOpen(false);
      setFeedback({ text: `已保存方案「${saved.name}」` });
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : "方案保存失败", error: true });
    } finally {
      setBusy(false);
    }
  }

  async function instantiate(strategy: StrategyInfo) {
    if (busy) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const response = await fetch(`/api/strategies/${strategy.id}/instantiate`, { method: "POST" });
      const payload = await response.json();
      if (!response.ok || !payload.id) throw new Error(typeof payload.detail === "string" ? payload.detail : "无法打开方案 Chat");
      openWorkspace(strategy.project_id, payload.id, "chat");
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : "无法打开方案 Chat", error: true });
    } finally {
      setBusy(false);
    }
  }

  async function remove(strategy: StrategyInfo) {
    const groupScope = strategy.strategy_kind === "main" ? "及其子方案" : "";
    if (busy || !window.confirm(`删除方案「${strategy.name}」${groupScope}？已生成的任务记录会保留。`)) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/strategies/${strategy.id}`, { method: "DELETE" });
      if (!response.ok) throw new Error("方案删除失败");
      setStrategies((items) => items.filter((item) => item.id !== strategy.id && item.parent_strategy_id !== strategy.id));
      setFeedback({ text: `已删除方案「${strategy.name}」` });
    } catch {
      setFeedback({ text: "方案删除失败", error: true });
    } finally {
      setBusy(false);
    }
  }

  const editorTitle = editingStrategy ? "编辑方案" : "新建开发方案";
  const reference = mainStrategies.find((strategy) => strategy.id === referenceId);

  const startReferenceAnalysis = () => {
    if (!activeProject || !reference) return;
    setPartitionSession({ project: activeProject, reference, initialScope: form.name.trim(), returnToForm: true });
    setOpen(false);
  };

  const openStrategyHistory = (strategy: StrategyInfo) => {
    setStrategyHistory([]);
    setHistoryState("loading");
    setHistoryStrategy(strategy);
  };

  const solutionRow = (strategy: StrategyInfo, groupDetails?: React.ReactNode) => {
    const run = latestRuns.get(strategy.id);
    const metric = run?.context?.metric_result;
    return <div className={`solution-row ${strategy.strategy_kind === "main" ? "solution-main-row" : ""}`} key={strategy.id}>
      <div className="solution-row-description">
        <h3 title={strategy.name}>{strategy.name}</h3>
        {strategy.summary && <p>{strategy.summary}</p>}
        {run && <span className="solution-recent-run">
          {run.context?.strategy?.id === strategy.id ? "最近运行" : "最近子方案运行"} · {metric ? (metric.passed ? "验收通过" : "验收未通过") : executionStatusLabels[run.status]}
        </span>}
        {groupDetails}
      </div>
      <div className="solution-row-actions">
        <button type="button" className="btn primary" disabled={busy} onClick={() => instantiate(strategy)}><Send size={13} />打开 Chat</button>
        <button type="button" className="btn" onClick={() => setRunHistoryStrategy(strategy)}><Activity size={13} />运行历史</button>
        <details className="solution-more">
          <summary>更多</summary>
          <div>
            <button className="btn" type="button" onClick={() => openEdit(strategy)}>编辑方案</button>
            <button className="btn" type="button" onClick={() => setContextStrategy(strategy)}>方案上下文</button>
            <button className="btn" type="button" onClick={() => openStrategyHistory(strategy)}>变更记录</button>
            {strategy.strategy_kind === "main" && <>
              <button className="btn" type="button" onClick={() => setFillStrategy(strategy)}>补全子方案</button>
              <button className="btn" type="button" onClick={() => openCreate("child", strategy.id)}>添加子方案</button>
              <button className="btn" type="button" onClick={() => openCreate("special", strategy.id)}>添加特殊情况</button>
            </>}
            <button className="btn solution-delete" type="button" disabled={busy} onClick={() => remove(strategy)}>删除方案</button>
          </div>
        </details>
      </div>
    </div>;
  };

  return <div className="strategy-page solution-center">
    <header className="solution-center-header">
      <h2>解决方案</h2>
      <div className="solution-header-actions">
        <button type="button" className="btn" disabled={!activeProject || busy || loadingSolutions || !!catalogError}
          onClick={() => { if (activeProject) setPartitionSession({ project: activeProject }); }}>预览业务划分</button>
        <button type="button" className="btn primary" disabled={!activeProject || busy || loadingSolutions || !!catalogError} onClick={() => openCreate()}><Plus size={14} />新建方案</button>
      </div>
    </header>
    <section className="solution-center-toolbar" aria-label="项目与方案筛选">
      <label><FolderTree size={14} /><span>当前项目</span>
        <select aria-label="当前项目" title={activeProject?.path} value={projectId} disabled={busy || projectStatus !== "ready" || !projects.length} onChange={(event) => onSelectProject(event.target.value)}>
          {!projects.length && <option value="">{projectStatus === "loading" ? "正在读取项目" : projectStatus === "error" ? "项目读取失败" : "尚未导入项目"}</option>}
          {projects.map((project) => <option key={project.id} value={project.id} title={project.path}>{project.name}</option>)}
        </select>
      </label>
      {activeProject && <label className="solution-search"><Search size={14} /><input aria-label="搜索方案" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索方案或子方案" /></label>}
    </section>
    {(projectStatus === "error" || catalogError) && <p className="solution-feedback error" role="alert">{catalogError || "项目列表读取失败"}</p>}
    {feedback && !open && <p className={`solution-feedback${feedback.error ? " error" : ""}`} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
    {(projectStatus === "loading" || loadingSolutions) && <p className="solution-empty" role="status">正在读取项目方案…</p>}
    {projectStatus === "ready" && !loadingSolutions && !catalogError && (
      <div className="solution-list">
        {!activeProject && <div className="solution-empty">导入本地项目后可以新建方案。 <button type="button" className="btn" onClick={openProjectWorkspace}>前往工作台</button></div>}
        {activeProject && !mainStrategies.length && <p className="solution-empty">「{activeProject.name}」还没有方案，可以直接新建或预览业务划分。</p>}
        {!!mainStrategies.length && !visibleGroups.length && <p className="solution-empty">没有匹配的方案。</p>}
        {visibleGroups.map(({ strategy, children, visibleChildren }) => {
          const expanded = expandedGroups.has(strategy.id) || Boolean(search);
          return <section className="solution-group" key={strategy.id}>
            {solutionRow(strategy, children.length > 0 && <button
              className="solution-expand" type="button" disabled={Boolean(search)} aria-expanded={expanded}
              aria-controls={`solution-children-${strategy.id}`}
              onClick={() => setExpandedGroups((groups) => {
                const updated = new Set(groups);
                if (updated.has(strategy.id)) updated.delete(strategy.id);
                else updated.add(strategy.id);
                return updated;
              })}
            ><ChevronRight size={13} />{search ? `${visibleChildren.length} 个匹配子方案` : `${expanded ? "收起" : "展开"} ${children.length} 个子方案`}</button>)}
            <div className="solution-children" id={`solution-children-${strategy.id}`} hidden={!expanded}>
              {expanded && visibleChildren.map((child) => solutionRow(child))}
            </div>
          </section>;
        })}
      </div>
    )}
    {runHistoryStrategy && <SolutionRunHistory key={runHistoryStrategy.id} strategy={runHistoryStrategy}
      onClose={() => setRunHistoryStrategy(undefined)} openWorkspace={openWorkspace} />}
    {partitionSession && <StrategyPartitionPanel {...partitionSession} strategies={strategies} visible={!open}
      onClose={() => {
        if (partitionSession.returnToForm) setOpen(true);
        setPartitionSession(undefined);
      }} onUse={usePartition} />}
    {fillStrategy && <SolutionChildFillPanel key={fillStrategy.id} strategy={fillStrategy}
      onClose={() => setFillStrategy(undefined)} onEdit={() => openEdit(fillStrategy)}
      onSave={(items, skipped) => {
        const inserted = new Set(items.map((item) => item.id));
        setStrategies((current) => [...items, ...current.filter((item) => !inserted.has(item.id))]);
        setExpandedGroups((current) => new Set([...current, fillStrategy.id]));
        setQuery("");
        setFillStrategy(undefined);
        setFeedback({ text: `已补全 ${items.length} 个子方案${skipped.length ? `，${skipped.length} 个已存在` : ""}` });
      }} />}
    {contextStrategy && <SolutionContextPanel key={contextStrategy.id} strategy={contextStrategy}
      onClose={() => setContextStrategy(undefined)}
      onSave={(updated) => {
        setStrategies((items) => items.map((item) => item.id === updated.id ? updated : item));
        setContextStrategy(undefined);
        setFeedback({ text: "已保存方案上下文，下次打开新 Chat 时会载入。" });
      }} />}
    {historyStrategy && <div className="import-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget) setHistoryStrategy(undefined);
    }}>
      <section className="strategy-editor strategy-history-panel" role="dialog" aria-modal="true" aria-label="方案变更记录">
        <header><span><b>方案变更记录</b><small>{historyStrategy.name}</small></span>
          <button type="button" className="btn" aria-label="关闭方案变更记录" onClick={() => setHistoryStrategy(undefined)}><X size={16} /></button>
        </header>
        <div className="strategy-history-list">
          {historyState === "loading" && <p role="status">正在加载变更记录…</p>}
          {historyState === "error" && <p role="alert">无法读取变更记录，请关闭后重试。</p>}
          {historyState === "ready" && strategyHistory.length === 0 && <p>还没有从 Chat 应用的提示词变更。</p>}
          {strategyHistory.map((change) => <article key={change.id}>
            <header><b>{change.reason}</b><time dateTime={change.created_at}>{new Date(change.created_at).toLocaleString()}</time></header>
            <details><summary>查看修改前后</summary>
              <p>修改前</p><pre>{change.before_prompt}</pre>
              <p>修改后</p><pre>{change.after_prompt}</pre>
            </details>
            <button type="button" className="btn" onClick={() => openWorkspace(historyStrategy.project_id, change.execution_id)}>打开来源 Chat</button>
          </article>)}
        </div>
      </section>
    </div>}
    {open && <div className="import-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) setOpen(false);
    }}>
      <section className="strategy-editor" role="dialog" aria-modal="true" aria-label={editorTitle}>
        <header><h2>{editorTitle}</h2><button type="button" disabled={busy} aria-label="关闭" onClick={() => setOpen(false)}><X size={16} /></button></header>
        <div>
          {!editingStrategy && !partitionDraft && form.strategy_kind === "main" && mainStrategies.length > 0 && <div className="solution-reference">
            <label><span>参考已有主方案（可选）</span>
              <small className="solution-field-hint">沿用划分思路和默认执行器。新方案的来源、登记键和规则要用目标源码重新核对。</small>
              <select value={referenceId} disabled={busy} onChange={(event) => setReferenceId(event.target.value)}>
                <option value="">选择参考方案</option>
                {mainStrategies.map((strategy) => <option key={strategy.id} value={strategy.id}>{strategy.name}</option>)}
              </select>
            </label>
            <button type="button" className="btn" disabled={busy || !reference} onClick={startReferenceAnalysis}>用 Codex 分析</button>
          </div>}
          {partitionDraft && <details className="solution-editor-extra">
            <summary>来自业务划分 · {partitionDraft.origin.child_key || partitionDraft.origin.group_key}</summary>
            <p>分析范围 · {partitionDraft.origin.scope} · {partitionDraft.datasetMatch ? "标准数据同名匹配" : "未查到同名数据"}</p>
            <ul>{partitionDraft.origin.evidence.map((item, index) => <li key={index}><code>{item.path}:{item.line}</code> · {item.excerpt}</li>)}</ul>
            {partitionDraft.origin.unresolved.length > 0 && <ul>{partitionDraft.origin.unresolved.map((item, index) => <li key={index}>{item}</li>)}</ul>}
          </details>}
          <label><span>方案类型</span>
            <small className="solution-field-hint">主方案对应业务大类，子方案对应具体登记键，特殊情况用于记录例外。</small>
            <select value={form.strategy_kind} disabled={!!partitionDraft || !!editingStrategy} onChange={(event) => setForm({ ...form, strategy_kind: event.target.value as StrategyInfo["strategy_kind"], parent_strategy_id: event.target.value === "main" ? "" : form.parent_strategy_id })}>
            <option value="main">主方案</option><option value="child">子方案</option><option value="special">特殊情况</option>
          </select></label>
          {form.strategy_kind !== "main" && <label><span>所属主方案</span>
            <small className="solution-field-hint">选择业务归属。子方案会继承主方案的公共来源和划分规则。</small>
            <select value={form.parent_strategy_id} disabled={!!partitionDraft || !!editingStrategy} onChange={(event) => setForm({ ...form, parent_strategy_id: event.target.value })}>
            <option value="">请选择</option>{mainStrategies.map((strategy) => <option value={strategy.id} key={strategy.id}>{strategy.name}</option>)}
          </select></label>}
          <label><span>方案名称</span>
            <small className="solution-field-hint">在列表和 Chat 中显示。来自业务划分的方案会另存原始登记键。</small>
            <input value={form.name} maxLength={160} onChange={(event) => setForm({ ...form, name: event.target.value })} /></label>
          <label><span>用途（可选）</span>
            <small className="solution-field-hint">用一句话说明要解决的问题或适用场景。</small>
            <input value={form.summary} onChange={(event) => setForm({ ...form, summary: event.target.value })} placeholder="例如：检查图像预处理的回归" /></label>
          <label className="wide"><span>执行说明</span>
            <small className="solution-field-hint">提供给从方案打开的 Chat。写清工作范围、检查方法和交付要求。</small>
            <textarea rows={6} value={form.prompt} onChange={(event) => setForm({ ...form, prompt: event.target.value })} placeholder="记录文件入口、验证方式和注意事项" /></label>
          <label className="wide"><span>来源文件（可选）</span>
            <small className="solution-field-hint">填写项目相对路径，每行一个，最多 30 个。补全子方案时扫描其中的 Python 文件。</small>
            <textarea rows={2} value={form.source_files} onChange={(event) => setForm({ ...form, source_files: event.target.value })} placeholder="例如 README.md 或 docs/development.md" /></label>
          <label><span>默认执行器</span>
            <small className="solution-field-hint">打开方案的 Chat 时默认使用的 CLI，可在工作台切换。</small>
            <select value={form.executor_id} onChange={(event) => setForm({ ...form, executor_id: event.target.value })}>
            {form.executor_id !== "codex" && form.executor_id !== "claude" && <option value={form.executor_id}>{form.executor_id}</option>}
            <option value="codex">Codex CLI</option><option value="claude">Claude Code</option>
          </select></label>
          <label><span>默认权限</span>
            <small className="solution-field-hint">只读用于检查。允许修改时，新 Chat 可写入当前项目工作区。</small>
            <select value={form.permission_mode} onChange={(event) => setForm({ ...form, permission_mode: event.target.value as StrategyInfo["permission_mode"] })}><option value="read_only">只读分析</option><option value="workspace_write">允许修改</option></select></label>
          <details className="solution-editor-extra" open={partitionDraft || editingStrategy ? true : undefined}>
            <summary>划分与产出</summary>
            <label><span>分组字段</span>
              <small className="solution-field-hint">项目里实际区分子方案的字段，通常在主方案统一设置。</small>
              <input maxLength={80} value={form.grouping_key} onChange={(event) => setForm({ ...form, grouping_key: event.target.value })} placeholder="例如 question 或 model" /></label>
            <label><span>划分规则</span>
              <small className="solution-field-hint">写明去哪里取原始键，以及同一个键跨文件出现时如何归并。</small>
              <textarea maxLength={2000} rows={2} value={form.grouping_rule} onChange={(event) => setForm({ ...form, grouping_rule: event.target.value })} /></label>
            {editingStrategy && <>
              <label><span>数据大类（可选）</span>
                <small className="solution-field-hint">标准数据目录的大类名。留空时按主方案的业务键匹配。</small>
                <input maxLength={160} value={form.dataset_category} onChange={(event) => setForm({ ...form, dataset_category: event.target.value })} /></label>
              <label><span>数据分支（可选）</span>
                <small className="solution-field-hint">标准数据目录的分支名。留空时按子方案的登记键匹配。</small>
                <input maxLength={160} value={form.dataset_branch} onChange={(event) => setForm({ ...form, dataset_branch: event.target.value })} /></label>
            </>}
            <label><span>方法摘要（可选）</span>
              <small className="solution-field-hint">简记已知的处理方法，方便以后复用。</small>
              <input value={form.method_summary} onChange={(event) => setForm({ ...form, method_summary: event.target.value })} /></label>
            <label><span>预期产出（可选）</span>
              <small className="solution-field-hint">要交付的文件、结果或报告名称，多项用逗号分隔。</small>
              <input value={form.outputs} onChange={(event) => setForm({ ...form, outputs: event.target.value })} placeholder="例如检查结果、证据清单" /></label>
          </details>
          {feedback?.error && <p role="alert" className="solution-feedback error">{feedback.text}</p>}
        </div>
        <footer>
          <button className="btn" disabled={busy} onClick={() => setOpen(false)}>{partitionDraft ? "返回预览" : "取消"}</button>
          <button className="btn primary" disabled={busy || !form.name.trim() || !form.prompt.trim() || (form.strategy_kind !== "main" && !form.parent_strategy_id)} onClick={saveStrategy}>{busy ? "保存中…" : "保存方案"}</button>
        </footer>
      </section>
    </div>}
  </div>;
}

function Overview({
  data,
  go,
  openImages,
}: {
  data: Payload;
  go: (v: View) => void;
  openImages: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [widgets, setWidgets] = useState({
    trend: true,
    risks: true,
    lines: true,
    outcome: true,
  });
  const toggle = (key: keyof typeof widgets) =>
    setWidgets((v) => ({ ...v, [key]: !v[key] }));
  void go;
  return (
    <div className="business-screen">
      <section className="business-hero">
        <div className="hero-copy">
          <span className="hero-status">
            <i />
            数据与处理任务运行稳定
          </span>
          <h2>
            图像数据处理正常，
            <br />
            <b>仅 1 项需要关注</b>
          </h2>
          <p>
            当前已完成 82% 的处理队列。一个数据分支的切割结果通过率略有下降，
            建议检查数据分布与能力版本。
          </p>
          <div>
            <button className="btn hero-primary" onClick={openImages}>
              <Eye size={15} />
              查看待处理事项
            </button>
            <button
              className="btn hero-edit"
              onClick={() => setEditing((v) => !v)}
            >
              <Settings size={15} />
              {editing ? "完成编辑" : "编辑大屏"}
            </button>
          </div>
        </div>
        <div className="goal-ring">
          <div>
            <strong>
              82<small>%</small>
            </strong>
            <span>处理队列</span>
          </div>
          <svg viewBox="0 0 120 120">
            <circle cx="60" cy="60" r="51" />
            <circle className="progress" cx="60" cy="60" r="51" />
          </svg>
          <p>
            <b>1,204</b> / 1,460 张
          </p>
        </div>
        <div className="hero-kpis">
          <article>
            <span>处理成功率</span>
            <strong>{data.summary.successRate}%</strong>
            <em>↑ 0.6% 较上一周期</em>
          </article>
          <article>
            <span>自动处理耗时</span>
            <strong>
              18.6<small>h</small>
            </strong>
            <em>包含标注、切割与索引</em>
          </article>
          <article>
            <span>待复核数据</span>
            <strong className="danger">17</strong>
            <em>4 项需要优先处理</em>
          </article>
        </div>
      </section>
      {editing && (
        <section className="widget-editor">
          <span>
            <Settings size={15} />
            <b>选择大屏内容</b>
            <small>点击开关即可调整展示模块</small>
          </span>
          {Object.entries({
            trend: "处理趋势",
            risks: "待关注项",
            lines: "数据分支",
            outcome: "平台产出",
          }).map(([key, label]) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={widgets[key as keyof typeof widgets]}
                onChange={() => toggle(key as keyof typeof widgets)}
              />
              <i />
              {label}
            </label>
          ))}
        </section>
      )}
      <div className="business-grid">
        {widgets.trend && (
          <section className="business-card trend-card">
            <header>
              <span>
                <small>处理队列进度</small>
                <h3>图像处理趋势</h3>
              </span>
              <div>
                <button className="active">今日</button>
                <button>本周</button>
                <button>本月</button>
              </div>
            </header>
            <div className="trend-total">
              <strong>1,204</strong>
              <span>已处理图像</span>
              <em>较上一周期 +8.2%</em>
            </div>
            <div className="line-chart">
              <svg viewBox="0 0 700 180" preserveAspectRatio="none">
                <defs>
                  <linearGradient id="area" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" stopColor="#67b98a" stopOpacity=".28" />
                    <stop offset="1" stopColor="#67b98a" stopOpacity="0" />
                  </linearGradient>
                </defs>
                <path
                  className="area"
                  d="M0,150 C60,145 70,125 125,130 S205,92 260,103 S350,68 410,75 S500,42 550,55 S640,22 700,30 L700,180 L0,180Z"
                />
                <path
                  className="line"
                  d="M0,150 C60,145 70,125 125,130 S205,92 260,103 S350,68 410,75 S500,42 550,55 S640,22 700,30"
                />
              </svg>
              <div>
                {["08:00", "10:00", "12:00", "14:00", "16:00", "18:00"].map(
                  (x) => (
                    <span key={x}>{x}</span>
                  ),
                )}
              </div>
            </div>
          </section>
        )}
        {widgets.risks && (
          <section className="business-card risk-card">
            <header>
              <span>
                <small>优先处理</small>
                <h3>待关注项</h3>
              </span>
              <button onClick={openImages}>
                查看全部 <ChevronRight size={13} />
              </button>
            </header>
            <article className="risk-main">
              <i>
                <CircleAlert size={19} />
              </i>
              <span>
                <b>切割结果通过率下降</b>
                <small>click_the_two_matching_shapes · 12 张图像</small>
              </span>
              <em>需关注</em>
            </article>
            <div className="risk-list">
              <button onClick={openImages}>
                <span>低置信度待复核</span>
                <b>18</b>
              </button>
              <button>
                <span>数据分布轻微漂移</span>
                <b>1</b>
              </button>
              <button>
                <span>超时处理任务</span>
                <b>0</b>
              </button>
            </div>
          </section>
        )}
        {widgets.lines && (
          <section className="business-card lines-card">
            <header>
              <span>
                <small>数据资产</small>
                <h3>数据分支状态</h3>
              </span>
              <button>
                查看对比 <ChevronRight size={13} />
              </button>
            </header>
            <div className="line-table">
              <div className="line-row head">
                <span>分支</span>
                <span>处理进度</span>
                <span>通过率</span>
                <span>趋势</span>
              </div>
              {[
                ["matching_shapes", 92, 98.7, "+1.2%"],
                ["geometry_click", 82, 96.4, "-0.8%"],
                ["shape_detection", 76, 97.9, "+0.4%"],
              ].map((x, i) => (
                <div className="line-row" key={String(x[0])}>
                  <span>
                    <i className={`line-badge l${i}`}>
                      {String(x[0]).slice(0, 1).toUpperCase()}
                    </i>
                    <b>{x[0]}</b>
                  </span>
                  <span>
                    <i className="mini-progress">
                      <b style={{ width: `${x[1]}%` }} />
                    </i>
                    <small>{x[1]}%</small>
                  </span>
                  <strong>{x[2]}%</strong>
                  <em className={String(x[3]).startsWith("-") ? "down" : ""}>
                    {x[3]}
                  </em>
                </div>
              ))}
            </div>
          </section>
        )}
        {widgets.outcome && (
          <section className="business-card outcome-card">
            <header>
              <span>
                <small>平台累计</small>
                <h3>数据与能力产出</h3>
              </span>
            </header>
            <div>
              <article>
                <i>
                  <Activity size={17} />
                </i>
                <span>
                  <strong>
                    382<small>h</small>
                  </strong>
                  <em>自动处理任务</em>
                </span>
              </article>
              <article>
                <i>
                  <FileCheck2 size={17} />
                </i>
                <span>
                  <strong>24,680</strong>
                  <em>已标准化图像</em>
                </span>
              </article>
              <article>
                <i>
                  <Archive size={17} />
                </i>
                <span>
                  <strong>438</strong>
                  <em>可复用数据模板</em>
                </span>
              </article>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

type ManagedSource = {
  id: string;
  name: string;
  type: "local" | "oss" | "minio" | "redis" | "mongodb";
  endpoint: string;
  status: "healthy" | "warning" | "offline" | "unknown";
  image_count: number;
  asset_count: number;
  last_sync_at: string | null;
  options?: { status_paths?: string[] };
};

const llmPresets = {
  openrouter: { base_url: "https://openrouter.ai/api/v1", model: "openrouter/auto" },
  deepseek: { base_url: "https://api.deepseek.com", model: "deepseek-flash" },
};

function SystemSettings() {
  const [storage, setStorage] = useState({ type: "local", endpoint: "", hierarchy_template: "{category}/{branch}/{version}" });
  const [ai, setAi] = useState({ provider: "openrouter", base_url: "https://openrouter.ai/api/v1", model: "openrouter/auto", configured: false });
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState<"storage" | "ai" | "">("");
  const [message, setMessage] = useState("");
  const [aiTest, setAiTest] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    Promise.all([fetch("/api/storage"), fetch("/api/capabilities/ai-settings")]).then(async ([storageResponse, aiResponse]) => {
      if (storageResponse.ok) setStorage(await storageResponse.json());
      if (aiResponse.ok) setAi(await aiResponse.json());
    }).catch(() => setMessage("系统配置读取失败"));
  }, []);

  async function saveStorage() {
    setSaving("storage"); setMessage("");
    const response = await fetch("/api/storage", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(storage) });
    const body = await response.json().catch(() => ({}));
    if (response.ok) { setStorage(body); setMessage("存储配置已保存"); } else setMessage(body.detail || "存储配置保存失败");
    setSaving("");
  }

  async function saveAi() {
    setSaving("ai"); setMessage(""); setAiTest(null);
    const response = await fetch("/api/capabilities/ai-settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...ai, api_key: apiKey }) });
    const body = await response.json().catch(() => ({}));
    if (response.ok) { setAi(body); setApiKey(""); setMessage("AI 接入配置已保存"); } else setMessage(body.detail || "AI 配置保存失败");
    setSaving("");
  }

  async function testAi() {
    setSaving("ai"); setAiTest(null);
    const response = await fetch("/api/capabilities/ai-settings/test", { method: "POST" });
    const body = await response.json().catch(() => ({}));
    if (response.ok) setAiTest({ ok: true, text: `连接成功 · ${body.resolved_model} · ${body.latency_ms} ms` });
    else setAiTest({ ok: false, text: body.detail || "OpenRouter 连接测试失败" });
    setSaving("");
  }

  return <div className="system-settings-page">
    {message && <div className="settings-message"><CircleCheck size={14} />{message}</div>}
    <section className="settings-section">
      <header><i><HardDrive size={18} /></i><span><small>数据与产出</small><h2>受管存储</h2><p>标准图像、XML 标注和处理产出的统一写入位置。</p></span></header>
      <div className="settings-form-grid">
        <label><span>存储类型</span><select value={storage.type} onChange={(event) => setStorage((current) => ({ ...current, type: event.target.value }))}><option value="local">本地目录</option></select></label>
        <label className="wide"><span>存储目录</span><input value={storage.endpoint} onChange={(event) => setStorage((current) => ({ ...current, endpoint: event.target.value }))} placeholder="D:\\VisPraxis\\managed-data" /></label>
        <label className="wide"><span>层级模板</span><input value={storage.hierarchy_template} onChange={(event) => setStorage((current) => ({ ...current, hierarchy_template: event.target.value }))} /></label>
      </div>
      <footer><span><CircleAlert size={13} />修改后仅影响新的标准化与处理产出，不移动原始数据。</span><button className="btn primary" disabled={!storage.endpoint.trim() || saving === "storage"} onClick={saveStorage}>{saving === "storage" ? "保存中..." : "保存存储配置"}</button></footer>
    </section>
    <section className="settings-section">
      <header><i><WandSparkles size={18} /></i><span><small>AI 基础设施</small><h2>LLM 接入</h2><p>能力分析、代码总结和适配建议统一使用此配置。</p></span><em className={ai.configured ? "configured" : ""}>{ai.configured ? "已配置" : "未配置"}</em></header>
      <div className="settings-form-grid ai-grid">
        <label><span>提供商</span><select value={ai.provider} onChange={(event) => { const provider = event.target.value as keyof typeof llmPresets; setAi((current) => ({ ...current, provider, ...llmPresets[provider] })); setAiTest(null); }}><option value="openrouter">OpenRouter</option><option value="deepseek">DeepSeek</option></select></label>
        <label className="wide"><span>Base URL</span><input value={ai.base_url} onChange={(event) => setAi((current) => ({ ...current, base_url: event.target.value }))} /></label>
        <label><span>模型</span>{ai.provider === "deepseek" ? <select value={ai.model} onChange={(event) => setAi((current) => ({ ...current, model: event.target.value }))}><option value="deepseek-flash">deepseek-flash</option><option value="deepseek-v4-pro">deepseek-v4-pro</option></select> : <input value={ai.model} onChange={(event) => setAi((current) => ({ ...current, model: event.target.value }))} placeholder="openrouter/auto" />}</label>
        <label className="wide"><span>API Key</span><input type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder={ai.configured ? "已安全保存；留空不修改" : "sk-or-v1-..."} /></label>
      </div>
      {aiTest && <div className={`ai-test-result ${aiTest.ok ? "ok" : "error"}`}>{aiTest.ok ? <CircleCheck size={13} /> : <CircleAlert size={13} />}{aiTest.text}</div>}
      <footer><span><LockKeyhole size={13} />Key 不会在页面回显，能力中心只读取配置状态。</span><div><button className="btn" disabled={!ai.configured || saving === "ai"} onClick={testAi}>测试连接</button><button className="btn primary" disabled={saving === "ai"} onClick={saveAi}>{saving === "ai" ? "处理中..." : "保存 AI 配置"}</button></div></footer>
    </section>
  </div>;
}

function DataManagement() {
  type StandardCategory = { name: string; count: number; branches: { name: string; count: number; versions: { name: string; count: number }[] }[] };
  const [addOpen, setAddOpen] = useState(false);
  const [sourceType, setSourceType] = useState<ManagedSource["type"]>("local");
  const [sources, setSources] = useState<ManagedSource[]>([]);
  const [storagePath, setStoragePath] = useState("D:\\VisPraxis\\managed-data");
  const [standardCategories, setStandardCategories] = useState<StandardCategory[]>([]);
  const [searchSource, setSearchSource] = useState("");
  const [name, setName] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [bucket, setBucket] = useState("");
  const [prefix, setPrefix] = useState("");
  const [collection, setCollection] = useState("");
  const [credentialProfile, setCredentialProfile] = useState("");
  const [busy, setBusy] = useState<string>();
  const [message, setMessage] = useState("");
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [directoryPath, setDirectoryPath] = useState("");
  const [directoryParent, setDirectoryParent] = useState<string | null>(null);
  const [directoryEntries, setDirectoryEntries] = useState<
    { name: string; path: string }[]
  >([]);
  const [directoryRoots, setDirectoryRoots] = useState<string[]>([]);
  const [directoryError, setDirectoryError] = useState("");
  const sourceTypes = [
    { id: "local" as const, label: "本地目录", Icon: Folder },
    { id: "oss" as const, label: "OSS", Icon: Cloud },
    { id: "minio" as const, label: "MinIO", Icon: Server },
    { id: "redis" as const, label: "Redis", Icon: Radio },
    { id: "mongodb" as const, label: "MongoDB", Icon: Database },
  ];
  const typeInfo = Object.fromEntries(
    sourceTypes.map((item) => [item.id, item]),
  ) as Record<ManagedSource["type"], (typeof sourceTypes)[number]>;

  async function loadSources() {
    const [sourceResponse, storageResponse, hierarchyResponse] = await Promise.all([
      fetch("/api/data-sources"),
      fetch("/api/storage"),
      fetch("/api/storage/hierarchy"),
    ]);
    if (sourceResponse.ok) setSources(await sourceResponse.json());
    if (storageResponse.ok) {
      const storage = (await storageResponse.json()) as { endpoint: string };
      setStoragePath(storage.endpoint);
    }
    if (hierarchyResponse.ok) setStandardCategories((await hierarchyResponse.json()).categories || []);
  }
  useEffect(() => {
    loadSources().catch(() => setMessage("无法读取数据源，请检查 API 服务"));
  }, []);

  async function browseDirectory(path?: string) {
    setDirectoryError("");
    if (!path) {
      const response = await fetch("/api/filesystem/roots");
      if (!response.ok) {
        setDirectoryError("无法读取磁盘列表");
        return;
      }
      const result = (await response.json()) as { items: string[] };
      setDirectoryRoots(result.items);
      setDirectoryPath("");
      setDirectoryParent(null);
      setDirectoryEntries([]);
      return;
    }
    const response = await fetch(
      `/api/filesystem/directories?path=${encodeURIComponent(path)}`,
    );
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      setDirectoryError(result.detail || "无法读取目录");
      return;
    }
    setDirectoryPath(result.path);
    setDirectoryParent(result.parent);
    setDirectoryEntries(result.items);
  }

  async function openDirectoryBrowser() {
    setDirectoryOpen(true);
    await browseDirectory(endpoint || undefined);
  }

  async function saveSource() {
    if (!name.trim() || !endpoint.trim()) {
      setMessage("请填写数据源名称和连接地址");
      return;
    }
    setBusy("create");
    const response = await fetch("/api/data-sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: name.trim(),
        type: sourceType,
        endpoint: endpoint.trim(),
        read_only: true,
        options: {
          ...(bucket && { bucket }),
          ...(prefix && { prefix }),
          ...(collection && { collection }),
          ...(credentialProfile && { credential_profile: credentialProfile }),
        },
      }),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      setMessage(error.detail || "数据源保存失败");
      setBusy(undefined);
      return;
    }
    setAddOpen(false);
    setName("");
    setEndpoint("");
    setBucket("");
    setPrefix("");
    setCollection("");
    setCredentialProfile("");
    setMessage("数据源已注册，原始数据未被复制或修改");
    await loadSources();
    setBusy(undefined);
  }

  async function syncSource(source: ManagedSource) {
    setBusy(source.id);
    setMessage("");
    const response = await fetch(`/api/data-sources/${source.id}/sync`, {
      method: "POST",
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) setMessage(result.detail || "同步失败");
    else {
      setMessage(`索引完成：${result.asset_count} 个图像资产`);
      await loadSources();
    }
    setBusy(undefined);
  }

  async function deleteSource(source: ManagedSource) {
    if (!window.confirm(`删除数据源“${source.name}”及其索引？原目录和标准资产不会被删除。`)) return;
    setBusy(source.id);
    setMessage("");
    const response = await fetch(`/api/data-sources/${source.id}`, { method: "DELETE" });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      setMessage(result.detail || "删除数据源失败");
    } else {
      setMessage("数据源及其索引已删除；原目录和标准资产保持不变");
      await loadSources();
    }
    setBusy(undefined);
  }

  const filteredSources = sources.filter((source) =>
    `${source.name} ${source.endpoint} ${source.type}`
      .toLowerCase()
      .includes(searchSource.toLowerCase()),
  );
  const actionLabel = (type: ManagedSource["type"]) =>
    type === "local" ? "建立索引" : type === "oss" || type === "minio" ? "同步" : "读取";
  const statusLabel = (source: ManagedSource) => {
    if (!source.last_sync_at) return "待同步";
    if (source.status === "offline") return "不可访问";
    if (source.status === "warning") return "需要检查";
    return source.type === "local" ? "已索引" : "已同步";
  };
  return (
    <div className="stack">
      <section className="management-hero">
        <div>
          <small>数据中心入口</small>
          <h2>统一管理原始数据与标准数据</h2>
          <p>
            数据源以索引关联为主，人工标注 XML 可在图像旁原位维护；整理后的核心资产写入标准目录。
          </p>
        </div>
        <button className="btn primary" onClick={() => setAddOpen(true)}>
          <Plus size={14} />
          添加数据源
        </button>
      </section>
      <section className="data-boundary">
        <article>
          <i>
            <LockKeyhole size={18} />
          </i>
          <span>
            <small>原始数据源 · 索引接入</small>
            <strong>本地目录 / OSS / MinIO / Redis / MongoDB</strong>
            <em>读取文件、对象或图像链接；本地图像允许维护同名 XML</em>
          </span>
        </article>
        <ArrowRight size={18} />
        <article>
          <i>
            <TableProperties size={18} />
          </i>
          <span>
            <small>平台管理信息</small>
            <strong>索引、映射、版本、配置、处理记录</strong>
            <em>记录数据如何被理解、使用和处理</em>
          </span>
        </article>
        <ArrowRight size={18} />
        <article>
          <i>
            <HardDrive size={18} />
          </i>
          <span>
            <small>标准数据存储</small>
            <strong>{storagePath}</strong>
            <em>当前使用本地目录，后续可扩展其他存储</em>
          </span>
        </article>
      </section>
      <section className="management-layout">
        <main className="source-registry">
          <header>
            <span>
              <small>来源连接</small>
              <h3>数据源</h3>
            </span>
            <div>
              <label>
                <Search size={14} />
                <input
                  placeholder="搜索数据源"
                  value={searchSource}
                  onChange={(event) => setSearchSource(event.target.value)}
                />
              </label>
              <button className="btn" onClick={() => loadSources()}>
                <RefreshCw size={13} />
                刷新列表
              </button>
            </div>
          </header>
          {message && <div className="source-message">{message}</div>}
          {filteredSources.length === 0 && (
            <div className="source-empty">
              <Database size={20} />
              <b>还没有注册数据源</b>
              <span>添加只保存连接和映射配置，不会导入原始数据。</span>
            </div>
          )}
          {filteredSources.map((source, i) => {
            const Icon = typeInfo[source.type].Icon;
            return (
            <article key={source.id}>
              <i className={`registry-icon r${i}`}>
                <Icon size={17} />
              </i>
              <span>
                <strong>{source.name}</strong>
                <small>{source.endpoint}</small>
                <em>
                  {source.asset_count
                    ? `${source.asset_count.toLocaleString()} 个已关联资产`
                    : "仅保存连接配置 · 原数据只读"}
                </em>
              </span>
              <b>{typeInfo[source.type].label}</b>
              <div>
                <i className={busy === source.id ? "syncing" : ""} />
                {busy === source.id ? "处理中" : statusLabel(source)}
              </div>
              <div className="source-actions">
                <button disabled={Boolean(busy)} title={actionLabel(source.type)} onClick={() => syncSource(source)}><RefreshCw size={13} /></button>
                <button disabled={Boolean(busy)} className="danger" title="删除数据源" onClick={() => deleteSource(source)}><Trash2 size={13} /></button>
              </div>
            </article>
          )})}
        </main>
        <aside className="storage-panel">
          <header>
            <small>受管存储</small>
            <h3>标准数据位置</h3>
          </header>
          <div className="storage-main">
            <i>
              <HardDrive size={20} />
            </i>
            <span>
              <strong>本地标准数据目录</strong>
              <code>{storagePath}</code>
            </span>
            <em>默认</em>
          </div>
          <dl>
            <div>
              <dt>存储内容</dt>
              <dd>标准图像、标注与处理产出</dd>
            </div>
            <div>
              <dt>目录规则</dt>
              <dd>大类 / 分支 / 版本</dd>
            </div>
            <div>
              <dt>占用空间</dt>
              <dd>70.4 GB / 200 GB</dd>
            </div>
          </dl>
          <div className="storage-meter">
            <i>
              <b style={{ width: "35%" }} />
            </i>
            <span>35%</span>
          </div>
          <div className="storage-settings-note"><Settings size={12} />在系统设置中修改存储位置</div>
          <footer>
            <CircleAlert size={13} />
            <span>
              这里只存储标准化或处理后的数据，原始数据仍保留在来源中。
            </span>
          </footer>
        </aside>
      </section>
      <section className="source-registry dataset-registry">
        <header><span><small>核心标准目录</small><h3>数据集</h3></span><div><button className="btn" onClick={() => loadSources()}><RefreshCw size={13} />刷新数据集</button></div></header>
        {!standardCategories.length && <div className="source-empty"><Archive size={20} /><b>还没有标准数据集</b><span>完成数据同步后，将按类型、分支和版本在这里登记。</span></div>}
        {standardCategories.map((item, index) => {
          const versionCount = new Set(item.branches.flatMap((branch) => branch.versions.map((version) => version.name))).size;
          return <article key={item.name}>
            <i className={`registry-icon r${index % 5}`}><Archive size={17} /></i>
            <span><strong>{item.name}</strong><small>{storagePath}\{item.name}</small><em>标准目录中的整合数据，不依赖原数据源记录</em></span>
            <b>{item.branches.length} 个分支</b>
            <div><i />{item.count.toLocaleString()} 组</div>
            <div>{versionCount} 个版本</div>
          </article>;
        })}
      </section>
      {addOpen && (
        <div className="import-backdrop" onMouseDown={() => setAddOpen(false)}>
          <section
            className="source-dialog"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header>
              <span>
                <small>只读接入</small>
                <h2>添加数据源</h2>
                <p>相同连接位置会复用已有记录，避免重复来源。</p>
              </span>
              <button onClick={() => setAddOpen(false)}>
                <X size={16} />
              </button>
            </header>
            <div className="source-types">
              {sourceTypes.map(({ id, label, Icon }) => (
                <button
                  className={sourceType === id ? "active" : ""}
                  onClick={() => {
                    setSourceType(id);
                    setEndpoint("");
                  }}
                  key={id}
                >
                  <Icon size={17} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
            <div className="source-form">
              <label>
                <span>数据源名称</span>
                <input
                  placeholder="例如：几何图像样本库"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label>
                <span>
                  {sourceType === "local"
                    ? "本地目录"
                    : sourceType === "redis" || sourceType === "mongodb"
                      ? "连接地址"
                      : "服务地址"}
                </span>
                <div>
                  <input
                    value={endpoint}
                    onChange={(event) => setEndpoint(event.target.value)}
                    placeholder={
                      sourceType === "local"
                        ? "D:\\data\\images"
                        : sourceType === "redis"
                          ? "redis://127.0.0.1:6379/0"
                          : sourceType === "mongodb"
                            ? "mongodb://127.0.0.1:27017/database"
                            : "https://对象存储服务地址"
                    }
                  />
                  {sourceType === "local" && (
                    <button
                      type="button"
                      className="btn"
                      onClick={openDirectoryBrowser}
                    >
                      <Folder size={13} />
                      浏览
                    </button>
                  )}
                </div>
              </label>
              {(sourceType === "oss" || sourceType === "minio") && (
                <>
                  <label>
                    <span>Bucket</span>
                    <input
                      value={bucket}
                      onChange={(event) => setBucket(event.target.value)}
                      placeholder="图像所在 Bucket"
                    />
                  </label>
                  <label>
                    <span>对象前缀（可选）</span>
                    <input
                      value={prefix}
                      onChange={(event) => setPrefix(event.target.value)}
                      placeholder="例如 raw/geometry/"
                    />
                  </label>
                  <label>
                    <span>凭证配置标识（可选）</span>
                    <input
                      value={credentialProfile}
                      onChange={(event) => setCredentialProfile(event.target.value)}
                      placeholder="引用服务端凭证，不在页面保存密钥"
                    />
                  </label>
                </>
              )}
              {(sourceType === "redis" || sourceType === "mongodb") && (
                <label>
                  <span>{sourceType === "redis" ? "键匹配规则" : "Collection"}</span>
                  <input
                    value={collection}
                    onChange={(event) => setCollection(event.target.value)}
                    placeholder={sourceType === "redis" ? "例如 vision:*" : "例如 image_records"}
                  />
                </label>
              )}
              <label className="readonly-check">
                <input type="checkbox" defaultChecked />
                <span>
                  <b>索引接入</b>
                  <small>不移动图像；人工标注可维护同目录 XML</small>
                </span>
              </label>
            </div>
            <footer>
              <button className="btn" onClick={() => setAddOpen(false)}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={busy === "create"}
                onClick={saveSource}
              >
                {busy === "create" ? "保存中..." : "保存数据源"}
              </button>
            </footer>
          </section>
          {directoryOpen && (
            <section
              className="directory-dialog"
              onMouseDown={(event) => event.stopPropagation()}
            >
              <header>
                <span>
                  <small>服务端文件系统</small>
                  <h2>选择本地目录</h2>
                  <p>{directoryPath || "选择磁盘"}</p>
                </span>
                <button type="button" onClick={() => setDirectoryOpen(false)}>
                  <X size={16} />
                </button>
              </header>
              <div className="directory-toolbar">
                <button
                  type="button"
                  className="btn"
                  disabled={!directoryPath}
                  onClick={() => browseDirectory()}
                >
                  磁盘
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!directoryParent}
                  onClick={() => directoryParent && browseDirectory(directoryParent)}
                >
                  <ChevronLeft size={13} />
                  上一级
                </button>
                <code>{directoryPath || "此电脑"}</code>
              </div>
              {directoryError && <div className="directory-error">{directoryError}</div>}
              <div className="directory-list">
                {!directoryPath &&
                  directoryRoots.map((root) => (
                    <button type="button" key={root} onClick={() => browseDirectory(root)}>
                      <HardDrive size={17} />
                      <span>{root}</span>
                      <ChevronRight size={14} />
                    </button>
                  ))}
                {directoryPath && directoryEntries.length === 0 && (
                  <div className="directory-empty">当前目录没有子文件夹</div>
                )}
                {directoryEntries.map((entry) => (
                  <button type="button" key={entry.path} onClick={() => browseDirectory(entry.path)}>
                    <Folder size={17} />
                    <span>{entry.name}</span>
                    <ChevronRight size={14} />
                  </button>
                ))}
              </div>
              <footer>
                <span>仅选择目录，不会上传或修改其中的文件。</span>
                <button type="button" className="btn" onClick={() => setDirectoryOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={!directoryPath}
                  onClick={() => {
                    setEndpoint(directoryPath);
                    setDirectoryOpen(false);
                  }}
                >
                  选择此目录
                </button>
              </footer>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

function ManagedStorageBrowser({ assets, total, annotationCount, selectedId, onSelect, onRefresh, storagePath }: {
  assets: IndexedAsset[];
  total: number;
  annotationCount: number;
  selectedId: string;
  onSelect: (id: string) => void;
  onRefresh: () => void;
  storagePath: string;
}) {
  type StorageHierarchy = { image_count: number; group_count: number; annotation_count: number; categories: { name: string; count: number; branches: { name: string; count: number; versions: { name: string; count: number }[] }[] }[] };
  const [hierarchy, setHierarchy] = useState<StorageHierarchy | null>(null);
  const [category, setCategory] = useState("");
  const [branch, setBranch] = useState("");
  const [version, setVersion] = useState("");
  const [search, setSearch] = useState("");
  const [strategy, setStrategy] = useState<"primary" | "groups" | "annotated">("primary");
  const [page, setPage] = useState(0);
  const [displayAssets, setDisplayAssets] = useState(assets);
  const [displayTotal, setDisplayTotal] = useState(total);
  const [branchGroups, setBranchGroups] = useState<{ branch: string; total: number; items: IndexedAsset[] }[]>([]);
  const [versionGroups, setVersionGroups] = useState<{ version: string; total: number; items: IndexedAsset[] }[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshSequence, setRefreshSequence] = useState(0);
  const [previewLimit, setPreviewLimit] = useState(8);
  const browserRef = useRef<HTMLElement>(null);
  const pageSize = 36;
  const contentUrl = (path: string) => `/api/storage/content?path=${encodeURIComponent(path)}`;
  const categoryInfo = hierarchy?.categories.find((item) => item.name === category);
  const branchInfo = categoryInfo?.branches.find((item) => item.name === branch);
  const visibleAssets = category && !branch ? branchGroups.flatMap((group) => group.items) : branch && !version ? versionGroups.flatMap((group) => group.items) : displayAssets;
  const selected = visibleAssets.find((asset) => asset.id === selectedId) || visibleAssets[0];
  useEffect(() => {
    Object.assign(managedDataViewSession, { category, branch, version, selectedAssetId: selected?.id || "" });
  }, [category, branch, version, selected?.id]);

  async function refreshHierarchy(force = false) {
    const response = await fetch(`/api/storage/hierarchy${force ? "?refresh=true" : ""}`);
    if (response.ok) setHierarchy(await response.json());
  }

  useEffect(() => { refreshHierarchy(); }, [storagePath]);
  useEffect(() => {
    const browser = browserRef.current;
    if (!browser) return;
    const updatePreviewLimit = () => {
      const availableWidth = Math.max(168, browser.clientWidth - 328);
      const columns = Math.max(1, Math.min(20, Math.floor((availableWidth + 10) / 178)));
      setPreviewLimit(columns);
    };
    updatePreviewLimit();
    const observer = new ResizeObserver(updatePreviewLimit);
    observer.observe(browser);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!category) {
      setDisplayAssets([]); setBranchGroups([]); setVersionGroups([]); setDisplayTotal(0);
      onSelect(""); setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    let url: string;
    if (category && !branch) {
      const params = new URLSearchParams({ category, limit_per_branch: String(previewLimit) });
      if (search) params.set("search", search);
      if (strategy === "annotated") params.set("annotated_only", "true");
      url = `/api/storage/branch-previews?${params}`;
    } else if (branch && !version) {
      const params = new URLSearchParams({ category, branch, limit_per_version: String(previewLimit) });
      if (search) params.set("search", search);
      if (strategy === "annotated") params.set("annotated_only", "true");
      url = `/api/storage/version-previews?${params}`;
    } else {
      const params = new URLSearchParams({ skip: String(page * pageSize), limit: String(pageSize) });
      if (category) params.set("category", category);
      if (branch) params.set("branch", branch);
      if (version) params.set("version", version);
      if (search) params.set("search", search);
      if (strategy === "annotated") params.set("annotated_only", "true");
      url = `/api/storage/assets?${params}`;
    }
    fetch(url, { signal: controller.signal }).then((response) => response.json()).then((result) => {
      if (category && !branch) {
        setBranchGroups(result.items || []); setVersionGroups([]); setDisplayAssets([]);
        setDisplayTotal((result.items || []).reduce((sum: number, group: { total: number }) => sum + group.total, 0));
        const items = (result.items || []).flatMap((group: { items: IndexedAsset[] }) => group.items);
        onSelect(items[0]?.id || "");
      } else if (branch && !version) {
        setVersionGroups(result.items || []); setBranchGroups([]); setDisplayAssets([]);
        setDisplayTotal((result.items || []).reduce((sum: number, group: { total: number }) => sum + group.total, 0));
        const items = (result.items || []).flatMap((group: { items: IndexedAsset[] }) => group.items);
        onSelect(items[0]?.id || "");
      } else {
        setDisplayAssets(result.items || []); setDisplayTotal(result.total || 0); setBranchGroups([]); setVersionGroups([]);
        onSelect((result.items || [])[0]?.id || "");
      }
    }).catch((error) => { if (error.name !== "AbortError") setDisplayAssets([]); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [category, branch, version, search, strategy, page, storagePath, refreshSequence, previewLimit]);

  const annotationColor = (label: string) => ["#e34f62", "#238bcb", "#dc8a16", "#6f55c7", "#1c9772"][Math.abs(Number.parseInt(label, 10) || 0) % 5];
  const annotationBoxes = (asset: IndexedAsset) => asset.xml?.image_width && asset.xml.image_height ? (asset.xml.objects || []).map((object) => ({
    ...object,
    left: (object.xmin / asset.xml!.image_width!) * 100,
    top: (object.ymin / asset.xml!.image_height!) * 100,
    width: ((object.xmax - object.xmin) / asset.xml!.image_width!) * 100,
    height: ((object.ymax - object.ymin) / asset.xml!.image_height!) * 100,
  })) : [];
  const assetCard = (asset: IndexedAsset) => <button className={`${selected?.id === asset.id ? "selected" : ""} ${strategy === "groups" ? "group-card" : ""} ${strategy === "annotated" ? "annotated-card" : ""}`.trim()} onClick={() => onSelect(asset.id)} key={asset.id}>
    <div className="asset-card-visual" style={strategy === "annotated" && asset.xml?.image_width && asset.xml.image_height ? { aspectRatio: `${asset.xml.image_width} / ${asset.xml.image_height}` } : undefined}>
      {strategy === "groups" ? <div className="group-card-preview"><div className="group-primary"><img src={contentUrl(asset.relative_path)} loading="lazy" /><span>主图</span></div><div className="group-companions">{asset.companion_images.slice(0, 3).map((path, index) => <img src={contentUrl(path)} loading="lazy" alt={`关联小图 ${index + 1}`} key={path} />)}{!asset.companion_images.length && <small>无关联小图</small>}{asset.companion_images.length > 3 && <b>+{asset.companion_images.length - 3}</b>}</div></div> : <><img src={contentUrl(asset.relative_path)} loading="lazy" /><span>{strategy === "annotated" ? "标注预览" : "原图"}</span>{strategy === "annotated" && <div className="card-annotations">{annotationBoxes(asset).map((box) => <i className="card-annotation-box" style={{ left: `${box.left}%`, top: `${box.top}%`, width: `${box.width}%`, height: `${box.height}%`, borderColor: annotationColor(box.label), color: annotationColor(box.label) }} key={box.id}><b>{box.label}</b></i>)}</div>}</>}
      {asset.xml && <em>{strategy === "annotated" ? `${asset.xml.object_count} 个目标` : "XML"}</em>}
    </div>
    <strong>{asset.filename}</strong><small>{asset.companion_images.length} 张小图 · {asset.xml ? `${asset.xml.object_count} 个目标` : "未标注"}</small>
  </button>;

  return <section className="managed-browser" ref={browserRef}>
    <header>
      <span><small>核心标准目录</small><h3>标准图像与标注文档</h3><p>{storagePath}</p></span>
      <div><em>{hierarchy?.group_count ?? total} 个数据组</em><em>{hierarchy?.annotation_count ?? annotationCount} 份 XML</em><button className="btn" onClick={async () => { onRefresh(); await refreshHierarchy(true); setRefreshSequence((value) => value + 1); }}><RefreshCw size={13} />刷新</button></div>
    </header>
    <div className="managed-toolbar">
      <label><span>类型</span><SearchableSelect ariaLabel="标准目录类型" value={category} placeholder="全部类型" emptyLabel="全部类型" options={(hierarchy?.categories || []).map((item) => ({ value: item.name, label: `${item.name} (${item.count})` }))} onChange={(value) => { setCategory(value); setBranch(""); setVersion(""); setPage(0); }} /></label>
      <label><span>分支</span><SearchableSelect ariaLabel="标准目录分支" value={branch} disabled={!category} placeholder={category ? "全部分支" : "请先选择类型"} emptyLabel="全部分支" options={(categoryInfo?.branches || []).map((item) => ({ value: item.name, label: `${item.name} (${item.count})` }))} onChange={(value) => { setBranch(value); setVersion(""); setPage(0); }} /></label>
      <label><span>版本</span><SearchableSelect ariaLabel="标准目录版本" value={version} disabled={!branch} placeholder={branch ? "全部版本" : "请先选择分支"} emptyLabel="全部版本" options={(branchInfo?.versions || []).map((item) => ({ value: item.name, label: `${item.name} (${item.count})` }))} onChange={(value) => { setVersion(value); setPage(0); }} /></label>
      <label className="managed-search"><span>搜索当前标准层级</span><div><Search size={13} /><input disabled={!category} value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} placeholder={category ? "文件名或标准路径" : "请先选择类型"} /></div></label>
    </div>
    <section className="display-policy managed-display-policy">
      <span><small>数据展示策略</small><b>原数据为主，关联信息随主图展示</b></span>
      <div>{[["primary", "原图"], ["groups", "数据组"], ["annotated", "标注"]].map(([id, label]) => <button className={strategy === id ? "active" : ""} onClick={() => { setStrategy(id as typeof strategy); setPage(0); }} key={id}>{label}</button>)}</div>
      <p>{strategy === "primary" && "仅按正常顺序浏览主图，关联信息保留在详情中。"}{strategy === "groups" && "以主图为一组，在卡片内组合展示关联小图。"}{strategy === "annotated" && "仅展示存在 XML 的主图，并直接叠加目标框与类别。"}</p>
    </section>
    {!category ? <div className="managed-empty"><Archive size={22} /><b>先选择标准数据类型</b><span>未选择时不读取、不展示标准目录中的图像。</span></div> : !loading && !visibleAssets.length ? <div className="managed-empty"><Archive size={22} /><b>当前标准层级暂无图像</b><span>同步后的标准资产会按类型、分支和版本统一展示。</span></div> : <div className="managed-browser-body">
      <div className={(category && !branch) || (branch && !version) ? "managed-groups" : "managed-grid"}>
        {loading && <div className="browser-loading"><RefreshCw className="spin" />正在读取标准目录</div>}
        {!loading && category && !branch && branchGroups.map((group) => <section className="managed-group" key={group.branch}><header><span><small>分支</small><b>{group.branch}</b><em>{group.total} 个数据组 · 当前预览 {group.items.length} 组</em></span><button onClick={() => setBranch(group.branch)}>进入分支 <ChevronRight size={13} /></button></header><div className="managed-grid">{group.items.map(assetCard)}</div></section>)}
        {!loading && branch && !version && versionGroups.map((group) => <section className="managed-group" key={group.version}><header><span><small>版本</small><b>{group.version}</b><em>{group.total} 个数据组 · 当前预览 {group.items.length} 组</em></span><button onClick={() => setVersion(group.version)}>查看全部 <ChevronRight size={13} /></button></header><div className="managed-grid">{group.items.map(assetCard)}</div></section>)}
        {!loading && version && displayAssets.map(assetCard)}
      </div>
      <aside>
        {selected && <><div className="managed-preview"><img src={contentUrl(selected.relative_path)} /></div><h4>{selected.filename}</h4><dl>
          <div><dt>标准路径</dt><dd>{selected.relative_path}</dd></div>
          <div><dt>分类层级</dt><dd>{selected.hierarchy.join(" / ") || "根级"}</dd></div>
          <div><dt>XML 标注</dt><dd>{selected.xml ? `${selected.xml.object_count} 个目标` : "暂无标注"}</dd></div>
          <div><dt>类别</dt><dd>{selected.xml ? Object.keys(selected.xml.classes).join("、") || "无目标" : "—"}</dd></div>
        </dl>{selected.companion_images.length > 0 && <div className="managed-companions"><b>关联小图 · {selected.companion_images.length}</b><div>{selected.companion_images.map((path) => <img src={contentUrl(path)} title={path} key={path} />)}</div></div>}<p><CircleCheck size={12} />资产按标准相对路径唯一管理，不依赖原数据源记录。</p></>}
      </aside>
    </div>}
    {version && displayTotal > pageSize && <footer className="managed-pagination"><span>共 {displayTotal} 个标准数据组</span><div><button disabled={page === 0} onClick={() => setPage((value) => Math.max(0, value - 1))}><ChevronLeft size={13} /></button><b>{page + 1}</b><button disabled={(page + 1) * pageSize >= displayTotal} onClick={() => setPage((value) => value + 1)}><ChevronRight size={13} /></button></div></footer>}
  </section>;
}

function DatasetManagement() {
  const [storagePath, setStoragePath] = useState("D:\\VisPraxis\\managed-data");
  const [selectedId, setSelectedId] = useState("");
  async function loadStorage() {
    const response = await fetch("/api/storage");
    if (response.ok) setStoragePath((await response.json()).endpoint);
  }
  useEffect(() => { loadStorage(); }, []);
  return <div className="stack dataset-management-page">
    <section className="source-bar dataset-management-bar">
      <div><i><Archive size={18} /></i><span><small>所有标准数据</small><strong>数据集管理</strong><code>{storagePath}</code></span></div>
      <div className="source-stats"><span><b>类型</b><small>标准大类</small></span><span><b>分支</b><small>具体任务</small></span><span><b>版本</b><small>标准版本</small></span></div>
    </section>
    <ManagedStorageBrowser assets={[]} total={0} annotationCount={0} selectedId={selectedId} onSelect={setSelectedId} onRefresh={loadStorage} storagePath={storagePath} />
  </div>;
}

function ImageDataCenter({ page, active }: { page: number; active: boolean }) {
  const visitedPages = useRef(new Set<number>());
  visitedPages.current.add(page);
  const persistentPages = [
    DataManagement,
    IndexedImageBrowser,
    ImportExport,
    DatasetManagement,
    ManualAnnotation,
    ToolLibrary,
  ];

  return <div className="data-center-pages">
    {persistentPages.map((Page, index) => visitedPages.current.has(index) && (
      <section className="center-page-content data-center-tab-panel" hidden={page !== index} key={index}>
        {index === 4 ? <ManualAnnotation active={active && page === 4} /> : <Page />}
      </section>
    ))}
  </div>;
}

function LegacyImageDataCenter({ page }: { page: number }) {
  const [selected, setSelected] = useState(0);
  const samples = Array.from({ length: 8 }, (_, i) => ({
    id: i,
    original: `/samples/geometry-matching/${i}.jpg`,
    name: `${i}.jpg`,
    objects: i % 3 === 0 ? 2 : 3,
  }));
  if (page === 0) return <DataManagement />;
  if (page === 2) return <ImportExport />;
  if (page === 3) return <DatasetManagement />;
  if (page === 4) return <ManualAnnotation />;
  if (page === 5) return <ToolLibrary />;
  if (page === 1) return <IndexedImageBrowser />;
  const item = samples[selected];
  return (
    <div className="data-center-page">
      <section className="source-bar">
        <div>
          <i>
            <Folder size={18} />
          </i>
          <span>
            <small>当前本地数据源</small>
            <strong>visionengine_geometry</strong>
            <code>D:\yl\desktop\test\visionengine\visionengine_geometry</code>
          </span>
        </div>
        <div className="source-stats">
          <span>
            <b>visionengine_geometry</b>
            <small>大类</small>
          </span>
          <span>
            <b>click_the_two_matching_shapes</b>
            <small>分支</small>
          </span>
          <span>
            <b>20261109</b>
            <small>版本</small>
          </span>
        </div>
        <button className="btn">
          <Settings size={14} />
          配置数据源
        </button>
      </section>
      <section className="browser-toolbar">
        <div className="path-crumb">
          <FolderTree size={15} />
          <span>visionengine_geometry</span>
          <ChevronRight size={12} />
          <span>click_the_two_matching_shapes</span>
          <ChevronRight size={12} />
          <b>20261109</b>
        </div>
        <label>
          <Search size={14} />
          <input placeholder="搜索文件名、任务或样本 ID" />
        </label>
        <div className="view-switch">
          <button className="active" title="缩略图">
            <Grid2X2 size={15} />
          </button>
          <button title="列表">
            <List size={15} />
          </button>
        </div>
      </section>
      <div className="asset-layout">
        <section className="asset-grid">
          {samples.map((s, i) => (
            <button
              className={selected === i ? "selected" : ""}
              onClick={() => setSelected(i)}
              key={s.id}
            >
              <div>
                <img src={s.original} />
                <span>大图</span>
                {selected === i && (
                  <i>
                    <Check size={12} />
                  </i>
                )}
              </div>
              <strong>{s.name}</strong>
              <small>大图 + XML · {s.objects} 个目标</small>
            </button>
          ))}
        </section>
        <aside className="asset-inspector">
          <header>
            <span>
              <small>样本详情</small>
              <h3>{item.name}</h3>
            </span>
            <button>
              <X size={15} />
            </button>
          </header>
          <div className="asset-preview">
            <img src={item.original} />
          </div>
          <dl>
            <div>
              <dt>组合类型</dt>
              <dd>
                <span className="role-tag">大图 + XML</span>
              </dd>
            </div>
            <div>
              <dt>大类 / 分支</dt>
              <dd>geometry / matching_shapes</dd>
            </div>
            <div>
              <dt>参考标注</dt>
              <dd>{item.id}.xml · 已处理数据</dd>
            </div>
            <div>
              <dt>目标规则</dt>
              <dd>0 = 普通目标 · 1 = 关键目标</dd>
            </div>
            <div>
              <dt>标准化状态</dt>
              <dd className="ok">
                <CircleCheck size={12} />
                主体与标注已关联
              </dd>
            </div>
          </dl>
          <div className="paired-preview xml-preview">
            <span>
              <small>XML 解析结果</small>
              <b>{item.id}.xml</b>
            </span>
            <code>
              class 0 · {item.objects - 1}
              <br />
              class 1 · 1
            </code>
          </div>
          <footer>
            <button className="btn">查看原文件</button>
            <button className="btn primary">加入处理</button>
          </footer>
        </aside>
      </div>
      <section className="pagination">
        <span>第 1–8 项，当前批次共 28 个样本</span>
        <div>
          <button disabled>
            <ChevronLeft size={14} />
          </button>
          <button className="active">1</button>
          <button>2</button>
          <button>3</button>
          <button>4</button>
          <button>
            <ChevronRight size={14} />
          </button>
        </div>
        <select defaultValue="8">
          <option>8 条 / 页</option>
          <option>24 条 / 页</option>
        </select>
      </section>
      <DatasetInfo />
    </div>
  );
}

type IndexedAsset = {
  id: string;
  source_id: string;
  relative_path: string;
  filename: string;
  size_bytes: number;
  modified_at: string;
  group_key: string;
  role: "primary" | "companion";
  primary_relative_path: string | null;
  hierarchy: string[];
  companion_images: string[];
  xml: null | {
    path: string;
    object_count: number;
    classes: Record<string, number>;
    image_width?: number | null;
    image_height?: number | null;
    objects?: { id: string; label: string; xmin: number; ymin: number; xmax: number; ymax: number }[];
  };
};

type DataViewSession = {
  sourceId: string;
  category: string;
  branch: string;
  version: string;
  statuses: string[];
  selectedAssetId: string;
  strategy: "primary" | "groups" | "annotated";
  search: string;
  page: number;
};

const dataViewSession: DataViewSession = {
  sourceId: "",
  category: "",
  branch: "",
  version: "",
  statuses: [],
  selectedAssetId: "",
  strategy: "primary",
  search: "",
  page: 0,
};

const managedDataViewSession = { category: "", branch: "", version: "", selectedAssetId: "" };

type SearchableSelectOption = {
  value: string;
  label: string;
  keywords?: string;
};

function SearchableSelect({
  value,
  options,
  onChange,
  placeholder,
  emptyLabel,
  disabled = false,
  ariaLabel,
  className = "",
}: {
  value: string;
  options: SearchableSelectOption[];
  onChange: (value: string) => void;
  placeholder: string;
  emptyLabel?: string;
  disabled?: boolean;
  ariaLabel: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const selectedOption = options.find((option) => option.value === value);
  const normalizedQuery = query.trim().toLowerCase();
  const filteredOptions = useMemo(() => options.filter((option) =>
    !normalizedQuery || `${option.label} ${option.keywords || ""}`.toLowerCase().includes(normalizedQuery),
  ), [options, normalizedQuery]);
  const optionLimit = normalizedQuery ? 80 : 40;
  const visibleOptions = filteredOptions.slice(0, optionLimit);
  const displayValue = open ? query : selectedOption?.label || "";

  function select(nextValue: string) {
    onChange(nextValue);
    setQuery("");
    setOpen(false);
  }

  useEffect(() => {
    if (disabled) { setOpen(false); setQuery(""); }
  }, [disabled]);

  function openAndFocus() {
    if (disabled) return;
    setOpen(true);
    inputRef.current?.focus();
  }

  return (
    <div
      className={`filter-select ${open ? "open" : ""} ${className}`.trim()}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          event.preventDefault();
          openAndFocus();
        }
      }}
    >
      <input
        ref={inputRef}
        aria-label={ariaLabel}
        role="combobox"
        aria-expanded={open}
        autoComplete="off"
        disabled={disabled}
        value={displayValue}
        placeholder={placeholder}
        onFocus={() => { setQuery(""); setOpen(true); }}
        onChange={(event) => { setQuery(event.target.value); setOpen(true); }}
        onKeyDown={(event) => {
          if (event.key === "Escape") { setQuery(""); setOpen(false); inputRef.current?.blur(); }
          if (event.key === "Enter" && filteredOptions.length === 1) { event.preventDefault(); select(filteredOptions[0].value); }
        }}
        onBlur={() => window.setTimeout(() => { setQuery(""); setOpen(false); }, 120)}
      />
      <button
        type="button"
        className="filter-select-toggle"
        aria-label={`${ariaLabel}选项`}
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => { if (open) { setQuery(""); setOpen(false); inputRef.current?.blur(); } else openAndFocus(); }}
      ><ChevronRight className="filter-select-chevron" size={13} /></button>
      {open && <div className="filter-select-menu" role="listbox">
        {emptyLabel && !normalizedQuery && <button type="button" className={!value ? "selected" : ""} onMouseDown={(event) => event.preventDefault()} onClick={() => select("")}><span>{emptyLabel}</span>{!value && <Check size={12} />}</button>}
        {visibleOptions.map((option) => <button type="button" className={option.value === value ? "selected" : ""} role="option" aria-selected={option.value === value} key={option.value} onMouseDown={(event) => event.preventDefault()} onClick={() => select(option.value)}><span>{option.label}</span>{option.value === value && <Check size={12} />}</button>)}
        {filteredOptions.length > visibleOptions.length && <small className="filter-select-more">还有 {filteredOptions.length - visibleOptions.length} 项，请输入关键词缩小范围</small>}
        {!filteredOptions.length && <small>没有匹配项</small>}
      </div>}
    </div>
  );
}

function IndexedImageBrowser() {
  const [sources, setSources] = useState<ManagedSource[]>([]);
  const [sourceId, setSourceId] = useState(dataViewSession.sourceId);
  const [category, setCategory] = useState(dataViewSession.category);
  const [branch, setBranch] = useState(dataViewSession.branch);
  const [version, setVersion] = useState(dataViewSession.version);
  const [hierarchyInfo, setHierarchyInfo] = useState<{ type: string; branches: { name: string; count: number; versions: { name: string; count: number }[] }[]; categories?: { name: string; count: number; branches: { name: string; count: number; versions: { name: string; count: number }[] }[] }[]; status_paths: string[]; examples: { type?: string; branch?: string; version?: string }; directory_paths: string[]; dataset_mappings?: unknown[]; hierarchy_analysis?: { summary?: string; provider?: string } } | null>(null);
  const [examples, setExamples] = useState({ type: "", branch: "", version: "" });
  const [selectedStatuses, setSelectedStatuses] = useState<string[]>([...dataViewSession.statuses]);
  const [statusDraft, setStatusDraft] = useState("");
  const [branchGroups, setBranchGroups] = useState<{ branch: string; total: number; items: IndexedAsset[] }[]>([]);
  const [versionGroups, setVersionGroups] = useState<{ version: string; total: number; items: IndexedAsset[] }[]>([]);
  const [assets, setAssets] = useState<IndexedAsset[]>([]);
  const [selectedId, setSelectedId] = useState(dataViewSession.selectedAssetId);
  const [inspectorPreviewPath, setInspectorPreviewPath] = useState("");
  const [strategy, setStrategy] = useState<"primary" | "groups" | "annotated">(dataViewSession.strategy);
  const [search, setSearch] = useState(dataViewSession.search);
  const [page, setPage] = useState(dataViewSession.page);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [analyzingHierarchy, setAnalyzingHierarchy] = useState(false);
  const [hierarchyMessage, setHierarchyMessage] = useState("");
  const pageSize = 48;

  useEffect(() => {
    Object.assign(dataViewSession, { sourceId, category, branch, version, statuses: [...selectedStatuses], selectedAssetId: selectedId, strategy, search, page });
  }, [sourceId, category, branch, version, selectedStatuses, selectedId, strategy, search, page]);

  useEffect(() => {
    fetch("/api/data-sources")
      .then((response) => response.json())
      .then((items: ManagedSource[]) => {
        const indexed = items.filter((item) => item.asset_count > 0);
        setSources(indexed);
        if (sourceId && !indexed.some((item) => item.id === sourceId)) {
          setSourceId("");
          setCategory("");
          setBranch("");
          setVersion("");
          setSelectedStatuses([]);
        }
      });
  }, [sourceId]);

  useEffect(() => {
    setHierarchyInfo(null);
    setHierarchyMessage("");
    setExamples({ type: "", branch: "", version: "" });
    if (!sourceId) { setAssets([]); setVersionGroups([]); return; }
    const controller = new AbortController();
    fetch(`/api/data-sources/${sourceId}/hierarchy`, { signal: controller.signal }).then((response) => response.json()).then((result) => {
      setHierarchyInfo(result);
      setExamples({ type: result.examples?.type || result.type, branch: result.examples?.branch || "", version: result.examples?.version || "" });
    }).catch((error) => { if (error.name !== "AbortError") setHierarchyInfo(null); });
    return () => controller.abort();
  }, [sourceId]);

  useEffect(() => {
    if (!sourceId || (category && !branch) || (branch && !version)) { setAssets([]); return; }
    const controller = new AbortController();
    setLoading(true);
    const params = new URLSearchParams({ skip: String(page * pageSize), limit: String(pageSize) });
    if (category) params.set("category", category);
    if (branch) params.set("branch", branch);
    if (version) params.set("version", version);
    if (search) params.set("search", search);
    if (strategy === "annotated") params.set("annotated_only", "true");
    if (strategy === "groups") params.set("associated_only", "true");
    selectedStatuses.forEach((path) => params.append("status_path", path));
    fetch(`/api/data-sources/${sourceId}/assets?${params}`, { signal: controller.signal })
      .then((response) => response.json())
      .then((result: { items: IndexedAsset[]; total: number }) => {
        setAssets(result.items);
        setTotal(result.total);
        setSelectedId((current) =>
          result.items.some((item) => item.id === current) ? current : result.items[0]?.id || "",
        );
      })
      .catch((error) => { if (error.name !== "AbortError") setAssets([]); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [sourceId, category, branch, version, page, search, selectedStatuses, strategy]);

  useEffect(() => {
    if (!sourceId || !category || branch || !hierarchyInfo) { setBranchGroups([]); return; }
    const controller = new AbortController();
    setLoading(true);
    const params = new URLSearchParams({ category, limit_per_branch: "10" });
    if (search) params.set("search", search);
    if (strategy === "annotated") params.set("annotated_only", "true");
    if (strategy === "groups") params.set("associated_only", "true");
    selectedStatuses.forEach((path) => params.append("status_path", path));
    fetch(`/api/data-sources/${sourceId}/branch-previews?${params}`, { signal: controller.signal })
      .then((response) => response.json())
      .then((result: { items: { branch: string; total: number; items: IndexedAsset[] }[] }) => {
        const groups = result.items || [];
        setBranchGroups(groups.filter((group) => group.total > 0));
        const groupedItems = groups.flatMap((group) => group.items);
        setSelectedId((current) => groupedItems.some((item) => item.id === current) ? current : groupedItems[0]?.id || "");
        setTotal(groups.reduce((sum, group) => sum + group.total, 0));
      }).catch((error) => { if (error.name !== "AbortError") setBranchGroups([]); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [sourceId, category, branch, hierarchyInfo, search, selectedStatuses, strategy]);

  useEffect(() => {
    if (!sourceId || !branch || version || !hierarchyInfo) { setVersionGroups([]); return; }
    const controller = new AbortController();
    setLoading(true);
    const params = new URLSearchParams({ branch, limit_per_version: "10" });
    if (category) params.set("category", category);
    if (search) params.set("search", search);
    if (strategy === "annotated") params.set("annotated_only", "true");
    if (strategy === "groups") params.set("associated_only", "true");
    selectedStatuses.forEach((path) => params.append("status_path", path));
    fetch(`/api/data-sources/${sourceId}/version-previews?${params}`, { signal: controller.signal })
      .then((response) => response.json())
      .then((result: { items: { version: string; total: number; items: IndexedAsset[] }[] }) => {
      const groups = result.items;
      setVersionGroups(groups.filter((group) => group.total > 0));
      const groupedItems = groups.flatMap((group) => group.items);
      setSelectedId((current) => groupedItems.some((item) => item.id === current) ? current : groupedItems[0]?.id || "");
      setTotal(groups.reduce((sum, group) => sum + group.total, 0));
    }).catch((error) => { if (error.name !== "AbortError") setVersionGroups([]); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [sourceId, category, branch, version, hierarchyInfo, search, selectedStatuses, strategy]);

  const source = sources.find((item) => item.id === sourceId);
  const isCompanion = (asset: IndexedAsset) =>
    asset.role === "companion" || /_[0-9]+\.[^.]+$/i.test(asset.filename);
  const applyStrategy = (items: IndexedAsset[]) => items.filter((asset) => {
    if (strategy === "annotated") return Boolean(asset.xml) && !isCompanion(asset);
    if (strategy === "groups") return Boolean(asset.xml || asset.companion_images.length) && !isCompanion(asset);
    return !isCompanion(asset);
  });
  const visibleAssets = applyStrategy(assets);
  const groupedBranchVisible = branchGroups.map((group) => ({ ...group, items: applyStrategy(group.items) })).filter((group) => !["annotated", "groups"].includes(strategy) || group.items.length > 0);
  const groupedVisible = versionGroups.map((group) => ({ ...group, items: applyStrategy(group.items) })).filter((group) => !["annotated", "groups"].includes(strategy) || group.items.length > 0);
  const allVisible = category && !branch
    ? groupedBranchVisible.flatMap((group) => group.items)
    : branch && !version ? groupedVisible.flatMap((group) => group.items) : visibleAssets;
  const selected = allVisible.find((item) => item.id === selectedId) || allVisible[0];
  useEffect(() => { setInspectorPreviewPath(""); }, [selected?.id]);
  const strategyLabel = { primary: "原图", groups: "数据组", annotated: "标注图像" }[strategy];
  const contentUrl = (asset: IndexedAsset) =>
    `/api/data-sources/${asset.source_id}/assets/${asset.id}/content`;
  const relatedContentUrl = (asset: IndexedAsset, relativePath: string) =>
    `/api/data-sources/${asset.source_id}/content?path=${encodeURIComponent(relativePath)}`;
  const hierarchy = selected?.hierarchy || [];
  const combination = selected
    ? `${selected.companion_images.length ? `大图 + ${selected.companion_images.length} 张小图` : "只有大图"}${selected.xml ? " + XML" : ""}`
    : "—";
  const categoryInfo = hierarchyInfo?.categories?.find((item) => item.name === category);
  const availableBranches = categoryInfo?.branches || hierarchyInfo?.branches || [];
  const branchInfo = availableBranches.find((item) => item.name === branch);
  async function saveHierarchy(paths = hierarchyInfo?.status_paths || []) {
    await fetch(`/api/data-sources/${sourceId}/hierarchy-config`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type_example: examples.type, branch_example: examples.branch, version_example: examples.version, status_paths: paths }) });
    setHierarchyInfo((current) => current ? { ...current, status_paths: paths } : current);
    setSelectedStatuses((current) => current.filter((path) => paths.includes(path)));
  }
  async function analyzeHierarchy() {
    setAnalyzingHierarchy(true); setHierarchyMessage("");
    const response = await fetch(`/api/data-sources/${sourceId}/hierarchy/analyze`, { method: "POST" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) setHierarchyMessage(body.detail || "AI 目录分析失败");
    else {
      const refreshed = await fetch(`/api/data-sources/${sourceId}/hierarchy`).then((result) => result.json());
      setHierarchyInfo(refreshed); setCategory(""); setBranch(""); setVersion(""); setPage(0);
      setHierarchyMessage(`AI 已识别 ${body.dataset_count} 个标准数据集，共生成 ${body.mappings.length} 条目录映射 · ${body.input_image_count} 张图像归并为 ${body.input_directory_count} 个目录，实际送审 ${body.prompt_directory_count} 条`);
    }
    setAnalyzingHierarchy(false);
  }
  const annotationColor = (label: string) => ["#e34f62", "#238bcb", "#dc8a16", "#6f55c7", "#1c9772"][Math.abs(Number.parseInt(label, 10) || 0) % 5];
  const annotationBoxes = (asset: IndexedAsset) => asset.xml?.image_width && asset.xml.image_height
    ? (asset.xml.objects || []).map((object) => ({
      ...object,
      left: (object.xmin / asset.xml!.image_width!) * 100,
      top: (object.ymin / asset.xml!.image_height!) * 100,
      width: ((object.xmax - object.xmin) / asset.xml!.image_width!) * 100,
      height: ((object.ymax - object.ymin) / asset.xml!.image_height!) * 100,
    }))
    : [];
  const annotationAspectRatio = (asset: IndexedAsset) =>
    asset.xml?.image_width && asset.xml.image_height
      ? `${asset.xml.image_width} / ${asset.xml.image_height}`
      : undefined;
  const assetCard = (asset: IndexedAsset) => (
    <button className={`${selected?.id === asset.id ? "selected" : ""} ${strategy === "groups" ? "group-card" : ""} ${strategy === "annotated" ? "annotated-card" : ""}`.trim()} onClick={() => setSelectedId(asset.id)} key={asset.id}>
      <div className="asset-card-visual" style={strategy === "annotated" ? { aspectRatio: annotationAspectRatio(asset) } : undefined}>
        {strategy === "groups" ? <div className="group-card-preview">
          <div className="group-primary"><img src={contentUrl(asset)} loading="lazy" /><span>主图</span></div>
          <div className="group-companions">
            {asset.companion_images.slice(0, 3).map((path, index) => <img src={relatedContentUrl(asset, path)} loading="lazy" alt={`关联小图 ${index + 1}`} key={path} />)}
            {!asset.companion_images.length && <small>无关联小图</small>}
            {asset.companion_images.length > 3 && <b>+{asset.companion_images.length - 3}</b>}
          </div>
        </div> : <>
          <img src={contentUrl(asset)} loading="lazy" />
          <span>{strategy === "annotated" ? "标注预览" : "原图"}</span>
          {strategy === "annotated" && <div className="card-annotations">{annotationBoxes(asset).map((box) => <i className="card-annotation-box" style={{ left: `${box.left}%`, top: `${box.top}%`, width: `${box.width}%`, height: `${box.height}%`, borderColor: annotationColor(box.label), color: annotationColor(box.label) }} key={box.id}><b>{box.label}</b></i>)}</div>}
        </>}
        {asset.xml && <em>{strategy === "annotated" ? `${asset.xml.object_count} 个目标` : "XML"}</em>}{selected?.id === asset.id && <i className="asset-selected"><Check size={12} /></i>}
      </div>
      <strong>{asset.filename}</strong><small>{asset.companion_images.length} 张小图 · {asset.xml ? `${asset.xml.object_count} 个目标` : "未标注"}</small>
    </button>
  );

  return (
    <div className="data-center-page indexed-browser">
      <section className="source-bar">
        <div>
          <i><Folder size={18} /></i>
          <span>
            <small>类型 / 数据集</small><strong>{hierarchyInfo?.type || "尚未选择"}</strong>
            <code>{source?.endpoint || "选择类型后才读取和展示数据"}</code>
          </span>
        </div>
        <div className="source-stats">
          <span><b>{source?.asset_count.toLocaleString() || 0}</b><small>索引资产</small></span>
          <span><b>{allVisible.length}</b><small>当前可见</small></span>
          <span><b>{assets.filter((item) => item.xml).length}</b><small>当前页 XML</small></span>
        </div>
        <SearchableSelect
          className="source-picker"
          ariaLabel="类型 / 数据集"
          value={sourceId}
          placeholder="选择或输入类型 / 数据集"
          options={sources.map((item) => ({ value: item.id, label: item.name, keywords: item.endpoint }))}
          onChange={(nextValue) => { setHierarchyInfo(null); setHierarchyMessage(""); setSourceId(nextValue); setCategory(""); setBranch(""); setVersion(""); setSelectedStatuses([]); setPage(0); }}
        />
      </section>
      {sourceId && hierarchyInfo && <section className="hierarchy-examples">
        <header><span><small>AI 层级分析</small><b>允许同一数据源包含多套类型 / 分支 / 版本规范</b></span><button className="btn" disabled={analyzingHierarchy} onClick={analyzeHierarchy}><WandSparkles size={13} />{analyzingHierarchy ? "分析中..." : "AI 分析目录"}</button></header>
        {hierarchyMessage && <div className="hierarchy-ai-message">{hierarchyMessage}</div>}
        {hierarchyInfo.hierarchy_analysis?.summary && <div className="hierarchy-ai-summary"><CircleCheck size={13} />{hierarchyInfo.hierarchy_analysis.summary}</div>}
        {(["type", "branch", "version"] as const).map((key) => <label key={key}><span>{{ type: "类型示例", branch: "分支示例", version: "版本示例" }[key]}</span><select value={examples[key]} onChange={(event) => setExamples((current) => ({ ...current, [key]: event.target.value }))}><option value="">请选择目录</option>{hierarchyInfo.directory_paths.map((path) => <option value={path} key={`${key}-${path}`}>\{path.replaceAll("/", "\\")}</option>)}</select></label>)}
        <button className="btn primary" disabled={!examples.type || !examples.branch || !examples.version} onClick={() => saveHierarchy()}>保存层级示例</button>
      </section>}
      {sourceId && <section className="hierarchy-control">
        <label className="searchable-select"><span>类型</span><SearchableSelect ariaLabel="类型" value={category} placeholder="全部类型，可输入筛选" emptyLabel="全部类型" options={(hierarchyInfo?.categories || []).map((item) => ({ value: item.name, label: `${item.name} (${item.count})`, keywords: item.name }))} onChange={(nextValue) => { setCategory(nextValue); setBranch(""); setVersion(""); setPage(0); }} /></label>
        <label className="searchable-select"><span>分支</span><SearchableSelect ariaLabel="分支" value={branch} disabled={Boolean(hierarchyInfo?.categories?.length) && !category} placeholder={category || !hierarchyInfo?.categories?.length ? "全部分支，可输入筛选" : "请先选择类型"} emptyLabel="全部分支" options={availableBranches.map((item) => ({ value: item.name, label: `${item.name} (${item.count})`, keywords: item.name }))} onChange={(nextValue) => { setBranch(nextValue); setVersion(""); setPage(0); }} /></label>
        <label className="searchable-select"><span>版本</span><SearchableSelect ariaLabel="版本" value={version} disabled={!branch} placeholder={branch ? "全部版本，可输入筛选" : "请先选择分支"} emptyLabel="全部版本" options={(branchInfo?.versions || []).map((item) => ({ value: item.name, label: `${item.name} (${item.count})`, keywords: item.name }))} onChange={(nextValue) => { setVersion(nextValue); setPage(0); }} /></label>
        <div className="status-filter"><span>状态（勾选后只看对应内容）</span><div>{hierarchyInfo?.status_paths.length ? hierarchyInfo.status_paths.map((path) => <label key={path}><input type="checkbox" checked={selectedStatuses.includes(path)} onChange={() => setSelectedStatuses((current) => current.includes(path) ? current.filter((item) => item !== path) : [...current, path])} /><b>{path}</b><button title="删除状态" onClick={() => saveHierarchy(hierarchyInfo.status_paths.filter((item) => item !== path))}>×</button></label>) : <small>尚未添加状态</small>}</div></div>
        <div className="status-add"><input value={statusDraft} onChange={(event) => setStatusDraft(event.target.value)} placeholder="例如 unsolved、test、train" /><button className="btn" disabled={!statusDraft.trim()} onClick={() => { const status = statusDraft.trim().replace(/[\\/]/g, ""); if (status && hierarchyInfo) saveHierarchy([...new Set([...hierarchyInfo.status_paths, status])]); setStatusDraft(""); }}>添加状态</button></div>
      </section>}
      <section className="display-policy">
        <span>
          <small>数据展示策略</small>
          <b>原数据为主，关联信息随主图展示</b>
        </span>
        <div>
          {[
            ["primary", "原图"],
            ["groups", "数据组"],
            ["annotated", "标注"],
          ].map(([id, label]) => (
            <button className={strategy === id ? "active" : ""} onClick={() => { setStrategy(id as typeof strategy); setSearch(""); setPage(0); }} key={id}>
              {label}
            </button>
          ))}
        </div>
        <p>
          {strategy === "primary" && "仅按正常顺序浏览主图，关联信息保留在详情中。"}
          {strategy === "groups" && "以主图为一组，在卡片内组合展示关联小图。"}
          {strategy === "annotated" && "仅展示存在 XML 的主图，并直接叠加目标框与类别。"}
        </p>
      </section>
      <section className="browser-toolbar">
        <div className="path-crumb">
          <FolderTree size={15} />
          <span>{category || hierarchyInfo?.type || "类型"}</span>{branch && <span className="crumb-part"><ChevronRight size={12} /> {branch}</span>}{version && <span className="crumb-part"><ChevronRight size={12} /> {version}</span>}
        </div>
        <label><Search size={14} /><input aria-label={`筛选${strategyLabel}名称`} value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} placeholder={`输入名称筛选${strategyLabel}`} /></label>
      </section>
      {!sourceId ? (
        <section className="browser-empty"><ImageIcon size={24} /><b>先选择类型 / 数据集</b><span>未选择时不读取、不展示任何图像。</span></section>
      ) : (
        <div className="asset-layout">
          <section className={(category && !branch) || (branch && !version) ? "version-groups" : "asset-grid"}>
            {loading && <div className="browser-loading"><RefreshCw className="spin" />正在读取索引</div>}
            {!loading && allVisible.length === 0 && <div className="browser-loading">当前层级和状态条件下没有图像</div>}
            {!loading && category && !branch && groupedBranchVisible.map((group) => <section className="version-row branch-row" key={group.branch}><header><span><small>分支</small><b>{group.branch}</b><em>{group.total} 个数据组 · 展示前 {Math.min(10, group.items.length)} 个</em></span><button onClick={() => { setBranch(group.branch); setVersion(""); setPage(0); }}>进入分支 <ChevronRight size={13} /></button></header><div className="asset-grid">{group.items.map(assetCard)}</div></section>)}
            {!loading && branch && !version && groupedVisible.map((group) => <section className="version-row" key={group.version}><header><span><small>版本</small><b>{group.version}</b><em>{group.total} 个数据组 · 展示前 {Math.min(10, group.items.length)} 个</em></span><button onClick={() => { setVersion(group.version); setPage(0); }}>查看全部 <ChevronRight size={13} /></button></header><div className="asset-grid">{group.items.map(assetCard)}</div></section>)}
            {!loading && ((!category && !branch) || version) && visibleAssets.map(assetCard)}
          </section>
          <aside className="asset-inspector">
            <header><span><small>{inspectorPreviewPath ? "关联小图预览" : "原图与关联信息"}</small><h3>{inspectorPreviewPath.split(/[\\/]/).pop() || selected?.filename || "未选择"}</h3></span>{inspectorPreviewPath && <button title="返回原图" onClick={() => setInspectorPreviewPath("")}><ImageIcon size={15} /></button>}</header>
            {selected && <>
              <div className="asset-preview"><img src={inspectorPreviewPath ? relatedContentUrl(selected, inspectorPreviewPath) : contentUrl(selected)} /></div>
              <dl>
                <div><dt>组合类型</dt><dd><span className="role-tag">{combination}</span></dd></div>
                <div><dt>目录层级</dt><dd>{selected.hierarchy.join(" / ") || "根目录"}</dd></div>
                <div><dt>文件大小</dt><dd>{(selected.size_bytes / 1024).toFixed(1)} KB</dd></div>
                <div><dt>XML 标注</dt><dd>{selected.xml ? `${selected.xml.path} · ${selected.xml.object_count} 个目标` : "无"}</dd></div>
                <div><dt>关联状态</dt><dd className="ok"><CircleCheck size={12} />索引只读关联</dd></div>
              </dl>
              {selected.companion_images.length > 0 && <section className="inspector-companions">
                <header><span><small>数据组参考</small><b>关联小图</b></span><em>{selected.companion_images.length}</em></header>
                <div>{selected.companion_images.map((path, index) => <button className={inspectorPreviewPath === path ? "selected" : ""} title={path} onClick={() => setInspectorPreviewPath(path)} key={path}>
                  <img src={relatedContentUrl(selected, path)} loading="lazy" alt={`关联小图 ${index + 1}`} />
                  <span><b>小图 {index + 1}</b><small>{path.split(/[\\/]/).pop()}</small></span>
                </button>)}</div>
              </section>}
              {selected.xml && <div className="paired-preview xml-preview"><span><small>XML 类别统计</small><b>{selected.xml.path}</b></span><code>{Object.entries(selected.xml.classes).map(([key, value]) => `${key}: ${value}`).join(" · ")}</code></div>}
            </>}
          </aside>
        </div>
      )}
      {(!category || version) && sourceId && <section className="pagination">
        <span>第 {total ? page * pageSize + 1 : 0}–{Math.min((page + 1) * pageSize, total)} 项，共 {total.toLocaleString()} 个索引资产</span>
        <div>
          <button disabled={page === 0} onClick={() => setPage((value) => Math.max(0, value - 1))}><ChevronLeft size={14} /></button>
          <button className="active">{page + 1}</button>
          <button disabled={(page + 1) * pageSize >= total} onClick={() => setPage((value) => value + 1)}><ChevronRight size={14} /></button>
        </div>
      </section>}
    </div>
  );
}

function DatasetInfo() {
  return (
    <section className="dataset-info">
      <header>
        <span>
          <small>图像信息</small>
          <h2>目录与样本结构</h2>
        </span>
        <em>自动识别 · 只读</em>
      </header>
      <div className="hierarchy-strip">
        <span>
          <small>大类</small>
          <b>visionengine_geometry</b>
        </span>
        <ChevronRight size={14} />
        <span>
          <small>分支</small>
          <b>click_the_two_matching_shapes</b>
        </span>
        <ChevronRight size={14} />
        <span>
          <small>版本</small>
          <b>20261109</b>
        </span>
      </div>
      <div className="info-summary">
        <article>
          <small>层级结构</small>
          <strong>大类 / 分支 / 版本</strong>
          <span>目录即版本边界</span>
        </article>
        <article>
          <small>当前版本</small>
          <strong>20261109</strong>
          <span>分支下可并存多个版本</span>
        </article>
        <article>
          <small>样本组合</small>
          <strong>C 型 · 大图 + XML</strong>
          <span>小图允许 0 至多张</span>
        </article>
        <article>
          <small>处理状态</small>
          <strong>已标注</strong>
          <span>XML 表示已处理</span>
        </article>
      </div>
      <div className="info-body">
        <div>
          <h3>组合识别规则</h3>
          <p>
            <b>A</b> 只有大图
          </p>
          <p>
            <b>B</b> 大图 + 小图 × N
          </p>
          <p className="active">
            <b>C</b> 大图 + XML + 小图 × N
          </p>
        </div>
        <div>
          <h3>XML 目标语义</h3>
          <p>
            <b>0</b> 普通目标；缺失时取数量最多的类别
          </p>
          <p>
            <b>1</b> 关键目标；缺失时取数量最少的类别
          </p>
          <p>
            <b>bbox</b> 使用 Pascal VOC 坐标
          </p>
        </div>
        <div>
          <h3>当前版本统计</h3>
          <p>
            <b>28</b> 张大图
          </p>
          <p>
            <b>28</b> 个 XML 标注
          </p>
          <p>
            <b>0</b> 张关联小图 · 0 个异常
          </p>
        </div>
      </div>
    </section>
  );
}

function ManualAnnotation({ active = true }: { active?: boolean }) {
  type AnnotationRect = { id: string; label: number; x: number; y: number; width: number; height: number };
  const [index, setIndex] = useState(0);
  const [annotationAssets, setAnnotationAssets] = useState<IndexedAsset[]>([]);
  const [annotationCategory, setAnnotationCategory] = useState(managedDataViewSession.category);
  const [annotationBranch, setAnnotationBranch] = useState(managedDataViewSession.branch);
  const [annotationVersion, setAnnotationVersion] = useState(managedDataViewSession.version);
  const [annotationHierarchy, setAnnotationHierarchy] = useState<{ categories: { name: string; branches: { name: string; versions: { name: string }[] }[] }[] } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [modelMode, setModelMode] = useState<"none" | "general" | "professional">("none");
  const [autoEnabled, setAutoEnabled] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [editedBoxes, setEditedBoxes] = useState<Record<number, AnnotationRect[]>>({});
  const [savedSamples, setSavedSamples] = useState<number[]>([]);
  const [selectedBoxId, setSelectedBoxId] = useState("");
  const [draftBox, setDraftBox] = useState<AnnotationRect | null>(null);
  const [drawStart, setDrawStart] = useState<{ x: number; y: number } | null>(null);
  const [dragState, setDragState] = useState<{ id: string; offsetX: number; offsetY: number } | null>(null);
  const [resizeBoxId, setResizeBoxId] = useState("");
  const [hiddenBoxes, setHiddenBoxes] = useState<Record<number, string[]>>({});
  const [lastLabel, setLastLabel] = useState(0);
  const [imageDimensions, setImageDimensions] = useState<Record<string, { width: number; height: number }>>({});
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveMessage, setSaveMessage] = useState("");
  const stageRef = useRef<HTMLDivElement>(null);
  const currentAsset = annotationAssets[index];
  const sourceBoxes = useMemo<AnnotationRect[]>(() => {
    const xml = currentAsset?.xml;
    const width = xml?.image_width || 0;
    const height = xml?.image_height || 0;
    if (!xml || !width || !height) return [];
    return (xml.objects || []).map((object) => ({
      id: object.id,
      label: Number.parseInt(object.label, 10) || 0,
      x: (object.xmin / width) * 100,
      y: (object.ymin / height) * 100,
      width: ((object.xmax - object.xmin) / width) * 100,
      height: ((object.ymax - object.ymin) / height) * 100,
    }));
  }, [currentAsset]);
  const hasSourceXml = Boolean(currentAsset?.xml);
  const boxes = editedBoxes[index] ?? (hasSourceXml ? sourceBoxes : []);
  const hiddenBoxIds = hiddenBoxes[index] || [];
  const objectCount = boxes.length;
  const hasXml = hasSourceXml || savedSamples.includes(index);
  const modelConfigured = modelMode !== "none";
  const modelLabel = modelMode === "professional"
    ? "geometry-matching-v2"
    : modelMode === "general"
      ? "通用视觉检测模型"
      : "未配置模型";
  const annotationCategoryInfo = annotationHierarchy?.categories.find((item) => item.name === annotationCategory);
  const annotationBranches = annotationCategoryInfo?.branches || [];
  const branchVersions = annotationBranches.find((item) => item.name === annotationBranch)?.versions || [];
  const labelColors = ["#36c979", "#f2a93b", "#3b9eea", "#e45c90", "#9b72e8", "#e16c45", "#42b7b0", "#d4c13b"];
  const boxColor = (label: number) => labelColors[Math.abs(label) % labelColors.length];
  const classOptions = [0, 1];

  useEffect(() => {
    if (!active) return;
    const inherited = managedDataViewSession;
    setAnnotationCategory(inherited.category);
    setAnnotationBranch(inherited.branch);
    setAnnotationVersion(inherited.version);
    const inheritedIndex = annotationAssets.findIndex((asset) => asset.id === inherited.selectedAssetId);
    if (inheritedIndex >= 0) setIndex(inheritedIndex);
  }, [active]);

  useEffect(() => {
    fetch("/api/storage/hierarchy").then((response) => response.json()).then(setAnnotationHierarchy);
  }, []);

  useEffect(() => {
    if (!annotationCategory) { setAnnotationAssets([]); setIndex(0); return; }
    const controller = new AbortController();
    const params = new URLSearchParams({ limit: "200" });
    params.set("category", annotationCategory);
    if (annotationBranch) params.set("branch", annotationBranch);
    if (annotationVersion) params.set("version", annotationVersion);
    fetch(`/api/storage/assets?${params}`, { signal: controller.signal })
      .then((response) => response.json())
      .then((result: { items: IndexedAsset[] }) => {
        const primaryAssets = result.items;
        setAnnotationAssets(primaryAssets);
        const inheritedAssetId = managedDataViewSession.selectedAssetId;
        const synchronizedIndex = primaryAssets.findIndex((asset) => asset.id === inheritedAssetId);
        setIndex(synchronizedIndex >= 0 ? synchronizedIndex : 0);
        setEditedBoxes({});
        setSavedSamples([]);
      }).catch((error) => { if (error.name !== "AbortError") setAnnotationAssets([]); });
    return () => controller.abort();
  }, [annotationCategory, annotationBranch, annotationVersion]);

  useEffect(() => {
    setSelectedBoxId("");
  }, [index]);

  function addManualObject() {
    const next: AnnotationRect = { id: `box-${Date.now()}`, label: lastLabel, x: 32, y: 30, width: 24, height: 24 };
    setEditedBoxes((current) => ({ ...current, [index]: [...boxes, next] }));
    setSelectedBoxId(next.id);
  }

  function pointInStage(event: React.PointerEvent) {
    const rect = stageRef.current!.getBoundingClientRect();
    return { x: Math.max(0, Math.min(100, ((event.clientX - rect.left) / rect.width) * 100)), y: Math.max(0, Math.min(100, ((event.clientY - rect.top) / rect.height) * 100)) };
  }

  function beginDraw(event: React.PointerEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest(".bbox")) return;
    const point = pointInStage(event);
    stageRef.current?.setPointerCapture(event.pointerId);
    setSelectedBoxId("");
    setDrawStart(point);
    setDraftBox({ id: `box-${Date.now()}`, label: lastLabel, x: point.x, y: point.y, width: 0, height: 0 });
  }

  function movePointer(event: React.PointerEvent<HTMLDivElement>) {
    const point = pointInStage(event);
    if (resizeBoxId) {
      setEditedBoxes((current) => ({ ...current, [index]: boxes.map((box) => box.id === resizeBoxId ? { ...box, width: Math.max(2, Math.min(100 - box.x, point.x - box.x)), height: Math.max(2, Math.min(100 - box.y, point.y - box.y)) } : box) }));
      return;
    }
    if (dragState) {
      setEditedBoxes((current) => ({ ...current, [index]: boxes.map((box) => box.id === dragState.id ? { ...box, x: Math.max(0, Math.min(100 - box.width, point.x - dragState.offsetX)), y: Math.max(0, Math.min(100 - box.height, point.y - dragState.offsetY)) } : box) }));
      return;
    }
    if (!draftBox || !drawStart) return;
    setDraftBox((current) => current ? { ...current, x: Math.min(drawStart.x, point.x), y: Math.min(drawStart.y, point.y), width: Math.abs(point.x - drawStart.x), height: Math.abs(point.y - drawStart.y) } : null);
  }

  function finishPointer(event: React.PointerEvent<HTMLDivElement>) {
    stageRef.current?.releasePointerCapture(event.pointerId);
    if (draftBox && draftBox.width > 2 && draftBox.height > 2) {
      setEditedBoxes((current) => ({ ...current, [index]: [...boxes, draftBox] }));
      setSelectedBoxId(draftBox.id);
    }
    setDraftBox(null);
    setDrawStart(null);
    setDragState(null);
    setResizeBoxId("");
  }

  function beginMove(event: React.PointerEvent, box: AnnotationRect) {
    event.stopPropagation();
    const point = pointInStage(event);
    stageRef.current?.setPointerCapture(event.pointerId);
    setSelectedBoxId(box.id);
    setDragState({ id: box.id, offsetX: point.x - box.x, offsetY: point.y - box.y });
  }

  function beginResize(event: React.PointerEvent, box: AnnotationRect) {
    event.stopPropagation();
    stageRef.current?.setPointerCapture(event.pointerId);
    setSelectedBoxId(box.id);
    setResizeBoxId(box.id);
  }

  function updateBoxLabel(boxId: string, label: number) {
    setEditedBoxes((current) => ({
      ...current,
      [index]: boxes.map((box) => box.id === boxId ? { ...box, label } : box),
    }));
    setLastLabel(label);
    setSelectedBoxId(boxId);
  }

  function toggleBoxVisibility(boxId: string) {
    setHiddenBoxes((current) => {
      const hidden = current[index] || [];
      return { ...current, [index]: hidden.includes(boxId) ? hidden.filter((id) => id !== boxId) : [...hidden, boxId] };
    });
    if (selectedBoxId === boxId) setSelectedBoxId("");
  }

  function toggleAllBoxes() {
    setHiddenBoxes((current) => ({ ...current, [index]: hiddenBoxIds.length ? [] : boxes.map((box) => box.id) }));
    setSelectedBoxId("");
  }

  function undoCurrentChanges() {
    setEditedBoxes((current) => {
      const next = { ...current };
      delete next[index];
      return next;
    });
    if (!hasSourceXml) {
      setSavedSamples((current) => current.filter((sampleIndex) => sampleIndex !== index));
    }
    setSelectedBoxId("");
    setDraftBox(null);
    setDrawStart(null);
    setHiddenBoxes((current) => ({ ...current, [index]: [] }));
  }

  async function saveAndNext() {
    if (!currentAsset) return;
    const dimensions = currentAsset.xml?.image_width && currentAsset.xml?.image_height
      ? { width: currentAsset.xml.image_width, height: currentAsset.xml.image_height }
      : imageDimensions[currentAsset.id];
    if (!dimensions) {
      setSaveState("error");
      setSaveMessage("尚未读取到图像尺寸");
      return;
    }
    setSaveState("saving");
    setSaveMessage("");
    try {
      const response = await fetch(`/api/storage/assets/${currentAsset.id}/annotation`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image_width: dimensions.width, image_height: dimensions.height, objects: boxes.map((box) => ({ label: String(box.label), x: box.x, y: box.y, width: box.width, height: box.height })) }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail || "保存失败");
      setSavedSamples((current) => current.includes(index) ? current : [...current, index]);
      if (boxes.length) setLastLabel(boxes[boxes.length - 1].label);
      setSaveState("saved");
      setSaveMessage(`已保存 ${result.object_count} 个目标`);
      setIndex((value) => annotationAssets.length ? (value + 1) % annotationAssets.length : 0);
    } catch (error) {
      setSaveState("error");
      setSaveMessage(error instanceof Error ? error.message : "保存失败");
    }
  }
  return (
    <div className={`annotation-page ${annotationCategory ? "" : "unselected"}`.trim()}>
      <section className="annotation-dataset-bar">
        <label><span>标准数据类型</span><select value={annotationCategory} onChange={(event) => { setAnnotationCategory(event.target.value); setAnnotationBranch(""); setAnnotationVersion(""); }}><option value="">请选择标准数据类型</option>{annotationHierarchy?.categories.map((item) => <option value={item.name} key={item.name}>{item.name}</option>)}</select></label>
        <label><span>分支</span><select value={annotationBranch} disabled={!annotationCategory} onChange={(event) => { setAnnotationBranch(event.target.value); setAnnotationVersion(""); }}><option value="">全部分支</option>{annotationBranches.map((item) => <option value={item.name} key={item.name}>{item.name}</option>)}</select></label>
        <label><span>版本</span><select value={annotationVersion} disabled={!annotationBranch} onChange={(event) => setAnnotationVersion(event.target.value)}><option value="">全部版本</option>{branchVersions.map((item) => <option value={item.name} key={item.name}>{item.name}</option>)}</select></label>
        <div className="annotation-statuses"><span>数据范围</span><div><small>标准目录 · 类型 / 分支 / 版本</small></div></div>
        <div className="zoom-control"><span>画布缩放</span><div><button title="缩小" onClick={() => setZoom((value) => Math.max(0.5, value - 0.1))}><ZoomOut size={14} /></button><input type="range" min="50" max="200" value={Math.round(zoom * 100)} onChange={(event) => setZoom(Number(event.target.value) / 100)} /><b>{Math.round(zoom * 100)}%</b><button title="放大" onClick={() => setZoom((value) => Math.min(2, value + 0.1))}><ZoomIn size={14} /></button></div></div>
      </section>
      <section className="annotation-unselected"><ImageIcon size={24} /><b>尚未选择标注内容</b><span>请先在数据集管理中选择标准数据，或在上方主动选择标准数据类型。</span></section>
      <section className="annotation-toolbar">
        <div>
          <button className="btn">
            <ChevronLeft size={14} />
          </button>
          <span>
            <small>当前样本</small>
            <strong>{currentAsset?.filename || "加载中..."}</strong>
            <em>{annotationAssets.length ? `${index + 1} / ${annotationAssets.length}` : "0 / 0"}</em>
          </span>
          <button className="btn" disabled={!annotationAssets.length} onClick={() => { if (boxes.length) setLastLabel(boxes[boxes.length - 1].label); setIndex((v) => (v + 1) % annotationAssets.length); }}>
            下一张 <ChevronRight size={14} />
          </button>
        </div>
        <div className="auto-status">
          <label>
            <input
              type="checkbox"
              checked={autoEnabled}
              disabled={!modelConfigured}
              onChange={(e) => setAutoEnabled(e.target.checked)}
            />
            <i />
            <span>
              <b>{modelConfigured ? "缺失 XML 时自动预标注" : "简单标注模式"}</b>
              <small>{modelConfigured ? "切换下一张时检查，每张仅调用一次" : "未配置模型，仅提供人工框选和 XML 保存"}</small>
            </span>
          </label>
          <button className="btn" onClick={() => setConfigOpen((v) => !v)}>
            <Settings size={14} />
            方案配置
          </button>
        </div>
      </section>
      <section className="annotation-schemes">
        <article>
          <i>
            <TableProperties size={16} />
          </i>
          <span>
            <small>通用标注方案</small>
            <strong>几何目标 · VOC 标准</strong>
            <em>类别、字段、快捷键与输出格式</em>
          </span>
          <button>
            编辑规则 <ChevronRight size={13} />
          </button>
        </article>
        <article>
          <i>
            <WandSparkles size={16} />
          </i>
          <span>
            <small>自动预标注方案</small>
            <strong>{modelLabel}</strong>
            <em>{modelConfigured ? "引用能力中心，仅在此处调度" : "不调用模型或服务"}</em>
          </span>
          <button onClick={() => setConfigOpen(true)}>
            {modelConfigured ? "更换能力" : "配置模型"} <ChevronRight size={13} />
          </button>
        </article>
      </section>
      {configOpen && (
        <section className="auto-config">
          <button className={modelMode === "none" ? "selected" : ""} onClick={() => { setModelMode("none"); setAutoEnabled(false); }}>
            <small>无模型</small><strong>简单标注</strong><span>人工添加和调整目标，保存标准 XML</span>
          </button>
          <button className={modelMode === "general" ? "selected" : ""} onClick={() => setModelMode("general")}>
            <small>通用模型</small><strong>通用视觉检测模型</strong><span>提供候选框，人工确认类别和位置</span>
          </button>
          <button className={modelMode === "professional" ? "selected" : ""} onClick={() => setModelMode("professional")}>
            <small>专业模型</small><strong>geometry-matching-v2</strong><span>针对当前数据分支的专业预标注</span>
          </button>
          <button className="btn primary" onClick={() => setConfigOpen(false)}>保存方案</button>
        </section>
      )}
      <div className="annotation-workspace">
        <aside>
          <h3>样本队列</h3>
          <small className="annotation-queue-scope">{[annotationCategory, annotationBranch, annotationVersion].filter(Boolean).join(" / ")}</small>
          {annotationAssets.map((asset, i) => (
            <button
              className={index === i ? "active" : ""}
              onClick={() => { if (boxes.length) setLastLabel(boxes[boxes.length - 1].label); setIndex(i); setSaveState("idle"); setSaveMessage(""); }}
              key={asset.id}
            >
              <img src={`/api/storage/content?path=${encodeURIComponent(asset.relative_path)}`} />
              <span>
                <b>{asset.filename}</b>
                <small>{asset.xml || savedSamples.includes(i) ? `XML · ${editedBoxes[i]?.length ?? asset.xml?.object_count ?? 0} 个目标` : (editedBoxes[i]?.length ? `编辑中 · ${editedBoxes[i].length} 个目标` : "未标注")}</small>
              </span>
              <i className={!asset.xml && !savedSamples.includes(i) ? "missing" : ""}>
                {!asset.xml && !savedSamples.includes(i) ? (
                  <CircleAlert size={13} />
                ) : (
                  <CircleCheck size={13} />
                )}
              </i>
            </button>
          ))}
        </aside>
        <main>
          <div className="annotation-canvas">
            <div className="annotation-primary">
              <div className="annotation-stage" ref={stageRef} style={{ transform: `scale(${zoom})` }} onPointerDown={beginDraw} onPointerMove={movePointer} onPointerUp={finishPointer}>
                {currentAsset && <img src={`/api/storage/content?path=${encodeURIComponent(currentAsset.relative_path)}`} draggable={false} onLoad={(event) => { const assetId = currentAsset.id; const width = event.currentTarget.naturalWidth; const height = event.currentTarget.naturalHeight; setImageDimensions((current) => ({ ...current, [assetId]: { width, height } })); }} />}
                {boxes.filter((box) => !hiddenBoxIds.includes(box.id)).map((box) => <span className={`bbox ${selectedBoxId === box.id ? "selected" : ""}`} style={{ left: `${box.x}%`, top: `${box.y}%`, width: `${box.width}%`, height: `${box.height}%`, "--box-color": boxColor(box.label) } as React.CSSProperties} onPointerDown={(event) => beginMove(event, box)} key={box.id}><b>{box.label}</b>{selectedBoxId === box.id && <i className="resize-handle" onPointerDown={(event) => beginResize(event, box)} />}</span>)}
                {draftBox && <span className="bbox draft" style={{ left: `${draftBox.x}%`, top: `${draftBox.y}%`, width: `${draftBox.width}%`, height: `${draftBox.height}%` }} />}
              </div>
              {objectCount === 0 && (
                <div className="no-annotation">
                  <CircleAlert size={18} />
                  <strong>{currentAsset ? `未找到 ${currentAsset.filename.replace(/\.[^.]+$/, ".xml")}` : "正在读取标注数据"}</strong>
                  <span>{modelConfigured ? (autoEnabled ? `将调用 ${modelLabel} 生成候选标注` : "自动预标注已关闭，可直接人工标注") : "当前为简单标注，不调用任何模型或服务"}</span>
                  <button className="btn primary" onClick={modelConfigured ? () => setEditedBoxes((current) => ({ ...current, [index]: sourceBoxes })) : addManualObject}>
                    {modelConfigured ? <Play size={13} /> : <Plus size={13} />}{modelConfigured ? "立即预标注" : "添加第一个目标"}
                  </button>
                </div>
              )}
            </div>
            <aside className="annotation-references">
              <header><span><small>数据组参考</small><b>关联小图</b></span><em>{currentAsset?.companion_images.length || 0}</em></header>
              {currentAsset?.companion_images.length ? <div>
                {currentAsset.companion_images.map((path, referenceIndex) => <figure key={path}>
                  <img src={`/api/storage/content?path=${encodeURIComponent(path)}`} alt={`关联参考 ${referenceIndex + 1}`} />
                  <figcaption><span>参考 {referenceIndex + 1}</span><small>{path.split(/[\\/]/).pop()}</small></figcaption>
                </figure>)}
              </div> : <p>当前主图没有关联小图</p>}
            </aside>
            <span className="canvas-hint">在图像上拖拽创建目标框 · 拖动已有框调整位置</span>
          </div>
          <footer>
            <span className={saveState === "error" ? "save-error" : ""}>
              {saveMessage ? (
                <>{saveState === "error" ? <CircleAlert size={13} /> : <CircleCheck size={13} />}{saveMessage}</>
              ) : hasXml ? (
                <>
                  <CircleCheck size={13} />
                  已加载 Pascal VOC XML
                </>
              ) : (
                <>
                  <CircleAlert size={13} />
                  {saveMessage || (objectCount > 0 ? `${objectCount} 个目标尚未保存` : "等待人工添加目标")}
                </>
              )}
            </span>
            <div>
              <button className="btn" disabled={!editedBoxes[index] && !savedSamples.includes(index)} onClick={undoCurrentChanges}>撤销修改</button>
              <button className="btn primary" disabled={saveState === "saving" || (!hasXml && objectCount === 0)} onClick={saveAndNext}>{saveState === "saving" ? "保存中..." : "保存并下一张"}</button>
            </div>
          </footer>
        </main>
        <aside className="object-panel">
          <header>
            <span><h3>目标列表</h3><label className="object-visibility-all"><input type="checkbox" checked={boxes.length > 0 && hiddenBoxIds.length === 0} onChange={toggleAllBoxes} />{hiddenBoxIds.length ? `显示全部 (${boxes.length - hiddenBoxIds.length}/${boxes.length})` : `全部显示 (${boxes.length})`}</label></span>
            <button onClick={addManualObject} title="添加目标">
              <Plus size={13} />
            </button>
          </header>
          {objectCount > 0 ? (
            <div className="object-list">
              {boxes.map((box, objectIndex) => <article className={selectedBoxId === box.id ? "selected" : ""} onClick={() => setSelectedBoxId(box.id)} key={box.id}>
                <label className="object-visible" title="显示或隐藏此目标"><input type="checkbox" checked={!hiddenBoxIds.includes(box.id)} onClick={(event) => event.stopPropagation()} onChange={() => toggleBoxVisibility(box.id)} /><i style={{ background: `${boxColor(box.label)}22`, color: boxColor(box.label) }}>{box.label}</i></label>
                <span><select aria-label={`目标 ${objectIndex + 1} 类型`} value={box.label} onClick={(event) => event.stopPropagation()} onChange={(event) => updateBoxLabel(box.id, Number(event.target.value))}>{classOptions.map((label) => <option value={label} key={label}>{label}</option>)}</select><small>bbox · {box.width.toFixed(0)} × {box.height.toFixed(0)}%</small></span>
                <button onClick={(event) => { event.stopPropagation(); setEditedBoxes((current) => ({ ...current, [index]: boxes.filter((item) => item.id !== box.id) })); if (selectedBoxId === box.id) setSelectedBoxId(""); }} title={`删除目标 ${objectIndex + 1}`}><X size={12} /></button>
              </article>)}
            </div>
          ) : (
            <div className="empty-objects">暂无目标</div>
          )}
          <section>
            <h4>标注规则</h4>
            <p>
              <b>0</b> 默认 / 普通目标
            </p>
            <p>
              <b>1</b> 关键目标
            </p>
            <p>保存格式：Pascal VOC XML</p>
          </section>
        </aside>
      </div>
    </div>
  );
}

function ToolLibrary() {
  const [importOpen, setImportOpen] = useState(false);
  const [importType, setImportType] = useState<"github" | "local" | "docs">(
    "github",
  );
  const tools = [
    [
      "批量改名",
      "按序号、前缀、日期或自定义规则重命名",
      FileInput,
      "脚本",
      "内置",
    ],
    [
      "图像去重",
      "基于文件哈希、感知哈希或视觉向量去重",
      Boxes,
      "脚本 + 模型",
      "内置",
    ],
    [
      "批量剪切",
      "按固定区域、XML bbox 或检测结果裁剪",
      Scissors,
      "脚本",
      "内置",
    ],
    [
      "批量自动标注",
      "调用本地模型、脚本或服务处理整个数据集",
      WandSparkles,
      "模型调度",
      "已配置",
    ],
    [
      "智能去背景",
      "批量抠图并输出透明背景或指定底色",
      Eraser,
      "本地模型",
      "可安装",
    ],
    ["格式转换", "JPG、PNG、WebP 与标注格式互转", RefreshCw, "脚本", "内置"],
    [
      "外部工具链接",
      "挂接已有程序、页面或流水线入口",
      Link,
      "工具链接",
      "2 个",
    ],
    [
      "自定义处理器",
      "登记命令、参数协议和输入输出约定",
      Workflow,
      "扩展接口",
      "新建",
    ],
  ] as const;
  if (tools.length > 0) return <FavoriteTools />;
  return (
    <div className="stack">
      <section className="tool-hero">
        <div>
          <small>批量处理能力</small>
          <h2>图像工具库</h2>
          <p>
            统一登记通用脚本、工具链接、本地模型和服务调度方式，对选定数据集执行批量处理。
          </p>
        </div>
        <button className="btn primary" onClick={() => setImportOpen(true)}>
          <Plus size={14} />
          导入工具
        </button>
      </section>
      <section className="tool-filter">
        <div>
          <button className="active">全部工具</button>
          <button>脚本</button>
          <button>模型调度</button>
          <button>外部链接</button>
        </div>
        <label>
          <Search size={14} />
          <input placeholder="搜索工具名称或能力" />
        </label>
      </section>
      <div className="tool-grid">
        {tools.map(([name, desc, Icon, type, state], i) => (
          <article key={name}>
            <header>
              <i className={`tool-icon t${i}`}>
                <Icon size={18} />
              </i>
              <em>{state}</em>
            </header>
            <h3>{name}</h3>
            <p>{desc}</p>
            <footer>
              <span>{type}</span>
              <button>
                配置并运行 <ChevronRight size={13} />
              </button>
            </footer>
          </article>
        ))}
      </div>
      <section className="panel batch-jobs">
        <Head title="最近批量任务" sub="工具执行记录与产出" action="查看全部" />
        <div className="job-row head">
          <span>任务</span>
          <span>使用工具</span>
          <span>数据量</span>
          <span>状态</span>
          <span>产出</span>
        </div>
        <div className="job-row">
          <span>
            <i className="job-dot" />
            <b>几何样本 XML 解析</b>
          </span>
          <span>批量自动标注</span>
          <span>28</span>
          <span>已完成</span>
          <strong>28 XML</strong>
        </div>
        <div className="job-row">
          <span>
            <i className="job-dot j1" />
            <b>相似样本清理</b>
          </span>
          <span>图像去重</span>
          <span>1,284</span>
          <span>运行中</span>
          <strong>67%</strong>
        </div>
      </section>
      {importOpen && (
        <div
          className="import-backdrop"
          onMouseDown={() => setImportOpen(false)}
        >
          <section
            className="tool-import"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header>
              <span>
                <small>扩展工具库</small>
                <h2>导入工具</h2>
                <p>选择一种来源，系统将解析工具能力、入口和运行要求。</p>
              </span>
              <button onClick={() => setImportOpen(false)}>
                <X size={16} />
              </button>
            </header>
            <div className="import-types">
              <button
                className={importType === "github" ? "active" : ""}
                onClick={() => setImportType("github")}
              >
                <GitBranch size={18} />
                <span>
                  <b>GitHub 仓库</b>
                  <small>从代码仓库解析脚本与说明</small>
                </span>
              </button>
              <button
                className={importType === "local" ? "active" : ""}
                onClick={() => setImportType("local")}
              >
                <Folder size={18} />
                <span>
                  <b>本地目录</b>
                  <small>扫描已有脚本、模型和配置</small>
                </span>
              </button>
              <button
                className={importType === "docs" ? "active" : ""}
                onClick={() => setImportType("docs")}
              >
                <FileInput size={18} />
                <span>
                  <b>说明文档</b>
                  <small>根据文档登记外部工具或服务</small>
                </span>
              </button>
            </div>
            <div className="import-form">
              {importType === "github" && (
                <>
                  <label>
                    <span>仓库地址</span>
                    <input placeholder="https://github.com/owner/image-tool" />
                  </label>
                  <div className="form-row">
                    <label>
                      <span>分支或版本</span>
                      <input placeholder="main / v1.0.0" />
                    </label>
                    <label>
                      <span>入口目录</span>
                      <input placeholder="tools/（可选）" />
                    </label>
                  </div>
                  <div className="parse-hint">
                    <GitBranch size={15} />
                    <span>
                      <b>将自动解析</b>
                      <small>
                        README、依赖文件、可执行脚本、模型配置和许可证
                      </small>
                    </span>
                  </div>
                </>
              )}
              {importType === "local" && (
                <>
                  <label>
                    <span>本地目录</span>
                    <div className="path-input">
                      <input placeholder="D:\tools\image-processing" />
                      <button className="btn">选择目录</button>
                    </div>
                  </label>
                  <div className="parse-hint">
                    <Folder size={15} />
                    <span>
                      <b>只建立工具引用</b>
                      <small>
                        默认不移动原始文件，可选择复制到受管工具目录
                      </small>
                    </span>
                  </div>
                </>
              )}
              {importType === "docs" && (
                <>
                  <label>
                    <span>说明文档或链接</span>
                    <div className="path-input">
                      <input placeholder="本地 Markdown / PDF，或工具说明页 URL" />
                      <button className="btn">选择文件</button>
                    </div>
                  </label>
                  <label>
                    <span>工具类型</span>
                    <select>
                      <option>自动识别</option>
                      <option>外部服务</option>
                      <option>本地程序</option>
                      <option>操作说明</option>
                    </select>
                  </label>
                  <div className="parse-hint">
                    <FileInput size={15} />
                    <span>
                      <b>从说明中提取工具定义</b>
                      <small>名称、输入输出、参数、调用方式和使用限制</small>
                    </span>
                  </div>
                </>
              )}
            </div>
            <footer>
              <button className="btn" onClick={() => setImportOpen(false)}>
                取消
              </button>
              <button className="btn primary">解析并继续</button>
            </footer>
          </section>
        </div>
      )}
    </div>
  );
}

function FavoriteTools() {
  const [picker, setPicker] = useState(false);
  const [tools, setTools] = useState<StoredCapability[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [pickerIds, setPickerIds] = useState<string[]>([]);
  const [pickerType, setPickerType] = useState("");
  const [pickerSearch, setPickerSearch] = useState("");
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(true);
  const [pickerPage, setPickerPage] = useState(0);
  const search = useCapabilitySearch({ query: pickerSearch, kind: pickerType, page: pickerPage, enabled: picker, excludeToolSet: true });
  const filteredAvailable = search.result?.items || [];
  const pickerTypes = [...new Set([...Object.keys(search.result?.type_counts || {}), ...(pickerType ? [pickerType] : [])])].sort();
  const pickerGroups = (pickerType ? [pickerType] : pickerTypes).map((type) => ({ type, items: filteredAvailable.filter((item) => item.type === type) })).filter((group) => group.items.length);
  async function loadToolSet() {
    setLoading(true);
    const toolResponse = await fetch("/api/tool-set");
    if (!toolResponse.ok) {
      setMessage("工具集读取失败");
      setLoading(false);
      return;
    }
    const toolResult = await toolResponse.json() as { items: StoredCapability[] };
    setTools(toolResult.items);
    setSelectedIds((current) => current.filter((id) => toolResult.items.some((item) => item.id === id)));
    setLoading(false);
  }
  useEffect(() => { loadToolSet(); }, []);
  function toggleSelected(id: string) {
    setSelectedIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  }
  async function removeSelected() {
    if (!selectedIds.length || !window.confirm(`从工具集移除选中的 ${selectedIds.length} 项？能力中心内容不会受影响。`)) return;
    const response = await fetch("/api/tool-set", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ capability_ids: selectedIds }) });
    const result = await response.json().catch(() => ({})) as { items?: StoredCapability[]; removed_count?: number; detail?: string };
    if (!response.ok) { setMessage(result.detail || "工具移除失败"); return; }
    setTools(result.items || []);
    setMessage(`已从工具集移除 ${result.removed_count || 0} 项，能力中心内容保持不变`);
    setSelectedIds([]);
  }
  async function addPicked() {
    const response = await fetch("/api/tool-set", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ capability_ids: pickerIds }) });
    const result = await response.json().catch(() => ({})) as { items?: StoredCapability[]; added_count?: number; detail?: string };
    if (!response.ok) { setMessage(result.detail || "工具添加失败"); return; }
    setTools(result.items || []);
    setMessage(`已从能力中心添加 ${result.added_count || 0} 项工具引用`);
    setPickerIds([]);
    setPicker(false);
  }
  function togglePickerGroup(ids: string[]) {
    const allSelected = ids.every((id) => pickerIds.includes(id));
    setPickerIds((current) => allSelected ? current.filter((id) => !ids.includes(id)) : [...new Set([...current, ...ids])]);
  }
  return (
    <div className="stack">
      <section className="tool-hero">
        <div>
          <small>流程与 Agent 可用能力</small>
          <h2>工具集</h2>
          <p>
            工具由流程或 llm_agent 选择调用；此处仅管理引用，删除不会影响能力中心内容。
          </p>
        </div>
        <button className="btn primary" onClick={() => { setPickerType(""); setPickerSearch(""); setPickerPage(0); setPicker(true); search.refresh(); }}><Plus size={14} />从能力中心添加</button>
      </section>
      {message && <div className="source-message"><CircleCheck size={13} />{message}</div>}
      <section className="favorite-note">
        <div className="tool-set-actions">
          {!!tools.length && <label className="tool-select-all"><input type="checkbox" checked={selectedIds.length === tools.length} ref={(input) => { if (input) input.indeterminate = selectedIds.length > 0 && selectedIds.length < tools.length; }} onChange={() => setSelectedIds(selectedIds.length === tools.length ? [] : tools.map((item) => item.id))} /><span>{selectedIds.length === tools.length ? "取消全选" : "全选"}</span></label>}
          {!!selectedIds.length && <button className="btn" onClick={removeSelected}><Trash2 size={13} />删除所选 ({selectedIds.length})</button>}
        </div>
        <div className="tool-set-summary">
          <Archive size={15} />
          <span>
            <b>{tools.length} 个工具 · 已选择 {selectedIds.length} 个</b>
            <small>底层版本与适配由能力中心统一维护，这里只保存项目引用和默认参数。</small>
          </span>
        </div>
      </section>
      {loading && <section className="browser-empty"><RefreshCw className="spin" /><b>正在读取工具集</b></section>}
      {!loading && !tools.length && <section className="browser-empty"><Workflow size={24} /><b>工具集为空</b><span>从能力中心添加已发布能力后，可供流程或 llm_agent 选择。</span></section>}
      <div className="capability-grid tool-set-capability-grid">
        {tools.map(tool => <CapabilityCard key={tool.id} item={tool} selected={selectedIds.includes(tool.id)}
          select={() => toggleSelected(tool.id)} actions={<em>供流程 / llm_agent 选择</em>} />)}
      </div>
      {picker && <div className="import-backdrop" onMouseDown={() => setPicker(false)}>
        <section className="cap-picker" onMouseDown={(event) => event.stopPropagation()}>
          <header>
            <span><small>能力中心</small><h2>添加到工具集</h2><p>选择能力引用到工具集，不复制或修改能力中心内容。</p></span>
            <button onClick={() => setPicker(false)}><X size={16} /></button>
          </header>
          <div className="cap-picker-filters">
            <label><span>分类</span><select value={pickerType} onChange={(event) => { setPickerType(event.target.value); setPickerPage(0); }}><option value="">全部分类</option>{pickerTypes.map((type) => <option value={type} key={type}>{type} ({search.result?.type_counts[type] || 0})</option>)}</select></label>
            <label><span>检索</span><div><Search size={13} /><input maxLength={300} value={pickerSearch} onChange={(event) => { setPickerSearch(event.target.value); setPickerPage(0); }} placeholder="名称、ID、用途或运行环境" /></div></label>
          </div>
          <section className="cap-picker-list">
            {pickerGroups.map((group) => { const ids = group.items.map((item) => item.id); const allSelected = ids.every((id) => pickerIds.includes(id)); return <section className="cap-picker-group" key={group.type}>
              <header><label><input type="checkbox" checked={allSelected} ref={(input) => { if (input) input.indeterminate = !allSelected && ids.some((id) => pickerIds.includes(id)); }} onChange={() => togglePickerGroup(ids)} /><b>{group.type}</b><em>{group.items.length}</em></label></header>
              {group.items.map(({ id, name, type, summary }) => <article key={id}>
                <input type="checkbox" checked={pickerIds.includes(id)} onChange={() => setPickerIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])} />
                <span><b>{name}</b><small>{id} · {type}{summary ? ` · ${summary}` : ""}</small></span><em>已发布</em>
              </article>)}
            </section>; })}
            {search.loading && <div className="directory-empty">查询中…</div>}
            {search.error && <div className="directory-empty" role="alert">{search.error}</div>}
            {search.result && !filteredAvailable.length && <div className="directory-empty">没有匹配的可添加能力</div>}
          </section>
          {search.result && <CapabilitySearchPaging page={pickerPage} total={search.result.total} pageSize={20} onChange={setPickerPage} />}
          <footer>
            <button className="btn" onClick={() => setPicker(false)}>取消</button>
            <button className="btn primary" disabled={!pickerIds.length} onClick={addPicked}>添加所选 ({pickerIds.length})</button>
          </footer>
        </section>
      </div>}
    </div>
  );
}

function ImportExport() {
  type SyncDataset = { category: string; branch: string; version: string; group_count: number; file_count: number; image_count: number; annotation_count: number };
  type SyncResult = { source_id: string; dataset_count: number; copied: number; updated: number; skipped: number; annotations: number; groups: number; companions: number; renamed_groups: number; storage_path: string };
  const [sources, setSources] = useState<ManagedSource[]>([]);
  const [sourceId, setSourceId] = useState("");
  const [datasets, setDatasets] = useState<SyncDataset[]>([]);
  const [datasetKey, setDatasetKey] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [history, setHistory] = useState<Array<SyncResult & { source_name: string; dataset: string; time: string }>>([]);
  useEffect(() => {
    fetch("/api/data-sources").then((response) => response.json()).then((items: ManagedSource[]) => {
      const localSources = items.filter((item) => item.type === "local");
      setSources(localSources);
      setSourceId((current) => current || localSources[0]?.id || "");
    }).catch(() => setMessage("无法读取数据源"));
  }, []);
  useEffect(() => {
    setDatasetKey(""); setOverwrite(false); setDatasets([]);
    if (!sourceId) return;
    fetch(`/api/data-sources/${sourceId}/datasets`).then(async (response) => {
      const body = await response.json();
      if (!response.ok) throw new Error(body.detail || "无法读取数据集");
      setDatasets(body.items || []);
    }).catch((error) => setMessage(error.message));
  }, [sourceId]);
  const selectedDataset = datasets.find((item) => JSON.stringify([item.category, item.branch, item.version]) === datasetKey);
  async function analyzeSyncHierarchy() {
    if (!sourceId) return;
    setBusy(true); setMessage("");
    const response = await fetch(`/api/data-sources/${sourceId}/hierarchy/analyze`, { method: "POST" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) setMessage(body.detail || "AI 目录分析失败");
    else {
      const refreshed = await fetch(`/api/data-sources/${sourceId}/datasets`).then((result) => result.json());
      setDatasets(refreshed.items || []); setDatasetKey(""); setOverwrite(false);
      setMessage(`AI 已识别 ${body.dataset_count} 个标准数据集；${body.input_image_count} 张图像归并为 ${body.input_directory_count} 个目录，实际送审 ${body.prompt_directory_count} 条`);
    }
    setBusy(false);
  }
  async function synchronize() {
    if (!sourceId) return;
    setBusy(true); setMessage("");
    const response = await fetch(`/api/data-sources/${sourceId}/storage-sync`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataset: selectedDataset ? { category: selectedDataset.category, branch: selectedDataset.branch, version: selectedDataset.version } : null, overwrite }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) setMessage(body.detail || "数据同步失败");
    else {
      const sourceName = sources.find((item) => item.id === sourceId)?.name || sourceId;
      const dataset = selectedDataset ? `${selectedDataset.category} / ${selectedDataset.branch} / ${selectedDataset.version}` : "全部数据集";
      setHistory((current) => [{ ...body, source_name: sourceName, dataset, time: new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) }, ...current]);
      setMessage(`同步完成：${body.groups} 个数据组，新增 ${body.copied}，更新 ${body.updated}，跳过重复 ${body.skipped}${body.renamed_groups ? `；${body.renamed_groups} 个重名组已安全改名` : ""}`);
    }
    setBusy(false);
  }
  return (
    <div className="stack">
      <section className="sync-workspace">
        <header><span><small>标准目录录入</small><h2>数据同步</h2><p>AI 可识别同一来源中的多套目录规范，再按“大类 / 分支 / 版本”同步。</p></span><div className="sync-head-actions"><button className="btn" disabled={!sourceId || busy} onClick={analyzeSyncHierarchy}><WandSparkles size={14} />AI 分析目录</button><i><RefreshCw size={22} /></i></div></header>
        <div className="sync-form">
          <label><span>数据源</span><select value={sourceId} onChange={(event) => setSourceId(event.target.value)}><option value="">选择本地数据源</option>{sources.map((source) => <option value={source.id} key={source.id}>{source.name}</option>)}</select><small>来源目录保持只读，图像和同名 XML 会录入标准目录。</small></label>
          <ArrowRight size={18} />
          <label><span>同步范围</span><select value={datasetKey} onChange={(event) => { setDatasetKey(event.target.value); setOverwrite(false); }} disabled={!sourceId}><option value="">全部数据集（仅新增）</option>{datasets.map((item) => { const key = JSON.stringify([item.category, item.branch, item.version]); return <option value={key} key={key}>{item.category} / {item.branch} / {item.version} · {item.group_count} 组 / {item.file_count} 文件</option>; })}</select><small>{datasets.length ? `识别到 ${datasets.length} 个标准数据集` : "请先在数据管理中为来源建立索引"}</small></label>
          <ArrowRight size={18} />
          <div className="sync-target"><span>标准目录</span><b>大类 / 分支 / 版本</b><small>版本以下目录会被消除，文件直接汇总录入。</small></div>
        </div>
        <footer>
          <label className={!selectedDataset ? "disabled" : ""}><input type="checkbox" checked={overwrite} disabled={!selectedDataset} onChange={(event) => setOverwrite(event.target.checked)} /><span><b>覆盖同步更新</b><small>{selectedDataset ? "只更新当前选中的单个数据集" : "选择单个数据集后才可启用"}</small></span></label>
          <span><CircleAlert size={14} />默认遇到标准目录中的同名文件会跳过，不覆盖已有图像或标注。</span>
          <button className="btn primary" disabled={!sourceId || busy} onClick={synchronize}>{busy ? <><RefreshCw className="spin" size={14} />同步中...</> : <><RefreshCw size={14} />开始同步</>}</button>
        </footer>
      </section>
      {message && <div className="source-message"><CircleCheck size={13} />{message}</div>}
      <section className="panel">
        <Head title="本次同步记录" sub="当前页面执行的数据集录入结果" />
        <div className="job-row head">
          <span>数据源</span>
          <span>数据集</span>
          <span>新增 / 更新</span>
          <span>跳过重复</span>
          <span>时间</span>
        </div>
        {history.map((item, index) => <div className="job-row" key={`${item.time}-${index}`}><span><i className="job-dot" /><b>{item.source_name}</b></span><span>{item.dataset}</span><span>{item.copied} / {item.updated}</span><span>{item.skipped}</span><strong>{item.time}</strong></div>)}
        {!history.length && <div className="sync-empty"><RefreshCw size={18} /><span>尚未执行同步</span></div>}
      </section>
    </div>
  );
}

function CapabilityCenter({ page }: { page: number }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<CapabilitySource>("github");
  if (page === 0) return <CapabilityGallery />;
  if (page === 2) return <MonitorCenter />;
  const openSource = (value: CapabilitySource) => {
    setSource(value);
    setOpen(true);
  };
  return <div className="stack">
    <section className="capability-intro">
      <div><h2>能力接入</h2><p>选择来源，登记可用入口或验证实时接口。</p></div>
    </section>
    <div className="capability-groups">
      <section><h3>静态资产</h3><p>项目、脚本、模型与算法</p>
        <button className="btn" onClick={() => openSource("local")}>本地目录</button>
        <button className="btn" onClick={() => openSource("github")}>GitHub 仓库</button>
      </section>
      <section><h3>工具与扩展</h3><p>登记工具配置，保留本地入口</p>
        <button className="btn" onClick={() => openSource("mcp")}>本地 MCP</button>
        <button className="btn" onClick={() => openSource("skill")}>Skill</button>
      </section>
      <section><h3>动态服务</h3><p>实时指标接口、客户端与 SDK</p>
        <button className="btn primary" onClick={() => openSource("service")}>接入监控服务</button>
        <button className="btn" onClick={() => openSource("client")}>客户端目录</button>
      </section>
    </div>
    <CapabilityDraftReview refresh={open} />
    {open && <CapabilityImport source={source} setSource={setSource} close={() => setOpen(false)} />}
  </div>;
}

function CapabilityDraftReview({ refresh }: { refresh: boolean }) {
  const [records, setRecords] = useState<StoredCapability[]>([]);
  const [approved, setApproved] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StoredCapability["status"]>("draft");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const pageSize = 10;
  const search = useCapabilitySearch({ query, status: statusFilter, page, pageSize });
  const load = () => {
    search.refresh();
    return fetch("/api/capabilities").then((response) => {
      if (!response.ok) throw new Error();
      return response.json();
    }).then((items: StoredCapability[]) => setRecords(items)).catch(() => setRecords([]));
  };
  useEffect(() => { load(); }, [refresh]);
  async function publishApproved() {
    setBusy(true);
    const response = await fetch("/api/capabilities/status", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ capability_ids: approved, status: "published" }) });
    if (response.ok) setApproved([]);
    await load(); setBusy(false);
  }
  async function remove(id: string) {
    if (!window.confirm("确定将这项能力移入已删除？之后仍可恢复。")) return;
    await fetch(`/api/capabilities/${id}`, { method: "DELETE" });
    setApproved((current) => current.filter((item) => item !== id)); await load();
  }
  async function changeStatus(id: string, status: StoredCapability["status"]) {
    setBusy(true);
    await fetch(`/api/capabilities/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status }) });
    setApproved((current) => current.filter((item) => item !== id)); await load(); setBusy(false);
  }
  const statusMeta: Record<StoredCapability["status"], { label: string; empty: string }> = {
    draft: { label: "未审核", empty: "暂无未审核能力" }, published: { label: "已发布", empty: "暂无已发布能力" }, disabled: { label: "已停用", empty: "暂无已停用能力" }, deleted: { label: "已删除", empty: "暂无已删除能力" },
  };
  const total = search.result?.total || 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const pageItems = search.result?.items || [];
  const pageGroups = pageItems.reduce<Array<{ type: string; items: StoredCapability[] }>>((groups, item) => {
    const group = groups.find((entry) => entry.type === item.type);
    if (group) group.items.push(item);
    else groups.push({ type: item.type, items: [item] });
    return groups;
  }, []);
  const pageIds = pageItems.map((item) => item.id);
  const selectedOnPage = pageIds.filter((id) => approved.includes(id)).length;
  const allPageApproved = pageIds.length > 0 && selectedOnPage === pageIds.length;
  useEffect(() => { if (search.result && page >= pageCount) setPage(pageCount - 1); }, [page, pageCount, search.result]);
  function toggleAllOnPage() {
    setApproved((current) => allPageApproved ? current.filter((id) => !pageIds.includes(id)) : [...new Set([...current, ...pageIds])]);
  }
  return <section className="panel capability-review-panel">
    <header className="review-head"><span><small>人工审核与发布</small><h3>能力审核清单</h3><p>未审核能力不会被业务调用；删除只进入回收状态，可随时恢复。</p></span>{statusFilter === "draft" && <button className="btn primary" disabled={!approved.length || busy} onClick={publishApproved}>{busy ? "发布中..." : `发布所选 (${approved.length})`}</button>}</header>
    <div className="review-controls"><div>{(Object.keys(statusMeta) as StoredCapability["status"][]).map((status) => <button className={statusFilter === status ? "active" : ""} onClick={() => { setStatusFilter(status); setApproved([]); setPage(0); }} key={status}>{statusMeta[status].label} {records.filter((item) => item.status === status).length}</button>)}</div><span className="review-visible-count">{search.loading ? "查询中…" : `找到 ${total} 项`}</span><label><Search size={13} /><input aria-label="查询待审核能力" maxLength={300} value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} placeholder="检索名称、用途、运行环境或来源" /></label></div>
    {search.error && <p role="alert">{search.error} <button type="button" className="btn" onClick={search.refresh}>重试</button></p>}
    <div className="cap-review-row head"><span>{statusFilter === "draft" ? <label className="review-select-all"><input type="checkbox" checked={allPageApproved} ref={(input) => { if (input) input.indeterminate = selectedOnPage > 0 && !allPageApproved; }} disabled={!pageItems.length} onChange={toggleAllOnPage} />全选本页</label> : "状态"}</span><span>能力</span><span>分类标签</span><span>来源</span><span>操作</span></div>
    {pageGroups.map((group) => <div className="cap-review-group" key={group.type}>
      <div className={`cap-review-group-head type-${capabilityTypeClass[group.type] || "other"}`}><span>{group.type}</span><small>本页 {group.items.length} 项 · 共 {search.result?.type_counts[group.type] || 0} 项</small></div>
      {group.items.map((item) => <div className="cap-review-row" key={item.id}><label>{statusFilter === "draft" ? <input type="checkbox" checked={approved.includes(item.id)} onChange={() => setApproved((current) => current.includes(item.id) ? current.filter((id) => id !== item.id) : [...current, item.id])} /> : <i className={`status-dot ${item.status}`} />}</label><span><b>{item.name}</b><small>{item.type} · {item.invocation || "待配置"}</small></span><div>{item.categories?.map((tag) => <em key={tag} style={categoryTagStyle(tag)}>{tag}</em>)}</div><span><b>{item.source_type}</b><small title={item.source_location}>{item.source_location}</small></span><div className="review-actions">{item.status === "published" && <><button title="撤回为未审核" onClick={() => changeStatus(item.id, "draft")}><Archive size={12} /></button><button title="停用能力" onClick={() => changeStatus(item.id, "disabled")}><XCircle size={12} /></button></>}{item.status === "disabled" && <button title="重新发布" onClick={() => changeStatus(item.id, "published")}><Play size={12} /></button>}{item.status === "deleted" ? <button title="恢复到未审核" onClick={() => changeStatus(item.id, "draft")}><RefreshCw size={12} /></button> : <button title="移入已删除" onClick={() => remove(item.id)}><X size={13} /></button>}</div></div>)}
    </div>)}
    {search.result && !total && <div className="capability-empty"><Workflow size={22} /><b>{query.trim() ? "暂无匹配能力" : statusMeta[statusFilter].empty}</b></div>}
    {search.result && <CapabilitySearchPaging page={page} total={total} pageSize={pageSize} onChange={setPage} />}
  </section>;
}
function CapabilityGallery() {
  const [group, setGroup] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [asNew, setAsNew] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<StoredCapability | null>(null);
  const [source, setSource] = useState<CapabilitySource>("github");
  const [filter, setFilter] = useState("全部");
  const [query, setQuery] = useState("");
  const [purpose, setPurpose] = useState("");
  const [status, setStatus] = useState("published");
  const [page, setPage] = useState(0);
  const [actionError, setActionError] = useState("");
  const pageSize = 20;
  const { result, loading, error, refresh } = useCapabilitySearch({ query, status: status || "published,disabled", kind: filter === "全部" ? "" : filter, purpose, group, page, pageSize, sourceId });
  const published = result?.items || [];
  const total = result?.total || 0;
  const capabilityTypes = ["模型", "算法", "脚本", "工具", "服务"];
  const groupByType = filter === "全部" && !query.trim() && !sourceId;
  const sections = groupByType
    ? [...new Set(published.map(item => item.type))].map(type => ({
        type, items: published.filter(item => item.type === type),
      }))
    : [{ type: "", items: published }];
  async function remove(id: string) {
    if (!window.confirm("确定将这个能力移入已删除？之后可在审核清单中恢复。")) return;
    try {
      setActionError("");
      const response = await fetch(`/api/capabilities/${id}`, { method: "DELETE" });
      if (!response.ok) throw new Error();
      if (published.length === 1 && page > 0) setPage(page - 1);
      refresh();
    } catch { setActionError("移除能力失败，请重试。"); }
  }
  function showConfigurations(item: StoredCapability) {
    setSourceId(item.source_id || item.id);
    setPage(0);
    setQuery("");
    setGroup("");
    setPurpose("");
    setFilter("全部");
    setStatus("");
  }
  function closeEditor(saved = false) {
    if (saved && asNew && editing) showConfigurations(editing);
    setEditing(null);
    refresh();
  }
  const capabilityCard = (item: StoredCapability) => <CapabilityCard key={item.id} item={item}
    notes={item.webhook?.notes || item.redis_images?.notes || item.monitor?.notes || item.cli?.notes}
    service={item.redis_images || item.monitor || item.webhook ? {
      kind: item.redis_images ? "redis" : item.webhook ? "webhook" : "monitor",
      connection: item.webhook?.mode === "feishu" && item.webhook.configured ? "飞书机器人 · 地址已保存" : item.source_location,
      readMode: item.redis_images?.configured ? (item.redis_images.by_question ? "按题型读取" : "固定 Key") : undefined,
    } : undefined}
    location={item.redis_images ? item.storage_root + "\\redis\\question\\年月日" : item.monitor || item.webhook ? undefined : item.source_location}
    pending={!!item.redis_images && !item.redis_images.configured || !!item.monitor && !item.source_location ||
      !!item.webhook && !(item.webhook.mode === "feishu" ? item.webhook.configured : item.webhook.has_key)}
    edit={() => { setAsNew(false); setEditing(item); }} remove={() => remove(item.id)}
    duplicate={() => { setAsNew(true); setEditing(item); }}
    filterPurpose={tag => { setPurpose(tag); setPage(0); }}>
    {!sourceId && (item.configuration_count || 0) > 1 &&
      <button className="btn" onClick={() => showConfigurations(item)}>同源配置 · {item.configuration_count} 组</button>}
  </CapabilityCard>;
  return (
    <div className="stack">
      <section className="capability-intro">
        <div>
          <small>全局 Agent 资产</small>
          <h2>能力资产库</h2>
          <p>
            集中积累模型、算法、脚本、工具与服务。所有项目均可由 Agent 按需检索调用，验证有效的新脚本和工具也沉淀到这里。
          </p>
        </div>
        <button className="btn primary" onClick={() => setOpen(true)}>
          <Plus size={14} />
          接入或生成能力
        </button>
      </section>
      <section className="cap-gallery-toolbar">
        <div>
          {["全部", ...capabilityTypes].map((type) => <button type="button" className={filter === type ? "active" : ""} aria-pressed={filter === type} onClick={() => { setFilter(type); setPage(0); }} key={type}>
            {type} {result && (type === "全部" ? Object.values(result.type_counts).reduce((sum, count) => sum + count, 0) : result.type_counts[type] || 0)}
          </button>)}
        </div>
        <label>
          <Search size={14} />
          <input aria-label="搜索能力" maxLength={300} value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} placeholder="例如 Python XML、批量改名" />
        </label>
      </section>
      <section className="capability-search-filters" aria-label="按用途和状态筛选">
        <label>接入类别<select value={group} onChange={(event) => { setGroup(event.target.value); setFilter("全部"); setPage(0); }}>
          <option value="">全部类别</option><option value="static">静态资产</option>
          <option value="tools">工具与扩展</option><option value="dynamic">动态服务</option>
        </select></label>
        <label>解决什么问题<select value={purpose} onChange={(event) => { setPurpose(event.target.value); setPage(0); }}>
          <option value="">全部用途</option>
          {(result?.purposes || []).map((item) => <option key={item.label} value={item.label}>{item.label} · {item.count}</option>)}
          {!result && purpose && <option value={purpose}>{purpose}</option>}
        </select></label>
        <label>发布状态<select value={status} onChange={(event) => { setStatus(event.target.value); setPage(0); }}>
          <option value="published">已发布</option><option value="disabled">已停用</option><option value="">已发布与已停用</option>
        </select></label>
        <span role="status">{loading ? "查询中…" : result ? `找到 ${total} 项` : ""}</span>
      </section>
      {sourceId && <div className="capability-purpose-description">同源配置 <button className="btn" onClick={() => { setSourceId(""); setPage(0); }}>查看全部能力</button></div>}
      {purpose && result && <p className="capability-purpose-description">{result.purposes.find((item) => item.label === purpose)?.summary}</p>}
      {(error || actionError) && <p role="alert">{error || actionError} {error && <button type="button" className="btn" onClick={refresh}>重试</button>}</p>}
      {sections.map(({ type, items }) => <section className="capability-section" key={type || "results"}>
        {type && <h3>{type} <span>{result?.type_counts[type]}</span></h3>}
        <div className={`capability-grid${items.length && items.every(item => item.type === "服务") ? " service-grid" : ""}`}>
          {items.map(capabilityCard)}
        </div>
      </section>)}
      {result && !published.length && <div className="capability-empty"><Boxes size={22} /><b>暂无匹配能力</b><span>可以更换关键词或清除筛选。</span></div>}
      {result && <CapabilitySearchPaging page={page} pageSize={pageSize} total={total} onChange={setPage} />}
      {open && (
        <CapabilityImport
          source={source}
          setSource={setSource}
          close={() => { setOpen(false); refresh(); }}
        />
      )}
      {editing?.monitor && <MonitorEditor asNew={asNew} item={{ ...editing.monitor, id: editing.id, name: editing.name, url: editing.source_location, status: editing.status === "published" ? "published" : "disabled" }}
        close={() => closeEditor()} saved={() => closeEditor(true)} />}
      {editing?.redis_images && <RedisImageEditor asNew={asNew} id={editing.id} name={editing.name} config={editing.redis_images}
        enabled={editing.status === "published"} close={() => closeEditor()} saved={() => closeEditor(true)} />}
      {editing?.webhook && <WebhookEditor asNew={asNew} id={editing.id} name={editing.name} config={editing.webhook}
        url={editing.source_location} enabled={editing.status === "published"} close={() => closeEditor()} saved={() => closeEditor(true)} />}
      {editing && !editing.monitor && !editing.redis_images && !editing.webhook && <CapabilityEditor item={editing} purposeOptions={result?.purposes.filter((item) => item.label !== "未归类") || []}
        asNew={asNew} close={() => closeEditor()} saved={() => closeEditor(true)} />}
    </div>
  );
}

function CapabilityEditor({ item, purposeOptions, close, saved, asNew }: {
  item: StoredCapability; purposeOptions: { label: string; summary: string }[]; close: () => void; saved: () => void; asNew: boolean;
}) {
  const [form, setForm] = useState({
    name: asNew ? "" : item.name,
    type: item.type,
    summary: item.summary || "",
    invocation: item.invocation || "",
    runtime: item.runtime || "",
    categories: (item.categories || []).join("，"),
    entrypoints: (item.entrypoints || []).join("\n"),
    inputs: (item.inputs || []).join("\n"),
    outputs: (item.outputs || []).join("\n"),
    parameters: (item.parameters || []).join("\n"),
    dependencies: (item.dependencies || []).join("\n"),
    cli: {
      workdir: item.source_type === "local" || item.source_type === "client" ? item.source_location : "",
      command: "", effects: "", success: "", notes: "", evidence: "", ...item.cli,
    },
  });
  const [busy, setBusy] = useState(false);
  const [purposes, setPurposes] = useState(item.purpose_tags || []);
  const [error, setError] = useState("");
  const list = (value: string) => value.split(/[，,\n]/).map((part) => part.trim()).filter(Boolean);
  const change = (field: keyof typeof form, value: string) => setForm((current) => ({ ...current, [field]: value }));
  const showCli = form.type === "脚本" || form.invocation === "CLI";
  const changeCli = (field: keyof typeof form.cli, value: string) =>
    setForm((current) => ({ ...current, cli: { ...current.cli, [field]: value } }));
  async function suggestCli() {
    const entries = list(form.entrypoints);
    if (entries.length !== 1) { setError("请在入口文件中填写一个 Python 脚本路径"); return; }
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/capabilities/cli/suggest", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workdir: form.cli.workdir, entry: entries[0] }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail || "入口解析失败");
      setForm((current) => ({
        ...current, cli: { ...current.cli, workdir: result.cli.workdir, command: result.cli.command, evidence: result.cli.evidence },
        parameters: result.parameters.length ? result.parameters.join("\n") : current.parameters,
        runtime: current.runtime && current.runtime !== "待识别" ? current.runtime : "Python",
        invocation: current.invocation && current.invocation !== "待适配" ? current.invocation : "CLI",
      }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "入口解析失败");
    } finally { setBusy(false); }
  }
  async function save() {
    if (!form.name.trim()) { setError("能力名称不能为空"); return; }
    setBusy(true); setError("");
    const response = await fetch(`/api/capabilities/${item.id}${asNew ? "/configurations" : ""}`, {
      method: asNew ? "POST" : "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: form.name.trim(), type: form.type, summary: form.summary.trim(), invocation: form.invocation.trim(), runtime: form.runtime.trim(),
        cli: showCli ? form.cli : undefined,
        categories: list(form.categories), purpose_tags: purposes, entrypoints: list(form.entrypoints), inputs: list(form.inputs), outputs: list(form.outputs), parameters: list(form.parameters), dependencies: list(form.dependencies),
      }),
    });
    if (!response.ok) { const body = await response.json().catch(() => ({})); setError(body.detail || "保存失败"); setBusy(false); return; }
    await saved();
  }
  return <CapabilityDialog title={asNew ? "另存配置" : "编辑能力"} sourceName={asNew ? item.name : undefined} busy={busy} close={close}
    actions={<button className="btn primary" disabled={busy || !form.name.trim()} onClick={save}>{busy ? "保存中…" : asNew ? "保存新配置" : "保存配置"}</button>}>
      <CapabilityFields disabled={busy} fields={[
        { ...nameField, value: form.name, onChange: value => change("name", value) },
        { name: "type", label: "能力类型", value: form.type, onChange: value => change("type", value),
          options: ["模型", "算法", "脚本", "工具", "服务"].map(value => ({ label: value, value })) },
        { name: "invocation", label: "调用方式", value: form.invocation, onChange: value => change("invocation", value), placeholder: "CLI、Python、HTTP API..." },
        { name: "runtime", label: "运行环境", value: form.runtime, onChange: value => change("runtime", value), placeholder: "Python 3.12、Node.js..." },
        { name: "summary", label: "能力说明", type: "textarea", wide: true, value: form.summary, onChange: value => change("summary", value) },
      ]} />
        {showCli && <fieldset className="cli-guide" disabled={busy}>
          <legend>CLI 调用说明</legend>
          <label><span>本地工作目录</span><input value={form.cli.workdir} onChange={(event) => changeCli("workdir", event.target.value)}
            placeholder="填写脚本所在仓库的本地目录" /></label>
          <label><span>入口文件（相对工作目录）</span><textarea value={form.entrypoints} onChange={(event) => change("entrypoints", event.target.value)} rows={1} /></label>
          <button className="btn" disabled={!form.cli.workdir.trim()} onClick={suggestCli}>从入口补全</button>
          <small>静态解析 Python 入口，更新命令和可识别的参数。保存前请核对占位符、解释器和参数。{form.cli.evidence && ` 来源 ${form.cli.evidence}`}</small>
          <label><span>调用命令模板</span><textarea rows={2} value={form.cli.command} onChange={(event) => changeCli("command", event.target.value)}
            placeholder='python "scripts/example.py" --input <输入目录>' /></label>
          <div className="capability-editor-grid">
            <label><span>执行影响</span><textarea rows={2} value={form.cli.effects} onChange={(event) => changeCli("effects", event.target.value)} placeholder="写入位置、覆盖规则、外部请求" /></label>
            <label><span>验收条件</span><textarea rows={2} value={form.cli.success} onChange={(event) => changeCli("success", event.target.value)} placeholder="退出码、预期产物及检查方法" /></label>
          </div>
          <CapabilityFields fields={[{ ...notesField, value: form.cli.notes, onChange: value => changeCli("notes", value) }]} />
        </fieldset>}
        <label><span>分类标签</span><input value={form.categories} onChange={(event) => change("categories", event.target.value)} placeholder="使用逗号分隔，例如：图像处理，数据清洗" /></label>
        {purposeOptions.length > 0 && <fieldset className="capability-purpose-editor">
          <legend>用途分类</legend><small>可选多项。留空时，根据能力名称和分类标签识别。</small>
          {purposeOptions.map((option) => <label key={option.label} title={option.summary}><input type="checkbox" checked={purposes.includes(option.label)}
            onChange={(event) => setPurposes((current) => event.target.checked ? [...current, option.label] : current.filter((item) => item !== option.label))} />{option.label}</label>)}
        </fieldset>}
        <div className="capability-editor-grid detail-fields">
          {!showCli && <label><span>入口文件</span><textarea value={form.entrypoints} onChange={(event) => change("entrypoints", event.target.value)} rows={3} placeholder="每行一项" /></label>}
          <label><span>依赖</span><textarea value={form.dependencies} onChange={(event) => change("dependencies", event.target.value)} rows={3} placeholder="每行一项" /></label>
          <label><span>输入</span><textarea value={form.inputs} onChange={(event) => change("inputs", event.target.value)} rows={3} placeholder="每行一项" /></label>
          <label><span>输出</span><textarea value={form.outputs} onChange={(event) => change("outputs", event.target.value)} rows={3} placeholder="每行一项" /></label>
          <label><span>参数</span><textarea value={form.parameters} onChange={(event) => change("parameters", event.target.value)} rows={3} placeholder="每行一项" /></label>
          <div className="capability-source-readonly"><span>接入来源</span><b>{item.source_type}</b><code title={item.source_location}>{item.source_location}</code><small>来源标识只读，重新接入时用于识别同一能力。</small></div>
        </div>
        {error && <div className="capability-editor-error"><CircleAlert size={14} />{error}</div>}
  </CapabilityDialog>;
}

type CapabilitySource = "github" | "local" | "mcp" | "skill" | "client" | "service";
type CapabilityCandidate = {
  cli?: { workdir: string; command: string; effects: string; success: string; notes: string; evidence: string };
  name: string;
  type: string;
  summary: string;
  categories?: string[];
  entrypoints?: string[];
  runtime?: string;
  invocation?: string;
  inputs?: string[];
  outputs?: string[];
  parameters?: string[];
  dependencies?: string[];
  confidence?: number;
  evidence?: string[];
};
type StoredCapability = CapabilityCandidate & {
  monitor?: Pick<Monitor, "field" | "token_env" | "version" | "kind" | "has_key" | "notes" | "route_paths">;
  redis_images?: RedisImageConfig;
  storage_root?: string;
  webhook?: WebhookConfig;
  source_id?: string;
  configuration_count?: number;
  id: string;
  status: "draft" | "published" | "disabled" | "deleted";
  source_type: CapabilitySource;
  source_location: string;
  project_summary?: string;
  purpose_tags?: string[];
  purposes?: string[];
  matched_fields?: string[];
};

interface CapabilitySearchResult {
  items: StoredCapability[];
  total: number;
  type_counts: Record<string, number>;
  purposes: { label: string; summary: string; count: number }[];
}

function useCapabilitySearch({ query = "", status = "published", kind = "", purpose = "", group = "", page = 0, pageSize = 20, enabled = true, excludeToolSet = false, sourceId = "" }: {
  sourceId?: string;
  query?: string; status?: string; kind?: string; purpose?: string; group?: string; page?: number; pageSize?: number; enabled?: boolean; excludeToolSet?: boolean;
} = {}) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ result?: CapabilitySearchResult; error?: string; requestKey: string }>();
  const params = new URLSearchParams({ q: query.trim(), kind, purpose, group, offset: String(page * pageSize), limit: String(pageSize) });
  status.split(",").forEach((value) => params.append("status", value));
  if (excludeToolSet) params.set("exclude_tool_set", "true");
  if (sourceId) params.set("source_id", sourceId);
  const url = `/api/capabilities/search?${params}`;
  const requestKey = `${url}#${revision}`;
  useEffect(() => {
    if (!enabled) return;
    const request = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(url, { signal: request.signal });
        if (!response.ok) throw new Error("能力查询失败");
        const result = await response.json() as CapabilitySearchResult;
        if (!request.signal.aborted) setState({ result, requestKey });
      } catch {
        if (!request.signal.aborted) setState({ error: "能力查询失败，请重试。", requestKey });
      }
    }, query.trim() ? 180 : 0);
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [enabled, query, requestKey, url]);
  const current = enabled && state?.requestKey === requestKey ? state : undefined;
  return { ...current, loading: enabled && !current, refresh: () => setRevision((value) => value + 1) };
}

function CapabilitySearchPaging({ page, total, pageSize, onChange }: {
  page: number; total: number; pageSize: number; onChange: (value: number) => void;
}) {
  const pages = Math.ceil(total / pageSize);
  if (pages <= 1 && page === 0) return null;
  return <div className="review-pagination capability-search-pagination">
    <span>第 {page + 1} / {Math.max(pages, 1)} 页</span>
    <div>
      <button type="button" aria-label="上一页" disabled={!page} onClick={() => onChange(page - 1)}><ChevronLeft size={14} /></button>
      <button type="button" aria-label="下一页" disabled={page + 1 >= pages} onClick={() => onChange(page + 1)}><ChevronRight size={14} /></button>
    </div>
  </div>;
}

function CapabilityImport({
  source,
  setSource,
  close,
}: {
  source: CapabilitySource;
  setSource: (v: CapabilitySource) => void;
  close: () => void;
}) {
  const [location, setLocation] = useState("");
  const [preferredType, setPreferredType] = useState("auto");
  const [splitMode, setSplitMode] = useState("auto");
  const [aiSettings, setAiSettings] = useState({ provider: "openrouter", base_url: "https://openrouter.ai/api/v1", model: "openrouter/auto", configured: false });
  const [taxonomy, setTaxonomy] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<null | { analysis_mode: string; inventory: { name: string; file_count: number; extensions: Record<string, number>; entry_candidates: string[] }; analysis: { project_name: string; project_summary: string; project_kind: string; capabilities: CapabilityCandidate[] } }>(null);
  const [imported, setImported] = useState(false);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [directoryPath, setDirectoryPath] = useState("");
  const [directoryParent, setDirectoryParent] = useState<string | null>(null);
  const [directoryRoots, setDirectoryRoots] = useState<string[]>([]);
  const [directoryEntries, setDirectoryEntries] = useState<{ name: string; path: string }[]>([]);

  useEffect(() => {
    fetch("/api/capabilities/ai-settings").then((response) => response.json()).then(setAiSettings);
    fetch("/api/capabilities/taxonomy").then((response) => response.json()).then(setTaxonomy);
  }, []);

  async function analyzeSource() {
    setBusy(true);
    setError("");
    setResult(null);
    setImported(false);
    try {
      const response = await fetch("/api/capabilities/analyze", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source_type: source, location: location.trim(), preferred_type: preferredType, group: source === "client" ? "client" : splitMode }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.detail || "来源分析失败");
      setResult(body);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "来源分析失败");
    } finally { setBusy(false); }
  }

  async function confirmImport() {
    if (!result) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/capabilities/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source_type: source, location, project_summary: result.analysis.project_summary, capabilities: result.analysis.capabilities }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.detail || "能力录入失败");
      setImported(true);
      close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "能力录入失败");
    } finally { setBusy(false); }
  }

  async function browseCapabilityDirectory(path?: string) {
    if (!path) {
      const response = await fetch("/api/filesystem/roots");
      const body = await response.json();
      setDirectoryRoots(body.items || []); setDirectoryPath(""); setDirectoryParent(null); setDirectoryEntries([]); setDirectoryOpen(true); return;
    }
    const response = await fetch(`/api/filesystem/directories?path=${encodeURIComponent(path)}`);
    const body = await response.json();
    if (!response.ok) { setError(body.detail || "目录读取失败"); return; }
    setDirectoryPath(body.path); setDirectoryParent(body.parent); setDirectoryEntries(body.items || []); setDirectoryOpen(true);
  }

  const sourceMeta: Record<CapabilitySource, { title: string; hint: string; placeholder: string; icon: typeof GitBranch }> = {
    github: { title: "GitHub 仓库", hint: "识别单一项目或脚本集合", placeholder: "https://github.com/owner/repository", icon: GitBranch },
    local: { title: "本地目录", hint: "扫描已有程序、模型和配置", placeholder: "D:\\capabilities\\image-tool", icon: Folder },
    mcp: { title: "本地 MCP", hint: "读取服务配置清单", placeholder: "本地 MCP JSON 配置文件路径", icon: Settings },
    skill: { title: "Skill", hint: "读取本地技能说明", placeholder: "SKILL.md 或所在目录", icon: FileInput },
    client: { title: "客户端目录", hint: "识别客户端或 SDK 入口", placeholder: "本地客户端项目目录", icon: Terminal },
    service: { title: "监控服务", hint: "读取实时数值", placeholder: "", icon: Server },
  };
  if (source === "service") return <MonitorEditor close={close} />;
  const manifest = source === "mcp" || source === "skill";
  return (
    <div className="import-backdrop" onMouseDown={close}>
      <section className="tool-import capability-import" onMouseDown={(e) => e.stopPropagation()}>
        <header>
          <span>
            <small>能力中心</small>
            <h2>接入新能力</h2>
            <p>{manifest ? "读取本地配置并登记入口，保存到预备清单。" : "识别项目入口，确认后保存到预备清单。"}</p>
          </span>
          <button onClick={close}>
            <X size={16} />
          </button>
        </header>
        <div className="capability-import-status"><span><i className={aiSettings.configured ? "ready" : ""} />{aiSettings.provider === "deepseek" ? "DeepSeek" : "OpenRouter"} {aiSettings.configured ? "已配置" : "未配置"}<small>{aiSettings.model}</small></span><em>请在系统设置中维护 LLM 与 Key</em></div>
        <div className="import-types capability-source-types">
          {(Object.keys(sourceMeta) as CapabilitySource[]).map((sourceId) => { const meta = sourceMeta[sourceId]; const Icon = meta.icon; return <button className={source === sourceId ? "active" : ""} onClick={() => { setSource(sourceId); setLocation(""); setResult(null); setError(""); }} key={sourceId}><Icon size={18} /><span><b>{meta.title}</b><small>{meta.hint}</small></span></button>; })}
        </div>
        <div className="import-form">
          <label>
            <span>{sourceMeta[source].title}</span>
            <div className="path-input">
              <input value={location} onChange={(event) => setLocation(event.target.value)} placeholder={source === "local" ? "本地目录或单个 Python 文件路径" : sourceMeta[source].placeholder} />
              {(source === "local" || source === "client") && <button className="btn" onClick={() => browseCapabilityDirectory(location || undefined)}><FolderTree size={13} />查看目录</button>}
            </div>
          </label>
          {!manifest && source !== "client" && <div className="form-row">
            <label>
              <span>能力类型</span>
              <select value={preferredType} onChange={(event) => setPreferredType(event.target.value)}>
                <option value="auto">自动识别</option><option>模型</option><option>算法</option><option>脚本</option><option>工具</option><option>服务</option>
              </select>
            </label>
            <label>
              <span>拆分方式</span>
              <select value={splitMode} onChange={(event) => setSplitMode(event.target.value)}>
                <option value="auto">自动判断仓库形态</option><option value="collection">能力集合 · 逐项识别</option><option value="project">单一项目 · 主入口</option><option value="client">服务客户端 / SDK</option>
              </select>
            </label>
          </div>}
          {!manifest && <div className="auto-category-note"><WandSparkles size={14} /><span><b>入口优先分析</b><small>{source === "local" ? "Redis、admin 监控和 Webhook 可直接在能力资产中配置。" : "启动文件、CLI 和公开服务入口优先；测试、示例与普通文档只作为证据"}</small></span></div>}
          {!manifest && !result && <div className="parse-hint">
            <Workflow size={15} />
            <span>
              <b>AI 将先判断项目边界，再拆分能力</b>
              <small>分析入口、依赖、输入输出、参数及调用方式，并保留代码证据</small>
            </span>
          </div>}
        </div>
        {error && <div className="capability-import-error"><CircleAlert size={14} />{error}</div>}
        {result && <section className="capability-analysis-result"><header><span><small>{result.analysis.project_kind} · {result.analysis_mode}</small><h3>{result.analysis.project_name}</h3><p>{result.analysis.project_summary}</p></span><em>{result.inventory.file_count} 个文件</em></header><div>{result.analysis.capabilities.length ? result.analysis.capabilities.map((candidate) => <article key={candidate.name}><label><span><b>{candidate.name}</b><small>{candidate.type} · {candidate.invocation || "待适配"} · 置信度 {Math.round((candidate.confidence || 0) * 100)}%</small></span></label><div className="candidate-tags">{candidate.categories?.map((category) => <em key={category} style={categoryTagStyle(category)}>{category}</em>)}</div><p>{candidate.summary}</p><code>{candidate.entrypoints?.join(" · ") || "尚未识别入口"}</code>
          {candidate.cli && <details className="cli-preview"><summary>{candidate.cli.command ? "查看命令模板" : candidate.cli.workdir ? "待补全命令" : "待绑定本地目录"}</summary>
            <div>{candidate.cli.workdir}</div><div>{candidate.cli.command}</div>
            {candidate.parameters?.map((param, index) => <div key={index}>{param}</div>)}
          </details>}
        </article>) : <div className="analysis-empty">当前来源适配器尚未抓取内容</div>}</div>{imported && <footer><CircleCheck size={14} />已保存 {result.analysis.capabilities.length} 项预备能力，请到“接入与适配”审核发布</footer>}</section>}
        {!result && Object.keys(taxonomy).length > 0 && <details className="capability-taxonomy"><summary>查看自动分类标签词表</summary><div>{Object.entries(taxonomy).map(([type, tags]) => <section key={type}><b>{type}</b><span>{tags.map((tag) => <em key={tag}>{tag}</em>)}</span></section>)}</div></details>}
        <footer>
          <button className="btn" onClick={close}>
            取消
          </button>
          {!result ? <button className="btn primary" disabled={!location.trim() || busy} onClick={analyzeSource}>{busy ? "分析中..." : !manifest && aiSettings.configured && source !== "local" ? "AI 分析来源" : "扫描来源"}</button> : <button className="btn primary" disabled={!result.analysis.capabilities.length || busy || imported} onClick={confirmImport}>{busy ? "保存中..." : "保存到预备清单"}</button>}
        </footer>
        {directoryOpen && <div className="cap-directory-browser"><header><span><small>本地目录</small><b>{directoryPath || "此电脑"}</b></span><button onClick={() => setDirectoryOpen(false)}><X size={14} /></button></header><nav><button className="btn" disabled={!directoryParent} onClick={() => directoryParent && browseCapabilityDirectory(directoryParent)}><ChevronLeft size={13} />上一级</button><button className="btn" onClick={() => browseCapabilityDirectory()}><HardDrive size={13} />磁盘</button></nav><div>{!directoryPath ? directoryRoots.map((root) => <button onClick={() => browseCapabilityDirectory(root)} key={root}><HardDrive size={14} /><span>{root}</span><ChevronRight size={13} /></button>) : directoryEntries.length ? directoryEntries.map((entry) => <button onClick={() => browseCapabilityDirectory(entry.path)} key={entry.path}><Folder size={14} /><span>{entry.name}</span><ChevronRight size={13} /></button>) : <p>当前目录没有子目录</p>}</div><footer><code>{directoryPath || "请选择目录"}</code><button className="btn primary" disabled={!directoryPath} onClick={() => { setLocation(directoryPath); setDirectoryOpen(false); }}>选择此目录</button></footer></div>}
      </section>
    </div>
  );
}

function StandardEditor() {
  const combos = [
    ["A", "只有大图", "未处理原始样本", "image"],
    ["B", "大图 + 小图 × N", "主体与多张参考图", "image + refs[]"],
    [
      "C",
      "大图 + XML + 小图 × N",
      "已处理、带目标语义",
      "image + annotation + refs[]",
    ],
  ];
  return (
    <div className="stack">
      <section className="standard-intro">
        <div>
          <span>数据组合标准化</span>
          <h2>先识别样本组合，再解析目录语义</h2>
          <p>
            原始文件不迁移，通过可配置规则统一大图、小图、XML
            标注以及算法模型的大小类层级。
          </p>
        </div>
        <button className="btn primary">
          <Plus size={14} />
          新建组合规则
        </button>
      </section>
      <section className="combo-section">
        <header>
          <span>
            <small>第一步</small>
            <h3>样本组合识别</h3>
          </span>
          <em>当前命中 C 型</em>
        </header>
        <div>
          {combos.map((c, i) => (
            <article className={i === 2 ? "active" : ""} key={c[0]}>
              <i>{c[0]}</i>
              <span>
                <strong>{c[1]}</strong>
                <small>{c[2]}</small>
                <code>{c[3]}</code>
              </span>
              {i === 2 && (
                <b>
                  <Check size={11} />
                  已匹配
                </b>
              )}
            </article>
          ))}
        </div>
        <footer>
          <CircleAlert size={13} />
          <span>
            XML 表示样本已被人工或自动化方案处理；小图允许为 0 到多张。
          </span>
        </footer>
      </section>
      <section className="mapping-workspace">
        <aside>
          <h3>目录语义</h3>
          <div className="tree">
            <span>
              <FolderTree size={14} />
              visionengine_geometry
            </span>
            <span className="tree-meaning">算法 / 模型大类</span>
            <span className="indent active">
              <Folder size={14} />
              click_the_two_matching...
            </span>
            <span className="tree-meaning indent">小类分支</span>
            <span className="indent2">
              <Folder size={13} />
              20261109
            </span>
            <span className="file indent2">0.jpg · 大图</span>
            <span className="file indent2">0.xml · 标注</span>
            <span className="more indent2">+ 54 个文件</span>
          </div>
          <button>
            <Plus size={13} />
            添加目录语义
          </button>
        </aside>
        <main>
          <header>
            <span>
              <small>当前映射规则</small>
              <h3>几何匹配 C 型数据 v1</h3>
            </span>
            <em>草稿已保存</em>
          </header>
          <div className="schema-flow">
            <article>
              <i>1</i>
              <span>
                <small>层级解析</small>
                <strong>识别大类与分支小类</strong>
                <code>{`{model_family}/{branch}`}</code>
              </span>
            </article>
            <ArrowRight />
            <article>
              <i>2</i>
              <span>
                <small>组合解析</small>
                <strong>主体、标注与可选小图</strong>
                <code>large + xml + small[]</code>
              </span>
            </article>
            <ArrowRight />
            <article>
              <i>3</i>
              <span>
                <small>目标解析</small>
                <strong>0 普通 / 1 关键 + 兜底</strong>
                <code>default / key_target</code>
              </span>
            </article>
          </div>
          <h4>字段映射与兜底规则</h4>
          <div className="field-table">
            <div>
              <span>标准字段</span>
              <span>来源规则</span>
              <span>数据类型</span>
              <span>示例</span>
            </div>
            <div>
              <b>model_family</b>
              <code>数据源目录名</code>
              <span>enum</span>
              <em>visionengine_geometry</em>
            </div>
            <div>
              <b>branch</b>
              <code>一级子目录名</code>
              <span>enum</span>
              <em>click_the_two_matching_shapes</em>
            </div>
            <div>
              <b>large_image</b>
              <code>样本主体 JPG</code>
              <span>image</span>
              <em>0.jpg · 330×330</em>
            </div>
            <div>
              <b>small_images</b>
              <code>关联小图，允许缺省</code>
              <span>image[]</span>
              <em>0…N 张</em>
            </div>
            <div>
              <b>default_targets</b>
              <code>XML name=0；缺失时取最多类</code>
              <span>object[]</span>
              <em>普通目标</em>
            </div>
            <div>
              <b>key_targets</b>
              <code>XML name=1；缺失时取最少类</code>
              <span>object[]</span>
              <em>关键目标</em>
            </div>
          </div>
          <footer>
            <span>
              <CircleCheck size={14} />
              已识别 C 型组合：28 个大图、28 个 XML、0 张小图
            </span>
            <button className="btn primary">验证并应用模板</button>
          </footer>
        </main>
      </section>
    </div>
  );
}

function DataProcessing() {
  const actions = [
    ["人工标注", "查看、修改或补充样本标签", "TableProperties", "进入标注"],
    ["自动化处理", "切割、检测、分类、聚类与生成", "Workflow", "选择方案"],
    ["导入与导出", "按标准模板导入或输出数据集", "Import", "管理任务"],
    [
      "目录快速拓展",
      "复制当前结构，创建同类数据目录",
      "FolderTree",
      "创建目录",
    ],
    ["数据模板编辑", "新增、查询、修改或删除标准样本", "Database", "编辑模板"],
  ];
  return (
    <div className="stack">
      <section className="processing-head">
        <div>
          <small>已选择数据</small>
          <h2>20261109 · 28 个参考型样本</h2>
          <p>click_the_two_matching_shapes · image + Pascal VOC</p>
        </div>
        <button className="btn">
          更换数据范围 <ChevronRight size={13} />
        </button>
      </section>
      <div className="processing-grid">
        {actions.map(([title, desc, , action], i) => {
          const Icon = [
            TableProperties,
            Workflow,
            Import,
            FolderTree,
            Database,
          ][i];
          return (
            <article key={title}>
              <header>
                <i className={`process-icon p${i}`}>
                  <Icon size={19} />
                </i>
                <span>{i < 3 ? "可用" : "预留"}</span>
              </header>
              <h3>{title}</h3>
              <p>{desc}</p>
              <button>
                {action}
                <ChevronRight size={13} />
              </button>
            </article>
          );
        })}
      </div>
      <section className="panel recent-jobs">
        <Head
          title="最近处理任务"
          sub="查看当前数据集的处理与产出记录"
          action="全部记录"
        />
        <div className="job-row head">
          <span>任务</span>
          <span>处理方案</span>
          <span>数据量</span>
          <span>状态</span>
          <span>产出</span>
        </div>
        {[
          [
            "几何对象标注解析",
            "voc-geometry v1.0",
            "28",
            "已完成",
            "67 个对象",
          ],
          ["相似形状检测", "shape-matching v2.2", "28", "运行中", "已完成 72%"],
          ["VOC 数据集导出", "参考型模板", "28", "等待中", "—"],
        ].map((j, i) => (
          <div className="job-row" key={j[0]}>
            <span>
              <i className={`job-dot j${i}`} />
              <b>{j[0]}</b>
            </span>
            <span>{j[1]}</span>
            <span>{j[2]}</span>
            <span>{j[3]}</span>
            <strong>{j[4]}</strong>
          </div>
        ))}
      </section>
    </div>
  );
}

function TaskCatalog({ openWorkbench }: { openWorkbench: () => void }) {
  const tasks = [
    [
      "目标检测",
      "定位目标并输出边界框与置信度",
      "YOLOv11 · 4 套经验配置",
      "生产中",
      "286 / 今日",
    ],
    [
      "图像分类",
      "按业务标签进行单标签或多标签判断",
      "ConvNeXt · 3 套经验配置",
      "生产中",
      "184 / 今日",
    ],
    [
      "智能聚类",
      "提取视觉特征并发现未知样本簇",
      "DINOv2 · 2 套经验配置",
      "评估中",
      "92 / 今日",
    ],
    [
      "精细切割",
      "生成像素级掩码与边界结果",
      "SAM 2 · 5 套经验配置",
      "生产中",
      "318 / 今日",
    ],
    [
      "样本生成",
      "基于条件与提示词生成补充样本",
      "Flux · 1 套经验配置",
      "规划中",
      "尚未运行",
    ],
    [
      "自动标注",
      "结合视觉模型生成标签与描述",
      "Qwen-VL · 3 套经验配置",
      "试运行",
      "76 / 今日",
    ],
  ];
  return (
    <div className="stack">
      <section className="catalog-intro">
        <span>
          <small>预处理能力</small>
          <h2>按任务类型独立配置和运行</h2>
          <p>每类任务拥有自己的模型、参数、经验配置与运行记录，互不干扰。</p>
        </span>
        <button className="btn primary">
          <Plus size={14} />
          创建处理任务
        </button>
      </section>
      <div className="task-grid">
        {tasks.map((t, i) => (
          <article key={t[0]}>
            <header>
              <i className={`task-icon t${i}`}>
                <BarChart3 size={18} />
              </i>
              <em
                className={
                  t[3] === "规划中"
                    ? "muted"
                    : t[3] === "评估中"
                      ? "testing"
                      : ""
                }
              >
                {t[3]}
              </em>
            </header>
            <h3>{t[0]}</h3>
            <p>{t[1]}</p>
            <div>
              <small>推荐处理链</small>
              <strong>{t[2]}</strong>
            </div>
            <footer>
              <span>{t[4]}</span>
              <button onClick={i === 0 || i === 3 ? openWorkbench : undefined}>
                {t[3] === "规划中" ? "查看规划" : "进入任务"}
                <ChevronRight size={13} />
              </button>
            </footer>
          </article>
        ))}
      </div>
    </div>
  );
}

function Reserved({ title }: { title: string }) {
  return (
    <div className="stack">
      <section className="reserved">
        <i>
          <Plus size={22} />
        </i>
        <small>扩展页面</small>
        <h2>{title}</h2>
        <p>
          页面结构已经预留，后续可按实际业务流程逐步接入数据、配置项和操作能力。
        </p>
        <div>
          <span>页面权限</span>
          <span>数据接口</span>
          <span>筛选与视图</span>
          <span>操作记录</span>
        </div>
      </section>
    </div>
  );
}

function Preprocess(p: {
  images: ImageRecord[];
  selected?: ImageRecord;
  filter: PredictionStatus | "all";
  search: string;
  setFilter: (x: PredictionStatus | "all") => void;
  setSearch: (x: string) => void;
  select: (x: string) => void;
  review: (x: "verified" | "incorrect" | "captured") => void;
}) {
  return (
    <div className="stack">
      <div className="tabs">
        {[
          "全部任务 12",
          "检测 4",
          "分类 3",
          "聚类 2",
          "切割 2",
          "生成 1",
          "标注 3",
        ].map((x, i) => (
          <button className={i ? "" : "active"} key={x}>
            {x}
          </button>
        ))}
      </div>
      <section className="workbench">
        <div className="stream">
          <Head
            title="图像处理流"
            sub={`${p.images.length} 条结果 · 最近 1 小时`}
            action="配置处理链"
          />
          <div className="filters">
            <div>
              {(["all", "failure", "success"] as const).map((x) => (
                <button
                  className={p.filter === x ? "active" : ""}
                  onClick={() => p.setFilter(x)}
                  key={x}
                >
                  {x === "all" ? "全部" : x === "failure" ? "失败" : "成功"}
                </button>
              ))}
            </div>
            <label>
              <Search size={14} />
              <input
                value={p.search}
                onChange={(e) => p.setSearch(e.target.value)}
                placeholder="文件、来源或标签"
              />
            </label>
          </div>
          <div className="images">
            {p.images.map((x) => (
              <button
                className={p.selected?.id === x.id ? "selected" : ""}
                onClick={() => p.select(x.id)}
                key={x.id}
              >
                <div>
                  <img src={x.imageUrl} />
                  <b className={x.prediction}>
                    <Check size={10} />
                    {x.prediction === "success" ? "通过" : "失败"}
                  </b>
                  <em>{Math.round(x.confidence * 100)}%</em>
                </div>
                <strong>
                  {taskNames[x.taskType]} · {x.filename}
                </strong>
                <small>{x.sourceName}</small>
              </button>
            ))}
          </div>
        </div>
        {p.selected && (
          <aside className="inspector">
            <Head title={p.selected.filename} sub="结果检查" />
            <div className="preview">
              <img src={p.selected.imageUrl} />
              <span>目标 A · {Math.round(p.selected.confidence * 100)}%</span>
            </div>
            <div className="reviews">
              <button onClick={() => p.review("verified")}>
                <CircleCheck />
                结果正确
              </button>
              <button onClick={() => p.review("incorrect")}>
                <XCircle />
                结果错误
              </button>
              <button onClick={() => p.review("captured")}>
                <Archive />
                收纳结果
              </button>
            </div>
            <div className="details">
              <h3>执行信息</h3>
              <dl>
                <div>
                  <dt>任务类型</dt>
                  <dd>{taskNames[p.selected.taskType]}</dd>
                </div>
                <div>
                  <dt>配置方案</dt>
                  <dd>{p.selected.modelVersion}</dd>
                </div>
                <div>
                  <dt>置信度</dt>
                  <dd>{(p.selected.confidence * 100).toFixed(1)}%</dd>
                </div>
                <div>
                  <dt>耗时</dt>
                  <dd>{p.selected.latencyMs} ms</dd>
                </div>
              </dl>
              <h3>问题标签</h3>
              <p>
                {p.selected.problemTags.map((x) => (
                  <span key={x}>{x}</span>
                ))}
              </p>
            </div>
          </aside>
        )}
      </section>
    </div>
  );
}

function Solutions() {
  return (
    <div className="stack">
      <section className="decision-banner">
        <span>
          <i>
            <WandSparkles />
          </i>
          <b>
            有一批新数据需要评估？
            <small>
              先判断能否沿用历史方案，再决定继承配置或创建全新方案。
            </small>
          </b>
        </span>
        <button className="btn primary">
          <Play size={14} />
          开始新数据评估
        </button>
      </section>
      <section className="panel">
        <Head
          title="新数据决策路径"
          sub="系统基于数据分布、标签体系和目标任务给出建议"
        />
        <div className="decisions">
          <Decision
            no="01"
            title="沿用老方案"
            desc="数据分布与目标不变，直接复用已验证方案。"
            tags="同来源 · 同标签 · 低漂移"
          />
          <Decision
            no="02"
            title="老方案 + 新配置"
            desc="保留处理链与模型，调整阈值、提示词或输出。"
            tags="新批次 · 轻微漂移 · 参数微调"
            recommended
          />
          <Decision
            no="03"
            title="创建新方案"
            desc="任务、标签体系或数据域明显变化，从零设计。"
            tags="新任务 · 新数据域 · 新模型"
          />
        </div>
      </section>
      <section className="panel">
        <Head
          title="方案库"
          sub="提示词、数据需求、模型选择、分析与运行配置统一管理"
          action="查看版本历史"
        />
        <SolutionTable />
      </section>
    </div>
  );
}
function Decision({
  no,
  title,
  desc,
  tags,
  recommended,
}: {
  no: string;
  title: string;
  desc: string;
  tags: string;
  recommended?: boolean;
}) {
  return (
    <article className={recommended ? "recommended" : ""}>
      {recommended && <em>系统推荐</em>}
      <small>{no}</small>
      <h3>{title}</h3>
      <p>{desc}</p>
      <b>{tags}</b>
      <button>
        进入配置 <ArrowRight size={13} />
      </button>
    </article>
  );
}
function SolutionTable() {
  return (
    <div className="table">
      <div className="row th">
        <span>方案</span>
        <span>类型 / 模型</span>
        <span>通过率</span>
        <span>状态</span>
      </div>
      {solutions.map((s) => (
        <div className="row" key={s[0]}>
          <span>
            <strong>{s[0]}</strong>
            <small>
              {s[2]} · {s[4]}
            </small>
          </span>
          <span>
            <b>{s[1]}</b>
            <small>{s[3]}</small>
          </span>
          <span className="rate">{s[5]}</span>
          <span>● {s[6]}</span>
        </div>
      ))}
    </div>
  );
}

function Models() {
  const ms = [
    ["YOLOv11-seg", "目标检测 / 实例分割", "11.2.0", "production", "已部署"],
    ["SAM 2 + Edge Refiner", "语义切割", "2.1.4", "boundary-tuning", "已部署"],
    ["DINOv2 Embedder", "特征提取 / 聚类", "1.3.2", "cluster-v2", "评估中"],
    ["Qwen2.5-VL", "视觉理解 / 自动标注", "72B-AWQ", "prompt-lab", "待发布"],
  ];
  return (
    <div className="stack">
      <div className="model-summaries">
        <Summary
          icon={Boxes}
          label="已注册模型"
          value="14"
          note="4 个算法家族"
        />
        <Summary
          icon={Activity}
          label="生产中"
          value="8"
          note="关联 10 个方案"
          tone="green"
        />
        <Summary
          icon={GitBranch}
          label="评估分支"
          value="5"
          note="2 个待合并"
          tone="amber"
        />
      </div>
      <section className="panel">
        <Head
          title="算法与模型"
          sub="统一管理版本、运行配置和实验分支"
          action="注册模型"
        />
        <div className="models">
          {ms.map((m) => (
            <article key={m[0]}>
              <header>
                <i>
                  <Box />
                </i>
                <em>{m[4]}</em>
              </header>
              <h3>{m[0]}</h3>
              <p>{m[1]}</p>
              <dl>
                <div>
                  <dt>当前版本</dt>
                  <dd>{m[2]}</dd>
                </div>
                <div>
                  <dt>活动分支</dt>
                  <dd>{m[3]}</dd>
                </div>
                <div>
                  <dt>关联方案</dt>
                  <dd>3 个</dd>
                </div>
              </dl>
              <button>
                查看配置 <ChevronRight size={14} />
              </button>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
function Postprocess() {
  const out = [
    ["缺陷掩码与标注", "自动化标注", "6,420", "18.6 GB", "可导出"],
    ["零件切割结果", "图像切割", "3,184", "42.1 GB", "已收纳"],
    ["合成缺陷样本", "数据生成", "860", "9.7 GB", "待复核"],
  ];
  return (
    <div className="stack">
      <div className="summaries">
        <Summary
          icon={CircleAlert}
          label="待复核"
          value="18"
          note="4 个高优先级"
          tone="amber"
        />
        <Summary
          icon={Archive}
          label="可复用数据"
          value="10,464"
          note="近 7 日 +1,286"
        />
        <Summary
          icon={Download}
          label="今日导出"
          value="326"
          note="3 个导出任务"
          tone="green"
        />
        <Summary
          icon={Database}
          label="存储占用"
          value="70.4 GB"
          note="配额使用 35%"
        />
      </div>
      <section className="panel">
        <Head
          title="处理结果"
          sub="算法产出的标注、切割和生成数据，可继续导出或收纳复用"
          action="批量操作"
        />
        <div className="outputs">
          {out.map((o, i) => (
            <article key={o[0]}>
              <div>
                <img
                  src={`https://images.unsplash.com/${["photo-1531297484001-80022131f5a1", "photo-1581092918056-0c4c3acd3789", "photo-1562408590-e32931084e23"][i]}?auto=format&fit=crop&w=600&q=75`}
                />
                <span>{o[1]}</span>
              </div>
              <h3>{o[0]}</h3>
              <p>
                {o[2]} 个文件 · {o[3]}
              </p>
              <small>● {o[4]}</small>
              <footer>
                <button className="btn">
                  <Archive size={13} />
                  收纳
                </button>
                <button className="btn">
                  <Download size={13} />
                  导出
                </button>
              </footer>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
function Summary({
  icon: Icon,
  label,
  value,
  note,
  tone = "",
}: {
  icon: typeof ImageIcon;
  label: string;
  value: string;
  note: string;
  tone?: string;
}) {
  return (
    <article className="summary">
      <i className={tone}>
        <Icon size={18} />
      </i>
      <span>
        <small>{label}</small>
        <strong>{value}</strong>
        <em>{note}</em>
      </span>
    </article>
  );
}
function Head({
  title,
  sub,
  action,
}: {
  title: string;
  sub: string;
  action?: string;
}) {
  return (
    <div className="head">
      <span>
        <h2>{title}</h2>
        <p>{sub}</p>
      </span>
      {action && (
        <button>
          {action}
          <ChevronRight size={13} />
        </button>
      )}
    </div>
  );
}
