from __future__ import annotations

import json
import math
import hashlib
import os
import shutil
import sqlite3
import subprocess
import threading
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable
from uuid import uuid4


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass(frozen=True)
class ExecutorDefinition:
    id: str
    name: str
    command: str
    description: str
    supports_parallel: bool = True


EXECUTORS = (
    ExecutorDefinition("codex", "Codex CLI", "codex", "适合代码分析、修改、测试与项目任务"),
    ExecutorDefinition("claude", "Claude Code", "claude", "适合长上下文分析与交互式编码任务"),
    ExecutorDefinition("dsh", "DSH", "dsh", "通用本地 CLI Agent 执行器"),
)
EXECUTOR_BY_ID = {item.id: item for item in EXECUTORS}
MAX_DIFF_PATCH_CHARS = 200_000
MAX_DIFF_PATCH_FILES = 100


def detect_executors() -> list[dict[str, object]]:
    result: list[dict[str, object]] = []
    for definition in EXECUTORS:
        executable = shutil.which(definition.command)
        item = asdict(definition)
        item.update({"available": executable is not None, "executable": executable})
        result.append(item)
    return result


class ExecutionStore:
    def __init__(self, database: Path | None = None, log_root: Path | None = None):
        api_root = Path(__file__).parents[1]
        self.database = Path(database or os.getenv("VISPRAXIS_RUNTIME_DB", api_root / "data" / "runtime.db"))
        self.log_root = Path(log_root or os.getenv("VISPRAXIS_EXECUTION_DIR", api_root / "data" / "executions"))
        self.database.parent.mkdir(parents=True, exist_ok=True)
        self.log_root.mkdir(parents=True, exist_ok=True)
        self._processes: dict[str, subprocess.Popen[str]] = {}
        self._lock = threading.Lock()
        self._initialize()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.database, timeout=10)
        connection.row_factory = sqlite3.Row
        return connection

    def _initialize(self) -> None:
        with self._connect() as connection:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute(
                """CREATE TABLE IF NOT EXISTS executions (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL,
                    executor_id TEXT NOT NULL, workspace TEXT NOT NULL, status TEXT NOT NULL,
                    created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
                    exit_code INTEGER, log_path TEXT NOT NULL, error TEXT
                )"""
            )
            columns = {row[1] for row in connection.execute("PRAGMA table_info(executions)").fetchall()}
            if "permission_mode" not in columns:
                connection.execute("ALTER TABLE executions ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'read_only'")
            if "context_json" not in columns:
                connection.execute("ALTER TABLE executions ADD COLUMN context_json TEXT NOT NULL DEFAULT '{}'")
            if "project_id" not in columns:
                connection.execute("ALTER TABLE executions ADD COLUMN project_id TEXT")
            if "parent_execution_id" not in columns:
                connection.execute("ALTER TABLE executions ADD COLUMN parent_execution_id TEXT")
            if "decision_status" not in columns:
                connection.execute("ALTER TABLE executions ADD COLUMN decision_status TEXT NOT NULL DEFAULT 'pending'")
            if "decision_note" not in columns:
                connection.execute("ALTER TABLE executions ADD COLUMN decision_note TEXT NOT NULL DEFAULT ''")
            if "decided_at" not in columns:
                connection.execute("ALTER TABLE executions ADD COLUMN decided_at TEXT")
            if "is_baseline" not in columns:
                connection.execute("ALTER TABLE executions ADD COLUMN is_baseline INTEGER NOT NULL DEFAULT 0")
                connection.execute("UPDATE executions SET is_baseline = 1 WHERE decision_status = 'accepted'")
            connection.execute(
                """CREATE TABLE IF NOT EXISTS projects (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
                    git_branch TEXT, created_at TEXT NOT NULL
                )"""
            )
            project_columns = {row[1] for row in connection.execute("PRAGMA table_info(projects)").fetchall()}
            if "context_json" not in project_columns:
                connection.execute("ALTER TABLE projects ADD COLUMN context_json TEXT NOT NULL DEFAULT '{}'")
            connection.execute(
                """CREATE TABLE IF NOT EXISTS strategies (
                    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL,
                    summary TEXT NOT NULL DEFAULT '', prompt TEXT NOT NULL,
                    executor_id TEXT NOT NULL, permission_mode TEXT NOT NULL DEFAULT 'read_only',
                    context_json TEXT NOT NULL DEFAULT '{}', source_execution_id TEXT,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                    FOREIGN KEY(project_id) REFERENCES projects(id)
                )"""
            )
            connection.execute(
                """CREATE TABLE IF NOT EXISTS strategy_changes (
                    id TEXT PRIMARY KEY, strategy_id TEXT NOT NULL, execution_id TEXT NOT NULL,
                    before_prompt TEXT NOT NULL, after_prompt TEXT NOT NULL,
                    reason TEXT NOT NULL, created_at TEXT NOT NULL
                )"""
            )
            strategy_columns = {row[1] for row in connection.execute("PRAGMA table_info(strategies)").fetchall()}
            if "parent_strategy_id" not in strategy_columns:
                connection.execute("ALTER TABLE strategies ADD COLUMN parent_strategy_id TEXT")
            if "strategy_kind" not in strategy_columns:
                connection.execute("ALTER TABLE strategies ADD COLUMN strategy_kind TEXT NOT NULL DEFAULT 'main'")
            if "method_summary" not in strategy_columns:
                connection.execute("ALTER TABLE strategies ADD COLUMN method_summary TEXT NOT NULL DEFAULT ''")
            if "outputs_json" not in strategy_columns:
                connection.execute("ALTER TABLE strategies ADD COLUMN outputs_json TEXT NOT NULL DEFAULT '[]'")
            if "learnings_json" not in strategy_columns:
                connection.execute("ALTER TABLE strategies ADD COLUMN learnings_json TEXT NOT NULL DEFAULT '[]'")
            connection.execute(
                """UPDATE executions SET project_id = (
                    SELECT projects.id FROM projects WHERE projects.path = executions.workspace
                ) WHERE project_id IS NULL AND EXISTS (
                    SELECT 1 FROM projects WHERE projects.path = executions.workspace
                )"""
            )
            connection.execute(
                "UPDATE executions SET status = 'interrupted', finished_at = ? WHERE status IN ('starting', 'running', 'stopping')",
                (_now(),),
            )

    def create_project(self, path: str, name: str | None = None) -> dict[str, object]:
        root = Path(path).expanduser().resolve()
        if not root.is_dir():
            raise ValueError("项目目录不存在")
        project_name = (name or root.name).strip()
        if not project_name:
            raise ValueError("项目名称不能为空")
        branch = self._git_output(str(root), ["branch", "--show-current"]) or None
        with self._connect() as connection:
            existing = connection.execute("SELECT * FROM projects WHERE path = ?", (str(root),)).fetchone()
            if existing:
                connection.execute("UPDATE projects SET name = ?, git_branch = ? WHERE id = ?", (project_name, branch, existing["id"]))
                project_id = existing["id"]
            else:
                project_id = uuid4().hex
                connection.execute(
                    "INSERT INTO projects (id,name,path,git_branch,created_at) VALUES (?,?,?,?,?)",
                    (project_id, project_name, str(root), branch, _now()),
                )
            connection.execute(
                "UPDATE executions SET project_id = ? WHERE project_id IS NULL AND workspace = ?",
                (project_id, str(root)),
            )
        return self.get_project(project_id)

    def list_projects(self) -> list[dict[str, object]]:
        with self._connect() as connection:
            rows = connection.execute("SELECT * FROM projects ORDER BY created_at ASC").fetchall()
        return [self._project_record(row) for row in rows]

    def get_project(self, project_id: str) -> dict[str, object]:
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not row:
            raise KeyError(project_id)
        return self._project_record(row)

    def delete_project(self, project_id: str) -> None:
        self.get_project(project_id)
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT id,status,log_path FROM executions WHERE project_id = ?",
                (project_id,),
            ).fetchall()
            active = [row for row in rows if row["status"] in {"starting", "running", "stopping"}]
            if active:
                raise ValueError("项目仍有运行中的任务，请先停止后再移除")
            connection.execute("DELETE FROM strategies WHERE project_id = ?", (project_id,))
            connection.execute("DELETE FROM executions WHERE project_id = ?", (project_id,))
            connection.execute("DELETE FROM projects WHERE id = ?", (project_id,))

        log_root = self.log_root.resolve()
        for row in rows:
            task_dir = Path(str(row["log_path"])).resolve().parent
            if task_dir.parent == log_root and task_dir.name == str(row["id"]):
                shutil.rmtree(task_dir, ignore_errors=True)

    @staticmethod
    def _project_record(row: sqlite3.Row) -> dict[str, object]:
        item = dict(row)
        raw_context = item.pop("context_json", "{}")
        try:
            item["context"] = json.loads(str(raw_context or "{}"))
        except json.JSONDecodeError:
            item["context"] = {}
        return item

    def update_project_context(self, project_id: str, context: dict[str, object]) -> dict[str, object]:
        self.get_project(project_id)
        context_json = json.dumps(context, ensure_ascii=False)
        if len(context_json) > 50_000:
            raise ValueError("项目资源上下文过大")
        with self._connect() as connection:
            connection.execute("UPDATE projects SET context_json = ? WHERE id = ?", (context_json, project_id))
        return self.get_project(project_id)

    @staticmethod
    def _strategy_record(row: sqlite3.Row) -> dict[str, object]:
        item = dict(row)
        raw_context = item.pop("context_json", "{}")
        raw_outputs = item.pop("outputs_json", "[]")
        raw_learnings = item.pop("learnings_json", "[]")
        try:
            item["context"] = json.loads(str(raw_context or "{}"))
        except json.JSONDecodeError:
            item["context"] = {}
        try:
            item["outputs"] = json.loads(str(raw_outputs or "[]"))
        except json.JSONDecodeError:
            item["outputs"] = []
        try:
            item["learnings"] = json.loads(str(raw_learnings or "[]"))
        except json.JSONDecodeError:
            item["learnings"] = []
        return item

    def list_strategies(self, project_id: str | None = None) -> list[dict[str, object]]:
        with self._connect() as connection:
            if project_id:
                rows = connection.execute(
                    "SELECT * FROM strategies WHERE project_id = ? ORDER BY updated_at DESC", (project_id,),
                ).fetchall()
            else:
                rows = connection.execute("SELECT * FROM strategies ORDER BY updated_at DESC").fetchall()
        return [self._strategy_record(row) for row in rows]

    def get_strategy(self, strategy_id: str) -> dict[str, object]:
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM strategies WHERE id = ?", (strategy_id,)).fetchone()
        if not row:
            raise KeyError(strategy_id)
        return self._strategy_record(row)

    def apply_strategy_prompt(
        self, strategy_id: str, execution_id: str, expected_version: str, prompt: str, reason: str,
    ) -> dict[str, object]:
        prompt, reason = prompt.strip(), reason.strip()
        if not 1 <= len(prompt) <= 8000 or not 1 <= len(reason) <= 1000:
            raise ValueError("请输入有效的标准提示词和变更说明")
        execution = self.get(execution_id)
        context = execution.get("context")
        reference = context.get("strategy") if isinstance(context, dict) else None
        if not isinstance(reference, dict) or reference.get("id") != strategy_id:
            raise ValueError("只能修改此任务关联的策略")
        strategy = self.get_strategy(strategy_id)
        if strategy["project_id"] != execution["project_id"]:
            raise ValueError("策略与任务不属于同一项目")
        previous = str(strategy["prompt"])
        if previous == prompt:
            raise ValueError("提示词没有变化")
        updated_at = _now()
        with self._connect() as connection:
            updated = connection.execute(
                """UPDATE strategies SET prompt = ?, updated_at = ?,
                context_json = json_set(context_json, '$.reusable_prompt', ?)
                WHERE id = ? AND updated_at = ?""",
                (prompt, updated_at, prompt, strategy_id, expected_version),
            )
            if not updated.rowcount:
                raise ValueError("策略版本已变化，请在 Chat 重新生成建议")
            connection.execute(
                """INSERT INTO strategy_changes
                (id, strategy_id, execution_id, before_prompt, after_prompt, reason, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (uuid4().hex, strategy_id, execution_id, previous, prompt, reason, updated_at),
            )
        return self.get_strategy(strategy_id)

    def list_strategy_changes(self, strategy_id: str) -> list[dict]:
        self.get_strategy(strategy_id)
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT * FROM strategy_changes WHERE strategy_id = ? ORDER BY created_at DESC LIMIT 50",
                (strategy_id,),
            ).fetchall()
        return [dict(row) for row in rows]

    def create_strategy(self, project_id: str, name: str, prompt: str, summary: str = "", executor_id: str = "codex", permission_mode: str = "read_only", context: dict[str, object] | None = None, source_execution_id: str | None = None, parent_strategy_id: str | None = None, strategy_kind: str = "main", method_summary: str = "", outputs: list[str] | None = None) -> dict[str, object]:
        self.get_project(project_id)
        name, prompt, summary = name.strip(), prompt.strip(), summary.strip()
        if not name:
            raise ValueError("策略名称不能为空")
        if not prompt:
            raise ValueError("策略流程不能为空")
        if executor_id not in EXECUTOR_BY_ID:
            raise ValueError("未知执行器")
        if permission_mode not in {"read_only", "workspace_write"}:
            raise ValueError("未知权限模式")
        if strategy_kind not in {"main", "child", "special"}:
            raise ValueError("未知策略类型")
        if strategy_kind != "main" and not parent_strategy_id:
            raise ValueError("子策略或特殊策略必须指定主策略")
        if parent_strategy_id:
            parent = self.get_strategy(parent_strategy_id)
            if parent.get("project_id") != project_id:
                raise ValueError("父策略不属于当前项目")
            if parent.get("strategy_kind") != "main":
                raise ValueError("子策略或特殊策略只能挂在主策略下")
        context_json = json.dumps(context or {}, ensure_ascii=False)
        if len(context_json) > 50_000:
            raise ValueError("策略资源上下文过大")
        if source_execution_id:
            source = self.get(source_execution_id)
            if source.get("project_id") != project_id:
                raise ValueError("来源任务不属于当前项目")
        strategy_id, now = uuid4().hex, _now()
        with self._connect() as connection:
            if source_execution_id:
                connection.execute("BEGIN IMMEDIATE")
                existing = connection.execute(
                    "SELECT * FROM strategies WHERE project_id = ? AND source_execution_id = ?",
                    (project_id, source_execution_id),
                ).fetchone()
                if existing:
                    return self._strategy_record(existing)
            connection.execute(
                """INSERT INTO strategies (id,project_id,name,summary,prompt,executor_id,permission_mode,context_json,source_execution_id,created_at,updated_at,parent_strategy_id,strategy_kind,method_summary,outputs_json)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (strategy_id, project_id, name, summary, prompt, executor_id, permission_mode, context_json, source_execution_id, now, now, parent_strategy_id, strategy_kind, method_summary.strip(), json.dumps(outputs or [], ensure_ascii=False)),
            )
        return self.get_strategy(strategy_id)

    def delete_strategy(self, strategy_id: str) -> None:
        strategy = self.get_strategy(strategy_id)
        with self._connect() as connection:
            if strategy.get("strategy_kind") == "main":
                connection.execute("DELETE FROM strategies WHERE parent_strategy_id = ?", (strategy_id,))
            connection.execute("DELETE FROM strategies WHERE id = ?", (strategy_id,))

    def instantiate_strategy(self, strategy_id: str) -> dict[str, object]:
        strategy = self.get_strategy(strategy_id)
        parent = self.get_strategy(str(strategy["parent_strategy_id"])) if strategy.get("parent_strategy_id") else None
        main = parent or strategy
        main_context = main.get("context") if isinstance(main.get("context"), dict) else {}
        own_context = strategy.get("context") if isinstance(strategy.get("context"), dict) else {}
        context = {**main_context, **own_context}
        main_resources = main_context.get("resources") if isinstance(main_context.get("resources"), list) else []
        own_resources = own_context.get("resources") if isinstance(own_context.get("resources"), list) else []
        resources_by_id = {
            str(item.get("id")): item for item in [*main_resources, *own_resources]
            if isinstance(item, dict) and item.get("id")
        }
        if resources_by_id:
            context["resources"] = list(resources_by_id.values())
        learnings = strategy.get("learnings") if isinstance(strategy.get("learnings"), list) else []
        context["strategy"] = {
            "id": strategy["id"], "name": strategy["name"], "kind": strategy["strategy_kind"],
            "parent_id": strategy.get("parent_strategy_id"), "main_id": main["id"], "main_name": main["name"],
            "path": [main["name"]] if main["id"] == strategy["id"] else [main["name"], strategy["name"]],
            "learning_count": len(learnings),
        }
        context["trigger"] = {"source": "manual_strategy", "label": "人工从策略发起"}
        prompt = str(strategy["prompt"])
        if parent:
            prompt = (
                f"{prompt}\n\n【继承的主策略：{main['name']}】\n{main['prompt']}\n\n"
                "本轮只针对当前子策略处理；主策略提供公共流程，子策略约束具体范围。"
            )
        if learnings:
            memory = "\n".join(
                f"- 问题：{item.get('problem', '')}\n  动作：{item.get('action', '')}\n  验证：{item.get('validation', '')}\n  结论：{item.get('conclusion', '')}"
                for item in learnings[-5:] if isinstance(item, dict)
            )
            prompt = f"{prompt}\n\n【该策略已验证的历史记忆】\n{memory}\n\n请结合历史记忆继续优化，不要无依据重复已经失败的动作。"
        previous = next((
            item for item in self.list(project_id=str(strategy["project_id"]))
            if isinstance(item.get("context"), dict)
            and isinstance(item["context"].get("strategy"), dict)
            and item["context"]["strategy"].get("id") == strategy_id
        ), None)
        return self.create(
            prompt, str(strategy["executor_id"]), permission_mode=str(strategy["permission_mode"]),
            context=context,
            project_id=str(strategy["project_id"]),
            parent_execution_id=str(previous["id"]) if previous else None,
        )

    def learn_strategy_from_execution(self, strategy_id: str, execution_id: str) -> dict[str, object]:
        strategy = self.get_strategy(strategy_id)
        execution = self.get(execution_id)
        if execution.get("status") != "completed":
            raise ValueError("只有已完成任务可以沉淀为策略记忆")
        context = execution.get("context") if isinstance(execution.get("context"), dict) else {}
        source_strategy = context.get("strategy") if isinstance(context.get("strategy"), dict) else {}
        if context.get("dispatch_snapshot") and execution.get("decision_status") != "accepted":
            raise ValueError("值班结果须经人工采用后才能沉淀为策略记忆")
        if source_strategy.get("id") != strategy_id:
            raise ValueError("任务不是由该策略生成")
        result = self.result(execution_id)
        if not result or not isinstance(result.get("decision_record"), dict):
            raise ValueError("任务缺少可沉淀的结构化结果")
        record = result["decision_record"]
        learnings = strategy.get("learnings") if isinstance(strategy.get("learnings"), list) else []
        learnings = [item for item in learnings if not isinstance(item, dict) or item.get("execution_id") != execution_id]
        learnings.append({
            "execution_id": execution_id, "created_at": _now(),
            "problem": record.get("problem", ""), "evidence": record.get("evidence", []),
            "action": record.get("action", ""), "validation": record.get("validation", ""),
            "conclusion": record.get("conclusion", ""), "workflow": context.get("workflow"),
            "reusable_prompt": context.get("reusable_prompt"),
        })
        with self._connect() as connection:
            connection.execute(
                "UPDATE strategies SET learnings_json = ?, updated_at = ? WHERE id = ?",
                (json.dumps(learnings[-50:], ensure_ascii=False), _now(), strategy_id),
            )
        return self.get_strategy(strategy_id)

    def create(self, prompt: str, executor_id: str, workspace: str | None = None, permission_mode: str = "read_only", context: dict[str, object] | None = None, project_id: str | None = None, parent_execution_id: str | None = None) -> dict[str, object]:
        prompt = prompt.strip()
        if not prompt:
            raise ValueError("任务描述不能为空")
        if executor_id not in EXECUTOR_BY_ID:
            raise ValueError("未知执行器")
        if permission_mode not in {"read_only", "workspace_write"}:
            raise ValueError("未知权限模式")
        project = self.get_project(project_id) if project_id else None
        root = Path(str(project["path"])).resolve() if project else (Path(workspace).expanduser().resolve() if workspace else Path(__file__).parents[3].resolve())
        if not root.is_dir():
            raise ValueError("工作目录不存在")
        execution_id = uuid4().hex
        created_at = _now()
        log_path = self.log_root / execution_id / "events.jsonl"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        title = prompt.splitlines()[0][:80]
        context_json = json.dumps(context or {}, ensure_ascii=False)
        if len(context_json) > 50_000:
            raise ValueError("任务上下文过大")
        with self._connect() as connection:
            connection.execute(
                "INSERT INTO executions (id,title,prompt,executor_id,workspace,status,created_at,log_path,permission_mode,context_json,project_id,parent_execution_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (execution_id, title, prompt, executor_id, str(root), "draft", created_at, str(log_path), permission_mode, context_json, project_id, parent_execution_id),
            )
        record = self.get(execution_id)
        (log_path.parent / "task.json").write_text(
            json.dumps({key: value for key, value in record.items() if key not in {"log_path"}}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return record

    def duplicate(self, execution_id: str) -> dict[str, object]:
        source = self.get(execution_id)
        context = source.get("context")
        draft_context = dict(context) if isinstance(context, dict) else {}
        draft_context.pop("dispatch_snapshot", None)
        draft_context.pop("metric_result", None)
        return self.create(
            str(source["prompt"]), str(source["executor_id"]), str(source["workspace"]),
            str(source.get("permission_mode") or "read_only"),
            draft_context,
            str(source["project_id"]) if source.get("project_id") else None,
            execution_id,
        )

    def retry(self, execution_id: str) -> dict[str, object]:
        source = self.get(execution_id)
        if source["status"] not in {"failed", "cancelled", "interrupted"}:
            raise ValueError("只有失败、已停止或中断的任务可以重试")
        return self.duplicate(execution_id)

    def update_draft(self, execution_id: str, prompt: str, executor_id: str, permission_mode: str, context: dict[str, object]) -> dict[str, object]:
        record = self.get(execution_id)
        if record["status"] != "draft":
            raise ValueError("只有任务草稿可以修改")
        prompt = prompt.strip()
        if not prompt:
            raise ValueError("任务描述不能为空")
        if executor_id not in EXECUTOR_BY_ID:
            raise ValueError("未知执行器")
        if permission_mode not in {"read_only", "workspace_write"}:
            raise ValueError("未知权限模式")
        context_json = json.dumps(context, ensure_ascii=False)
        if len(context_json) > 50_000:
            raise ValueError("任务上下文过大")
        with self._connect() as connection:
            updated = connection.execute(
                """UPDATE executions SET title = ?, prompt = ?, executor_id = ?,
                permission_mode = ?, context_json = ? WHERE id = ? AND status = 'draft'""",
                (prompt.splitlines()[0][:80], prompt, executor_id, permission_mode, context_json, execution_id),
            )
            if not updated.rowcount:
                raise ValueError("只有任务草稿可以修改")
        updated = self.get(execution_id)
        snapshot_path = Path(str(updated["log_path"])).parent / "task.json"
        snapshot_path.write_text(
            json.dumps({key: value for key, value in updated.items() if key not in {"log_path"}}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return updated

    def rename(self, execution_id: str, title: str) -> dict[str, object]:
        record = self.get(execution_id)
        title = title.strip()
        if not title:
            raise ValueError("任务名称不能为空")
        if len(title) > 80:
            raise ValueError("任务名称不能超过 80 个字符")
        root = record
        while root.get("parent_execution_id"):
            root = self.get(str(root["parent_execution_id"]))
        with self._connect() as connection:
            rows = connection.execute(
                """WITH RECURSIVE family(id) AS (
                    SELECT id FROM executions WHERE id = ?
                    UNION ALL
                    SELECT executions.id FROM executions JOIN family
                    ON executions.parent_execution_id = family.id
                ) SELECT id, log_path FROM executions WHERE id IN (SELECT id FROM family)""",
                (root["id"],),
            ).fetchall()
            connection.execute(
                """WITH RECURSIVE family(id) AS (
                    SELECT id FROM executions WHERE id = ?
                    UNION ALL
                    SELECT executions.id FROM executions JOIN family
                    ON executions.parent_execution_id = family.id
                ) UPDATE executions SET title = ? WHERE id IN (SELECT id FROM family)""",
                (root["id"], title),
            )
        for row in rows:
            updated = self.get(str(row["id"]))
            snapshot_path = Path(str(row["log_path"])).parent / "task.json"
            snapshot_path.write_text(
                json.dumps({key: value for key, value in updated.items() if key != "log_path"}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        return self.get(execution_id)

    def preflight(self, execution_id: str) -> dict[str, object]:
        record = self.get(execution_id)
        workspace = Path(str(record["workspace"]))
        definition = EXECUTOR_BY_ID.get(str(record["executor_id"]))
        executable = shutil.which(definition.command) if definition else None
        context = record.get("context")
        resources = context.get("resources", []) if isinstance(context, dict) else []
        missing_resources: list[dict[str, str]] = []
        for item in resources if isinstance(resources, list) else []:
            if not isinstance(item, dict):
                continue
            location = item.get("path") or item.get("source_location")
            if not isinstance(location, str) or not location.strip():
                continue
            candidate = Path(location).expanduser()
            if candidate.is_absolute() and not candidate.exists():
                missing_resources.append({"id": str(item.get("id") or ""), "name": str(item.get("name") or location), "path": str(candidate)})
        git_status = self._git_output(str(workspace), ["status", "--short"]) if workspace.is_dir() else ""
        checks = [
            {"id": "workspace", "label": "项目目录", "ok": workspace.is_dir(), "detail": str(workspace)},
            {"id": "executor", "label": "Agent 执行器", "ok": executable is not None, "detail": executable or (definition.name if definition else "未知执行器")},
            {"id": "resources", "label": "本地资源路径", "ok": not missing_resources, "detail": f"{len(resources) if isinstance(resources, list) else 0} 项资源 · {len(missing_resources)} 项缺失"},
        ]
        dispatch = context.get("dispatch_snapshot") if isinstance(context, dict) else None
        if record["status"] == "queued" and isinstance(dispatch, dict):
            revision = dispatch.get("git_revision")
            if revision:
                checks.append({"id": "git_revision", "label": "项目提交版本", "ok": revision == self._git_output(str(workspace), ["rev-parse", "HEAD"]), "detail": revision})
            queued_executable = dispatch.get("executor_path")
            if queued_executable:
                checks.append({"id": "executor_path", "label": "执行器路径", "ok": queued_executable == executable, "detail": queued_executable})
        warnings: list[str] = []
        if str(record.get("permission_mode")) == "workspace_write":
            warnings.append("本任务允许 Agent 修改项目文件")
        if git_status:
            warnings.append(f"项目当前已有 {len(git_status.splitlines())} 项未提交改动")
        return {
            "execution_id": execution_id,
            "ready": all(bool(item["ok"]) for item in checks),
            "checks": checks,
            "warnings": warnings,
            "missing_resources": missing_resources,
            "git_status": git_status,
        }

    def update_decision(self, execution_id: str, status: str, note: str = "") -> dict[str, object]:
        record = self.get(execution_id)
        if status not in {"pending", "accepted", "rejected"}:
            raise ValueError("未知决策状态")
        context = record.get("context")
        if isinstance(context, dict) and context.get("dispatch_snapshot") and status == "accepted" and record["status"] != "completed":
            raise ValueError("只有执行完成的值班任务可以采用为基准")
        note = note.strip()
        if len(note) > 500:
            raise ValueError("决策说明不能超过 500 字")
        decided_at = _now() if status != "pending" or note else None
        with self._connect() as connection:
            if status == "accepted":
                root_id = execution_id
                parent_id = record.get("parent_execution_id")
                while parent_id:
                    parent = self.get(str(parent_id))
                    root_id = str(parent["id"])
                    parent_id = parent.get("parent_execution_id")
                connection.execute(
                    """WITH RECURSIVE family(id) AS (
                        SELECT id FROM executions WHERE id = ?
                        UNION ALL
                        SELECT executions.id FROM executions JOIN family
                        ON executions.parent_execution_id = family.id
                    ) UPDATE executions SET is_baseline = 0 WHERE id IN (SELECT id FROM family)""",
                    (root_id,),
                )
            connection.execute(
                "UPDATE executions SET decision_status = ?, decision_note = ?, decided_at = ?, is_baseline = ? WHERE id = ?",
                (status, note, decided_at, 1 if status == "accepted" else 0, execution_id),
            )
        return self.get(execution_id)

    def update_file_review(self, execution_id: str, path: str, status: str) -> dict[str, object]:
        if status not in {"pending", "approved", "rejected"}:
            raise ValueError("未知文件审核状态")
        result = self.result(execution_id)
        if result is None:
            raise ValueError("任务尚未生成执行结果")
        details = result.get("change_details") or []
        valid_paths = {str(item.get("path")) for item in details if isinstance(item, dict) and item.get("path")}
        if path not in valid_paths:
            raise ValueError("文件不属于本次任务改动")
        reviews = result.get("file_reviews") if isinstance(result.get("file_reviews"), dict) else {}
        reviews = dict(reviews)
        if status == "pending":
            reviews.pop(path, None)
        else:
            reviews[path] = {"status": status, "reviewed_at": _now()}
        result["file_reviews"] = reviews
        result_path = Path(str(self.get(execution_id)["log_path"])).parent / "result.json"
        result_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        return result

    @staticmethod
    def _record(row: sqlite3.Row) -> dict[str, object]:
        item = dict(row)
        raw_context = item.pop("context_json", "{}")
        try:
            item["context"] = json.loads(str(raw_context or "{}"))
        except json.JSONDecodeError:
            item["context"] = {}
        context = item["context"]
        if isinstance(context, dict) and context.get("dispatch_snapshot") and item.get("decision_status") in {None, "pending"}:
            if item["status"] == "completed":
                metric_result = context.get("metric_result")
                if not isinstance(metric_result, dict):
                    item["handoff_reason"] = "CLI 已完成执行，请核对验收条件和验证证据后决定是否采用。"
                elif not metric_result.get("passed"):
                    item["handoff_reason"] = metric_result["detail"]
            elif item["status"] in {"failed", "interrupted"}:
                item["handoff_reason"] = item.get("error") or "值班任务未完成，请检查运行环境后重试。"
        return item

    def list(self, limit: int = 50, project_id: str | None = None) -> list[dict[str, object]]:
        with self._connect() as connection:
            if project_id:
                rows = connection.execute("SELECT * FROM executions WHERE project_id = ? ORDER BY created_at DESC LIMIT ?", (project_id, limit)).fetchall()
            else:
                rows = connection.execute("SELECT * FROM executions ORDER BY created_at DESC LIMIT ?", (limit,)).fetchall()
        return [self._record(row) for row in rows]

    def families(self, project_id: str, limit: int = 50) -> list[dict[str, object]]:
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT * FROM executions WHERE project_id = ? ORDER BY created_at ASC",
                (project_id,),
            ).fetchall()
        records = [self._record(row) for row in rows]
        by_id = {str(item["id"]): item for item in records}
        grouped: dict[str, list[dict[str, object]]] = {}
        for record in records:
            root = record
            visited: set[str] = set()
            while root.get("parent_execution_id") and str(root["parent_execution_id"]) in by_id and str(root["id"]) not in visited:
                visited.add(str(root["id"]))
                root = by_id[str(root["parent_execution_id"])]
            grouped.setdefault(str(root["id"]), []).append(record)
        families: list[dict[str, object]] = []
        for root_id, versions in grouped.items():
            versions.sort(key=lambda item: str(item["created_at"]))
            root, latest = by_id[root_id], versions[-1]
            baseline = next((item for item in reversed(versions) if item.get("is_baseline")), None)
            families.append({
                "id": root_id,
                "title": root["title"],
                "version_count": len(versions),
                "version_ids": [item["id"] for item in versions],
                "latest_id": latest["id"],
                "latest_status": latest["status"],
                "latest_created_at": latest["created_at"],
                "baseline_id": baseline["id"] if baseline else None,
                "baseline_version": versions.index(baseline) + 1 if baseline else None,
                "running_count": sum(item["status"] in {"starting", "running", "stopping"} for item in versions),
                "executor_id": latest["executor_id"],
                "permission_mode": latest.get("permission_mode") or "read_only",
            })
        families.sort(key=lambda item: str(item["latest_created_at"]), reverse=True)
        return families[:limit]

    def get(self, execution_id: str) -> dict[str, object]:
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM executions WHERE id = ?", (execution_id,)).fetchone()
        if not row:
            raise KeyError(execution_id)
        return self._record(row)

    def delete(self, execution_id: str) -> None:
        record = self.get(execution_id)
        if record.get("status") in {"queued", "starting", "running", "stopping"}:
            raise ValueError("运行中的任务不能删除，请先停止任务")
        with self._connect() as connection:
            strategy_rows = connection.execute("SELECT id,learnings_json FROM strategies").fetchall()
            for strategy_row in strategy_rows:
                try:
                    learnings = json.loads(str(strategy_row["learnings_json"] or "[]"))
                except json.JSONDecodeError:
                    learnings = []
                retained = [item for item in learnings if not isinstance(item, dict) or item.get("execution_id") != execution_id]
                if len(retained) != len(learnings):
                    connection.execute(
                        "UPDATE strategies SET learnings_json = ?, updated_at = ? WHERE id = ?",
                        (json.dumps(retained, ensure_ascii=False), _now(), strategy_row["id"]),
                    )
            connection.execute(
                "UPDATE executions SET parent_execution_id = ? WHERE parent_execution_id = ?",
                (record.get("parent_execution_id"), execution_id),
            )
            connection.execute("DELETE FROM executions WHERE id = ?", (execution_id,))
        task_dir = Path(str(record["log_path"])).parent
        if task_dir.is_dir() and task_dir.parent.resolve() == self.log_root.resolve():
            shutil.rmtree(task_dir)

    def _command(self, record: dict[str, object]) -> list[str]:
        definition = EXECUTOR_BY_ID[str(record["executor_id"])]
        executable = shutil.which(definition.command)
        if not executable:
            raise ValueError(f"{definition.name} 当前不可用")
        prompt, workspace = str(record["prompt"]), str(record["workspace"])
        context = record.get("context")
        workflow = context.get("workflow") if isinstance(context, dict) and context.get("dispatch_snapshot") else None
        if isinstance(workflow, dict) and workflow.get("metric") is not None:
            path, key, _, _ = self._metric_rule(workflow["metric"])
            prompt += (
                f"\n\n【指标证据】运行项目评测后，将结果写到项目相对路径 {path}。"
                f"JSON 必须包含 execution_id={record['id']} 和数字字段 {key}。"
                "只记录评测得到的值，评测无法完成时不要生成替代指标。"
            )

        context = record.get("context")
        if isinstance(context, dict) and context:
            prompt = (
                "以下是 VisPraxis 为本次任务生成的只读资源上下文快照。"
                "它只用于定位资源，不代表必须读取全部内容。\n"
                f"<vispraxis_context>\n{json.dumps(context, ensure_ascii=False, indent=2)}\n</vispraxis_context>\n\n"
                f"用户任务：\n{prompt}"
            )
        permission_mode = str(record.get("permission_mode") or "read_only")
        if definition.id == "codex":
            command = [executable, "exec", "--json", "--color", "never"]
            if permission_mode == "workspace_write":
                command.append("--approve-for-me")
            else:
                command.extend(["--sandbox", "read-only"])
            return [*command, "-C", workspace, prompt]
        if definition.id == "claude":
            return [executable, "--print", "--output-format", "stream-json", "--verbose", "--permission-mode", "plan" if permission_mode == "read_only" else "default", prompt]
        raise ValueError(f"{definition.name} 尚未配置启动协议")

    def converse(self, executor_id: str, project_id: str, instructions: str, context: dict, execution_id: str | None = None) -> tuple[str, bool]:
        if executor_id not in {"codex", "claude"}:
            raise ValueError("该执行器尚未接入会话协议")
        project = self.get_project(project_id)
        workspace = str(project["path"])
        if not Path(workspace).is_dir():
            raise ValueError("项目目录不可访问")
        command = self._command({
            "executor_id": executor_id, "workspace": workspace,
            "permission_mode": "read_only", "prompt": instructions, "context": context,
        })
        session_file = None
        if execution_id:
            execution = self.get(execution_id)
            if execution.get("project_id") != project_id:
                raise ValueError("此会话不属于当前项目")
            session_file = Path(str(execution["log_path"])).parent / f"chat-{executor_id}.json"
        session_id = None
        if session_file and session_file.is_file():
            saved = json.loads(session_file.read_text(encoding="utf-8"))
            if saved.get("workspace") == workspace:
                session_id = saved.get("session_id")
        if session_id:
            if executor_id == "codex":
                command = [
                    command[0], "exec", "resume", "--json",
                    "-c", 'sandbox_mode="read-only"', session_id, command[-1],
                ]
            else:
                command[-1:-1] = ["--resume", session_id]

        try:
            result = subprocess.run(
                command, cwd=workspace, stdin=subprocess.DEVNULL, capture_output=True,
                encoding="utf-8", errors="replace", timeout=120, check=False,
            )
        except subprocess.TimeoutExpired as error:
            raise ValueError("CLI 对话超时，请缩小本轮问题范围后重试") from error
        except OSError as error:
            raise ValueError("无法启动所选 CLI") from error
        if result.returncode:
            detail = result.stderr.strip()
            if not detail:
                for line in reversed(result.stdout.splitlines()):
                    try:
                        event = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(event, dict) and event.get("type") == "error":
                        detail = str(event.get("message") or "")
                        break
            raise ValueError(f"CLI 对话失败（退出码 {result.returncode}）{f'：{detail[-500:]}' if detail else ''}")
        messages = []
        returned_session_id = session_id
        for line in result.stdout.splitlines():
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(event, dict):
                continue
            if event.get("type") == "thread.started":
                returned_session_id = event.get("thread_id") or returned_session_id
            elif executor_id == "claude":
                returned_session_id = event.get("session_id") or returned_session_id
            message = self._event_text(event)
            if message.strip():
                messages.append(message)
        if not messages:
            raise ValueError("CLI 未返回可读的对话内容")
        if session_file and isinstance(returned_session_id, str) and returned_session_id:
            temporary = session_file.with_name(f"{session_file.name}.{uuid4().hex}.tmp")
            temporary.write_text(json.dumps({"workspace": workspace, "session_id": returned_session_id}), encoding="utf-8")
            temporary.replace(session_file)
        return messages[-1], bool(session_id)

    def enqueue(self, execution_id: str, dataset_manifest: Callable[[dict], list[dict]] | None = None) -> dict[str, object]:
        record = self.get(execution_id)
        context = record.get("context")
        workflow = context.get("workflow") if isinstance(context, dict) else None
        if not isinstance(workflow, dict):
            raise ValueError("请先配置执行步骤、验收条件和转人工条件")
        steps = workflow.get("steps")
        if (
            not isinstance(steps, list)
            or not steps
            or any(not isinstance(step, str) or not step.strip() for step in steps)
            or any(not isinstance(workflow.get(field), str) or not workflow[field].strip() for field in ("acceptance", "handoff"))
        ):
            raise ValueError("请填写执行步骤、验收条件和转人工条件")
        metric = workflow.get("metric")
        if metric is not None:
            self._metric_rule(metric)
        workspace = str(record["workspace"])
        definition = EXECUTOR_BY_ID[str(record["executor_id"])]
        snapshot = {
            "queued_at": _now(),
            "git_revision": self._git_output(workspace, ["rev-parse", "HEAD"]) or None,
            "git_status": self._git_output(workspace, ["status", "--short"]),
            "executor_path": shutil.which(definition.command),
        }
        if dataset_manifest is not None:
            snapshot["datasets"] = dataset_manifest(context)
        original_context = json.dumps(context, ensure_ascii=False)
        queued_context = json.dumps({**context, "dispatch_snapshot": snapshot}, ensure_ascii=False)
        if len(queued_context) > 50_000:
            raise ValueError("任务上下文过大")
        with self._connect() as connection:
            updated = connection.execute(
                """UPDATE executions SET status = 'queued', context_json = ?
                WHERE id = ? AND status = 'draft' AND context_json = ?
                AND prompt = ? AND executor_id = ? AND permission_mode = ?""",
                (queued_context, execution_id, original_context, record["prompt"], record["executor_id"], record["permission_mode"]),
            )
            if not updated.rowcount:
                raise ValueError("草稿已变更，请重新打开后投递")
        return self.get(execution_id)

    @staticmethod
    def _metric_rule(metric: object) -> tuple[Path, str, str, float]:
        if not isinstance(metric, dict):
            raise ValueError("指标规则格式无效")
        filename, key = metric.get("file"), metric.get("key")
        operator, threshold = metric.get("operator"), metric.get("threshold")
        if not isinstance(filename, str) or not filename.strip() or not isinstance(key, str) or not key.strip() or key == "execution_id":
            raise ValueError("请填写指标文件和指标字段")
        path = Path(filename)
        if path.anchor or ".." in path.parts or path.suffix.lower() != ".json":
            raise ValueError("指标文件必须是项目内的相对 JSON 路径")
        if operator not in (">=", "<=") or type(threshold) not in (int, float) or not math.isfinite(threshold):
            raise ValueError("请选择比较方式并填写有限的数字阈值")
        return path, key, operator, threshold

    def _evaluate_metric(self, record: dict[str, object]) -> dict[str, object] | None:
        context = record.get("context")
        workflow = context.get("workflow") if isinstance(context, dict) and context.get("dispatch_snapshot") else None
        metric = workflow.get("metric") if isinstance(workflow, dict) else None
        if metric is None:
            return None
        try:
            path, key, operator, threshold = self._metric_rule(metric)
            workspace = Path(str(record["workspace"])).resolve()
            target = (workspace / path).resolve()
            if not target.is_relative_to(workspace):
                raise ValueError("指标文件解析到了项目目录之外")
            with target.open("rb") as stream:
                raw = stream.read(65_537)
            if len(raw) > 65_536:
                raise ValueError("指标文件超过 64 KiB")
            payload = json.loads(raw)
            if not isinstance(payload, dict) or payload.get("execution_id") != record["id"]:
                raise ValueError("指标文件的 execution_id 与当前任务不匹配")
            value = payload.get(key)
            if type(value) not in (int, float) or not math.isfinite(value):
                raise ValueError("指标缺失或不是有限数字")
            passed = value >= threshold if operator == ">=" else value <= threshold
            detail = f"{key} 实测 {value}，要求 {operator} {threshold}"
            return {"passed": passed, "detail": detail, "value": value}
        except (OSError, OverflowError):
            return {"passed": False, "detail": "无法读取本轮指标文件或指标数值超出支持范围"}
        except (ValueError, RuntimeError) as error:
            return {"passed": False, "detail": f"指标验收未完成：{error}"}

    def dispatch_queued(self, dataset_manifest: Callable[[dict], list[dict]] | None = None) -> None:
        with self._connect() as connection:
            row = connection.execute(
                """SELECT id FROM executions WHERE status = 'queued'
                AND NOT EXISTS (SELECT 1 FROM executions WHERE status IN ('starting', 'running', 'stopping'))
                ORDER BY COALESCE(json_extract(context_json, '$.dispatch_snapshot.queued_at'), created_at), id LIMIT 1"""
            ).fetchone()
        if not row:
            return
        execution_id = str(row["id"])
        try:
            if dataset_manifest is not None:
                context = self.get(execution_id)["context"]
                saved = context.get("dispatch_snapshot", {}).get("datasets")
                if saved and saved != dataset_manifest(context):
                    raise ValueError("数据集版本内容在投递后发生变化，请确认数据后重新投递")
            self.start(execution_id, expected_status="queued")
        except Exception as error:
            with self._connect() as connection:
                connection.execute(
                    """UPDATE executions SET status = 'failed', finished_at = ?, error = ?
                    WHERE id = ? AND status = 'queued'""",
                    (_now(), str(error), execution_id),
                )

    def start(self, execution_id: str, expected_status: str = "draft") -> dict[str, object]:
        record = self.get(execution_id)
        if record["status"] != expected_status:
            raise ValueError("任务状态已改变，无法启动")
        preflight = self.preflight(execution_id)
        if not preflight["ready"]:
            failed = [str(item["label"]) for item in preflight["checks"] if not item["ok"]]
            raise ValueError(f"运行前检查未通过：{'、'.join(failed)}")
        command = self._command(record)
        self._write_workspace_snapshot(record, "before.json")
        with self._connect() as connection:
            claimed = connection.execute(
                "UPDATE executions SET status = 'starting', started_at = ?, error = NULL WHERE id = ? AND status = ?",
                (_now(), execution_id, expected_status),
            )
            if not claimed.rowcount:
                raise ValueError("任务状态已改变，无法启动")
        try:
            process = subprocess.Popen(
                command, cwd=str(record["workspace"]), stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                encoding="utf-8", errors="replace", bufsize=1,
            )
        except Exception as error:
            self._finish(execution_id, "failed", None, str(error))
            raise
        with self._lock:
            self._processes[execution_id] = process
        with self._connect() as connection:
            connection.execute("UPDATE executions SET status = 'running' WHERE id = ?", (execution_id,))
        threading.Thread(target=self._collect, args=(execution_id, process, Path(str(record["log_path"]))), daemon=True).start()
        return self.get(execution_id)

    def _collect(self, execution_id: str, process: subprocess.Popen[str], log_path: Path) -> None:
        try:
            with log_path.open("a", encoding="utf-8") as stream:
                if process.stdout:
                    for line in process.stdout:
                        stream.write(line)
                        stream.flush()
            exit_code = process.wait()
            current = self.get(execution_id)
            status = "cancelled" if current["status"] == "stopping" else ("completed" if exit_code == 0 else "failed")
            metric_result = self._evaluate_metric(current) if status == "completed" else None
            self._finish(execution_id, status, exit_code, None if exit_code == 0 else f"执行器退出码 {exit_code}", metric_result)
            self._write_result(execution_id)
            context = current.get("context")
            authorization = context.get("authorization") if isinstance(context, dict) else None
            if metric_result and metric_result.get("passed") and isinstance(authorization, dict) and authorization.get("mode") == "autonomous":
                self.update_decision(execution_id, "accepted", "按本次授权和指标规则自动验收")
        except Exception as error:
            self._finish(execution_id, "failed", None, str(error))
            self._write_result(execution_id)
        finally:
            with self._lock:
                self._processes.pop(execution_id, None)

    def _finish(self, execution_id: str, status: str, exit_code: int | None, error: str | None, metric_result: dict[str, object] | None = None) -> None:
        with self._connect() as connection:
            connection.execute(
                "UPDATE executions SET status = ?, finished_at = ?, exit_code = ?, error = ? WHERE id = ?",
                (status, _now(), exit_code, error, execution_id),
            )
            if metric_result is not None:
                connection.execute(
                    "UPDATE executions SET context_json = json_set(context_json, '$.metric_result', json(?)) WHERE id = ?",
                    (json.dumps(metric_result, ensure_ascii=False), execution_id),
                )

    def cancel(self, execution_id: str) -> dict[str, object]:
        record = self.get(execution_id)
        if record["status"] == "queued":
            with self._connect() as connection:
                cancelled = connection.execute(
                    "UPDATE executions SET status = 'cancelled', finished_at = ? WHERE id = ? AND status = 'queued'",
                    (_now(), execution_id),
                )
                if not cancelled.rowcount:
                    raise ValueError("任务状态已改变，请刷新后重试")
            return self.get(execution_id)
        if record["status"] not in {"starting", "running"}:
            raise ValueError("当前任务未在运行")
        with self._lock:
            process = self._processes.get(execution_id)
        if not process:
            raise ValueError("运行进程已经离线")
        with self._connect() as connection:
            connection.execute("UPDATE executions SET status = 'stopping' WHERE id = ?", (execution_id,))
        process.terminate()
        return self.get(execution_id)

    def events(self, execution_id: str, tail: int = 200) -> list[object]:
        record = self.get(execution_id)
        path = Path(str(record["log_path"]))
        if not path.exists():
            return []
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()[-tail:]
        events: list[object] = []
        for line in lines:
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                events.append({"type": "output", "text": line})
        return events

    def _git_output(self, workspace: str, arguments: list[str]) -> str:
        if not (Path(workspace) / ".git").exists():
            return ""
        try:
            result = subprocess.run(
                ["git", "-C", workspace, *arguments], capture_output=True,
                text=True, encoding="utf-8", errors="replace", timeout=15, check=False,
            )
            return result.stdout.rstrip()
        except (OSError, subprocess.TimeoutExpired):
            return ""

    def _write_workspace_snapshot(self, record: dict[str, object], filename: str) -> dict[str, object]:
        workspace = str(record["workspace"])
        git_status = self._git_output(workspace, ["status", "--short"])
        changed_files = []
        for line in git_status.splitlines():
            path = line[3:].strip() if len(line) > 3 else ""
            if " -> " in path:
                path = path.split(" -> ", 1)[1]
            if path:
                changed_files.append(path)
        snapshot = {
            "captured_at": _now(),
            "workspace": workspace,
            "git_status": git_status,
            "changed_files": changed_files,
            "file_hashes": {
                path: hashlib.sha256((Path(workspace) / path).read_bytes()).hexdigest()
                for path in changed_files
                if (Path(workspace) / path).is_file()
            },
            "diff_stat": self._git_output(workspace, ["diff", "--stat"]),
        }
        path = Path(str(record["log_path"])).parent / filename
        path.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
        return snapshot

    @staticmethod
    def _event_text(event: object) -> str:
        if not isinstance(event, dict):
            return ""
        if isinstance(event.get("result"), str):
            return str(event["result"])
        item = event.get("item")
        if isinstance(item, dict) and item.get("type") in {"agent_message", "assistant_message"}:
            return str(item.get("text") or item.get("content") or "")
        message = event.get("message")
        if isinstance(message, dict):
            content = message.get("content")
            if isinstance(content, list):
                texts = [str(block.get("text")) for block in content if isinstance(block, dict) and block.get("type") == "text" and block.get("text")]
                return "\n".join(texts)
        if event.get("type") == "output" and isinstance(event.get("text"), str):
            return str(event["text"])
        return ""

    def _write_result(self, execution_id: str) -> dict[str, object]:
        record = self.get(execution_id)
        before_path = Path(str(record["log_path"])).parent / "before.json"
        before = json.loads(before_path.read_text(encoding="utf-8")) if before_path.exists() else {}
        after = self._write_workspace_snapshot(record, "after.json")
        events = self.events(execution_id, 1000)
        messages = [text for event in events if (text := self._event_text(event))]
        before_files = set(before.get("changed_files") or [])
        after_files = set(after.get("changed_files") or [])
        before_hashes = before.get("file_hashes") or {}
        after_hashes = after.get("file_hashes") or {}
        changed_by_execution = sorted(
            path for path in before_files | after_files
            if before_hashes.get(path) != after_hashes.get(path)
        )
        final_message = messages[-1] if messages else ""
        result = {
            "execution_id": execution_id,
            "status": record["status"],
            "exit_code": record["exit_code"],
            "final_message": final_message,
            "event_count": len(events),
            "changed_files": sorted(after_files),
            "newly_changed_files": sorted(after_files - before_files),
            "changed_by_execution": changed_by_execution,
            "diff_stat": after.get("diff_stat", ""),
            "before": before,
            "after": after,
            "finished_at": record["finished_at"],
            "error": record["error"],
        }
        result["change_details"] = self._build_change_details(result)
        result.update(self._collect_diff_patch(str(record["workspace"]), changed_by_execution))
        result["decision_record"] = self._build_decision_record(record, result)
        result_path = Path(str(record["log_path"])).parent / "result.json"
        result_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        return result

    def result(self, execution_id: str) -> dict[str, object] | None:
        record = self.get(execution_id)
        result_path = Path(str(record["log_path"])).parent / "result.json"
        if result_path.exists():
            result = json.loads(result_path.read_text(encoding="utf-8"))
            migrated = False
            if "change_details" not in result:
                result["change_details"] = self._build_change_details(result)
                migrated = True
            if "decision_record" not in result:
                result["decision_record"] = self._build_decision_record(record, result)
                migrated = True
            if migrated:
                result_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
            return result
        if record["status"] in {"completed", "failed", "cancelled", "interrupted"}:
            return self._write_result(execution_id)
        return None

    def _collect_diff_patch(self, workspace: str, paths: list[str]) -> dict[str, object]:
        selected = paths[:MAX_DIFF_PATCH_FILES]
        patch = self._git_output(
            workspace,
            ["diff", "--no-ext-diff", "--unified=3", "--", *selected],
        ) if selected else ""
        truncated = len(paths) > MAX_DIFF_PATCH_FILES or len(patch) > MAX_DIFF_PATCH_CHARS
        if len(patch) > MAX_DIFF_PATCH_CHARS:
            patch = patch[:MAX_DIFF_PATCH_CHARS].rstrip() + "\n…差异内容已截断…"
        return {
            "diff_patch": patch,
            "diff_patch_truncated": truncated,
            "diff_patch_file_count": len(selected),
        }

    @staticmethod
    def _build_change_details(result: dict[str, object]) -> list[dict[str, object]]:
        before = result.get("before") if isinstance(result.get("before"), dict) else {}
        after = result.get("after") if isinstance(result.get("after"), dict) else {}
        before_hashes = before.get("file_hashes", {}) if isinstance(before, dict) else {}
        after_hashes = after.get("file_hashes", {}) if isinstance(after, dict) else {}
        before_hashes = before_hashes if isinstance(before_hashes, dict) else {}
        after_hashes = after_hashes if isinstance(after_hashes, dict) else {}
        changed = result.get("changed_by_execution") or result.get("newly_changed_files") or []
        details: list[dict[str, object]] = []
        for path in changed if isinstance(changed, list) else []:
            name = str(path)
            before_hash = before_hashes.get(name)
            after_hash = after_hashes.get(name)
            kind = "modified"
            if not before_hash and after_hash:
                kind = "created"
            elif before_hash and not after_hash:
                kind = "deleted"
            details.append({
                "path": name,
                "kind": kind,
                "before_hash": str(before_hash) if before_hash else None,
                "after_hash": str(after_hash) if after_hash else None,
            })
        return details

    @staticmethod
    def _build_decision_record(record: dict[str, object], result: dict[str, object]) -> dict[str, object]:
        context = record.get("context")
        resources = context.get("resources", []) if isinstance(context, dict) else []
        changed = result.get("changed_by_execution") or result.get("newly_changed_files") or []
        changed_count = len(changed) if isinstance(changed, list) else 0
        event_count = int(result.get("event_count") or 0)
        succeeded = record["status"] == "completed" and record["exit_code"] == 0
        return {
            "problem": str(record["prompt"]),
            "evidence": [
                f"本次附加 {len(resources) if isinstance(resources, list) else 0} 项资源上下文",
                f"执行过程记录 {event_count} 条事件",
                f"工作区由本次任务实际改动 {changed_count} 个文件",
            ],
            "action": (
                f"使用 {record['executor_id']} 执行，并修改 {changed_count} 个文件"
                if str(record.get("permission_mode")) == "workspace_write"
                else f"使用 {record['executor_id']} 进行只读分析"
            ),
            "validation": (
                "执行器正常退出，任务已完成"
                if succeeded
                else f"任务状态为 {record['status']}，退出码 {record['exit_code'] if record['exit_code'] is not None else '-'}"
            ),
            "conclusion": str(result.get("final_message") or record.get("error") or "未生成结论"),
        }

    def lineage(self, execution_id: str, limit: int = 20) -> list[dict[str, object]]:
        root_id = execution_id
        current_id: str | None = execution_id
        visited: set[str] = set()
        while current_id and current_id not in visited:
            visited.add(current_id)
            record = self.get(current_id)
            root_id = current_id
            parent = record.get("parent_execution_id")
            current_id = str(parent) if parent else None
        with self._connect() as connection:
            rows = connection.execute(
                """WITH RECURSIVE family AS (
                    SELECT * FROM executions WHERE id = ?
                    UNION ALL
                    SELECT executions.* FROM executions JOIN family
                    ON executions.parent_execution_id = family.id
                ) SELECT * FROM family ORDER BY created_at ASC LIMIT ?""",
                (root_id, limit),
            ).fetchall()
        chain: list[dict[str, object]] = []
        for row in rows:
            record = self._record(row)
            result = self.result(str(record["id"]))
            resources = record.get("context", {}).get("resources", []) if isinstance(record.get("context"), dict) else []
            chain.append({
                "id": record["id"],
                "title": record["title"],
                "status": record["status"],
                "created_at": record["created_at"],
                "finished_at": record.get("finished_at"),
                "executor_id": record["executor_id"],
                "permission_mode": record.get("permission_mode"),
                "resource_count": len(resources) if isinstance(resources, list) else 0,
                "decision_status": record.get("decision_status") or "pending",
                "is_baseline": bool(record.get("is_baseline")),
                "exit_code": result.get("exit_code") if result else None,
                "changed_count": len(result.get("changed_by_execution") or result.get("newly_changed_files") or []) if result else 0,
                "is_current": record["id"] == execution_id,
            })
        return chain

    def comparison(self, execution_id: str) -> dict[str, object] | None:
        current = self.get(execution_id)
        parent_id = current.get("parent_execution_id")
        if not parent_id:
            return None
        parent = self.get(str(parent_id))
        current_result = self.result(execution_id)
        parent_result = self.result(str(parent_id))

        def resources(record: dict[str, object]) -> dict[str, dict[str, object]]:
            context = record.get("context")
            values = context.get("resources", []) if isinstance(context, dict) else []
            return {
                str(item.get("id")): item
                for item in values
                if isinstance(item, dict) and item.get("id")
            }

        current_resources = resources(current)
        parent_resources = resources(parent)
        added_ids = current_resources.keys() - parent_resources.keys()
        removed_ids = parent_resources.keys() - current_resources.keys()

        def result_summary(result: dict[str, object] | None, record: dict[str, object]) -> dict[str, object]:
            return {
                "status": record["status"],
                "exit_code": result.get("exit_code") if result else None,
                "changed_count": len(result.get("changed_by_execution") or result.get("newly_changed_files") or []) if result else 0,
                "event_count": result.get("event_count", 0) if result else 0,
                "final_message": result.get("final_message", "") if result else "",
            }

        return {
            "current_id": execution_id,
            "parent_id": parent_id,
            "prompt_changed": current["prompt"] != parent["prompt"],
            "executor_changed": current["executor_id"] != parent["executor_id"],
            "permission_changed": current.get("permission_mode") != parent.get("permission_mode"),
            "resources_added": [current_resources[item_id] for item_id in sorted(added_ids)],
            "resources_removed": [parent_resources[item_id] for item_id in sorted(removed_ids)],
            "parent": result_summary(parent_result, parent),
            "current": result_summary(current_result, current),
        }


execution_store = ExecutionStore()
