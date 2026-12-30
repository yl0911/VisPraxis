from app import execution_service


def test_detect_executors_has_stable_cards(monkeypatch, tmp_path):
    monkeypatch.setattr(execution_service, "DSH_RUNTIME", tmp_path)
    monkeypatch.setattr(execution_service.shutil, "which", lambda command: f"C:/tools/{command}.exe" if command == "codex" else None)

    result = execution_service.detect_executors()

    assert [item["id"] for item in result] == ["codex", "claude", "dsh"]
    assert result[0]["available"] is True
    assert result[0]["executable"] == "C:/tools/codex.exe"
    assert result[1]["available"] is False
    assert result[1]["executable"] is None


def test_native_chat_only_attaches_solution_reference_on_first_turn(tmp_path, monkeypatch):
    import json
    import subprocess

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    project = store.create_project(str(tmp_path), "Project")
    task = store.create("Check project", "codex", project_id=project["id"])
    monkeypatch.setattr(execution_service.shutil, "which", lambda command: command)
    prompts = []

    def stream(command, workspace, prompt, session_file, emit, cancelled, executor_id, codex_thread=None):
        prompts.append(prompt)
        events = [
            {"type": "thread.started", "thread_id": "test-session"},
            {"type": "item.completed", "item": {"type": "agent_message", "text": "OK"}},
        ]
        return subprocess.CompletedProcess(command, 0, "\n".join(map(json.dumps, events)), "")

    monkeypatch.setattr(store, "_stream_cli_chat", stream)
    for message, expected_resume in (("Inspect the project", False), ("Continue", True)):
        result, resumed = store.converse(
            "codex", project["id"], message, {}, task["id"], emit=lambda _: None, native=True,
            initial_reference=lambda: "\n[solution reference]",
        )
        assert result == "OK"
        assert resumed is expected_resume
    assert prompts == ["Inspect the project\n[solution reference]", "Continue"]


def test_edited_chat_starts_new_session_and_resumes_only_that_session(tmp_path, monkeypatch):
    import json
    import subprocess
    from fastapi.testclient import TestClient
    from app import main

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    project = store.create_project(str(tmp_path), "Project")
    task = store.create("Original request", "codex", project_id=project["id"])
    monkeypatch.setattr(main, "execution_store", store)
    monkeypatch.setattr(main, "storage_hierarchy", lambda: {"categories": []})
    monkeypatch.setattr(main, "_published_capability_refs", lambda: [])
    monkeypatch.setattr(execution_service.shutil, "which", lambda command: command)
    requests = []

    def stream(command, workspace, prompt, session_file, emit, cancelled, executor_id, codex_thread=None):
        requests.append((codex_thread, prompt, session_file))
        events = [
            {"type": "thread.started", "thread_id": "replacement-thread" if len(requests) > 1 else "original-thread"},
            {"type": "item.completed", "item": {"type": "agent_message", "text": "OK"}},
        ]
        return subprocess.CompletedProcess(command, 0, "\n".join(map(json.dumps, events)), "")

    monkeypatch.setattr(store, "_stream_cli_chat", stream)
    client = TestClient(main.app)
    base = {"project_id": project["id"], "execution_id": task["id"]}
    branch = {"chat_branch_id": "a" * 32, "retained_history": "Kept user input and answer"}
    for payload, resumed in (
        ({**base, "message": "Obsolete message"}, False),
        ({**base, **branch, "message": "Corrected message"}, False),
        ({**base, "message": "Follow-up"}, True),
    ):
        response = client.post("/api/chat/codex", json=payload)
        assert response.status_code == 200
        assert json.loads(response.content)["payload"]["resumed"] is resumed

    original, replacement, followup = requests
    assert replacement[2] != original[2] and followup[2] == replacement[2]
    assert "Kept user input and answer" in replacement[1]
    assert "Obsolete message" not in replacement[1]
    assert replacement[0]["thread_id"] is None
    assert followup[0]["thread_id"] == "replacement-thread"
    assert "Kept user input and answer" not in followup[1]
    restored = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    state = restored.chat_state(task["id"])
    assert state["branchId"] == branch["chat_branch_id"]
    assert [turn["input"] for turn in state["turns"]] == ["Corrected message", "Follow-up"]
    assert {item["id"] for item in state["sessions"]} == {"replacement-thread", "original-thread"}


def test_codex_app_server_persists_thread_before_first_reply(tmp_path, monkeypatch):
    import json
    import sys
    import threading
    import pytest

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    session = tmp_path / "chat-native-codex.json"
    def interrupted(process, prompt, options):
        yield {"type": "thread.started", "thread_id": "native-thread"}
        raise ValueError("connection closed")
    monkeypatch.setattr(execution_service.codex_chat, "events", interrupted)
    with pytest.raises(ValueError, match="connection closed"):
        store._stream_cli_chat([sys.executable, "-c", "import time; time.sleep(5)"], str(tmp_path),
                               "Check", session, lambda _: None, threading.Event(), "codex", {"sandbox": "read-only"})
    assert json.loads(session.read_text(encoding="utf8"))["session_id"] == "native-thread"


def test_native_cli_switches_isolate_sessions_and_permissions(tmp_path, monkeypatch):
    import json
    import subprocess
    from fastapi.testclient import TestClient
    from app import main

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    project = store.create_project(str(tmp_path))
    task = store.create("Check project", "codex", project_id=project["id"])
    monkeypatch.setattr(main, "execution_store", store)
    monkeypatch.setattr(main, "storage_hierarchy", lambda: {"categories": []})
    monkeypatch.setattr(main, "_published_capability_refs", lambda: [])
    monkeypatch.setattr(execution_service.shutil, "which", lambda name: name)
    calls = []

    def stream(command, workspace, prompt, session_file, emit, cancelled, executor_id, codex_thread=None):
        calls.append((command, prompt))
        if executor_id == "claude":
            event = {"type": "result", "session_id": "cc-session", "result": "CC response", "subtype": "success"}
        else:
            event = {"type": "final", "sessionId": "dsh-session", "text": "DSH response", "reason": {"kind": "completed"}}
        return subprocess.CompletedProcess(command, 0, json.dumps(event), "")

    monkeypatch.setattr(store, "_stream_cli_chat", stream)
    client = TestClient(main.app)
    request = {"project_id": project["id"], "execution_id": task["id"], "message": "Inspect", "retained_history": "Previous work"}
    for cli, resumed in [("claude", False), ("dsh", False), ("claude", True), ("dsh", True)]:
        options = {"model": "sonnet", "reasoning_effort": "high"} if cli == "claude" else {}
        reply = client.post(f"/api/chat/{cli}", json={**request, **options, "permission_mode": "workspace_write" if resumed else "read_only"})
        payload = json.loads(reply.content)["payload"]
        assert payload["executor_id"] == cli and payload["resumed"] is resumed
        assert ("Previous work" in calls[-1][1]) == (len(calls) == 1)
        assert ("[VisPraxis 本地业务参考" in calls[-1][1]) is not resumed
        assert payload["handoff_count"] == int(len(calls) > 1)
    assert "plan" in calls[0][0] and "Read,Glob,Grep" in calls[0][0] and "sonnet" in calls[0][0] and "high" in calls[0][0]
    assert "read-only" in calls[1][0] and "headless" in calls[1][0]
    assert "acceptEdits" in calls[2][0] and "cc-session" in calls[2][0] and "--resume" in calls[2][0]
    assert "workspace-write" in calls[3][0] and "dsh-session" in calls[3][0] and "--session-id" in calls[3][0]
    assert all("Inspect" not in command for command, _ in calls)


def test_chat_handoff_after_switch_and_backend_restart(tmp_path, monkeypatch):
    import json
    import subprocess
    from fastapi.testclient import TestClient
    from app import main

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    project = store.create_project(str(tmp_path))
    task = store.create("Check project", "codex", project_id=project["id"])
    monkeypatch.setattr(main, "_published_capability_refs", lambda: [])
    monkeypatch.setattr(main, "storage_hierarchy", lambda: {"categories": []})
    monkeypatch.setattr(execution_service.shutil, "which", lambda name: name)
    prompts = []

    def stream(command, workspace, prompt, session_file, emit, cancelled, executor_id, codex_thread=None):
        prompts.append(prompt)
        if executor_id == "codex":
            events = [{"type": "thread.started", "thread_id": "codex-id"},
                      {"type": "item.completed", "item": {"type": "agent_message", "text": "codex-answer"}}]
        elif executor_id == "claude":
            events = [{"type": "result", "session_id": "cc-id", "result": "cc-answer", "subtype": "success"}]
        else:
            events = [{"type": "final", "sessionId": "dsh-id", "text": "dsh-answer", "reason": {"kind": "completed"}}]
        return subprocess.CompletedProcess(command, 0, "\n".join(map(json.dumps, events)), "")

    client = TestClient(main.app)
    for idx, cli in enumerate(["codex", "codex", "claude", "dsh", "codex", "codex", "claude", "dsh"]):
        if idx == 4:
            store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
        monkeypatch.setattr(main, "execution_store", store)
        monkeypatch.setattr(store, "_stream_cli_chat", stream)
        reply = client.post(f"/api/chat/{cli}", json={"project_id": project["id"], "execution_id": task["id"],
                                                       "message": f"turn-{idx}", "retained_history": "stale history"})
        payload = json.loads(reply.content)["payload"]
        assert payload["handoff_count"] == [0, 0, 2, 3, 2, 0, 3, 3][idx]
        assert ("[VisPraxis 本地业务参考" in prompts[idx]) == (idx in (0, 2, 3))
        assert ("stale history" in prompts[idx]) == (idx == 0)
    assert prompts[1] == "turn-1" and prompts[5] == "turn-5"
    assert "cc-answer" in prompts[4] and "dsh-answer" in prompts[4] and "codex-answer" not in prompts[4]
    assert "turn-2" not in prompts[6] and "turn-3" in prompts[6]
    state = client.get(f"/api/executions/{task['id']}/chat").json()
    assert {item["id"] for item in state["sessions"]} == {"codex-id", "cc-id", "dsh-id"}
    assert state["turns"][-1]["handoff_count"] == 3


def test_cli_progress_and_failed_terminal_events(tmp_path, monkeypatch):
    import json
    import subprocess
    import pytest

    events = []
    execution_service.ExecutionStore._chat_progress({"type": "stream_event", "event": {
        "type": "content_block_delta", "delta": {"type": "text_delta", "text": "part"}}}, events.append)
    execution_service.ExecutionStore._chat_progress({"type": "tool_result", "result": "tool data"}, events.append)
    assert [event["kind"] for event in events] == ["delta", "tool"]
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    project = store.create_project(str(tmp_path))
    task = store.create("Check", "codex", project_id=project["id"])
    monkeypatch.setattr(execution_service.shutil, "which", lambda name: name)
    for cli, event in [
        ("claude", {"type": "result", "is_error": True, "result": "CLI error"}),
        ("dsh", {"type": "final", "text": "Incomplete", "reason": {"kind": "aborted"}}),
    ]:
        monkeypatch.setattr(store, "_stream_cli_chat", lambda *args: subprocess.CompletedProcess([], 0, json.dumps(event), ""))
        with pytest.raises(ValueError):
            store.converse(cli, project["id"], "Check", {}, task["id"], emit=events.append, native=True)


def test_chat_deadlines_allow_late_tool_calls_and_keep_a_turn_limit():
    deadlines = execution_service._ChatDeadlines(0)
    deadlines.progress(89, {"type": "tool_call", "callId": "first", "input": {"timeoutMs": 300000}})
    assert deadlines.remaining(300)[0] > 0
    deadlines.progress(389, {"type": "tool_result", "callId": "first"})
    assert deadlines.remaining(389) == (600, "idle_timeout")
    deadlines.progress(410, {"type": "tool_call", "callId": "second", "input": {"timeoutMs": 600000}})
    assert deadlines.remaining(1010) == (30, "idle_timeout")
    deadlines.progress(1020, {"type": "tool_result", "callId": "second"})
    deadlines.progress(1400, {"type": "status"})
    assert deadlines.remaining(1800) == (0, "timeout")


def test_chat_trace_records_process_termination(tmp_path, monkeypatch):
    import json
    import sys
    import threading
    import pytest

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    monkeypatch.setattr(execution_service, "CHAT_TIMEOUT_SECONDS", 1.5)
    monkeypatch.setattr(execution_service, "CHAT_IDLE_SECONDS", 0.5)
    for expected, program in [
        ("exited", 'print(\'{"type":"final"}\')'),
        ("missing_terminal_event", 'print(\'{"type":"tool_call"}\')'),
        ("process_error", "raise SystemExit(7)"),
        ("idle_timeout", "import time; time.sleep(5)"),
        ("timeout", 'import time\nwhile True:\n print(\'{"type":"status"}\', flush=True)\n time.sleep(0.1)'),
        ("exited_after_tool", 'import time\nprint(\'{"type":"tool_call","callId":"late","input":{"timeoutMs":1000}}\', flush=True)\ntime.sleep(0.65)\nprint(\'{"type":"final"}\')'),
        ("cancelled", "import time; time.sleep(5)"),
    ]:
        cancelled = threading.Event()
        folder = tmp_path / expected
        folder.mkdir()
        args = ([sys.executable, "-c", program], str(tmp_path), "private input", folder / "chat.json",
                lambda event: cancelled.set() if expected == "cancelled" else None, cancelled, "dsh")
        if expected in ("timeout", "idle_timeout", "cancelled"):
            with pytest.raises(ValueError):
                store._stream_cli_chat(*args)
        else:
            store._stream_cli_chat(*args)
        log = next(folder.glob("dsh-turn-*.jsonl")).read_text(encoding="utf8")
        records = [json.loads(line) for line in log.splitlines()]
        assert records[0]["type"] == "vispraxis.process_started"
        assert records[-1]["type"] == "vispraxis.process_exited"
        assert records[-1]["reason"] == ("exited" if expected == "exited_after_tool" else expected)
        assert records[-1]["exit_code"] is not None
        assert "private input" not in log
        if expected in ("timeout", "idle_timeout", "cancelled"):
            assert records[-2]["type"] == "vispraxis.stop_requested"


def test_solution_sources_accept_project_files_and_reject_stale_or_external_paths(tmp_path):
    import pytest

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    project = store.create_project(str(tmp_path), "Project")
    strategy = store.create_strategy(project["id"], "Vision", "Inspect input")
    (tmp_path / "rules.md").write_text("Group by model", encoding="utf-8")
    sources = {"grouping_key": "models", "grouping_rule": "Group by model entry", "source_files": ["rules.md"]}
    updated = store.update_strategy_sources(strategy["id"], strategy["updated_at"], sources)
    assert updated["context"]["business_sources"] == sources
    with pytest.raises(ValueError):
        store.update_strategy_sources(strategy["id"], updated["updated_at"], {**sources, "source_files": ["../rules.md"]})
    with pytest.raises(ValueError):
        store.update_strategy_sources(strategy["id"], strategy["updated_at"], sources)


def test_new_solution_persists_sources_for_its_first_chat(tmp_path):
    import pytest

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    project = store.create_project(str(tmp_path), "Project")
    (tmp_path / "README.md").write_text("Project overview", encoding="utf-8")
    context = {"business_sources": {"grouping_key": "module", "source_files": ["README.md"]}}
    solution = store.create_strategy(project["id"], "Development checks", "Review source documents", context=context)
    task = store.instantiate_strategy(solution["id"])

    assert task["context"]["strategy"]["id"] == solution["id"]
    assert task["context"]["business_sources"] == context["business_sources"]
    with pytest.raises(ValueError, match="不存在"):
        store.create_strategy(project["id"], "Invalid sources", "Review", context={
            "business_sources": {"source_files": ["missing.md"]},
        })


def test_solution_run_history_is_scoped_to_project_and_strategy(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    project = store.create_project(str(tmp_path), "Project")
    another_path = tmp_path / "other"
    another_path.mkdir()
    another_project = store.create_project(str(another_path), "Other project")
    main = store.create_strategy(project["id"], "Images", "Inspect the project")
    child = store.create_strategy(
        project["id"], "Resize", "Run the resize checks", parent_strategy_id=main["id"], strategy_kind="child",
    )
    root_run = store.instantiate_strategy(main["id"])
    child_run = store.instantiate_strategy(child["id"])
    store.instantiate_strategy(child["id"])
    foreign = store.create("Unrelated", "codex", project_id=another_project["id"], context=child_run["context"])
    for run in (root_run, child_run, foreign):
        store._finish(run["id"], "completed", 0, None)

    assert [run["id"] for run in store.list_strategy_runs(main["id"], 10)] == [child_run["id"], root_run["id"]]
    assert [run["id"] for run in store.list_strategy_runs(main["id"], 1, offset=1)] == [root_run["id"]]
    assert [run["id"] for run in store.list_strategy_runs(child["id"], 10)] == [child_run["id"]]


def test_execution_store_persists_drafts_and_events(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")

    created = store.create("分析最新失败样本", "codex", str(tmp_path))
    assert created["status"] == "draft"
    assert created["workspace"] == str(tmp_path.resolve())
    assert store.list()[0]["id"] == created["id"]

    log_path = tmp_path / "executions" / created["id"] / "events.jsonl"
    log_path.write_text('{"type":"message","text":"ready"}\nplain output\n', encoding="utf-8")
    assert store.events(created["id"]) == [
        {"type": "message", "text": "ready"},
        {"type": "output", "text": "plain output"},
    ]
    task_snapshot = tmp_path / "executions" / created["id"] / "task.json"
    assert task_snapshot.exists()
    assert "分析最新失败样本" in task_snapshot.read_text(encoding="utf-8")

    duplicated = store.duplicate(created["id"])
    assert duplicated["status"] == "draft"
    assert duplicated["prompt"] == created["prompt"]
    assert duplicated["parent_execution_id"] == created["id"]
    assert duplicated["id"] != created["id"]
    renamed = store.rename(duplicated["id"], "失败样本诊断")
    assert renamed["title"] == "失败样本诊断"
    assert store.get(created["id"])["title"] == "失败样本诊断"
    assert store.families(str(created.get("project_id") or "")) == []
    edited = store.update_draft(
        duplicated["id"], "调整提示词", "claude", "workspace_write",
        {"resources": [{"id": "dataset:geometry", "name": "geometry"}]},
    )
    assert edited["prompt"] == "调整提示词"
    assert edited["executor_id"] == "claude"
    assert edited["permission_mode"] == "workspace_write"
    assert edited["context"]["resources"][0]["name"] == "geometry"
    assert "调整提示词" in (tmp_path / "executions" / edited["id"] / "task.json").read_text(encoding="utf-8")
    lineage = store.lineage(duplicated["id"])
    assert [item["id"] for item in lineage] == [created["id"], duplicated["id"]]
    assert lineage[0]["is_current"] is False
    assert lineage[1]["is_current"] is True
    root_lineage = store.lineage(created["id"])
    assert [item["id"] for item in root_lineage] == [created["id"], duplicated["id"]]
    assert root_lineage[0]["is_current"] is True
    comparison = store.comparison(duplicated["id"])
    assert comparison is not None
    assert comparison["parent_id"] == created["id"]
    assert comparison["prompt_changed"] is True
    assert comparison["executor_changed"] is True
    assert comparison["permission_changed"] is True
    assert comparison["resources_added"][0]["name"] == "geometry"

    changed = store.create(
        "调整后的任务", "codex", str(tmp_path), "workspace_write",
        {"resources": [{"id": "dataset:geometry", "name": "geometry"}]},
        parent_execution_id=duplicated["id"],
    )
    changed_comparison = store.comparison(changed["id"])
    assert changed_comparison["prompt_changed"] is True
    assert changed_comparison["executor_changed"] is True
    assert changed_comparison["permission_changed"] is False
    assert changed_comparison["resources_added"] == []
    decided = store.update_decision(changed["id"], "accepted", "结果符合预期")
    assert decided["decision_status"] == "accepted"
    assert decided["decision_note"] == "结果符合预期"
    assert decided["decided_at"] is not None
    assert decided["is_baseline"] == 1
    assert store.lineage(changed["id"])[-1]["decision_status"] == "accepted"
    newer = store.duplicate(changed["id"])
    promoted = store.update_decision(newer["id"], "accepted", "替换旧基准")
    assert promoted["is_baseline"] == 1
    assert store.get(changed["id"])["decision_status"] == "accepted"
    assert store.get(changed["id"])["is_baseline"] == 0


def test_projects_bind_and_filter_executions(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    first_root = tmp_path / "first"
    second_root = tmp_path / "second"
    first_root.mkdir()
    second_root.mkdir()

    first = store.create_project(str(first_root))
    second = store.create_project(str(second_root), "第二项目")
    task = store.create("project task", "codex", project_id=first["id"])
    updated = store.update_project_context(first["id"], {
        "resources": [{"id": "dataset:geometry", "kind": "dataset", "name": "geometry"}]
    })

    assert first["name"] == "first"
    assert second["name"] == "第二项目"
    assert task["workspace"] == str(first_root.resolve())
    assert task["project_id"] == first["id"]
    assert updated["context"]["resources"][0]["name"] == "geometry"
    assert store.get_project(first["id"])["context"] == updated["context"]
    assert [item["id"] for item in store.list(project_id=first["id"])] == [task["id"]]
    assert store.list(project_id=second["id"]) == []
    repeated = store.duplicate(task["id"])
    families = store.families(first["id"])
    assert len(families) == 1
    assert families[0]["version_count"] == 2
    assert families[0]["latest_id"] == repeated["id"]
    assert families[0]["version_ids"] == [task["id"], repeated["id"]]

    store.delete_project(first["id"])
    assert [item["id"] for item in store.list_projects()] == [second["id"]]
    assert store.list(project_id=first["id"]) == []


def test_project_catalog_stays_empty_after_explicit_removal(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app import main

    root = tmp_path / "workspace"
    root.mkdir()
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    monkeypatch.setattr(main, "execution_store", store)
    client = TestClient(main.app)
    assert client.get("/api/projects").json() == {"items": []}

    project = client.post("/api/projects", json={"path": str(root)}).json()
    project_id = project["id"]
    strategy = store.create_strategy(project_id, "Documentation", "Inspect the docs")
    task = store.instantiate_strategy(strategy["id"])

    assert client.delete(f"/api/strategies/{strategy['id']}").status_code == 204
    assert client.get(f"/api/strategies?project_id={project_id}").json() == {"items": []}
    assert client.get("/api/projects").json()["items"][0]["id"] == project_id
    assert client.get(f"/api/executions?project_id={project_id}").json()["items"][0]["id"] == task["id"]

    assert client.delete(f"/api/projects/{project_id}").status_code == 204
    assert client.get("/api/projects").json() == {"items": []}
    assert client.get("/api/projects").json() == {"items": []}
    assert root.is_dir()


def test_strategy_preserves_recipe_and_creates_repeatable_drafts(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    project_root = tmp_path / "geometry"
    project_root.mkdir()
    project = store.create_project(str(project_root))
    context = {"resources": [{"id": "dataset:geometry", "kind": "dataset", "name": "geometry"}]}

    strategy = store.create_strategy(
        project["id"], "geometry 参数优化", "分析最新失败样本并调整参数", "复用稳定的数据分析流程",
        "codex", "workspace_write", context,
    )
    first = store.instantiate_strategy(strategy["id"])
    second = store.instantiate_strategy(strategy["id"])

    assert strategy["context"] == context
    assert strategy["summary"] == "复用稳定的数据分析流程"
    assert first["status"] == second["status"] == "draft"
    assert first["id"] != second["id"]
    assert first["prompt"] == second["prompt"] == strategy["prompt"]
    assert first["permission_mode"] == "workspace_write"
    assert first["context"]["resources"] == context["resources"]
    assert first["context"]["strategy"]["path"] == [strategy["name"]]
    assert first["context"]["strategy"]["main_id"] == strategy["id"]
    assert first["context"]["trigger"]["source"] == "manual_strategy"
    assert second["parent_execution_id"] == first["id"]
    assert [item["id"] for item in store.list_strategies(project["id"])] == [strategy["id"]]

    store.delete_strategy(strategy["id"])
    assert store.list_strategies(project["id"]) == []


def test_strategy_workflow_groups_children_and_special_methods(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    project_root = tmp_path / "geometry"
    project_root.mkdir()
    project = store.create_project(str(project_root))
    main = store.create_strategy(
        project["id"], "geometry", "分析图像任务并选择优化路径",
        strategy_kind="main", method_summary="样本分析 → 参数调优 → 回归测试",
        outputs=["代码参数", "测试报告"],
    )
    child = store.create_strategy(
        project["id"], "matching shapes", "针对 question 分支优化",
        parent_strategy_id=main["id"], strategy_kind="child", method_summary="轮廓与特征相似度",
        outputs=["分支参数"],
    )
    special = store.create_strategy(
        project["id"], "模型兜底", "纯算效果不足时准备训练数据",
        parent_strategy_id=main["id"], strategy_kind="special", method_summary="自动标注与训练准备",
        outputs=["训练数据", "模型评估"],
    )

    assert child["parent_strategy_id"] == main["id"]
    assert special["strategy_kind"] == "special"
    assert main["outputs"] == ["代码参数", "测试报告"]
    assert {item["id"] for item in store.list_strategies(project["id"])} == {main["id"], child["id"], special["id"]}

    child_task = store.instantiate_strategy(child["id"])
    assert child_task["context"]["strategy"]["path"] == [main["name"], child["name"]]
    assert child_task["context"]["strategy"]["main_id"] == main["id"]
    assert "继承的主策略" in child_task["prompt"]
    assert main["prompt"] in child_task["prompt"]

    store.delete_strategy(main["id"])
    assert store.list_strategies(project["id"]) == []


def test_completed_strategy_task_can_be_learned_and_task_deleted(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    project_root = tmp_path / "geometry"
    project_root.mkdir()
    project = store.create_project(str(project_root))
    strategy = store.create_strategy(project["id"], "geometry", "持续优化 geometry")
    task = store.instantiate_strategy(strategy["id"])
    with store._connect() as connection:
        connection.execute("UPDATE executions SET status = 'completed' WHERE id = ?", (task["id"],))
    result_path = tmp_path / "executions" / task["id"] / "result.json"
    result_path.write_text(
        '{"status":"completed","decision_record":{"problem":"匹配失败","evidence":["新数据"],"action":"调整阈值","validation":"回归通过","conclusion":"方案有效"}}',
        encoding="utf-8",
    )

    learned = store.learn_strategy_from_execution(strategy["id"], task["id"])
    repeated = store.instantiate_strategy(strategy["id"])

    assert learned["learnings"][0]["conclusion"] == "方案有效"
    assert "该策略已验证的历史记忆" in repeated["prompt"]
    assert "调整阈值" in repeated["prompt"]
    store.delete(task["id"])
    assert not result_path.parent.exists()
    assert store.get_strategy(strategy["id"])["learnings"] == []


def test_execution_store_rejects_unknown_executor(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")

    try:
        store.create("task", "unknown", str(tmp_path))
    except ValueError as error:
        assert str(error) == "未知执行器"
    else:
        raise AssertionError("unknown executor should be rejected")


def test_failed_execution_retries_as_editable_version(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    failed = store.create(
        "分析失败原因", "codex", str(tmp_path), "workspace_write",
        {"resources": [{"id": "dataset:geometry", "name": "geometry"}]},
    )
    with store._connect() as connection:
        connection.execute(
            "UPDATE executions SET status = 'failed', finished_at = ?, exit_code = 1, error = ? WHERE id = ?",
            (execution_service._now(), "执行器退出码 1", failed["id"]),
        )

    retry = store.retry(failed["id"])

    assert retry["status"] == "draft"
    assert retry["parent_execution_id"] == failed["id"]
    assert retry["prompt"] == failed["prompt"]
    assert retry["permission_mode"] == "workspace_write"
    assert retry["context"] == failed["context"]
    assert [item["id"] for item in store.lineage(retry["id"])] == [failed["id"], retry["id"]]
    try:
        store.retry(retry["id"])
    except ValueError as error:
        assert "只有失败" in str(error)
    else:
        raise AssertionError("draft execution should not be retried")


def test_run_record_keeps_agent_conclusion_and_actual_metric(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    task = store.create("完整执行契约", "codex", str(tmp_path), context={"optimization": {"request": "回归评测"}})
    log_path = tmp_path / "runs" / task["id"] / "events.jsonl"
    log_path.write_text(
        '{"type":"item.completed","item":{"type":"agent_message","text":"样本不足"}}\n'
        '{"type":"item.completed","item":{"type":"command_execution","exit_code":0}}\n'
        'process closed\n',
        encoding="utf-8",
    )
    store._finish(task["id"], "completed", 0, None, {"passed": False, "value": 0.8, "detail": "0.8 < 0.9"})
    result = store.result(task["id"])
    assert result["final_message"] == "样本不足"
    assert result["decision_record"]["problem"] == "回归评测"
    assert result["decision_record"]["validation"] == "指标验收未通过：0.8 < 0.9"


def test_execution_result_extracts_final_agent_message(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    created = store.create("summarize", "codex", str(tmp_path))
    log_path = tmp_path / "executions" / created["id"] / "events.jsonl"
    log_path.write_text(
        '{"type":"thread.started"}\n'
        '{"type":"item.completed","item":{"type":"agent_message","text":"任务完成"}}\n',
        encoding="utf-8",
    )
    with store._connect() as connection:
        connection.execute(
            "UPDATE executions SET status = 'completed', finished_at = ?, exit_code = 0 WHERE id = ?",
            (execution_service._now(), created["id"]),
        )

    result = store.result(created["id"])

    assert result is not None
    assert result["final_message"] == "任务完成"
    assert result["event_count"] == 2
    assert result["changed_by_execution"] == []
    assert result["change_details"] == []
    assert result["decision_record"]["problem"] == "summarize"
    assert result["decision_record"]["action"] == "使用 codex 进行只读分析"
    assert result["decision_record"]["validation"] == "执行器正常退出，任务已完成"
    assert result["decision_record"]["conclusion"] == "任务完成"
    assert result["decision_record"]["evidence"] == [
        "本次附加 0 项资源上下文",
        "执行过程记录 2 条事件",
        "工作区由本次任务实际改动 0 个文件",
    ]

    result_path = tmp_path / "executions" / created["id"] / "result.json"
    legacy = dict(result)
    legacy.pop("decision_record")
    legacy.pop("change_details")
    result_path.write_text(execution_service.json.dumps(legacy, ensure_ascii=False), encoding="utf-8")
    before_mtime = (tmp_path / "executions" / created["id"] / "after.json").stat().st_mtime_ns
    migrated = store.result(created["id"])
    assert migrated["decision_record"]["conclusion"] == "任务完成"
    assert migrated["changed_by_execution"] == []
    assert migrated["change_details"] == []
    assert (tmp_path / "executions" / created["id"] / "after.json").stat().st_mtime_ns == before_mtime


def test_change_details_classify_created_modified_and_deleted():
    details = execution_service.ExecutionStore._build_change_details({
        "changed_by_execution": ["created.py", "modified.py", "deleted.py"],
        "before": {"file_hashes": {"modified.py": "old", "deleted.py": "gone"}},
        "after": {"file_hashes": {"created.py": "new", "modified.py": "changed"}},
    })

    assert details == [
        {"path": "created.py", "kind": "created", "before_hash": None, "after_hash": "new"},
        {"path": "modified.py", "kind": "modified", "before_hash": "old", "after_hash": "changed"},
        {"path": "deleted.py", "kind": "deleted", "before_hash": "gone", "after_hash": None},
    ]


def test_diff_patch_is_scoped_and_truncated(tmp_path, monkeypatch):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    calls = []

    def fake_git_output(workspace, arguments):
        calls.append((workspace, arguments))
        return "x" * (execution_service.MAX_DIFF_PATCH_CHARS + 20)

    monkeypatch.setattr(store, "_git_output", fake_git_output)
    result = store._collect_diff_patch(str(tmp_path), ["src/app.py", "README.md"])

    assert calls[0][1] == ["diff", "--no-ext-diff", "--unified=3", "--", "src/app.py", "README.md"]
    assert result["diff_patch_truncated"] is True
    assert result["diff_patch_file_count"] == 2
    assert str(result["diff_patch"]).endswith("…差异内容已截断…")


def test_file_reviews_are_persisted_for_task_changes(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    task = store.create("review changes", "codex", str(tmp_path))
    result_path = tmp_path / "executions" / task["id"] / "result.json"
    result_path.write_text(execution_service.json.dumps({
        "execution_id": task["id"],
        "change_details": [{"path": "src/app.py", "kind": "modified"}],
        "changed_by_execution": ["src/app.py"],
        "file_reviews": {},
    }), encoding="utf-8")

    approved = store.update_file_review(task["id"], "src/app.py", "approved")
    assert approved["file_reviews"]["src/app.py"]["status"] == "approved"
    assert approved["file_reviews"]["src/app.py"]["reviewed_at"]
    assert store.result(task["id"])["file_reviews"]["src/app.py"]["status"] == "approved"
    pending = store.update_file_review(task["id"], "src/app.py", "pending")
    assert pending["file_reviews"] == {}
    try:
        store.update_file_review(task["id"], "outside.py", "approved")
    except ValueError as error:
        assert "不属于本次任务改动" in str(error)
    else:
        raise AssertionError("unrelated files should not be reviewed")


def test_task_runs_resume_separately_from_chat_across_versions(tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace

    db = tmp_path / "runtime.db"
    logs = tmp_path / "runs"
    store = execution_service.ExecutionStore(db, logs)
    project = store.create_project(str(tmp_path))
    task = store.create("首轮", "codex", project_id=project["id"], context={
        "workflow": {"steps": ["核对"], "acceptance": "通过", "handoff": "失败"},
    })
    chat = logs / task["id"] / "chat-native-codex.json"
    store._save_session(chat, task["workspace"], "chat-only", None)
    commands = []
    responses = iter([("run-one", 1), ("run-one", 0), ("run-one", 0), ("run-two", 0)])

    def launch(command, **kwargs):
        commands.append(command)
        session, code = next(responses)
        event = json.dumps({"type": "thread.started", "thread_id": session})
        return SimpleNamespace(stdout=[event + "\n"], wait=lambda: code)

    monkeypatch.setattr(execution_service.shutil, "which", lambda name: name)
    monkeypatch.setattr(execution_service.subprocess, "Popen", launch)
    monkeypatch.setattr(execution_service.threading, "Thread",
                        lambda target, args, **kwargs: SimpleNamespace(start=lambda: target(*args)))
    first = store.start(task["id"])
    assert first["status"] == "failed" and first["run_session_id"] == "run-one"
    assert "resume" not in commands[0] and "chat-only" not in commands[0]
    store = execution_service.ExecutionStore(db, logs)
    retry = store.retry(first["id"])
    store.update_draft(retry["id"], "新要求", "codex", "read_only", retry["context"])
    completed = store.start(retry["id"])
    assert completed["status"] == "completed" and completed["run_resumed"]
    assert commands[1][-3:-1] == ["resume", "run-one"] and "新要求" in commands[1][-1]
    queued = store.duplicate(completed["id"])
    store.enqueue(queued["id"])
    store.dispatch_queued()
    assert store.get(queued["id"])["run_session_id"] == "run-one"
    assert commands[2][-3:-1] == ["resume", "run-one"]
    other = store.create("独立任务", "codex", project_id=project["id"])
    assert store.start(other["id"])["run_session_id"] == "run-two"
    assert "resume" not in commands[3]
    assert store.chat_state(task["id"])["sessions"][0]["id"] == "chat-only"
    assert len({first["log_path"], completed["log_path"], queued["log_path"]}) == 3


def test_task_session_is_scoped_to_cli_and_exclusive(tmp_path, monkeypatch):
    import pytest

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    monkeypatch.setattr(execution_service.shutil, "which", lambda name: name)
    task = store.create("分析", "codex", str(tmp_path))
    sibling = store.duplicate(task["id"])
    assert store._claim_run(task, "draft") is None
    with pytest.raises(ValueError, match="正在使用"):
        store._claim_run(sibling, "draft")
    for cli, flag, line in [
        ("claude", "--resume", '{"type":"system","session_id":"cc-run"}'),
        ("dsh", "--session-id", '{"type":"session","sessionId":"dsh-run"}'),
    ]:
        version = store.create("检查", cli, str(tmp_path), parent_execution_id=task["id"])
        assert store._claim_run(version, "draft") is None
        identifier = execution_service._run_session_id(cli, line)
        assert identifier and store._command(version, identifier)[-3:-1] == [flag, identifier]
        assert execution_service._run_session_id("codex", line) is None


def test_execution_permissions_default_to_read_only(tmp_path, monkeypatch):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    monkeypatch.setattr(execution_service.shutil, "which", lambda command: f"C:/tools/{command}.exe")

    readonly = store.create("inspect", "codex", str(tmp_path))
    writable = store.create(
        "edit", "codex", str(tmp_path), "workspace_write",
        {"resources": [{"id": "dataset:geometry", "kind": "dataset", "name": "geometry"}]},
    )

    assert readonly["permission_mode"] == "read_only"
    assert "read-only" in store._command(readonly)
    assert "--approve-for-me" not in store._command(readonly)
    assert writable["permission_mode"] == "workspace_write"
    assert "--sandbox" not in store._command(writable)
    assert "--approve-for-me" in store._command(writable)
    assert writable["context"]["resources"][0]["name"] == "geometry"
    assert "<vispraxis_context>" in store._command(writable)[-1]
    preflight = store.preflight(writable["id"])
    assert preflight["ready"] is True
    assert preflight["warnings"] == ["本任务允许 Agent 修改项目文件"]


def test_preflight_blocks_missing_local_resources(tmp_path, monkeypatch):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    monkeypatch.setattr(execution_service.shutil, "which", lambda command: f"C:/tools/{command}.exe")
    task = store.create(
        "inspect", "codex", str(tmp_path), context={
            "resources": [{"id": "missing", "name": "缺失资源", "path": str(tmp_path / "missing")}]
        },
    )

    preflight = store.preflight(task["id"])

    assert preflight["ready"] is False
    assert preflight["missing_resources"][0]["name"] == "缺失资源"
    try:
        store.start(task["id"])
    except ValueError as error:
        assert "本地资源路径" in str(error)
    else:
        raise AssertionError("missing resource should block execution")

def test_queued_execution_rejects_git_revision_drift(tmp_path, monkeypatch):
    from app.execution_service import ExecutionStore

    store = ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    revision = "initial"
    monkeypatch.setattr(store, "_git_output", lambda _workspace, args: revision if args == ["rev-parse", "HEAD"] else "")
    monkeypatch.setattr("app.execution_service.shutil.which", lambda command: command)
    draft = store.create("Run regression", "codex", str(tmp_path), context={
        "workflow": {"steps": ["Run baseline"], "acceptance": "Baseline recorded", "handoff": "Baseline missing"},
    })
    queued = store.enqueue(draft["id"])
    assert queued["context"]["dispatch_snapshot"]["git_revision"] == "initial"

    revision = "changed"
    store.dispatch_queued()

    failed = store.get(draft["id"])
    assert failed["status"] == "failed"
    assert "项目提交版本" in failed["error"]
    assert failed["handoff_reason"] == failed["error"]
    store.update_decision(draft["id"], "rejected", "Keep the new project revision")
    assert "handoff_reason" not in store.get(draft["id"])
    retry = store.retry(draft["id"])
    assert "dispatch_snapshot" not in retry["context"]

def test_queued_metric_requires_current_execution_and_checks_threshold(tmp_path):
    import json

    from app.execution_service import ExecutionStore

    store = ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    task = store.create("Run evaluation", "codex", str(tmp_path), context={
        "workflow": {
            "steps": ["Run evaluation"],
            "acceptance": "Accuracy at least 0.9",
            "handoff": "Accuracy missing or below target",
            "metric": {"file": "metrics.json", "key": "accuracy", "operator": ">=", "threshold": 0.9},
        },
    })
    record = store.enqueue(task["id"])
    evidence = tmp_path / "metrics.json"
    for execution_id, value, passed in [("old", 1, False), (task["id"], 0.89, False), (task["id"], 0.9, True)]:
        evidence.write_text(json.dumps({"execution_id": execution_id, "accuracy": value}), encoding="utf-8")
        result = store._evaluate_metric(record)
        assert result["passed"] is passed
        store._finish(task["id"], "completed", 0, None, result)
        assert ("handoff_reason" not in store.get(task["id"])) is passed

def test_dispatch_blocks_dataset_changes(tmp_path, monkeypatch):
    from app import main
    from app.execution_service import ExecutionStore
    from types import SimpleNamespace

    image = tmp_path / "sample.jpg"
    image.write_bytes(b"image")
    annotation = tmp_path / "sample.xml"
    annotation.write_text("first", encoding="utf-8")
    asset = SimpleNamespace(hierarchy=["type", "branch", "v1"], relative_path=image.name,
                            companion_images=[], xml=SimpleNamespace(path=annotation.name))
    monkeypatch.setattr(main, "_managed_storage_assets", lambda force: (tmp_path, [asset], 1))

    store = ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    task = store.create("Run dataset evaluation", "codex", str(tmp_path), context={
        "resources": [{"dataset_version": {"category": "type", "branch": "branch", "version": "v1"}}],
        "workflow": {"steps": ["Evaluate"], "acceptance": "Record score", "handoff": "Dataset changed"},
    })
    queued = store.enqueue(task["id"], main._task_dataset_manifest)
    assert queued["context"]["dispatch_snapshot"]["datasets"][0]["group_count"] == 1

    annotation.write_text("other", encoding="utf-8")
    store.dispatch_queued(main._task_dataset_manifest)
    assert store.get(task["id"])["status"] == "failed"
    assert "数据集版本内容" in store.get(task["id"])["handoff_reason"]

def test_strategy_prompt_change_tracks_source_and_rejects_stale_version(tmp_path):
    import pytest

    from app.execution_service import ExecutionStore

    store = ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")
    project = store.create_project(str(tmp_path), "Test project")
    strategy = store.create_strategy(project["id"], "Sample checks", "Check sample metadata")
    task = store.instantiate_strategy(strategy["id"])
    changed = store.apply_strategy_prompt(
        strategy["id"], task["id"], strategy["updated_at"],
        "Check sample metadata and annotations", "Include annotation checks",
    )
    assert changed["context"]["reusable_prompt"] == changed["prompt"]
    assert store.instantiate_strategy(strategy["id"])["prompt"].startswith(changed["prompt"])
    history = store.list_strategy_changes(strategy["id"])
    assert len(history) == 1
    assert history[0]["execution_id"] == task["id"]
    assert history[0]["before_prompt"] == strategy["prompt"]
    with pytest.raises(ValueError):
        store.apply_strategy_prompt(strategy["id"], task["id"], strategy["updated_at"], "Stale edit", "Test conflict")
    assert store.get_strategy(strategy["id"])["prompt"] == changed["prompt"]


def test_chat_organizers_keep_distinct_artifacts_and_full_solution_baseline(tmp_path, monkeypatch):
    import json
    from fastapi.testclient import TestClient
    from app import main

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    project = store.create_project(str(tmp_path))
    original = "x" * 4200 + "必须保留的规则"
    strategy = store.create_strategy(project["id"], "geometry", original)
    task = store.instantiate_strategy(strategy["id"])
    monkeypatch.setattr(main, "execution_store", store)
    monkeypatch.setattr(main, "_workflow_cli_resources", lambda *_: ([], []))
    mixed = {"analysis": "核对样本", "goal": "验证新样本", "steps": ["运行回归"], "acceptance": "通过测试",
             "handoff": "缺失样本", "reusable_prompt": "复测模板", "missing": ["样本版本"],
             "strategy_change": {"prompt": "新版", "reason": "补充检查"}}
    monkeypatch.setattr(store, "converse", lambda *args, **kwargs: (json.dumps(mixed), False))
    client = TestClient(main.app)
    request = {"goal": "旧目标", "execution_id": task["id"], "project_id": project["id"], "executor_id": "codex"}
    card = client.post("/api/workflow-drafts/analyze", json={**request, "intent": "task"}).json()
    assert card["goal"] == "验证新样本" and card["missing"] == ["样本版本"]
    assert "strategy_change" not in card
    solution = client.post("/api/workflow-drafts/analyze", json={**request, "intent": "solution"}).json()
    assert "steps" not in solution and solution["strategy_change"]["before"] == original
    assert solution["strategy_change"]["version"] == strategy["updated_at"]
    del mixed["goal"]
    assert client.post("/api/workflow-drafts/analyze", json={**request, "intent": "task"}).status_code == 422


def test_resumed_chat_refreshes_solution_once_and_preserves_execution_snapshot(tmp_path, monkeypatch):
    import json
    import subprocess
    from fastapi.testclient import TestClient
    from app import main

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    project = store.create_project(str(tmp_path))
    strategy = store.create_strategy(project["id"], "geometry", "旧版本")
    task = store.instantiate_strategy(strategy["id"])
    monkeypatch.setattr(main, "execution_store", store)
    monkeypatch.setattr(main, "_strategy_business_context", lambda *_: {"files": []})
    monkeypatch.setattr(execution_service.shutil, "which", lambda command: command)
    prompts = []

    def stream(command, workspace, prompt, session_file, emit, cancelled, executor_id, codex_thread=None):
        prompts.append(prompt)
        events = [{"type": "thread.started", "thread_id": "test-session"},
                  {"type": "item.completed", "item": {"type": "agent_message", "text": "OK"}}]
        return subprocess.CompletedProcess(command, 0, "\n".join(map(json.dumps, events)), "")

    monkeypatch.setattr(store, "_stream_cli_chat", stream)
    client = TestClient(main.app)
    request = {"execution_id": task["id"], "project_id": project["id"], "message": "继续"}
    client.post("/api/chat/codex", json=request)
    store.apply_strategy_prompt(strategy["id"], task["id"], strategy["updated_at"], "新版本", "增加检查")
    for _ in range(2):
        result = client.post("/api/chat/codex", json=request)
        assert json.loads(result.content)["payload"]["resumed"]
    assert "旧版本" in prompts[0] and "新版本" in prompts[1] and prompts[2] == "继续"
    assert store.get(task["id"])["prompt"] == "旧版本"
    reference = client.post(f"/api/strategies/{strategy['id']}/execution-reference", params={"project_id": project["id"]})
    assert reference.json()["prompt"] == "新版本"


def test_candidate_auto_publication_requires_matching_metric_and_authorization(tmp_path):
    import json
    from types import SimpleNamespace

    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    project = store.create_project(str(tmp_path))
    strategy = store.create_strategy(project["id"], "geometry", "原方案")
    candidate = {"strategy_id": strategy["id"], "version": strategy["updated_at"], "prompt": "候选", "reason": "补充验证"}
    for score, allowed, published in [(0.8, True, False), (0.95, False, False), (0.95, True, True)]:
        task = store.create("候选", "codex", project_id=project["id"], permission_mode="workspace_write", context={
            "strategy": store.strategy_reference({**strategy, "prompt": "候选"}, None),
            "strategy_candidate": candidate,
            "authorization": {"mode": "autonomous", "allow_strategy_updates": allowed},
            "workflow": {"steps": ["评测"], "acceptance": "精度", "handoff": "失败",
                         "metric": {"file": "metrics.json", "key": "score", "operator": ">=", "threshold": 0.9}},
        })
        store.enqueue(task["id"])
        (tmp_path / "metrics.json").write_text(json.dumps({"execution_id": task["id"], "score": score}), encoding="utf-8")
        store._collect(task["id"], SimpleNamespace(stdout=[], wait=lambda: 0), tmp_path / "events.jsonl")
        result = store.get(task["id"])
        assert result["status"] == "completed"
        assert (store.get_strategy(strategy["id"])["prompt"] == "候选") is published
        assert ("candidate_result" in result["context"]) is published
    assert len(store.list_strategy_changes(strategy["id"])) == 1
