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
            assert [route["path"] for route in description["routes"]] == [
                "/health", "/tasks", "/reports/hourly_report", "/reports/night_report", "/reports/daily_report",
            ]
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
        finally:
            server.shutdown()
            worker.join()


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
