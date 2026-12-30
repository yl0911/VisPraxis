import { CapabilityDialog, CapabilityFields, nameField, notesField } from "./CapabilityUI";
import { useEffect, useState, type FormEvent } from "react";

export type RedisImageConfig = {
  version: string;
  host: string;
  port: number;
  db: number;
  tls: boolean;
  key_template: string;
  configured: boolean;
  by_question: boolean;
  notes?: string;
  newest_first: boolean;
  image_field: string;
  target_groups?: number;
  has_credentials: boolean;
};

type Preview = {
  images: string[];
  skipped: number;
  skipped_images: number;
  groups: { index: number; offset: number; count: number; fields: { field: string; count: number }[] }[];
};

export function RedisImageEditor({ id, name, config, enabled, close, saved: onSaved, asNew }: {
  name: string;
  id: string;
  config: RedisImageConfig;
  enabled: boolean;
  close: () => void;
  saved: () => void;
  asNew: boolean;
}) {
  const [saved, setSaved] = useState(config);
  const [savedName, setSavedName] = useState(asNew ? "" : name);
  const [dirty, setDirty] = useState(asNew);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [root, setRoot] = useState("");
  const [notes, setNotes] = useState(config.notes || "");
  const [mode, setMode] = useState(config.configured && !config.by_question ? "fixed" : "question");
  const reuseRoute = saved.configured && (mode === "question") === saved.by_question;
  const endpoint = `/api/capabilities/${id}/redis-images`;

  useEffect(() => {
    fetch("/api/storage").then(response => response.json()).then(storage => {
      if (storage.type === "local") setRoot(storage.endpoint);
    }).catch(() => setRoot(""));
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>, action: "config" | "read" | "import") {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const fields = Object.fromEntries(form);
    const body = action !== "config" ? { question: action === "read" && !saved.by_question ? undefined : fields.question, number: fields.number } : {
      ...fields, version: saved.version, tls: form.has("tls"), clear_credentials: form.has("clear_credentials"),
    };
    setBusy(true);
    setError("");
    setMessage("");
    setPreview(null);
    try {
      const suffix = asNew ? "?as_new=true&reuse_credentials=" + form.has("reuse_credentials") : "";
      const response = await fetch(action === "config" ? endpoint + suffix : endpoint + "/" + action + (action === "read" ? "?preview=true" : ""), {
        method: action === "config" ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "请检查连接参数和 question 格式。");
      if (action === "read") {
        setPreview(result);
      } else if (action === "import") {
        setMessage(`新增 ${result.created_groups} 组，写入 ${result.created} 张，复用 ${result.reused_images} 张，淘汰 ${result.evicted_groups} 组。当前保留 ${result.total_groups}/${result.target_groups} 组。今日目录 ${result.directory}`);
      } else if (asNew) {
        onSaved();
      } else {
        setSaved(result.redis_images);
        setSavedName(result.name);
        setDirty(false);
        setMessage(result.redis_images.configured ? "配置已保存，可以试读图像。" : "名称和备注已保存，请填写连接信息后试读。");
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "请求失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  const canRead = !busy && !dirty && saved.configured && enabled;
  const byQuestion = saved.by_question;
  return <CapabilityDialog title={asNew ? "另存配置" : "编辑能力"} sourceName={asNew ? name : undefined} busy={busy} close={close} actions={<>
    {!asNew && <button className="btn" form="redis-query" disabled={!canRead}>试读图像</button>}
    {!asNew && <button className="btn" form="redis-query" value="import" disabled={!canRead || !root}>保存本批到标准目录</button>}
    <button className="btn primary" form="redis-config" disabled={busy || !dirty}>{busy ? "处理中…" : asNew ? "保存新配置" : "保存配置"}</button>
  </>}>
      <section className="capability-usage redis-config-heading">
        <h3>服务配置</h3>
        <small>每条 List 元素或 Hash 记录算一组。Hash 按 updateTime 或 time 从新到旧读取。</small>
      </section>
      <form id="redis-config" key={saved.version} onSubmit={event => submit(event, "config")} onChange={() => {
        setDirty(true);
        setMessage("");
        setPreview(null);
        setError("");
      }} autoComplete="off">
        <CapabilityFields disabled={busy} fields={[
          { ...nameField, value: savedName, wide: true },
          { name: "host", label: "主机地址", value: saved.host, placeholder: "域名或 IPv4 地址", wide: true },
          { name: "port", label: "端口", type: "number", min: 1, max: 65535, required: true, value: saved.port },
          { name: "db", label: "数据库编号", type: "number", min: 0, max: 65535, required: true, value: saved.db },
          { name: "tls", label: "启用 TLS", type: "checkbox", value: saved.tls, wide: true },
          { name: "username", label: "用户名", placeholder: "默认用户可留空" },
          { name: "password", label: "密码", type: "password", placeholder: !asNew && saved.has_credentials ? "已保存，留空沿用" : "按需填写" },
          ...(saved.has_credentials ? [{ name: asNew ? "reuse_credentials" : "clear_credentials",
            label: asNew ? "沿用原账密（仅限相同连接）" : "清除原账密", type: "checkbox" as const, wide: true }] : []),
          { name: "read_mode", label: "读取模式", wide: true, value: mode, onChange: setMode,
            options: [{ label: "按题型读取", value: "question" }, { label: "固定 Key", value: "fixed" }],
            hint: mode === "question" ? "平台根据 question 选择队列。" : "始终读取同一队列，question 只用于命名存储目录。" },
          { name: "key_template", label: mode === "question" ? "Key 前缀" : "完整 Key", wide: true, type: "password",
            required: !reuseRoute, placeholder: reuseRoute ? "已保存，留空沿用" : "请填写当前模式的路由",
            hint: mode === "question" ? "填题型名称之前的部分，末尾冒号会自动补齐。切换模式或连接地址时请重新填写。" : "填写完整 Key。切换模式或连接地址时请重新填写。" },
          { name: "newest_first", label: "最新图像位置（仅 List）", value: saved.newest_first, options: [
            { label: "队首（LPUSH）", value: "true" }, { label: "队尾（RPUSH）", value: "false" },
          ] },
          { name: "image_field", label: "JSON 图像字段", value: saved.image_field, placeholder: "自动识别",
            hint: "默认识别单图和图像数组。自定义字段名可手动填写。" },
          { name: "target_groups", label: "标准数据保留上限（组）", type: "number", min: 1, max: 1000,
            required: true, value: saved.target_groups ?? 10, wide: true, hint: "每张卡按 question 跨日期保留最新组，默认 10 组。超过上限时整组替换最早的数据。" },
          { ...notesField, value: notes, onChange: setNotes,
            hint: "可以写明每条记录的字段含义、图像顺序和使用场景。另存时可单独修改。" },
        ]} />
        <button type="button" className="btn" disabled={busy} onClick={() => {
          const usage = mode === "question"
            ? "按题型读取最新图像，question 填完整题型标识。"
            : "固定 Key 读取最新图像，question 仅用于命名存储目录，不能筛选题型。";
          setNotes(usage + "number 默认 10 组，每组可含多张图。read 会保存到 redis/{question}/{年月日}/。请报告组数、图像数、跳过数和实际写入数。0 组表示本次未读到数据。");
          setDirty(true);
        }}>填入当前模式的调用备注</button>
        <button type="button" className="btn" disabled={busy} onClick={() => {
          setNotes("每条记录为一组。question 为题型名称，questionType 为类型，questionImages 为本组图像，exampleImages 为示例图像，answer 为原始标注，time 为记录时间。单图记录使用 image，label 为标签，updateTime 为更新时间。");
          setDirty(true);
        }}>填入字段说明示例</button>
        <small>按原始格式保存，支持 PNG、JPEG、WebP、GIF、BMP、TIFF。当天目录内相同 MD5 只存一份。</small>
        <small>账密由当前 Windows 账户加密保存，修改连接地址后请重新填写。</small>
      </form>
      {!asNew && <section className="capability-usage">
        <h3>本次调用参数</h3>
        <small>手动试读时在这里填写。Chat 调用时由 Agent 根据本轮任务传入，参数不会保存到能力卡。</small>
        <small>手动试读只预览。Agent 读图或手动保存时，仅读取一次并按组去重。</small>
        <small>标准图像目录 {root || "请在数据中心配置本地存储"}\redis\question\年月日</small>
        <form id="redis-query" onSubmit={event => submit(event, (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "import" ? "import" : "read")}>
          <CapabilityFields disabled={!canRead} fields={[
            { name: "question", label: byQuestion ? "question" : "存储目录 question", required: byQuestion,
              placeholder: byQuestion ? "仅填题型标识，无需前缀" : "采集时填写，试读可留空" },
            { name: "number", label: "每次读取组数（默认 10，最多 30）", type: "number", min: 1, max: 30, value: 10, required: true },
          ]} />
        </form>
      </section>}
      {!enabled && <small>请先启用能力卡再试读。</small>}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {preview && <>
        <p role="status">{preview.images.length || preview.skipped ? `读取 ${preview.groups.length} 组，共 ${preview.images.length} 张，跳过 ${preview.skipped} 组` : "没有数据或 Key 不存在"}
          {preview.skipped_images > 0 && `，${preview.skipped_images} 张无法识别`}
        </p>
        {preview.groups.map((group, index) => <details className="redis-group" key={group.index} open={index === 0}>
          <summary>第 {group.index + 1} 组 · {group.count} 张
            {group.fields.length > 1 && ` · ${group.fields.map(f => f.field + " " + f.count).join(" / ")}`}
          </summary>
          <div className="redis-preview">{preview.images.slice(group.offset, group.offset + group.count).map((src, i) =>
            <img src={src} key={i} alt={`第 ${group.index + 1} 组 · 图像 ${i + 1}`} loading="lazy" />)}</div>
        </details>)}
      </>}
  </CapabilityDialog>;
}
