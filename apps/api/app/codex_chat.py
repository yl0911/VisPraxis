"""Translate Codex App Server notifications into the workbench's CLI events."""
import json
from subprocess import Popen
from typing import Iterator


def events(process: Popen, prompt: str, options: dict) -> Iterator[dict]:
    def send(method: str, params: dict, request_id: int | None = None):
        message = {"method": method, "params": params}
        if request_id is not None:
            message["id"] = request_id
        process.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
        process.stdin.flush()

    def request(request_id: int, method: str, params: dict) -> dict:
        send(method, params, request_id)
        for line in process.stdout:
            try:
                reply = json.loads(line)
            except ValueError:
                continue
            if reply.get("id") != request_id or "method" in reply:
                continue
            if "error" in reply:
                raise ValueError(f"Codex {method} 失败：{reply['error'].get('message', '')[:400]}")
            return reply["result"]
        raise ValueError(f"Codex 在 {method} 完成前断开连接")

    request(1, "initialize", {"clientInfo": {"name": "vispraxis", "version": "0.1.0"}})
    send("initialized", {})
    thread_id = options.get("thread_id")
    params = {"cwd": options["workspace"], "sandbox": options["sandbox"], "approvalPolicy": "never"}
    if options.get("model"):
        params["model"] = options["model"]
    if thread_id:
        params.update(threadId=thread_id, excludeTurns=True)
        reply = request(2, "thread/resume", params)
    else:
        reply = request(2, "thread/start", {**params, "ephemeral": False})
    thread = reply["thread"]
    if thread.get("ephemeral") or (thread_id and thread["id"] != thread_id):
        raise ValueError("Codex 未返回预期的持久会话")
    thread_id = thread["id"]
    yield {"type": "thread.started", "thread_id": thread_id}
    if not options.get("thread_id"):
        request(3, "thread/name/set", {"threadId": thread_id, "name": options["title"]})
    turn = {"threadId": thread_id, "input": [{"type": "text", "text": prompt}]}
    if options.get("effort"):
        turn["effort"] = options["effort"]
    send("turn/start", turn, 4)
    for line in process.stdout:
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if "error" in message:
            raise ValueError(f"Codex 执行失败：{message['error'].get('message', '')[:400]}")
        method, payload = message.get("method"), message.get("params", {})
        if "id" in message and method:
            # The workbench has no interactive approval dialog.
            process.stdin.write(json.dumps({"id": message["id"], "error": {"code": -32601, "message": "Unsupported request"}}) + "\n")
            process.stdin.flush()
            continue
        if payload.get("threadId", thread_id) != thread_id:
            continue
        if method == "turn/completed":
            result = payload["turn"]
            if result["status"] != "completed":
                detail = (result.get("error") or {}).get("message") or result["status"]
                yield {"type": "turn.failed", "message": detail}
                raise ValueError(f"Codex 本轮未完成：{detail}")
            yield {"type": "turn.completed"}
            break
        if method == "item/agentMessage/delta":
            yield {"type": "message.delta", "text": payload.get("delta", "")}
        elif method in ("item/started", "item/completed"):
            item = payload["item"]
            kind = {"agentMessage": "agent_message", "commandExecution": "command_execution",
                    "fileChange": "file_change"}.get(item["type"])
            if kind:
                yield {"type": method.replace("/", "."), "item": {
                    "type": kind, "text": item.get("text"), "command": item.get("command"),
                    "aggregated_output": item.get("aggregatedOutput"), "exit_code": item.get("exitCode"),
                    "changes": item.get("changes"),
                }}
        elif method == "turn/started":
            yield {"type": "turn.started"}
    else:
        raise ValueError("Codex 连接中断，未收到本轮完成事件")
