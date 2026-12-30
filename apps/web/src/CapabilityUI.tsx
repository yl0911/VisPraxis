import type { ReactNode } from "react";
import { Activity, Boxes, ChevronRight, Database, FileInput, Server, Settings, WandSparkles, Workflow, X } from "lucide-react";

export const capabilityTypeClass: Record<string, string> = { 模型: "model", 算法: "algorithm", 脚本: "script", 工具: "tool", 服务: "service" };
const icons: Record<string, typeof Server> = { 模型: WandSparkles, 算法: Boxes, 脚本: FileInput, 工具: Settings, 服务: Server };
const palette = [
  { background: "#e8f2eb", color: "#286b47", borderColor: "#cfe1d5" },
  { background: "#e9f0f8", color: "#38688f", borderColor: "#cedcea" },
  { background: "#fff1df", color: "#98601d", borderColor: "#eed8ba" },
  { background: "#f0eaf6", color: "#70528a", borderColor: "#ded0ea" },
  { background: "#f9e9ec", color: "#9a4e5e", borderColor: "#ebced5" },
  { background: "#e6f3f2", color: "#28716d", borderColor: "#c8e2df" },
];

export function categoryTagStyle(label: string) {
  let hash = 0;
  for (const character of label) hash = ((hash << 5) - hash + character.charCodeAt(0)) | 0;
  return palette[Math.abs(hash) % palette.length];
}

type CardInfo = {
  name: string;
  type: string;
  status: string;
  summary?: string;
  invocation?: string;
  runtime?: string;
  categories?: string[];
  purposes?: string[];
  matched_fields?: string[];
};

type ServiceInfo = {
  kind: "redis" | "monitor" | "webhook";
  readMode?: string;
  connection: string;
};

export function CapabilityCard({ item, notes, location, pending, edit, duplicate, remove, select, selected, filterPurpose, children, actions, service }: {
  item: CardInfo;
  notes?: string;
  location?: string;
  pending?: boolean;
  edit?: () => void;
  duplicate?: () => void;
  remove?: () => void;
  select?: () => void;
  selected?: boolean;
  filterPurpose?: (purpose: string) => void;
  children?: ReactNode;
  actions?: ReactNode;
  service?: ServiceInfo;
}) {
  const Icon = service?.kind === "redis" ? Database : service?.kind === "monitor" ? Activity : icons[item.type] || Workflow;
  const typeClass = capabilityTypeClass[item.type] || "other";
  const status = item.status !== "published" ? "已停用" : pending ? "待配置" : "已发布";
  const serviceKind = service?.kind === "redis" ? "数据服务" : service?.kind === "webhook" ? "Webhook" : "监控服务";
  return <article className={`capability-card type-${typeClass}${selected ? " selected" : ""}`} onClick={select}>
    <header>
      <i className={`cap-icon type-${typeClass}`}><Icon size={18} /></i>
      {service ? <div className="service-heading">
        <h3>{item.name}</h3>
        <small>{serviceKind} · {item.runtime}{service.readMode && " · " + service.readMode}</small>
      </div> : <span className={`cap-type-badge type-${typeClass}`}>{item.type}</span>}
      {remove && <button title="删除能力" onClick={remove}><X size={13} /></button>}
      {select && <label title="选择工具" onClick={event => event.stopPropagation()}>
        <input type="checkbox" checked={selected} onChange={select} />
      </label>}
    </header>
    {!service && <><h3>{item.name}</h3>
      <code>{item.invocation || "待配置调用方式"}{item.runtime && ` · ${item.runtime}`}</code></>}
    <p>{item.summary || "能力中心未填写说明"}</p>
    {service ? <>
      <dl className="service-facts">
        <div><dt>连接</dt><dd>{service.connection || "待填写服务地址"}</dd></div>
        {location && <div><dt>存储目录</dt><dd>{location}</dd></div>}
      </dl>
      <details className="service-details">
        <summary>调用说明{notes ? "与备注" : ""}</summary>
        <code>{item.invocation || "GET"}</code>
        {service.kind === "redis" && <small>每条记录为一组。{service.readMode === "固定 Key" ? "question 只用于存储目录。" : service.readMode ? "question 指定读取的题型。" : "请先选择读取模式。"}</small>}
        {notes && <small className="capability-runtime">{notes}</small>}
      </details>
    </> : <>
      {location && <small className="capability-runtime">{location}</small>}
      {notes && <small className="capability-runtime">{notes}</small>}
    </>}
    {!!item.matched_fields?.length && <small className="capability-runtime">匹配 · {item.matched_fields.join("、")}</small>}
    {!service && <div className="candidate-tags">{item.categories?.map(tag => <em key={tag} style={categoryTagStyle(tag)}>{tag}</em>)}</div>}
    {filterPurpose && !!item.purposes?.length && <div className="capability-purpose-tags">{item.purposes.map(tag =>
      <button type="button" key={tag} onClick={() => filterPurpose(tag)}>{tag}</button>
    )}</div>}
    {children}
    <footer>
      <span className={pending ? "pending" : item.status}>{status}</span>
      {actions}
      {duplicate && <button onClick={duplicate}>另存配置</button>}
      {edit && <button onClick={edit}>编辑配置 <ChevronRight size={13} /></button>}
    </footer>
  </article>;
}

export function CapabilityDialog({ title, busy, close, actions, children, sourceName }: {
  title: string;
  busy: boolean;
  close: () => void;
  actions: ReactNode;
  sourceName?: string;
  children: ReactNode;
}) {
  return <div className="import-backdrop" onMouseDown={() => { if (!busy) close(); }}>
    <section className="capability-editor" role="dialog" aria-modal="true" aria-label={title} onMouseDown={event => event.stopPropagation()}>
      <header>
        <h2>{title}</h2>
        <button disabled={busy} aria-label="关闭" onClick={close}><X size={16} /></button>
      </header>
      <div className="capability-editor-body">
        {sourceName && <small>基于「{sourceName}」另存独立配置。请填写新名称并调整参数，原任务继续使用原配置。</small>}
        {children}
      </div>
      <footer><button className="btn" disabled={busy} onClick={close}>关闭</button>{actions}</footer>
    </section>
  </div>;
}

export type CapabilityField = {
  name: string;
  label: string;
  type?: "number" | "password" | "checkbox" | "textarea";
  value?: string | number | boolean;
  placeholder?: string;
  required?: boolean;
  min?: number;
  max?: number;
  maxLength?: number;
  options?: { label: string; value: string }[];
  hint?: string;
  wide?: boolean;
  onChange?: (value: string) => void;
};

export const nameField = { name: "name", label: "能力名称", required: true, maxLength: 80 };
export const notesField = {
  name: "notes", label: "使用备注（供 Agent 参考）", type: "textarea", wide: true, maxLength: 1000,
  placeholder: "说明适用场景和调用条件。请勿在备注中填写账密或 Key 前缀。",
} as const;

export function CapabilityFields({ fields, disabled }: { fields: CapabilityField[]; disabled?: boolean }) {
  return <fieldset className="capability-editor-grid capability-fields" disabled={disabled}>
    {fields.map(({ name, label, value, type, options, hint, wide, onChange, ...props }) => {
      const text = String(value ?? "");
      const binding = onChange ? {
        value: text,
        onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onChange(event.target.value),
      } : { defaultValue: text };
      return <label key={name} className={wide ? "wide" : undefined}>
        {type === "checkbox" ? <span className="capability-check"><input type="checkbox" name={name} defaultChecked={Boolean(value)} />{label}</span> : <>
          <span>{label}</span>
          {options ? <select name={name} {...binding}>{options.map(option =>
            <option key={option.value} value={option.value}>{option.label}</option>
          )}</select> : type === "textarea" ? <textarea name={name} rows={3} {...binding} {...props} />
            : <input name={name} type={type || "text"} {...binding} autoComplete={type === "password" ? "new-password" : "off"} {...props} />}
        </>}
        {hint && <small>{hint}</small>}
      </label>;
    })}
  </fieldset>;
}
