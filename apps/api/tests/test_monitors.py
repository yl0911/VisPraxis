import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import capability_service, main, monitor_service
from app.execution_service import ExecutionStore


@pytest.fixture
def monitored_project(tmp_path, monkeypatch):
    monkeypatch.setattr(capability_service, "_data_path", tmp_path / "capabilities.json")
    store = ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    monkeypatch.setattr(main, "execution_store", store)
    project = store.create_project(str(tmp_path))
    return store, project["id"]


def test_chat_refreshes_service_notes_and_routes_on_followup(monitored_project, monkeypatch):
    store, project_id = monitored_project
    task = store.create("查看日报", "codex", project_id=project_id)
    client = TestClient(main.app)
    config = {"kind": "usage", "name": "admin 通过率监控服务", "url": "http://localhost:8080",
              "route_paths": {"daily_report": "report?task=daily"}, "notes": "按业务日统计"}
    saved = client.post("/api/monitors", json=config).json()
    prompts = []
    monkeypatch.setattr(store, "converse", lambda *args, **kwargs: (prompts.append(args[2]) or "已读取", True))
    request = {"project_id": project_id, "execution_id": task["id"]}
    client.post("/api/chat/codex", json={**request, "message": "查看 admin 日报"})
    assert "report?task=daily" in prompts[0] and "按业务日统计" in prompts[0]
    params = {"monitor_id": saved["id"], "version": saved["version"]}
    notes = 'GET http://localhost:8080/report?task=daily -H "X-API-Key: test-private"\n报表按北京时间统计'
    updated = client.post("/api/monitors", params=params, json={**config, "notes": notes})
    assert updated.status_code == 200
    client.post("/api/chat/codex", json={**request, "message": "再看一次"})
    assert "报表按北京时间统计" in prompts[1] and "按业务日统计" not in prompts[1]
    assert "test-private" not in prompts[1] and config["url"] not in prompts[1]
    assert client.get("/api/monitors").json()["items"][0]["notes"] == notes
    assert client.post("/api/monitors", json={**config, "name": "另一组监控"}).status_code == 200
    assert not main.agent_cards.current_guides("查询 admin 日报", [])
    assert len(main.agent_cards.current_guides("查询 admin 通过率监控服务", [])) == 1


def test_monitor_read_and_chat_use_only_selected_metric(monitored_project, monkeypatch):
    store, project_id = monitored_project
    task = store.create("监控", "codex", project_id=project_id)
    values = iter([0.85, 0.86, 0.87])

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = json.dumps({"metrics": {"score": next(values)}, "private": "not-for-chat"}).encode()
            self.send_response(200)
            self.end_headers()
            self.wfile.write(body)

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            client = TestClient(main.app)
            config = {"name": "线上精度", "url": f"http://127.0.0.1:{server.server_port}/stats", "field": "metrics.score"}
            assert client.post("/api/monitors/preview", json=config).json()["value"] == 0.85
            assert client.get("/api/monitors").json()["items"] == []
            saved = client.post("/api/monitors", json=config).json()
            assert saved["value"] == 0.86
            assert client.get("/api/capabilities/search?group=dynamic").json()["total"] == 1
            calls = []
            def converse(*args, **kwargs):
                calls.append(args[2])
                store._save_session(Path(task["log_path"]).parent / "chat-native-codex.json",
                                    task["workspace"], "monitor-test", None)
                return "已读取", len(calls) > 1
            monkeypatch.setattr(store, "converse", converse)
            request = {"message": "当前精度", "execution_id": task["id"], "project_id": project_id}
            response = client.post("/api/chat/codex", json={**request, "monitor_id": saved["id"]})
            assert json.loads(response.content)["payload"]["observation"]["value"] == 0.87
            assert "0.87" in calls[0] and "not-for-chat" not in calls[0]
            client.post("/api/chat/codex", json=request)
            assert calls[1] == "当前精度"
            client.patch(f"/api/capabilities/{saved['id']}", json={"status": "disabled"})
            assert client.post(f"/api/monitors/{saved['id']}/read").status_code == 422
        finally:
            server.shutdown()
            worker.join()


def test_usage_service_keeps_key_out_of_chat_and_health(monitored_project, monkeypatch):
    pytest.importorskip("win32crypt")
    store, project_id = monitored_project
    task = store.create("监控", "codex", project_id=project_id)
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append((self.path, self.headers.get("X-API-Key")))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'[{"count": 43}]')

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            client = TestClient(main.app)
            config = {"name": "调用量监控", "kind": "usage", "url": f"http://127.0.0.1:{server.server_port}/api/v1",
                      "notes": "按业务日统计"}
            saved = client.post("/api/monitors", json=config).json()
            read = f"/api/monitors/{saved['id']}/read"
            assert client.post(read, params={"query": "tasks"}).status_code == 422
            key = "qm_test_secret"
            response = client.post("/api/monitors", params={"monitor_id": saved["id"], "version": saved["version"]},
                                   json={**config, "api_key": key})
            assert response.status_code == 200 and not requests
            monitor_version = response.json()["version"]
            assert key not in capability_service._data_path.read_text(encoding="utf-8")
            assert key not in client.get("/api/monitors").text
            description = main._published_capability_refs()[0]["monitor"]
            assert description["notes"] == config["notes"]
            assert description["agent_read"].endswith(read + "?query=<query>")
            assert description["queries"] == ["health", "tasks", "hourly_report", "night_report", "daily_report"]
            assert config["url"] not in client.get("/api/agent/capabilities").text
            assert "routes" not in description
            assert key not in json.dumps(description)
            for query in ("health", "tasks", "night_report", "daily_report"):
                assert client.post(read, params={"query": query}).status_code == 200
            calls = []
            monkeypatch.setattr(store, "converse", lambda *args, **kwargs: (calls.append(args[2]) or "已读取", True))
            response = client.post("/api/chat/codex", json={
                "message": "查询调用量", "execution_id": task["id"], "project_id": project_id,
                "monitor_id": saved["id"], "monitor_query": "hourly_report", "monitor_at": "2026-12-24 10:05",
            })
            assert "43" in calls[0] and key not in calls[0] and key not in response.text
            assert config["notes"] in calls[0]
            assert config["url"] not in calls[0]
            assert requests == [
                ("/api/v1/health", None), ("/api/v1/tasks", key),
                ("/api/v1/reports/night_report", key), ("/api/v1/reports/daily_report", key),
                ("/api/v1/reports/hourly_report?at=2026-12-24%2010%3A05", key),
            ]
            copy_params = {"monitor_id": saved["id"], "version": monitor_version,
                           "as_new": True, "reuse_credentials": True}
            copied = client.post("/api/monitors", params=copy_params, json={**config, "name": "第二组监控"}).json()
            assert copied["id"] != saved["id"]
            assert client.post(f"/api/monitors/{copied['id']}/read?query=tasks").status_code == 200
            assert requests[-1] == ("/api/v1/tasks", key)
            assert client.delete(f"/api/capabilities/{copied['id']}").status_code == 204
            assert client.post(read, params={"query": "tasks"}).status_code == 200
            params = {"monitor_id": saved["id"], "version": monitor_version}
            custom = {**config, "url": config["url"].replace("/api/v1", "/gateway/v2/"),
                      "route_paths": {"daily_report": "/metrics/day", "health": "ready"}}
            for invalid in ["https://example.org/test", "../other", "//another.host", "reports/day?at=1",
                            "report?task=daily&task=night", "report?task=hourly#fragment"]:
                assert client.post("/api/monitors", params=params, json={
                    **custom, "route_paths": {"daily_report": invalid},
                }).status_code == 422
            updated = client.post("/api/monitors", params=params, json={**custom, "api_key": key})
            assert updated.status_code == 200
            params["version"] = updated.json()["version"]
            assert client.post("/api/monitors", params=params, json={**custom, "notes": "新说明"}).status_code == 200
            routes = client.get("/api/monitors").json()["items"][0]["routes"]
            assert {r["query"]: r["path"] for r in routes}["daily_report"] == "/metrics/day"
            for query in ("health", "daily_report", "tasks"):
                assert client.post(read, params={"query": query}).status_code == 200
            assert requests[-3:] == [
                ("/gateway/v2/ready", None), ("/gateway/v2/metrics/day", key), ("/gateway/v2/tasks", key),
            ]
            params["version"] = client.get("/api/monitors").json()["items"][0]["version"]
            paths = {f"{task}_report": f"report?task={task}" for task in ("hourly", "night", "daily")}
            assert client.post("/api/monitors", params=params, json={**custom, "route_paths": paths}).status_code == 200
            assert client.post(read, params={"query": "night_report"}).status_code == 200
            for query, at in [("hourly_report", "2026-12-29 10:05"), ("daily_report", "2026-12-28 09:30")]:
                assert client.post(read, params={"query": query, "at": at}).status_code == 200
            assert requests[-3:] == [
                ("/gateway/v2/report?task=night", key),
                ("/gateway/v2/report?task=hourly&at=2026-12-29%2010%3A05", key),
                ("/gateway/v2/report?task=daily&at=2026-12-28%2009%3A30", key),
            ]
        finally:
            server.shutdown()
            worker.join()


def test_webhook_calls_only_configured_url_and_keeps_credentials_private(monitored_project, monkeypatch):
    pytest.importorskip("win32crypt")
    store, project_id = monitored_project
    task = store.create("日报", "codex", project_id=project_id)
    calls = []
    key = "qm_test_webhook"

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            calls.append((self.path, self.headers.get("X-API-Key")))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"count":42}')

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            client = TestClient(main.app)
            card = main.webhook_service.ensure_card()
            endpoint = f"/api/capabilities/{card['id']}/webhook"
            config = {"version": card["webhook"]["version"], "name": "日报服务",
                      "url": f"http://127.0.0.1:{server.server_port}/api/v1/reports/daily_report",
                      "notes": "查看日报"}
            assert client.put(endpoint, json=config).status_code == 422
            saved = client.put(endpoint, json={**config, "api_key": key})
            assert saved.status_code == 200 and key not in saved.text
            assert key not in capability_service._data_path.read_text(encoding="utf-8")
            assert client.put(endpoint, json=config).status_code == 409
            config["version"] = saved.json()["webhook"]["version"]
            assert client.put(endpoint, json={**config, "url": config["url"] + "/other"}).status_code == 422
            assert client.put(endpoint, json=config).status_code == 200
            guide = client.get("/api/agent/capabilities").json()[0]["webhook"]
            assert guide["agent_read"].endswith(endpoint + "/read")
            messages = []
            monkeypatch.setattr(store, "converse", lambda *args, **kwargs: (messages.append(args[2]) or "已读取", True))
            response = client.post("/api/chat/codex", json={
                "message": "查询日报服务", "execution_id": task["id"], "project_id": project_id,
            })
            assert response.status_code == 200 and config["notes"] in messages[0]
            assert guide["agent_read"] in messages[0]
            for text in (messages[0], json.dumps(guide), client.get("/api/task-context/options").text):
                assert key not in text and config["url"] not in text
            assert client.post(endpoint + "/read?path=other").status_code == 422
            assert client.post(endpoint + "/read", json={"url": "other"}).status_code == 422
            assert client.post(endpoint + "/read").json() == {"data": {"count": 42}}
            assert calls == [("/api/v1/reports/daily_report", key)]
            client.patch(f"/api/capabilities/{card['id']}", json={"status": "disabled"})
            assert client.post(endpoint + "/read").status_code == 409
            assert not main._published_capability_refs()
        finally:
            server.shutdown()
            worker.join()


def test_webhook_gateway_post(monitored_project):
    pytest.importorskip("win32crypt")
    calls = []
    replies = iter([(200, {"ok": True}), (200, {"ok": False}),
                    (202, {"id": "abc", "receipt": {"state": "queued", "token": "private"}}),
                    (200, {"result": "delivered", "echo": "test-gateway-key"}), (204, None),
                    (200, {"id": "abc", "type": "message.text", "channels": ["group1"]}),
                    (200, {"id": "abc", "type": "message.text", "channels": []}),
                    (200, {"id": "abc", "type": "message.text", "channels": ["group1"], "error": "failed"})])

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, self.headers.get("X-API-Key"), body))
            status, reply = next(replies)
            self.send_response(status)
            self.end_headers()
            if reply is not None:
                self.wfile.write(json.dumps(reply).encode())

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            client = TestClient(main.app)
            card = main.webhook_service.ensure_card()
            endpoint = f"/api/capabilities/{card['id']}/webhook"
            url = f"http://127.0.0.1:{server.server_port}/v1/messages"
            config = {"version": card["webhook"]["version"], "name": "飞书-Webhook", "url": url,
                      "notes": f"POST {url}", "mode": "get", "api_key": "test-gateway-key"}
            original = client.put(endpoint, json=config).json()
            config.update(version=original["webhook"]["version"], mode="gateway", api_key=None)
            saved = client.put(endpoint, json=config).json()
            assert saved["invocation"] == "POST" and saved["webhook"]["has_key"]
            guide = client.get("/api/agent/capabilities").json()[0]["webhook"]
            assert guide["agent_send"].endswith(endpoint + "/send")
            assert url not in str(guide) and "agent_read" not in guide
            assert client.post(endpoint + "/read").status_code == 409
            msg = {"title": "测试", "text": "图像摘要"}
            assert client.post(endpoint + "/send", json=msg).json()["sent"]
            assert calls == [("/v1/messages", "test-gateway-key", {"kind": "text", "title": "测试", "content": "图像摘要"})]
            assert client.post(endpoint + "/send", json=msg).status_code == 502
            queued = client.post(endpoint + "/send", json=msg)
            assert queued.status_code == 200 and queued.json()["sent"] is None
            assert queued.json()["gateway_http_status"] == 202
            assert queued.json()["gateway_response"]["receipt"]["state"] == "queued"
            assert "private" not in queued.text
            delivered = client.post(endpoint + "/send", json=msg)
            assert delivered.status_code == 200 and delivered.json()["gateway_response"]["result"] == "delivered"
            assert "test-gateway-key" not in delivered.text
            empty = client.post(endpoint + "/send", json=msg).json()
            assert empty["gateway_http_status"] == 204 and empty["gateway_response"] is None
            receipt = client.post(endpoint + "/send", json=msg).json()
            assert receipt["sent"] is True and receipt["gateway_response"]["channels"] == ["group1"]
            assert client.post(endpoint + "/send", json=msg).json()["sent"] is None
            assert client.post(endpoint + "/send", json=msg).status_code == 502
            assert len(calls) == 8
        finally:
            server.shutdown()
            worker.join()


def test_feishu_webhook_migrates_and_sends_signed_message(monitored_project, monkeypatch):
    import base64
    import hashlib
    import hmac

    pytest.importorskip("win32crypt")
    store, project_id = monitored_project
    task = store.create("图像摘要", "codex", project_id=project_id)
    service = main.webhook_service
    card = service.ensure_card()
    endpoint = f"/api/capabilities/{card['id']}/webhook"
    url = "https://open.feishu.cn/open-apis/bot/v2/hook/test-token"
    secret = "robot-signing-secret"
    data = capability_service._read_store()
    previous = data["capabilities"][0]
    previous.update(name="飞书-Webhook", source_location=url)
    previous["webhook"].update(has_key=True, notes="发送摘要")
    data["monitor_keys"] = {card["id"]: monitor_service.protect_key(service.SecretStr(secret), url)}
    capability_service._write_store(data)
    migrated = service.ensure_card()
    assert service.ensure_card() == migrated and migrated["id"] == card["id"]
    client = TestClient(main.app)
    guide = client.get("/api/agent/capabilities").json()[0]["webhook"]
    assert guide["agent_send"].endswith(endpoint + "/send") and "agent_read" not in guide
    messages = []
    monkeypatch.setattr(store, "converse", lambda *args, **kwargs: (messages.append(args[2]) or "已读取", True))
    response = client.post("/api/chat/codex", json={
        "message": "调用飞书webhook服务发送测试摘要", "execution_id": task["id"], "project_id": project_id,
    })
    assert response.status_code == 200 and guide["agent_send"] in messages[0]
    for text in (messages[0], client.get("/api/capabilities").text, capability_service._data_path.read_text("utf8")):
        assert "test-token" not in text and secret not in text
    calls = []
    monkeypatch.setattr(service.time, "time", lambda: 1767000000)
    monkeypatch.setattr(service, "request_json", lambda url, headers, **kw: calls.append((url, headers, kw["payload"])) or {"code": 0})
    assert client.post(endpoint + "/read").status_code == 409
    assert client.post(endpoint + "/send", json={"text": "测试", "url": "other"}).status_code == 422
    assert not calls
    result = client.post(endpoint + "/send", json={"title": "测试", "text": "10 组，180 张"})
    assert result.json() == {"sent": True, "msg_type": "interactive"}
    target, headers, payload = calls[0]
    assert target == url and "X-API-Key" not in headers
    assert payload["card"]["elements"][0]["content"] == "10 组，180 张"
    assert payload["timestamp"] == "1767000000"
    expected = hmac.new(f"1767000000\n{secret}".encode(), b"", hashlib.sha256)
    assert payload["sign"] == base64.b64encode(expected.digest()).decode()
    monkeypatch.setattr(service, "request_json", lambda *args, **kw: {"code": 19021})
    assert client.post(endpoint + "/send", json={"text": "测试"}).status_code == 502


def test_monitor_queue_waits_without_blocking_other_tasks(monitored_project, monkeypatch):
    store, project_id = monitored_project
    monkeypatch.setattr(monitor_service, "probe", lambda config: {"name": config.name, "field": config.field, "value": 1})
    config = monitor_service.MonitorConfig(name="精度", field="score", url="http://127.0.0.1/stats")
    monitor = monitor_service.save_monitor(config)
    rule = {"monitor_id": monitor["id"], "version": monitor["version"], "operator": "<", "threshold": 0.9, "interval_seconds": 5}
    workflow = {"steps": ["回归"], "acceptance": "通过", "handoff": "失败"}
    waiting = store.create("待触发", "codex", project_id=project_id, context={"workflow": {**workflow, "monitor_trigger": rule}})
    following = store.create("普通任务", "codex", project_id=project_id, context={"workflow": workflow})
    store.enqueue(waiting["id"])
    store.enqueue(following["id"])
    started = []
    monkeypatch.setattr(store, "start", lambda execution_id, expected_status: started.append(execution_id))
    store.dispatch_queued(read=lambda *_: {"value": 0.9})
    assert started == [following["id"]]
    assert not store.get(waiting["id"])["context"]["monitor_check"]["matched"]
    store.cancel(following["id"])
    store.dispatch_queued(read=lambda *_: {"value": 0.8})
    assert started == [following["id"]]
    with store._connect() as connection:
        connection.execute("UPDATE executions SET context_json=json_remove(context_json, '$.monitor_check') WHERE id=?", (waiting["id"],))
    store.dispatch_queued(read=lambda *_: {"value": 0.8})
    assert started == [following["id"], waiting["id"]]
    assert store.get(waiting["id"])["context"]["monitor_check"]["matched"]
    monitor_service.save_monitor(config, monitor["id"], monitor["version"])
    with pytest.raises(ValueError, match="配置已变更"):
        monitor_service.read_monitor(monitor["id"], monitor["version"])


def test_local_manifests_only_register_metadata(tmp_path):
    skill = tmp_path / "SKILL.md"
    skill.write_text("---\nname: review\ndescription: 检查代码\n---\n# Instructions", encoding="utf-8")
    mcp = tmp_path / "mcp.json"
    mcp.write_text(json.dumps({"mcpServers": {"local": {"command": "tool", "env": {"TOKEN": "secret"}}}}), encoding="utf-8")
    for kind, file, name in [("skill", skill, "review"), ("mcp", mcp, "local")]:
        request = capability_service.CapabilityAnalyzeRequest(location=str(file), source_type=kind)
        result = capability_service.analyze_capability_source(request)
        assert result["analysis"]["capabilities"][0]["name"] == name
        assert "secret" not in json.dumps(result)
