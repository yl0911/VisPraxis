import json
from pathlib import Path
from typing import Annotated
from uuid import uuid4

import redis
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, SecretStr, StringConstraints

from . import capability_service as catalog
from . import local_credentials
from . import toolkit

router = APIRouter(prefix="/api/capabilities")


class Config(BaseModel):
    version: str
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)] | None = None
    host: str = Field(pattern=r"^[a-zA-Z0-9_.-]*$", max_length=253)
    port: int = Field(default=6379, ge=1, le=65535)
    db: int = Field(default=0, ge=0, le=65535)
    tls: bool = False
    key_template: str = Field(max_length=512)
    notes: str = Field(default="", max_length=1000)
    newest_first: bool = True
    image_field: str = Field(default="", max_length=128)
    username: SecretStr = SecretStr("")
    password: SecretStr = SecretStr("")
    clear_credentials: bool = False


class Query(BaseModel):
    question: str = Field(default="", pattern=r"^[\w.-]*$", max_length=256)
    number: int = Field(default=10, ge=1, le=30)


class ImportQuery(Query):
    question: str = Field(min_length=1, max_length=160, pattern=r"^[\w.-]+$")
    category: str = "redis"
    version: str = "latest"


def describe(item: dict, root: str) -> dict:
    endpoint = f"http://127.0.0.1:4101/api/capabilities/{item['id']}/redis-images"
    return {
        "notes": item["redis_images"].get("notes", ""),
        "usage": "只在需要近期图像时，使用已确认的 question，平台自动拼接 Key 前缀。number 默认 10，最多 30。"
                 "试读不写入文件。用户要求保存时调用 import，category 优先使用匹配方案的大类，缺省 redis，version 缺省 latest。",
        "storage": str(Path(root) / "{category}" / "{question}" / "{version}"),
        "preview": f"POST {endpoint}/read",
        "import": f"POST {endpoint}/import",
        "body": {"question": "题型标识", "number": 10},
    }


@router.post("/redis-images")
def create_card():
    with catalog._lock:
        data = catalog._read_store()
        records = data.setdefault("capabilities", [])
        for item in records:
            if item.get("redis_images") and not item.get("source_id") and item["status"] != "deleted":
                return item
        item = {
            "id": f"cap-{uuid4().hex[:12]}", "type": "服务", "source_type": "service",
            "name": "Redis 图像读取", "status": "published", "source_location": "",
            "summary": "按 question 读取最新 10 张图像，可保存到标准目录。保留原队列。",
            "runtime": "Redis List", "invocation": "LRANGE", "categories": ["数据服务"],
            "purpose_tags": ["数据质量与采样"], "inputs": ["question", "number"], "outputs": ["图像"],
            "redis_images": {"version": uuid4().hex, "host": "", "port": 6379, "db": 0,
                             "tls": False, "key_template": "", "newest_first": True,
                             "image_field": "", "has_credentials": False},
        }
        records.insert(0, item)
        catalog._write_store(data)
        return item


def _card(data: dict, capability_id: str) -> dict:
    for item in data.get("capabilities", []):
        if item.get("id") == capability_id and item.get("redis_images") and item["status"] != "deleted":
            return item
    raise HTTPException(404, "Redis 图像卡不存在")


@router.put("/{capability_id}/redis-images")
def configure(capability_id: str, config: Config, as_new: bool = False, reuse_credentials: bool = False):
    template = config.key_template.strip()
    if template.endswith(":"):
        template += "{question}"
    if any(char in template.replace("{question}", "") for char in "{}*?[]"):
        raise HTTPException(422, "请填写固定 Key 或使用 {question} 的路由模板")
    if "{question}" in template and (not template.endswith("{question}") or template.count("{question}") != 1):
        raise HTTPException(422, "请使用 Key 前缀或以 {question} 结尾的模板")
    scheme = "rediss" if config.tls else "redis"
    address = f"{scheme}://{config.host}:{config.port}/{config.db}"
    username = config.username.get_secret_value()
    password = config.password.get_secret_value()
    if username and not password:
        raise HTTPException(422, "更新用户名时请同时填写密码")
    with catalog._lock:
        data = catalog._read_store()
        item = _card(data, capability_id)
        if item["redis_images"]["version"] != config.version:
            raise HTTPException(409, "配置已变化，请重新打开能力卡")
        if as_new:
            try:
                item = catalog.new_configuration(data["capabilities"], item, config.name)
            except ValueError as error:
                raise HTTPException(422, str(error)) from error
        elif config.name:
            if any(record is not item and record["status"] != "deleted"
                   and record["name"].casefold() == config.name.casefold() for record in data["capabilities"]):
                raise HTTPException(409, "已有同名能力，请修改名称")
            item["name"] = config.name
        if not config.host and not template and not item["redis_images"]["key_template"] and not password:
            item["redis_images"].update(notes=config.notes, version=uuid4().hex)
            catalog._write_store(data)
            return item
        if not config.host or not template:
            raise HTTPException(422, "请同时填写主机地址和 Key 前缀")
        secrets = data.setdefault("redis_credentials", {})
        target_id = item["id"]
        if as_new and reuse_credentials and not password and not config.clear_credentials:
            if item["source_location"] != address or capability_id not in secrets:
                raise HTTPException(422, "仅可在同一 Redis 连接下沿用已保存的账密")
            secrets[target_id] = secrets[capability_id]
        if config.clear_credentials or item["source_location"] != address:
            secrets.pop(target_id, None)
        if password:
            try:
                secrets[target_id] = local_credentials.protect(
                    json.dumps({"username": username or None, "password": password}), address
                )
            except Exception:
                raise HTTPException(500, "无法使用当前 Windows 账户保存凭据") from None
        item["source_location"] = address
        item["redis_images"] = {
            **config.model_dump(exclude={"name", "username", "password", "clear_credentials"}),
            "key_template": template, "version": uuid4().hex, "has_credentials": target_id in secrets,
        }
        item["summary"] = "按 question 读取最新 10 张图像，可保存到标准目录。保留原队列。"
        item["entrypoints"] = [
            f'POST http://127.0.0.1:4101/api/capabilities/{target_id}/redis-images/read '
            'JSON {"question":"题型标识","number":10}，返回 images（Data URL 数组）和 skipped（跳过数）',
            f'POST http://127.0.0.1:4101/api/capabilities/{target_id}/redis-images/import '
            'JSON {"question":"题型标识","number":10,"category":"redis","version":"latest"}，返回文件路径',
        ]
        catalog._write_store(data)
        return item


@router.post("/{capability_id}/redis-images/read")
def read_images(capability_id: str, query: Query):
    result = _fetch(capability_id, query)
    return {"images": result["images"], "skipped": result["skipped"]}


def import_images(capability_id: str, query: ImportQuery, root: Path):
    return _fetch(capability_id, query, root=root, category=query.category, version=query.version)


def _fetch(capability_id: str, query: Query, **destination):
    data = catalog._read_store()
    item = _card(data, capability_id)
    config = item["redis_images"]
    if item["status"] != "published" or not config["key_template"]:
        raise HTTPException(409, "请先配置并启用 Redis 图像卡")
    if "{question}" in config["key_template"] and not query.question:
        raise HTTPException(422, "请填写 question")
    if destination and "{question}" not in config["key_template"]:
        raise HTTPException(422, "保存到标准目录需要配置按 question 取图的 Key 前缀")
    prefix = config["key_template"].removesuffix("{question}")
    question = query.question if "{question}" in config["key_template"] else ""
    secret = data.get("redis_credentials", {}).get(capability_id)
    credentials = {}
    if secret:
        try:
            credentials = json.loads(local_credentials.unprotect(secret, item["source_location"]))
        except Exception:
            raise HTTPException(409, "无法读取本地凭据，请重新填写账密") from None
    try:
        adapter = toolkit.load(toolkit.SERVICE_ENTRIES["redis_images"])
        return adapter.run(config["host"], prefix, question, number=query.number, port=config["port"],
                           db=config["db"], tls=config["tls"], newest_first=config["newest_first"],
                           image_field=config["image_field"], **credentials, **destination)
    except redis.AuthenticationError:
        raise HTTPException(502, "Redis 认证失败，请检查账密") from None
    except redis.ResponseError:
        raise HTTPException(502, "Redis 拒绝读取，请检查列表类型和 LRANGE 权限") from None
    except redis.RedisError:
        raise HTTPException(502, "Redis 连接失败，请检查地址、端口和 TLS") from None
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    except OSError:
        raise HTTPException(422, "无法写入标准目录，请检查存储配置和权限") from None
