import { CapabilityDialog, CapabilityFields, nameField, notesField } from "./CapabilityUI";
import { useEffect, useState, type FormEvent } from "react";

export type RedisImageConfig = {
  version: string;
  host: string;
  port: number;
  db: number;
  tls: boolean;
  key_template: string;
  notes?: string;
  newest_first: boolean;
  image_field: string;
  has_credentials: boolean;
};

type Preview = { images: string[]; skipped: number };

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
    const body = action !== "config" ? fields : {
      ...fields, version: saved.version, tls: form.has("tls"), clear_credentials: form.has("clear_credentials"),
    };
    setBusy(true);
    setError("");
    setMessage("");
    setPreview(null);
    try {
      const suffix = asNew ? "?as_new=true&reuse_credentials=" + form.has("reuse_credentials") : "";
      const response = await fetch(action === "config" ? endpoint + suffix : endpoint + "/" + action, {
        method: action === "config" ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.detail === "string" ? result.detail : "请检查连接参数和 question 格式。");
      if (action === "read") {
        setPreview(result);
      } else if (action === "import") {
        setMessage(`新增 ${result.created} 张，重复 ${result.duplicates} 张，跳过 ${result.skipped} 条。目录 ${result.directory}`);
      } else if (asNew) {
        onSaved();
      } else {
        setSaved(result.redis_images);
        setSavedName(result.name);
        setDirty(false);
        setMessage(result.redis_images.key_template ? "配置已保存，可以试读图像。" : "名称和备注已保存，请填写连接信息后试读。");
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "请求失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  const canRead = !busy && !dirty && !!saved.key_template && enabled;
  const byQuestion = saved.key_template.includes("{question}");
  return <CapabilityDialog title={asNew ? "另存配置" : "编辑能力"} sourceName={asNew ? name : undefined} busy={busy} close={close} actions={<>
    {!asNew && <button className="btn" form="redis-query" disabled={!canRead}>试读图像</button>}
    {!asNew && byQuestion && <button className="btn" form="redis-query" value="import" disabled={!canRead || !root}>保存到标准目录</button>}
    <button className="btn primary" form="redis-config" disabled={busy || !dirty}>{busy ? "处理中…" : asNew ? "保存新配置" : "保存配置"}</button>
  </>}>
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
          { name: "key_template", label: "Key 前缀", wide: true, value: saved.key_template.replace(/\{question\}$/, ""),
            placeholder: "xx:example_images:", hint: "前缀以冒号结尾，平台自动拼接 question。完整固定 Key 仅支持试读。" },
          { name: "newest_first", label: "最新图像位置", value: saved.newest_first, options: [
            { label: "队首（LPUSH）", value: "true" }, { label: "队尾（RPUSH）", value: "false" },
          ] },
          { name: "image_field", label: "JSON 图像字段", value: saved.image_field, placeholder: "可选，例如 image" },
          { ...notesField, value: saved.notes, hint: "Agent 按需取最新 10 张。试读只预览，保存时重新读取队列并按内容去重。" },
        ]} />
        <small>支持 PNG、JPEG、WebP 原始字节或 Base64。账密由当前 Windows 账户加密保存，修改连接地址后请重新填写。</small>
      </form>
      {!asNew && <section className="capability-usage">
        <h3>试读与保存</h3>
        <small>标准图像目录 {root || "请在数据中心配置本地存储"}\大类\question\版本</small>
        <form id="redis-query" onSubmit={event => submit(event, (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "import" ? "import" : "read")}>
          <CapabilityFields disabled={!canRead} fields={[
            ...(byQuestion ? [{ name: "question", label: "question", required: true }] : []),
            { name: "number", label: "张数", type: "number", min: 1, max: 30, value: 10, required: true },
            ...(byQuestion ? [{ name: "category", label: "大类", value: "redis", required: true },
              { name: "version", label: "版本", value: "latest", required: true }] : []),
          ]} />
        </form>
      </section>}
      {!enabled && <small>请先启用能力卡再试读。</small>}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {preview && <>
        <p role="status">{preview.images.length || preview.skipped ? `读取 ${preview.images.length} 张，跳过 ${preview.skipped} 条无法识别的记录` : "列表为空或 Key 不存在"}</p>
        <div className="redis-preview">{preview.images.map((src, index) => <img src={src} key={index} alt={`图像 ${index + 1}`} />)}</div>
      </>}
  </CapabilityDialog>;
}
