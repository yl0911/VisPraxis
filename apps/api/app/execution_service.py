from __future__ import annotations

import json
import hashlib
import os
import shutil
import sqlite3
import subprocess
import threading
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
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
        try:
            item["context"] = json.loads(str(raw_context or "{}"))
        except json.JSONDecodeError:
            item["context"] = {}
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

    def create_strategy(self, project_id: str, name: str, prompt: str, summary: str = "", executor_id: str = "codex", permission_mode: str = "read_only", context: dict[str, object] | None = None, source_execution_id: str | None = None) -> dict[str, object]:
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
        context_json = json.dumps(context or {}, ensure_ascii=False)
        if len(context_json) > 50_000:
            raise ValueError("策略资源上下文过大")
        if source_execution_id:
            source = self.get(source_execution_id)
            if source.get("project_id") != project_id:
                raise ValueError("来源任务不属于当前项目")
        strategy_id, now = uuid4().hex, _now()
        with self._connect() as connection:
            connection.execute(
                """INSERT INTO strategies (id,project_id,name,summary,prompt,executor_id,permission_mode,context_json,source_execution_id,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                (strategy_id, project_id, name, summary, prompt, executor_id, permission_mode, context_json, source_execution_id, now, now),
            )
        return self.get_strategy(strategy_id)

    def delete_strategy(self, strategy_id: str) -> None:
        self.get_strategy(strategy_id)
        with self._connect() as connection:
            connection.execute("DELETE FROM strategies WHERE id = ?", (strategy_id,))

    def instantiate_strategy(self, strategy_id: str) -> dict[str, object]:
        strategy = self.get_strategy(strategy_id)
        context = dict(strategy.get("context") if isinstance(strategy.get("context"), dict) else {})
        context["strategy"] = {"id": strategy["id"], "name": strategy["name"]}
        return self.create(
            str(strategy["prompt"]), str(strategy["executor_id"]), permission_mode=str(strategy["permission_mode"]),
            context=context,
            project_id=str(strategy["project_id"]),
        )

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
        return self.create(
            str(source["prompt"]), str(source["executor_id"]), str(source["workspace"]),
            str(source.get("permission_mode") or "read_only"),
            source.get("context") if isinstance(source.get("context"), dict) else {},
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
            connection.execute(
                """UPDATE executions SET title = ?, prompt = ?, executor_id = ?,
                permission_mode = ?, context_json = ? WHERE id = ?""",
                (prompt.splitlines()[0][:80], prompt, executor_id, permission_mode, context_json, execution_id),
            )
        updated = self.get(execution_id)
        snapshot_path = Path(str(updated["log_path"])).parent / "task.json"
        snapshot_path.write_text(
            json.dumps({key: value for key, value in updated.items() if key not in {"log_path"}}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return updated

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

    def _command(self, record: dict[str, object]) -> list[str]:
        definition = EXECUTOR_BY_ID[str(record["executor_id"])]
        executable = shutil.which(definition.command)
        if not executable:
            raise ValueError(f"{definition.name} 当前不可用")
        prompt, workspace = str(record["prompt"]), str(record["workspace"])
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
            command = [executable, "exec", "--json", "--color", "never", "--sandbox", "read-only" if permission_mode == "read_only" else "workspace-write"]
            if permission_mode == "workspace_write":
                command.append("--approve-for-me")
            return [*command, "-C", workspace, prompt]
        if definition.id == "claude":
            return [executable, "--print", "--output-format", "stream-json", "--verbose", "--permission-mode", "plan" if permission_mode == "read_only" else "default", prompt]
        raise ValueError(f"{definition.name} 尚未配置启动协议")

    def start(self, execution_id: str) -> dict[str, object]:
        record = self.get(execution_id)
        if record["status"] != "draft":
            raise ValueError("只有任务草稿可以启动")
        preflight = self.preflight(execution_id)
        if not preflight["ready"]:
            failed = [str(item["label"]) for item in preflight["checks"] if not item["ok"]]
            raise ValueError(f"运行前检查未通过：{'、'.join(failed)}")
        command = self._command(record)
        self._write_workspace_snapshot(record, "before.json")
        with self._connect() as connection:
            connection.execute("UPDATE executions SET status = 'starting', started_at = ?, error = NULL WHERE id = ?", (_now(), execution_id))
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
            self._finish(execution_id, status, exit_code, None if exit_code == 0 else f"执行器退出码 {exit_code}")
            self._write_result(execution_id)
        except Exception as error:
            self._finish(execution_id, "failed", None, str(error))
            self._write_result(execution_id)
        finally:
            with self._lock:
                self._processes.pop(execution_id, None)

    def _finish(self, execution_id: str, status: str, exit_code: int | None, error: str | None) -> None:
        with self._connect() as connection:
            connection.execute(
                "UPDATE executions SET status = ?, finished_at = ?, exit_code = ?, error = ? WHERE id = ?",
                (status, _now(), exit_code, error, execution_id),
            )

    def cancel(self, execution_id: str) -> dict[str, object]:
        record = self.get(execution_id)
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
