import base64
import hashlib
import io
import json
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

from app import capability_service, main, redis_images


def test_redis_read_errors_distinguish_type_and_permissions(tmp_path, monkeypatch):
    monkeypatch.setattr(capability_service, "_data_path", tmp_path / "capabilities.json")
    client = TestClient(main.app)
    card = client.post("/api/capabilities/redis-images").json()
    url = f"/api/capabilities/{card['id']}/redis-images"
    config = {**card["redis_images"], "host": "localhost", "key_template": "demo:"}
    assert client.put(url, json=config).status_code == 200
    with patch.object(redis_images.redis, "Redis") as connect:
        queue = connect.return_value.__enter__.return_value
        queue.hscan_iter.side_effect = redis_images.redis.ResponseError("WRONGTYPE")
        for error, expected in [
            ("WRONGTYPE Operation against a key holding the wrong kind of value", "数据类型不匹配"),
            ("NOPERM this user has no permissions to run the command", "权限不足"),
            ("ERR unexpected private detail", "读取错误"),
        ]:
            queue.lrange.side_effect = redis_images.redis.ResponseError(error)
            response = client.post(url + "/read?preview=true", json={"question": "example"})
            assert response.status_code == 502 and expected in response.json()["detail"]
            assert error not in response.text


def test_hash_preview_uses_latest_json_images(tmp_path, monkeypatch):
    monkeypatch.setattr(capability_service, "_data_path", tmp_path / "capabilities.json")
    client = TestClient(main.app)
    card = client.post("/api/capabilities/redis-images").json()
    url = f"/api/capabilities/{card['id']}/redis-images"
    config = {**card["redis_images"], "host": "localhost", "key_template": "demo:"}
    assert client.put(url, json=config).status_code == 200
    with patch.object(redis_images.redis, "Redis") as connect:
        queue = connect.return_value.__enter__.return_value
        queue.lrange.side_effect = redis_images.redis.ResponseError("WRONGTYPE")
        images = [base64.b64encode(b"\xff\xd8\xff" + bytes([i])).decode() for i in range(3)]
        queue.hscan_iter.return_value = [
            (str(i).encode(), json.dumps({"image": images[i], "updateTime": i}).encode())
            for i in (1, 0, 2)
        ]
        result = client.post(url + "/read?preview=true", json={"question": "example", "number": 2}).json()
        assert result["images"] == ["data:image/jpeg;base64," + images[i] for i in (2, 1)]
        queue.hscan_iter.assert_called_once_with("demo:example", count=32)


def test_redis_card_preview_and_credentials(tmp_path, monkeypatch):
    path = tmp_path / "capabilities.json"
    monkeypatch.setattr(capability_service, "_data_path", path)
    client = TestClient(main.app)
    card = client.post("/api/capabilities/redis-images").json()
    assert client.post("/api/capabilities/redis-images").json() == card
    assert not capability_service.is_available(card)
    url = f"/api/capabilities/{card['id']}/redis-images"
    config = {**card["redis_images"], "host": "localhost", "key_template": "test:{question}",
              "username": "demo-reader", "password": "secret-test-value"}
    saved = client.put(url, json=config)
    assert saved.status_code == 200
    assert "secret-test-value" not in path.read_text(encoding="utf-8")
    assert "demo-reader" not in saved.text
    assert client.put(url, json=config).status_code == 409
    assert client.post(url + "/read?preview=true", json={"question": "*"}).status_code == 422
    variant = {**saved.json()["redis_images"], "name": "另一队列", "key_template": "demo:"}
    copy_url = url + "?as_new=true&reuse_credentials=true"
    assert client.put(copy_url, json={**variant, "host": "other"}).status_code == 422
    copied = client.put(copy_url, json=variant).json()
    assert copied["id"] != card["id"] and copied["redis_images"]["has_credentials"]
    assert all(copied["id"] in entry for entry in copied["entrypoints"])
    assert client.delete(f"/api/capabilities/{copied['id']}").status_code == 204
    with patch.object(redis_images.redis, "Redis") as connect:
        queue = connect.return_value.__enter__.return_value
        png = b"\x89PNG\r\n\x1a\n"
        queue.lrange.return_value = [png, b"invalid"]
        query = {"question": "example", "number": 2}
        response = client.post(url + "/read?preview=true", json=query)
        assert response.json()["images"] == ["data:image/png;base64," + base64.b64encode(png).decode()]
        assert response.json()["skipped"] == 1
        assert response.json()["groups"][0]["count"] == 1
        queue.lrange.assert_called_once_with("test:example", 0, 1)
        assert connect.call_args.kwargs["password"] == config["password"]
        settings = saved.json()["redis_images"]
        renamed = client.put(url, json={**settings, "name": "图像样本", "newest_first": False, "image_field": "image"})
        assert renamed.status_code == 200 and renamed.json()["name"] == "图像样本"
        assert renamed.json()["redis_images"]["has_credentials"]
        queue.lrange.return_value = [json.dumps({"image": base64.b64encode(png + b"1").decode()}).encode(),
                                     json.dumps({"image": base64.b64encode(png + b"2").decode()}).encode()]
        response = client.post(url + "/read?preview=true", json=query)
        queue.lrange.assert_called_with("test:example", -2, -1)
        assert base64.b64decode(response.json()["images"][0].split(",")[1]) == png + b"2"
        assert connect.call_args.kwargs["username"] == "demo-reader"
    client.delete(f"/api/capabilities/{card['id']}")
    assert not json.loads(path.read_text(encoding="utf-8"))["redis_credentials"]


def test_prefix_import_and_storage_index(tmp_path, monkeypatch):
    monkeypatch.setattr(capability_service, "_data_path", tmp_path / "capabilities.json")
    root = tmp_path / "datasets"
    storage = main.StorageConfig(endpoint=str(root))
    monkeypatch.setattr(main, "repository", SimpleNamespace(get_storage=lambda: storage, list_sources=lambda: []))
    client = TestClient(main.app)
    card = client.post("/api/capabilities/redis-images").json()
    url = f"/api/capabilities/{card['id']}/redis-images"
    renamed = client.put(url, json={**card["redis_images"], "name": "  新图像服务  "}).json()
    assert renamed["name"] == "新图像服务" and not capability_service.is_available(renamed)
    config = {**renamed["redis_images"], "host": "localhost", "read_mode": "question",
              "key_template": "demo:images", "notes": "近期样本"}
    assert client.put(url, json=config).status_code == 200
    guide = main._published_capability_refs()[0]["redis_images"]
    assert guide["notes"] == "近期样本" and guide["read"].endswith(url + "/read")
    assert guide["body"] == {"question": "题型标识", "number": 10}
    assert guide["read_mode"] == "按题型读取"
    assert guide["preview"].endswith(url + "/read?preview=true")
    assert guide["preview_body"] == {"question": "题型标识", "number": 10}
    assert client.post(url + "/read?preview=true", json={"question": "example", "key_template": "other:"}).status_code == 422
    for path in ("/api/agent/capabilities", "/api/task-context/options", "/api/capabilities/search", "/api/capabilities"):
        response = client.get(path)
        assert response.status_code == 200 and "demo:images:" not in response.text
        if path.startswith(("/api/agent", "/api/task-context")):
            assert "localhost" not in response.text
    old_snapshot = {"id": card["id"], "kind": "capability", "source_location": "redis://localhost",
                    "redis_images": {"key_template": "demo:images:"}}
    projected = main.agent_cards.task_resources([old_snapshot])[0]
    assert projected["redis_images"] == guide and "source_location" not in projected
    assert client.post(url + "/read?preview=true", json={}).status_code == 422
    with patch.object(redis_images.redis, "Redis") as connect:
        queue = connect.return_value.__enter__.return_value
        queue.lrange.return_value = [b"\x89PNG\r\n\x1a\n" + bytes([i]) for i in range(10)]
        query = {"question": "example"}
        assert client.post(url + "/read?preview=true", json=query).status_code == 200
        queue.lrange.assert_called_once_with("demo:images:example", 0, 9)
        image = base64.b64encode(queue.lrange.return_value[0]).decode()
        rows = [json.dumps({"questionImages": [image] * 18, "exampleImages": []}).encode(),
                json.dumps({"image": image}).encode(),
                json.dumps({"questionImages": [image], "exampleImages": [image, image]}).encode()]
        queue.lrange.return_value = rows
        result = client.post(url + "/read?preview=true", json=query).json()
        assert result["count"] == 22
        assert [group["count"] for group in result["groups"]] == [18, 1, 3]
        assert [group["offset"] for group in result["groups"]] == [0, 18, 19]
        assert result["groups"][2]["fields"] == [{"field": "questionImages", "count": 1},
                                                   {"field": "exampleImages", "count": 2}]
        assert not root.exists()
        assert client.post(url + "/import", json={**query, "category": ".."}).status_code == 422
        def png(value, size=8):
            buffer = io.BytesIO()
            Image.new("RGB", (size, size), (value, 0, 0)).save(buffer, format="PNG")
            return base64.b64encode(buffer.getvalue()).decode()

        pair = json.dumps({"images": [png(1), png(2, 16)]}).encode()
        multiple = json.dumps({"images": [png(3), png(4), png(5)]}).encode()
        first = [multiple, pair, png(0).encode()]
        queue.lrange.return_value = first
        result = client.post(url + "/import", json=query).json()
        assert result["total_groups"] == 3 and result["created"] == 6
        folder = root / "redis" / "example" / datetime.now().strftime("%Y%m%d")
        assert len(list(folder.glob("*.png"))) == 6
        assert len(list(folder.glob("0_*.png"))) == 1
        assert (folder / "1-1.png").exists()
        assert Image.open(next(folder.glob("1-0_*.png"))).size == (16, 16)
        assert len(list(folder.glob("2-*_*.png"))) == 3
        assert client.post(url + "/import", json=query).json()["created"] == 0
        hierarchy = client.get("/api/storage/hierarchy").json()
        assert hierarchy["image_count"] == 6 and hierarchy["group_count"] == 3
        queue.lrange.return_value = [png(i).encode() for i in range(6, 15)] + [multiple]
        before = queue.lrange.call_count
        result = client.post(url + "/read", json=query).json()
        assert queue.lrange.call_count == before + 1
        assert result["storage"]["total_groups"] == 10 and result["storage"]["evicted_groups"] == 2
        assert not (folder / "1-1.png").exists() and not list(folder.glob("0_*.png"))
        assert len(list(folder.glob("2-*_*.png"))) == 3
        assert client.get("/api/storage/hierarchy").json()["group_count"] == 10
        settings = client.get("/api/capabilities").json()[0]["redis_images"]
        assert client.put(url, json={**settings, "read_mode": "fixed"}).status_code == 422
        fixed = client.put(url, json={**settings, "read_mode": "fixed", "key_template": "fixed:queue:", "target_groups": 1})
        assert fixed.status_code == 200
        assert not fixed.json()["redis_images"]["by_question"]
        guide = main._published_capability_refs()[0]["redis_images"]
        assert guide["read_mode"] == "固定 Key"
        assert guide["preview_body"] == {"number": 10}
        preview = client.post(url + "/read?preview=true", json=guide["preview_body"]).json()
        assert "storage" not in preview
        queue.lrange.assert_called_with("fixed:queue:", 0, 9)
        assert guide["body"]["question"] == "存储目录标识" and "fixed:queue" not in str(guide)
        queue.lrange.side_effect = None
        queue.lrange.return_value = [pair]
        result = client.post(url + "/import", json={"question": "other"}).json()
        queue.lrange.assert_called_with("fixed:queue:", 0, 9)
        assert result["total_groups"] == 1 and Path(result["directory"]).parent.name == "other"


def test_daily_image_dedup_preserves_formats_and_shared_files(tmp_path, monkeypatch):
    monkeypatch.setattr(capability_service, "_data_path", tmp_path / "capabilities.json")
    root = tmp_path / "datasets"
    monkeypatch.setattr(main, "repository", SimpleNamespace(get_storage=lambda: main.StorageConfig(endpoint=str(root))))
    client = TestClient(main.app)
    card = client.post("/api/capabilities/redis-images").json()
    url = f"/api/capabilities/{card['id']}/redis-images"
    config = {**card["redis_images"], "host": "localhost", "key_template": "demo:", "target_groups": 2}
    assert client.put(url, json=config).status_code == 200

    def make_image(kind, size, color):
        buf = io.BytesIO()
        Image.new("RGB", (size, size), color).save(buf, format=kind)
        return buf.getvalue()

    def record(stamp, *images):
        return json.dumps({"time": stamp, "images": [base64.b64encode(data).decode() for data in images]}).encode()

    shared = make_image("JPEG", 8, "blue")
    first = make_image("PNG", 16, "red")
    second = make_image("WEBP", 16, "green")
    third = make_image("GIF", 16, "white")
    with patch.object(redis_images.redis, "Redis") as connect:
        queue = connect.return_value.__enter__.return_value
        queue.lrange.return_value = [record(2, second, shared), record(1, first, shared)]
        result = client.post(url + "/import", json={"question": "example"}).json()
        assert result["created"] == 3 and result["reused_images"] == 1
        assert result["files"][1] == result["files"][3]
        folder = Path(result["directory"])
        assert (folder / "0-1.jpg").read_bytes() == shared
        assert (folder / f"1-0_{hashlib.md5(second).hexdigest()}.webp").read_bytes() == second
        queue.lrange.return_value = [record(3, third, shared)]
        result = client.post(url + "/import", json={"question": "example"}).json()
        assert result["evicted_groups"] == 1 and result["reused_images"] == 1
        assert (folder / "0-1.jpg").exists() and not list(folder.glob("0-0*"))
        assert len(list(folder.glob("*.gif"))) == 1
        hierarchy = client.get("/api/storage/hierarchy").json()
        assert hierarchy["group_count"] == 2 and hierarchy["image_count"] == 3
        _, assets, _ = main._managed_storage_assets()
        assert all(item.companion_images == ["redis/example/" + folder.name + "/0-1.jpg"] for item in assets)
