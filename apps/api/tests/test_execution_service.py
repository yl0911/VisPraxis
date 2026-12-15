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


def test_execution_store_rejects_unknown_executor(tmp_path):
    store = execution_service.ExecutionStore(tmp_path / "runtime.db", tmp_path / "executions")

    try:
        store.create("task", "unknown", str(tmp_path))
    except ValueError as error:
        assert str(error) == "未知执行器"
    else:
        raise AssertionError("unknown executor should be rejected")
