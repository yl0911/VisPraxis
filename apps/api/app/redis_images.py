import json
from pathlib import Path
from typing import Annotated, Literal
from uuid import uuid4

import redis
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, SecretStr, StringConstraints

from . import capability_service as catalog
from . import local_credentials
from . import redis_adapter

router = APIRouter(prefix="/api/capabilities")


class Config(BaseModel):
    version: str
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)] | None = None
    host: str = Field(pattern=r"^[a-zA-Z0-9_.-]*$", max_length=253)
    port: int = Field(default=6379, ge=1, le=65535)
    db: int = Field(default=0, ge=0, le=65535)
    tls: bool = False
    key_template: str = Field(max_length=512)
    read_mode: Literal["question", "fixed"] | None = None
    notes: str = Field(default="", max_length=1000)
    newest_first: bool = True
    image_field: str = Field(default="", max_length=128)
    target_groups: int = Field(default=10, ge=1, le=1000)
    username: SecretStr = SecretStr("")
    password: SecretStr = SecretStr("")
    clear_credentials: bool = False


class Query(BaseModel):
    model_config = {"extra": "forbid"}
    question: str = Field(default="", pattern=r"^[\w.-]*$", max_length=256)
    number: int = Field(default=10, ge=1, le=30, description="读取组数，每条记录为一组")


class ImportQuery(Query):
    question: str = Field(min_length=1, max_length=160, pattern=r"^[\w.-]+$")


def describe(item: dict) -> dict:
    endpoint = f"http://127.0.0.1:4101/api/capabilities/{item['id']}/redis-images"
    by_question = "{question}" in item["redis_images"]["key_template"]
    body = {"question": "题型标识" if by_question else "存储目录标识", "number": 10}
    preview_body = body if by_question else {"number": 10}
    return {
        "notes": catalog.service_notes(item),
        "read_mode": "按题型读取" if by_question else "固定 Key",
        "question_usage": ("传入完整题型标识，平台按题型选择队列并命名存储目录。" if by_question else
                           "始终读取同一队列。question 只命名存储目录，无法筛选题型。需要按题型读取时请使用对应的卡片。"),
        "number_unit": "每次读取组数，范围 1–30，默认 10 组，每组可含一张或多张图。",
        "preview": f"POST {endpoint}/read?preview=true",
        "preview_body": preview_body,
        "preview_usage": "测试卡片、检查连接或只读试读时使用 preview，发送 preview_body 作为 JSON。只读取一次，不写文件、不淘汰旧数据。"
                         + ("必须填写题型标识。" if by_question else "固定 Key 试读无需 question，结果仅代表该固定队列。"),
        "storage": "read 返回图像并保存，import 仅返回保存结果。两者都要求 question，保存到 redis/{question}/{年月日}/，按组去重并限制保留量。",
        "report": "按用户问题和备注选择相关结果。preview 和 read 的 groups 长度为读取组数，count 为图像数。skipped 为跳过组数，skipped_images 为跳过张数。"
                  "预览写入 0 张。read 用 storage.created 统计写入张数，import 用顶层 created 和 created_groups 统计新增张数和组数。"
                  "0 组且无跳过时无法区分 Key 不存在与队列为空。不要在回复中输出图像的 Base64。",
        "read": f"POST {endpoint}/read",
        "body": body,
        "import": f"POST {endpoint}/import",
        "import_body": body,
        "retention_limit": item["redis_images"].get("target_groups", 10),
    }


@router.post("/redis-images")
def create_card():
    with catalog._lock:
        data = catalog._read_store()
        records = data.setdefault("capabilities", [])
        for item in records:
            if item.get("redis_images") and not item.get("source_id") and item["status"] != "deleted":
                return catalog.public_card(item)
        item = {
            "id": f"cap-{uuid4().hex[:12]}", "type": "服务", "source_type": "service",
            "name": "Redis 图像读取", "status": "published", "source_location": "",
            **catalog.REDIS_IMAGE_INFO, "categories": ["数据服务"],
            "purpose_tags": ["数据质量与采样"], "inputs": ["question", "number"], "outputs": ["图像"],
            "redis_images": {"version": uuid4().hex, "host": "", "port": 6379, "db": 0,
                             "tls": False, "key_template": "", "newest_first": True,
                             "image_field": "", "target_groups": 10, "has_credentials": False},
        }
        records.insert(0, item)
        catalog._write_store(data)
        return catalog.public_card(item)


def _card(data: dict, capability_id: str) -> dict:
    for item in data.get("capabilities", []):
        if item.get("id") == capability_id and item.get("redis_images") and item["status"] != "deleted":
            return item
    raise HTTPException(404, "Redis 图像卡不存在")


@router.put("/{capability_id}/redis-images")
def configure(capability_id: str, config: Config, as_new: bool = False, reuse_credentials: bool = False):
    template = config.key_template.strip()
    if template and config.read_mode == "question" and not template.endswith("{question}"):
        template = template.removesuffix(":") + ":{question}"
    elif config.read_mode is None and template.endswith(":"):
        template += "{question}"
    if config.read_mode == "fixed" and "{question}" in template:
        raise HTTPException(422, "固定 Key 不能包含 {question}，请填写完整 Key")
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
        if not template and item["source_location"] == address:
            template = item["redis_images"]["key_template"]
            if template and config.read_mode and ("{question}" in template) != (config.read_mode == "question"):
                raise HTTPException(422, "切换读取模式时请重新填写 Key 前缀或完整 Key")
        if not config.host and not template and not item["redis_images"]["key_template"] and not password:
            item["redis_images"].update(notes=config.notes, version=uuid4().hex)
            catalog._write_store(data)
            return catalog.public_card(item)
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
            **config.model_dump(exclude={"name", "username", "password", "clear_credentials", "read_mode"}),
            "key_template": template, "version": uuid4().hex, "has_credentials": target_id in secrets,
        }
        item.update(catalog.REDIS_IMAGE_INFO)
        guide = describe(item)
        body = json.dumps(guide["body"], ensure_ascii=False)
        item["entrypoints"] = [
            f'{guide["preview"]} JSON {json.dumps(guide["preview_body"], ensure_ascii=False)}，只读预览',
            f'{guide["read"]} JSON {body}，按组读取，返回 groups、images 和 skipped',
            f'{guide["import"]} JSON {body}，按卡片保留上限保存到 redis/question/年月日',
        ]
        catalog._write_store(data)
        return catalog.public_card(item)


def fetch(capability_id: str, query: Query, *, root: Path | None = None, return_images: bool = True):
    data = catalog._read_store()
    item = _card(data, capability_id)
    config = item["redis_images"]
    if item["status"] != "published" or not config["key_template"]:
        raise HTTPException(409, "请先配置并启用 Redis 图像卡")
    if "{question}" in config["key_template"] and not query.question:
        raise HTTPException(422, "请填写 question")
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
        return redis_adapter.run(config["host"], prefix, question, number=query.number, port=config["port"],
                           db=config["db"], tls=config["tls"], newest_first=config["newest_first"],
                           image_field=config["image_field"], target_groups=config.get("target_groups", 10),
                           directory_question=query.question if root else "", root=root, card_id=capability_id,
                           return_images=return_images, **credentials)
    except redis.AuthenticationError:
        raise HTTPException(502, "Redis 认证失败，请检查账密") from None
    except redis.ResponseError as error:
        reason = str(error).upper()
        if reason.startswith("WRONGTYPE"):
            detail = "Redis 数据类型不匹配。此卡支持 List 和 Hash，请核对 Key 前缀、数据库编号和存储类型。"
        elif reason.startswith("NOPERM") or "NO PERMISSIONS" in reason:
            detail = "Redis 权限不足。请检查当前账号的 LRANGE、HSCAN 权限及允许访问的 Key 范围。"
        else:
            detail = "Redis 返回读取错误，请检查服务状态和连接配置。"
        raise HTTPException(502, detail) from None
    except redis.RedisError:
        raise HTTPException(502, "Redis 连接失败，请检查地址、端口和 TLS") from None
    except ValueError as error:
        raise HTTPException(422, str(error)) from None
    except OSError:
        raise HTTPException(422, "无法写入标准目录，请检查存储配置和权限") from None
