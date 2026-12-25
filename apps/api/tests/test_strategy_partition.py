import json

import pytest
from fastapi.testclient import TestClient

from app import main
from app.execution_service import ExecutionStore
from app.strategy_partition import inspect_partition


def test_partition_checks_source_independently_of_data_index(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    (project / "registry.py").write_text("pipelines = {}\npipelines['resize'] = resize\n", encoding="utf-8")
    (tmp_path / "outside.py").write_text("pipelines['outside'] = outside\n", encoding="utf-8")
    raw = json.dumps({
        "groups": [{
            "key": "pictures", "grouping_key": "pipeline", "rule": "Use the registry keys",
            "evidence": {"path": "registry.py", "line": 1, "excerpt": "pipelines = {}"},
            "children": [
                {"key": "resize", "evidence": {"path": "registry.py", "line": 2, "excerpt": "['resize']"}},
                {"key": "outside", "evidence": {"path": "../outside.py", "line": 1, "excerpt": "['outside']"}},
            ],
        }],
    })
    result = inspect_partition(raw, project, {"pictures": {"outside"}})
    assert result["groups"][0]["evidence"][0]["located"]
    resize, outside = result["groups"][0]["children"]
    assert resize["evidence"][0]["located"] and not resize["dataset_match"]
    assert not outside["evidence"][0]["located"] and outside["dataset_match"]

    duplicate = json.loads(raw)
    children = duplicate["groups"][0]["children"]
    children.append(children[0])
    with pytest.raises(ValueError, match="resize"):
        inspect_partition(json.dumps(duplicate), project, {})


def test_partition_candidate_can_be_saved_and_used_in_chat(tmp_path, monkeypatch):
    root = tmp_path / "project"
    root.mkdir()
    registry = root / "registry.py"
    registry.write_text("pipelines = {}\npipelines['resize'] = resize\n", encoding="utf-8")
    store = ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    project = store.create_project(str(root), "Fixture")
    messages = []
    reply = {
        "groups": [{
            "key": "pictures", "grouping_key": "pipeline", "rule": "Use registry keys",
            "evidence": [{"path": "registry.py", "line": 1, "excerpt": "pipelines = {}"}],
            "children": [{
                "key": "resize", "evidence": [{"path": "registry.py", "line": 2, "excerpt": "['resize']"}],
            }],
        }],
        "unresolved": ["Need to validate test coverage"],
    }

    def converse(*args, initial_reference=None, **kwargs):
        if initial_reference:
            messages.append(initial_reference())
            return "OK", False
        return json.dumps(reply), False

    monkeypatch.setattr(main, "execution_store", store)
    monkeypatch.setattr(store, "converse", converse)
    monkeypatch.setattr(main, "_published_capability_refs", lambda: [])
    monkeypatch.setattr(main, "_managed_storage_assets", lambda: (tmp_path, [], 0))
    monkeypatch.setattr(main, "storage_hierarchy", lambda: {"categories": [{
        "name": "pictures", "branches": [{"name": "resize", "count": 1, "versions": []}],
    }]})
    client = TestClient(main.app)
    path = f"/api/projects/{project['id']}/strategy-partition/preview"
    analysis = client.post(path, json={"scope": "registry.py"}).json()
    assert analysis["scope"] == "registry.py"
    assert not store.list_strategies(project["id"])
    group = analysis["groups"][0]
    child = group["children"][0]
    assert child["dataset_match"] and not child["registered"]

    def candidate_payload(name, item, parent=None):
        return {
            "project_id": project["id"], "name": name, "prompt": "Inspect registered variants",
            "strategy_kind": "child" if parent else "main", "parent_strategy_id": parent,
            "context": {
                "business_sources": {"grouping_key": group["grouping_key"], "grouping_rule": group["rule"], "source_files": ["registry.py"]},
                "partition_origin": {
                    "scope": analysis["scope"], "group_key": group["key"], "child_key": item["key"] if parent else None,
                    "evidence": item["evidence"], "unresolved": analysis["unresolved"],
                },
            },
        }

    group_payload = candidate_payload("Readable display name", group)
    saved = client.post("/api/strategies", json=group_payload)
    assert saved.status_code == 201
    duplicate = client.post("/api/strategies", json={**group_payload, "name": "Another display name"})
    assert duplicate.status_code == 422
    other = store.create_strategy(project["id"], "Unrelated", "Inspect")
    child_payload = candidate_payload("Resize audit", child, saved.json()["id"])
    wrong_parent = client.post("/api/strategies", json={**child_payload, "parent_strategy_id": other["id"]})
    assert wrong_parent.status_code == 422
    registry.write_text("pipelines = {}\n", encoding="utf-8")
    stale = client.post("/api/strategies", json=child_payload)
    assert stale.status_code == 422 and "证据已变化" in stale.json()["detail"]
    registry.write_text("pipelines = {}\npipelines['resize'] = resize\n", encoding="utf-8")
    saved_child = client.post("/api/strategies", json=child_payload)
    assert saved_child.status_code == 201
    updated_group = client.post(path, json={"scope": analysis["scope"]}).json()["groups"][0]
    assert updated_group["registered"] and updated_group["children"][0]["registered"]

    child_id = saved_child.json()["id"]
    context = client.get(f"/api/strategies/{child_id}/business-context").json()
    assert context["data"]["category"] == "pictures" and context["data"]["branch"] == "resize"
    assert context["data"]["matches"][0]["branch"] == "resize"
    execution = client.post(f"/api/strategies/{child_id}/instantiate").json()
    chat = client.post("/api/chat/codex", json={
        "project_id": project["id"], "execution_id": execution["id"], "message": "What is the current branch?",
    })
    assert json.loads(chat.text)["kind"] == "result"
    sent = json.loads(messages[0].strip().split("\n")[-1])
    assert sent["business_context"]["partition_origin"] == {
        "scope": "registry.py", "group_key": "pictures", "child_key": "resize",
        "evidence": [{"path": "registry.py", "line": 2, "excerpt": "['resize']"}],
        "unresolved": ["Need to validate test coverage"],
    }


def test_edit_and_fill_recover_deleted_child_and_add_new_key(tmp_path, monkeypatch):
    root = tmp_path / "project"
    root.mkdir()
    registry = root / "registry.py"
    (root / "notes.md").write_text("Background for Chat", encoding="utf-8")
    registry.write_text(
        "registry = {'kept': trim, 'deleted': upper}\n"
        "def select(operation):\n"
        "    if operation not in registry:\n"
        "        return None\n",
        encoding="utf-8",
    )
    store = ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    project = store.create_project(str(root), "Fixture")
    main_strategy = store.create_strategy(project["id"], "text", "Original", context={"resources": [{"id": "resource"}]})
    parent_id = main_strategy["id"]
    kept = store.create_strategy(project["id"], "kept", "User customized", parent_strategy_id=parent_id, strategy_kind="child")
    deleted = store.create_strategy(project["id"], "deleted", "Original child", parent_strategy_id=parent_id, strategy_kind="child")
    stale = store.create_strategy(project["id"], "old", "Historical plan", parent_strategy_id=parent_id, strategy_kind="child")
    store.delete_strategy(deleted["id"])
    monkeypatch.setattr(main, "execution_store", store)
    client = TestClient(main.app)

    edit = {
        "version": main_strategy["updated_at"], "name": "Text plans", "prompt": "New parent instructions",
        "executor_id": "codex", "permission_mode": "read_only",
        "business_sources": {"source_files": ["registry.py", "notes.md"], "grouping_key": "operation", "grouping_rule": "Use keys accepted by select"},
    }
    updated = client.put(f"/api/strategies/{parent_id}", json=edit)
    assert updated.status_code == 200 and updated.json()["id"] == parent_id
    assert updated.json()["context"]["solution_key"] == "text"
    assert updated.json()["context"]["resources"] == [{"id": "resource"}]
    assert updated.json()["context"]["reusable_prompt"] == edit["prompt"]
    assert client.put(f"/api/strategies/{parent_id}", json=edit).status_code == 422

    route = f"/api/strategies/{parent_id}/children"
    preview = client.get(f"{route}/preview").json()
    assert [item["key"] for item in preview["missing"]] == ["deleted"]
    assert preview["source_files"] == ["registry.py"]
    stale_fill = {"version": preview["version"], "revision": preview["revision"], "keys": ["deleted"]}
    registry.write_text(registry.read_text(encoding="utf-8") + "    if operation in ('new', 'kept'):\n        return True\n", encoding="utf-8")
    assert client.post(f"{route}/fill", json=stale_fill).status_code == 422
    preview = client.get(f"{route}/preview").json()
    assert preview["registered_count"] == 1
    assert [item["key"] for item in preview["missing"]] == ["deleted", "new"]
    assert preview["unlocated"] == [{"key": "old", "name": "old"}]
    assert preview["missing"][1]["evidence"][0]["line"] == 5
    fill = {"version": preview["version"], "revision": preview["revision"], "keys": ["new", "deleted", "new"]}
    result = client.post(f"{route}/fill", json=fill)
    assert result.status_code == 200
    added = result.json()["items"]
    assert [item["name"] for item in added] == ["new", "deleted"]
    assert all(item["parent_strategy_id"] == parent_id for item in added)
    assert all(item["context"]["partition_origin"]["group_key"] == "text" for item in added)
    assert store.get_strategy(kept["id"])["prompt"] == "User customized"
    assert store.get_strategy(stale["id"])["name"] == "old"
    assert client.post(f"{route}/fill", json=fill).json() == {"items": [], "skipped": ["new", "deleted"]}


def test_reference_partition_uses_saved_rule_with_new_source_evidence(tmp_path, monkeypatch):
    root = tmp_path / "project"
    root.mkdir()
    (root / "registry.py").write_text('register("format")\nregister("inspect")\n', encoding="utf-8")
    (root / "old.py").write_text('register("clean")\n', encoding="utf-8")
    store = ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    project = store.create_project(str(root), "Fixture")
    other_project = store.create_project(str(tmp_path), "Other project")
    foreign = store.create_strategy(other_project["id"], "Foreign", "Other project")
    reference = store.create_strategy(project["id"], "clean", "Prior execution instructions", context={
        "business_sources": {"grouping_key": "operation", "grouping_rule": "Use the registered names", "source_files": ["old.py"]},
    })
    calls = []

    def converse(executor, project_id, instructions, context, **kwargs):
        calls.append((executor, project_id, instructions, context))
        return json.dumps({"groups": [{
            "key": key, "grouping_key": "operation", "rule": "Use current registration",
            "evidence": {"path": "registry.py", "line": line, "excerpt": f'register("{key}")'},
        } for line, key in enumerate(("format", "inspect"), 1)]}), False

    monkeypatch.setattr(main, "execution_store", store)
    monkeypatch.setattr(store, "converse", converse)
    monkeypatch.setattr(main, "storage_hierarchy", lambda: {"categories": []})
    client = TestClient(main.app)
    path = f"/api/projects/{project['id']}/strategy-partition/preview"
    assert client.post(path, json={"scope": "format and inspect", "reference_strategy_id": foreign["id"]}).status_code == 422
    assert client.post(path, json={"reference_strategy_id": reference["id"]}).status_code == 422
    response = client.post(path, json={"scope": "format and inspect", "reference_strategy_id": reference["id"]})
    assert response.status_code == 200
    assert len(calls) == 1
    executor, workspace, instructions, context = calls[0]
    assert executor == "codex" and workspace == project["id"]
    assert "target's own source evidence" in instructions
    assert context == {
        "scope": "format and inspect",
        "reference_solution": {"group_key": "clean", "grouping_key": "operation", "grouping_rule": "Use the registered names"},
    }
    assert [group["key"] for group in response.json()["groups"]] == ["format", "inspect"]
    assert all(group["evidence"][0]["located"] and not group["registered"] for group in response.json()["groups"])
    assert [card["id"] for card in store.list_strategies(project["id"])] == [reference["id"]]
