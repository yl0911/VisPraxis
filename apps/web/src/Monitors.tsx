import { useEffect, useState } from "react";
import { Activity, Plus, X } from "lucide-react";

export interface Monitor {
  id: string;
  notes?: string;
  agent_read?: string;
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

export function MonitorEditor({ item, close }: { item?: Monitor; close: () => void }) {
  const [usage, setUsage] = useState(item?.kind === "usage");
  const [key, setKey] = useState("");
  const [config, setConfig] = useState({ name: item?.name || "", url: item?.url || "", field: item?.field || "", token_env: item?.token_env || "", notes: item?.notes || "" });
  const [sample, setSample] = useState<Observation>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const field = (key: keyof typeof config, label: string, placeholder: string) => <label>{label}
    <input value={config[key]} placeholder={placeholder} disabled={busy} onChange={(event) => {
      setConfig({ ...config, [key]: event.target.value });
      setSample(undefined);
      setError("");
    }} />
  </label>;
  const submit = async (preview: boolean) => {
    setBusy(true);
    setError("");
    setSample(undefined);
    const query = item ? "?" + new URLSearchParams({ monitor_id: item.id, version: item.version }) : "";
    try {
      const response = await fetch(preview ? "/api/monitors/preview" : "/api/monitors" + query, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(usage ? { name: config.name, url: config.url, notes: config.notes, kind: "usage", api_key: key.trim() || undefined } : config),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : "请检查服务地址、字段路径和令牌变量名");
      if (preview) setSample(data);
      else close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "服务读取失败");
    } finally {
      setBusy(false);
    }
  };
  const ready = config.name.trim() && config.url.trim() && (usage || config.field.trim());
  return <div className="import-backdrop" onMouseDown={() => { if (!busy) close(); }}>
    <section className="monitor-editor" role="dialog" aria-modal="true" aria-label="监控服务配置" onMouseDown={(event) => event.stopPropagation()}>
      <header><h2>{item ? "编辑监控服务" : "接入监控服务"}</h2><button disabled={busy} className="btn" aria-label="关闭" onClick={close}><X size={15} /></button></header>
      {!item && <label>服务类型<select disabled={busy} value={usage ? "usage" : "metric"} onChange={(event) => {
        const report = event.target.value === "usage";
        setUsage(report);
        setConfig({ name: report ? "调用量监控" : "", url: "", field: "", token_env: "", notes: "" });
        setKey("");
        setError("");
        setSample(undefined);
      }}><option value="metric">单项数值监控</option><option value="usage">调用量监控 · 任务与报表</option></select></label>}
      {field("name", "服务名称", "线上精度")}
      {usage ? <>
        {field("url", "服务地址（以 /api/v1 结尾）", "http://127.0.0.1:8080/api/v1")}
        <label>API Key（X-API-Key）<input type="password" autoComplete="new-password" disabled={busy}
          placeholder={item?.has_key && item.url === config.url ? "已配置，留空保留原 Key" : "健康检查无需 Key"}
          value={key} onChange={(event) => setKey(event.target.value)} /></label>
        <small>保存后在服务卡片选择接口试读。更换地址时请重新填写 Key。</small>
      </> : <>
      {field("url", "JSON 接口地址", "http://127.0.0.1:8000/metrics")}
      <small>使用 GET 读取 JSON。HTTP 支持本机和内网 IP，其他地址使用 HTTPS。</small>
      {field("field", "数值字段路径", "metrics.accuracy")}
      <small>例如返回 {JSON.stringify({ metrics: { accuracy: 0.92 } })}，填写 metrics.accuracy。</small>
      {field("token_env", "Bearer 令牌环境变量（可选）", "VISPRAXIS_MONITOR_TOKEN")}
      <small>只填写 API 服务进程中的变量名。Chat 仅接收指标名称、读数和采集时间。</small>
      {item && <p>保存后将生成新版本，已绑定旧版本的任务需重新选择服务。</p>}
      </>}
      <label>业务备注（供 Agent 参考）
        <textarea rows={3} maxLength={1000} disabled={busy} value={config.notes}
          placeholder="说明业务范围、指标口径、时区或异常判断依据。请勿填写凭据。"
          onChange={(event) => setConfig({ ...config, notes: event.target.value })} />
      </label>
      {error && <p role="alert">{error}</p>}
      {sample && <div role="status"><ObservationText sample={sample} /></div>}
      <footer>
        {!usage && <button className="btn" disabled={busy || !ready} onClick={() => void submit(true)}>{busy ? "读取中…" : "试读指标"}</button>}
        <button className="btn primary" disabled={busy || !ready} onClick={() => void submit(false)}>{usage ? "保存配置" : "验证并发布"}</button>
      </footer>
    </section>
  </div>;
}

export function MonitorCenter() {
  const { items, error, refresh } = useMonitors();
  const [editing, setEditing] = useState<Monitor | null>();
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
    {items.map((item) => <section key={item.id} className="monitor-card">
      <header><b><Activity size={15} />{item.name}</b><span>{item.status === "published" ? "已发布" : "已停用"}</span></header>
      <code>{item.url} · {item.kind === "usage" ? (item.has_key ? "已配置 Key" : "待填写 Key") : item.field}</code>
      {item.notes && <p className="monitor-notes">{item.notes}</p>}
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
      <footer>
        <button className="btn" disabled={!!busy || item.status !== "published"} onClick={() => void action(item, true)}>{busy === item.id ? "处理中…" : item.kind === "usage" ? "试读接口" : "读取当前值"}</button>
        <button className="btn" disabled={!!busy} onClick={() => setEditing(item)}>编辑配置</button>
        <button className="btn" disabled={!!busy} onClick={() => void action(item, false)}>{item.status === "published" ? "停用" : "启用"}</button>
      </footer>
    </section>)}
    {editing !== undefined && <MonitorEditor item={editing || undefined} close={() => { setEditing(undefined); refresh(); }} />}
  </div>;
}
