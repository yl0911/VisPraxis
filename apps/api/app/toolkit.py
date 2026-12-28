"""Load the two service adapters directly from the trusted toolkit checkout."""
import os
from functools import lru_cache
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

ROOT = Path(os.getenv("VISPRAXIS_TOOLKIT_ROOT") or Path(__file__).resolve().parents[4] / "vispraxis-toolkit")
SERVICE_ENTRIES = {
    "redis_images": "datasets/redis_images.py",
    "admin_monitor": "automation/admin_monitor.py",
}


def service_entries(location: str) -> dict[str, str]:
    """Identify only the service adapters used by this installation."""
    selected = Path(location).expanduser().resolve()
    root = ROOT.resolve()
    entries = {}
    for kind, relative in SERVICE_ENTRIES.items():
        path = root / "scripts" / relative
        if selected in (root, root / "scripts", path.parent, path) and path.is_file():
            entries[kind] = path.relative_to(root).as_posix()
    return entries


@lru_cache(maxsize=2)
def load(relative: str):
    path = ROOT / "scripts" / relative
    if not path.is_file():
        raise ValueError(f"缺少 toolkit 脚本 {path}，请检查 VISPRAXIS_TOOLKIT_ROOT")
    spec = spec_from_file_location(f"vispraxis_{path.stem}", path)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
