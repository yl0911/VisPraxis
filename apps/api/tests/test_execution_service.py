from app import execution_service


def test_detect_executors_has_stable_cards(monkeypatch):
    monkeypatch.setattr(execution_service.shutil, "which", lambda command: f"C:/tools/{command}.exe" if command == "codex" else None)

    result = execution_service.detect_executors()

    assert [item["id"] for item in result] == ["codex", "claude", "dsh"]
    assert result[0]["available"] is True
    assert result[0]["executable"] == "C:/tools/codex.exe"
    assert result[1]["available"] is False
    assert result[1]["executable"] is None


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
    assert first["context"]["strategy"] == {"id": strategy["id"], "name": strategy["name"]}
    assert [item["id"] for item in store.list_strategies(project["id"])] == [strategy["id"]]

    store.delete_strategy(strategy["id"])
    assert store.list_strategies(project["id"]) == []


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
    assert "workspace-write" in store._command(writable)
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
