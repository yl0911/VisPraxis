import base64
import json
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient

from app import capability_service, main, redis_images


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
    assert client.post(url + "/read", json={"question": "*"}).status_code == 422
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
        response = client.post(url + "/read", json=query)
        assert response.json() == {"images": ["data:image/png;base64," + base64.b64encode(png).decode()], "skipped": 1}
        queue.lrange.assert_called_once_with("test:example", 0, 1)
        assert connect.call_args.kwargs["password"] == config["password"]
        settings = saved.json()["redis_images"]
        renamed = client.put(url, json={**settings, "name": "图像样本", "newest_first": False, "image_field": "image"})
        assert renamed.status_code == 200 and renamed.json()["name"] == "图像样本"
        assert renamed.json()["redis_images"]["has_credentials"]
        queue.lrange.return_value = [json.dumps({"image": base64.b64encode(png + b"1").decode()}).encode(),
                                     json.dumps({"image": base64.b64encode(png + b"2").decode()}).encode()]
        response = client.post(url + "/read", json=query)
        queue.lrange.assert_called_with("test:example", -2, -1)
        assert base64.b64decode(response.json()["images"][0].split(",")[1]) == png + b"2"
        assert connect.call_args.kwargs["username"] == "demo-reader"
    client.delete(f"/api/capabilities/{card['id']}")
    assert not json.loads(path.read_text(encoding="utf-8"))["redis_credentials"]


def test_prefix_import_and_storage_index(tmp_path, monkeypatch):
    monkeypatch.setattr(capability_service, "_data_path", tmp_path / "capabilities.json")
    root = tmp_path / "datasets"
    storage = main.StorageConfig(endpoint=str(root))
    monkeypatch.setattr(main, "repository", SimpleNamespace(get_storage=lambda: storage))
    client = TestClient(main.app)
    card = client.post("/api/capabilities/redis-images").json()
    url = f"/api/capabilities/{card['id']}/redis-images"
    renamed = client.put(url, json={**card["redis_images"], "name": "  新图像服务  "}).json()
    assert renamed["name"] == "新图像服务" and not capability_service.is_available(renamed)
    config = {**renamed["redis_images"], "host": "localhost", "key_template": "demo:images:", "notes": "近期样本"}
    assert client.put(url, json=config).status_code == 200
    guide = main._published_capability_refs()[0]["redis_images"]
    assert guide["notes"] == "近期样本" and str(root) in guide["storage"]
    assert client.post(url + "/read", json={}).status_code == 422
    with patch.object(redis_images.redis, "Redis") as connect:
        queue = connect.return_value.__enter__.return_value
        queue.lrange.return_value = [b"\x89PNG\r\n\x1a\n" + bytes([i]) for i in range(10)]
        query = {"question": "example"}
        assert client.post(url + "/read", json=query).status_code == 200
        queue.lrange.assert_called_once_with("demo:images:example", 0, 9)
        assert not root.exists()
        assert client.post(url + "/import", json={**query, "category": ".."}).status_code == 422
        assert client.post(url + "/import", json=query).json()["created"] == 10
        assert client.post(url + "/import", json=query).json()["duplicates"] == 10
        assert len(list((root / "redis" / "example" / "latest").glob("*.png"))) == 10
        assert client.get("/api/storage/hierarchy").json()["image_count"] == 10
