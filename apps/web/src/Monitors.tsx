import { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { CapabilityCard, CapabilityDialog, CapabilityFields, nameField, notesField } from "./CapabilityUI";

export interface Monitor {
  id: string;
  notes?: string;
  agent_read?: string;
  route_paths?: Record<string, string>;
  routes?: { query?: string; path: string; purpose: string; auth: string; parameters: string }[];
  kind?: "metric" | "usage";
  has_key?: boolean;
  name: string;
  field: string;
  url: string;
  token_env: string;
  version: string;
  status: "published" | "disabled";
}
export interface Observation {
  id: string;
  name: string;
  field: string;
  value?: number;
  data?: unknown;
  at?: string;
  observed_at: string;
  version: string;
}
export interface MonitorTrigger {
  monitor_id: string;
  version: string;
  operator: "<" | "<=" | ">" | ">=";
  threshold: number;
  interval_seconds: number;
}
export interface MonitorCheck {
  checked_at: string;
  matched: boolean;
  observation?: Observation;
  error?: string;
  next_check_at: string;
}
export type TriggerForm = Omit<MonitorTrigger, "threshold" | "interval_seconds"> & { threshold: string; interval_seconds: string };

export function MonitorCondition({ items, value, onChange }: {
  items: Monitor[];
  value?: TriggerForm;
  onChange: (value?: TriggerForm) => void;
}) {
  const selected = items.find((item) => item.id === value?.monitor_id && item.version === value.version);
  const selection = value ? `${value.monitor_id}:${value.version}` : "";
  return <details className="monitor-condition" open={!!value}>
    <summary>队列触发条件{selected ? ` · ${selected.name}` : ""}</summary>
    <label>监控服务<select value={selection} onChange={(event) => {
      const item = items.find((item) => `${item.id}:${item.version}` === event.target.value);
      onChange(item ? { monitor_id: item.id, version: item.version, operator: "<", threshold: "", interval_seconds: "60" } : undefined);
    }}>
      <option value="">入队后直接执行</option>
      {value && !selected && <option value={selection} disabled>服务已变更或停用，请重新选择</option>}
      {items.map((item) => <option key={item.id} value={`${item.id}:${item.version}`}>{item.name} · {item.field}</option>)}
    </select></label>
    {value && <div className="monitor-rule">
      <label>比较方式<select value={value.operator} onChange={(event) => onChange({ ...value, operator: event.target.value as MonitorTrigger["operator"] })}>
        <option value="<">低于</option><option value="<=">不高于</option>
        <option value=">">高于</option><option value=">=">不低于</option>
      </select></label>
      <label>触发阈值<input type="number" step="any" value={value.threshold} onChange={(event) => onChange({ ...value, threshold: event.target.value })} /></label>
      <label>检查间隔（秒）<input type="number" min="5" max="86400" step="1" value={value.interval_seconds} onChange={(event) => onChange({ ...value, interval_seconds: event.target.value })} /></label>
    </div>}
    <small>加入队列后按间隔检查，首次满足条件时执行一次。</small>
  </details>;
}

export function MonitorStatus({ rule, check }: { rule: MonitorTrigger; check?: MonitorCheck }) {
  return <div className="monitor-status">
    <b>{check?.matched ? "已触发" : check?.error ? "监控读取失败" : "等待触发"} · {rule.operator} {rule.threshold}</b>
    {check?.observation && <ObservationText sample={check.observation} />}
    {check?.error && <span>{check.error}</span>}
    {check && !check.matched && <small>下次检查 {new Date(check.next_check_at).toLocaleString()}</small>}
  </div>;
}

export function useMonitors() {
  const [items, setItems] = useState<Monitor[]>([]);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    fetch("/api/monitors", { signal: request.signal }).then(async (response) => {
      if (!response.ok) throw new Error();
      const data = await response.json();
      setItems(data.items);
      setError("");
    }).catch(() => { if (!request.signal.aborted) setError("监控清单读取失败"); });
    return () => request.abort();
  }, [revision]);
  return { items, error, refresh: () => setRevision((value) => value + 1) };
}

export function ObservationText({ sample }: { sample: Observation }) {
  if (sample.value === undefined) return <span>{sample.name} · {queries[sample.field]} {sample.at || ""} · {new Date(sample.observed_at).toLocaleString()}</span>;
  return <span>{sample.name} · {sample.field} = <b>{sample.value}</b> · {new Date(sample.observed_at).toLocaleString()}</span>;
}

const queries: Record<string, string> = {
  health: "服务健康", tasks: "任务列表", hourly_report: "小时报表", night_report: "夜间报表", daily_report: "日报",
};

export function ReportSelector({ query, at, change, disabled }: {
  query: string; at: string; change: (query: string, at: string) => void; disabled: boolean;
}) {
  return <div className="monitor-query">
    <label>查询接口<select disabled={disabled} value={query} onChange={(event) => change(event.target.value, "")}>
      {Object.entries(queries).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>
    {query.endsWith("_report") && <label>时段（留空查最近）<input type="datetime-local" disabled={disabled}
      value={at.replace(" ", "T")} onChange={(event) => change(query, event.target.value.replace("T", " "))} /></label>}
  </div>;
}

export function MonitorEditor({ item, close, saved, asNew = false }: {
  item?: Monitor; close: () => void; saved?: () => void; asNew?: boolean;
}) {
  const [usage, setUsage] = useState(item?.kind === "usage");
  const [key, setKey] = useState("");
  const [reuse, setReuse] = useState(false);
  const [paths, setPaths] = useState(item?.route_paths || {});
  const [config, setConfig] = useState({ name: asNew ? "" : item?.name || "", url: item?.url || "", field: item?.field || "", token_env: item?.token_env || "", notes: item?.notes || "" });
  const [sample, setSample] = useState<Observation>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const change = (event: React.FormEvent<HTMLDivElement>) => {
    const field = event.target as HTMLInputElement;
    if (field.name === "reuse_credentials") setReuse(field.checked);
    else if (field.name === "api_key") setKey(field.value);
    else setConfig({ ...config, [field.name]: field.value });
    setSample(undefined);
    setError("");
  };
  const submit = async (preview: boolean) => {
    setBusy(true);
    setError("");
    setSample(undefined);
    const query = item ? "?" + new URLSearchParams({
      monitor_id: item.id, version: item.version, as_new: String(asNew),
      reuse_credentials: String(asNew && reuse && item.url === config.url),
    }) : "";
    try {
      const response = await fetch(preview ? "/api/monitors/preview" : "/api/monitors" + query, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(usage ? {
          name: config.name, url: config.url, notes: config.notes, kind: "usage", api_key: key.trim() || undefined,
          route_paths: Object.fromEntries(Object.entries(paths).filter(([, path]) => path.trim())),
        } : config),
      });
      const data = await response.json();
      if (!response.ok) {
        const detail = typeof data.detail === "string" ? data.detail : data.detail?.[0]?.msg;
        throw new Error(detail?.replace(/^Value error, /, "") || "请检查服务地址、接口路径和令牌变量名");
      }
      if (preview) setSample(data);
      else (saved || close)();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "服务读取失败");
    } finally {
      setBusy(false);
    }
  };
  const ready = config.name.trim() && config.url.trim() && (usage || config.field.trim());
  return <CapabilityDialog title={asNew ? "另存配置" : item ? "编辑能力" : "接入监控服务"} sourceName={asNew ? item?.name : undefined} busy={busy} close={close} actions={<>
    {!usage && <button className="btn" disabled={busy || !ready} onClick={() => void submit(true)}>试读指标</button>}
    <button className="btn primary" disabled={busy || !ready} onClick={() => void submit(false)}>
      {busy ? "处理中…" : asNew ? "保存新配置" : usage ? "保存配置" : "验证并发布"}
    </button>
  </>}>
    {!item && <label><span>服务类型</span><select disabled={busy} value={usage ? "usage" : "metric"} onChange={event => {
      const report = event.target.value === "usage";
      setUsage(report);
      setConfig({ name: report ? "调用量监控" : "", url: "", field: "", token_env: "", notes: "" });
      setKey("");
      setError("");
      setSample(undefined);
    }}><option value="metric">单项数值监控</option><option value="usage">调用量监控 · 任务与报表</option></select></label>}
    <div onChange={change}>
      <CapabilityFields key={String(usage)} disabled={busy} fields={[
        { ...nameField, value: config.name, wide: true },
        { name: "url", label: usage ? "服务地址（含公共路径）" : "JSON 接口地址", value: config.url,
          wide: true, required: true, placeholder: usage ? "http://127.0.0.1:8080/api/v1" : "http://127.0.0.1:8000/metrics",
          hint: usage ? "可填写域名、端口及任意公共路径。各接口路径在下方单独设置。" : "HTTP 支持本机和内网 IP，其他地址使用 HTTPS。" },
        ...(usage ? [{
          name: "api_key", type: "password" as const, label: "API Key（X-API-Key）", wide: true,
          placeholder: !asNew && item?.has_key && item.url === config.url ? "已配置，留空保留原 Key" : "健康检查无需 Key",
          hint: "保存后在监控服务中选择接口试读。更换地址时请重新填写 Key。",
        }] : [
          { name: "field", label: "数值字段路径", value: config.field, placeholder: "metrics.accuracy", required: true },
          { name: "token_env", label: "Bearer 令牌环境变量（可选）", value: config.token_env, placeholder: "VISPRAXIS_MONITOR_TOKEN" },
        ]),
        ...(asNew && item?.has_key && item.url === config.url && !key ? [{
          name: "reuse_credentials", label: "沿用原服务的 API Key", type: "checkbox" as const, value: reuse, wide: true,
        }] : []),
        { ...notesField, value: config.notes, placeholder: "说明业务范围、指标口径、时区或异常判断依据。" },
      ]} />
    </div>
    {usage && <details className="monitor-routes">
      <summary>接口路由设置</summary>
      <small>可填写相对路径和固定参数，例如 report?task=hourly。留空恢复默认路径，报表时间由试读或 Chat 传入。</small>
      <CapabilityFields disabled={busy} fields={Object.entries(queries).map(([query, label]) => ({
        name: query, label, value: paths[query] || "", maxLength: 512,
        placeholder: query.endsWith("_report") ? "reports/" + query : query,
        onChange: value => { setPaths(previous => ({ ...previous, [query]: value })); setError(""); },
      }))} />
    </details>}
    {item && !asNew && !usage && <small>保存后将生成新版本，已绑定旧版本的任务需重新选择服务。</small>}
    {error && <p role="alert">{error}</p>}
    {sample && <div role="status"><ObservationText sample={sample} /></div>}
  </CapabilityDialog>;
}

export function MonitorCenter() {
  const { items, error, refresh } = useMonitors();
  const [editing, setEditing] = useState<Monitor | null>();
  const [asNew, setAsNew] = useState(false);
  const [samples, setSamples] = useState<Record<string, Observation>>({});
  const [queriesById, setQueriesById] = useState<Record<string, { query: string; at: string }>>({});
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState("");
  const action = async (item: Monitor, read: boolean) => {
    setBusy(item.id);
    setProblem("");
    try {
      const options = queriesById[item.id] || { query: "health", at: "" };
      const params = new URLSearchParams({ query: options.query });
      if (options.at) params.set("at", options.at);
      const suffix = item.kind === "usage" ? "?" + params : "";
      const response = await fetch(read ? `/api/monitors/${item.id}/read${suffix}` : `/api/capabilities/${item.id}`, read
        ? { method: "POST" } : { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: item.status === "published" ? "disabled" : "published" }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || "操作失败");
      if (read) setSamples((previous) => ({ ...previous, [item.id]: data }));
      else refresh();
    } catch (reason) {
      setProblem(reason instanceof Error ? reason.message : "服务读取失败");
    } finally {
      setBusy("");
    }
  };
  return <div className="stack">
    <section className="capability-intro">
      <div><h2>监控服务</h2><p>在 Chat 发送前选择服务，或在任务卡设置数值触发条件。</p></div>
      <button className="btn primary" onClick={() => setEditing(null)}><Plus size={15} />接入监控服务</button>
    </section>
    {(error || problem) && <p role="alert">{error || problem}</p>}
    <div className="capability-grid monitor-grid">
    {items.map(item => <CapabilityCard key={item.id}
      item={{ ...item, type: "服务", runtime: "HTTP JSON", invocation: "GET", categories: ["监控服务"],
        summary: item.kind === "usage" ? "查询服务健康、任务列表和小时、夜间、日报" : `读取 ${item.field} 的实时数值` }}
      service={{ kind: "monitor", connection: item.url }} pending={!item.url} notes={item.notes}
      edit={() => { setAsNew(false); setEditing(item); }}
      duplicate={() => { setAsNew(true); setEditing(item); }}
      actions={<>
        <button disabled={!!busy || !item.url || item.status !== "published"} onClick={() => void action(item, true)}>{busy === item.id ? "处理中…" : item.kind === "usage" ? "试读接口" : "读取当前值"}</button>
        <button disabled={!!busy} onClick={() => void action(item, false)}>{item.status === "published" ? "停用" : "启用"}</button>
      </>}>
      {item.kind === "usage" && <small>{item.has_key ? "已配置 Key" : "待填写 Key"}</small>}
      {item.routes && <details className="monitor-routes">
        <summary>接口说明及 Agent 调用方式</summary>
        {item.routes.map((route) => <div key={route.path}>
          <code>GET {route.path} · {route.auth}</code>
          <span>{route.purpose}{route.parameters && ` · ${route.parameters}`}</span>
        </div>)}
        <code>{item.agent_read}</code>
        <small>{item.kind === "usage" ? "用接口名称替换 <query>，例如 tasks 或 hourly_report。报表可追加 &at=指定时间。" : ""}平台负责鉴权。</small>
      </details>}
      {item.kind === "usage" && <ReportSelector query={queriesById[item.id]?.query || "health"} at={queriesById[item.id]?.at || ""}
        disabled={!!busy} change={(query, at) => {
          setQueriesById((previous) => ({ ...previous, [item.id]: { query, at } }));
          setProblem("");
          setSamples((previous) => { const next = { ...previous }; delete next[item.id]; return next; });
        }} />}
      {samples[item.id]?.version === item.version && <ObservationText sample={samples[item.id]} />}
      {item.kind === "usage" && samples[item.id]?.version === item.version && <pre>{JSON.stringify(samples[item.id].data, null, 2)}</pre>}
    </CapabilityCard>)}
    </div>
    {editing !== undefined && <MonitorEditor asNew={asNew && !!editing} item={editing || undefined} close={() => { setEditing(undefined); refresh(); }} />}
  </div>;
}
