from app import execution_service


def test_detect_executors_has_stable_cards(monkeypatch):
    monkeypatch.setattr(execution_service.shutil, "which", lambda command: f"C:/tools/{command}.exe" if command == "codex" else None)

    result = execution_service.detect_executors()

    assert [item["id"] for item in result] == ["codex", "claude", "dsh"]
    assert result[0]["available"] is True
    assert result[0]["executable"] == "C:/tools/codex.exe"
    assert result[1]["available"] is False
    assert result[1]["executable"] is None
