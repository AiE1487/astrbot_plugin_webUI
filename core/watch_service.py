"""主动消息被动通道：ws_sub_ watch 队列消费 + SSE 多路复用（v0.5.0 条目4）。

契约（宿主 4.30.3 被动订阅范式，逐行镜像 dashboard/services/live_chat_service.py
的 forward_chat_subscription/ensure_chat_subscription 实源）：

- request_id 前缀**必须**为 ``ws_sub_``（``pipeline_bridge.PASSIVE_WATCH_PREFIX``
  = ``ws_sub_webui_``）：webchat_adapter.py:125-127 只把非 ws_sub_ 前缀视为流式
  队列、:158-170 仅纯被动队列存在时才兜底 ``_save_proactive_message`` 落库——
  自造其它前缀会吞掉落库，刷新后历史消失（评审修正 D 硬性要求）；
- 每 cid 一个消费 task：``queue.get()`` -> 帧翻译（plain 无 chain_type -> 正文
  累积；image/file/record/video -> 注册插件附件索引并累积 part；complete ->
  消息边界，宿主每次独立 send 恰投一帧 complete，webchat_event.py:224（流式）/ :341（非流式）
  实源）-> 每条主动消息 emit 一个 ``watch_message`` 事件（载荷带 cid 多路复用
  到一条 SSE，消息对象含本地 id ``w_<hex>``——宿主落库行 id 插件不可知，前端
  依赖页 1 整页替换自愈去重）；
- **不进 single-flight 任务表**（chat_service._GENERATIONS 只登记生成任务），
  watch 不占用生成位、不伪造生成统计；适配器在存在非 ws_sub_ 流队列时只投
  流队列（webchat_adapter.py:125-127/:145-156），生成排水与 watch 天然互不干扰；
- 断开路径以**服务端生成器关闭**为准（评审修正 D）：SSE 端点 finally ->
  ``WatchStream.stop()`` -> cancel 全部消费 task -> ``remove_back_queue``（每个
  watch 自己的 request_id，绝不触碰 gen_id 队列）；消费循环另有存活自检——
  级联删除 ``remove_queues(cid)`` 摘除队列后，轮询超时探测
  ``back_queue_exists`` 为假即退出，不在孤儿队列上永久挂起；
- 泄漏纪律：watch 队列无 gen 排水的 120s 空闲超时保护，但生命周期被两端钳住
  （SSE 断开 / 插件 terminate 的 ``shutdown_all``），任务存活期间循环持续排水
  （队列满 512 会让宿主 ``put_back_queue`` await 阻塞主动投递方，故消费循环
  不可死亡而队列残留）；
- 帧顺序与 seq 单调：全部 ``watch_message`` 经 ``sse.buffer_append`` 落同一
  连接缓冲（seq 全局单调），SSE 端点照 ``handle_stream`` 模式重放 + 实时 +
  空闲 ping。缓冲容量口径：**条数上限** ``WATCH_BUFFER_MAX_EVENTS``（满后丢
  头部旧事件、seq 仍全局递增）——与 gen 缓冲「全量重放」不设上限有意不同：
  watch 消息前端按 message.id 幂等合并、无稳定行 id，重放只保证最近可见范围，
  漏掉的超老消息由页 1 整页替换以宿主落库行自愈；内存与重连重放带宽因此有界
  （长连接不随存活时长缓增）。
"""

import asyncio
import uuid
from datetime import datetime, timezone
from pathlib import Path

from astrbot.api import logger

from . import pipeline_bridge, sse, uistore

# 会话池刷新间隔：WatchStream 周期性重扫 platform_sessions_by_creator，
# 为新建会话补建 watch（会话数少、单用户共享池，DB 调用代价可忽略）
WATCH_SESSION_REFRESH_SECONDS = 10.0
# 消费循环轮询超时（存活自检粒度）：超时后校验队列仍注册在管理器，被级联删除
# 摘除即退出；正常空闲期只是继续等待
WATCH_IDLE_POLL_SECONDS = 30.0
# watch 缓冲条数上限（与 stream/<gen_id> 的「全量重放」契约不同源）：watch_message
# 一事件一消息、长连接数小时也难累积到百级，200 条兜住重放带宽即可。满后丢头部
# 旧事件是**有意且安全**的：watch 消息无稳定行 id、前端 onWatchPayload 按
# message.id 幂等合并，断线重连只重放可见范围，漏掉的超老消息由下次页 1 整页
# 替换（store.js fetchHistoryPage）以宿主落库行整页自愈——与 gen 缓冲不设上限
# 的原因（done.message_id 必须可全量重放衔接历史行）恰相反。
WATCH_BUFFER_MAX_EVENTS = 200

# 活跃 WatchStream 集合（插件 terminate 时统一清理，防重载后 watch 队列残留）
_LIVE_STREAMS: set["WatchStream"] = set()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class WatchStream:
    """一条 watch SSE 连接的会话级聚合器：per-cid 消费 task + 多路复用缓冲。

    生命周期：``start()`` 启动会话池刷新循环并立即建首批 watch -> SSE 生成器
    持续产出缓冲事件 -> ``stop()`` 取消全部 task 并逐个 remove_back_queue。
    实例进入 ``_LIVE_STREAMS``（terminate 兜底清理），stop 时移除。
    """

    def __init__(self, context, data_dir: Path | None = None) -> None:
        self.context = context
        self.data_dir = data_dir
        # 条数上限缓冲（WATCH_BUFFER_MAX_EVENTS 注释：裁剪旧事件安全性的完整口径）
        self.buffer = sse.new_buffer(maxlen=WATCH_BUFFER_MAX_EVENTS)
        self.waiters: set[asyncio.Event] = set()
        self.tasks: dict[str, asyncio.Task] = {}
        self.request_ids: dict[str, str] = {}  # cid -> watch request_id
        self._runner: asyncio.Task | None = None
        self._stopped = False

    def append(self, event: str, data: dict) -> dict:
        """落多路复用缓冲并唤醒订阅者（返回带 seq 的事件数据，SSE 响应体）。"""
        body = sse.buffer_append(self.buffer, event, data)
        for waiter in list(self.waiters):
            waiter.set()
        return body

    async def start(self) -> None:
        """启动：登记活跃集合 + 会话池刷新循环 + 首批 watch。"""
        _LIVE_STREAMS.add(self)
        self._runner = asyncio.create_task(self._run())
        await self.ensure_sessions()

    async def stop(self) -> None:
        """停流：取消刷新循环与全部消费 task，逐个 remove_back_queue（幂等）。"""
        if self._stopped:
            return
        self._stopped = True
        _LIVE_STREAMS.discard(self)
        tasks = [task for task in (self._runner, *self.tasks.values()) if task is not None and not task.done()]
        for cid in list(self.request_ids):
            pipeline_bridge.remove_back_queue(self.request_ids.pop(cid))
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self.tasks.clear()

    async def _run(self) -> None:
        """会话池刷新循环：为新建会话补建 watch、回收已退出 task。"""
        while not self._stopped:
            await asyncio.sleep(WATCH_SESSION_REFRESH_SECONDS)
            try:
                await self.ensure_sessions()
                self._reap_finished()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 —— 单轮刷新失败不终止循环
                logger.warning(f"[webui] watch 会话池刷新失败（下轮重试）: {exc}")

    async def ensure_sessions(self) -> None:
        """为插件命名空间的全部会话惰性建 watch（已有 task 的 cid 跳过）。"""
        sessions = await pipeline_bridge.platform_sessions_by_creator(self.context)
        for row in sessions:
            session = row.get("session") if isinstance(row, dict) else getattr(row, "session", None)
            cid = str(getattr(session, "session_id", "") or "") if session is not None else ""
            if not cid or cid in self.tasks:
                continue
            await self._spawn(cid)

    async def _spawn(self, cid: str) -> None:
        """为单 cid 建 watch 队列 + 消费 task（设施不可用时静默放弃该 cid）。"""
        try:
            request_id, queue = pipeline_bridge.create_passive_watch(cid)
        except pipeline_bridge.PipelineBridgeError as exc:
            logger.warning(f"[webui] watch 队列创建失败（跳过该会话）cid={cid}: {exc}")
            return
        self.request_ids[cid] = request_id
        self.tasks[cid] = asyncio.create_task(
            consume_watch_queue(self.context, cid, request_id, queue, self.append, data_dir=self.data_dir),
            name=f"webui_watch_{cid}",
        )

    def _reap_finished(self) -> None:
        """回收已退出的消费 task（级联删除摘队/内部异常），释放表项。"""
        for cid, task in list(self.tasks.items()):
            if task.done():
                self.tasks.pop(cid, None)
                # request_id 保留在 request_ids，stop() 时兜底 remove（幂等）


async def consume_watch_queue(
    context,
    cid: str,
    request_id: str,
    queue,
    append,
    data_dir: Path | None = None,
) -> None:
    """单 cid watch 消费循环：帧翻译 -> 每条主动消息一个 ``watch_message`` 事件。

    Args:
        context: 宿主上下文（媒体帧注册插件索引用）。
        cid: 会话 id（载荷多路复用键）。
        request_id: 本 watch 的队列 request_id（存活自检 + finally 清理）。
        queue: ``create_passive_watch`` 返回的 back_queue。
        append: ``append(event, data)`` 回调（WatchStream.append）。
        data_dir: 插件数据目录（None 跳过媒体帧索引注册）。

    消息边界 = complete 帧（宿主每次独立 ``_send`` 恰投一帧，
    webchat_event.py:224（流式）/ :341（非流式） 实源）；边界间全部 plain 帧正文 + 媒体 part 聚合为
    一条独立 assistant 消息。``finally`` **必须** ``remove_back_queue(request_id)``
    （镜像 live_chat_service.py:402-406 纪律；stop() 已按表清理，此处覆盖
    spawn 后立刻取消的窗口）。
    """
    accumulator = pipeline_bridge.BotMessageAccumulator()
    pending_metas: list[dict] = []  # 本段媒体帧的契约 meta（public_meta 形状）
    try:
        while True:
            try:
                payload = await asyncio.wait_for(queue.get(), timeout=WATCH_IDLE_POLL_SECONDS)
            except asyncio.TimeoutError:
                if not pipeline_bridge.back_queue_exists(request_id):
                    logger.debug(f"[webui] watch 队列已被摘除，消费循环退出 cid={cid}")
                    return
                continue
            if not isinstance(payload, dict):
                continue  # 坏载荷防御：不炸 watch
            frame_type = payload.get("type")
            if frame_type == "complete":
                # 消息边界：聚合段定稿为独立消息（无内容则不产空消息）
                message = _flush_watch_message(accumulator, pending_metas, cid, append)
                if message:
                    accumulator = pipeline_bridge.BotMessageAccumulator()
                    pending_metas = []
                    # 主动消息活动时刻：宿主 session.updated_at 不随消息更新，必须
                    # 由插件索引记录真实活动（刷新后未读派生/排序的数据源）
                    await _record_watch_activity(data_dir, cid, message)
                continue
            data = payload.get("data", "")
            if frame_type == "plain" and payload.get("chain_type") is None:
                # 主动消息正文帧（适配器投递恒 streaming=True，累加语义；
                # 非 None chain_type（reasoning/tool_call/agent_stats 等）不属于
                # 用户可见正文，忽略）
                text = data if isinstance(data, str) else str(data or "")
                accumulator.add_plain(text, chain_type=None, streaming=True)
            elif frame_type in pipeline_bridge._MEDIA_FRAME_PREFIXES:
                # 媒体帧：宿主已落盘，插件注册索引后累积 part + 契约 meta
                # （与生成路径同款；meta 供前端 live 渲染，与历史反查同构）
                stored_name, display_name = pipeline_bridge._split_media_payload(frame_type, data)
                registered = await pipeline_bridge.register_media_frame(
                    context, cid, frame_type, stored_name, display_name,
                    data_dir=data_dir, cid_bind=cid,
                )
                if registered is not None:
                    accumulator.add_part(registered["part"])
                    pending_metas.append(registered["meta"])
            # 其余帧（end/run_started/…）不属主动消息语义：end 只出现在生成
            # 队列，watch 队列收不到；防御性忽略
    except asyncio.CancelledError:
        raise  # SSE 断开 / stop() / terminate：finally 清理后照常上抛
    except Exception as exc:  # noqa: BLE001 —— 消费循环崩溃：记日志退出（队列由 finally 清理）
        logger.exception(f"[webui] watch 消费循环异常 cid={cid}")
    finally:
        pipeline_bridge.remove_back_queue(request_id)


def _flush_watch_message(accumulator, pending_metas: list[dict], cid: str, append) -> dict | None:
    """把聚合段定稿为一条 ``watch_message`` 事件（有内容才产事件）。

    Returns:
        产出的消息 dict；无内容返回 None（调用方据此决定是否重置累积器）。
    """
    parts = accumulator.build_message_parts(include_pending_tool_calls=True)
    if not accumulator.has_content():
        return None
    message: dict = {
        # 本地 id：宿主落库行 id 插件不可知，前端以页 1 整页替换自愈去重
        "id": f"w_{uuid.uuid4().hex}",
        "role": "assistant",
        "text": pipeline_bridge.collect_plain_text_from_message_parts(parts),
        "ts": _now_iso(),
    }
    if pending_metas:
        message["attachments"] = [dict(meta) for meta in pending_metas if isinstance(meta, dict)]
    append("watch_message", {"cid": cid, "message": message})
    return message


async def _record_watch_activity(data_dir: Path | None, cid: str, message: dict) -> None:
    """主动消息上屏后写会话索引活动（摘要 + ``last_message_at``；失败仅告警）。"""
    if data_dir is None:
        return
    text = str(message.get("text") or "")
    try:
        if text.strip():
            await uistore.update_conversation_excerpt(data_dir, cid, text, ts=message.get("ts"))
        else:
            # 纯附件主动消息：无可写摘要，只推进活动时刻
            await uistore.touch_conversation_activity(data_dir, cid, ts=message.get("ts"))
    except Exception as exc:  # noqa: BLE001 —— 索引写入失败不影响 watch 消费
        logger.warning(f"[webui] watch 会话活动写入失败（忽略）cid={cid}: {exc}")


async def iter_watch_events(stream: WatchStream):
    """异步生成器：重放缓冲存量后持续产出新事件（watch SSE 端点用）。

    与 chat_service.iter_events 同构但**无终态**：流由断开关闭（生成器被
    aclose），不因事件耗尽返回。每订阅者独立 waiter，断开只影响自身。
    """
    waiter = asyncio.Event()
    stream.waiters.add(waiter)
    cursor = 0  # 「期望收到的下一个 seq」（sse.buffer_replay 语义）
    try:
        while True:
            for item in sse.buffer_replay(stream.buffer, cursor):
                cursor = item["data"]["seq"] + 1
                yield item
            await waiter.wait()
            waiter.clear()
    finally:
        stream.waiters.discard(waiter)


async def shutdown_all() -> None:
    """插件 terminate 兜底：停掉全部活跃 WatchStream（防重载后队列残留）。

    正常路径 SSE 断开时各流已自行 stop（_LIVE_STREAMS 为空）；此处覆盖宿主
    不关闭生成器直接卸载插件的窗口——watch 队列无空闲超时保护，残留会把宿主
    ``put_back_queue`` 逼向满队 await，阻塞主动投递方。
    """
    for stream in list(_LIVE_STREAMS):
        try:
            await stream.stop()
        except Exception:  # noqa: BLE001 —— 单流清理失败不影响其余
            logger.exception("[webui] watch 流兜底清理失败")
    _LIVE_STREAMS.clear()
