import { useState, type FormEvent } from "react";
import { CapabilityDialog, CapabilityFields, nameField, notesField } from "./CapabilityUI";

export type WebhookConfig = { version: string; has_key: boolean; notes: string; mode?: "feishu" | "gateway" | "get"; configured?: boolean };

export function WebhookEditor({ id, name, url, config, enabled, asNew, close, saved }: {
  id: string; name: string; url: string; config: WebhookConfig; enabled: boolean;
  asNew: boolean; close: () => void; saved: () => void;
}) {
  const [address, setAddress] = useState(url);
  const [dirty, setDirty] = useState(asNew);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const savedBot = !asNew && config.mode === "feishu" && config.configured;
  const feishu = address.trim() ? /^https:\/\/open\.feishu\.cn(?::443)?\/open-apis\/bot\/v2\/hook\//i.test(address.trim()) : savedBot;
  const [mode, setMode] = useState(config.mode === "gateway" ? "gateway" : "get");
  const sending = feishu || mode === "gateway";
  const needsKey = !feishu && (asNew || !config.has_key || address.trim() !== url);
  const reuseKey = !asNew && config.has_key && address.trim() === url;
  const [message, setMessage] = useState("");
  const [title, setTitle] = useState("");
  const endpoint = `/api/capabilities/${id}/webhook`;

  async function send(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const fields = event ? Object.fromEntries(new FormData(event.currentTarget)) : null;
    setBusy(true);
    setError("");
    setResult("");
    try {
      const response = await fetch(fields ? endpoint + (asNew ? "?as_new=true" : "") : endpoint + (sending ? "/send" : "/read"), {
        method: fields ? "PUT" : "POST",
        headers: fields || sending ? { "Content-Type": "application/json" } : undefined,
        body: fields ? JSON.stringify({ ...fields, version: config.version, api_key: fields.api_key || null,
          mode: feishu ? "feishu" : mode, clear_key: fields.clear_key === "on" }) : sending ? JSON.stringify({ text: message, title }) : undefined,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : data.detail?.message || "请检查服务地址和配置。");
      if (fields) saved();
      else if (feishu) setResult("飞书已确认发送成功。");
      else if (sending) {
        const channels = data.gateway_response?.channels;
        const target = Array.isArray(channels) && channels.length ? `，推送渠道 ${channels.join("、")}` : "";
        setResult(data.sent ? `网关已接收${target}。` : `网关已响应\n${JSON.stringify(data.gateway_response, null, 2) ?? ""}`);
      } else setResult(JSON.stringify(data.data, null, 2));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "请求失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  return <CapabilityDialog title={asNew ? "另存 Webhook 配置" : "编辑 Webhook"} sourceName={asNew ? name : undefined}
    busy={busy} close={close} actions={<>
      {!asNew && <button className="btn" disabled={busy || dirty || !enabled || (sending ? !message.trim() : !config.has_key)}
        onClick={() => void send()}>{feishu ? "发送到飞书群" : sending ? "通过网关发送" : "试读服务"}</button>}
      <button className="btn primary" form="webhook-config" disabled={busy || !dirty}>保存配置</button>
    </>}>
    <form id="webhook-config" autoComplete="off" onSubmit={send} onChange={() => {
      setDirty(true);
      setResult("");
      setError("");
    }}>
      <CapabilityFields disabled={busy} fields={[
        { ...nameField, wide: true, value: asNew ? "" : name },
        { name: "url", label: "完整 URL", wide: true, type: "password", required: !savedBot, maxLength: 1024, value: address,
          onChange: value => {
            setAddress(value);
            if (/\/v1\/messages\/?$/.test(value.trim())) setMode("gateway");
          }, placeholder: savedBot ? "已保存，留空沿用" : "填写完整服务地址或飞书机器人地址",
          hint: feishu ? "飞书机器人 · POST 发送消息" : "填写实际调用的完整地址。" },
        ...(!feishu ? [{ name: "mode", label: "调用方式", wide: true, value: mode, onChange: setMode,
          options: [{ label: "读取 JSON · GET", value: "get" }, { label: "消息网关 · POST", value: "gateway" }],
          hint: mode === "gateway" ? "平台使用 X-API-Key 鉴权，发送 kind、title 和 content。" : "读取服务响应，不提交消息正文。" }] : []),
        { name: "api_key", label: feishu ? "飞书签名密钥（可选）" : "X-API-Key", type: "password", wide: true, required: needsKey, maxLength: 512,
          placeholder: reuseKey ? "已保存，留空沿用" : feishu ? "开启签名校验时填写" : "填写 API Key",
          hint: "由当前 Windows 账户加密保存。更换地址时请重新填写所需密钥。" },
        ...(savedBot && feishu && config.has_key ? [{ name: "clear_key", label: "清除已保存的签名密钥", type: "checkbox" as const, wide: true }] : []),
        { ...notesField, value: config.notes, hint: "可填写用途、路由说明和回执判断依据，例如哪些字段表示接收成功或已送达。" },
      ]} />
    </form>
    {sending && !asNew && !dirty && <section className="capability-usage">
      <h3>发送消息</h3>
      <small>{feishu ? "消息会发到该机器人所在的群。填写标题发送 Markdown 卡片，留空发送纯文本。" : "消息会提交到配置的网关，标题和正文作为文本发送。"}</small>
      <CapabilityFields disabled={busy} fields={[
        { name: "title", label: "标题（可选）", wide: true, maxLength: 100, value: title, onChange: setTitle },
        { name: "text", label: "消息正文", type: "textarea", wide: true, maxLength: 20000, value: message, onChange: setMessage },
      ]} />
    </section>}
    {error && <p role="alert">{error}</p>}
    {result && <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{result}</pre>}
  </CapabilityDialog>;
}
