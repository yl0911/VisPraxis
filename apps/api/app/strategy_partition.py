from __future__ import annotations

import ast
import hashlib
from collections import defaultdict
from pathlib import Path
from typing import Annotated, Callable

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field


PARTITION_INSTRUCTIONS = """
Read the current project's own documentation, configuration and dispatch or registration code.
Propose its business partition based on actual public entry points. Pick the discriminator used by
this project (for example a model identifier, algorithm family, or registered input type); do not invent a universal key.
Handlers split across files can be one group. Different dataset versions or execution attempts are
not new business types. Do not use dataset names or old card names as proof of support.
Only inspect files. Do not edit or run application code or call services.
Return one JSON object with groups and unresolved (a list of gaps). Each group has:
key (stable dispatch group, not a label), grouping_key (actual discriminator), rule (how entries
are identified and deduplicated), evidence (an array of up to five objects with project-relative
path, 1-based line, and exact short excerpt at that line), and children. Each child has key (exact registered value) and evidence in the same
format. Record uncertainty in unresolved instead of filling in missing branches. Use Chinese for
descriptions. If the user scoped the inspection, do not claim the result covers the full project.
""".strip()

PARTITION_REFERENCE_INSTRUCTIONS = """
Use reference_solution only as an example of how to identify and group registered keys.
Analyze all requested targets in scope and ground each candidate in the target's own source evidence.
Determine the grouping field from that source. Copy neither the reference's identity nor its child keys.
List targets without locatable evidence in unresolved. Return grouping_key as a non-empty string for each group.
""".strip()


class Evidence(BaseModel):
    path: str = Field(min_length=1, max_length=500)
    line: int = Field(ge=1)
    excerpt: str = Field(min_length=1, max_length=300)


EvidenceList = Annotated[
    list[Evidence], Field(min_length=1, max_length=5),
    BeforeValidator(lambda value: [value] if isinstance(value, dict) else value),
]


class PartitionChild(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    key: str = Field(min_length=1, max_length=160)
    evidence: EvidenceList


class PartitionGroup(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    key: str = Field(min_length=1, max_length=160)
    grouping_key: str = Field(min_length=1, max_length=80)
    rule: str = Field(min_length=1, max_length=1000)
    evidence: EvidenceList
    children: list[PartitionChild] = Field(default_factory=list, max_length=120)


class StrategyPartition(BaseModel):
    groups: list[PartitionGroup] = Field(default_factory=list, max_length=25)
    unresolved: list[str] = Field(default_factory=list, max_length=30)


class PartitionOrigin(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    group_key: str = Field(min_length=1, max_length=160)
    child_key: str | None = Field(default=None, min_length=1, max_length=160)
    scope: str = Field(min_length=1, max_length=500)
    evidence: EvidenceList
    unresolved: list[str] = Field(default_factory=list, max_length=30)


def evidence_checker(workspace: Path) -> Callable[[Evidence], dict]:
    root = workspace.resolve()
    files: dict[Path, list[str]] = {}

    def check(evidence: Evidence) -> dict:
        relative = Path(evidence.path)
        lines: list[str] = []
        if not relative.anchor and ".." not in relative.parts:
            try:
                path = (root / relative).resolve()
                if path.is_relative_to(root) and path.is_file():
                    if path not in files:
                        with path.open("rb") as stream:
                            data = stream.read(1_048_577)
                        files[path] = data.decode("utf-8-sig").splitlines() if len(data) <= 1_048_576 else []
                    lines = files[path]
            except (OSError, UnicodeError, RuntimeError):
                pass
        excerpt = evidence.excerpt.strip()
        located = evidence.line <= len(lines) and bool(excerpt) and excerpt in lines[evidence.line - 1]
        return {**evidence.model_dump(), "located": located}

    return check


def inspect_partition(text: str, workspace: Path, indexed: dict[str, set[str]]) -> dict:
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end <= start:
        raise ValueError("Codex 未返回可审查的划分预览")
    partition = StrategyPartition.model_validate_json(text[start:end + 1])
    check = evidence_checker(workspace)

    groups = []
    seen_groups: set[str] = set()
    for group in partition.groups:
        if not group.key.strip() or group.key in seen_groups:
            raise ValueError(f"划分包含重复或空的大类：{group.key}")
        seen_groups.add(group.key)
        children = []
        seen_children: set[str] = set()
        for child in group.children:
            if not child.key.strip() or child.key in seen_children:
                raise ValueError(f"{group.key} 下包含重复或空的子项：{child.key}")
            seen_children.add(child.key)
            children.append({
                "key": child.key,
                "evidence": [check(evidence) for evidence in child.evidence],
                "dataset_match": child.key in indexed.get(group.key, set()),
            })
        groups.append({
            "key": group.key, "grouping_key": group.grouping_key, "rule": group.rule,
            "evidence": [check(evidence) for evidence in group.evidence], "children": children,
            "dataset_match": group.key in indexed,
        })
    return {"groups": groups, "unresolved": partition.unresolved}


def strategy_key(strategy: dict) -> str:
    context = strategy.get("context") or {}
    origin = context.get("partition_origin") or {}
    field = "group_key" if strategy["strategy_kind"] == "main" else "child_key"
    return str(origin.get(field) or context.get("solution_key") or strategy["name"])


def scan_python_registrations(workspace: Path, source_files: list[str], grouping_key: str) -> tuple[str, dict[str, list[dict]]]:
    """Read explicit string keys from the configured Python declarations without importing them."""
    if not grouping_key.isidentifier() or not source_files or any(Path(file).suffix.lower() != ".py" for file in source_files):
        raise ValueError("补全子方案需要已保存的 Python 来源文件和有效分组字段")
    digest = hashlib.sha256()
    found = defaultdict(dict)
    for file in source_files:
        path = workspace / file
        try:
            with path.open("rb") as stream:
                contents = stream.read(1_048_577)
            if len(contents) > 1_048_576:
                raise ValueError(f"来源文件超过扫描大小限制：{file}")
            text = contents.decode("utf-8-sig")
            parsed = ast.parse(text, filename=file)
        except (OSError, UnicodeError, SyntaxError) as error:
            raise ValueError(f"无法读取或解析来源文件：{file}") from error
        digest.update(file.encode())
        digest.update(b"\0")
        digest.update(hashlib.sha256(contents).digest())
        lines = text.splitlines()
        declarations = defaultdict(list)
        for statement in parsed.body:
            if isinstance(statement, ast.Assign):
                for target in statement.targets:
                    if isinstance(target, ast.Name):
                        declarations[target.id].append(statement.value)
            elif isinstance(statement, ast.AnnAssign) and isinstance(statement.target, ast.Name):
                declarations[statement.target.id].append(statement.value)

        def collect(values):
            for value in values:
                if not isinstance(value, ast.Constant) or not isinstance(value.value, str):
                    continue
                key = value.value
                if key != key.strip() or not 1 <= len(key) <= 160 or value.end_lineno != value.lineno:
                    continue
                line = lines[value.lineno - 1].encode()
                excerpt = line[value.col_offset:value.end_col_offset].decode()
                if 0 < len(excerpt) <= 300:
                    found[key].setdefault((file, value.lineno), {"path": file, "line": value.lineno, "excerpt": excerpt})

        def collect_members(operand):
            if isinstance(operand, (ast.List, ast.Set, ast.Tuple)):
                collect(operand.elts)
            elif isinstance(operand, ast.Dict):
                collect(operand.keys)

        for node in ast.walk(parsed):
            if not isinstance(node, ast.Compare) or len(node.ops) != 1:
                continue
            if not isinstance(node.left, ast.Name) or node.left.id != grouping_key:
                continue
            op, target = node.ops[0], node.comparators[0]
            if isinstance(op, ast.Eq):
                collect([target])
            elif isinstance(op, (ast.In, ast.NotIn)):
                reference = target
                if (
                    isinstance(target, ast.Call) and isinstance(target.func, ast.Attribute)
                    and target.func.attr == "keys" and not target.args and not target.keywords
                ):
                    reference = target.func.value
                if isinstance(reference, ast.Name):
                    definitions = declarations[reference.id]
                    if len(definitions) == 1:
                        collect_members(definitions[0])
                elif isinstance(op, ast.In):
                    collect_members(target)

    registrations = {}
    for key, hits in sorted(found.items()):
        first_by_file = {}
        for item in hits.values():
            first_by_file.setdefault(item["path"], item)
        first = list(first_by_file.values())
        registrations[key] = first + [item for item in hits.values() if item not in first]
    return digest.hexdigest(), registrations
