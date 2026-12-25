"""Read script declarations without importing or executing user code."""
import ast
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field


class CliGuide(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    workdir: str = Field(default="", max_length=1024)
    command: str = Field(default="", max_length=2000)
    effects: str = Field(default="", max_length=1000)
    success: str = Field(default="", max_length=1000)
    notes: str = Field(default="", max_length=1000)
    evidence: str = Field(default="", max_length=1024)


def _literal(node):
    return node.value if isinstance(node, ast.Constant) else None


def _arguments(tree: ast.Module) -> tuple[list[str], list[str]]:
    parameters, required = [], []
    for call in ast.walk(tree):
        if not isinstance(call, ast.Call) or getattr(call.func, "attr", "") != "add_argument":
            continue
        names = [_literal(arg) for arg in call.args]
        if not names or not all(isinstance(name, str) and name for name in names):
            continue
        options = {kw.arg: _literal(kw.value) for kw in call.keywords}
        name = next((n for n in names if n.startswith("--")), names[0])
        positional = not name.startswith("-")
        mandatory = options.get("required") is True or (positional and options.get("nargs") not in ("?", "*"))
        details = ["必填" if mandatory else "可选"]
        default = options.get("default")
        if isinstance(default, (bool, int, float)):
            details.append(f"默认 {default}")
        elif isinstance(default, str) and len(default) <= 60 and not any(
            word in name.lower() for word in ("key", "password", "secret", "token", "auth")
        ):
            details.append(f"默认 {default}")
        parameters.append(f"{name} · {' · '.join(details)}")
        if mandatory:
            flag = options.get("action") in ("store_true", "store_false", "count")
            required.append(f"<{name}>" if positional else name if flag else f"{name} <值>")
    return parameters, required


def suggest(workdir: str, entry: str) -> dict:
    if not workdir or not entry:
        raise ValueError("请先填写本地工作目录和入口文件")
    root = Path(workdir).expanduser().resolve()
    path = (root / entry).resolve()
    if not root.is_dir() or not path.is_relative_to(root) or not path.is_file():
        raise ValueError("请检查本地目录和入口文件，入口必须位于工作目录内")
    relative = path.relative_to(root).as_posix()
    if path.suffix.lower() != ".py":
        raise ValueError("目前支持自动解析 Python 脚本，其他入口请手动填写")
    try:
        if path.stat().st_size > 512 * 1024:
            raise ValueError("脚本超过 512 KiB，请手动补充")
        tree = ast.parse(path.read_bytes())
    except (OSError, SyntaxError, UnicodeError, RecursionError):
        raise ValueError("无法解析入口文件，请检查脚本内容") from None
    parameters, required = _arguments(tree)
    has_main = any(isinstance(node, ast.If) and "__main__" in ast.unparse(node.test) for node in tree.body)
    if not parameters and not has_main:
        raise ValueError("未识别到命令行入口，请核对脚本的启动方式")
    if any(isinstance(node, ast.Call) and getattr(node.func, "attr", "") == "add_subparsers" for node in ast.walk(tree)):
        raise ValueError("入口包含子命令，请根据实际子命令手动填写")
    command = " ".join(["python", f'"{relative}"', *required])
    return {
        "cli": CliGuide(workdir=str(root), command=command, evidence=relative).model_dump(),
        "parameters": parameters,
    }


def enrich(candidate: dict, root: str) -> None:
    if candidate.get("type") != "脚本" and candidate.get("invocation") != "CLI":
        return
    candidate["cli"] = CliGuide(workdir=root).model_dump()
    entries = candidate.get("entrypoints") or []
    if not root or len(entries) != 1 or not isinstance(entries[0], str):
        return
    try:
        suggestion = suggest(root, entries[0])
    except (ValueError, OSError, RuntimeError):
        return
    candidate["cli"] = suggestion["cli"]
    if suggestion["parameters"]:
        candidate["parameters"] = suggestion["parameters"]
    if candidate.get("runtime") in (None, "", "待识别"):
        candidate["runtime"] = "Python"
    if candidate.get("invocation") in (None, "", "待适配"):
        candidate["invocation"] = "CLI"


def guide(record: dict) -> dict:
    cli = CliGuide.model_validate(record.get("cli") or {}).model_dump()
    if not cli["workdir"] and record.get("source_type") in ("local", "client"):
        cli["workdir"] = record["source_location"]
    root = cli["workdir"]
    entries = record.get("entrypoints") or []
    available = False
    if root and entries:
        try:
            directory = Path(root).resolve()
            entry = (directory / entries[0]).resolve()
            available = entry.is_relative_to(directory) and entry.is_file()
        except (OSError, ValueError, RuntimeError):
            pass
    missing = [label for key, label in (("command", "调用命令"), ("effects", "执行影响"), ("success", "验收条件")) if not cli[key]]
    if not available:
        missing.insert(0, "本地入口")
    return {
        **cli, "name": record["name"], "entrypoints": entries, "missing": missing,
        **{key: record.get(key) for key in ("runtime", "dependencies", "parameters", "inputs", "outputs")},
    }
