import ipaddress
import json
import urllib.error
import urllib.request
from urllib.parse import urlsplit


def validate_url(value: str) -> str:
    if any(ch.isspace() or ord(ch) < 32 for ch in value):
        raise ValueError("服务地址不能包含空白或控制字符")
    url = urlsplit(value)
    if url.scheme not in ("http", "https") or not url.hostname or url.username or url.password or url.query or url.fragment:
        raise ValueError("请使用 HTTP(S) 地址，请单独填写凭据")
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


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request_http(url: str, headers: dict, limit: int = 65536, *, timeout: int = 4,
                 service: str = "监控服务", payload: dict | None = None) -> tuple[int, bytes]:
    body = None
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        if len(body) > 20 * 1024:
            raise ValueError("消息超过 20 KiB，请缩短内容")
        headers = {**headers, "Content-Type": "application/json; charset=utf-8"}
    request = urllib.request.Request(url, headers=headers, data=body, method="POST" if body else "GET")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            status = response.status
            raw = response.read(limit + 1)
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            raise ValueError(f"{service}拒绝访问（HTTP {error.code}），请检查凭据和权限") from None
        raise ValueError(f"{service}返回 HTTP {error.code}") from None
    except TimeoutError:
        raise ValueError(f"{service}响应超时（{timeout} 秒）") from None
    except urllib.error.URLError as error:
        if isinstance(error.reason, TimeoutError):
            raise ValueError(f"{service}连接超时（{timeout} 秒）") from None
        raise ValueError(f"{service}连接失败，请检查地址、证书和网络") from None
    except (OSError, ValueError, UnicodeError):
        raise ValueError(f"{service}连接失败，请检查地址、证书和网络") from None
    if len(raw) > limit:
        raise ValueError(f"{service}响应超过 {limit // 1024} KiB")
    return status, raw


def request_json(url: str, headers: dict, limit: int = 65536, *, timeout: int = 4,
                 service: str = "监控服务", payload: dict | None = None) -> object:
    _, raw = request_http(url, headers, limit, timeout=timeout, service=service, payload=payload)
    try:
        return json.loads(raw)
    except (ValueError, RecursionError):
        raise ValueError(f"{service}需要返回 JSON") from None
