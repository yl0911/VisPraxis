from __future__ import annotations

import ipaddress
import json
import math
import os
from datetime import datetime, timezone
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

from . import capability_service as catalog
from . import local_credentials
from . import toolkit


ReportQuery = Literal["health", "tasks", "hourly_report", "night_report", "daily_report"]


def _admin_monitor():
    return toolkit.load(toolkit.SERVICE_ENTRIES["admin_monitor"])


class MonitorConfig(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    name: str = Field(min_length=1, max_length=80)
    notes: str = Field(default="", max_length=1000)
    url: str = Field(min_length=1, max_length=1024)
    kind: Literal["metric", "usage"] = "metric"
    field: str = Field(default="", max_length=180, pattern=r"^(?:[\w-]+(\.[\w-]+)*)?$")
    api_key: SecretStr | None = Field(default=None, max_length=512)
    token_env: str = Field(default="", max_length=100, pattern=r"^(?:VISPRAXIS_MONITOR_[A-Za-z0-9_]+)?$")

    @model_validator(mode="after")
    def validate_kind(self):
        if self.kind == "metric":
            if not self.field or self.api_key:
                raise ValueError("数值监控需要指定字段路径，令牌请使用环境变量")
        elif self.field or self.token_env or not self.url.rstrip("/").endswith("/api/v1"):
            raise ValueError("调用量监控请填写以 /api/v1 结尾的服务地址")
        return self

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: str) -> str:
        url = urlsplit(value)
        if url.scheme not in ("http", "https") or not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError("请使用 HTTP(S) 地址，凭据请通过环境变量配置")
        if url.port is not None and not 1 <= url.port <= 65535:
            raise ValueError("服务端口无效")
        if url.scheme == "http" and url.hostname != "localhost":
            try:
                address = ipaddress.ip_address(url.hostname)
            except ValueError:
                raise ValueError("HTTP 仅支持本机或内网 IP，其他服务请使用 HTTPS") from None
            if not (address.is_loopback or address.is_private) or address.is_link_local or address.is_unspecified:
                raise ValueError("HTTP 仅支持本机或内网 IP")
        return value


class MonitorTrigger(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    monitor_id: str = Field(min_length=1, max_length=80)
    version: str = Field(min_length=1, max_length=80)
    operator: Literal["<", "<=", ">", ">="]
    threshold: float
    interval_seconds: int = Field(ge=5, le=86400)


def probe(config: MonitorConfig) -> dict:
    if config.kind != "metric":
        raise ValueError("请先保存服务，再选择接口试读")
    headers = {"Accept": "application/json"}
    if config.token_env:
        token = os.getenv(config.token_env)
        if not token:
            raise ValueError("服务端未配置指定的令牌环境变量")
        headers["Authorization"] = f"Bearer {token}"
    value = _admin_monitor().request_json(config.url, headers)
    for key in config.field.split("."):
        if not isinstance(value, dict) or key not in value:
            raise ValueError(f"响应中缺少指标字段 {config.field}")
        value = value[key]
    if type(value) not in (float, int) or abs(value) > 1e308 or not math.isfinite(value):
        raise ValueError("监控指标必须是有限数值")
    return {"name": config.name, "field": config.field, "value": value, "observed_at": datetime.now(timezone.utc).isoformat()}


def _protect_key(secret: SecretStr, url: str) -> str:
    key = secret.get_secret_value().strip()
    if not key or not key.isascii() or not key.isprintable() or " " in key:
        raise ValueError("请填写有效的 API Key")
    try:
        return local_credentials.protect(key, url)
    except Exception:
        raise ValueError("无法使用 Windows 用户凭据保护 API Key") from None


def _read_key(item: dict) -> str:
    encrypted = catalog._read_store().get("monitor_keys", {}).get(item["id"])
    if not encrypted:
        raise ValueError("请先在能力中心编辑监控服务并填写 API Key")
    try:
        return local_credentials.unprotect(encrypted, item["url"])
    except Exception:
        raise ValueError("无法读取 API Key，请在当前 Windows 账户下重新填写") from None


def describe(record: dict) -> dict:
    config = record["monitor"]
    url = record["source_location"]
    read_url = f"http://127.0.0.1:4101/api/monitors/{record['id']}/read"
    if config.get("kind") == "usage":
        admin_monitor = _admin_monitor()
        routes = [
            {
                "query": query, "path": f"/{path}", "purpose": admin_monitor.PURPOSES[query],
                "auth": "无需凭据" if query == "health" else "X-API-Key",
                "parameters": admin_monitor.REPORT_TIME if query.endswith("_report") else "",
            }
            for query, path in admin_monitor.ENDPOINTS.items()
        ]
    else:
        routes = [{
            "path": urlsplit(url).path or "/", "purpose": f"读取数值字段 {config['field']}",
            "auth": "Bearer" if config.get("token_env") else "无需凭据", "parameters": "",
        }]
    return {
        "notes": config.get("notes", ""), "routes": routes,
        "agent_read": f"POST {read_url}" + ("?query=<query>" if config.get("kind") == "usage" else ""),
    }


def monitors() -> list[dict]:
    return [
        {"id": item["id"], "name": item["name"], "status": item["status"], "url": item["source_location"],
         **item["monitor"], **describe(item)}
        for item in catalog.list_capabilities() if item.get("monitor") and item.get("status") in ("published", "disabled")
    ]


def ensure_admin_card() -> dict:
    with catalog._lock:
        data = catalog._read_store()
        records = data.setdefault("capabilities", [])
        for item in records:
            if (item.get("monitor", {}).get("kind") == "usage" and not item.get("source_id")
                    and item["status"] != "deleted"):
                return item
        item = {
            "id": f"cap-{uuid4().hex[:12]}", "name": "admin 通过率监控服务", "type": "服务",
            "source_type": "service", "source_location": "", "status": "published",
            "summary": "查询服务健康、任务列表和小时、夜间、日报", "categories": ["监控服务"],
            "purpose_tags": ["自动化与运维"], "runtime": "HTTP JSON", "invocation": "GET",
            "outputs": list(_admin_monitor().ENDPOINTS),
            "monitor": {"kind": "usage", "version": uuid4().hex, "field": "", "token_env": "",
                        "has_key": False, "notes": ""},
        }
        records.insert(0, item)
        catalog._write_store(data)
        return item


def save_monitor(config: MonitorConfig, monitor_id: str | None = None, version: str | None = None, *,
                 as_new: bool = False, reuse_credentials: bool = False) -> dict:
    sample = probe(config) if config.kind == "metric" else {"name": config.name}
    with catalog._lock:
        data = catalog._read_store()
        records = data.setdefault("capabilities", [])
        existing = next((item for item in records if item.get("id") == monitor_id), None)
        if monitor_id and (not existing or not existing.get("monitor") or existing["status"] == "deleted"
                           or existing["monitor"]["version"] != version):
            raise ValueError("监控配置已变化，请重新打开")
        if as_new and not existing:
            raise ValueError("请先选择原监控服务")
        if any(item is not existing and item.get("monitor") and item.get("status") != "deleted"
               and item["name"].casefold() == config.name.casefold() for item in records):
            raise ValueError("已有同名监控服务")
        record = {
            "id": monitor_id or f"cap-{uuid4().hex[:12]}", "type": "服务", "name": config.name,
            "source_type": "service", "source_location": config.url, "status": "published",
            "summary": f"读取 {config.field} 的实时数值", "categories": ["监控服务"], "purpose_tags": ["自动化与运维"],
            "runtime": "HTTP JSON", "invocation": "GET", "outputs": [config.field],
            "monitor": {"field": config.field, "token_env": config.token_env, "version": uuid4().hex, "notes": config.notes},
        }
        if as_new:
            target = catalog.new_configuration(records, existing, config.name)
            record.update(id=target["id"], source_id=target["source_id"], status=target["status"])
        else:
            target = existing
        keys = data.setdefault("monitor_keys", {})
        if config.kind == "usage":
            if as_new and reuse_credentials and not config.api_key:
                if existing["source_location"] != config.url or monitor_id not in keys:
                    raise ValueError("仅可在同一服务地址下沿用已保存的 API Key")
                keys[record["id"]] = keys[monitor_id]
            if existing and existing["source_location"] != config.url:
                keys.pop(record["id"], None)
            if config.api_key:
                keys[record["id"]] = _protect_key(config.api_key, config.url)
            record["summary"] = "查询服务健康、任务列表和小时、夜间、日报"
            record["outputs"] = list(_admin_monitor().ENDPOINTS)
            record["monitor"].update(kind="usage", has_key=record["id"] in keys)
        else:
            keys.pop(record["id"], None)
        if target:
            target.update(record)
        else:
            records.append(record)
        catalog._write_store(data)
    return {**sample, "id": record["id"], "version": record["monitor"]["version"]}


def get_monitor(monitor_id: str, version: str | None = None) -> dict:
    item = next((item for item in monitors() if item["id"] == monitor_id and item["status"] == "published"), None)
    if not item:
        raise ValueError("监控服务已停用或不存在")
    if not item["url"]:
        raise ValueError("请先配置监控服务地址")
    if version and item["version"] != version:
        raise ValueError("监控配置已变更，请重新选择触发条件")
    return item


def _read_usage(item: dict, query: ReportQuery | None, at: str | None) -> dict:
    admin_monitor = _admin_monitor()
    if query not in admin_monitor.ENDPOINTS:
        raise ValueError("请选择要查询的监控接口")
    key = "" if query == "health" else _read_key(item)
    return {"name": item["name"], **admin_monitor.run(item["url"], query, api_key=key, at=at)}


def read_monitor(monitor_id: str, version: str | None = None, *, query: ReportQuery | None = None, at: str | None = None) -> dict:
    item = get_monitor(monitor_id, version)
    if item.get("kind") == "usage":
        sample = _read_usage(item, query, at)
    else:
        if query or at:
            raise ValueError("数值监控不支持报表查询")
        config = MonitorConfig(**{key: item[key] for key in ("name", "field", "url", "token_env")})
        sample = probe(config)
    get_monitor(monitor_id, item["version"])
    if item["notes"]:
        sample["notes"] = item["notes"]
    if item.get("kind") == "usage":
        sample["purpose"] = _admin_monitor().PURPOSES[query]
    return {**sample, "id": monitor_id, "version": item["version"]}
