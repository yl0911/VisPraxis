from __future__ import annotations

import shutil
from dataclasses import asdict, dataclass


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


def detect_executors() -> list[dict[str, object]]:
    """Return stable executor cards without starting or modifying any CLI."""
    result: list[dict[str, object]] = []
    for definition in EXECUTORS:
        executable = shutil.which(definition.command)
        item = asdict(definition)
        item.update({"available": executable is not None, "executable": executable})
        result.append(item)
    return result
