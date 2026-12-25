from __future__ import annotations

import base64
import ipaddress
import json
import math
import os
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Literal
from urllib.parse import quote, urlencode, urlsplit
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

from . import capability_service as catalog


ReportQuery = Literal["health", "tasks", "hourly_report", "night_report", "daily_report"]
ENDPOINTS = {
    "health": "health", "tasks": "tasks", "hourly_report": "reports/hourly_report",
    "night_report": "reports/night_report", "daily_report": "reports/daily_report",
}
PURPOSES = {
    "health": "检查服务是否正常",
    "tasks": "查看任务列表、下次运行时间和上次是否出错",
    "hourly_report": "查询小时调用量",
    "night_report": "查询夜间调用量",
    "daily_report": "查询每日调用量",
}
REPORT_TIME = "at 可选，格式 YYYY-MM-DD HH:mm，留空查最近一个时段"
REPORT_TIMEOUT_SECONDS = 30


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


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _request_json(url: str, headers: dict, limit: int = 65536, *, timeout: int = 4) -> object:
    request = urllib.request.Request(url, headers=headers, method="GET")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            raw = response.read(limit + 1)
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            raise ValueError(f"监控服务拒绝访问（HTTP {error.code}），请检查凭据和权限") from None
        raise ValueError(f"监控服务返回 HTTP {error.code}") from None
    except TimeoutError:
        raise ValueError(f"监控服务响应超时（{timeout} 秒）") from None
    except urllib.error.URLError as error:
        if isinstance(error.reason, TimeoutError):
            raise ValueError(f"监控服务连接超时（{timeout} 秒）") from None
        raise ValueError("监控服务连接失败，请检查地址、证书和网络") from None
    except (OSError, ValueError, UnicodeError):
        raise ValueError("监控服务连接失败，请检查地址、证书和网络") from None
    if len(raw) > limit:
        raise ValueError(f"监控响应超过 {limit // 1024} KiB")
    try:
        return json.loads(raw)
    except (ValueError, RecursionError):
        raise ValueError("监控服务需要返回 JSON") from None


def probe(config: MonitorConfig) -> dict:
    if config.kind != "metric":
        raise ValueError("请先保存服务，再选择接口试读")
    headers = {"Accept": "application/json"}
    if config.token_env:
        token = os.getenv(config.token_env)
        if not token:
            raise ValueError("服务端未配置指定的令牌环境变量")
        headers["Authorization"] = f"Bearer {token}"
    value = _request_json(config.url, headers)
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
        import win32crypt
        encrypted = win32crypt.CryptProtectData(key.encode(), "VisPraxis", url.encode(), None, None, 1)
        return base64.b64encode(encrypted).decode()
    except Exception:
        raise ValueError("无法使用 Windows 用户凭据保护 API Key") from None


def _read_key(item: dict) -> str:
    encrypted = catalog._read_store().get("monitor_keys", {}).get(item["id"])
    if not encrypted:
        raise ValueError("请先在能力中心编辑监控服务并填写 API Key")
    try:
        import win32crypt
        _, key = win32crypt.CryptUnprotectData(base64.b64decode(encrypted), item["url"].encode(), None, None, 1)
        return key.decode()
    except Exception:
        raise ValueError("无法读取 API Key，请在当前 Windows 账户下重新填写") from None


def describe(record: dict) -> dict:
    config = record["monitor"]
    url = record["source_location"]
    read_url = f"http://127.0.0.1:4101/api/monitors/{record['id']}/read"
    if config.get("kind") == "usage":
        routes = [
            {
                "query": query, "path": f"/{path}", "purpose": PURPOSES[query],
                "auth": "无需凭据" if query == "health" else "X-API-Key",
                "parameters": REPORT_TIME if query.endswith("_report") else "",
            }
            for query, path in ENDPOINTS.items()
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


def save_monitor(config: MonitorConfig, monitor_id: str | None = None, version: str | None = None) -> dict:
    sample = probe(config) if config.kind == "metric" else {"name": config.name}
    with catalog._lock:
        data = catalog._read_store()
        records = data.setdefault("capabilities", [])
        existing = next((item for item in records if item.get("id") == monitor_id), None)
        if monitor_id and (not existing or not existing.get("monitor") or existing["status"] == "deleted"
                           or existing["monitor"]["version"] != version):
            raise ValueError("监控配置已变化，请重新打开")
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
        keys = data.setdefault("monitor_keys", {})
        if config.kind == "usage":
            if existing and existing["source_location"] != config.url:
                keys.pop(record["id"], None)
            if config.api_key:
                keys[record["id"]] = _protect_key(config.api_key, config.url)
            record["summary"] = "查询服务健康、任务列表和小时、夜间、日报"
            record["outputs"] = list(ENDPOINTS)
            record["monitor"].update(kind="usage", has_key=record["id"] in keys)
        else:
            keys.pop(record["id"], None)
        if existing:
            existing.update(record)
        else:
            records.append(record)
        catalog._write_store(data)
    return {**sample, "id": record["id"], "version": record["monitor"]["version"]}


def get_monitor(monitor_id: str, version: str | None = None) -> dict:
    item = next((item for item in monitors() if item["id"] == monitor_id and item["status"] == "published"), None)
    if not item:
        raise ValueError("监控服务已停用或不存在")
    if version and item["version"] != version:
        raise ValueError("监控配置已变更，请重新选择触发条件")
    return item


def _read_usage(item: dict, query: ReportQuery | None, at: str | None) -> dict:
    if query not in ENDPOINTS:
        raise ValueError("请选择要查询的监控接口")
    url = item["url"].rstrip("/") + "/" + ENDPOINTS[query]
    if at:
        if not query.endswith("_report"):
            raise ValueError("仅报表支持指定时间")
        try:
            at = datetime.strptime(at, "%Y-%m-%d %H:%M").strftime("%Y-%m-%d %H:%M")
        except ValueError:
            raise ValueError("时间格式应为 YYYY-MM-DD HH:mm") from None
        url += "?" + urlencode({"at": at}, quote_via=quote)
    headers = {"Accept": "application/json"}
    if query != "health":
        headers["X-API-Key"] = _read_key(item)
    timeout = REPORT_TIMEOUT_SECONDS if query.endswith("_report") else 4
    data = _request_json(url, headers, 262144, timeout=timeout)
    if query != "health" and headers["X-API-Key"] in json.dumps(data, ensure_ascii=False):
        raise ValueError("监控响应包含凭据，已阻止返回")
    return {"name": item["name"], "field": query, "data": data, "at": at,
            "observed_at": datetime.now(timezone.utc).isoformat()}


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
        sample["purpose"] = PURPOSES[query]
    return {**sample, "id": monitor_id, "version": item["version"]}
