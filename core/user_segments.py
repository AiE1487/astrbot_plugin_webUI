"""用户侧输入分段的纯逻辑契约（v0.6.1，零宿主依赖）。

契约（前后端与测试共用）：

- ``segments`` 显式边界数组（``list[str]``）：有序的多段用户输入。规范化 =
  每项 ``strip()`` 去首尾空白/换行、过滤空字符串项；**段内部换行保留不动**
  （一段内 Shift+Enter 输入的多行仍属同一段）。
- 规范化后 ``>=2`` 段时权威正文 ``plain_text = "\\n".join(segments)``（单个
  换行符）；``<2`` 段不写 ``segments`` 元数据，沿用原单条 ``text`` 行为。
- 绝不由换行反推段边界：历史消息本身可含换行，拆泡唯一依据是显式
  ``segments`` 元数据。

本模块只做纯校验/规范化，路由层把 ``InvalidSegmentsError`` 映射为
400 ``invalid_segments`` 契约错误包。
"""

# 路由层硬上限（防畸形/超大载荷；handle_send 此前无 text 长度上限，故为
# segments 新增的独立保护边界）
MAX_SEGMENTS = 50
MAX_SEGMENT_CHARS = 100_000
MAX_TOTAL_CHARS = 100_000


class InvalidSegmentsError(ValueError):
    """segments 原始值不满足契约（非 list / 含非字符串项 / 超出上限）。"""


def normalize_user_segments(raw) -> list[str]:
    """把 segments 原始值规范化为非空段文本列表（strip、去空、保留段内换行）。

    Args:
        raw: 待规范化的 segments 值，必须为 ``list`` 且每项为 ``str``。

    Returns:
        规范化后的段文本列表（可能为空列表）。

    Raises:
        InvalidSegmentsError: 非 list 或含非字符串项（ValueError 子类）。
    """
    if not isinstance(raw, list):
        raise InvalidSegmentsError("segments 必须为字符串数组")
    segments: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            raise InvalidSegmentsError("segments 的每一项必须为字符串")
        cleaned = item.strip()
        if cleaned:
            segments.append(cleaned)
    return segments


def canonical_segment_text(segments: list[str]) -> str:
    """段列表 -> 权威正文（单个换行符 ``"\\n"`` 连接，不改段内换行）。"""
    return "\n".join(segments)


def validate_user_segments(raw) -> list[str]:
    """路由层严格校验：类型/条数/长度上限 -> 规范化段列表。

    Args:
        raw: 请求体 ``segments`` 原始值（非 None）。

    Returns:
        规范化后的段文本列表。

    Raises:
        InvalidSegmentsError: 非 list / 含非字符串项 / 原始段数 > ``MAX_SEGMENTS``
            / 单段长度或拼接总长度超限。
    """
    if not isinstance(raw, list):
        raise InvalidSegmentsError("segments 必须为字符串数组")
    if len(raw) > MAX_SEGMENTS:
        raise InvalidSegmentsError(f"segments 段数不能超过 {MAX_SEGMENTS}")
    for item in raw:
        if isinstance(item, str) and len(item) > MAX_SEGMENT_CHARS:
            raise InvalidSegmentsError(f"segments 单段长度不能超过 {MAX_SEGMENT_CHARS}")
    segments = normalize_user_segments(raw)
    if len(canonical_segment_text(segments)) > MAX_TOTAL_CHARS:
        raise InvalidSegmentsError(f"segments 拼接总长度不能超过 {MAX_TOTAL_CHARS}")
    return segments


def effective_user_segments(raw) -> list[str] | None:
    """规范化并判断是否构成多段输入。

    Args:
        raw: 请求体/服务层传入的 segments 原始值；``None`` 视为未提供。

    Returns:
        规范化后 ``>=2`` 段时的段列表；``None`` 或不足 2 段返回 ``None``
        （调用方不写 ``segments`` 元数据，沿用单条 text 行为）。

    Raises:
        InvalidSegmentsError: ``raw`` 非 None 且不满足校验契约。
    """
    if raw is None:
        return None
    segments = validate_user_segments(raw)
    return segments if len(segments) >= 2 else None
