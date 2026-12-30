import json
import re
from datetime import datetime, timezone
from urllib.parse import quote, urlencode

from .http_service import request_json, validate_url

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


def resolve_paths(overrides: dict[str, str]) -> dict[str, str]:
    paths = ENDPOINTS.copy()
    for query, value in overrides.items():
        if query not in paths:
            raise ValueError("未知的监控接口")
        route = value.strip().removeprefix("/")
        path, separator, params = route.partition("?")
        if (len(route) > 512 or not re.fullmatch(r"[\w.-]+(?:/[\w.-]+)*/?", path, re.ASCII)
                or any(segment in (".", "..") for segment in path.split("/"))):
            raise ValueError(f"{PURPOSES[query]}请填写相对路径，例如 reports/daily_report")
        if separator:
            names = set()
            for pair in params.split("&"):
                if not re.fullmatch(r"[\w.-]+=[\w.-]+", pair, re.ASCII):
                    raise ValueError("固定参数请使用名称=值，例如 report?task=hourly")
                name = pair.partition("=")[0].lower()
                if name == "at" or name in names:
                    raise ValueError("固定参数不能重复，报表时间 at 由查询时传入")
                names.add(name)
        paths[query] = route
    return paths


def run(base_url: str, query: str, *, api_key: str = "", at: str | None = None,
        route_paths: dict[str, str] | None = None) -> dict:
    validate_url(base_url)
    if query not in ENDPOINTS:
        raise ValueError("请选择要查询的监控接口")
    url = base_url.rstrip("/") + "/" + resolve_paths(route_paths or {})[query]
    if at:
        if not query.endswith("_report"):
            raise ValueError("仅报表支持指定时间")
        try:
            at = datetime.strptime(at, "%Y-%m-%d %H:%M").strftime("%Y-%m-%d %H:%M")
        except ValueError:
            raise ValueError("时间格式应为 YYYY-MM-DD HH:mm") from None
        url += ("&" if "?" in url else "?") + urlencode({"at": at}, quote_via=quote)
    headers = {"Accept": "application/json"}
    if query != "health":
        if not api_key:
            raise ValueError("请配置 API Key")
        headers["X-API-Key"] = api_key
    timeout = REPORT_TIMEOUT_SECONDS if query.endswith("_report") else 4
    data = request_json(url, headers, 262144, timeout=timeout)
    if query != "health" and headers["X-API-Key"] in json.dumps(data, ensure_ascii=False):
        raise ValueError("监控响应包含凭据，已阻止返回")
    return {"field": query, "data": data, "at": at,
            "observed_at": datetime.now(timezone.utc).isoformat()}
