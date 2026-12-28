import json
from threading import Event

import pytest
from fastapi.testclient import TestClient

from app import main, meeting
from app.execution_service import ExecutionStore


def test_meeting_consensus_then_isolated_merge(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    meeting._git(project, "init", "-q")
    (project / "base.txt").write_text("base")
    meeting._git(project, "add", "base.txt")
    meeting._git(project, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base")
    members = ["codex", "claude", "dsh"]
    jobs = {member: {"task": "write", "paths": [member + ".txt"]} for member in members}
    seen = []
    def call(member, text, root):
        if root:
            assert root != project and not (root / "codex.txt").exists()
            (root / (member + ".txt")).write_text(member)
            return "交付状态：完成\ndelivered " + member
        if "核对各提案" in text:
            return json.dumps({"choice": "claude" if member == "dsh" else "codex", "reason": "evidence"})
        if "分配互不依赖" in text:
            return json.dumps({"jobs": jobs})
        if "各方交付" in text:
            assert all("delivered " + name in text for name in members)
            return "reviewed"
        return "proposal " + member

    result = meeting.run(members, "check", project, tmp_path / "runs", True, call,
                         lambda *args: seen.append(args), Event())
    assert result == "reviewed"
    assert any(stage == "决策" and "2/3" in text for stage, _, text, _ in seen)
    merged = next((tmp_path / "runs").glob("meeting-*/integrated"))
    assert all((merged / (member + ".txt")).read_text() == member for member in members)
    assert not meeting._git(project, "status", "--porcelain")
    jobs["dsh"]["paths"] = ["CODEX.txt"]
    with pytest.raises(ValueError, match="分工冲突"):
        meeting._assignments({"jobs": jobs}, members, True)


def test_two_member_tie_preserves_chat_and_skips_execution(tmp_path, monkeypatch):
    store = ExecutionStore(tmp_path / "runtime.db", tmp_path / "runs")
    project = store.create_project(str(tmp_path))
    task = store.create("check", "codex", project_id=project["id"])
    monkeypatch.setattr(main, "execution_store", store)
    monkeypatch.setattr(main, "list_capabilities", lambda: [])
    calls = []
    def converse(member, project_id, text, *args, **options):
        calls.append((member, text, options["permission_mode"], options["model"], options["reasoning_effort"]))
        if "choice" in text:
            assert "codex evidence" in text and "claude evidence" in text
            return json.dumps({"choice": member, "reason": "test"}), True
        return member + " evidence", False
    monkeypatch.setattr(store, "converse", converse)
    client = TestClient(main.app)
    payload = {"project_id": project["id"], "execution_id": task["id"], "message": "check",
               "participants": ["codex", "claude"], "permission_mode": "workspace_write",
               "member_settings": {"codex": {"model": "test-model", "reasoning_effort": "high"},
                                   "claude": {"model": "sonnet", "reasoning_effort": "medium"}}}
    response = client.post("/api/chat/codex", json=payload)
    assert "加入第三位" in response.text
    assert len(calls) == 4 and all(call[2] == "read_only" for call in calls)
    assert all(call[3:] == ("test-model", "high") if call[0] == "codex" else call[3:] == ("sonnet", "medium")
               for call in calls)
    state = client.get(f"/api/executions/{task['id']}/chat").json()
    assert len(state["turns"]) == 1 and not state["running"]
    assert state["turns"][0]["meeting"][-1]["stage"] == "待确认"
    assert state["turns"][0]["member_settings"] == payload["member_settings"]
    assert state["turns"][0]["started_at"] <= state["turns"][0]["finished_at"]
    assert client.post("/api/chat/codex", json={**payload, "member_settings": {"dsh": {}}}).status_code == 422


@pytest.mark.parametrize("recover", [True, False])
def test_meeting_waits_for_valid_results_and_reassigns_missing_work(tmp_path, recover):
    members = ["codex", "claude", "dsh"]
    events = []
    release = Event()
    cancelled = Event()
    jobs = {member: {"task": "check-" + member, "paths": []} for member in members[:2]}

    def publish(stage, member, text, pending):
        events.append((stage, member, text, pending))
        if stage == "独立提案" and member == "claude" and not pending:
            release.set()

    def call(member, text, root):
        if "核对各提案" in text:
            assert release.is_set() and "dsh" not in text
            return json.dumps({"choice": "shared", "reason": "same"})
        if "分配互不依赖" in text:
            return json.dumps({"jobs": jobs})
        if "你的独立任务" in text:
            if "check-claude" in text:
                if member == "claude":
                    raise ValueError("tool timeout")
                if not recover:
                    return ""
            return "交付状态：完成\n" + member + " evidence"
        if "各方交付" in text:
            assert recover and "codex evidence" in text and "tool timeout" not in text
            return "reviewed"
        if member == "dsh":
            raise ValueError("offline")
        if member == "codex":
            assert release.wait(2)
        return member + " proposal"

    result = meeting.run(members, "check", tmp_path, tmp_path, False, call, publish, cancelled)
    assert not cancelled.is_set()
    assert any(stage == "任务转交" and member == "codex" for stage, member, _, _ in events)
    assert any(stage == "阶段统计" and "2/3" in text for stage, _, text, _ in events)
    if recover:
        assert result == "reviewed"
        assert next(i for i, e in enumerate(events) if e[0] == "补位完成") < next(
            i for i, e in enumerate(events) if e[0] == "复核")
    else:
        assert "暂停合并和复核" in result
        assert not any(e[0] == "复核" for e in events)


def test_meeting_invalid_vote_and_failed_reviewer_do_not_cancel_peers(tmp_path):
    members = ["codex", "claude", "dsh"]
    jobs = {member: {"task": member, "paths": []} for member in members[:2]}
    events = []

    def call(member, text, root):
        if "核对各提案" in text:
            return "invalid" if member == "dsh" else json.dumps({"choice": "codex", "reason": "same"})
        if "分配互不依赖" in text:
            return json.dumps({"jobs": jobs})
        if "你的独立任务" in text:
            return "交付状态：完成\n" + member
        if "各方交付" in text:
            return "未完成：暂时无法核实" if member == "codex" else "reviewed"
        return "proposal"

    result = meeting.run(members, "check", tmp_path, tmp_path, False, call, lambda *args: events.append(args), Event())
    assert result == "reviewed"
    assert [member for stage, member, _, pending in events if stage == "复核" and pending] == ["codex", "claude"]
