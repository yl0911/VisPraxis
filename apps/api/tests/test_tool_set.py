import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app import capability_service


def test_script_cli_guide_is_static_and_available_to_chat(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app import main
    from app.execution_service import ExecutionStore

    monkeypatch.setattr(capability_service, "_data_path", tmp_path / "capabilities.json")
    script = tmp_path / "report.py"
    script.write_text(
        'import argparse\nraise RuntimeError("do not run")\n'
        'parser = argparse.ArgumentParser()\n'
        'parser.add_argument("--input", required=True)\n'
        'parser.add_argument("--limit", default=10)\n', encoding="utf8",
    )
    client = TestClient(main.app)
    source = {"source_type": "local", "location": str(script)}
    analysis = client.post("/api/capabilities/analyze", json=source).json()["analysis"]
    candidate = analysis["capabilities"][0]
    assert candidate["cli"]["command"] == 'python "report.py" --input <值>'
    assert candidate["parameters"] == ["--input · 必填", "--limit · 可选 · 默认 10"]
    saved = client.post("/api/capabilities/import", json={**source, **analysis}).json()["created"][0]
    url = "/api/capabilities/" + saved["id"]
    assert client.get(url + "/cli").status_code == 404
    cli = {**saved["cli"], "effects": "写报告", "success": "报告存在"}
    assert client.patch(url, json={"cli": cli, "status": "published"}).status_code == 200
    assert client.get(url + "/cli").json()["missing"] == []
    store = ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    project = store.create_project(str(tmp_path))
    task = store.create("检查脚本", "claude", project_id=project["id"])
    monkeypatch.setattr(main, "execution_store", store)
    prompts = []
    monkeypatch.setattr(store, "converse", lambda *args, **kwargs: (prompts.append(args[2]) or "已读取", True))
    client.post("/api/chat/claude", json={"message": "说明 report 的用途", "execution_id": task["id"], "project_id": project["id"]})
    assert "报告存在" in prompts[0] and "--input" in prompts[0]
    assert client.post("/api/capabilities/cli/suggest", json={"workdir": str(tmp_path), "entry": "../outside.py"}).status_code == 422


def test_capability_search_normalizes_terms_and_filters_purpose(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app import main

    catalog = tmp_path / "capabilities.json"
    catalog.write_text(json.dumps({"capabilities": [
        {"id": "best", "name": "XML 格式转换", "status": "published", "type": "脚本",
         "runtime": "Python", "categories": ["格式转换", "标注"]},
        {"id": "alternate", "name": "通用编辑器", "status": "published", "type": "工具",
         "runtime": "Python", "outputs": ["XML"], "purpose_tags": ["标注与校验"]},
        {"id": "old", "name": "XML 编辑器", "status": "disabled", "type": "工具", "runtime": "Python"},
    ], "tool_set": ["best"]}, ensure_ascii=False), encoding="utf-8")
    monkeypatch.setattr(capability_service, "_data_path", catalog)
    client = TestClient(main.app)
    query = {"q": "  Ｐｙｔｈｏｎ　XML  "}
    result = client.get("/api/capabilities/search", params={**query, "limit": 1}).json()
    assert result["total"] == 2 and [item["id"] for item in result["items"]] == ["best"]
    assert result["type_counts"] == {"脚本": 1, "工具": 1}
    assert "运行与入口" in result["items"][0]["matched_fields"]
    result = client.get("/api/capabilities/search", params={**query, "offset": 1}).json()
    assert [item["id"] for item in result["items"]] == ["alternate"]
    result = client.get("/api/capabilities/search", params={**query, "purpose": "数据整理与转换"}).json()
    assert [item["id"] for item in result["items"]] == ["best"]
    result = client.get("/api/capabilities/search", params={**query, "exclude_tool_set": True}).json()
    assert [item["id"] for item in result["items"]] == ["alternate"]
    assert client.get("/api/capabilities/search", params={**query, "status": "disabled"}).json()["total"] == 1
    assert client.patch("/api/capabilities/alternate", json={"purpose_tags": ["无效用途"]}).status_code == 422
    updated = client.patch("/api/capabilities/alternate", json={"purpose_tags": ["评估与回归"]})
    assert updated.status_code == 200
    assert client.get("/api/capabilities/search", params={"purpose": "评估与回归"}).json()["total"] == 1


class ToolSetTest(unittest.TestCase):
    def test_adds_only_published_capabilities_and_removes_only_references(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / "capabilities.json"
            store.write_text(json.dumps({
                "capabilities": [
                    {"id": "cap-published", "name": "Published", "status": "published"},
                    {"id": "cap-draft", "name": "Draft", "status": "draft"},
                ],
                "tool_set": [],
            }), encoding="utf-8")

            with patch.object(capability_service, "_data_path", store):
                added = capability_service.add_tool_set_capabilities(["cap-published", "cap-published"])
                self.assertEqual(added["added_count"], 1)
                self.assertEqual([item["id"] for item in capability_service.list_tool_set()], ["cap-published"])

                with self.assertRaises(ValueError):
                    capability_service.add_tool_set_capabilities(["cap-draft"])

                removed = capability_service.remove_tool_set_capabilities(["cap-published"])
                self.assertEqual(removed["removed_count"], 1)
                self.assertEqual(capability_service.list_tool_set(), [])

            persisted = json.loads(store.read_text(encoding="utf-8"))
            self.assertEqual(len(persisted["capabilities"]), 2)
            self.assertEqual(persisted["capabilities"][0]["status"], "published")
            self.assertEqual(persisted["tool_set"], [])

    def test_deleting_capability_removes_tool_set_reference(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / "capabilities.json"
            store.write_text(json.dumps({
                "capabilities": [{"id": "cap-one", "name": "One", "status": "published"}],
                "tool_set": ["cap-one"],
            }), encoding="utf-8")

            with patch.object(capability_service, "_data_path", store):
                self.assertTrue(capability_service.delete_capability("cap-one"))
                self.assertEqual(capability_service.list_tool_set(), [])

            persisted = json.loads(store.read_text(encoding="utf-8"))
            self.assertEqual(persisted["capabilities"][0]["status"], "deleted")
            self.assertEqual(persisted["tool_set"], [])

    def test_batch_status_update_is_atomic(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / "capabilities.json"
            capabilities = [
                {"id": f"cap-{index}", "name": f"Capability {index}", "status": "draft"}
                for index in range(10)
            ]
            store.write_text(json.dumps({"capabilities": capabilities, "tool_set": []}), encoding="utf-8")

            with patch.object(capability_service, "_data_path", store):
                result = capability_service.update_capability_status_batch(
                    [item["id"] for item in capabilities], "published"
                )

            self.assertEqual(result["updated_count"], 10)
            persisted = json.loads(store.read_text(encoding="utf-8"))
            self.assertEqual(sum(item["status"] == "published" for item in persisted["capabilities"]), 10)


if __name__ == "__main__":
    unittest.main()
