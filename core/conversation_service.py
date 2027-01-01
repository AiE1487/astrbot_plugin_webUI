"""会话服务：会话 CRUD 映射宿主、cid/conv_id 双主键解析与历史读取（v0.2）。

契约（开发计划 §0.2/§0.3）：
- 会话标识映射：插件 ``cid``（新建 = 固定 4 位小写 hex ``[0-9a-f]{4}``，加密
  安全随机 + 占用检查；存量 32 位 uuid4hex 照常可用不迁移，前端把 cid 当
  不透明字符串）= 宿主 ``platform_sessions.session_id``；宿主 conversation
  主键 ``conv_id``
  （``new_conversation`` 返回的宿主 uuid）是**另一个 id**——conversation 侧
  操作（get/rename/persona）一律用
  ``conv_id = conversation_manager.get_curr_conversation_id(umo)`` 解析，
  **禁止把 cid 直接传给 conversation_id 参数**（会静默 no-op）；
  前提：new_conversation 的 umo 与注入 umo 逐字符一致；
- create = ``db.create_platform_session(creator, platform_id="webchat",
  session_id=cid, is_group=0)`` + ``conversation_manager.new_conversation(
  umo, platform_id="webchat", title, persona_id)``（自动设当前会话）；
- list = ``db.get_platform_sessions_by_creator(creator, page_size=<大值>)``
  （**默认 20 会静默截断**）-> 逐会话取 conversation（title/persona_id）+ busy
  （routes 层并入）+ 追加 legacy 归档项（legacy:true、busy:false，来源
  uistore 目录扫描——v0.1.x 会话只读归档）；
- delete = pipeline_bridge 级联（新建会话）/ 删 uistore 归档文件 + 不触宿主
  （legacy 会话）；
- 历史读取：新建会话读平台历史（page 1 最新、页内旧->新、has_more 配
  count()），映射富历史 schema；无宿主会话且有归档文件时读 uistore 归档，
  响应附 ``legacy: true``；
- 会话摘要与阅读游标（social-ui-spec §6）：列表项附 ``last_excerpt``（最后
  一条可见文本前 80 字）与 ``last_read_at``（阅读游标，缺失回退 updated_at
  无未读基线）；索引独立落 uistore ``conversation_index.json``，不污染宿主
  管道注入与平台历史结构；
- v1.0 的 LLM 权威历史双写（append_history_pair/build_contexts）随旧直调
  路径一并废止。

宿主 API 实证（v4.29.4 初证、v4.30.3 复核）：全部经 core/pipeline_bridge.py（宿主对接唯一层）。
"""

import secrets
import uuid
from datetime import datetime, timezone

from astrbot.api import logger
from astrbot.api.star import Context

from . import attachment_service, persona_service, pipeline_bridge, uistore

# 转发（persona_service / 老调用方沿用 conversation_service.build_umo 入口）
PLUGIN_CREATOR = pipeline_bridge.PLUGIN_CREATOR
build_umo = pipeline_bridge.build_umo
parse_umo = pipeline_bridge.parse_umo

DEFAULT_TITLE = "新会话"
TITLE_MAX_LEN = 20

# 新建会话 cid 形状：固定 4 位小写 hex（0-9a-f），空间 65536；存量 32 位
# uuid4hex 会话照常可用（不迁移不改名）。空间小，碰撞检查必须做。
CID_HEX_LENGTH = 4
# 碰撞重试上限：连续这么多次候选全部被占用视为 id 空间耗尽（-> 契约错误包）
CID_MAX_ATTEMPTS = 16


class ConversationNotFoundError(Exception):
    """会话不存在（宿主无 platform_session 且无 uistore 归档）。"""


class CidGenerationError(Exception):
    """新建会话 id 连续碰撞耗尽（4 位 hex 空间被占满；routes -> 契约错误包）。"""


# 本进程已知/在途 cid 登记：候选选出后**同步**（无 await）先登记再去查外部占用
# 与创建——asyncio 单线程内同步段原子，封死「外部占用查询（await）与创建
# （await）之间」的并发窗口（否则并发两个新建请求可能都查到空闲后同候选落库）；
# 跨进程/存量占用由 _cid_occupied 外部查询兜住。创建成功后保留登记（查询降级
# 场景下本进程不复用该 cid），创建失败归还随机池；条目仅 4 字符，量级可忽略。
_RESERVED_CIDS: set[str] = set()


def new_cid_seed() -> str:
    """插件侧生成的 4 位小写 hex 候选（cid = platform_sessions.session_id）。

    加密安全随机源（secrets）；仅产出候选，占用检查与重试在 _generate_free_cid。
    """
    return f"{secrets.randbelow(16 ** CID_HEX_LENGTH):0{CID_HEX_LENGTH}x}"


async def _cid_occupied(context: Context, data_dir, cid: str) -> bool | None:
    """候选 cid 是否已被占用（宿主 platform_session / legacy 归档任一存在即占用）。

    Args:
        context: 宿主上下文。
        data_dir: 插件数据目录（None 时跳过 legacy 归档检查）。
        cid: 候选会话 id。

    Returns:
        True=占用（重试）；False=空闲；None=占用查询不可用（桩/宿主降级——
        调用方保持旧行为接受候选，不炸新建）。
    """
    try:
        session = await pipeline_bridge.get_platform_session(context, cid)
    except Exception as exc:  # noqa: BLE001 —— 桩/宿主缺失防御
        logger.warning(f"[webui] cid 占用查询失败（降级接受候选）cid={cid}: {exc}")
        return None
    if session is not None:
        return True
    if data_dir is not None and uistore.conversation_file(data_dir, cid).exists():
        return True
    return False


async def _generate_free_cid(context: Context, data_dir=None) -> str:
    """生成未被占用的会话 id（最多 ``CID_MAX_ATTEMPTS`` 次，全碰撞抛 CidGenerationError）。

    并发纪律：候选一经选出先同步登记进 ``_RESERVED_CIDS`` 再做外部占用查询与
    创建（见该集合注释）；外部查询不可用（降级 None）时接受候选——保持旧行为
    不炸新建。会话删除后 cid 不回收复用（登记保留，随机池仅少一个候选）。
    """
    for _ in range(CID_MAX_ATTEMPTS):
        cid = new_cid_seed()
        if cid in _RESERVED_CIDS:
            continue
        _RESERVED_CIDS.add(cid)
        if await _cid_occupied(context, data_dir, cid):
            _RESERVED_CIDS.discard(cid)
            continue
        return cid
    raise CidGenerationError(
        f"连续 {CID_MAX_ATTEMPTS} 次生成的会话 id 均已被占用"
        f"（{CID_HEX_LENGTH} 位 hex 会话 id 空间耗尽），请清理旧会话后重试"
    )


def _to_iso(value) -> str:
    """宿主时间字段（datetime / epoch 秒 / ISO 字符串）-> ISO8601 带时区。"""
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.isoformat()
    if isinstance(value, (int, float)) and value:
        try:
            return datetime.fromtimestamp(float(value), tz=timezone.utc).isoformat()
        except (ValueError, OverflowError, OSError):
            pass
    if isinstance(value, str) and value:
        return value
    return datetime.now(timezone.utc).isoformat()


async def create_conversation(
    context: Context,
    persona_id: str | None,
    title: str | None = None,
    data_dir=None,
) -> dict:
    """新建会话（platform_session + conversation 双建，new_conversation 自动设当前）。

    persona_id 的存在性校验由 routes 层先做（非法 -> 400）；cid 由
    ``_generate_free_cid`` 生成（4 位 hex，碰撞重试，空间耗尽 ->
    CidGenerationError，routes 映射契约错误包）。

    Args:
        data_dir: 插件数据目录（None 时跳过 legacy 归档占用检查）。

    Returns:
        新会话信息 dict：``{cid, conversation_id, title, persona_id, updated_at}``；
        cid 为插件侧 4 位小写 hex（= platform_session.session_id），
        conversation_id 为宿主 new_conversation 返回的 uuid（双主键）；
        ``persona_id`` 为展示用生效人格（入参 None 时解析默认人格，宿主侧
        绑定保持 None——后续切换全局默认人格时旧会话跟随，不冻结）。

    Raises:
        CidGenerationError: 连续碰撞耗尽（4 位 hex 空间被占满）。
    """
    cid = await _generate_free_cid(context, data_dir)
    try:
        await pipeline_bridge.create_platform_session(context, cid)
    except Exception:
        _RESERVED_CIDS.discard(cid)
        raise
    conv_id = ""
    try:
        conv_id = await pipeline_bridge.new_conversation(
            context,
            build_umo(cid),
            title=(title or DEFAULT_TITLE),
            persona_id=persona_id,
        )
    except Exception:
        _RESERVED_CIDS.discard(cid)
        # conversation 建失败：回滚 platform_session，避免残留无 conversation 的空壳会话
        try:
            await pipeline_bridge.delete_platform_session(context, cid)
        except Exception:  # noqa: BLE001
            logger.exception(f"[webui] 空壳 platform_session 回滚失败 cid={cid}")
        raise
    return {
        "cid": cid,
        "conversation_id": conv_id,
        "title": title or DEFAULT_TITLE,
        "persona_id": await _effective_persona_id(context, cid, persona_id),
        "updated_at": _to_iso(None),
    }


async def resolve_conversation_id(context: Context, cid: str) -> str | None:
    """cid -> conv_id 双主键解析（conversation 侧操作的前置步骤）。

    Returns:
        宿主 conversation uuid；无绑定（异常/未建）返回 None。
    """
    try:
        return await pipeline_bridge.curr_conversation_id(context, build_umo(cid))
    except Exception as exc:  # noqa: BLE001 —— 桩/宿主缺失防御
        logger.warning(f"[webui] conv_id 解析失败 cid={cid}: {exc}")
        return None


async def get_conversation(context: Context, cid: str):
    """按 cid 取宿主 conversation（先双主键解析 conv_id；不存在返回 None）。"""
    conv_id = await resolve_conversation_id(context, cid)
    if not conv_id:
        return None
    return await pipeline_bridge.get_conversation_by_id(context, build_umo(cid), conv_id)


async def rename_conversation(context: Context, cid: str, title: str) -> None:
    """改会话标题：update_conversation(umo, conversation_id=conv_id, title=...)。

    conv_id 经 ``get_curr_conversation_id`` 解析（禁传 cid）；标题取前
    ``TITLE_MAX_LEN`` 字、折叠空白（首条消息自动改题，M2 工单 ③ 延续）。
    """
    title = " ".join(str(title or "").split())
    if not title:
        return
    conv_id = await resolve_conversation_id(context, cid)
    if not conv_id:
        logger.warning(f"[webui] 改题跳过（无当前 conversation）cid={cid}")
        return
    await pipeline_bridge.update_conversation(
        context,
        build_umo(cid),
        conv_id,
        title=title[:TITLE_MAX_LEN],
    )


async def _effective_persona_id(context: Context, cid: str, persona_id: str | None) -> str | None:
    """解析会话生效人格 id（AI 名称标签的数据源）。

    绑定的 persona_id 存在即原样返回；缺省（宿主 new_conversation 允许
    persona_id=None，实际按默认人格回复）或已删除时回退该会话 umo 的默认
    人格（``get_persona_for_conversation``，与宿主 LLM 时解析一致）。默认
    人格解析失败（桩/宿主降级）返回原值，不让列表炸掉。
    """
    try:
        persona = await persona_service.get_persona_for_conversation(
            context, build_umo(cid), persona_id
        )
        resolved = persona.get("name") if isinstance(persona, dict) else None
        return str(resolved) if resolved else persona_id
    except Exception as exc:  # noqa: BLE001 —— 展示字段兜底，不阻塞会话列表
        logger.warning(f"[webui] 会话生效人格解析失败（回退原值）cid={cid}: {exc}")
        return persona_id


async def list_conversations(context: Context, data_dir=None) -> list[dict]:
    """会话列表（GET conversations 数据源）：宿主 platform_sessions + legacy 归档。

    Args:
        data_dir: 插件数据目录（None 时跳过 legacy 归档扫描与摘要索引持久化，仅供测试）。

    Returns:
        dict 列表（updated_at 降序）：宿主项 ``{cid, title, persona_id,
        updated_at, last_excerpt, last_read_at}``，``persona_id`` 为**会话生效
        人格**（绑定的 persona_id 缺省/已删除时回退该会话 umo 的默认人格，与
        宿主 LLM 时解析一致，前端 AI 名称标签据此显示人格名）；legacy 项追加
        ``legacy: True, busy: False, persona_id: None``（busy 由 routes 层并入宿主项）。

        - ``updated_at``：会话活动时刻 = max(宿主 ``platform_sessions.updated_at``,
          索引 ``last_message_at``)。宿主 4.30.3 的 ``PlatformSession.updated_at``
          不随消息落库更新（仅建会话/改题时刷新），必须并入插件索引记录的真实
          消息活动时刻，否则刷新后未读派生（游标 < updated_at）与列表排序失效。
          ``last_message_at`` 只由真实消息事件写入（生成终态/主动消息 watch），
          列表对账绝不推进它（否则索引重建后老会话会被集体刷成 now 排序倒置）；
        - ``last_excerpt``：最后一条用户/bot 可见文本前 80 字（空白折叠）；无消息
          或旧数据缺字段时为 ""。列表读取时兼从平台历史最后一条可见文本对账，
          覆盖主动消息（宿主兜底落库行）未经过生成终态钩子的情况（对账只补摘要
          不推进活动时刻；历史行早于索引活动时刻视为落库滞后，不覆盖已存摘要）；
        - ``last_read_at``：阅读游标 ISO 时间；索引无该字段/为空时回退会话
          ``updated_at``（视为已读到当前最后一条，旧数据不误标未读）。
    """
    sessions = await pipeline_bridge.platform_sessions_by_creator(context)
    index = await _load_conversation_index(data_dir)
    items: list[dict] = []
    for row in sessions:
        session = row.get("session") if isinstance(row, dict) else getattr(row, "session", None)
        if session is None:
            continue
        cid = str(getattr(session, "session_id", "") or "")
        if not cid:
            continue
        conv = await get_conversation(context, cid)
        bound_persona_id = (getattr(conv, "persona_id", None) if conv is not None else None) or None
        host_updated_at = _to_iso(getattr(session, "updated_at", None))
        last_excerpt = await _refresh_excerpt_from_history(
            context, data_dir, cid, index, allow_activity=False,
        )
        entry = index.get(cid) or {}  # 对账后重读（摘要刷新会更新内存 index）
        updated_at = _later_iso(host_updated_at, str(entry.get("last_message_at") or ""))
        items.append(
            {
                "cid": cid,
                "title": (getattr(conv, "title", None) if conv is not None else None) or DEFAULT_TITLE,
                "persona_id": await _effective_persona_id(context, cid, bound_persona_id),
                "updated_at": updated_at,
                "last_excerpt": last_excerpt,
                "last_read_at": str(entry.get("last_read_at") or "") or updated_at,
                "_sort_ts": _sort_ts(updated_at),
            }
        )

    legacy = await list_legacy_archives(data_dir, index=index)
    for item in legacy:
        items.append(item)

    items.sort(key=lambda item: item.pop("_sort_ts", 0.0), reverse=True)
    return items


async def list_legacy_archives(data_dir, index: dict | None = None) -> list[dict]:
    """扫描 uistore 归档目录产出 legacy 会话项（v0.1.x 只读归档）。

    附 ``last_excerpt``（归档最后一条可见文本前 80 字）与 ``last_read_at``
    （索引阅读游标；缺失/为空回退归档 ``updated_at`` 作为无未读基线）。
    """
    if data_dir is None:
        return []
    if index is None:
        index = await _load_conversation_index(data_dir)
    archives = await uistore.list_archives(data_dir)
    items: list[dict] = []
    for archive in archives:
        text = str(archive.get("first_user_text") or "").strip()
        updated_at = archive.get("updated_at") or _to_iso(None)
        entry = index.get(archive["cid"]) or {}
        items.append(
            {
                "cid": archive["cid"],
                "title": text[:TITLE_MAX_LEN] if text else DEFAULT_TITLE,
                "persona_id": None,
                "updated_at": updated_at,
                "busy": False,
                "legacy": True,
                "last_excerpt": uistore.normalize_excerpt(archive.get("last_text") or ""),
                "last_read_at": str(entry.get("last_read_at") or "") or updated_at,
                "_sort_ts": _sort_ts(archive.get("updated_at")),
            }
        )
    return items


# ---------------------------------------------------------------------------
# 会话摘要与阅读游标（social-ui-spec §6；索引落 uistore conversation_index.json）
# ---------------------------------------------------------------------------


async def _load_conversation_index(data_dir) -> dict:
    """读会话摘要索引（data_dir 为 None/读失败时返回空 dict，不抛错）。"""
    if data_dir is None:
        return {}
    try:
        return await uistore.load_conversation_index(data_dir)
    except Exception as exc:  # noqa: BLE001 —— 索引读失败不阻塞会话列表
        logger.warning(f"[webui] 会话摘要索引读取失败（按空索引继续）: {exc}")
        return {}


EXCERPT_SCAN_PAGE_SIZE = 20  # 摘要回溯最近若干条可见文本（跳过纯附件空文本行）


async def _latest_visible_row(context: Context, cid: str) -> tuple[str, str] | None:
    """读平台历史最后一条有可见文本的 user/bot 行；无历史/读取失败返回 None。

    取最近一页（``EXCERPT_SCAN_PAGE_SIZE`` 条，页内旧->新）从后向前找第一条
    规范化后非空的 plain 文本，跳过纯媒体/空文本行。

    Returns:
        ``(text, created_at ISO)``（行缺时间字段时第二项为 ""）；无可见文本返回 None。
    """
    try:
        rows = await pipeline_bridge.read_platform_history(context, cid, 1, EXCERPT_SCAN_PAGE_SIZE)
    except Exception as exc:  # noqa: BLE001 —— 摘要刷新失败不抛
        logger.warning(f"[webui] 会话摘要读平台历史失败（跳过刷新）cid={cid}: {exc}")
        return None
    if not rows:
        return None
    for row in reversed(rows):
        content = getattr(row, "content", None)
        if not isinstance(content, dict) or content.get("type") not in ("user", "bot"):
            continue
        parts = [part for part in (content.get("message") or []) if isinstance(part, dict)]
        text = pipeline_bridge.collect_plain_text_from_message_parts(parts)
        if uistore.normalize_excerpt(text):
            created_at = getattr(row, "created_at", None)
            return text, (_to_iso(created_at) if created_at else "")
    return None


async def _refresh_excerpt_from_history(
    context: Context, data_dir, cid: str, index: dict, fallback_text: str = "",
    touch_activity: bool = False, allow_activity: bool = True,
) -> str:
    """从平台历史最后一条可见文本同步摘要（持久化到索引并更新内存 index），返回摘要。

    Args:
        touch_activity: 本轮确有新消息落库的调用（生成终态等）传 True——即便摘要
            文本与上次相同（重复回复）也推进 ``last_message_at``。
        allow_activity: 该路径是否允许写活动时刻。列表对账传 False——只补写
            摘要，绝不把 ``last_message_at`` 伪造成列表读取时刻（否则升级/索引
            重建后所有老会话 updated_at 都变成 now，排序倒置、已读误标未读）。

    历史行时间早于索引活动时刻时视为宿主落库滞后（如 watch 已记录新消息而
    平台历史尚未落行）：不使用滞后历史覆盖已存摘要。
    """
    entry = index.get(cid) if isinstance(index, dict) else None
    stored = str((entry or {}).get("last_excerpt") or "")
    stored_activity = str((entry or {}).get("last_message_at") or "")
    history = await _latest_visible_row(context, cid)
    history_text, history_ts = history if history is not None else (None, "")
    history_stale = bool(
        history is not None
        and stored_activity
        and history_ts
        and _sort_ts(history_ts) < _sort_ts(stored_activity)
    )
    if history_stale:
        source = ""  # 历史滞后：保留已存摘要，不用旧行覆盖
    else:
        source = history_text if history_text is not None else fallback_text
    excerpt = uistore.normalize_excerpt(source)
    if not excerpt:
        if touch_activity and data_dir is not None:
            try:
                updated = await uistore.touch_conversation_activity(data_dir, cid)
                if isinstance(index, dict):
                    index[cid] = updated
            except Exception as exc:  # noqa: BLE001 —— 活动时刻写入失败不影响调用方
                logger.warning(f"[webui] 会话活动时刻写入失败（忽略）cid={cid}: {exc}")
        return stored
    write_excerpt = excerpt != stored
    if data_dir is not None and (write_excerpt or (allow_activity and touch_activity)):
        try:
            updated = await uistore.update_conversation_excerpt(
                data_dir, cid, excerpt, touch_activity=allow_activity,
            )
            if isinstance(index, dict):
                index[cid] = updated
        except Exception as exc:  # noqa: BLE001 —— 摘要落盘失败不影响列表
            logger.warning(f"[webui] 会话摘要索引写入失败（忽略）cid={cid}: {exc}")
            if isinstance(index, dict) and write_excerpt:
                index[cid] = {**(entry or {}), "last_excerpt": excerpt}
    elif isinstance(index, dict) and write_excerpt:
        index[cid] = {**(entry or {}), "last_excerpt": excerpt}
    return excerpt


async def refresh_conversation_excerpt(
    context: Context, data_dir, cid: str, fallback_text: str = "",
    touch_activity: bool = False,
) -> str:
    """更新某会话 ``last_excerpt``（生成终态/新消息落库后的轻量钩子；失败不抛）。

    优先读平台历史最后一条 user/bot 可见文本（覆盖 bot 回复与主动消息落库）；
    读不到历史时退回 ``fallback_text``（如本轮用户输入）；两者皆空则保留既有
    摘要（纯附件消息不清空摘要）。``data_dir`` 为 None 时不落盘，仅返回摘要。
    ``touch_activity``：生成终态等「本轮确有新消息落库」传 True，摘要未变也推进
    索引 ``last_message_at``（刷新后未读/排序的数据源）；本钩子属真实事件路径，
    摘要变化时也推进活动时刻。

    Returns:
        规范化后的摘要字符串（空串表示当前无可用摘要）。
    """
    if data_dir is None:
        return uistore.normalize_excerpt(fallback_text)
    index = await _load_conversation_index(data_dir)
    try:
        return await _refresh_excerpt_from_history(
            context, data_dir, cid, index, fallback_text=fallback_text,
            touch_activity=touch_activity, allow_activity=True,
        )
    except ValueError as exc:  # 非法 cid 防御（摘要刷新不炸调用方）
        logger.warning(f"[webui] 会话摘要刷新跳过（非法 cid）: {exc}")
        return ""


async def mark_conversation_read(
    context: Context, data_dir, cid: str, read_at: str | None = None
) -> dict:
    """标记某会话已读：更新阅读游标 ``last_read_at`` 并返回更新后的会话摘要项。

    Args:
        context: 宿主上下文。
        data_dir: 插件数据目录（None 时仅返回内存态游标，不落盘，仅供测试）。
        cid: 会话 id（宿主 platform_session 或 legacy 归档任一存在即有效）。
        read_at: 可选 ISO8601 游标；None 用当前 UTC 时刻。

    Returns:
        会话摘要项（与 ``list_conversations`` 项同形：cid/title/persona_id/
        updated_at/last_excerpt/last_read_at，legacy 项另含 busy/legacy；
        宿主项的 busy/gen_id 由 routes 层并入）。

    Raises:
        ConversationNotFoundError: 会话不存在（-> 404）。
    """
    items = await list_conversations(context, data_dir)
    item = next((i for i in items if i.get("cid") == cid), None)
    if item is None:
        raise ConversationNotFoundError(f"会话不存在: {cid}")
    if data_dir is None:
        item["last_read_at"] = read_at or uistore.now_iso()
        return item
    try:
        entry = await uistore.mark_conversation_read(data_dir, cid, read_at)
    except ValueError as exc:
        raise ConversationNotFoundError(f"会话不存在: {cid}") from exc
    item["last_read_at"] = str(entry.get("last_read_at") or "")
    return item


def _sort_ts(value) -> float:
    """排序键：ISO/epoch/datetime -> epoch 秒（解析失败回 0）。"""
    if isinstance(value, datetime):
        return value.timestamp()
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str) and value:
        try:
            return datetime.fromisoformat(value).timestamp()
        except ValueError:
            return 0.0
    return 0.0


def _later_iso(first: str, second: str) -> str:
    """两个 ISO 时间取较晚者（空串/不可解析时退回另一侧）。"""
    if not second:
        return first
    if not first:
        return second
    return second if _sort_ts(second) > _sort_ts(first) else first


async def delete_conversation(context: Context, cid: str, data_dir=None) -> None:
    """删除会话：新建会话走宿主级联；legacy 归档走「删归档文件 + 不触宿主」。

    Args:
        context: 宿主上下文。
        cid: 会话 id。
        data_dir: 插件数据目录（None 时跳过插件索引/归档清理，仅供测试）。
    """
    session = None
    try:
        session = await pipeline_bridge.get_platform_session(context, cid)
    except Exception as exc:  # noqa: BLE001 —— 桩/宿主缺失防御
        logger.warning(f"[webui] platform_session 查询失败（按 legacy 分支处理）cid={cid}: {exc}")

    if session is not None and getattr(session, "creator", "") == pipeline_bridge.PLUGIN_CREATOR:
        await pipeline_bridge.cascade_delete_session(context, cid, data_dir=data_dir)
    else:
        # legacy（或未知 cid）：只删 uistore 归档文件与插件附件索引，不触宿主
        logger.info(f"[webui] legacy 归档会话删除（不触宿主）cid={cid}")
    if data_dir is not None:
        await uistore.clear_conversation(data_dir, cid)
        try:
            await uistore.clear_conversation_index_entry(data_dir, cid)
        except Exception as exc:  # noqa: BLE001 —— 索引清理失败不影响会话删除
            logger.warning(f"[webui] 会话摘要索引清理失败 cid={cid}: {exc}")
        try:
            removed = await attachment_service.delete_conversation_files(data_dir, cid)
            if removed:
                logger.info(f"[webui] 会话级联删除附件文件与索引 {removed} 个 cid={cid}")
        except Exception as exc:  # noqa: BLE001 —— 附件清理失败不影响会话删除
            logger.warning(f"[webui] 会话附件级联删除失败 cid={cid}: {exc}")
    logger.debug(f"[webui] 会话已删除 cid={cid}")


# ---------------------------------------------------------------------------
# 历史读取（GET history/<cid> 数据源）
# ---------------------------------------------------------------------------

MEDIA_PART_TYPES = {"image", "record", "file", "video"}


async def page_history(context: Context, data_dir, cid: str, page: int, size: int) -> dict:
    """分页读取会话历史（新建会话读平台历史；legacy 会话读 uistore 归档）。

    分页语义（对接契约 §REST）：page=1 为**最新一页**，页内消息旧 -> 新；
    ``has_more`` 表示更早的数据还有。

    Raises:
        ConversationNotFoundError: 无宿主会话且无归档（-> 404）。
    """
    session = await pipeline_bridge.get_platform_session(context, cid)
    if session is None or getattr(session, "creator", "") != pipeline_bridge.PLUGIN_CREATOR:
        # legacy 归档分支（v0.1.x 只读）
        doc = await uistore.load_conversation(data_dir, cid)
        if not (doc.get("messages") or []):
            raise ConversationNotFoundError(f"会话不存在: {cid}")
        result = await uistore.page_messages(data_dir, cid, page, size)
        result["legacy"] = True
        for message in result.get("messages") or []:
            message["legacy"] = True
        return result

    total = await pipeline_bridge.count_platform_history(context, cid)
    rows: list = []
    if total:
        rows = await pipeline_bridge.read_platform_history(context, cid, page, size)
    messages: list[dict] = []
    for row in rows:
        item = await _map_platform_row(row, data_dir)
        if item is not None:
            messages.append(item)
    return {
        "cid": cid,
        "page": page,
        "size": size,
        "total": total,
        "has_more": total > page * size,
        "messages": messages,
    }


async def _map_platform_row(row, data_dir) -> dict | None:
    """平台历史行 -> 富历史消息对象（§0.2 历史读取映射表）。"""
    content = getattr(row, "content", None)
    if not isinstance(content, dict):
        return None
    record_type = content.get("type")
    if record_type not in ("user", "bot"):
        return None
    parts = [part for part in (content.get("message") or []) if isinstance(part, dict)]

    row_id = getattr(row, "id", None)
    message: dict = {
        "id": f"m_{row_id}" if row_id else f"m_{uuid.uuid4().hex}",
        "role": "user" if record_type == "user" else "assistant",
        "ts": _to_iso(getattr(row, "created_at", None)),
        "text": pipeline_bridge.collect_plain_text_from_message_parts(parts),
    }

    attachments = await _attachments_from_parts(parts, data_dir)
    if attachments:
        message["attachments"] = attachments

    # 段元数据（user v0.6.1 / bot v0.6.0）：content.segments（≥2 段时由
    # pipeline_bridge 写入）透传为消息字段，前端渲染历史时按它重切 N 个气泡
    # （id m_<行id>:<index>）；正文 text 保持换行合并拼接不变，segments 为纯
    # 显示元数据（绝不按换行反推段边界）。user 行仅透传 segments，不含 bot
    # 专属的 reasoning/tools/usage/stats。
    segments = content.get("segments")
    if (
        isinstance(segments, list)
        and len(segments) >= 2
        and all(isinstance(seg, str) for seg in segments)
    ):
        message["segments"] = list(segments)

    if record_type == "bot":
        reasoning = content.get("reasoning") or pipeline_bridge.extract_reasoning_from_message_parts(parts)
        if reasoning:
            message["reasoning"] = {"content": reasoning}
        tools = _tools_from_parts(parts)
        if tools:
            message["tools"] = tools
        usage = _usage_from_content(content)
        if usage:
            message["usage"] = usage
        # 统计栏常驻：历史 bot 行携带最近一次 stats（与 live stats 事件同载荷形状），
        # 前端按会话恢复最近统计；agent_stats 缺失（v0.4.0 前旧行/非 LLM 回复）不造值
        agent_stats = content.get("agent_stats")
        if isinstance(agent_stats, dict) and agent_stats:
            message["stats"] = pipeline_bridge.stats_from_agent_stats(agent_stats)
    return message


async def _attachments_from_parts(parts: list[dict], data_dir) -> list[dict]:
    """媒体 parts 经插件附件索引反查 -> 契约 attachments 元数据（索引缺失则跳过）。"""
    attachments: list[dict] = []
    for part in parts:
        if part.get("type") not in MEDIA_PART_TYPES:
            continue
        attachment_id = str(part.get("attachment_id") or "")
        meta = await attachment_service.find_by_attachment_id(data_dir, attachment_id)
        if meta is None:
            logger.debug(f"[webui] 附件索引反查失败（跳过）attachment_id={attachment_id}")
            continue
        attachments.append(attachment_service.public_meta(meta))
    return attachments


def _tools_from_parts(parts: list[dict]) -> list[dict]:
    """tool_call parts（宿主形状）-> 富历史工具步骤（沿用 v0.1 步骤形状）。"""
    steps: list[dict] = []
    for part in parts:
        if part.get("type") != "tool_call":
            continue
        for call in part.get("tool_calls") or []:
            if not isinstance(call, dict):
                continue
            step: dict = {
                "id": str(call.get("id") or ""),
                "name": str(call.get("name") or ""),
            }
            if call.get("args") is not None:
                step["args"] = call.get("args")
            result = call.get("result")
            if result is not None:
                text = str(result)
                if text.startswith(pipeline_bridge.TOOL_ERROR_PREFIX):
                    step["error"] = text[len(pipeline_bridge.TOOL_ERROR_PREFIX):]
                else:
                    step["result"] = text
            if call.get("finished_ts") is not None:
                step["finished_ts"] = call.get("finished_ts")
            steps.append(step)
    return steps


def _usage_from_content(content: dict) -> dict | None:
    """agent_stats（AgentStats.to_dict()）-> 契约 usage；缺失返回 None。"""
    stats = content.get("agent_stats")
    if not isinstance(stats, dict):
        return None
    return pipeline_bridge.usage_from_agent_stats(stats)
