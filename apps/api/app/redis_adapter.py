import base64
import hashlib
import heapq
import io
import threading
import time
from uuid import uuid4
from datetime import datetime
import json
import re
from pathlib import Path

import redis
from PIL import Image, UnidentifiedImageError


_FORMATS = {"PNG": "png", "JPEG": "jpg", "WEBP": "webp", "GIF": "gif", "BMP": "bmp", "TIFF": "tiff"}


def _image(value: bytes) -> tuple[str, bytes] | None:
    try:
        if value.startswith(b"data:image/"):
            value = value.split(b";base64,", 1)[1]
        if not value.startswith((b"\x89PNG", b"\xff\xd8", b"RIFF", b"GIF8", b"BM", b"II*\x00", b"MM\x00*")):
            value = base64.b64decode(value, validate=True)
    except (ValueError, TypeError, KeyError, IndexError, AttributeError):
        return None
    if value.startswith(b"\x89PNG\r\n\x1a\n"):
        kind = "png"
    elif value.startswith(b"\xff\xd8\xff"):
        kind = "jpg"
    elif value.startswith(b"RIFF") and value[8:12] == b"WEBP":
        kind = "webp"
    elif value.startswith(b"GIF8"):
        kind = "gif"
    elif value.startswith(b"BM"):
        kind = "bmp"
    elif value.startswith((b"II*\x00", b"MM\x00*")):
        kind = "tiff"
    else:
        return None
    return kind, value


def _group(row: bytes, field: str) -> tuple[list, list, int]:
    """One Redis record is one group. Preserve field and array order."""
    try:
        payload = json.loads(row)
    except (ValueError, RecursionError):
        payload = row
    if isinstance(payload, dict):
        keys = [field] if field and field != "image" else ["questionImages", "exampleImages", "image", "images"]
        fields = [(key, payload[key]) for key in keys if key in payload]
    else:
        fields = [("image", payload)]
    images, sections = [], []
    skipped = 0
    for name, values in fields:
        start = len(images)
        for value in values if isinstance(values, list) else [values]:
            if isinstance(value, str):
                value = value.encode()
            image = _image(value) if isinstance(value, bytes) else None
            if image:
                images.append(image)
            else:
                skipped += 1
        if len(images) > start:
            sections.append({"field": name, "count": len(images) - start})
    return images, sections, skipped


def _hash_rows(client, key: str, number: int) -> list[bytes]:
    """Hash iteration has no time ordering. Keep only the newest records in memory."""
    def records():
        size = 0
        for field, value in client.hscan_iter(key, count=32):
            size += len(value)
            if size > 20 * 1024 * 1024:
                raise ValueError("Hash 超过 20 MB，无法完整排序，请缩小数据范围")
            try:
                payload = json.loads(value)
                timestamp = int(payload.get("updateTime", payload.get("time", -1)))
            except (ValueError, TypeError, AttributeError, OverflowError, RecursionError):
                timestamp = -1
            yield timestamp, field, value

    return [value for _, _, value in heapq.nlargest(number, records())]


def _component(value: str) -> str:
    if (not re.fullmatch(r"[\w.-]{1,160}", value) or value.endswith(".")
            or value.split(".")[0].upper() in {"CON", "PRN", "AUX", "NUL"}
            or re.fullmatch(r"(COM|LPT)[0-9]", value.split(".")[0].upper())):
        raise ValueError("无效的标准目录名称，请检查大类、题型和版本")
    return value


_save_lock = threading.Lock()
_FILENAME = re.compile(r"(\d+)(?:-(\d+))?(?:_([0-9a-f]{32}))?\.(?:png|jpe?g|webp|gif|bmp|tiff?)", re.IGNORECASE)


def _digest(content: bytes) -> str:
    return hashlib.md5(content, usedforsecurity=False).hexdigest()


def _original_group(images: list) -> list[tuple[str, bytes]]:
    originals = []
    for _, content in images:
        with Image.open(io.BytesIO(content)) as image:
            extension = _FORMATS.get(image.format)
            if extension is None:
                raise ValueError("不支持的图像格式")
            area = image.width * image.height
            image.verify()
            originals.append((area, extension, content))
    if len(originals) == 2:
        originals.sort(key=lambda item: item[0], reverse=True)
    return [(extension, data) for _, extension, data in originals]


def _day_images(directory: Path) -> tuple[dict, int]:
    hashes = {}
    next_index = 0
    for path in sorted(directory.iterdir()):
        if path.is_symlink() or not path.is_file() or path.suffix.lower() not in {
            ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff"
        }:
            continue
        match = _FILENAME.fullmatch(path.name)
        if match:
            next_index = max(next_index, int(match[1]) + 1)
        digest = _digest(path.read_bytes())
        hashes.setdefault(digest, path)
    return hashes, next_index


def _record_time(row: bytes) -> float | None:
    try:
        value = json.loads(row)
        stamp = float(value.get("updateTime", value.get("time")))
        if stamp >= 1e12:
            stamp /= 1000
        return stamp if 0 < stamp < 1e11 else None
    except (AttributeError, ValueError, TypeError, OverflowError, RecursionError):
        return None


def _load_queue(base: Path, index_file: Path) -> dict:
    if not index_file.exists():
        return {}
    entries = json.loads(index_file.read_text(encoding="utf-8"))
    queue = {}
    for signature, entry in entries.items():
        paths = [base / name for name in entry["files"]]
        if any(not path.is_relative_to(base) or path.resolve() != path or
               not re.fullmatch(r"\d{8}", path.parent.name) or path.parent.parent != base or
               path.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff"}
               for path in paths):
            raise ValueError("Redis 组索引路径异常")
        if all(path.is_file() for path in paths):
            queue[signature] = entry
    return queue


def _save(root: Path, question: str, day: str, images: list, groups: list, target: int, card_id: str) -> dict:
    base = root.expanduser().resolve() / "redis" / _component(question)
    directory = base / _component(day)
    if directory.resolve() != directory:
        raise ValueError("标准目录包含重定向路径")
    index_file = base / (".redis-" + hashlib.sha256(card_id.encode()).hexdigest()[:20] + ".json")
    files, saved = [], []
    duplicates = invalid = reused = 0
    with _save_lock:
        queue = _load_queue(base, index_file)
        candidates = {}
        # Redis results are newest first. Assign increasing fallback times from oldest to newest.
        for group in reversed(groups):
            start = group["offset"]
            try:
                originals = _original_group(images[start:start + group["count"]])
            except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
                invalid += 1
                continue
            hashes = [_digest(data) for _, data in originals]
            signature = ":".join(hashes)
            if signature in queue or signature in candidates:
                duplicates += 1
                continue
            stamp = group.get("timestamp") or time.time()
            candidates[signature] = (stamp, originals, hashes)
        times = {key: entry["time"] for key, entry in queue.items()}
        times.update({key: entry[0] for key, entry in candidates.items()})
        # Equal timestamps retain the later arrival, including coarse Windows clock ticks.
        keep = set(sorted(reversed(times), key=times.get, reverse=True)[:target])
        expired = [key for key in queue if key not in keep]
        if not expired and not (keep & candidates.keys()):
            return {"directory": str(directory), "files": [], "groups": [], "created": 0, "reused_images": 0,
                    "created_groups": 0, "duplicates": duplicates, "invalid_groups": invalid,
                    "total_groups": len(queue), "target_groups": target, "evicted_groups": 0}
        directory.mkdir(parents=True, exist_ok=True)
        day_hashes, index = _day_images(directory)
        managed = {name for entry in queue.values() for name in entry.get("managed", entry["files"])}
        shared = set()
        for other in base.glob(".redis-*.json"):
            if other != index_file:
                for entry in _load_queue(base, other).values():
                    shared.update(entry["files"])
                    managed.update(entry.get("managed", entry["files"]))
        created, moved = [], []
        temp = index_file.with_suffix(".tmp")
        try:
            for key, (stamp, originals, hashes) in candidates.items():
                if key not in keep:
                    continue
                paths = []
                for pos, (extension, data) in enumerate(originals):
                    digest = hashes[pos]
                    path = day_hashes.get(digest)
                    if path is None:
                        stem = str(index) if len(originals) == 1 else f"{index}-{pos}"
                        if len(originals) != 2 or pos == 0:
                            stem += "_" + digest
                        path = directory / f"{stem}.{extension}"
                        with path.open("xb") as output:
                            created.append(path)
                            output.write(data)
                        day_hashes[digest] = path
                        managed.add(path.relative_to(base).as_posix())
                    else:
                        reused += 1
                    paths.append(path.relative_to(base).as_posix())
                queue[key] = {"time": stamp, "files": paths, "managed": [name for name in paths if name in managed]}
                saved.append({"index": index, "offset": len(files), "count": len(paths)})
                files.extend(str(base / path) for path in paths)
                index += 1
            retired = {}
            for key in expired:
                entry = queue.pop(key)
                for name, digest in zip(entry["files"], key.split(":")):
                    if name in managed:
                        retired[name] = digest
            for entry in queue.values():
                shared.update(entry["files"])
            for name, digest in retired.items():
                if name in shared:
                    continue
                path = base / name
                if _digest(path.read_bytes()) != digest:
                    raise ValueError("待替换图像已被修改，已停止覆盖")
                backup = path.with_suffix("." + uuid4().hex + ".bak")
                path.rename(backup)
                moved.append((path, backup))
            temp.write_text(json.dumps(queue), encoding="utf-8")
            temp.replace(index_file)
        except (OSError, ValueError):
            for path, backup in reversed(moved):
                backup.rename(path)
            for path in created:
                path.unlink(missing_ok=True)
            temp.unlink(missing_ok=True)
            raise
        for _, backup in moved:
            backup.unlink(missing_ok=True)
    return {"directory": str(directory), "files": files, "groups": saved, "created": len(created), "reused_images": reused,
            "created_groups": len(saved), "duplicates": duplicates, "invalid_groups": invalid,
            "total_groups": len(queue), "target_groups": target, "evicted_groups": len(expired)}


def run(host: str, prefix: str, question: str, *, number: int = 10, port: int = 6379, db: int = 0,
        tls: bool = False, username: str | None = None, password: str | None = None,
        newest_first: bool = True, image_field: str = "", root: Path | None = None,
        target_groups: int = 10, day: str | None = None, directory_question: str = "", card_id: str = "cli", return_images: bool = False) -> dict:
    if not 1 <= target_groups <= 1000:
        raise ValueError("保留上限应为 1 到 1000 组")
    if not 1 <= number <= 30:
        raise ValueError("组数应为 1 到 30")
    if not prefix or any(char in prefix for char in "*?[]{}"):
        raise ValueError("请输入有效的 Key 前缀")
    if question:
        _component(question)
    if root is not None and not (question or directory_question):
        raise ValueError("保存到标准目录需要指定 question")
    with redis.Redis(host=host, port=port, db=db, ssl=tls, username=username, password=password,
                     socket_connect_timeout=3, socket_timeout=4) as client:
        key = prefix + question
        try:
            if newest_first:
                rows = client.lrange(key, 0, number - 1)
            else:
                rows = client.lrange(key, -number, -1)
                rows.reverse()
        except redis.ResponseError as error:
            if not str(error).upper().startswith("WRONGTYPE"):
                raise
            rows = _hash_rows(client, key, number)
    if sum(map(len, rows)) > 20 * 1024 * 1024:
        raise ValueError("本次读取超过 20 MB，请减少组数")
    images, groups = [], []
    skipped_images = 0
    for index, row in enumerate(rows):
        batch, fields, skipped = _group(row, image_field)
        skipped_images += skipped
        if batch and not (root is not None and skipped):
            groups.append({"index": index, "offset": len(images), "count": len(batch), "fields": fields,
                           "timestamp": _record_time(row) if root is not None else None})
            images.extend(batch)
    result = {"count": len(images), "groups": groups, "skipped": len(rows) - len(groups),
              "skipped_images": skipped_images}
    if root is not None:
        saved = _save(root, directory_question or question, day or datetime.now().strftime("%Y%m%d"),
                      images, groups, target_groups, card_id)
        if not return_images:
            return {**result, **saved, "count": len(saved["files"])}
        result["storage"] = {key: value for key, value in saved.items() if key != "groups"}
    result["images"] = [f"data:image/{'jpeg' if kind == 'jpg' else kind};base64,{base64.b64encode(value).decode()}" for kind, value in images]
    return result
