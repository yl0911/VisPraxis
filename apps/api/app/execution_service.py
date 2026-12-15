from __future__ import annotations

import json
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
            connection.execute(
                "UPDATE executions SET status = 'interrupted', finished_at = ? WHERE status IN ('starting', 'running', 'stopping')",
                (_now(),),
            )

    def create(self, prompt: str, executor_id: str, workspace: str | None = None) -> dict[str, object]:
        prompt = prompt.strip()
        if not prompt:
            raise ValueError("任务描述不能为空")
        if executor_id not in EXECUTOR_BY_ID:
            raise ValueError("未知执行器")
        root = Path(workspace).expanduser().resolve() if workspace else Path(__file__).parents[3].resolve()
        if not root.is_dir():
            raise ValueError("工作目录不存在")
        execution_id = uuid4().hex
        created_at = _now()
        log_path = self.log_root / execution_id / "events.jsonl"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        title = prompt.splitlines()[0][:80]
        with self._connect() as connection:
            connection.execute(
                "INSERT INTO executions (id,title,prompt,executor_id,workspace,status,created_at,log_path) VALUES (?,?,?,?,?,?,?,?)",
                (execution_id, title, prompt, executor_id, str(root), "draft", created_at, str(log_path)),
            )
        return self.get(execution_id)

    def list(self, limit: int = 50) -> list[dict[str, object]]:
        with self._connect() as connection:
            rows = connection.execute("SELECT * FROM executions ORDER BY created_at DESC LIMIT ?", (limit,)).fetchall()
        return [dict(row) for row in rows]

    def get(self, execution_id: str) -> dict[str, object]:
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM executions WHERE id = ?", (execution_id,)).fetchone()
        if not row:
            raise KeyError(execution_id)
        return dict(row)

    def _command(self, record: dict[str, object]) -> list[str]:
        definition = EXECUTOR_BY_ID[str(record["executor_id"])]
        executable = shutil.which(definition.command)
        if not executable:
            raise ValueError(f"{definition.name} 当前不可用")
        prompt, workspace = str(record["prompt"]), str(record["workspace"])
        if definition.id == "codex":
            return [executable, "exec", "--json", "--color", "never", "--sandbox", "workspace-write", "--approve-for-me", "-C", workspace, prompt]
        if definition.id == "claude":
            return [executable, "--print", "--output-format", "stream-json", "--verbose", "--permission-mode", "default", prompt]
        raise ValueError(f"{definition.name} 尚未配置启动协议")

    def start(self, execution_id: str) -> dict[str, object]:
        record = self.get(execution_id)
        if record["status"] != "draft":
            raise ValueError("只有任务草稿可以启动")
        command = self._command(record)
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
        except Exception as error:
            self._finish(execution_id, "failed", None, str(error))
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


execution_store = ExecutionStore()
