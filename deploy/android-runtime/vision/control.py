"""本机控制面的客户端：确定 holder、查当前虚拟屏、取虚拟屏画面。

控制面是 App 主进程里的 LocalControlServer，发现文件 ~/.beecodeai/local-control.json，
鉴权是 Authorization: Bearer <controlToken>；屏幕状态只存在 App 内存里，这里不缓存。

vision 的两个读命令（screenshot / tree）按同一个规则选目标屏：
没有虚拟屏读物理屏；当前会话持有虚拟屏读虚拟屏；被别的会话占用时报错，
不静默读物理屏（否则被接管的一方会拿错误画面做决策）。
"""

import base64
import json
import os
import urllib.error
import urllib.parse
import urllib.request

DISCOVERY_PATH = os.path.join(".beecodeai", "local-control.json")
TIMEOUT_SECONDS = 5
# 本机回环不能被环境里的 HTTP(S)_PROXY 接管：那条代理是给外网用的。
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

EXIT_BUSY = 2
EXIT_ENV = 3


class ControlError(Exception):
    """控制面不可达，或返回了错误；exit_code 是 vision 的退出码。"""

    def __init__(self, message, exit_code=EXIT_ENV):
        super().__init__(message)
        self.exit_code = exit_code


def discovery_path(env=None):
    env = os.environ if env is None else env
    return os.path.join(env.get("HOME") or os.path.expanduser("~"), DISCOVERY_PATH)


def read_discovery(env=None):
    path = discovery_path(env)
    if not os.path.exists(path):
        raise ControlError("本机服务没有运行：找不到 %s（先请用户在本机页启动本机服务）" % path)
    try:
        with open(path, "r", encoding="utf-8") as handle:
            parsed = json.load(handle)
    except (OSError, ValueError) as error:
        raise ControlError("无法读取 %s：%s" % (path, error))
    port = parsed.get("controlPort")
    token = parsed.get("controlToken")
    if isinstance(port, bool) or not isinstance(port, int) or not 0 < port < 65536:
        raise ControlError("%s 内容不完整：需要 controlPort 和 controlToken" % path)
    if not isinstance(token, str) or not token:
        raise ControlError("%s 内容不完整：需要 controlPort 和 controlToken" % path)
    return port, token


def holder_from_context(env=None):
    """holder 只取 agentId/taskId，和 browser / screen 命令同一套拼法。"""
    env = os.environ if env is None else env
    encoded = env.get("BEECODEAI_SESSION_CONTEXT") or ""
    if not encoded:
        raise ControlError("没有 BEECODEAI_SESSION_CONTEXT，无法确定当前会话：加 --physical 直接读物理屏")
    try:
        payload = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).decode("utf-8"))
    except (ValueError, TypeError):
        raise ControlError("BEECODEAI_SESSION_CONTEXT 不是有效的 base64url JSON")
    agent_id = payload.get("agentId") if isinstance(payload, dict) else None
    task_id = payload.get("taskId") if isinstance(payload, dict) else None
    if (
        isinstance(agent_id, bool)
        or not isinstance(agent_id, int)
        or agent_id <= 0
        or isinstance(task_id, bool)
        or not isinstance(task_id, int)
        or task_id <= 0
    ):
        raise ControlError("BEECODEAI_SESSION_CONTEXT 缺少 agentId/taskId")
    return "agent-%d/task-%d" % (agent_id, task_id)


def _format_time(ms):
    import datetime

    return datetime.datetime.fromtimestamp(ms / 1000).strftime("%Y-%m-%d %H:%M:%S")


def _error_message(status, payload, env):
    try:
        body = json.loads(payload.decode("utf-8")) if payload else {}
    except ValueError:
        body = {}
    if not isinstance(body, dict):
        body = {}
    code = body.get("code") if isinstance(body.get("code"), str) else "UnknownError"
    message = body.get("message") if isinstance(body.get("message"), str) and body.get("message") else "控制面返回 HTTP %d" % status
    data = body.get("data") if isinstance(body.get("data"), dict) else {}
    if code == "ScreenBusy":
        holder = data.get("holder") or "其他会话"
        expires_at = data.get("expiresAt")
        until = "（至 %s）" % _format_time(expires_at) if isinstance(expires_at, (int, float)) else ""
        return "屏幕已被 %s 占用%s：先停手并告诉用户，或用 --physical 读物理屏" % (holder, until), EXIT_BUSY
    if code == "AuthenticationRequired":
        return "%s：检查 %s 里的 controlToken" % (message, discovery_path(env)), EXIT_ENV
    if code == "ScreenNotOpen":
        return "%s：先运行 screen acquire" % message, EXIT_ENV
    return "%s（%s）" % (message, code), EXIT_ENV


def _request(method, path, query=None, env=None, timeout=TIMEOUT_SECONDS):
    port, token = read_discovery(env)
    url = "http://127.0.0.1:%d%s" % (port, path)
    if query:
        url += "?" + urllib.parse.urlencode(query)
    request = urllib.request.Request(url, method=method, headers={"Authorization": "Bearer %s" % token})
    try:
        with _OPENER.open(request, timeout=timeout) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()
    except (urllib.error.URLError, OSError) as error:
        reason = getattr(error, "reason", error)
        raise ControlError("无法连接本机控制面（127.0.0.1:%d）：%s" % (port, reason))


def display_state(env=None):
    """GET /api/screen/display-id：{displayId, holder, workDir}；没有虚拟屏时 displayId 是 None。"""
    holder = holder_from_context(env)
    status, payload = _request("GET", "/api/screen/display-id", {"holder": holder}, env)
    if status >= 400:
        raise ControlError(*_error_message(status, payload, env))
    try:
        body = json.loads(payload.decode("utf-8")) if payload else {}
    except ValueError:
        raise ControlError("控制面返回了无法解析的响应")
    if not isinstance(body, dict):
        raise ControlError("控制面返回了无法解析的响应")
    return body


def frame(holder, env=None):
    """GET /api/screen/frame：当前 holder 的虚拟屏画面（PNG）。"""
    status, payload = _request("GET", "/api/screen/frame", {"holder": holder}, env)
    if status >= 400:
        raise ControlError(*_error_message(status, payload, env))
    if not payload:
        raise ControlError("虚拟屏没有返回画面数据")
    return payload


def accessibility_capture(env=None):
    """GET /api/screen/accessibility/capture：无障碍服务截取的物理屏 PNG。"""
    # 服务侧串行等待系统回调，最多 10 秒；客户端留出余量，不能沿用普通请求的 5 秒。
    status, payload = _request("GET", "/api/screen/accessibility/capture", None, env, timeout=15)
    if status >= 400:
        raise ControlError(*_error_message(status, payload, env))
    if not payload:
        raise ControlError("无障碍服务没有返回画面数据")
    return payload


def accessibility_tree(env=None):
    """GET /api/screen/accessibility/tree：无障碍服务读到的当前物理屏元素树。"""
    status, payload = _request("GET", "/api/screen/accessibility/tree", None, env, timeout=15)
    if status >= 400:
        raise ControlError(*_error_message(status, payload, env))
    try:
        body = json.loads(payload.decode("utf-8")) if payload else {}
    except ValueError:
        raise ControlError("无障碍服务返回了无法解析的元素树")
    nodes = body.get("nodes") if isinstance(body, dict) else None
    if not isinstance(nodes, list):
        raise ControlError("无障碍服务返回了无法解析的元素树")
    return nodes


def resolve_target(physical=False, env=None):
    """选目标屏：None 读物理屏，dict 读虚拟屏（带 displayId / holder / workDir）。"""
    if physical:
        return None
    state = display_state(env)
    display_id = state.get("displayId")
    holder = state.get("holder")
    if display_id is None or holder is None:
        return None
    mine = holder_from_context(env)
    if holder == mine:
        return state
    raise ControlError(
        "屏幕已被 %s 占用：先停手并告诉用户，不要 --force 抢回；要看用户屏幕加 --physical" % holder,
        EXIT_BUSY,
    )
