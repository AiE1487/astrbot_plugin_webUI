#!/usr/bin/env python3
"""selftest：stub 宿主下验证 v0.2「注入-排水」全链路（开发计划 §0.2/§0.3 + 对接契约）。

遵循 astrbot-plugin-dev skill references/09 的「stub 宿主自测法」：

- ``sys.path`` **先桩**（tests/stub 的假 astrbot 包，含 webchat_queue_mgr /
  active_event_registry / astrbot_path 三个宿主面桩）**后本体**（插件根目录，
  core/ 作为顶层包导入）；main.py 依赖真实宿主运行时注入，桩下不可导入，
  因此只测 core/；
- v0.2 覆盖点：
  - A：SSE 事件封装 / seq 单调 / 缓冲重放（幂等）；
  - B：uistore 只读归档层（读 / 分页 / list_archives / 清档）；
  - C：umo 构造、cid/conv_id 双主键（new_conversation 的 umo 与注入 umo 逐字符
    一致、get_conversation/update_conversation 经 conv_id）、会话 CRUD 映射宿主、
    历史映射（plain 拼接 / think→reasoning / tool_call parts→tools / agent_stats→
    usage+stats / 媒体 parts→attachments 索引反查）、分页语义（page 1 最新、页内旧->新、
    has_more 配 count）、legacy 归档响应附 legacy:true、级联/legacy 删除分支；
  - D：生成内核「注入-排水」——注入三步形状（平台历史剥 path / back_queue /
    会话队列 tuple / flags（enable_streaming 回读宿主配置）/ turn_id 同源）、
    翻译表逐型（text_delta / reasoning_delta / tool_call{start} /
    tool_result{result|error 互斥 + elapsed_ms} / agent_stats→stats 事件 +
    done.usage / 媒体帧→media 事件上屏 / end→bot 落库→done{message_id,usage}）、
    坏载荷防御（坏 JSON / 非 dict / message_id 不匹配 / 冗余帧不产事件）、
    空闲超时兜底（注入短超时）、remove_back_queue 纪律（正常 / 异常 / 取消 /
    shutdown）、stop 先落 stopped + request_agent_stop_all(umo) + 消费任务不被
    cancel 且部分回复落平台历史、single-flight 409 / 并发上限 409（配置热生效）、
    bot 媒体帧 db 注册 + 索引 + media 事件 + 助手 attachments（缺文件防御）、
    流式配置适配（read_streaming_response / config 端点透传）、并发 send 竞态
    （TOCTOU）、删除生成中会话（取消先行，已删历史不复活）；
  - J6：SSE 保活 ping（不占业务 seq）；
  - D11/D12：非流式段合并行（v0.6.0 契约，取代 v0.5.0 逐段落库）——宿主分段
    回复 N 段 plain(streaming=False) 帧 = 1 条 bot 合并行（正文 = 段文本换行
    join、工具段照旧穿插 parts、≥2 段写 content.segments 且历史出参透传）+
    N 个 segment{index,text,streaming:false} 事件（照旧 emit text_delta 供前端
    占位）、done.message_id = 合并行 id（与条目6 幂等键衔接）、stats 单变量绑定
    合并行、单段保持现有积累语义（不写 segments）、stats 先到不造空行；
  - W：主动消息被动通道（v0.5.0 条目4）——ws_sub_webui_ watch 队列按 cid 寻址、
    fake_proactive_send 模拟适配器三路投递（流队列/纯被动/空闲）、complete 帧
    消息边界 -> 每条主动消息独立 watch_message、生成中帧并入当前回复（宿主一致
    语义）、媒体帧注册、级联删除摘队后消费循环存活自检退出、SSE 端点 + 断开
    后队列清理（泄漏纪律）、standalone 路由表、缓冲条数上限（W7：长连接内存
    与重连重放带宽有界，裁剪旧事件安全口径）；
  - D13：SSE 重放 cursor 修复回归（非终态订阅不重复投递末尾事件）；
  - D14：流式+分段（outputPro 时序，探针B 复跑结论回归）——先流式增量全文再
    非流式段帧：段模式切换后段帧只 emit segment{streaming:true} 不再 emit
    text_delta（防重复上屏）、无重复全文行（一轮恰一条合并行）、喂入的末段帧
    不丢、行文本 = 段的换行合并（流式原始全文被段合并文本替换）；
  - D15：混合帧序（宿主流式期间工具/插件独立 send，respond/stage.py:271 实源
    注释佐证真实可达）——段模式中的流式增量开新段不粘接、首个段帧遇不匹配
    流式 pending 保留为独立段（不 drop 丢内容，仅 pending 以段文本为前缀的
    outputPro 分段回放才替换）、跨流式段的段间换行不丢、流式增量多帧拼接同
    段（segment 按 index 覆盖 emit 全量）、content.segments 与行正文一致；
  - D16：孤儿固化变体（评审 r2b）——流式文本被 tool_call/媒体/actionrow 等
    中间帧固化进 parts 后段帧才到达：首个段帧把固化 plain 逐块登记为段（补换
    行、保持穿插位置），content.segments 拼接 ≡ 行正文、无粘接无丢失；流式段
    被中间帧打断后延续增量开新段；拼接全文前缀匹配（outputPro 回放 + 固化
    plain 组合）仍整体替换且工具段保留；
  - H：附件（宿主附件区落盘 + db 注册 + 索引 f_id↔attachment_id + 白名单 /
    防穿越 / 413 / 截断 / 孤儿清理）；
  - L：standalone 鉴权 / 限速 / token 纯逻辑；E/K：路由表精确注册、契约错误包、
    send→注入→排水→done 端到端、附件端点与级联删除链路；
  - F 组空态骨架保留；
  - R：宿主实源锚点（条件核对）——.astrbot-src 为 gitignored 的本地 vendored
    宿主源（4.30.3），存在时逐条 grep 条目4/7 承重假设的实源锚点（防 vendored
    源漂移后桩面假设失真），缺席仅跳过不判败；
  - I：i18n config 契约——双语言 config 段覆盖 schema 全键且逐条含
    description+hint（宿主 Dashboard configText 只查当前 locale 不回退，
    缺键或缺子键即回退 _conf_schema.json 原文）。

用法（工作区任意目录均可）::

    .venv/bin/python.exe astrbot_plugin_webui/tests/selftest.py

退出码：0 全部通过；1 有失败项。沙盒目录 tests/.sandbox-<pid>（按进程隔离，
防并发运行互踩）每次运行前清空、结束（含失败）后删除；崩溃遗留的陈旧沙盒
（>1h）由下次运行清扫。
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
import re
import shutil
import sys
import uuid
from collections import deque
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

TESTS_DIR = Path(__file__).resolve().parent
PLUGIN_ROOT = TESTS_DIR.parent
STUB_DIR = TESTS_DIR / "stub"
# 沙盒按进程隔离：门禁/CI 可能并发跑多份 selftest，固定路径会让进程 A 的
# fresh_sandbox()（rmtree）删掉进程 B 正在用的目录，表现为随机单点失败
# （如 H2-8 索引突然读空、D4-10 IndexError）。
SANDBOX = TESTS_DIR / f".sandbox-{os.getpid()}"
STALE_SANDBOX_MAX_AGE_SECONDS = 3600.0

sys.path.insert(0, str(STUB_DIR))  # 先桩：假 astrbot 包优先于任何真实安装
sys.path.insert(0, str(PLUGIN_ROOT))  # 后本体：core/ 作为顶层包导入

import core.attachment_service as attachment_service  # noqa: E402
import core.chat_service as chat_service  # noqa: E402
import core.conversation_service as conversation_service  # noqa: E402
import core.persona_service as persona_service  # noqa: E402
import core.pipeline_bridge as pipeline_bridge  # noqa: E402
import core.routes as routes  # noqa: E402
import core.sse as sse  # noqa: E402
import core.standalone as standalone  # noqa: E402
import core.uistore as uistore  # noqa: E402
import core.user_segments as user_segments  # noqa: E402
import core.watch_service as watch_service  # noqa: E402
from astrbot.api.web import (  # noqa: E402
    PluginUploadFile,
    request as stub_request,
)

# 预期异常场景（D5/D6/J3/J4 的 provider 炸裂、H2 损坏文件、J3 降级阶梯等）会经
# astrbot.api.logger 输出 ERROR/WARNING + traceback 到 stderr——这是被测代码的
# 正常日志行为，但会让门禁把 stderr 噪声误判为失败；此处压掉桩 logger（level
# 判定在记录创建前生效），断言结果走 stdout 的 check()，不受影响。
logging.getLogger("astrbot.stub").setLevel(logging.CRITICAL)
logging.getLogger("astrbot.stub").addHandler(logging.NullHandler())

FAILURES: list[str] = []
PASSED = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    """记录单条断言结果。"""
    global PASSED
    if cond:
        PASSED += 1
    else:
        FAILURES.append(f"{name}{('：' + detail) if detail else ''}")
        print(f"  FAIL  {name}{('：' + detail) if detail else ''}")


def fresh_sandbox() -> Path:
    """清空并返回沙盒数据目录（每次场景独立；目录按进程 PID 隔离）。"""
    shutil.rmtree(SANDBOX, ignore_errors=True)
    SANDBOX.mkdir(parents=True, exist_ok=True)
    return SANDBOX


def sweep_stale_sandboxes(max_age_seconds: float = STALE_SANDBOX_MAX_AGE_SECONDS) -> None:
    """清扫崩溃运行遗留的陈旧沙盒目录（>max_age_seconds；不触碰并发运行的活跃沙盒）。"""
    now = datetime.now(timezone.utc)
    for path in TESTS_DIR.glob(".sandbox*"):
        if path == SANDBOX:
            continue
        try:
            age = (now - datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc)).total_seconds()
        except OSError:
            continue
        if age > max_age_seconds:
            shutil.rmtree(path, ignore_errors=True)


# ---------------------------------------------------------------------------
# 桩宿主：假 db / 会话与历史管理器 / persona_manager / context / plugin
# （v0.2 注入-排水内核：webchat_queue_mgr / active_event_registry / astrbot_path
# 三个宿主面由 tests/stub 桩模块提供；D 组用例以脚本化载荷驱动排水翻译）
# ---------------------------------------------------------------------------


class FakeConversationManager:
    """stub：conversation_manager（内存会话表 + 调用记录；v0.2 双主键语义）。"""

    def __init__(self) -> None:
        self.convs: dict[str, SimpleNamespace] = {}
        self.session_conversations: dict[str, str] = {}
        self.title_updates: list[tuple[str, str]] = []
        self.pairs: list[tuple[str, dict, dict]] = []
        self.deleted: list[str] = []
        self.deleted_by_user: list[str] = []
        self.new_calls: list[str] = []  # new_conversation 收到的 umo
        self.get_calls: list[tuple[str, str]] = []  # get_conversation 收到的 (umo, conversation_id)
        self.update_calls: list[tuple[str, str | None, str | None]] = []  # (umo, conversation_id, title)

    def seed(self, cid: str, persona_id: str | None = None, updated_at: int = 1000) -> SimpleNamespace:
        conv = SimpleNamespace(
            platform_id="webchat",
            user_id=conversation_service.build_umo(cid),
            cid=cid,
            history="[]",
            title="新会话",
            persona_id=persona_id,
            created_at=updated_at,
            updated_at=updated_at,
            token_usage=0,
        )
        self.convs[cid] = conv
        return conv

    async def new_conversation(self, unified_msg_origin, platform_id=None, content=None, title=None, persona_id=None):
        self.new_calls.append(unified_msg_origin)
        cid = uuid.uuid4().hex
        conv = self.seed(cid, persona_id=persona_id)
        conv.user_id = unified_msg_origin
        conv.title = title or "新会话"
        self.session_conversations[unified_msg_origin] = cid  # 宿主 new_conversation 自动设当前
        return cid

    async def get_curr_conversation_id(self, unified_msg_origin):
        return self.session_conversations.get(unified_msg_origin)

    async def get_conversations(self, unified_msg_origin=None, platform_id=None):
        return [
            conv
            for conv in self.convs.values()
            if platform_id is None or conv.platform_id == platform_id
        ]

    async def get_conversation(self, unified_msg_origin, conversation_id, create_if_not_exists=False):
        self.get_calls.append((unified_msg_origin, conversation_id))
        return self.convs.get(conversation_id)

    async def delete_conversation(self, unified_msg_origin, conversation_id=None):
        if conversation_id:
            self.convs.pop(conversation_id, None)
            self.deleted.append(conversation_id)

    async def delete_conversations_by_user_id(self, unified_msg_origin):
        for cid in [
            conv.cid for conv in self.convs.values() if conv.user_id == unified_msg_origin
        ]:
            self.convs.pop(cid, None)
            self.deleted.append(cid)
        self.deleted_by_user.append(unified_msg_origin)
        self.session_conversations.pop(unified_msg_origin, None)

    async def update_conversation(self, unified_msg_origin, conversation_id=None, history=None, title=None, persona_id=None, token_usage=None):
        self.update_calls.append((unified_msg_origin, conversation_id, title))
        conv = self.convs.get(conversation_id)
        if conv is None:
            return
        if title is not None:
            conv.title = title
            self.title_updates.append((conversation_id, title))
        if history is not None:
            conv.history = json.dumps(history)

    async def add_message_pair(self, cid, user_message, assistant_message):
        conv = self.convs.get(cid)
        if conv is None:
            raise Exception(f"Conversation with id {cid} not found")
        history = json.loads(conv.history or "[]")
        history.append(user_message)
        history.append(assistant_message)
        conv.history = json.dumps(history)
        self.pairs.append((cid, user_message, assistant_message))


class FakeDb:
    """stub：宿主 BaseDatabase（platform_sessions / attachments 最小面）。"""

    def __init__(self) -> None:
        self.platform_sessions: dict[str, SimpleNamespace] = {}
        self.attachments: dict[str, SimpleNamespace] = {}
        self._attachment_seq = 0
        self.deleted_sessions: list[str] = []
        self.deleted_attachments: list[str] = []

    async def create_platform_session(self, creator, platform_id="webchat", session_id=None, display_name=None, is_group=0):
        session = SimpleNamespace(
            session_id=session_id or uuid.uuid4().hex,
            creator=creator,
            platform_id=platform_id,
            display_name=display_name,
            is_group=is_group,
            created_at=datetime.now(timezone.utc),
            updated_at=datetime.now(timezone.utc),
        )
        self.platform_sessions[session.session_id] = session
        return session

    async def get_platform_session_by_id(self, session_id):
        return self.platform_sessions.get(session_id)

    async def get_platform_sessions_by_creator(self, creator, platform_id=None, page=1, page_size=20):
        sessions = [
            s for s in self.platform_sessions.values()
            if s.creator == creator and (platform_id is None or s.platform_id == platform_id)
        ]
        sessions.sort(key=lambda s: str(s.updated_at), reverse=True)
        return [{"session": s, "project_id": None, "project_title": None, "project_emoji": None} for s in sessions]

    async def delete_platform_session(self, session_id):
        self.platform_sessions.pop(session_id, None)
        self.deleted_sessions.append(session_id)

    async def insert_attachment(self, path, type, mime_type):
        self._attachment_seq += 1
        attachment = SimpleNamespace(
            attachment_id=f"att_{self._attachment_seq:06d}",
            path=str(path),
            type=type,
            mime_type=mime_type,
        )
        self.attachments[attachment.attachment_id] = attachment
        return attachment

    async def get_attachment_by_id(self, attachment_id):
        return self.attachments.get(attachment_id)

    async def delete_attachment(self, attachment_id):
        existed = self.attachments.pop(attachment_id, None) is not None
        if existed:
            self.deleted_attachments.append(attachment_id)
        return existed


class FakeHistoryManager:
    """stub：PlatformMessageHistoryManager（内存行，page 1 最新语义与宿主一致）。"""

    def __init__(self) -> None:
        self.rows: list[SimpleNamespace] = []
        self._seq = 0
        self.inserts: list[dict] = []
        self.deleted_offsets: list[dict] = []

    async def insert(self, platform_id, user_id, content, sender_id=None, sender_name=None, turn_id=None, max_messages=None):
        self._seq += 1
        row = SimpleNamespace(
            id=self._seq,
            platform_id=platform_id,
            user_id=user_id,
            content=content,
            sender_id=sender_id,
            sender_name=sender_name,
            turn_id=turn_id,
            created_at=datetime.now(timezone.utc),
        )
        self.rows.append(row)
        self.inserts.append({"content": content, "sender_id": sender_id, "turn_id": turn_id})
        return row

    async def get(self, platform_id, user_id, page=1, page_size=200):
        matched = [r for r in self.rows if r.platform_id == platform_id and r.user_id == user_id]
        matched.sort(key=lambda r: r.id, reverse=True)  # 宿主 db desc(id)
        offset = (page - 1) * page_size
        page_rows = matched[offset:offset + page_size]
        return list(reversed(page_rows))  # 宿主 manager.get 反转为页内旧->新

    async def count(self, platform_id, user_id):
        return len([r for r in self.rows if r.platform_id == platform_id and r.user_id == user_id])

    async def delete(self, platform_id, user_id, offset_sec=86400):
        self.deleted_offsets.append({"platform_id": platform_id, "user_id": user_id, "offset_sec": offset_sec})
        self.rows = [r for r in self.rows if not (r.platform_id == platform_id and r.user_id == user_id)]


class FakePersonaManager:
    """stub：persona_manager（Persona PO 属性访问 + v3 Personality dict 访问）。"""

    def __init__(self, personas: list[SimpleNamespace], default_name: str) -> None:
        self.personas = list(personas)
        self.default_name = default_name

    async def get_all_personas(self):
        return list(self.personas)

    async def get_persona(self, persona_id):
        for persona in self.personas:
            if persona.persona_id == persona_id:
                return persona
        raise ValueError(f"Persona with ID {persona_id} does not exist.")

    def get_persona_v3_by_id(self, persona_id):
        for persona in self.personas:
            if persona.persona_id == persona_id:
                return self._v3(persona)
        return None

    async def get_default_persona_v3(self, umo=None):
        persona = next(
            (p for p in self.personas if p.persona_id == self.default_name), None
        )
        return self._v3(persona) if persona else {"name": self.default_name, "prompt": "", "tools": None}

    @staticmethod
    def _v3(persona: SimpleNamespace) -> dict:
        return {
            "name": persona.persona_id,
            "prompt": persona.system_prompt,
            "tools": persona.tools,
            "_begin_dialogs_processed": [],
        }


class FakeContext:
    """stub：宿主上下文（捕获 register_web_api 路由表 + db/历史/会话管理器）。"""

    def __init__(self) -> None:
        self.routes: list[tuple[str, object, list[str], str]] = []
        self.conversation_manager = FakeConversationManager()
        self.message_history_manager = FakeHistoryManager()
        self.persona_manager = FakePersonaManager([], "default")
        self._stars = {"astrbot_plugin_webui": SimpleNamespace(version="v9.9.9-test")}
        self.db = FakeDb()

    def get_db(self) -> FakeDb:
        return self.db

    def register_web_api(self, route, view_handler, methods, desc) -> None:
        self.routes.append((route, view_handler, list(methods), desc))

    def get_registered_star(self, name):
        return self._stars.get(name)


class FakePlugin:
    """stub：插件实例（config dict + 沙盒 data_dir）。"""

    def __init__(self, data_dir: Path, config: dict | None = None) -> None:
        self.name = "astrbot_plugin_webui"
        self.config = dict(config or {})
        self.context = FakeContext()
        self._data_dir = Path(data_dir)

    def data_dir(self) -> Path:
        self._data_dir.mkdir(parents=True, exist_ok=True)
        return self._data_dir


def _schema_defaults() -> dict:
    """从 _conf_schema.json 读默认值（配置键恒存在的前提；单一事实源 = schema）。"""
    import json as _json

    schema = _json.loads(
        (PLUGIN_ROOT / "_conf_schema.json").read_text(encoding="utf-8")
    )
    return {key: item.get("default") for key, item in schema.items()}


def make_plugin(sandbox: Path, config: dict | None = None) -> FakePlugin:
    base = _schema_defaults()  # 代码不再有第二重默认值兜底，测试配置必须含全部键
    base.update(config or {})
    plugin = FakePlugin(sandbox, base)
    plugin.context.persona_manager = FakePersonaManager(
        [
            SimpleNamespace(persona_id="p1", system_prompt="你是测试人格", begin_dialogs=[], tools=None),
            SimpleNamespace(persona_id="p2", system_prompt="x" * 200, begin_dialogs=[], tools=[]),
            SimpleNamespace(persona_id="p3", system_prompt="带工具", begin_dialogs=[], tools=["t1", "t2"]),
        ],
        "p1",
    )
    return plugin


async def wait_for(cond, timeout: float = 2.0, interval: float = 0.01) -> bool:
    """轮询等待条件成立（测试辅助，不改全局时钟）。"""
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if cond():
            return True
        await asyncio.sleep(interval)
    return cond()


def _stub_queue_mgr():
    """桩 webchat_queue_mgr 单例（tests/stub 桩模块；脚本化载荷驱动排水翻译）。"""
    from astrbot.core.platform.sources.webchat.webchat_queue_mgr import webchat_queue_mgr

    return webchat_queue_mgr


def _stub_registry():
    """桩 active_event_registry 单例（记录 request_agent_stop_all 调用）。"""
    from astrbot.core.utils.active_event_registry import active_event_registry

    return active_event_registry


def _cfg_ctx(config):
    """构造带 get_config 的最小 context（read_streaming_response 断言用）。"""
    return SimpleNamespace(get_config=lambda: config)


def set_stub_host_data(sandbox: Path) -> Path:
    """把桩宿主数据目录指到沙盒内（附件落点 = <sandbox>/hostdata/attachments/）。"""
    from astrbot.core.utils import astrbot_path as stub_astrbot_path

    hostdata = sandbox / "hostdata"
    stub_astrbot_path.set_stub_data_path(hostdata)
    return hostdata


async def feed_frames(gen_id: str, frames: list[dict], interval: float = 0.01) -> None:
    """把脚本化载荷按序投进桩 back_queue（模拟宿主管道输出；间隔避免空闲超时误触发）。"""
    mgr = _stub_queue_mgr()
    for frame in frames:
        await asyncio.sleep(interval)
        await mgr.put_back_queue(gen_id, frame)


async def fake_proactive_send(hm: FakeHistoryManager, cid: str, text: str) -> None:
    """模拟宿主适配器主动投递（webchat_adapter.send_by_session :86-134 实源语义）。

    三路分流：存在非 ws_sub_ 流 id -> 对每个流 id 投 plain(streaming=True,
    chain_type=None, message_id=该id) + complete 帧（模拟 webchat_event._send
    emit_complete，每次独立 send 恰一帧 complete），不落库（适配器 :113-120 只
    投流队列）；否则 targets = 全部活跃 id —— 纯被动 ws_sub_ 队列 -> 投帧后仍
    兜底落库（:125-132）；无任何队列 -> 仅落库不投帧（:100-111 空闲路径）。
    落库模拟 _save_proactive_message（platform_id=webchat/user_id=cid/content
    {type:bot}/sender_id=bot，webchat_adapter.py:136-155）。
    """
    mgr = _stub_queue_mgr()
    ids = mgr.list_back_request_ids(cid)
    stream_ids = [rid for rid in ids if not rid.startswith("ws_sub_")]
    targets = stream_ids or ids
    if targets:
        for target in targets:
            await mgr.put_back_queue(target, {"type": "plain", "data": text, "streaming": True, "chain_type": None, "message_id": target})
            await mgr.put_back_queue(target, {"type": "complete", "data": text, "streaming": True, "chain_type": None, "message_id": target})
    if not stream_ids:  # 空闲路径 / 仅被动队列：兜底落库
        await hm.insert(
            platform_id="webchat",
            user_id=cid,
            content={"type": "bot", "message": [{"type": "plain", "text": text}]},
            sender_id="bot",
            sender_name="bot",
        )


# ---------------------------------------------------------------------------
# A. sse.py：事件封装 / seq / 缓冲重放（幂等）
# ---------------------------------------------------------------------------


def test_sse() -> None:
    print("== A. sse 事件封装与缓冲 ==")
    frame = sse.encode_event("text_delta", {"seq": 0, "delta": "你"})
    check("A1 encode_event 帧格式", frame == 'event: text_delta\ndata: {"seq": 0, "delta": "你"}\n\n', repr(frame))
    try:
        sse.encode_event("unknown", {"seq": 0})
        check("A2 未知事件类型拒绝", False)
    except ValueError:
        check("A2 未知事件类型拒绝", True)
    try:
        sse.encode_event("text_delta", {})
        check("A3 缺 seq 拒绝", False)
    except ValueError:
        check("A3 缺 seq 拒绝", True)
    check("A4 stopped 属于事件类型", "stopped" in sse.EVENT_TYPES)
    check("A5 终态事件", set(sse.TERMINAL_EVENTS) == {"done", "stopped"})

    buffer = sse.new_buffer()
    check("A6 new_buffer 返回 deque", isinstance(buffer, deque))
    b1 = sse.buffer_append(buffer, "text_delta", {"delta": "a"})
    b2 = sse.buffer_append(buffer, "reasoning_delta", {"delta": "b"})
    b3 = sse.buffer_append(buffer, "done", {"message_id": "m_x", "usage": {"output": 1, "total": 2}})
    check("A7 seq 从 0 递增", (b1["seq"], b2["seq"], b3["seq"]) == (0, 1, 2))
    replay_full = sse.buffer_replay(buffer)
    check("A8 全量重放 3 条", len(replay_full) == 3)
    check("A9 重放幂等（两次结果一致）", replay_full == sse.buffer_replay(buffer))
    # after_seq = 期望收到的下一个 seq：0 全量；1 从 seq=1 续传
    check("A10 after_seq 续传过滤", [i["data"]["seq"] for i in sse.buffer_replay(buffer, 1)] == [1, 2])
    check("A11 条目形状 event+data", replay_full[0]["event"] == "text_delta" and replay_full[0]["data"]["delta"] == "a")
    empty = sse.new_buffer()
    check("A12 空缓冲重放为空列表", sse.buffer_replay(empty) == [])


# ---------------------------------------------------------------------------
# B. uistore.py：v0.2 降级只读归档层（读/分页/list_archives/清档）
# ---------------------------------------------------------------------------


def _write_archive(sandbox: Path, cid: str, messages: list[dict], updated_at: str | None = None) -> Path:
    """直接落一份归档文档（uistore 已无写 API，fixture 自备）。"""
    root = sandbox / "ui_history"
    root.mkdir(parents=True, exist_ok=True)
    path = root / f"{cid}.json"
    doc = {
        "version": uistore.SCHEMA_VERSION,
        "cid": cid,
        "updated_at": updated_at or uistore.now_iso(),
        "messages": messages,
    }
    path.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    return path


async def _test_uistore() -> None:
    print("== B. uistore 只读归档层 ==")
    sandbox = fresh_sandbox()
    cid = uuid.uuid4().hex

    path = _write_archive(
        sandbox, cid,
        [
            {"id": "m_a", "role": "user", "text": "你好"},
            {"id": "m_b", "role": "assistant", "text": "回复", "usage": {"output": 3, "total": 9}},
            {"id": "m_c", "role": "user", "text": "msg1"},
            {"id": "m_d", "role": "user", "text": "msg2"},
        ],
    )
    check("B1 每 cid 一文件", path.is_file(), str(path))

    loaded = await uistore.load_conversation(sandbox, cid)
    check("B2 load 一致", [m["id"] for m in loaded["messages"]] == ["m_a", "m_b", "m_c", "m_d"])

    page1 = await uistore.page_messages(sandbox, cid, page=1, size=2)
    check("B3 page=1 为最新一页", [m["text"] for m in page1["messages"]] == ["msg1", "msg2"], str([m["text"] for m in page1["messages"]]))
    check("B4 total/size/page", (page1["total"], page1["size"], page1["page"]) == (4, 2, 1))
    check("B5 has_more=True", page1["has_more"] is True)
    check("B6 历史响应契约键", set(page1.keys()) == {"cid", "page", "size", "total", "has_more", "messages"})
    page3 = await uistore.page_messages(sandbox, cid, page=2, size=2)
    check("B7 最后一页含最早消息", [m["text"] for m in page3["messages"]] == ["你好", "回复"] and page3["has_more"] is False)
    page9 = await uistore.page_messages(sandbox, cid, page=9, size=2)
    check("B8 超页为空", page9["messages"] == [])

    # 迁移预留：未知版本尽力读取
    other = uuid.uuid4().hex
    legacy = sandbox / "ui_history" / f"{other}.json"
    legacy.write_text(json.dumps({"version": 0, "cid": other, "messages": [{"role": "user", "text": "hi"}]}, ensure_ascii=False), encoding="utf-8")
    migrated = await uistore.load_conversation(sandbox, other)
    check("B9 未知版本尽力读取", len(migrated["messages"]) == 1 and migrated["messages"][0]["text"] == "hi")

    # 损坏兜底：不清空用户数据
    broken = sandbox / "ui_history" / f"{uuid.uuid4().hex}.json"
    broken.write_text("not-json{{{", encoding="utf-8")
    doc_broken = await uistore.load_conversation(sandbox, broken.stem)
    check("B10 损坏兜底为空结构", doc_broken["messages"] == [])
    check("B11 损坏文件保留", broken.is_file() and broken.read_text(encoding="utf-8") == "not-json{{{")
    check("B12 缺失会话页为空", (await uistore.page_messages(sandbox, uuid.uuid4().hex))["total"] == 0)

    all_docs = await uistore.load_ui_history(sandbox)
    check("B13 全量扫描（损坏文件跳过）", set(all_docs["conversations"].keys()) >= {cid, other}, str(set(all_docs["conversations"].keys())))

    archives = await uistore.list_archives(sandbox)
    by_cid = {item["cid"]: item for item in archives}
    check(
        "B14 list_archives 归档项",
        set(by_cid.keys()) >= {cid, other}
        and by_cid[cid]["first_user_text"] == "你好"
        and by_cid[other]["first_user_text"] == "hi",
        str(archives),
    )

    await uistore.clear_conversation(sandbox, cid)
    check("B15 clear 删除归档文件", not path.exists())

    # ── v0.3.1 UI 设置与头像持久化 ──
    import base64 as _base64

    check("B16 设置缺省为空", await uistore.load_ui_settings(sandbox) == {})
    saved = await uistore.save_ui_settings(sandbox, {"compact": True, "flowWidth": "wide"})
    check("B17 save 返回快照", saved == {"compact": True, "flowWidth": "wide"})
    check("B18 load 往返", await uistore.load_ui_settings(sandbox) == {"compact": True, "flowWidth": "wide"})
    check("B19 设置文件名", uistore.ui_settings_file(sandbox).name == "ui_settings.json" and uistore.ui_settings_file(sandbox).is_file())
    check(
        "B20 头像文件名映射",
        uistore.avatar_file(sandbox, "avatarUser").name == "User_head.png"
        and uistore.avatar_file(sandbox, "avatarAssistant").name == "LLM_head.png",
    )
    try:
        uistore.avatar_file(sandbox, "evil/../x")
        check("B21 非法头像键拒绝", False)
    except ValueError:
        check("B21 非法头像键拒绝", True)
    check("B22 缺头像读为空", await uistore.read_avatar_data_url(sandbox, "avatarUser") == "")

    png_bytes = bytes.fromhex("89504e470d0a1a0a")  # PNG 魔数前 8 字节
    data_url = "data:image/png;base64," + _base64.b64encode(png_bytes).decode("ascii")
    await uistore.write_avatar_data_url(sandbox, "avatarUser", data_url)
    check("B23 头像落盘 User_head.png", uistore.avatar_file(sandbox, "avatarUser").is_file())
    check("B24 头像读回 data URL 一致", await uistore.read_avatar_data_url(sandbox, "avatarUser") == data_url)
    await uistore.write_avatar_data_url(sandbox, "avatarUser", data_url)
    check("B25 同内容幂等写（无 tmp 残留）", list(sandbox.glob("*.tmp")) == [], str(list(sandbox.glob('*.tmp'))))
    new_url = "data:image/png;base64," + _base64.b64encode(png_bytes + b"v2").decode("ascii")
    await uistore.write_avatar_data_url(sandbox, "avatarUser", new_url)
    check("B26 新头像覆盖旧文件", await uistore.read_avatar_data_url(sandbox, "avatarUser") == new_url)
    for bad in ["data:image/jpeg;base64,AAAA", "data:image/png;base64,!!!", "data:image/png;base64,", "hello"]:
        try:
            await uistore.write_avatar_data_url(sandbox, "avatarAssistant", bad)
            check(f"B27 非法 data URL 拒绝（{bad[:26]}…）", False)
        except ValueError:
            check(f"B27 非法 data URL 拒绝（{bad[:26]}…）", True)
    await uistore.clear_avatar(sandbox, "avatarUser")
    check("B28 clear 删除头像文件", not uistore.avatar_file(sandbox, "avatarUser").exists() and await uistore.read_avatar_data_url(sandbox, "avatarUser") == "")
    await uistore.clear_avatar(sandbox, "avatarUser")
    check("B29 clear 幂等", True)


# ---------------------------------------------------------------------------
# C. conversation_service.py：umo / 双主键 / CRUD 映射宿主 / 历史读取
# ---------------------------------------------------------------------------


async def _test_conversation_service() -> None:
    print("== C. conversation_service umo 与双主键 CRUD ==")
    check("C1 build_umo 形状", conversation_service.build_umo("abc") == "webchat:FriendMessage:webchat!astrbot_plugin_webui!abc")
    cid = uuid.uuid4().hex
    umo = conversation_service.build_umo(cid)
    check("C2 parse_umo 往返", pipeline_bridge.parse_umo(umo) == cid)
    check("C3 外平台拒绝", pipeline_bridge.parse_umo("aiocqhttp:GroupMessage:12345") is None)
    check("C4 非 FriendMessage 拒绝", pipeline_bridge.parse_umo("webchat:GroupMessage:webchat!astrbot_plugin_webui!x") is None)
    check("C5 非插件 creator 前缀拒绝", pipeline_bridge.parse_umo("webchat:FriendMessage:webchat!otheruser!x") is None)
    check("C6 残缺 umo 拒绝", pipeline_bridge.parse_umo("webchat") is None and pipeline_bridge.parse_umo("") is None)

    # 用户识别联动（v0.3.6 apply_sender_identity）：仅 identifier 开启时改写插件命名空间 sender
    ident_plugin = make_plugin(fresh_sandbox())

    def _ident_sender():
        return SimpleNamespace(user_id="astrbot_plugin_webui", nickname="astrbot_plugin_webui")

    def _ident_event(sender, umo_arg=None):
        return SimpleNamespace(
            unified_msg_origin=umo_arg if umo_arg is not None else umo,
            message_obj=SimpleNamespace(sender=sender),
        )

    ident_plugin.context.get_config = lambda: {"provider_settings": {"identifier": False}}
    sender = _ident_sender()
    pipeline_bridge.apply_sender_identity(ident_plugin, _ident_event(sender))
    check("C6a identifier 关不改写", sender.user_id == "astrbot_plugin_webui" and sender.nickname == "astrbot_plugin_webui", f"{sender.user_id}/{sender.nickname}")
    ident_plugin.context.get_config = lambda: {"provider_settings": {"identifier": True}}
    pipeline_bridge.apply_sender_identity(ident_plugin, _ident_event(sender))
    check("C6b identifier 开改写为配置名（schema 默认 USER）", sender.user_id == "USER" and sender.nickname == "USER", f"{sender.user_id}/{sender.nickname}")
    ident_plugin.config["user_display_name"] = "  泡泡  "
    sender = _ident_sender()
    pipeline_bridge.apply_sender_identity(ident_plugin, _ident_event(sender))
    check("C6c 配置名去首尾空白", sender.user_id == "泡泡" and sender.nickname == "泡泡", f"{sender.user_id}/{sender.nickname}")
    sender = _ident_sender()
    pipeline_bridge.apply_sender_identity(ident_plugin, _ident_event(sender, umo_arg="webchat:FriendMessage:webchat!otheruser!x"))
    check("C6d 官方会话页命名空间不改写", sender.user_id == "astrbot_plugin_webui" and sender.nickname == "astrbot_plugin_webui", f"{sender.user_id}/{sender.nickname}")
    ident_plugin.config["user_display_name"] = "   "
    sender = _ident_sender()
    pipeline_bridge.apply_sender_identity(ident_plugin, _ident_event(sender))
    check("C6e 空白名不改写", sender.user_id == "astrbot_plugin_webui" and sender.nickname == "astrbot_plugin_webui", f"{sender.user_id}/{sender.nickname}")
    ident_plugin.config["user_display_name"] = "USER"
    bare_plugin = make_plugin(fresh_sandbox())  # FakeContext 默认无 get_config → 桩降级
    sender = _ident_sender()
    pipeline_bridge.apply_sender_identity(bare_plugin, _ident_event(sender))
    check("C6f 桩环境无 get_config 降级不改写", sender.user_id == "astrbot_plugin_webui" and sender.nickname == "astrbot_plugin_webui", f"{sender.user_id}/{sender.nickname}")

    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    context = plugin.context
    cm = context.conversation_manager
    db = context.db

    info = await conversation_service.create_conversation(context, "p1", None)
    check("C7 新建返回 4 位小写 hex cid", re.fullmatch(r"[0-9a-f]{4}", info["cid"]) is not None, info["cid"])
    check("C8 缺省标题 新会话", info["title"] == "新会话" and cm.session_conversations[umo_of(info["cid"])].endswith(info["conversation_id"]))
    check("C9 platform_session 落库（creator=插件名/platform=webchat）", info["cid"] in db.platform_sessions and db.platform_sessions[info["cid"]].creator == "astrbot_plugin_webui" and db.platform_sessions[info["cid"]].platform_id == "webchat")
    check("C10 persona 绑定", cm.convs[info["conversation_id"]].persona_id == "p1")
    check("C11 双主键（cid != conversation_id）", info["cid"] != info["conversation_id"])
    check("C12 new_conversation 自动设当前会话", cm.session_conversations.get(umo_of(info["cid"])) == info["conversation_id"])
    check("C12b new_conversation 的 umo 与注入 umo 逐字符一致", cm.new_calls == [pipeline_bridge.build_umo(info["cid"])], str(cm.new_calls))

    # 改题：conv_id 必须经 get_curr_conversation_id 解析（禁传 cid）
    await conversation_service.rename_conversation(context, info["cid"], "这是一条超过二十个字的长标题应该被截断到二十字整")
    conv = await conversation_service.get_conversation(context, info["cid"])
    check("C13 改题截 20 字（conv_id 解析路径）", conv is not None and conv.title == "这是一条超过二十个字的长标题应该被截断到二十字整"[:20])
    check("C13b get_conversation 用 conv_id（非 cid）", bool(cm.get_calls) and cm.get_calls[-1][0] == pipeline_bridge.build_umo(info["cid"]) and cm.get_calls[-1][1] == info["conversation_id"] and cm.get_calls[-1][1] != info["cid"], str(cm.get_calls))
    check("C13c update_conversation 的 umo 与 new 一致", bool(cm.update_calls) and cm.update_calls[0][0] == cm.new_calls[0] and cm.update_calls[0][1] == info["conversation_id"], str(cm.update_calls))
    check("C14 update_conversation_title 未复活", "update_conversation_title(" not in inspect.getsource(conversation_service))

    # 列表：platform_sessions + updated_at 降序
    older = await conversation_service.create_conversation(context, None, None)
    db.platform_sessions[older["cid"]].updated_at = datetime.now(timezone.utc) - timedelta(hours=1)
    items = await conversation_service.list_conversations(context, sandbox)
    cids = [item["cid"] for item in items]
    check("C15 updated_at 降序", cids.index(info["cid"]) < cids.index(older["cid"]), str(cids))
    shape = items[0]
    check("C16 列表项契约键", set(shape.keys()) == {"cid", "title", "persona_id", "updated_at", "last_excerpt", "last_read_at"}, str(shape.keys()))
    check("C17 updated_at ISO 带时区", "T" in shape["updated_at"])

    # 生效人格解析（AI 名称标签数据源）：绑定有效原样返回；绑定缺省/已删人格
    # 回退该会话 umo 默认人格（persona_service.get_persona_for_conversation，
    # 与宿主 LLM 时解析同口径），前端不再回退显示 "AI"
    check("C17b 绑定有效人格原样返回", shape["persona_id"] == "p1", shape["persona_id"])
    check("C17c 新建响应回填生效人格（None -> 默认）", older["persona_id"] == "p1", older["persona_id"])
    gone = await conversation_service.create_conversation(context, "p_gone", None)
    gone_item = next(
        i for i in await conversation_service.list_conversations(context, sandbox) if i["cid"] == gone["cid"]
    )
    check("C17d 已删人格回退默认人格", gone_item["persona_id"] == "p1", gone_item["persona_id"])
    check("C17e 宿主侧绑定不回写（保持 p_gone）", cm.convs[gone["conversation_id"]].persona_id == "p_gone")

    # 历史读取：平台历史映射（user + bot 含 reasoning/tools/usage/stats/attachments）
    cid1 = info["cid"]
    hm = context.message_history_manager
    await hm.insert(
        platform_id="webchat", user_id=cid1,
        content={"type": "user", "message": [
            {"type": "plain", "text": "看看图"},
            {"type": "image", "attachment_id": "att_000001", "filename": "a.png"},
        ]},
        sender_id="astrbot_plugin_webui", sender_name="astrbot_plugin_webui", turn_id="cp1",
    )
    # 先造索引（附件反查依赖）
    disk = sandbox / "fake-att.png"
    disk.write_bytes(b"png")
    async with attachment_service._INDEX_LOCK:
        index = await attachment_service._load_index(sandbox)
        index["files"]["f_img1"] = {
            "file_id": "f_img1", "attachment_id": "att_000001", "kind": "image", "name": "a.png",
            "size": 3, "mime": "image/png", "preview": None, "path": disk.resolve().as_posix(),
            "cid": cid1, "created_at": uistore.now_iso(),
        }
        await attachment_service._save_index(sandbox, index)
    await hm.insert(
        platform_id="webchat", user_id=cid1,
        content={
            "type": "bot",
            "message": [
                {"type": "plain", "text": "这是一张图"},
                {"type": "tool_call", "tool_calls": [{"id": "call_1", "name": "get_weather", "args": {"city": "北京"}, "result": "晴", "finished_ts": 1.0}]},
                {"type": "think", "think": "想了想"},
            ],
            "reasoning": "想了想",
            "agent_stats": {"token_usage": {"input_other": 3, "input_cached": 2, "output": 5}},
            "segments": ["这是一张图", "附加段"],
        },
        sender_id="bot", sender_name="bot", turn_id="cp1",
    )
    result = await conversation_service.page_history(context, sandbox, cid1, 1, 30)
    check("C18 平台历史分页契约键", set(result.keys()) == {"cid", "page", "size", "total", "has_more", "messages"}, str(result.keys()))
    check("C19 历史两条（user+bot）", [m["role"] for m in result["messages"]] == ["user", "assistant"], str(result["messages"]))
    bot_msg = result["messages"][1]
    check("C20 bot 文本/reasoning/usage", bot_msg["text"] == "这是一张图" and bot_msg["reasoning"] == {"content": "想了想"} and bot_msg["usage"] == {"output": 5, "total": 10}, str(bot_msg))
    check("C20-2 bot segments 元数据透传（≥2 段，正文拼接不变）", bot_msg.get("segments") == ["这是一张图", "附加段"], str(bot_msg.get("segments")))
    check("C20-1 bot stats 映射（常驻统计栏恢复源）", bot_msg.get("stats") == {"cache_rate": 0.2, "context_tokens": 0, "max_context_tokens": None, "input_cached": 2, "input_other": 3, "output": 5}, str(bot_msg.get("stats")))
    check("C21 bot tools 映射", bot_msg["tools"][0]["name"] == "get_weather" and bot_msg["tools"][0]["result"] == "晴", str(bot_msg.get("tools")))
    user_msg = result["messages"][0]
    check("C22 user 附件索引反查", [a["file_id"] for a in user_msg.get("attachments") or []] == ["f_img1"], str(user_msg.get("attachments")))
    check("C23 消息 id 平台行号同源", bot_msg["id"].startswith("m_") and user_msg["id"].startswith("m_"))

    # 分页语义：page 1 最新、页内旧->新、has_more 配 count（补 3 行凑 5 行）
    for i in range(3):
        await hm.insert(
            platform_id="webchat", user_id=cid1,
            content={"type": "user", "message": [{"type": "plain", "text": f"u{i + 3}"}]},
            sender_id="astrbot_plugin_webui", sender_name="astrbot_plugin_webui", turn_id="cp1",
        )
    p1 = await conversation_service.page_history(context, sandbox, cid1, 1, 2)
    check("C-P1 page=1 最新两条（页内旧->新）", [m["text"] for m in p1["messages"]] == ["u4", "u5"], str([m["text"] for m in p1["messages"]]))
    check("C-P2 has_more 用 count", p1["total"] == 5 and p1["has_more"] is True)
    p2 = await conversation_service.page_history(context, sandbox, cid1, 2, 2)
    check("C-P3 page=2 中段（bot 在前）", [m["text"] for m in p2["messages"]] == ["这是一张图", "u3"], str([m["text"] for m in p2["messages"]]))
    p3 = await conversation_service.page_history(context, sandbox, cid1, 3, 2)
    check("C-P4 末页最早一条 + has_more=False", [m["text"] for m in p3["messages"]] == ["看看图"] and p3["has_more"] is False)

    # legacy 分支：无 platform_session + 有归档 -> legacy:true
    legacy_cid = uuid.uuid4().hex
    _write_archive(sandbox, legacy_cid, [{"id": "m_l", "role": "user", "text": "旧消息"}])
    legacy_result = await conversation_service.page_history(context, sandbox, legacy_cid, 1, 30)
    check("C24 legacy 响应附 legacy:true", legacy_result.get("legacy") is True and legacy_result["messages"][0].get("legacy") is True, str(legacy_result))
    try:
        await conversation_service.page_history(context, sandbox, uuid.uuid4().hex, 1, 30)
        check("C25 无宿主无归档 404", False)
    except conversation_service.ConversationNotFoundError:
        check("C25 无宿主无归档 404", True)

    # 删除：宿主级联（platform_session 存在）
    cid2 = older["cid"]
    await conversation_service.delete_conversation(context, cid2, sandbox)
    check("C26 级联 delete_conversations_by_user_id", umo_of(cid2) in cm.deleted_by_user)
    check("C27 级联 delete_platform_session", cid2 in db.deleted_sessions)
    check("C28 级联平台历史删（offset_sec=99999999）", any(d["offset_sec"] == 99999999 and d["user_id"] == cid2 for d in hm.deleted_offsets), str(hm.deleted_offsets))

    # 删除：legacy 分支（无 platform_session）只删归档文件，不触宿主
    host_deletes_before = len(cm.deleted_by_user)
    await conversation_service.delete_conversation(context, legacy_cid, sandbox)
    check("C29 legacy 删归档文件", not (sandbox / "ui_history" / f"{legacy_cid}.json").exists())
    check("C30 legacy 不触宿主", len(cm.deleted_by_user) == host_deletes_before and legacy_cid not in db.deleted_sessions)

    # 新建 cid 形状与碰撞纪律（cid = 固定 4 位小写 hex，空间 65536）：碰撞重试 /
    # 耗尽异常（路由映射见 E12b）/ 查询降级接受候选 / 并发窗口封死 / 存量 32 位
    # cid 与 legacy 归档兼容。_RESERVED_CIDS 为模块级进程内登记，先清空隔离固
    # 定候选，不受早前随机测试登记影响。
    conversation_service._RESERVED_CIDS.clear()

    # 碰撞重试：宿主 platform_session 占用 -> 换候选重建
    occupied = await db.create_platform_session(
        creator="astrbot_plugin_webui", platform_id="webchat", session_id="00ff", is_group=0
    )
    orig_seed = conversation_service.new_cid_seed
    candidates = iter(["00ff", "0abc"])
    conversation_service.new_cid_seed = lambda: next(candidates)
    try:
        retry1 = await conversation_service.create_conversation(context, None, None, data_dir=sandbox)
    finally:
        conversation_service.new_cid_seed = orig_seed
    check("C31 碰撞重试换候选（platform_session 占用）", retry1["cid"] == "0abc" and re.fullmatch(r"[0-9a-f]{4}", retry1["cid"]) is not None, str(retry1))
    check("C31b 被占会话未被覆盖", db.platform_sessions["00ff"] is occupied and db.platform_sessions["0abc"].creator == "astrbot_plugin_webui")

    # 碰撞重试：legacy 归档占用 -> 换候选重建（归档文件不动）
    _write_archive(sandbox, "1ab2", [{"id": "m_x", "role": "user", "text": "归档占用"}])
    candidates = iter(["1ab2", "2ab2"])
    conversation_service.new_cid_seed = lambda: next(candidates)
    try:
        retry2 = await conversation_service.create_conversation(context, None, None, data_dir=sandbox)
    finally:
        conversation_service.new_cid_seed = orig_seed
    check("C32 碰撞重试换候选（legacy 归档占用）", retry2["cid"] == "2ab2" and (sandbox / "ui_history" / "1ab2.json").exists())

    # 连续碰撞耗尽 -> CidGenerationError（语义明确；不落库、登记不泄漏）
    dead_session = await db.create_platform_session(
        creator="astrbot_plugin_webui", platform_id="webchat", session_id="dead", is_group=0
    )
    conversation_service.new_cid_seed = lambda: "dead"
    try:
        await conversation_service.create_conversation(context, None, None, data_dir=sandbox)
        check("C33 碰撞耗尽抛 CidGenerationError", False)
    except conversation_service.CidGenerationError as exc:
        check("C33 碰撞耗尽抛 CidGenerationError", "占用" in str(exc) and "耗尽" in str(exc), str(exc))
    finally:
        conversation_service.new_cid_seed = orig_seed
    check("C33b 耗尽路径不落库不泄漏登记", db.platform_sessions["dead"] is dead_session and "dead" not in conversation_service._RESERVED_CIDS)

    # 占用查询降级（桩/宿主异常）-> 保持旧行为接受候选，不炸新建
    orig_get_session = pipeline_bridge.get_platform_session

    async def _session_boom(_context, _cid):
        raise RuntimeError("占用查询桩降级")

    pipeline_bridge.get_platform_session = _session_boom
    conversation_service.new_cid_seed = lambda: "feed"
    try:
        degraded = await conversation_service.create_conversation(context, None, None, data_dir=sandbox)
    finally:
        pipeline_bridge.get_platform_session = orig_get_session
        conversation_service.new_cid_seed = orig_seed
    check("C34 查询降级接受候选不炸新建", degraded["cid"] == "feed" and degraded["cid"] in db.platform_sessions)

    # 同进程并发两新建请求不同 cid（候选登记先于任何 await，封死检查-创建窗口；
    # 候选消耗顺序确定：协程 1 拿 "beef"，协程 2 撞登记后重试拿 "face"）
    candidates = iter(["beef", "beef", "face"])
    conversation_service.new_cid_seed = lambda: next(candidates)
    try:
        c1, c2 = await asyncio.gather(
            conversation_service.create_conversation(context, None, None, data_dir=sandbox),
            conversation_service.create_conversation(context, None, None, data_dir=sandbox),
        )
    finally:
        conversation_service.new_cid_seed = orig_seed
    check("C35 并发新建候选不同（窗口封死）", {c1["cid"], c2["cid"]} == {"beef", "face"} and c1["cid"] != c2["cid"], f"{c1['cid']}/{c2['cid']}")

    # 存量兼容：32 位 uuid4hex cid（v0.5.x 及以前新建）在打开/改题/历史/列表/
    # 发送/删除各环节照常可用（不做迁移改名）
    old_cid = uuid.uuid4().hex
    await db.create_platform_session(creator="astrbot_plugin_webui", platform_id="webchat", session_id=old_cid, is_group=0)
    cm.seed(old_cid, persona_id="p1")
    cm.session_conversations[umo_of(old_cid)] = old_cid  # 桩 new_conversation 的自动设当前语义
    await hm.insert(
        platform_id="webchat", user_id=old_cid,
        content={"type": "user", "message": [{"type": "plain", "text": "存量消息"}]},
        sender_id="astrbot_plugin_webui", sender_name="astrbot_plugin_webui", turn_id="cp_old",
    )
    old_conv = await conversation_service.get_conversation(context, old_cid)
    check("C36 存量 32 位 cid 打开", old_conv is not None and old_conv.persona_id == "p1")
    await conversation_service.rename_conversation(context, old_cid, "存量改名")
    old_conv = await conversation_service.get_conversation(context, old_cid)
    check("C36b 存量改题", old_conv is not None and old_conv.title == "存量改名")
    old_hist = await conversation_service.page_history(context, sandbox, old_cid, 1, 30)
    check("C36c 存量历史（宿主分支非 legacy）", old_hist["total"] == 1 and old_hist["messages"][0]["text"] == "存量消息" and old_hist.get("legacy") is None)
    check("C36d 存量出现在列表", old_cid in [i["cid"] for i in await conversation_service.list_conversations(context, sandbox)])
    chat_service._GENERATIONS.clear()
    gen_old = await chat_service.start_generation(plugin, old_cid, "存量发送")
    check("C36e 存量 32 位 cid 可发送（single-flight 登记）", chat_service.active_generation_id(old_cid) == gen_old)
    await wait_for(lambda: gen_old in _stub_queue_mgr().back_queues)
    await feed_frames(gen_old, [{"type": "end", "data": "", "streaming": False, "message_id": gen_old}])
    await asyncio.wait_for(chat_service._GENERATIONS[gen_old]["task"], timeout=5)
    chat_service._GENERATIONS.clear()
    host_deletes_old = len(cm.deleted_by_user)
    await conversation_service.delete_conversation(context, old_cid, sandbox)
    check("C36f 存量级联删除", old_cid in db.deleted_sessions and umo_of(old_cid) in cm.deleted_by_user and len(cm.deleted_by_user) == host_deletes_old + 1)

    # legacy 归档路径（v0.1.x 只读）列表项与历史读取照常（历史/删除分支已在 C24/C29）
    legacy2 = uuid.uuid4().hex
    _write_archive(sandbox, legacy2, [{"id": "m_l2", "role": "user", "text": "归档消息"}])
    legacy_item = next(i for i in await conversation_service.list_conversations(context, sandbox) if i["cid"] == legacy2)
    check("C37 legacy 归档列表项照常", legacy_item["legacy"] is True and legacy_item["busy"] is False and legacy_item["title"] == "归档消息")
    legacy_hist = await conversation_service.page_history(context, sandbox, legacy2, 1, 30)
    check("C37b legacy 归档历史照常", legacy_hist.get("legacy") is True and legacy_hist["messages"][0]["text"] == "归档消息")


# ---------------------------------------------------------------------------
# N. 会话摘要 last_excerpt 与阅读游标 last_read_at（social-ui-spec §6）
# ---------------------------------------------------------------------------


async def _test_conversation_index() -> None:
    print("== N. 会话摘要 last_excerpt 与阅读游标 last_read_at（social-ui-spec §6） ==")
    # 纯函数：空白折叠 + 80 字截断
    check("N1 摘要折叠连续空白", uistore.normalize_excerpt("  hello \n\t world  \r\n") == "hello world")
    long_text = "字" * 120
    check(
        "N2 摘要前 80 字截断",
        uistore.normalize_excerpt(long_text) == "字" * 80 and uistore.EXCERPT_MAX_LEN == 80,
    )
    check("N3 摘要空输入为空串", uistore.normalize_excerpt(None) == "" and uistore.normalize_excerpt("   \n ") == "")
    check("N3b 摘要混合空白后截断到 80", len(uistore.normalize_excerpt("ab cd\n" * 50)) == 80)

    sandbox = fresh_sandbox()
    chat_service._GENERATIONS.clear()
    plugin = make_plugin(sandbox)
    context = plugin.context
    hm = context.message_history_manager

    cid_a = (await conversation_service.create_conversation(context, None, None, data_dir=sandbox))["cid"]
    cid_b = (await conversation_service.create_conversation(context, None, None, data_dir=sandbox))["cid"]

    # 无历史：last_excerpt="" 且不误建索引；last_read_at 回退 updated_at（无未读基线）
    items = await conversation_service.list_conversations(context, sandbox)
    fresh_item = next(i for i in items if i["cid"] == cid_a)
    check("N4 无历史摘要为空串", fresh_item["last_excerpt"] == "")
    check(
        "N5 无游标回退 updated_at 无未读基线",
        fresh_item["last_read_at"] == fresh_item["updated_at"] and fresh_item["last_read_at"] != "",
        str(fresh_item),
    )
    check("N6 无摘要刷新不写索引文件", not uistore.conversation_index_file(sandbox).exists())
    check("N6b 无历史 refresh 返回空串不报错", await conversation_service.refresh_conversation_excerpt(context, sandbox, cid_a) == "")

    # 有历史：摘要取最后一条可见文本（bot），空白折叠 + 80 字截断
    await hm.insert(
        platform_id="webchat", user_id=cid_a,
        content={"type": "user", "message": [{"type": "plain", "text": "第一条用户消息"}]},
        sender_id="astrbot_plugin_webui", sender_name="astrbot_plugin_webui", turn_id="tn1",
    )
    long_bot = "  第一行\n\n第二行   很长 " + "甲" * 100
    await hm.insert(
        platform_id="webchat", user_id=cid_a,
        content={"type": "bot", "message": [{"type": "plain", "text": long_bot}]},
        sender_id="bot", sender_name="bot", turn_id="tn1",
    )
    expected_excerpt = uistore.normalize_excerpt(long_bot)
    refreshed = await conversation_service.refresh_conversation_excerpt(context, sandbox, cid_a)
    check(
        "N7 摘要取最后一条 bot 文本（折叠+截断）",
        refreshed == expected_excerpt and refreshed.startswith("第一行 第二行 很长 ") and len(refreshed) == 80,
        refreshed,
    )
    entries = await uistore.load_conversation_index(sandbox)
    check(
        "N8 索引条目落盘（excerpt/message_at/read_at 字段齐）",
        entries[cid_a]["last_excerpt"] == expected_excerpt
        and bool(entries[cid_a].get("last_message_at"))
        and entries[cid_a].get("last_read_at") == "",
        str(entries.get(cid_a)),
    )

    # 纯附件（无 plain 文本）最后一条不清空既有摘要
    await hm.insert(
        platform_id="webchat", user_id=cid_a,
        content={"type": "bot", "message": [{"type": "image", "attachment_id": "att_x", "filename": "x.png"}]},
        sender_id="bot", sender_name="bot", turn_id="tn1",
    )
    check(
        "N9 纯附件消息不清空既有摘要",
        await conversation_service.refresh_conversation_excerpt(context, sandbox, cid_a) == expected_excerpt,
    )

    # fallback 文本（历史为空时用本轮用户输入兜底）
    cid_c = (await conversation_service.create_conversation(context, None, None, data_dir=sandbox))["cid"]
    fallback_excerpt = await conversation_service.refresh_conversation_excerpt(
        context, sandbox, cid_c, fallback_text="  兜底\n  文本  "
    )
    check("N10 无历史时 fallback 文本兜底摘要", fallback_excerpt == "兜底 文本", fallback_excerpt)

    # 列表接口：宿主项带 last_excerpt / last_read_at
    items = await conversation_service.list_conversations(context, sandbox)
    by_cid = {i["cid"]: i for i in items}
    check(
        "N11 列表项摘要来自索引/历史",
        by_cid[cid_a]["last_excerpt"] == expected_excerpt
        and by_cid[cid_c]["last_excerpt"] == "兜底 文本"
        and by_cid[cid_b]["last_excerpt"] == "",
        str({k: v.get("last_excerpt") for k, v in by_cid.items()}),
    )

    # 标记已读：更新游标并返回摘要项，不影响其他会话
    cursor = "2026-01-02T03:04:05+00:00"
    summary_a = await conversation_service.mark_conversation_read(context, sandbox, cid_a, read_at=cursor)
    check(
        "N12 标记已读返回更新后的会话摘要",
        summary_a["cid"] == cid_a
        and set(summary_a.keys()) == {"cid", "title", "persona_id", "updated_at", "last_excerpt", "last_read_at"}
        and summary_a["last_read_at"] == cursor
        and summary_a["last_excerpt"] == expected_excerpt,
        str(summary_a),
    )
    items = await conversation_service.list_conversations(context, sandbox)
    by_cid = {i["cid"]: i for i in items}
    check(
        "N13 标记已读游标生效且不影响其他会话",
        by_cid[cid_a]["last_read_at"] == cursor
        and by_cid[cid_b]["last_read_at"] == by_cid[cid_b]["updated_at"]
        and by_cid[cid_c]["last_read_at"] == by_cid[cid_c]["updated_at"],
        str({k: v.get("last_read_at") for k, v in by_cid.items()}),
    )
    # 摘要刷新不覆盖既有阅读游标
    await conversation_service.refresh_conversation_excerpt(context, sandbox, cid_a)
    entries = await uistore.load_conversation_index(sandbox)
    check(
        "N14 摘要刷新保留阅读游标",
        entries[cid_a]["last_read_at"] == cursor and entries[cid_a]["last_excerpt"] == expected_excerpt,
        str(entries.get(cid_a)),
    )

    # 旧索引兼容：缺 last_excerpt/last_read_at 的条目（或旧版本结构）不报错，默认无未读基线
    uistore.conversation_index_file(sandbox).write_text(
        json.dumps({"version": 1, "conversations": {cid_a: {}, cid_b: {"last_excerpt": "旧摘要"}}}),
        encoding="utf-8",
    )
    old_entries = await uistore.load_conversation_index(sandbox)
    check("N15 旧索引缺字段条目可读", old_entries.get(cid_a) == {} and old_entries.get(cid_b) == {"last_excerpt": "旧摘要"})
    items = await conversation_service.list_conversations(context, sandbox)
    by_cid = {i["cid"]: i for i in items}
    check(
        "N16 旧索引兼容默认（摘要从历史对账/游标回退 updated_at）",
        by_cid[cid_a]["last_excerpt"] == expected_excerpt
        and by_cid[cid_a]["last_read_at"] == by_cid[cid_a]["updated_at"]
        and by_cid[cid_b]["last_read_at"] == by_cid[cid_b]["updated_at"],
        str({k: (v.get("last_excerpt"), v.get("last_read_at")) for k, v in by_cid.items()}),
    )

    # 索引损坏：兜底空表不报错、不清盘
    index_path = uistore.conversation_index_file(sandbox)
    index_path.write_text("not-json{{{", encoding="utf-8")
    check("N17 损坏索引兜底空表", await uistore.load_conversation_index(sandbox) == {})
    check("N17b 损坏索引保留原文件", index_path.read_text(encoding="utf-8") == "not-json{{{")
    items = await conversation_service.list_conversations(context, sandbox)
    by_cid = {i["cid"]: i for i in items}
    check(
        "N18 损坏索引下列表照常（摘要由历史恢复）",
        by_cid[cid_a]["last_excerpt"] == expected_excerpt
        and bool(by_cid[cid_a]["last_read_at"]),
        str(by_cid[cid_a]),
    )
    await conversation_service.mark_conversation_read(context, sandbox, cid_a, read_at=cursor)
    check(
        "N18b 损坏索引后续写入自愈",
        (await uistore.load_conversation_index(sandbox)).get(cid_a, {}).get("last_read_at") == cursor,
    )

    # legacy 归档：摘要取归档最后一条可见文本，游标缺失回退归档 updated_at
    legacy_cid = uuid.uuid4().hex
    archive_updated = "2025-05-06T07:08:09+00:00"
    legacy_text = "  归档\n最后   一条  " + "乙" * 90
    _write_archive(
        sandbox, legacy_cid,
        [
            {"id": "m_l1", "role": "user", "text": "旧归档首条"},
            {"id": "m_l2", "role": "assistant", "text": legacy_text},
        ],
        updated_at=archive_updated,
    )
    legacy_item = next(
        i for i in await conversation_service.list_conversations(context, sandbox) if i["cid"] == legacy_cid
    )
    check(
        "N19 legacy 归档摘要与游标默认",
        legacy_item["last_excerpt"] == uistore.normalize_excerpt(legacy_text)
        and len(legacy_item["last_excerpt"]) == 80
        and legacy_item["last_read_at"] == archive_updated
        and legacy_item["legacy"] is True,
        str(legacy_item),
    )
    legacy_read = await conversation_service.mark_conversation_read(context, sandbox, legacy_cid, read_at=cursor)
    check(
        "N20 legacy 归档标记已读",
        legacy_read["last_read_at"] == cursor and legacy_read["legacy"] is True and legacy_read["busy"] is False,
        str(legacy_read),
    )

    # 未知会话标记已读 -> ConversationNotFoundError
    try:
        await conversation_service.mark_conversation_read(context, sandbox, uuid.uuid4().hex)
        check("N21 未知会话标记已读报错", False)
    except conversation_service.ConversationNotFoundError:
        check("N21 未知会话标记已读报错", True)

    # 删除会话级联清理索引条目（其他会话条目保留）
    await conversation_service.delete_conversation(context, cid_a, sandbox)
    entries = await uistore.load_conversation_index(sandbox)
    check(
        "N22 删除会话清理索引条目且保留其他条目",
        cid_a not in entries and legacy_cid in entries,
        str(list(entries)),
    )

    # ── 路由：POST conversations/<cid>/read + 生成终态摘要刷新 ──
    sandbox_r = fresh_sandbox()
    chat_service._GENERATIONS.clear()
    plugin_r = make_plugin(sandbox_r)
    context_r = plugin_r.context
    routes.register_routes(plugin_r)
    handlers = {
        (route, tuple(sorted(methods))): view
        for route, view, methods, _desc in plugin_r.context.routes
    }
    read_handler = handlers.get(("/astrbot_plugin_webui/conversations/<cid>/read", ("POST",)))
    check("N23 read 路由精确注册", callable(read_handler))
    stub_request.set_json(None)

    # 端到端：send -> 注入 -> 排水 -> done 后摘要更新为 bot 回复
    info_r = await conversation_service.create_conversation(context_r, None, None, data_dir=sandbox_r)
    cid_r = info_r["cid"]
    gen_r = await chat_service.start_generation(plugin_r, cid_r, "用户这轮问题")
    await feed_frames(gen_r, _std_frames(gen_r))
    entry_r = chat_service._GENERATIONS[gen_r]
    done_ok = await wait_for(
        lambda: entry_r["task"].done() and any(e["event"] == "done" for e in entry_r["buffer"]),
        timeout=10,
    )
    check("N24 生成终态完成", done_ok)
    entries_r = await uistore.load_conversation_index(sandbox_r)
    check(
        "N25 生成终态后更新 last_excerpt",
        entries_r.get(cid_r, {}).get("last_excerpt") == "今天晴",
        str(entries_r),
    )
    chat_service._GENERATIONS.clear()

    # 路由：标记已读返回更新后的会话摘要（含 busy/gen_id）
    resp = await read_handler(cid=cid_r)
    data = resp["data"]
    check(
        "N26 POST read 200 返回 {ok, conversation}",
        resp["status"] == 200 and data["ok"] is True
        and set(data["conversation"].keys()) == {
            "cid", "title", "persona_id", "updated_at",
            "last_excerpt", "last_read_at", "busy", "gen_id",
        }
        and data["conversation"]["cid"] == cid_r
        and data["conversation"]["last_excerpt"] == "今天晴"
        and data["conversation"]["busy"] is False
        and data["conversation"]["gen_id"] is None
        and bool(data["conversation"]["last_read_at"]),
        str(data),
    )
    cursor_r = "2026-02-03T04:05:06+00:00"
    stub_request.set_json({"read_at": cursor_r})
    resp = await read_handler(cid=cid_r)
    check(
        "N27 POST read 可选 read_at 游标",
        resp["status"] == 200 and resp["data"]["conversation"]["last_read_at"] == cursor_r,
        str(resp),
    )
    # 列表接口同步反映新游标（另一会话未被改动）
    info_r2 = await conversation_service.create_conversation(context_r, None, None, data_dir=sandbox_r)
    list_resp = await handlers[("/astrbot_plugin_webui/conversations", ("GET",))]()
    list_items = {i["cid"]: i for i in list_resp["data"]["conversations"]}
    check(
        "N28 列表项含 last_excerpt/last_read_at 且游标按会话隔离",
        set(list_items[cid_r].keys()) == {
            "cid", "title", "persona_id", "updated_at",
            "last_excerpt", "last_read_at", "busy", "gen_id",
        }
        and list_items[cid_r]["last_read_at"] == cursor_r
        and list_items[info_r2["cid"]]["last_read_at"] == list_items[info_r2["cid"]]["updated_at"],
        str(list_items.get(cid_r)),
    )

    # 路由校验：未知 cid -> 404；非法 cid/非法 read_at -> 400 契约错误包
    stub_request.set_json(None)
    resp = await read_handler(cid=uuid.uuid4().hex)
    check(
        "N29 POST read 未知 cid 404",
        resp["status"] == 404 and resp["data"]["error"] == "not_found"
        and set(resp["data"].keys()) == {"code", "error", "message"},
        str(resp),
    )
    resp = await read_handler(cid="   ")
    check("N30 POST read 空白 cid 400", resp["status"] == 400 and resp["data"]["error"] == "invalid_request", str(resp))
    resp = await read_handler(cid="../x")
    check("N31 POST read 含路径分隔符 cid 400", resp["status"] == 400 and resp["data"]["error"] == "invalid_request", str(resp))
    stub_request.set_json({"read_at": 123})
    resp = await read_handler(cid=cid_r)
    check("N32 POST read 非字符串 read_at 400", resp["status"] == 400 and resp["data"]["error"] == "invalid_request", str(resp))
    stub_request.set_json({"read_at": "not-a-time"})
    resp = await read_handler(cid=cid_r)
    check("N33 POST read 非法 ISO read_at 400", resp["status"] == 400 and resp["data"]["error"] == "invalid_request", str(resp))
    stub_request.set_json(["bad-body"])
    resp = await read_handler(cid=cid_r)
    check("N34 POST read 非对象请求体 400", resp["status"] == 400 and resp["data"]["error"] == "invalid_request", str(resp))
    stub_request.set_json(None)

    # standalone 鉴权先行：/api/* 任意路径（含 read 端点）无 token 一律 401
    class _FakeAioWeb:
        @staticmethod
        def json_response(data, status=200):
            return {"status": status, "data": data}

    fake_req = SimpleNamespace(
        match_info={"endpoint": f"conversations/{cid_r}/read"},
        method="POST",
        headers={},
        query={},
    )
    resp = await standalone._handle_api(fake_req, plugin_r, _FakeAioWeb())
    check(
        "N35 standalone 无 token 访问 read 端点 401",
        resp["status"] == 401 and resp["data"]["error"] == "unauthorized",
        str(resp),
    )


# ---------------------------------------------------------------------------
# V. 会话活动时刻持久化（评审修复：宿主 updated_at 不随消息更新 → 索引活动时刻
#    并入 updated_at，刷新/新标签重开后未读派生与列表排序仍正确）
# ---------------------------------------------------------------------------


async def _test_unread_activity_persistence() -> None:
    print("== V. 会话活动时刻持久化（刷新后未读派生 / 列表排序 / watch 主动消息） ==")
    chat_service._GENERATIONS.clear()
    watch_service._LIVE_STREAMS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    context = plugin.context
    db = context.db
    mgr = _stub_queue_mgr()

    cid_a = (await conversation_service.create_conversation(context, None, None, data_dir=sandbox))["cid"]
    cid_b = (await conversation_service.create_conversation(context, None, None, data_dir=sandbox))["cid"]
    # 宿主 platform_sessions.updated_at 仅在建会话/改题时刷新：这里设成较旧时间
    old_a = datetime.now(timezone.utc) - timedelta(hours=2)
    old_b = datetime.now(timezone.utc) - timedelta(hours=3)
    db.platform_sessions[cid_a].updated_at = old_a
    db.platform_sessions[cid_b].updated_at = old_b

    cursor_prev = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
    await conversation_service.mark_conversation_read(context, sandbox, cid_a, read_at=cursor_prev)
    before_items = {i["cid"]: i for i in await conversation_service.list_conversations(context, sandbox)}
    check(
        "V1 活动前 updated_at 为宿主旧值（游标不早于它，无不实未读）",
        before_items[cid_a]["updated_at"] == old_a.isoformat()
        and before_items[cid_a]["last_read_at"] == cursor_prev
        and datetime.fromisoformat(before_items[cid_a]["last_read_at"])
        >= datetime.fromisoformat(before_items[cid_a]["updated_at"]),
        str(before_items[cid_a]),
    )

    # watch 主动消息：消费循环产出事件并写会话索引活动时刻（摘要 + last_message_at）
    request_id, queue = pipeline_bridge.create_passive_watch(cid_a)
    events: list[tuple[str, dict]] = []
    consumer = asyncio.create_task(
        watch_service.consume_watch_queue(
            context, cid_a, request_id, queue,
            lambda event, data: events.append((event, data)),
            data_dir=sandbox,
        )
    )
    await mgr.put_back_queue(request_id, {"type": "plain", "data": "主动消息甲", "streaming": True, "chain_type": None, "message_id": request_id})
    await mgr.put_back_queue(request_id, {"type": "complete", "data": "", "streaming": True, "chain_type": None, "message_id": request_id})
    check("V2 watch 主动消息产 watch_message 事件", await wait_for(lambda: len(events) == 1, timeout=2), str(events))
    idx_a: dict = {}
    for _ in range(100):
        entries = await uistore.load_conversation_index(sandbox)
        idx_a = entries.get(cid_a, {})
        if idx_a.get("last_message_at"):
            break
        await asyncio.sleep(0.01)
    consumer.cancel()
    try:
        await consumer
    except asyncio.CancelledError:
        pass
    check(
        "V3 watch 主动消息写索引摘要与活动时刻",
        idx_a.get("last_excerpt") == "主动消息甲" and bool(idx_a.get("last_message_at")),
        str(idx_a),
    )
    check(
        "V4 宿主 platform_sessions.updated_at 不随消息变化（必须并入索引活动时刻）",
        db.platform_sessions[cid_a].updated_at == old_a,
        str(db.platform_sessions[cid_a].updated_at),
    )
    items = await conversation_service.list_conversations(context, sandbox)
    cids_order = [i["cid"] for i in items]
    by_cid = {i["cid"]: i for i in items}
    item_a = by_cid[cid_a]
    check(
        "V5 列表 updated_at 并入索引 last_message_at",
        item_a["updated_at"] == idx_a["last_message_at"]
        and item_a["updated_at"] != old_a.isoformat(),
        str(item_a),
    )
    check(
        "V6 有新活动的会话排到最前",
        cids_order.index(cid_a) < cids_order.index(cid_b),
        str(cids_order),
    )
    check(
        "V7 刷新后未读可派生（阅读游标早于 updated_at）",
        item_a["last_read_at"] == cursor_prev
        and datetime.fromisoformat(item_a["last_read_at"])
        < datetime.fromisoformat(item_a["updated_at"]),
        str(item_a),
    )

    # 生成终态：首次生成写活动时刻；重复同一回复（摘要未变）仍推进 last_message_at
    gen_b1 = await chat_service.start_generation(plugin, cid_b, "第一问")
    await feed_frames(gen_b1, [
        {"type": "plain", "data": "今天晴", "streaming": True, "chain_type": None, "message_id": gen_b1},
        {"type": "end", "data": "", "streaming": False, "message_id": gen_b1},
    ])
    entry_b1 = chat_service._GENERATIONS[gen_b1]
    check("V8 首次生成完成后任务收尾", await wait_for(lambda: entry_b1["task"].done(), timeout=10))
    entries = await uistore.load_conversation_index(sandbox)
    first_stamp = str(entries.get(cid_b, {}).get("last_message_at") or "")
    check(
        "V9 生成终态写索引摘要与活动时刻",
        bool(first_stamp) and entries[cid_b].get("last_excerpt") == "今天晴",
        str(entries.get(cid_b)),
    )
    cursor_b = uistore.now_iso()
    await conversation_service.mark_conversation_read(context, sandbox, cid_b, read_at=cursor_b)

    gen_b2 = await chat_service.start_generation(plugin, cid_b, "再问一次")
    await feed_frames(gen_b2, [
        {"type": "plain", "data": "今天晴", "streaming": True, "chain_type": None, "message_id": gen_b2},
        {"type": "end", "data": "", "streaming": False, "message_id": gen_b2},
    ])
    entry_b2 = chat_service._GENERATIONS[gen_b2]
    check("V10 重复回复生成完成后任务收尾", await wait_for(lambda: entry_b2["task"].done(), timeout=10))
    entries = await uistore.load_conversation_index(sandbox)
    second_stamp = str(entries.get(cid_b, {}).get("last_message_at") or "")
    check(
        "V11 摘要未变（重复回复）仍推进 last_message_at",
        bool(second_stamp)
        and datetime.fromisoformat(second_stamp) > datetime.fromisoformat(first_stamp)
        and entries[cid_b].get("last_excerpt") == "今天晴",
        str((first_stamp, second_stamp)),
    )
    items = await conversation_service.list_conversations(context, sandbox)
    item_b = next(i for i in items if i["cid"] == cid_b)
    check(
        "V12 生成终态后 updated_at=索引活动时刻且游标早于活动（刷新派生未读）",
        item_b["updated_at"] == second_stamp
        and item_b["last_read_at"] == cursor_b
        and datetime.fromisoformat(item_b["last_read_at"])
        < datetime.fromisoformat(item_b["updated_at"]),
        str(item_b),
    )
    check(
        "V13 生成终态同样不改宿主 platform_sessions.updated_at",
        db.platform_sessions[cid_b].updated_at == old_b,
        str(db.platform_sessions[cid_b].updated_at),
    )
    chat_service._GENERATIONS.clear()


# ---------------------------------------------------------------------------
# V2. standalone 路由表一致性（评审修复：新增 read 端点漏入 _API_ROUTES）
# ---------------------------------------------------------------------------


async def _test_standalone_route_parity() -> None:
    print("== V2. standalone 路由表与 routes.register_routes 一致性（read 端点回归） ==")
    chat_service._GENERATIONS.clear()
    standalone._TOKENS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    routes.register_routes(plugin)

    registered: dict[tuple[str, str], str] = {}
    for route, view, methods, _desc in plugin.context.routes:
        suffix = route.removeprefix("/astrbot_plugin_webui/")
        for method in methods:
            registered[(method, suffix)] = str(getattr(view, "__name__", "")).removeprefix("webui_")

    mismatches = []
    for (method, suffix), handler_name in registered.items():
        if suffix == "upload":
            continue  # upload 走独立 multipart 分支，不在 _API_ROUTES 表
        sample = re.sub(r"<[^/]+>", "sample", suffix)
        matched = [name for m, pat, name in standalone._API_ROUTES if m == method and re.fullmatch(pat, sample)]
        if matched != [handler_name]:
            mismatches.append((method, suffix, matched, handler_name))
    check(
        "V2-1 standalone _API_ROUTES 覆盖全部注册端点且 handler 对应",
        not mismatches,
        str(mismatches),
    )
    extra = []
    for method, pattern, name in standalone._API_ROUTES:
        matched = [
            handler for (m, suffix), handler in registered.items()
            if m == method and re.fullmatch(pattern, re.sub(r"<[^/]+>", "sample", suffix))
        ]
        if matched != [name]:
            extra.append((method, pattern, name, matched))
    check("V2-2 _API_ROUTES 无多余/失配条目", not extra, str(extra))

    cid = (await conversation_service.create_conversation(plugin.context, None, None, data_dir=sandbox))["cid"]

    class _FakeAioWeb:
        @staticmethod
        def json_response(data, status=200):
            return {"status": status, "data": data}

        @staticmethod
        def Response(body=b"", status=200, content_type="application/json"):
            return {"status": status, "body": body, "content_type": content_type}

    class _FakeAioRequest:
        def __init__(self, endpoint, headers=None, query=None):
            self.match_info = {"endpoint": endpoint}
            self.method = "POST"
            self.headers = headers or {}
            self.query = query or {}
            self.rel_url = f"/api/{endpoint}"
            self.cookies = {}
            self.client = SimpleNamespace(host="127.0.0.1")

    token = standalone._issue_token()
    cursor = "2026-04-05T06:07:08+00:00"
    stub_request.set_json({"read_at": cursor})
    resp = await standalone._handle_api(
        _FakeAioRequest(
            f"conversations/{cid}/read",
            headers={"Authorization": f"Bearer {token}"},
        ),
        plugin,
        _FakeAioWeb(),
    )
    stub_request.set_json(None)
    check("V2-3 standalone 鉴权后 POST read 分发返回 200（不再 404）", resp.get("status") == 200, str(resp))
    entries = await uistore.load_conversation_index(sandbox)
    check(
        "V2-4 standalone read 更新阅读游标落盘",
        entries.get(cid, {}).get("last_read_at") == cursor,
        str(entries),
    )
    standalone._TOKENS.discard(token)


# ---------------------------------------------------------------------------
# V3. 列表对账不伪造会话活动时刻（评审修复：索引缺失/损坏时不把老会话刷成 now）
# ---------------------------------------------------------------------------


async def _test_list_reconcile_no_activity() -> None:
    print("== V3. 列表对账不伪造活动时刻（索引缺失保宿主排序 / 已读不误标 / 滞后历史不回退） ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    context = plugin.context
    db = context.db
    hm = context.message_history_manager

    cid_a = (await conversation_service.create_conversation(context, None, None, data_dir=sandbox))["cid"]
    cid_b = (await conversation_service.create_conversation(context, None, None, data_dir=sandbox))["cid"]
    old_a = datetime.now(timezone.utc) - timedelta(hours=1)
    old_b = datetime.now(timezone.utc) - timedelta(hours=3)
    db.platform_sessions[cid_a].updated_at = old_a
    db.platform_sessions[cid_b].updated_at = old_b
    await hm.insert(
        platform_id="webchat", user_id=cid_a,
        content={"type": "user", "message": [{"type": "plain", "text": "甲的历史"}]},
        sender_id="astrbot_plugin_webui", sender_name="astrbot_plugin_webui", turn_id="t1",
    )
    await hm.insert(
        platform_id="webchat", user_id=cid_b,
        content={"type": "bot", "message": [{"type": "plain", "text": "乙的历史"}]},
        sender_id="bot", sender_name="bot", turn_id="t1",
    )
    check("V3-1 索引文件初始不存在（升级/索引丢失场景）", not uistore.conversation_index_file(sandbox).exists())
    items = await conversation_service.list_conversations(context, sandbox)
    order = [i["cid"] for i in items]
    by_cid = {i["cid"]: i for i in items}
    check(
        "V3-2 索引缺失时保持宿主 updated_at 排序（A 在 B 前）",
        order.index(cid_a) < order.index(cid_b),
        str(order),
    )
    check(
        "V3-3 列表对账不改写 updated_at（不伪造为 now）",
        by_cid[cid_a]["updated_at"] == old_a.isoformat()
        and by_cid[cid_b]["updated_at"] == old_b.isoformat(),
        str({k: v["updated_at"] for k, v in by_cid.items()}),
    )
    entries = await uistore.load_conversation_index(sandbox)
    check(
        "V3-4 列表对账只补摘要、不写 last_message_at",
        entries.get(cid_a, {}).get("last_excerpt") == "甲的历史"
        and entries.get(cid_b, {}).get("last_excerpt") == "乙的历史"
        and "last_message_at" not in entries.get(cid_a, {})
        and "last_message_at" not in entries.get(cid_b, {}),
        str(entries),
    )
    read_at = uistore.now_iso()
    summary_b = await conversation_service.mark_conversation_read(context, sandbox, cid_b, read_at=read_at)
    check(
        "V3-5 索引缺失时标记已读：last_read_at 不被伪造的 updated_at 超过",
        summary_b["last_read_at"] == read_at
        and datetime.fromisoformat(summary_b["updated_at"]) <= datetime.fromisoformat(read_at),
        str(summary_b),
    )

    # 宿主落库滞后于 watch 记录：历史行时间早于索引活动时刻，不用旧行覆盖已存摘要
    cid_c = (await conversation_service.create_conversation(context, None, None, data_dir=sandbox))["cid"]
    await hm.insert(
        platform_id="webchat", user_id=cid_c,
        content={"type": "bot", "message": [{"type": "plain", "text": "旧历史文本"}]},
        sender_id="bot", sender_name="bot", turn_id="t2",
    )
    for row in hm.rows:
        if row.user_id == cid_c:
            row.created_at = datetime.now(timezone.utc) - timedelta(minutes=30)
    watch_ts = uistore.now_iso()
    await uistore.update_conversation_excerpt(sandbox, cid_c, "主动消息新摘要", ts=watch_ts)
    items = await conversation_service.list_conversations(context, sandbox)
    item_c = next(i for i in items if i["cid"] == cid_c)
    entries = await uistore.load_conversation_index(sandbox)
    check(
        "V3-6 历史落库滞后时列表对账不回退已存摘要与活动时刻",
        item_c["last_excerpt"] == "主动消息新摘要"
        and entries[cid_c]["last_excerpt"] == "主动消息新摘要"
        and entries[cid_c]["last_message_at"] == watch_ts
        and item_c["updated_at"] == watch_ts,
        str((item_c, entries.get(cid_c))),
    )
    # 历史落库追平后：补写新摘要但仍不伪造活动时刻
    await hm.insert(
        platform_id="webchat", user_id=cid_c,
        content={"type": "bot", "message": [{"type": "plain", "text": "落库追平的新文本"}]},
        sender_id="bot", sender_name="bot", turn_id="t3",
    )
    items = await conversation_service.list_conversations(context, sandbox)
    item_c2 = next(i for i in items if i["cid"] == cid_c)
    entries = await uistore.load_conversation_index(sandbox)
    check(
        "V3-7 历史追平后摘要更新但活动时刻仍为真实事件时间",
        item_c2["last_excerpt"] == "落库追平的新文本"
        and entries[cid_c]["last_excerpt"] == "落库追平的新文本"
        and entries[cid_c]["last_message_at"] == watch_ts
        and item_c2["updated_at"] == watch_ts,
        str((item_c2, entries.get(cid_c))),
    )


def umo_of(cid: str) -> str:
    """测试辅助：cid -> 插件命名空间 umo。"""
    return pipeline_bridge.build_umo(cid)


# ---------------------------------------------------------------------------
# D. chat_service.py 生成内核（v0.2）：注入-排水 / 翻译表 / stop / 超时 / 队列纪律
# （脚本化载荷序列驱动桩 back_queue；宿主管道行为以 webchat_event.py 实源为准）
# ---------------------------------------------------------------------------


def _std_frames(gen_id: str) -> list[dict]:
    """标准脚本化载荷：翻译表逐型 + 坏载荷防御 + 冗余帧（D1/E36 复用）。

    期望 SSE 事件序列：reasoning_delta / text_delta / tool_call / tool_result /
    text_delta / done（坏 JSON tool_call、非 dict 载荷、message_id 不匹配、
    run_started、complete 均不产事件）。
    """
    return [
        {"type": "run_started", "data": {"run_id": gen_id}, "streaming": False, "message_id": gen_id},
        {"type": "plain", "data": "思考中", "streaming": True, "chain_type": "reasoning", "message_id": gen_id},
        {"type": "plain", "data": "今天", "streaming": True, "chain_type": None, "message_id": gen_id},
        # 坏载荷防御：坏 JSON tool_call / 非 dict 载荷 / message_id 不匹配 —— 不炸流、不产无意义事件
        {"type": "plain", "data": "{not-json", "streaming": True, "chain_type": "tool_call", "message_id": gen_id},
        "garbage-payload",
        {"type": "plain", "data": "忽略", "streaming": True, "chain_type": None, "message_id": "other-gen"},
        {"type": "plain", "data": json.dumps({"id": "c1", "name": "get_weather", "args": {"city": "北京"}, "ts": 1.0}), "streaming": True, "chain_type": "tool_call", "message_id": gen_id},
        {"type": "plain", "data": json.dumps({"id": "c1", "ts": 2.0, "result": "晴 26℃"}), "streaming": True, "chain_type": "tool_call_result", "message_id": gen_id},
        {"type": "plain", "data": "晴", "streaming": True, "chain_type": None, "message_id": gen_id},
        {"type": "plain", "data": json.dumps({"token_usage": {"input_other": 3, "input_cached": 2, "output": 5}, "current_context_tokens": 10}), "streaming": True, "chain_type": "agent_stats", "message_id": gen_id},
        {"type": "complete", "data": "今天晴", "reasoning": "思考中", "streaming": True, "message_id": gen_id},  # 冗余帧：正文/思考已由流式 plain 覆盖
        {"type": "end", "data": "", "streaming": False, "message_id": gen_id},
    ]


async def _test_chat_happy_path() -> None:
    print("== D1. 注入-排水全链：翻译表逐型 + bot 落库 + done + 队列纪律 ==")
    chat_service._GENERATIONS.clear()
    _stub_registry().stop_requests.clear()
    sandbox = fresh_sandbox()
    text = "第一句话测试自动改题"
    plugin = make_plugin(sandbox)
    info = await conversation_service.create_conversation(plugin.context, None, None)
    cid = info["cid"]
    mgr = _stub_queue_mgr()
    hm = plugin.context.message_history_manager

    gen_id = await chat_service.start_generation(plugin, cid, text)
    check("D1-1 gen_id uuid4hex", len(gen_id) == 32)
    check("D1-2 进行中可查", chat_service.active_generation_id(cid) == gen_id)
    # 生成任务是 create_task 调度的：等注入三步落地（平台历史 + back_queue）再断言
    check("D1-3 注入落地（平台历史+back_queue）", await wait_for(lambda: gen_id in mgr.back_queues and bool(hm.rows), timeout=2))

    # 注入三步形状（§0.2：先落平台历史 -> back_queue -> 会话队列 put）
    check("D1-4 用户消息先落平台历史", hm.rows and hm.rows[0].content["type"] == "user")
    check("D1-5 落库 parts 剥 path 且含 plain", hm.rows[0].content["message"] == [{"type": "plain", "text": text}])
    check("D1-6 sender 自补 creator", hm.rows[0].sender_id == "astrbot_plugin_webui" and hm.rows[0].sender_name == "astrbot_plugin_webui")
    item = await asyncio.wait_for(mgr.queues[cid].get(), timeout=2)
    creator, qcid, payload = item
    check("D1-7 队列 tuple (creator, cid, payload)", creator == "astrbot_plugin_webui" and qcid == cid)
    check("D1-8 payload message_id=gen_id + 流式 flags", payload["message_id"] == gen_id and payload["flags"] == {"enable_streaming": True, "enable_reasoning": True})
    check("D1-9 turn_id 注入/落库同源", payload["turn_id"] == hm.inserts[0]["turn_id"])

    await feed_frames(gen_id, _std_frames(gen_id))
    entry = chat_service._GENERATIONS[gen_id]
    await asyncio.wait_for(entry["task"], timeout=10)

    events = [e["event"] for e in entry["buffer"]]
    check("D1-10 翻译表逐型", events == ["reasoning_delta", "text_delta", "tool_call", "tool_result", "text_delta", "stats", "done"], str(events))
    check("D1-11 seq 从 0 单调", [e["data"]["seq"] for e in entry["buffer"]] == list(range(7)))
    check("D1-12 delta 内容", (entry["buffer"][0]["data"]["delta"], entry["buffer"][1]["data"]["delta"], entry["buffer"][4]["data"]["delta"]) == ("思考中", "今天", "晴"))
    check("D1-13 坏载荷/不匹配/冗余帧不产事件", len(entry["buffer"]) == 7)
    tool_call = entry["buffer"][2]["data"]
    check("D1-14 tool_call 契约", tool_call == {"seq": tool_call["seq"], "phase": "start", "id": "c1", "name": "get_weather", "args": {"city": "北京"}}, str(tool_call))
    tool_result = entry["buffer"][3]["data"]
    check(
        "D1-15 tool_result result|error 互斥 + elapsed_ms>=0",
        tool_result.get("id") == "c1" and tool_result.get("result") == "晴 26℃"
        and "error" not in tool_result and isinstance(tool_result.get("elapsed_ms"), int) and tool_result["elapsed_ms"] >= 0,
        str(tool_result),
    )
    stats_evt = entry["buffer"][5]["data"]
    check(
        "D1-32 stats 事件字段（cache_rate 累计口径含输出/context_tokens/max=None）",
        stats_evt == {"seq": stats_evt["seq"], "cache_rate": 0.2, "context_tokens": 10, "max_context_tokens": None, "input_cached": 2, "input_other": 3, "output": 5},
        str(stats_evt),
    )
    done = entry["buffer"][6]["data"]
    bot_rows = [r for r in hm.rows if r.content.get("type") == "bot"]
    check("D1-16 done.usage 来自 agent_stats", done["usage"] == {"output": 5, "total": 10}, str(done))
    check("D1-17 done.message_id=平台行号同源", len(bot_rows) == 1 and done["message_id"] == f"m_{bot_rows[0].id}")
    content = bot_rows[0].content
    check("D1-18 bot content 形状（type/reasoning/agent_stats）", content["type"] == "bot" and content.get("reasoning") == "思考中" and content.get("agent_stats", {}).get("token_usage", {}).get("output") == 5, str(content)[:200])
    part_types = [p["type"] for p in content["message"]]
    # 宿主 BotMessageAccumulator 语义：工具段前 flush 正文缓冲，"晴" 另起 plain（对照 :244-267 实源）
    check("D1-19 bot parts 形状 think/plain/tool_call/plain", part_types == ["think", "plain", "tool_call", "plain"], str(part_types))
    plain_parts = [p for p in content["message"] if p["type"] == "plain"]
    check("D1-20 bot 正文分缓冲累积", [p["text"] for p in plain_parts] == ["今天", "晴"], str(plain_parts))
    tool_part = [p for p in content["message"] if p["type"] == "tool_call"][0]["tool_calls"][0]
    check("D1-21 bot 工具段回填", tool_part["id"] == "c1" and tool_part["result"] == "晴 26℃", str(tool_part))
    check("D1-22 bot sender=bot + turn_id 同源", bot_rows[0].sender_id == "bot" and hm.inserts[1]["turn_id"] == payload["turn_id"])
    # 队列纪律 + 任务收尾
    check("D1-23 正常路径队列已清理", gen_id not in mgr.back_queues and gen_id not in mgr._request_conversation)
    check("D1-24 任务正常收尾（非取消）", entry["task"].done() and not entry["task"].cancelled())
    check("D1-25 终态后 active=None", chat_service.active_generation_id(cid) is None)
    check("D1-26 存活期内 generation_exists", chat_service.generation_exists(gen_id) is True)
    check("D1-27 重放幂等", [e["event"] for e in entry["buffer"]] == [e["event"] for e in await chat_service.replay_events(gen_id)])
    # 双主键：自动改题经 conv_id；new_conversation/update umo 逐字符一致
    cm = plugin.context.conversation_manager
    check("D1-28 自动改题经 conv_id（非 cid）", bool(cm.title_updates) and cm.title_updates[0][0] == info["conversation_id"] and cm.title_updates[0][0] != cid, str(cm.title_updates))
    check("D1-29 new_conversation/update umo 逐字符一致", cm.update_calls and cm.update_calls[0][0] == cm.new_calls[0] == pipeline_bridge.build_umo(cid), str(cm.update_calls))
    check("D1-30 改题截 20 字", cm.update_calls[0][2] == text[:20])
    check("D1-31 未知 gen_id stop 404", await chat_service.abort_generation(uuid.uuid4().hex) is False)


async def _test_chat_session_busy() -> None:
    print("== D2. 同会话 single-flight 409 ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]

    gen_id = await chat_service.start_generation(plugin, cid, "第一条")
    check("D2-1 首任务占位（无帧保持进行中）", chat_service.active_generation_id(cid) == gen_id)
    try:
        await chat_service.start_generation(plugin, cid, "第二条")
        check("D2-2 同会话 409 session_busy", False)
    except chat_service.SessionBusyError as exc:
        check("D2-2 同会话 409 session_busy", exc.status_code == 409 and exc.slug == "session_busy")
    check("D2-3 被拒者未落用户消息", await wait_for(lambda: len([r for r in plugin.context.message_history_manager.rows if r.content.get("type") == "user"]) == 1, timeout=2))

    await feed_frames(gen_id, [{"type": "end", "data": "", "streaming": False, "message_id": gen_id}])
    await asyncio.wait_for(chat_service._GENERATIONS[gen_id]["task"], timeout=5)
    check("D2-4 收尾后 active=None", chat_service.active_generation_id(cid) is None)
    check("D2-5 空回复不落 bot 行", not [r for r in plugin.context.message_history_manager.rows if r.content.get("type") == "bot"])


async def _test_chat_concurrency() -> None:
    print("== D3. 全局并发上限实时读取配置 ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox, config={"max_concurrent_generations": 1})
    c1 = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    c2 = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]

    g1 = await chat_service.start_generation(plugin, c1, "一")
    try:
        await chat_service.start_generation(plugin, c2, "二")
        check("D3-1 并发满 409 concurrency_limit", False)
    except chat_service.ConcurrencyLimitError as exc:
        check("D3-1 并发满 409 concurrency_limit", exc.status_code == 409 and exc.slug == "concurrency_limit")

    plugin.config["max_concurrent_generations"] = 2  # 热生效：实时读 self.config
    g2 = await chat_service.start_generation(plugin, c2, "二")
    check("D3-2 配置实时读取后放行", chat_service.active_generation_id(c2) == g2)

    await feed_frames(g1, [{"type": "end", "data": "", "streaming": False, "message_id": g1}])
    await feed_frames(g2, [{"type": "end", "data": "", "streaming": False, "message_id": g2}])
    await asyncio.wait_for(
        asyncio.gather(chat_service._GENERATIONS[g1]["task"], chat_service._GENERATIONS[g2]["task"]),
        timeout=5,
    )
    check("D3-3 双任务收尾归零", chat_service._active_count() == 0)


async def _test_chat_abort() -> None:
    print("== D4. stop 先落终态 + 优雅中止 + 消费任务不被 cancel + 部分回复落历史 ==")
    chat_service._GENERATIONS.clear()
    registry = _stub_registry()
    registry.stop_requests.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]

    gen_id = await chat_service.start_generation(plugin, cid, "测试中止的部分回复")
    entry = chat_service._GENERATIONS[gen_id]
    await feed_frames(gen_id, [{"type": "plain", "data": "部分", "streaming": True, "chain_type": None, "message_id": gen_id}])
    check("D4-1 首个增量已缓冲", await wait_for(lambda: any(e["event"] == "text_delta" for e in entry["buffer"])))

    check("D4-2 stop 返回 True", await chat_service.abort_generation(gen_id) is True)
    check("D4-3 stopped 终态已入缓冲", await wait_for(lambda: any(e["event"] == "stopped" for e in entry["buffer"])))
    check("D4-4 事件序列 text_delta+stopped", [e["event"] for e in entry["buffer"]] == ["text_delta", "stopped"])
    stopped = entry["buffer"][-1]["data"]
    check("D4-5 stopped 文案契约", stopped["message"] == "已手动停止", str(stopped))
    check("D4-6 registry.request_agent_stop_all(umo) 被调用", registry.stop_requests == [pipeline_bridge.build_umo(cid)], str(registry.stop_requests))
    check("D4-7 消费任务未被 cancel（继续排水等 end）", not entry["task"].done())
    check("D4-8 已终态再 stop -> False(404)", await chat_service.abort_generation(gen_id) is False)

    received = [item async for item in chat_service.iter_events(gen_id)]
    check("D4-9 重订阅全量重放且终态关流", [i["event"] for i in received] == ["text_delta", "stopped"])

    await feed_frames(gen_id, [{"type": "end", "data": "", "streaming": False, "message_id": gen_id}])
    await asyncio.wait_for(entry["task"], timeout=5)
    check("D4-10 排水到 end 自然收尾（非取消）", entry["task"].done() and not entry["task"].cancelled())
    bot_rows = [r for r in plugin.context.message_history_manager.rows if r.content.get("type") == "bot"]
    check(
        "D4-11 部分回复照常落平台历史",
        len(bot_rows) == 1 and pipeline_bridge.collect_plain_text_from_message_parts(bot_rows[0].content["message"]) == "部分",
        str(bot_rows[0].content if bot_rows else None),
    )
    check("D4-12 队列已清理", gen_id not in _stub_queue_mgr().back_queues)
    check("D4-13 终态后 active=None", chat_service.active_generation_id(cid) is None)


async def _test_chat_idle_timeout() -> None:
    print("== D5. 排水空闲超时兜底（注入短超时触发）==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    real_timeout = pipeline_bridge.IDLE_TIMEOUT_SECONDS
    try:
        pipeline_bridge.IDLE_TIMEOUT_SECONDS = 0.25  # consume_generation 调用时解析常量，可注入
        gen_id = await chat_service.start_generation(plugin, cid, "永不回帧")
        entry = chat_service._GENERATIONS[gen_id]
        await asyncio.wait_for(entry["task"], timeout=10)
        events = [e["event"] for e in entry["buffer"]]
        check("D5-1 空闲超时写 error 终态", events == ["error"], str(events))
        err = entry["buffer"][-1]["data"]
        check("D5-2 error fatal+code+文案", err.get("fatal") is True and err.get("code") == "server_error" and "超时" in err.get("message", ""), str(err))
        check("D5-3 超时路径队列已清理", gen_id not in _stub_queue_mgr().back_queues)
        check("D5-4 终态后 active=None", chat_service.active_generation_id(cid) is None)
    finally:
        pipeline_bridge.IDLE_TIMEOUT_SECONDS = real_timeout


async def _test_chat_queue_discipline() -> None:
    print("== D6. remove_back_queue 纪律（异常/取消/shutdown 三路径）==")
    chat_service._GENERATIONS.clear()
    mgr = _stub_queue_mgr()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)

    # 异常路径：emit 抛错 -> 排水循环异常逃逸 -> finally 清队列（不依赖外层兜底）
    gen_x = f"genx{uuid.uuid4().hex}"
    bq = mgr.get_or_create_back_queue(gen_x, "cidx")
    await bq.put({"type": "plain", "data": "x", "streaming": True, "chain_type": None, "message_id": gen_x})

    def _boom(event, data):  # emit 契约是同步回调（chat_service._make_emit 同款）
        raise RuntimeError("emit boom")

    try:
        await asyncio.wait_for(
            pipeline_bridge.consume_generation(plugin.context, "cidx", gen_x, bq, "cp", _boom, idle_timeout=2.0),
            timeout=5,
        )
        check("D6-1 emit 抛错异常逃逸", False)
    except RuntimeError:
        check("D6-1 emit 抛错异常逃逸", True)
    check("D6-2 异常路径队列已清理", gen_x not in mgr.back_queues)

    # 取消路径：cancel_generation_tasks（级联删除专用）先落 stopped 再 cancel
    info = await conversation_service.create_conversation(plugin.context, None, None)
    cid = info["cid"]
    gen_id = await chat_service.start_generation(plugin, cid, "会被取消")
    await chat_service.cancel_generation_tasks(cid, wait=True)
    entry = chat_service._GENERATIONS[gen_id]
    check("D6-3 取消路径任务已收尾（cancelled）", entry["task"].done() and entry["task"].cancelled())
    check("D6-4 取消前落 stopped 终态", [e["event"] for e in entry["buffer"]] == ["stopped"])
    check("D6-5 取消路径队列已清理", gen_id not in mgr.back_queues)

    # shutdown 路径：terminate 全量落终态 + cancel + 清队列
    gen2 = await chat_service.start_generation(plugin, cid, "shutdown 清理")
    await chat_service.shutdown()
    entry2 = chat_service._GENERATIONS[gen2]
    check("D6-6 shutdown 落 stopped 终态", [e["event"] for e in entry2["buffer"]] == ["stopped"])
    check("D6-7 shutdown 队列已清理", gen2 not in mgr.back_queues and gen_id not in mgr.back_queues)
    check("D6-8 shutdown 任务已收尾", entry2["task"].done() and entry2["task"].cancelled())


async def _test_chat_media_frames() -> None:
    print("== D7. bot 媒体帧：db 注册 + 索引 + media 事件上屏 + 助手 attachments；缺文件防御 ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    hostdir = set_stub_host_data(sandbox) / "attachments"
    hostdir.mkdir(parents=True, exist_ok=True)
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    (hostdir / "bot_pic.png").write_bytes(b"pngdata")
    (hostdir / "store.bin").write_bytes(b"bindata")
    (hostdir / "bot_voice.wav").write_bytes(b"wavdata")
    db_count_before = len(plugin.context.db.attachments)

    # D7-8/D7-11 的「preview 键省略」断言与运行环境有无 Pillow 解耦：替身恒返
    # None（真 _image_preview 在装有 PIL 的机器上可能产出 preview data URL，
    # public_meta 会带上该键，断言结果将随环境漂移）；finally 还原
    original_image_preview = attachment_service._image_preview
    attachment_service._image_preview = lambda path: None
    try:
        gen_id = await chat_service.start_generation(plugin, cid, "发图给我")
        frames = [
            {"type": "image", "data": "[IMAGE]bot_pic.png", "streaming": True, "message_id": gen_id},
            {"type": "file", "data": "[FILE]store.bin|原始名.bin", "streaming": True, "message_id": gen_id},
            {"type": "record", "data": "[RECORD]bot_voice.wav", "streaming": True, "message_id": gen_id},
            {"type": "image", "data": "[IMAGE]missing.png", "streaming": True, "message_id": gen_id},  # 缺文件防御
            {"type": "end", "data": "", "streaming": False, "message_id": gen_id},
        ]
        await feed_frames(gen_id, frames)
        entry = chat_service._GENERATIONS[gen_id]
        await asyncio.wait_for(entry["task"], timeout=10)
    finally:
        attachment_service._image_preview = original_image_preview
    db = plugin.context.db

    check("D7-1 媒体帧注册 db（缺文件跳过）", len(db.attachments) == db_count_before + 3, str(db.attachments))
    atts = list(db.attachments.values())[-3:]
    check("D7-2 db type/落盘路径", {a.type for a in atts} == {"image", "file", "record"} and all(a.path.startswith(str(hostdir)) for a in atts), str(atts))
    bot_rows = [r for r in plugin.context.message_history_manager.rows if r.content.get("type") == "bot"]
    media_parts = [p for p in bot_rows[0].content["message"] if p["type"] in ("image", "file", "record")] if bot_rows else []
    check("D7-3 bot parts 含媒体段（attachment_id）", len(media_parts) == 3 and all(p.get("attachment_id") for p in media_parts), str(media_parts))
    file_part = next((p for p in media_parts if p["type"] == "file"), {})
    check("D7-4 file 展示名/stored_filename", file_part.get("filename") == "原始名.bin" and file_part.get("stored_filename") == "store.bin", str(file_part))
    result = await conversation_service.page_history(plugin.context, sandbox, cid, 1, 30)
    bot_msg = result["messages"][-1]
    check(
        "D7-5 助手 attachments 索引反查（record kind 归一 file）",
        [a["kind"] for a in bot_msg.get("attachments") or []] == ["image", "file", "file"]
        and bot_msg["attachments"][0]["name"] == "bot_pic.png"
        and bot_msg["attachments"][1]["name"] == "原始名.bin"
        and bot_msg["attachments"][2]["name"] == "bot_voice.wav",
        str(bot_msg.get("attachments")),
    )
    # media 事件：注册成功逐帧 emit（缺文件帧不发），载荷 = {"attachment": 契约 meta}
    media_events = [e for e in entry["buffer"] if e["event"] == "media"]
    check("D7-6 media 事件逐帧上屏（仅 done 终态）", [e["event"] for e in entry["buffer"]] == ["media", "media", "media", "done"], str([e["event"] for e in entry["buffer"]]))
    check("D7-6b media 载荷形状 {seq, attachment}", all(set(e["data"].keys()) == {"seq", "attachment"} for e in media_events), str(media_events))
    pub = [e["data"]["attachment"] for e in media_events]
    check("D7-8 image 帧 kind/name + preview 缺省省略", pub[0]["kind"] == "image" and pub[0]["name"] == "bot_pic.png" and "preview" not in pub[0], str(pub[0]))
    check("D7-9 file 帧 kind/name（display 优先）", pub[1]["kind"] == "file" and pub[1]["name"] == "原始名.bin", str(pub[1]))
    check("D7-10 record 帧 kind 归入 file/name 存储名", pub[2]["kind"] == "file" and pub[2]["name"] == "bot_voice.wav", str(pub[2]))
    check(
        "D7-11 契约键集合 {file_id,kind,name,size,mime}",
        all(set(a.keys()) == {"file_id", "kind", "name", "size", "mime"} for a in pub)
        and all(a["file_id"].startswith("f_") and a["size"] > 0 for a in pub),
        str(pub),
    )
    check("D7-12 media 与历史 attachments 同名同源", [a["name"] for a in pub] == [a["name"] for a in bot_msg.get("attachments") or []], str(pub))
    check("D7-13 队列已清理", gen_id not in _stub_queue_mgr().back_queues)


async def _test_streaming_flags() -> None:
    print("== D10. 流式配置适配（注入 flags 回读宿主配置 + config 端点透传）==")
    chat_service._GENERATIONS.clear()
    mgr = _stub_queue_mgr()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]

    # streaming_response=False：注入 flags.enable_streaming 必须为 False（宿主覆盖语义）
    plugin.context.get_config = lambda: {"provider_settings": {"streaming_response": False}}
    gen1 = uuid.uuid4().hex
    inj = await pipeline_bridge.inject_user_message(
        plugin.context, cid, [{"type": "plain", "text": "非流式"}], gen1
    )
    payload1 = await asyncio.wait_for(mgr.queues[cid].get(), timeout=2)
    check("D10-1 关流式 flags.enable_streaming=False", payload1[2]["flags"] == {"enable_streaming": False, "enable_reasoning": True}, str(payload1[2]["flags"]))
    check("D10-2 注入返回 back_queue/turn_id", inj["back_queue"] is mgr.back_queues[gen1] and isinstance(inj["turn_id"], str) and inj["turn_id"] == payload1[2]["turn_id"])

    # streaming_response=True / 键缺失 / 桩无 get_config：True
    plugin.context.get_config = lambda: {"provider_settings": {"streaming_response": True}}
    gen2 = uuid.uuid4().hex
    await pipeline_bridge.inject_user_message(plugin.context, cid, [{"type": "plain", "text": "流式"}], gen2)
    payload2 = await asyncio.wait_for(mgr.queues[cid].get(), timeout=2)
    check("D10-3 开流式 flags.enable_streaming=True", payload2[2]["flags"]["enable_streaming"] is True, str(payload2[2]["flags"]))
    plugin.context.get_config = lambda: {}
    gen3 = uuid.uuid4().hex
    await pipeline_bridge.inject_user_message(plugin.context, cid, [{"type": "plain", "text": "缺键"}], gen3)
    payload3 = await asyncio.wait_for(mgr.queues[cid].get(), timeout=2)
    check("D10-4 键缺失兜底 True", payload3[2]["flags"]["enable_streaming"] is True)
    del plugin.context.get_config  # 桩无 get_config（属性级兜底路径）
    gen4 = uuid.uuid4().hex
    await pipeline_bridge.inject_user_message(plugin.context, cid, [{"type": "plain", "text": "无配置"}], gen4)
    payload4 = await asyncio.wait_for(mgr.queues[cid].get(), timeout=2)
    check("D10-5 桩无 get_config 兜底 True", payload4[2]["flags"]["enable_streaming"] is True)

    # config 端点透传同源值（user_display_name 并存）
    plugin.context.get_config = lambda: {"provider_settings": {"streaming_response": False}}
    resp = await routes.handle_get_config(plugin)
    check("D10-6 config 端点 streaming_response=False", resp["status"] == 200 and resp["data"]["streaming_response"] is False and resp["data"]["user_display_name"] == "USER", str(resp))
    plugin.context.get_config = lambda: {"provider_settings": {}}
    resp = await routes.handle_get_config(plugin)
    check("D10-7 config 端点缺键兜底 True", resp["data"]["streaming_response"] is True)

    for gen in (gen1, gen2, gen3, gen4):
        pipeline_bridge.remove_back_queue(gen)
    mgr.remove_queues(cid)
    plugin.context.message_history_manager.rows.clear()


async def _test_chat_concurrent_send() -> None:
    print("== D8. 并发 send 竞态（TOCTOU 回归）==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]

    results = await asyncio.gather(
        chat_service.start_generation(plugin, cid, "并发甲"),
        chat_service.start_generation(plugin, cid, "并发乙"),
        return_exceptions=True,
    )
    ok = [r for r in results if isinstance(r, str)]
    busy = [r for r in results if isinstance(r, chat_service.SessionBusyError)]
    check("D8-1 同 cid 并发恰一条放行", len(ok) == 1 and len(busy) == 1, f"ok={ok} busy={len(busy)}")
    check("D8-2 放行者持 single-flight 锁", chat_service.active_generation_id(cid) == ok[0])
    check("D8-3 被拒者未落用户消息", len([r for r in plugin.context.message_history_manager.rows if r.content.get("type") == "user"]) == 1)
    await feed_frames(ok[0], [{"type": "end", "data": "", "streaming": False, "message_id": ok[0]}])
    await asyncio.wait_for(chat_service._GENERATIONS[ok[0]]["task"], timeout=5)

    chat_service._GENERATIONS.clear()  # 第一段已终态，清表无泄漏
    plugin2 = make_plugin(sandbox, config={"max_concurrent_generations": 1})
    c1 = (await conversation_service.create_conversation(plugin2.context, None, None))["cid"]
    c2 = (await conversation_service.create_conversation(plugin2.context, None, None))["cid"]
    results2 = await asyncio.gather(
        chat_service.start_generation(plugin2, c1, "并发一"),
        chat_service.start_generation(plugin2, c2, "并发二"),
        return_exceptions=True,
    )
    ok2 = [r for r in results2 if isinstance(r, str)]
    limit = [r for r in results2 if isinstance(r, chat_service.ConcurrencyLimitError)]
    check("D8-4 limit=1 并发恰一条放行", len(ok2) == 1 and len(limit) == 1, f"ok={len(ok2)} limit={len(limit)}")
    check("D8-5 活跃任务数不超过上限", chat_service._active_count() == 1)
    for gen_id in ok2:
        await feed_frames(gen_id, [{"type": "end", "data": "", "streaming": False, "message_id": gen_id}])
    await asyncio.wait_for(asyncio.gather(*(chat_service._GENERATIONS[g]["task"] for g in ok2)), timeout=5)
    check("D8-6 全部收尾后活跃归零", chat_service._active_count() == 0)


async def _test_delete_while_generating() -> None:
    print("== D9. 删除生成中的会话（取消消费任务先行，已删历史不复活）==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    gen_id = await chat_service.start_generation(plugin, cid, "会被中止的消息")
    entry = chat_service._GENERATIONS[gen_id]
    await feed_frames(gen_id, [{"type": "plain", "data": "部分", "streaming": True, "chain_type": None, "message_id": gen_id}])
    check("D9-0 挂起生成已有增量", await wait_for(lambda: len(entry["buffer"]) > 0))

    # routes.delete 流程：先取消消费任务（落终态、等收尾），再级联删除
    await chat_service.cancel_generation_tasks(cid, wait=True)
    check("D9-1 取消后任务收尾（cancelled）", entry["task"].done() and entry["task"].cancelled())
    check("D9-2 取消前落 stopped 终态", [e["event"] for e in entry["buffer"]] == ["text_delta", "stopped"])
    check("D9-3 取消路径队列已清理", gen_id not in _stub_queue_mgr().back_queues)
    check("D9-4 取消路径不落 bot 历史（半截内容不复活）", not [r for r in plugin.context.message_history_manager.rows if r.content.get("type") == "bot"])

    await conversation_service.delete_conversation(plugin.context, cid, sandbox)
    check("D9-5 platform_session 级联删除", cid in plugin.context.db.deleted_sessions)
    check("D9-6 平台历史级联清空", plugin.context.message_history_manager.rows == [])
    check("D9-7 历史 offset_sec=99999999", any(d["offset_sec"] == 99999999 and d["user_id"] == cid for d in plugin.context.message_history_manager.deleted_offsets))
    check("D9-8 宿主会话级联删除", pipeline_bridge.build_umo(cid) in plugin.context.conversation_manager.deleted_by_user)
    check("D9-9 remove_queues（会话队列+back 队列）", cid not in _stub_queue_mgr().queues and gen_id not in _stub_queue_mgr().back_queues)
    check("D9-10 删除后无活跃任务", chat_service.active_generation_id(cid) is None)


async def _test_sse_ping() -> None:
    print("== J6. SSE 保活 ping（空闲超时发帧，不占业务 seq）==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    gen_id = await chat_service.start_generation(plugin, cid, "挂着的生成")
    entry = chat_service._GENERATIONS[gen_id]
    await feed_frames(gen_id, [{"type": "plain", "data": "慢", "streaming": True, "chain_type": None, "message_id": gen_id}])
    check("J6-0 业务帧已缓冲", await wait_for(lambda: len(entry["buffer"]) > 0))

    real_interval = routes.SSE_PING_INTERVAL_SECONDS
    try:
        routes.SSE_PING_INTERVAL_SECONDS = 0.05  # 缩短空闲阈值，测试可观测
        stream = await routes.handle_stream(plugin, gen_id)
        check("J6-1 stream 200", stream["__type"] == "stream" and stream["status"] == 200)
        frames: list[str] = []
        consumer = asyncio.ensure_future(_collect_frames(stream["content"], frames, limit=3))
        done = await wait_for(lambda: len(frames) >= 3, timeout=2.0)
        consumer.cancel()
        try:
            await consumer
        except (asyncio.CancelledError, StopAsyncIteration):
            pass
        check("J6-2 空闲期收到 ping 帧", done and any("event: ping" in f for f in frames), str(frames))
        check("J6-3 ping 不带业务 seq 且帧格式合法", all('"seq"' not in f for f in frames if "event: ping" in f), str(frames))
        check("J6-4 业务帧仍在 ping 之前重放", bool(frames) and frames[0].startswith("event: text_delta"), frames[:1])
    finally:
        routes.SSE_PING_INTERVAL_SECONDS = real_interval
        await chat_service.abort_generation(gen_id)
        await feed_frames(gen_id, [{"type": "end", "data": "", "streaming": False, "message_id": gen_id}])
        check("J6-5 收尾后任务退出（不泄漏挂起排水）", await wait_for(lambda: entry["task"] is None or entry["task"].done(), timeout=5))


async def _collect_frames(source, frames: list[str], limit: int) -> None:
    """消费 SSE 帧生成器直到取满 limit 帧（测试辅助）。"""
    async for frame in source:
        frames.append(frame)
        if len(frames) >= limit:
            return


# ---------------------------------------------------------------------------
# D11/D12. 非流式段合并行（v0.6.0 契约：一轮回复只落一条 bot 合并行，segment
# 取代 flush；正文 = 段文本换行 join、工具段照旧穿插 parts、≥2 段写
# content.segments）
# ---------------------------------------------------------------------------


async def _test_chat_segmented_flush() -> None:
    print("== D11. 非流式分段：3 段帧 = 1 合并行 + segment×3 + done.message_id=行id ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    hm = plugin.context.message_history_manager

    gen_id = await chat_service.start_generation(plugin, cid, "分段")
    frames = [
        {"type": "plain", "data": "第一段", "streaming": False, "chain_type": None, "message_id": gen_id},
        {"type": "plain", "data": "第二段", "streaming": False, "chain_type": None, "message_id": gen_id},
        {"type": "plain", "data": "第三段", "streaming": False, "chain_type": None, "message_id": gen_id},
        {"type": "end", "data": "", "streaming": False, "message_id": gen_id},
    ]
    await feed_frames(gen_id, frames)
    entry = chat_service._GENERATIONS[gen_id]
    await asyncio.wait_for(entry["task"], timeout=10)

    events = [e["event"] for e in entry["buffer"]]
    check(
        "D11-1 事件序列 text_delta×3 + segment×3 + done（非流式段帧照旧 emit text_delta）",
        events == ["text_delta", "segment", "text_delta", "segment", "text_delta", "segment", "done"],
        str(events),
    )
    bot_rows = [r for r in hm.rows if r.content.get("type") == "bot"]
    check("D11-2 一轮回复只落一条 bot 合并行", len(bot_rows) == 1, str(len(bot_rows)))
    check(
        "D11-3 行正文 = 段文本换行合并",
        bot_rows and pipeline_bridge.collect_plain_text_from_message_parts(bot_rows[0].content["message"]) == "第一段\n第二段\n第三段",
        str(bot_rows[0].content if bot_rows else None),
    )
    segment_events = [e for e in entry["buffer"] if e["event"] == "segment"]
    check(
        "D11-4 segment 载荷 {index, text, streaming:false}（index 0 起、text 权威）",
        len(segment_events) == 3
        and [(e["data"]["index"], e["data"]["text"]) for e in segment_events] == [(0, "第一段"), (1, "第二段"), (2, "第三段")]
        and all(e["data"]["streaming"] is False for e in segment_events)
        and set(segment_events[0]["data"].keys()) == {"seq", "index", "text", "streaming"},
        str([e["data"] for e in segment_events]),
    )
    done = entry["buffer"][-1]["data"]
    check(
        "D11-5 done.message_id = 合并行真实 id（随机兜底分支不可达，条目6 幂等键衔接）",
        bot_rows and done["message_id"] == f"m_{bot_rows[0].id}",
        str(done),
    )
    check(
        "D11-6 content.segments = 段文本数组（≥2 段写入）",
        bot_rows and bot_rows[0].content.get("segments") == ["第一段", "第二段", "第三段"],
        str(bot_rows[0].content.get("segments") if bot_rows else None),
    )
    check("D11-7 队列已清理", gen_id not in _stub_queue_mgr().back_queues)
    check(
        "D11-8 段间 plain 独立成块（正文拼接换行来源 = append_segment_newline）",
        bot_rows and [p["text"] for p in bot_rows[0].content["message"] if p["type"] == "plain"] == ["第一段\n", "第二段\n", "第三段"],
        str([p for p in bot_rows[0].content["message"] if p["type"] == "plain"] if bot_rows else None),
    )
    # 历史出参透传：content.segments -> 消息字段（前端刷新后重切显示的数据源）
    result = await conversation_service.page_history(plugin.context, sandbox, cid, 1, 30)
    seg_msg = next(m for m in result["messages"] if m["role"] == "assistant")
    check(
        "D11-9 历史出参透传 segments（正文 text 换行合并不变）",
        seg_msg.get("segments") == ["第一段", "第二段", "第三段"] and seg_msg["text"] == "第一段\n第二段\n第三段",
        str(seg_msg),
    )

    # 单段（宿主不分段的普通非流式回复）：恰 1 行、无 segments 元数据
    gen2 = await chat_service.start_generation(plugin, cid, "单段")
    await feed_frames(gen2, [
        {"type": "plain", "data": "唯一正文", "streaming": False, "chain_type": None, "message_id": gen2},
        {"type": "end", "data": "", "streaming": False, "message_id": gen2},
    ])
    await asyncio.wait_for(chat_service._GENERATIONS[gen2]["task"], timeout=10)
    rows_after = len(hm.rows)
    bot_row2 = [r for r in hm.rows[rows_after - 1:] if r.content.get("type") == "bot"]
    check("D11-10 单段保持现有积累语义（1 行、正文即段文本）", len(bot_row2) == 1 and pipeline_bridge.collect_plain_text_from_message_parts(bot_row2[0].content["message"]) == "唯一正文", str([r.content for r in bot_row2]))
    check("D11-11 单段不写 content.segments（前端整条渲染）", bot_row2 and "segments" not in bot_row2[0].content, str(bot_row2[0].content if bot_row2 else None))


async def _test_chat_segment_stats_tools() -> None:
    print("== D12. 段合并行与 stats/工具段组合：单行 stats 绑定、工具段穿插、done.usage 不全零 ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    hm = plugin.context.message_history_manager
    stats_payload = json.dumps({"token_usage": {"input_other": 3, "input_cached": 2, "output": 5}, "current_context_tokens": 10})

    gen_id = await chat_service.start_generation(plugin, cid, "带工具的分段")
    frames = [
        {"type": "plain", "data": stats_payload, "streaming": True, "chain_type": "agent_stats", "message_id": gen_id},
        {"type": "plain", "data": "段一", "streaming": False, "chain_type": None, "message_id": gen_id},
        {"type": "plain", "data": json.dumps({"id": "c9", "name": "get_weather", "args": {}}), "streaming": False, "chain_type": "tool_call", "message_id": gen_id},
        {"type": "plain", "data": json.dumps({"id": "c9", "result": "晴", "ts": 1.0}), "streaming": False, "chain_type": "tool_call_result", "message_id": gen_id},
        {"type": "plain", "data": "段二", "streaming": False, "chain_type": None, "message_id": gen_id},
        {"type": "end", "data": "", "streaming": False, "message_id": gen_id},
    ]
    await feed_frames(gen_id, frames)
    entry = chat_service._GENERATIONS[gen_id]
    await asyncio.wait_for(entry["task"], timeout=10)

    events = [e["event"] for e in entry["buffer"]]
    check(
        "D12-1 工具帧不触发切段（无 tool 段 segment）",
        events == ["stats", "text_delta", "segment", "tool_call", "tool_result", "text_delta", "segment", "done"],
        str(events),
    )
    bot_rows = [r for r in hm.rows if r.content.get("type") == "bot"]
    check("D12-2 单行合并（段一+工具段+段二同一条 bot 行）", len(bot_rows) == 1, str(len(bot_rows)))
    row_types = [p["type"] for p in bot_rows[0].content["message"]]
    check("D12-3 工具段照旧穿插 parts（plain/tool_call/plain）", row_types == ["plain", "tool_call", "plain"], str(row_types))
    check(
        "D12-4 stats 绑定该合并行（agent_stats 帧唯一落行点）",
        bot_rows[0].content.get("agent_stats", {}).get("token_usage", {}).get("output") == 5,
        str(bot_rows[0].content.get("agent_stats")),
    )
    done = entry["buffer"][-1]["data"]
    check(
        "D12-5 done.usage 取 last_agent_stats（end 前无新 stats 帧不全零）",
        done["usage"] == {"output": 5, "total": 10},
        str(done),
    )
    check("D12-6 stats 实时事件恰一次", sum(1 for e in entry["buffer"] if e["event"] == "stats") == 1)
    check(
        "D12-7 行正文换行合并 + 工具段穿插（跨工具段的段间换行不丢）",
        pipeline_bridge.collect_plain_text_from_message_parts(bot_rows[0].content["message"]) == "段一\n段二",
        str(bot_rows[0].content["message"]),
    )
    check(
        "D12-8 content.segments 与 live segment 事件段文本一致",
        bot_rows[0].content.get("segments") == ["段一", "段二"],
        str(bot_rows[0].content.get("segments")),
    )

    # stats 先到 + 单段：恰 1 行且 stats 绑定（无 stats-only 空行语义延续）
    rows_before = len(hm.rows)
    gen2 = await chat_service.start_generation(plugin, cid, "stats 单段")
    await feed_frames(gen2, [
        {"type": "plain", "data": stats_payload, "streaming": True, "chain_type": "agent_stats", "message_id": gen2},
        {"type": "plain", "data": "唯一段", "streaming": False, "chain_type": None, "message_id": gen2},
        {"type": "end", "data": "", "streaming": False, "message_id": gen2},
    ])
    await asyncio.wait_for(chat_service._GENERATIONS[gen2]["task"], timeout=10)
    new_rows = hm.rows[rows_before:]
    bot_rows2 = [r for r in new_rows if r.content.get("type") == "bot"]
    check("D12-9 单段恰落一行（无 stats-only 空行）", len(bot_rows2) == 1 and pipeline_bridge.collect_plain_text_from_message_parts(bot_rows2[0].content["message"]) == "唯一段", str(len(bot_rows2)))
    check("D12-10 该行携带 stats（顺延绑定）", bot_rows2[0].content.get("agent_stats", {}).get("token_usage", {}).get("output") == 5)
    check("D12-11 无 flush 事件（v0.6.0 已废除）", all(e["event"] != "flush" for e in chat_service._GENERATIONS[gen2]["buffer"]))


async def _test_chat_streamed_segments() -> None:
    print("== D14. 流式+分段（outputPro 时序）：先流式增量全文再段帧，无重复全文行、末段不丢 ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    hm = plugin.context.message_history_manager

    gen_id = await chat_service.start_generation(plugin, cid, "流式分段")
    # 流式增量 6 帧拼出「甲乙丙丁戊己」全文，随后 outputPro 切出的两个非流式
    # 段帧（段1/段2；末段宿主对 STREAMING_FINISH 不发帧，故无段3 帧）
    stream_frames = [
        {"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen_id}
        for ch in "甲乙丙丁戊己"
    ]
    await feed_frames(gen_id, [
        *stream_frames,
        {"type": "plain", "data": "甲乙丙", "streaming": False, "chain_type": None, "message_id": gen_id},
        {"type": "plain", "data": "丁戊己", "streaming": False, "chain_type": None, "message_id": gen_id},
        {"type": "end", "data": "", "streaming": False, "message_id": gen_id},
    ])
    entry = chat_service._GENERATIONS[gen_id]
    await asyncio.wait_for(entry["task"], timeout=10)

    events = [e["event"] for e in entry["buffer"]]
    check(
        "D14-1 事件序列 text_delta×8（流式6 + 非流式段帧不再 emit）+ segment×2 + done",
        events == ["text_delta"] * 6 + ["segment", "segment", "done"],
        str(events),
    )
    segment_events = [e for e in entry["buffer"] if e["event"] == "segment"]
    check(
        "D14-2 流式模式段帧 streaming=true 且不再 emit text_delta（防重复上屏）",
        [(e["data"]["index"], e["data"]["text"], e["data"]["streaming"]) for e in segment_events] == [(0, "甲乙丙", True), (1, "丁戊己", True)],
        str([e["data"] for e in segment_events]),
    )
    bot_rows = [r for r in hm.rows if r.content.get("type") == "bot"]
    check("D14-3 无重复全文行（一轮恰一条 bot 行）", len(bot_rows) == 1, str(len(bot_rows)))
    check(
        "D14-4 行文本 = 段的换行合并（流式原始全文被段合并文本替换）",
        bot_rows and pipeline_bridge.collect_plain_text_from_message_parts(bot_rows[0].content["message"]) == "甲乙丙\n丁戊己",
        str(bot_rows[0].content if bot_rows else None),
    )
    check(
        "D14-5 喂入的末段帧不丢（段2 独立成块落库）",
        bot_rows and "丁戊己" in [p.get("text", "") for p in bot_rows[0].content["message"] if p["type"] == "plain"],
        str([p for p in bot_rows[0].content["message"] if p["type"] == "plain"] if bot_rows else None),
    )
    done = entry["buffer"][-1]["data"]
    check(
        "D14-6 done.message_id = 合并行 id + content.segments 写入",
        bot_rows and done["message_id"] == f"m_{bot_rows[0].id}" and bot_rows[0].content.get("segments") == ["甲乙丙", "丁戊己"],
        str(done),
    )


async def _test_chat_mixed_stream_segments() -> None:
    print("== D15. 混合帧序（宿主流式期间工具/插件独立 send，respond/stage.py:271）：无粘接、内容不丢、segments 与行正文一致 ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    hm = plugin.context.message_history_manager

    # H1：流式增量A + 段帧T1 + 流式增量B + end
    rows_before = len(hm.rows)
    gen_id = await chat_service.start_generation(plugin, cid, "混合H1")
    await feed_frames(gen_id, [
        *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen_id} for ch in "流式甲乙"],
        {"type": "plain", "data": "工具发送段", "streaming": False, "chain_type": None, "message_id": gen_id},
        *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen_id} for ch in "流式丙丁"],
        {"type": "end", "data": "", "streaming": False, "message_id": gen_id},
    ])
    entry = chat_service._GENERATIONS[gen_id]
    await asyncio.wait_for(entry["task"], timeout=10)
    bot_rows = [r for r in hm.rows[rows_before:] if r.content.get("type") == "bot"]
    check(
        "D15-1 独立流式文本保留为段（不再 drop 丢『流式甲乙』）",
        bot_rows and pipeline_bridge.collect_plain_text_from_message_parts(bot_rows[0].content["message"]) == "流式甲乙\n工具发送段\n流式丙丁",
        str(bot_rows[0].content if bot_rows else None),
    )
    segment_events = [e for e in entry["buffer"] if e["event"] == "segment"]
    check(
        "D15-2 独立段/流式段 emit segment（流式段按 index 覆盖 emit 全量；终态拆分文本与刷新后行级 segments 同源）",
        [(e["data"]["index"], e["data"]["text"], e["data"]["streaming"]) for e in segment_events]
        == [(0, "流式甲乙", True), (1, "工具发送段", True), (2, "流", True), (2, "流式", True), (2, "流式丙", True), (2, "流式丙丁", True)],
        str([e["data"] for e in segment_events]),
    )
    check(
        "D15-3 content.segments 与行正文一致（3 段换行 join）",
        bot_rows and bot_rows[0].content.get("segments") == ["流式甲乙", "工具发送段", "流式丙丁"],
        str(bot_rows[0].content.get("segments") if bot_rows else None),
    )
    check(
        "D15-4 段模式下流式增量 emit text_delta（段帧之后的新文本无重复上屏风险）",
        [e["data"]["delta"] for e in entry["buffer"] if e["event"] == "text_delta"][-4:] == ["流", "式", "丙", "丁"],
        str([e["data"]["delta"] for e in entry["buffer"] if e["event"] == "text_delta"]),
    )

    # H2：流式A + 段帧T1 + 流式B + 段帧T2 + end（段间换行跨流式段不丢）
    rows_before = len(hm.rows)
    gen2 = await chat_service.start_generation(plugin, cid, "混合H2")
    await feed_frames(gen2, [
        *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen2} for ch in "流式甲乙"],
        {"type": "plain", "data": "工具段一", "streaming": False, "chain_type": None, "message_id": gen2},
        *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen2} for ch in "流式丙丁"],
        {"type": "plain", "data": "工具段二", "streaming": False, "chain_type": None, "message_id": gen2},
        {"type": "end", "data": "", "streaming": False, "message_id": gen2},
    ])
    entry2 = chat_service._GENERATIONS[gen2]
    await asyncio.wait_for(entry2["task"], timeout=10)
    rows2 = [r for r in hm.rows[rows_before:] if r.content.get("type") == "bot"]
    check(
        "D15-5 跨流式段的段间换行不丢（pending 与 segments[-1] 恒一致，不再依赖失败降级）",
        rows2 and pipeline_bridge.collect_plain_text_from_message_parts(rows2[0].content["message"]) == "流式甲乙\n工具段一\n流式丙丁\n工具段二",
        str(rows2[0].content if rows2 else None),
    )
    check(
        "D15-6 content.segments 4 段与行正文一致（无粘接无失配）",
        rows2 and rows2[0].content.get("segments") == ["流式甲乙", "工具段一", "流式丙丁", "工具段二"],
        str(rows2[0].content.get("segments") if rows2 else None),
    )

    # 流式增量多帧拼接同一段（首个 delta 开新段、后续 delta 继续累积，segment 按 index 覆盖 emit）
    rows_before = len(hm.rows)
    gen3 = await chat_service.start_generation(plugin, cid, "流式段多帧")
    await feed_frames(gen3, [
        {"type": "plain", "data": "独立", "streaming": False, "chain_type": None, "message_id": gen3},
        *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen3} for ch in "流式段文"],
        {"type": "end", "data": "", "streaming": False, "message_id": gen3},
    ])
    entry3 = chat_service._GENERATIONS[gen3]
    await asyncio.wait_for(entry3["task"], timeout=10)
    rows3 = [r for r in hm.rows[rows_before:] if r.content.get("type") == "bot"]
    segment_events3 = [e for e in entry3["buffer"] if e["event"] == "segment"]
    check(
        "D15-7 流式增量多帧拼接同一段（后续 delta 继续累积，segment 按 index 覆盖 emit 全量）",
        rows3
        and pipeline_bridge.collect_plain_text_from_message_parts(rows3[0].content["message"]) == "独立\n流式段文"
        and rows3[0].content.get("segments") == ["独立", "流式段文"]
        and [(e["data"]["index"], e["data"]["text"]) for e in segment_events3] == [(0, "独立"), (1, "流"), (1, "流式"), (1, "流式段"), (1, "流式段文")],
        str((rows3[0].content.get("segments") if rows3 else None, [e["data"] for e in segment_events3])),
    )
    check(
        "D15-8 段模式下流式增量不并入前段 pending（『独立』段独立成块）",
        rows3 and "独立\n" in [p.get("text", "") for p in rows3[0].content["message"] if p["type"] == "plain"],
        str([p for p in rows3[0].content["message"] if p["type"] == "plain"] if rows3 else None),
    )


async def _test_chat_orphan_solidified_segments() -> None:
    print("== D16. 孤儿固化变体（评审 r2b）：流式文本被中间帧固化进 parts 后段帧才到达，segments 拼接 ≡ 行正文 ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    hm = plugin.context.message_history_manager

    def _row_of(rows_before: int):
        return [r for r in hm.rows[rows_before:] if r.content.get("type") == "bot"]

    # 场景 T（评审探针）：流式'前' → tool_call 帧（固化 plain('前')）→ 独立 send
    # 段帧'独立文本' → tool_result（固化 plain('独立文本')）→ 流式'后' → end
    rows_before = len(hm.rows)
    gen_id = await chat_service.start_generation(plugin, cid, "孤儿T")
    await feed_frames(gen_id, [
        *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen_id} for ch in "前"],
        {"type": "plain", "data": json.dumps({"id": "c1", "name": "search", "args": {}}), "streaming": True, "chain_type": "tool_call", "message_id": gen_id},
        {"type": "plain", "data": "独立文本", "streaming": False, "chain_type": None, "message_id": gen_id},
        {"type": "plain", "data": json.dumps({"id": "c1", "result": "r", "ts": 1.0}), "streaming": True, "chain_type": "tool_call_result", "message_id": gen_id},
        *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen_id} for ch in "后"],
        {"type": "end", "data": "", "streaming": False, "message_id": gen_id},
    ])
    entry = chat_service._GENERATIONS[gen_id]
    await asyncio.wait_for(entry["task"], timeout=10)
    rows_t = _row_of(rows_before)
    check(
        "D16-1 固化 plain 登记为段（无粘接无丢失，行正文 = '前\\n独立文本\\n后'）",
        rows_t and pipeline_bridge.collect_plain_text_from_message_parts(rows_t[0].content["message"]) == "前\n独立文本\n后",
        str(rows_t[0].content if rows_t else None),
    )
    check(
        "D16-2 content.segments 与行正文一致（'前' 不再缺席）",
        rows_t and rows_t[0].content.get("segments") == ["前", "独立文本", "后"],
        str(rows_t[0].content.get("segments") if rows_t else None),
    )
    segment_events = [e for e in entry["buffer"] if e["event"] == "segment"]
    check(
        "D16-3 固化块/段帧/流式段均 emit segment（前端终态拆分含全部正文）",
        [(e["data"]["index"], e["data"]["text"]) for e in segment_events][0:2] == [(0, "前"), (1, "独立文本")]
        and segment_events[-1]["data"] == {"seq": segment_events[-1]["data"]["seq"], "index": 2, "text": "后", "streaming": True},
        str([e["data"] for e in segment_events]),
    )

    # 场景 M'：流式段累积被 actionrow 帧打断（add_part 固化 plain('后')）→ 延续
    # 增量开新段（不粘接），换行经固化 plain 匹配补齐
    rows_before = len(hm.rows)
    gen2 = await chat_service.start_generation(plugin, cid, "孤儿M'")
    await feed_frames(gen2, [
        {"type": "plain", "data": "段一", "streaming": False, "chain_type": None, "message_id": gen2},
        *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen2} for ch in "后"],
        {"type": "actionrow", "data": {"buttons": []}, "streaming": False, "message_id": gen2},
        *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen2} for ch in "继续"],
        {"type": "end", "data": "", "streaming": False, "message_id": gen2},
    ])
    await asyncio.wait_for(chat_service._GENERATIONS[gen2]["task"], timeout=10)
    rows_m = _row_of(rows_before)
    check(
        "D16-4 流式段被中间帧打断后延续增量开新段（'后'与'继续'分段不粘接）",
        rows_m and pipeline_bridge.collect_plain_text_from_message_parts(rows_m[0].content["message"]) == "段一\n后\n继续",
        str(rows_m[0].content if rows_m else None),
    )
    check(
        "D16-5 跨 actionrow 固化的段间换行齐备 + segments 一致",
        rows_m and rows_m[0].content.get("segments") == ["段一", "后", "继续"],
        str(rows_m[0].content.get("segments") if rows_m else None),
    )

    # 场景 M（媒体注册成功路径）：流式'前中' → image 帧（add_part 固化
    # plain('前中')）→ 独立 send 段帧'独立文本' → end
    hostdir = set_stub_host_data(sandbox) / "attachments"
    hostdir.mkdir(parents=True, exist_ok=True)
    (hostdir / "orphan_pic.png").write_bytes(b"pngdata")
    original_image_preview = attachment_service._image_preview
    attachment_service._image_preview = lambda path: None
    try:
        rows_before = len(hm.rows)
        gen3 = await chat_service.start_generation(plugin, cid, "孤儿M")
        await feed_frames(gen3, [
            *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen3} for ch in "前中"],
            {"type": "image", "data": "[IMAGE]orphan_pic.png", "streaming": True, "message_id": gen3},
            {"type": "plain", "data": "独立文本", "streaming": False, "chain_type": None, "message_id": gen3},
            {"type": "end", "data": "", "streaming": False, "message_id": gen3},
        ])
        await asyncio.wait_for(chat_service._GENERATIONS[gen3]["task"], timeout=10)
    finally:
        attachment_service._image_preview = original_image_preview
    rows_m2 = _row_of(rows_before)
    check(
        "D16-6 媒体帧固化路径同样登记（add_part 固化的流式文本不缺席）",
        rows_m2 and pipeline_bridge.collect_plain_text_from_message_parts(rows_m2[0].content["message"]) == "前中\n独立文本",
        str(rows_m2[0].content if rows_m2 else None),
    )
    check(
        "D16-7 媒体 part 保留穿插 + segments 与行正文一致",
        rows_m2 and any(p.get("type") == "image" for p in rows_m2[0].content["message"])
        and rows_m2[0].content.get("segments") == ["前中", "独立文本"],
        str(rows_m2[0].content.get("segments") if rows_m2 else None),
    )

    # outputPro 分段回放 + 固化 plain（防御性判定保留）：流式全文被 tool_call
    # 固化一部分、pending 持有其余，拼接全文以段文本为前缀 → 整体 drop 替换
    rows_before = len(hm.rows)
    gen4 = await chat_service.start_generation(plugin, cid, "回放+固化")
    await feed_frames(gen4, [
        *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen4} for ch in "甲乙丙"],
        {"type": "plain", "data": json.dumps({"id": "c2", "name": "t", "args": {}}), "streaming": True, "chain_type": "tool_call", "message_id": gen4},
        *[{"type": "plain", "data": ch, "streaming": True, "chain_type": None, "message_id": gen4} for ch in "丁戊己"],
        {"type": "plain", "data": "甲乙丙", "streaming": False, "chain_type": None, "message_id": gen4},
        {"type": "plain", "data": "丁戊己", "streaming": False, "chain_type": None, "message_id": gen4},
        {"type": "end", "data": "", "streaming": False, "message_id": gen4},
    ])
    await asyncio.wait_for(chat_service._GENERATIONS[gen4]["task"], timeout=10)
    rows_r = _row_of(rows_before)
    check(
        "D16-8 拼接全文前缀匹配仍判回放（无重复全文行，工具段保留）",
        rows_r and pipeline_bridge.collect_plain_text_from_message_parts(rows_r[0].content["message"]) == "甲乙丙\n丁戊己"
        and rows_r[0].content.get("segments") == ["甲乙丙", "丁戊己"],
        str(rows_r[0].content if rows_r else None),
    )


async def _test_stream_replay_no_duplicate() -> None:
    print("== D13. SSE 重放 cursor 修复回归：非终态订阅不重复投递末尾事件 ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]

    gen_id = await chat_service.start_generation(plugin, cid, "重放去重")
    await feed_frames(gen_id, [{"type": "plain", "data": "前半", "streaming": True, "chain_type": None, "message_id": gen_id}])
    entry = chat_service._GENERATIONS[gen_id]
    check("D13-0 前置事件已缓冲", await wait_for(lambda: len(entry["buffer"]) >= 1))

    received: list[dict] = []

    async def _consume() -> None:
        async for item in chat_service.iter_events(gen_id):
            received.append(item)

    consumer = asyncio.ensure_future(_consume())
    check("D13-1 订阅即全量重放存量", await wait_for(lambda: len(received) >= 1))
    await feed_frames(gen_id, [
        {"type": "plain", "data": "后半", "streaming": True, "chain_type": None, "message_id": gen_id},
        {"type": "end", "data": "", "streaming": False, "message_id": gen_id},
    ])
    await asyncio.wait_for(consumer, timeout=5)
    seqs = [i["data"]["seq"] for i in received]
    check("D13-2 无重复投递（cursor 推进到 seq+1）", len(seqs) == len(set(seqs)), str(seqs))
    check(
        "D13-3 收到序列与缓冲逐条一致（非终态唤醒后不重投末尾事件）",
        [i["event"] for i in received] == [e["event"] for e in entry["buffer"]] == ["text_delta", "text_delta", "done"],
        str([i["event"] for i in received]),
    )


# ---------------------------------------------------------------------------
# W. 主动消息被动通道（v0.5.0 条目4）：ws_sub_webui_ watch 队列 + complete 帧
# 消息边界 -> 每条主动消息独立 watch_message；纪律镜像评审修正 D
# ---------------------------------------------------------------------------


def _watch_msg_events(buffer) -> list[dict]:
    """取缓冲中全部 watch_message 事件数据。"""
    return [e["data"] for e in buffer if e["event"] == "watch_message"]


async def _test_watch_channel() -> None:
    print("== W1-W4/W6. watch 通道：三路投递 / 消息边界 / 纪律 ==")
    chat_service._GENERATIONS.clear()
    watch_service._LIVE_STREAMS.clear()
    sandbox = fresh_sandbox()
    hostdir = set_stub_host_data(sandbox) / "attachments"
    hostdir.mkdir(parents=True, exist_ok=True)
    (hostdir / "bot_watch.png").write_bytes(b"png")
    plugin = make_plugin(sandbox)
    cid = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    hm = plugin.context.message_history_manager
    mgr = _stub_queue_mgr()

    stream = watch_service.WatchStream(plugin.context, plugin.data_dir())
    # 轮询超时常量提前注入：消费循环的 wait_for 在进入时读值，后改无法唤醒
    # 已挂起的 30s 等待（W4 存活自检的时序前提）
    real_poll = watch_service.WATCH_IDLE_POLL_SECONDS
    watch_service.WATCH_IDLE_POLL_SECONDS = 0.05
    try:
        await stream.start()
        check("W1-1 每 cid 建 ws_sub_webui_ 队列（前缀纪律）", await wait_for(lambda: any(r.startswith("ws_sub_webui_") for r in mgr.list_back_request_ids(cid)), timeout=2))
        watch_rid = next((r for r in mgr.list_back_request_ids(cid) if r.startswith("ws_sub_webui_")), "")

        # 空闲路径（仅被动队列）：投帧 + 兜底落库
        await fake_proactive_send(hm, cid, "主动消息甲")
        check(
            "W1-2 complete 帧边界 -> 独立 watch_message 事件",
            await wait_for(lambda: len(_watch_msg_events(stream.buffer)) == 1, timeout=2),
            str(stream.buffer),
        )
        evt = _watch_msg_events(stream.buffer)[0]
        message = evt["message"]
        check(
            "W1-3 载荷契约 {seq,cid,message{id,role,text,ts}}",
            set(evt.keys()) == {"seq", "cid", "message"}
            and set(message.keys()) == {"id", "role", "text", "ts"}
            and message["id"].startswith("w_")
            and message["role"] == "assistant"
            and message["text"] == "主动消息甲",
            str(evt),
        )
        check("W1-4 宿主兜底落库一行 bot（纯被动队列仍落库）", len([r for r in hm.rows if r.content.get("type") == "bot"]) == 1)

        # 两条主动消息 = 两个独立消息事件（不合并；本地 id 互异）
        await fake_proactive_send(hm, cid, "主动消息乙")
        check(
            "W1-5 每条主动消息恰一事件、独立 id",
            await wait_for(lambda: len(_watch_msg_events(stream.buffer)) == 2, timeout=2)
            and _watch_msg_events(stream.buffer)[1]["message"]["text"] == "主动消息乙"
            and _watch_msg_events(stream.buffer)[0]["message"]["id"] != _watch_msg_events(stream.buffer)[1]["message"]["id"],
            str(_watch_msg_events(stream.buffer)),
        )
        check("W1-6 分段逐条落库（每段一行平台历史）", len([r for r in hm.rows if r.content.get("type") == "bot"]) == 2)

        # 生成中路径：存在非 ws_sub_ 流队列 -> 帧只进流队列并入当前回复（宿主
        # 一致语义），watch 收不到帧、无额外落库
        rows_before = len(hm.rows)
        gen_id = await chat_service.start_generation(plugin, cid, "生成中撞主动")
        # start_generation 同步占位但注入异步：必须等 gen back_queue 注册后，
        # fake_proactive_send 的三路分流才能看到流队列（W2 断言的时序前提）
        check("W2-1 生成注入落地且无新 watch_message", await wait_for(lambda: gen_id in mgr.back_queues, timeout=2) and len(_watch_msg_events(stream.buffer)) == 2)
        await fake_proactive_send(hm, cid, "生成期主动帧")
        await asyncio.sleep(0.05)
        check("W2-2 生成期主动帧不进 watch（适配器只投流队列）", len(_watch_msg_events(stream.buffer)) == 2, str(len(_watch_msg_events(stream.buffer))))
        # 生成注入会落一行用户消息（rows_before 快照）；此期间无新增 bot 行
        check("W2-3 生成期主动帧不额外落库", len([r for r in hm.rows if r.content.get("type") == "bot"]) == 2, str(len(hm.rows) - rows_before))
        await feed_frames(gen_id, [{"type": "end", "data": "", "streaming": False, "message_id": gen_id}])
        await asyncio.wait_for(chat_service._GENERATIONS[gen_id]["task"], timeout=10)
        gen_rows = [r for r in hm.rows[rows_before:] if r.content.get("type") == "bot"]
        check(
            "W2-4 生成期帧并入当前回复正文（宿主一致，文档标注）",
            len(gen_rows) == 1 and "生成期主动帧" in pipeline_bridge.collect_plain_text_from_message_parts(gen_rows[0].content["message"]),
            str([r.content for r in gen_rows]),
        )

        # 媒体帧经 watch：注册索引 -> watch_message 携带契约 meta
        await mgr.put_back_queue(watch_rid, {"type": "image", "data": "[IMAGE]bot_watch.png", "streaming": True, "message_id": watch_rid})
        await mgr.put_back_queue(watch_rid, {"type": "complete", "data": "", "streaming": True, "chain_type": None, "message_id": watch_rid})
        check(
            "W6-1 媒体帧 -> watch_message 携带 attachments 契约 meta",
            await wait_for(lambda: len(_watch_msg_events(stream.buffer)) == 3, timeout=2),
            str(_watch_msg_events(stream.buffer)),
        )
        media_msg = _watch_msg_events(stream.buffer)[2]["message"]
        check(
            "W6-2 attachments 为 public_meta 形状（file_id/kind/name）",
            (media_msg["text"] or "") == ""
            and len(media_msg.get("attachments") or []) == 1
            and media_msg["attachments"][0]["kind"] == "image"
            and media_msg["attachments"][0]["name"] == "bot_watch.png"
            and media_msg["attachments"][0]["file_id"].startswith("f_"),
            str(media_msg),
        )

        # 坏载荷防御：非 dict 不炸 watch
        await mgr.put_back_queue(watch_rid, "garbage")
        await asyncio.sleep(0.05)
        check("W6-3 坏载荷忽略", len(_watch_msg_events(stream.buffer)) == 3)

        # 级联删除摘队 -> 存活自检退出（finally remove 幂等；轮询常量已提前注入）
        mgr.remove_queues(cid)  # 模拟级联删除 remove_queues(cid)（含 watch 队列）
        task = stream.tasks.get(cid)
        check("W4-1 队列被摘后消费循环自行退出", await wait_for(lambda: task is not None and task.done(), timeout=2))
    finally:
        watch_service.WATCH_IDLE_POLL_SECONDS = real_poll
        await stream.stop()

    check("W3-1 stop 后 watch 队列全部清理（泄漏纪律）", all(not r.startswith("ws_sub_webui_") for r in mgr.list_back_request_ids(cid)), str(mgr.list_back_request_ids(cid)))
    check("W3-2 活跃流登记清空", watch_service._LIVE_STREAMS == set() and not stream.tasks)
    check("W3-3 stop 幂等", await stream.stop() is None and not stream.tasks)
    # watch 队列 request_id 不进 single-flight 任务表（不占用生成位）
    check("W3-4 watch 不进生成任务表", all(not gen.startswith("ws_sub_webui_") for gen in chat_service._GENERATIONS), str(list(chat_service._GENERATIONS)))


async def _test_watch_buffer_cap() -> None:
    print("== W7. watch 缓冲条数上限（评审修复：长连接不无限累积，重放带宽有界）==")
    stream = watch_service.WatchStream(FakeContext())
    for i in range(watch_service.WATCH_BUFFER_MAX_EVENTS + 10):
        stream.append("watch_message", {"cid": "c", "message": {"id": f"w_{i}", "role": "assistant", "text": str(i), "ts": ""}})
    check(
        "W7-1 缓冲收敛到上限（旧事件裁剪）",
        len(stream.buffer) == watch_service.WATCH_BUFFER_MAX_EVENTS,
        str(len(stream.buffer)),
    )
    replay = sse.buffer_replay(stream.buffer)
    seqs = [item["data"]["seq"] for item in replay]
    check(
        "W7-2 seq 全局单调不回绕（裁剪后重放连续可见段）",
        seqs == list(range(10, watch_service.WATCH_BUFFER_MAX_EVENTS + 10)),
        str((seqs[:2], seqs[-2:])),
    )
    check(
        "W7-3 重放为最近可见范围（非全量，漏超老消息安全口径）",
        replay[0]["data"]["message"]["text"] == "10" and replay[-1]["data"]["message"]["text"] == str(watch_service.WATCH_BUFFER_MAX_EVENTS + 9),
        str(replay[0]["data"]["message"]),
    )


async def _test_watch_routes() -> None:
    print("== W5. watch SSE 端点：注册 / 多路复用 / 断开清理 / standalone 路由 ==")
    chat_service._GENERATIONS.clear()
    watch_service._LIVE_STREAMS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    cid1 = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    cid2 = (await conversation_service.create_conversation(plugin.context, None, None))["cid"]
    hm = plugin.context.message_history_manager
    mgr = _stub_queue_mgr()

    routes.register_routes(plugin)
    handlers = {(route, tuple(sorted(methods))): view for route, view, methods, _d in plugin.context.routes}
    resp = await handlers[("/astrbot_plugin_webui/watch", ("GET",))]()
    check("W5-1 watch 200 + event-stream", resp["__type"] == "stream" and resp["status"] == 200 and resp["content_type"] == "text/event-stream", str(resp))

    frames: list[str] = []
    consumer = asyncio.ensure_future(_collect_frames(resp["content"], frames, limit=2))
    # 两个会话各自的主动消息都进同一条 SSE（cid 多路复用）
    check("W5-2 端点为全部会话建 watch", await wait_for(lambda: any(r.startswith("ws_sub_webui_") for r in mgr.list_back_request_ids(cid1)) and any(r.startswith("ws_sub_webui_") for r in mgr.list_back_request_ids(cid2)), timeout=2))
    await fake_proactive_send(hm, cid2, "二号会话主动")
    check("W5-3 SSE 收到带 cid 的 watch_message 帧", await wait_for(lambda: len(frames) >= 1 and "event: watch_message" in frames[0] and '"cid": ' in frames[0] and "二号会话主动" in frames[0], timeout=2), str(frames[:1]))
    consumer.cancel()
    try:
        await consumer
    except (asyncio.CancelledError, StopAsyncIteration):
        pass
    # 断开路径以服务端生成器关闭为准：取消消费任务 + remove_back_queue
    check("W5-4 断开后 watch 队列全部清理", await wait_for(lambda: all(not r.startswith("ws_sub_webui_") for r in mgr.list_back_request_ids(cid1)) and all(not r.startswith("ws_sub_webui_") for r in mgr.list_back_request_ids(cid2)), timeout=2), str((mgr.list_back_request_ids(cid1), mgr.list_back_request_ids(cid2))))
    check("W5-5 活跃流登记清空", watch_service._LIVE_STREAMS == set())

    # standalone 路由表（L-23 同款静态断言）
    import re as _re

    watch_match = [name for m, pat, name in standalone._API_ROUTES if m == "GET" and _re.fullmatch(pat, "watch")]
    check("W5-6 GET watch 入独立端口路由表", watch_match == ["handle_watch"], str(watch_match))


# ---------------------------------------------------------------------------
# H. attachment_service.py：防穿越 / 白名单 / 413 / 截断 / 索引 / 孤儿清理
# ---------------------------------------------------------------------------


class FakeUpload(PluginUploadFile):
    """stub：PluginUploadFile 子类（save 按 max_bytes 落盘或抛 UploadTooLargeError）。"""

    def __init__(self, filename: str, content_type: str, payload: bytes) -> None:
        super().__init__(filename=filename, content_type=content_type)
        self.payload = payload
        self.saved_to: Path | None = None
        self.save_max_bytes: int | None = None

    async def save(self, destination, *, max_bytes: int | None = None) -> int:  # noqa: ANN001
        self.saved_to = Path(destination)
        self.save_max_bytes = max_bytes
        if max_bytes is not None and len(self.payload) > max_bytes:
            raise attachment_service.UploadTooLargeError("too large")
        self.saved_to.parent.mkdir(parents=True, exist_ok=True)
        self.saved_to.write_bytes(self.payload)
        return len(self.payload)


def test_attachment_unit() -> None:
    print("== H1. attachment_service 纯函数 ==")
    check("H1-1 防穿越取 basename", attachment_service.sanitize_filename("../../etc/passwd") == "passwd")
    check("H1-2 反斜杠穿越", attachment_service.sanitize_filename("..\\..\\win.ini") == "win.ini")
    try:
        attachment_service.sanitize_filename("")
        check("H1-3 空文件名拒绝", False)
    except attachment_service.InvalidFilenameError:
        check("H1-3 空文件名拒绝", True)
    wl = ["txt", "md", "json", "csv", "py"]
    check(
        "H1-4 classify 图片/文本/未知",
        (
            attachment_service.classify_upload("a.png", "", wl) == "image"
            and attachment_service.classify_upload("a.JPEG", "", wl) == "image"
            and attachment_service.classify_upload("a.webp", "", wl) == "image"
            and attachment_service.classify_upload("a.txt", "", wl) == "text"
            and attachment_service.classify_upload("a.md", "", wl) == "text"
            and attachment_service.classify_upload("a.exe", "", wl) == "unknown"
            and attachment_service.classify_upload("a.md", "", None) == "unknown"
        ),
    )
    check(
        "H1-5 usage_from_agent_stats（AgentStats.to_dict）",
        pipeline_bridge.usage_from_agent_stats({"token_usage": {"input_other": 3, "input_cached": 2, "output": 5}}) == {"output": 5, "total": 10}
        and pipeline_bridge.usage_from_agent_stats(None) == {"output": 0, "total": 0}
        and pipeline_bridge.usage_from_agent_stats({"token_usage": "bad"}) == {"output": 0, "total": 0},
    )
    check(
        "H1-6 媒体帧 data 解析（[IMAGE]/[FILE]display）",
        pipeline_bridge._split_media_payload("image", "[IMAGE]a.png") == ("a.png", None)
        and pipeline_bridge._split_media_payload("file", "[FILE]store.bin|原始名.bin") == ("store.bin", "原始名.bin")
        and pipeline_bridge._split_media_payload("record", "[RECORD]x.wav") == ("x.wav", None)
        and pipeline_bridge._split_media_payload("image", "[IMAGE]../evil.png") == ("evil.png", None),
    )
    check(
        "H1-7 stats_from_agent_stats（cache_rate=缓存/总含输出/字段/max=None）",
        pipeline_bridge.stats_from_agent_stats(
            {"token_usage": {"input_other": 3, "input_cached": 1, "output": 5}, "current_context_tokens": 42}
        ) == {"cache_rate": 1 / 9, "context_tokens": 42, "max_context_tokens": None, "input_cached": 1, "input_other": 3, "output": 5}
        and pipeline_bridge.stats_from_agent_stats(None) == {"cache_rate": None, "context_tokens": 0, "max_context_tokens": None, "input_cached": 0, "input_other": 0, "output": 0}
        and pipeline_bridge.stats_from_agent_stats({"token_usage": "bad", "current_context_tokens": "9"})["cache_rate"] is None
        and pipeline_bridge.stats_from_agent_stats({"token_usage": {}})["context_tokens"] == 0,
    )
    check(
        "H1-8 read_streaming_response（配置回读与兜底）",
        pipeline_bridge.read_streaming_response(_cfg_ctx({"provider_settings": {"streaming_response": False}})) is False
        and pipeline_bridge.read_streaming_response(_cfg_ctx({"provider_settings": {"streaming_response": True}})) is True
        and pipeline_bridge.read_streaming_response(_cfg_ctx({"provider_settings": {}})) is True
        and pipeline_bridge.read_streaming_response(_cfg_ctx({})) is True
        and pipeline_bridge.read_streaming_response(_cfg_ctx({"provider_settings": {"streaming_response": "yes"}})) is True
        and pipeline_bridge.read_streaming_response(SimpleNamespace()) is True,  # 桩无 get_config
    )


async def _test_attachment_store() -> None:
    print("== H2. store_upload / 宿主附件区 / db 注册 / 索引 / 截断 ==")
    sandbox = fresh_sandbox()
    config = {"attachment_text_whitelist": ["txt", "md"], "upload_image_max_mb": 1, "upload_text_max_kb": 200}
    plugin = make_plugin(sandbox)
    attachments_dir = sandbox / "host-attachments"
    attachments_dir.mkdir(parents=True, exist_ok=True)

    def store(upload):
        return attachment_service.store_upload(upload, plugin.context, config, sandbox, attachments_dir=attachments_dir)

    text_upload = FakeUpload("notes.md", "text/markdown", "# 标题\n正文内容".encode("utf-8"))
    meta_text = await store(text_upload)
    check("H2-1 文本元数据契约键", set(meta_text.keys()) == {"file_id", "kind", "name", "size", "mime", "preview", "truncated"}, str(meta_text.keys()))
    check("H2-2 file_id 前缀", meta_text["file_id"].startswith("f_") and len(meta_text["file_id"]) == 34)
    check("H2-3 truncated False", meta_text["truncated"] is False)
    check("H2-4 preview 前 500 字符", meta_text["preview"].startswith("# 标题"))
    check("H2-5 mime text/markdown", meta_text["mime"] == "text/markdown")
    check("H2-6 落盘宿主附件区（file_id 前缀命名）", text_upload.saved_to is not None and text_upload.saved_to.parent == attachments_dir and text_upload.saved_to.name.startswith(meta_text["file_id"]))
    check("H2-7 磁盘名同源 file_id", f"{meta_text['file_id']}_" in text_upload.saved_to.name)
    check("H2-7b db 注册取得 attachment_id（type=file）", bool(meta_text["file_id"]) and plugin.context.db.attachments and list(plugin.context.db.attachments.values())[0].type == "file", str(plugin.context.db.attachments))

    meta = await attachment_service.get_file(sandbox, meta_text["file_id"])
    check(
        "H2-8 索引登记（含 attachment_id 内部字段 + 绝对路径）",
        meta is not None and meta["cid"] is None and bool(meta.get("attachment_id")) and Path(meta["path"]).is_absolute() and meta["path"].startswith(attachments_dir.resolve().as_posix()),
        str(meta),
    )
    check("H2-9 public_meta 剥离内部字段", "path" not in attachment_service.public_meta(meta) and "cid" not in attachment_service.public_meta(meta) and "attachment_id" not in attachment_service.public_meta(meta))
    check("H2-9b 按 attachment_id 反查", (await attachment_service.find_by_attachment_id(sandbox, meta["attachment_id"]))["file_id"] == meta_text["file_id"])

    png = FakeUpload("pic.png", "image/png", b"\x89PNG\r\n\x1a\nfake")
    meta_img = await store(png)
    check("H2-10 图片 kind/mime", meta_img["kind"] == "image" and meta_img["mime"] == "image/png")
    check("H2-11 图片无 truncated 键", "truncated" not in meta_img)
    check("H2-12 图片 preview 缺省或 data URL（无 PIL 环境降级，真机为 data URL）", "preview" not in meta_img or meta_img["preview"] is None or str(meta_img["preview"]).startswith("data:image/"))
    check("H2-13 图片按 max_bytes 落盘", png.save_max_bytes == 1 * 1024 * 1024)
    meta_img_full = await attachment_service.get_file(sandbox, meta_img["file_id"])
    check("H2-13b db 注册 type=image", meta_img_full is not None and plugin.context.db.attachments.get(meta_img_full.get("attachment_id") or "", None) is not None and getattr(plugin.context.db.attachments[meta_img_full["attachment_id"]], "type", "") == "image", str(meta_img_full))

    # 文本截断：300KB > 200KB -> truncated=True；磁盘保留全文
    big = ("甲" * 200).encode("utf-8") * 1600  # 200 字符 * 3字节 * 1600 ≈ 960KB
    big_upload = FakeUpload("big.txt", "text/plain", big)
    meta_big = await store(big_upload)
    check("H2-14 文本超限 truncated=True", meta_big["truncated"] is True)
    check("H2-15 磁盘保留全文", meta_big["size"] == len(big))
    content, truncated = attachment_service.extract_text_content(big_upload.saved_to, 200)
    check("H2-16 注入内容截断", truncated is True and len(content.encode("utf-8")) <= 200 * 1024)
    small_file = sandbox / "small.txt"
    small_file.write_bytes(b"hi")
    small_content, small_truncated = attachment_service.extract_text_content(small_file, 200)
    check("H2-17 未超限不截断", small_truncated is False and small_content == "hi")

    # 图片超限 -> UploadTooLargeError（routes -> 413）
    over = FakeUpload("big.png", "image/png", b"x" * (1024 * 1024 + 128))
    try:
        await store(over)
        check("H2-18 图片超限 413 前置", False)
    except attachment_service.UploadTooLargeError:
        check("H2-18 图片超限 413 前置", True)

    # 白名单外 -> UnsupportedMediaTypeError（routes -> 415）
    exe = FakeUpload("virus.exe", "application/x-msdownload", b"MZ")
    try:
        await store(exe)
        check("H2-19 白名单外 415 前置", False)
    except attachment_service.UnsupportedMediaTypeError:
        check("H2-19 白名单外 415 前置", True)

    # 引用绑定 / 级联删除
    await attachment_service.bind_file(sandbox, meta_text["file_id"], "c1")
    bound = await attachment_service.get_file(sandbox, meta_text["file_id"])
    check("H2-20 引用绑定 cid", bound["cid"] == "c1")
    removed = await attachment_service.delete_conversation_files(sandbox, "c1")
    check("H2-21 级联删除绑定附件", removed == 1 and await attachment_service.get_file(sandbox, meta_text["file_id"]) is None and not text_upload.saved_to.exists())
    check("H2-22 未绑定附件不受影响", await attachment_service.get_file(sandbox, meta_img["file_id"]) is not None)


async def _test_orphan_sweep() -> None:
    print("== H3. 24h 孤儿清理 ==")
    sandbox = fresh_sandbox()
    now = datetime.now(timezone.utc)
    config = {**_schema_defaults(), "attachment_text_whitelist": ["txt"]}
    plugin = make_plugin(sandbox)
    attachments_dir = sandbox / "host-attachments"
    attachments_dir.mkdir(parents=True, exist_ok=True)

    def store(upload):
        return attachment_service.store_upload(upload, plugin.context, config, sandbox, attachments_dir=attachments_dir)

    old_orphan = await store(FakeUpload("old.txt", "text/plain", b"old"))
    new_orphan = await store(FakeUpload("new.txt", "text/plain", b"new"))
    bound_old = await store(FakeUpload("bound.txt", "text/plain", b"bound"))
    await attachment_service.bind_file(sandbox, bound_old["file_id"], "c1")
    # 把 old_orphan 的登记时间改为 25h 前（sweep 可注入 now，不改全局时钟）
    index = await attachment_service._load_index(sandbox)
    index["files"][old_orphan["file_id"]]["created_at"] = (now - timedelta(hours=25)).isoformat()
    await attachment_service._save_index(sandbox, index)
    old_disk = Path(index["files"][old_orphan["file_id"]]["path"])  # v0.2 索引存绝对路径

    removed = await attachment_service.sweep_orphans(sandbox, now=now)
    check("H3-1 仅清理超 24h 未引用孤儿", removed == 1)
    check("H3-2 孤儿磁盘文件删除", not old_disk.exists() and await attachment_service.get_file(sandbox, old_orphan["file_id"]) is None)
    check("H3-3 新孤儿保留", await attachment_service.get_file(sandbox, new_orphan["file_id"]) is not None)
    check("H3-4 已引用不清理", await attachment_service.get_file(sandbox, bound_old["file_id"]) is not None)

    # 后台任务生命周期：启动 -> 运行中 -> 取消
    await attachment_service.start_orphan_cleanup(plugin)
    task = attachment_service._CLEANUP_TASK
    check("H3-5 清理任务已启动", task is not None and not task.done())
    await attachment_service.start_orphan_cleanup(plugin)  # 幂等
    check("H3-6 幂等启动", attachment_service._CLEANUP_TASK is task)
    await attachment_service.stop_orphan_cleanup()
    check("H3-7 清理任务已取消", task.done())
    await attachment_service.stop_orphan_cleanup()  # 幂等
    check("H3-8 幂等停止", attachment_service._CLEANUP_TASK is None)


async def _test_standalone_logic() -> None:
    print("== L. standalone 鉴权/限速/token 纯逻辑 ==")
    standalone._LOGIN_FAILURES.clear()
    standalone._TOKENS.clear()

    check("L-1 空密码本机放行", standalone.check_password("", "", "127.0.0.1") is True)
    check("L-2 空密码非本机拒绝", standalone.check_password("", "", "192.168.1.5") is False)
    check("L-3 IPv6 回环放行", standalone.check_password("", "", "::1") is True)
    check("L-4 IPv4-mapped 放行", standalone.check_password("", "", "::ffff:127.0.0.1") is True)

    standalone._LOGIN_FAILURES.clear()
    check("L-5 密码正确放行", standalone.check_password("pw", "pw", "10.0.0.1") is True)
    check("L-6 密码错误拒绝", standalone.check_password("bad", "pw", "10.0.0.2") is False)
    for i in range(standalone.LOGIN_MAX_FAILURES - 2):  # 累计 4 败（含 L-6）
        standalone.check_password("bad", "pw", "10.0.0.2")
    check("L-7 未达 5 败未锁定", standalone._login_locked_remaining("10.0.0.2") == 0.0)
    standalone.check_password("bad", "pw", "10.0.0.2")  # 第 5 败 -> 锁定
    check("L-8 5 败锁定", standalone._login_locked_remaining("10.0.0.2") > 0)
    check("L-9 锁定期间密码正确也拒绝", standalone.check_password("pw", "pw", "10.0.0.2") is False)
    other = "10.0.0.3"
    check("L-10 锁定按地址隔离", standalone.check_password("bad", "pw", other) is False)
    standalone.check_password("bad", "pw", other)
    standalone.check_password("bad", "pw", other)
    standalone.check_password("bad", "pw", other)
    standalone.check_password("bad", "pw", other)
    check("L-11 其他地址独立锁定", standalone._login_locked_remaining(other) > 0)

    token = standalone._issue_token()
    check("L-12 token 签发可校验", standalone._verify_token(token) is True)
    check("L-13 未知 token 拒绝", standalone._verify_token("fake") is False)

    # start 在无 aiohttp 环境抛 RuntimeError（真机宿主内置 aiohttp，不会触发）
    try:
        import importlib.util

        if importlib.util.find_spec("aiohttp") is None:
            try:
                await standalone.start(FakePlugin(fresh_sandbox(), {}), SANDBOX, "127.0.0.1", 6186)
                check("L-14 无 aiohttp 时 start 报错", False)
            except RuntimeError:
                check("L-14 无 aiohttp 时 start 报错", True)
        else:
            check("L-14 无 aiohttp 时 start 报错（环境有 aiohttp，跳过）", True)
    except Exception as exc:  # noqa: BLE001
        check("L-14 无 aiohttp 时 start 报错", False, str(exc))
    await standalone.stop(None)
    check("L-15 stop(None) 幂等", True)

    # upload 鉴权（评审修复回归）：/api/upload 与其余 /api/* 一致，先 _verify_token
    # 再分发；无 token/无效 token 必须 401，合法 token 才进入 upload 处理
    class _FakeAioWeb:
        @staticmethod
        def json_response(data, status=200):
            return {"status": status, "data": data}

    class _FakePart:
        def __init__(self) -> None:
            self.name = "file"
            self.filename = "l.txt"
            self.headers = {"Content-Type": "text/plain"}
            self._read = False

        async def read_chunk(self, size):
            if self._read:
                return b""
            self._read = True
            return b"hello"

    class _FakeMultipartReader:
        def __init__(self, part) -> None:
            self._part = part

        async def next(self):
            part, self._part = self._part, None
            return part

    class _FakeAioRequest:
        def __init__(self, endpoint, headers=None, query=None, method="POST", content_type="multipart/form-data; boundary=x"):
            self.match_info = {"endpoint": endpoint}
            self.method = method
            self.headers = headers or {}
            self.query = query or {}
            self.content_type = content_type

        async def multipart(self):
            return _FakeMultipartReader(_FakePart())

    sandbox_l = fresh_sandbox()
    set_stub_host_data(sandbox_l)
    plugin_l = make_plugin(sandbox_l)
    auth_headers = {"Authorization": f"Bearer {standalone._issue_token()}"}

    resp = await standalone._handle_api(_FakeAioRequest("upload"), plugin_l, _FakeAioWeb())
    check("L-16 无 token POST /api/upload 401", resp["status"] == 401 and resp["data"]["error"] == "unauthorized", str(resp))
    resp = await standalone._handle_api(_FakeAioRequest("upload", headers={"Authorization": "Bearer bad"}), plugin_l, _FakeAioWeb())
    check("L-17 无效 token 401", resp["status"] == 401 and resp["data"]["error"] == "unauthorized", str(resp))
    resp = await standalone._handle_api(_FakeAioRequest("upload", headers=auth_headers), plugin_l, _FakeAioWeb())
    check("L-18 带 token 上传 2xx（multipart 元数据）", resp["status"] == 200 and resp["data"]["kind"] == "text" and resp["data"]["file_id"].startswith("f_"), str(resp))
    check("L-19 带 token 落盘宿主附件区 + db 注册", bool(plugin_l.context.db.attachments), str(plugin_l.context.db.attachments))
    resp = await standalone._handle_api(_FakeAioRequest("health"), plugin_l, _FakeAioWeb())
    check("L-20 其余 /api/* 端点无 token 依旧 401", resp["status"] == 401, str(resp))

    # v0.3.1：ui/settings 端点已入独立端口路由表（GET/POST 精确匹配）
    import re as _re

    get_match = [name for m, pat, name in standalone._API_ROUTES if m == "GET" and _re.fullmatch(pat, "ui/settings")]
    post_match = [name for m, pat, name in standalone._API_ROUTES if m == "POST" and _re.fullmatch(pat, "ui/settings")]
    check("L-21 GET ui/settings 入表", get_match == ["handle_get_ui_settings"], str(get_match))
    check("L-22 POST ui/settings 入表", post_match == ["handle_post_ui_settings"], str(post_match))
    config_match = [name for m, pat, name in standalone._API_ROUTES if m == "GET" and _re.fullmatch(pat, "config")]
    check("L-23 GET config 入表（v0.3.6）", config_match == ["handle_get_config"], str(config_match))


# ---------------------------------------------------------------------------
# E. routes.py：精确路由注册 / 错误包 / 端点行为
# ---------------------------------------------------------------------------


def test_routes() -> None:
    print("== E. routes 路由表与错误包 ==")
    sandbox = fresh_sandbox()
    chat_service._GENERATIONS.clear()
    plugin = make_plugin(sandbox)
    register = routes.register_routes
    register(plugin)
    registered: dict[str, list[str]] = {}
    handlers: dict[str, object] = {}
    for route, view, methods, _desc in plugin.context.routes:
        registered.setdefault(route, [])
        registered[route].extend(methods)
        handlers[(route, tuple(sorted(methods)))] = view

    expected = {
        "/astrbot_plugin_webui/health": ["GET"],
        "/astrbot_plugin_webui/config": ["GET"],
        "/astrbot_plugin_webui/personas": ["GET"],
        "/astrbot_plugin_webui/conversations": ["GET", "POST"],
        "/astrbot_plugin_webui/conversations/<cid>": ["DELETE"],
        "/astrbot_plugin_webui/conversations/<cid>/delete": ["POST"],
        "/astrbot_plugin_webui/conversations/<cid>/read": ["POST"],
        "/astrbot_plugin_webui/history/<cid>": ["GET"],
        "/astrbot_plugin_webui/send": ["POST"],
        "/astrbot_plugin_webui/stop/<gen_id>": ["POST"],
        "/astrbot_plugin_webui/stream/<gen_id>": ["GET"],
        "/astrbot_plugin_webui/watch": ["GET"],
        "/astrbot_plugin_webui/upload": ["POST"],
        "/astrbot_plugin_webui/files/<file_id>": ["GET"],
        "/astrbot_plugin_webui/ui/settings": ["GET", "POST"],
    }
    check("E1 逐端点精确注册", registered == expected, str(registered))
    check("E2 无 <route> 通配", "/astrbot_plugin_webui/<route>" not in registered)

    async def call(route: str, method: str, **kwargs):
        return await handlers[(route, tuple(sorted([method])))](**kwargs)

    async def _run() -> None:
        # health
        resp = await call("/astrbot_plugin_webui/health", "GET")
        check("E3 health 契约", resp["__type"] == "json" and resp["status"] == 200 and resp["data"] == {"status": "ok", "plugin": "astrbot_plugin_webui", "version": "v9.9.9-test"}, str(resp))

        # personas
        resp = await call("/astrbot_plugin_webui/personas", "GET")
        data = resp["data"]
        check("E4 personas 键", set(data.keys()) == {"image_capable", "personas"} and data["image_capable"] is True)
        by_id = {p["id"]: p for p in data["personas"]}
        check("E5 id==name==persona_id", by_id["p1"]["id"] == by_id["p1"]["name"] == "p1")
        check("E6 预览<=80", len(by_id["p2"]["system_prompt_preview"]) <= 81)
        check("E7 is_default 比对", by_id["p1"]["is_default"] is True and by_id["p2"]["is_default"] is False)
        check("E8 has_tools 语义", (by_id["p1"]["has_tools"], by_id["p2"]["has_tools"], by_id["p3"]["has_tools"]) == (True, False, True))

        # conversations: create
        stub_request.set_json({"persona_id": "p1"})
        resp = await call("/astrbot_plugin_webui/conversations", "POST")
        cid = resp["data"]["cid"]
        check("E9 create -> {cid}", resp["status"] == 200 and re.fullmatch(r"[0-9a-f]{4}", cid) is not None, cid)
        stub_request.set_json({"persona_id": "不存在"})
        resp = await call("/astrbot_plugin_webui/conversations", "POST")
        check("E10 非法 persona 400", resp["status"] == 400 and resp["data"]["error"] == "invalid_request" and resp["data"]["code"] == 400)
        check("E11 错误包形状", set(resp["data"].keys()) == {"code", "error", "message"})
        stub_request.set_json(None)
        resp = await call("/astrbot_plugin_webui/conversations", "POST")
        check("E12 非 JSON body 400", resp["status"] == 400 and resp["data"]["error"] == "invalid_request")

        # cid 空间耗尽 -> 契约错误包（_endpoint 显式映射 CidGenerationError，
        # 不走兜底 500：无堆栈、slug 语义化）
        await plugin.context.db.create_platform_session(
            creator="astrbot_plugin_webui", platform_id="webchat", session_id="deaf", is_group=0
        )
        occupied_session = plugin.context.db.platform_sessions["deaf"]
        conversation_service._RESERVED_CIDS.discard("deaf")  # 隔离随机测试可能撞上的登记
        orig_seed = conversation_service.new_cid_seed
        conversation_service.new_cid_seed = lambda: "deaf"
        try:
            stub_request.set_json({"persona_id": None})
            resp = await call("/astrbot_plugin_webui/conversations", "POST")
        finally:
            conversation_service.new_cid_seed = orig_seed
        check(
            "E12b cid 耗尽映射契约错误包",
            resp["status"] == 500 and set(resp["data"].keys()) == {"code", "error", "message"}
            and resp["data"]["code"] == 500 and resp["data"]["error"] == "cid_exhausted"
            and "耗尽" in resp["data"]["message"],
            str(resp["data"]),
        )
        check("E12c 耗尽路径不落库", plugin.context.db.platform_sessions["deaf"] is occupied_session)
        plugin.context.db.platform_sessions.pop("deaf")

        # conversations: list + busy + gen_id
        stub_request.set_json(None)
        resp = await call("/astrbot_plugin_webui/conversations", "GET")
        items = resp["data"]["conversations"]
        check("E13 会话列表 busy/gen_id 键", all(set(i.keys()) == {"cid", "title", "persona_id", "updated_at", "last_excerpt", "last_read_at", "busy", "gen_id"} for i in items), str(items[0].keys() if items else None))
        check("E13b 无任务时 gen_id null", all(i["gen_id"] is None and i["busy"] is False for i in items))
        chat_service._GENERATIONS["fake-gen"] = {"gen_id": "fake-gen", "cid": cid, "task": None, "buffer": sse.new_buffer(), "waiters": set(), "finished": False, "finished_at": None, "last_seq": -1}
        resp = await call("/astrbot_plugin_webui/conversations", "GET")
        items = resp["data"]["conversations"]
        busy_map = {i["cid"]: i["busy"] for i in items}
        gen_map = {i["cid"]: i["gen_id"] for i in items}
        check("E14 busy=该 cid 有进行中任务", busy_map.get(cid) is True)
        check("E14b 有任务项 gen_id 一致", gen_map.get(cid) == "fake-gen" and busy_map.get(cid) is True, str(gen_map))
        check("E14c 其余会话 gen_id null", all(v is None for k, v in gen_map.items() if k != cid))
        chat_service._GENERATIONS.clear()

        # history（新会话读平台历史；桩 db 空历史 -> 空 messages）
        stub_request.set_query([("page", "1"), ("size", "999")])
        resp = await call("/astrbot_plugin_webui/history/<cid>", "GET", cid=cid)
        data = resp["data"]
        check("E15 history 契约键", set(data.keys()) == {"cid", "page", "size", "total", "has_more", "messages"})
        check("E16 size 上限 100", data["size"] == 100)
        stub_request.set_query([("page", "0")])
        resp = await call("/astrbot_plugin_webui/history/<cid>", "GET", cid=cid)
        check("E17 page<1 钳制", resp["data"]["page"] == 1)
        stub_request.set_query([])
        resp = await call("/astrbot_plugin_webui/history/<cid>", "GET", cid="missing")
        check("E18 未知会话 404", resp["status"] == 404 and resp["data"]["error"] == "not_found")

        # send 校验
        stub_request.set_json({"cid": cid, "text": "", "file_ids": []})
        resp = await call("/astrbot_plugin_webui/send", "POST")
        check("E19 空内容 400", resp["status"] == 400 and resp["data"]["error"] == "invalid_request")
        stub_request.set_json({"cid": cid, "text": "带附件", "file_ids": ["f_x"]})
        resp = await call("/astrbot_plugin_webui/send", "POST")
        check("E20 未知 file_ids 明确 400", resp["status"] == 400)
        stub_request.set_json({"cid": "missing", "text": "hi"})
        resp = await call("/astrbot_plugin_webui/send", "POST")
        check("E21 未知 cid 404", resp["status"] == 404 and resp["data"]["error"] == "not_found")

        # send 正常（桩 webchat 队列注入成功；排水阻塞等待载荷，任务保持进行中）
        stub_request.set_json({"cid": cid, "text": "你好"})
        resp = await call("/astrbot_plugin_webui/send", "POST")
        gen_id = resp["data"].get("gen_id", "")
        check("E22 send 恒 200 {gen_id}", resp["status"] == 200 and len(gen_id) == 32)
        stub_request.set_json({"cid": cid, "text": "第二条"})
        resp = await call("/astrbot_plugin_webui/send", "POST")
        check("E23 session_busy 409", resp["status"] == 409 and resp["data"]["error"] == "session_busy" and resp["data"]["code"] == 409)

        # stop（先落终态，不再取消消费任务）
        stub_request.set_json(None)
        resp = await call("/astrbot_plugin_webui/stop/<gen_id>", "POST", gen_id=gen_id)
        check("E24 stop -> ok/stopped", resp["status"] == 200 and resp["data"] == {"ok": True, "stopped": True})
        ok_stopped = await wait_for(lambda: any(e["event"] == "stopped" for e in chat_service._GENERATIONS.get(gen_id, {}).get("buffer", [])))
        check("E24b stopped 终态已入缓冲", ok_stopped)
        resp = await call("/astrbot_plugin_webui/stop/<gen_id>", "POST", gen_id=gen_id)
        check("E25 已结束 stop 404", resp["status"] == 404)

        stream_resp = await call("/astrbot_plugin_webui/stream/<gen_id>", "GET", gen_id=gen_id)
        check("E26 stream 200 + event-stream", stream_resp["__type"] == "stream" and stream_resp["status"] == 200 and stream_resp["content_type"] == "text/event-stream", str(stream_resp))

        # stream 内容重放（消费 SSE 生成器；终态后关流）
        frames: list[str] = []
        async for frame in stream_resp["content"]:
            frames.append(frame)
        check("E28 SSE 帧含终态", any("event: stopped" in f for f in frames))
        check("E29 SSE data 含 seq", all('"seq": ' in f for f in frames))

        resp = await call("/astrbot_plugin_webui/stream/<gen_id>", "GET", gen_id="missing")
        check("E27 未知 gen stream 404", resp["status"] == 404)

        # delete（POST 别名）幂等 + 级联（取消消费任务 + 宿主级联）
        stub_request.set_json(None)
        resp = await call("/astrbot_plugin_webui/conversations/<cid>/delete", "POST", cid=cid)
        check("E30 delete 别名 ok", resp["status"] == 200 and resp["data"] == {"ok": True})
        resp2 = await call("/astrbot_plugin_webui/conversations/<cid>/delete", "POST", cid=cid)
        check("E31 delete 幂等", resp2["status"] == 200)
        check("E32 级联删宿主会话", umo_of(cid) in plugin.context.conversation_manager.deleted_by_user)
        check("E33 级联删 platform_session", cid in plugin.context.db.deleted_sessions)
        check("E34 DELETE 等价", (await call("/astrbot_plugin_webui/conversations/<cid>", "DELETE", cid=cid))["status"] == 200)
        ok_task_done = await wait_for(lambda: chat_service._GENERATIONS.get(gen_id, {}).get("task") is None or chat_service._GENERATIONS[gen_id]["task"].done())
        check("E35 消费任务已随删除取消", ok_task_done)

        # 端到端：POST send -> 注入 -> 脚本化排水 -> done + bot 平台历史
        stub_request.set_json({"persona_id": None})
        resp = await call("/astrbot_plugin_webui/conversations", "POST")
        cid2 = resp["data"]["cid"]
        stub_request.set_json({"cid": cid2, "text": "端到端"})
        resp = await call("/astrbot_plugin_webui/send", "POST")
        gen2 = resp["data"]["gen_id"]
        await feed_frames(gen2, _std_frames(gen2))
        entry2 = chat_service._GENERATIONS[gen2]
        check("E36 send→注入→排水→done 全链", await wait_for(lambda: entry2["task"].done() and any(e["event"] == "done" for e in entry2["buffer"]), timeout=10))
        check("E37 done 后 active=None", chat_service.active_generation_id(cid2) is None)
        check("E38 bot 平台历史落库", any(r.content.get("type") == "bot" for r in plugin.context.message_history_manager.rows))
        check("E39 队列已清理", gen2 not in _stub_queue_mgr().back_queues)

        # ── v0.3.1 UI 设置端点（GET/POST ui/settings；头像落盘 User_head/LLM_head.png） ──
        import base64 as _base64

        stub_request.set_json(None)
        resp = await call("/astrbot_plugin_webui/ui/settings", "GET")
        check("E40 GET ui/settings 空态", resp["status"] == 200 and resp["data"]["settings"] == {"avatarUser": "", "avatarAssistant": ""}, str(resp))
        png_url = "data:image/png;base64," + _base64.b64encode(b"fakepng").decode("ascii")
        stub_request.set_json({"compact": True, "flowWidth": "wide", "avatarUser": png_url, "avatarAssistant": ""})
        resp = await call("/astrbot_plugin_webui/ui/settings", "POST")
        check("E41 POST ui/settings ok", resp["status"] == 200 and resp["data"]["ok"] is True, str(resp))
        check("E42 头像落盘固定文件名", (sandbox / "User_head.png").is_file() and not (sandbox / "LLM_head.png").exists())
        check("E43 响应回填头像与设置", resp["data"]["settings"]["avatarUser"] == png_url and resp["data"]["settings"]["compact"] is True and resp["data"]["settings"]["flowWidth"] == "wide", str(resp["data"]))
        stub_request.set_json(None)
        resp = await call("/astrbot_plugin_webui/ui/settings", "GET")
        check("E44 GET 从文件回填头像", resp["data"]["settings"]["avatarUser"] == png_url and resp["data"]["settings"]["compact"] is True and resp["data"]["settings"]["avatarAssistant"] == "", str(resp["data"]))
        stored = json.loads((sandbox / "ui_settings.json").read_text(encoding="utf-8"))
        check("E45 设置 JSON 不落头像数据", stored["avatarUser"] == "" and stored["compact"] is True, str(stored))
        stub_request.set_json({"avatarUser": "data:image/jpeg;base64,AAAA"})
        resp = await call("/astrbot_plugin_webui/ui/settings", "POST")
        check("E46 非 PNG data URL 400", resp["status"] == 400 and resp["data"]["error"] == "invalid_request", str(resp))
        stub_request.set_json({"avatarUser": 123})
        resp = await call("/astrbot_plugin_webui/ui/settings", "POST")
        check("E47 非字符串头像 400", resp["status"] == 400 and resp["data"]["error"] == "invalid_request")
        stub_request.set_json({"compact": False, "avatarUser": ""})
        resp = await call("/astrbot_plugin_webui/ui/settings", "POST")
        check("E48 空串清除头像删文件", resp["status"] == 200 and resp["data"]["settings"]["avatarUser"] == "" and not (sandbox / "User_head.png").exists(), str(resp))
        stub_request.set_json({"compact": False})
        resp = await call("/astrbot_plugin_webui/ui/settings", "POST")
        check("E49 头像键缺省按空串处理", resp["status"] == 200 and resp["data"]["settings"]["avatarUser"] == "" and resp["data"]["settings"]["compact"] is False)

        # ── v0.3.6 展示配置端点（GET config → user_display_name，实时读配置） ──
        stub_request.set_json(None)
        resp = await call("/astrbot_plugin_webui/config", "GET")
        check("E50 GET config 默认 USER", resp["status"] == 200 and resp["data"]["user_display_name"] == "USER", str(resp))
        plugin.config["user_display_name"] = "泡泡"
        resp = await call("/astrbot_plugin_webui/config", "GET")
        check("E51 GET config 实时读配置", resp["status"] == 200 and resp["data"]["user_display_name"] == "泡泡", str(resp))
        plugin.config["user_display_name"] = "USER"

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# K. routes：upload / files 端点 + send 附件链路 + 级联删除
# ---------------------------------------------------------------------------


async def _test_routes_attachments() -> None:
    print("== K. routes 附件端点与 send 附件链路 ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    # 桩宿主数据路径注入沙盒（handle_upload 落点 = <stub data>/attachments/）
    from astrbot.core.utils import astrbot_path as stub_astrbot_path

    stub_astrbot_path.set_stub_data_path(sandbox / "hostdata")
    config = {"attachment_text_whitelist": ["txt", "md"], "upload_image_max_mb": 1, "upload_text_max_kb": 200}
    plugin = make_plugin(sandbox, config=config)

    register = routes.register_routes
    register(plugin)
    handlers: dict[tuple[str, tuple[str, ...]], object] = {}
    for route, view, methods, _desc in plugin.context.routes:
        handlers[(route, tuple(sorted(methods)))] = view

    async def call(route: str, method: str, **kwargs):
        return await handlers[(route, tuple(sorted([method])))](**kwargs)

    # upload：无文件 400
    stub_request.set_files({})
    resp = await call("/astrbot_plugin_webui/upload", "POST")
    check("K-1 无文件 400", resp["status"] == 400 and resp["data"]["error"] == "invalid_request")

    # upload：文本
    text_upload = FakeUpload("a.md", "text/markdown", "# 标题\n附件正文".encode("utf-8"))
    stub_request.set_files({"file": text_upload})
    resp = await call("/astrbot_plugin_webui/upload", "POST")
    check("K-2 upload 文本 200 元数据", resp["status"] == 200 and resp["data"]["kind"] == "text" and resp["data"]["file_id"].startswith("f_"), str(resp["data"]))
    fid_text = resp["data"]["file_id"]
    check("K-2b 落盘 stub 宿主附件区", text_upload.saved_to is not None and text_upload.saved_to.parent == sandbox / "hostdata" / "attachments", str(text_upload.saved_to))

    # upload：图片（无 PIL 环境 preview 允许 None；真机为 data URL）
    png_upload = FakeUpload("b.png", "image/png", b"\x89PNG fake")
    stub_request.set_files({"file": png_upload})
    resp = await call("/astrbot_plugin_webui/upload", "POST")
    check("K-3 upload 图片元数据", resp["status"] == 200 and resp["data"]["kind"] == "image" and resp["data"]["mime"] == "image/png" and "truncated" not in resp["data"])
    fid_img = resp["data"]["file_id"]
    check("K-3b db 注册取得 attachment_id", bool(plugin.context.db.attachments), str(plugin.context.db.attachments))

    # upload：白名单外 415 / 图片超限 413
    stub_request.set_files({"file": FakeUpload("x.exe", "application/x-msdownload", b"MZ")})
    resp = await call("/astrbot_plugin_webui/upload", "POST")
    check("K-4 415 unsupported_media_type", resp["status"] == 415 and resp["data"]["error"] == "unsupported_media_type" and resp["data"]["code"] == 415)
    stub_request.set_files({"file": FakeUpload("big.png", "image/png", b"x" * (1024 * 1024 + 64))})
    resp = await call("/astrbot_plugin_webui/upload", "POST")
    check("K-5 413 payload_too_large", resp["status"] == 413 and resp["data"]["error"] == "payload_too_large")

    # files/<file_id>：原文件 + 404
    stub_request.set_files({})
    resp = await call("/astrbot_plugin_webui/files/<file_id>", "GET", file_id=fid_img)
    check("K-6 files 返回 file_response", resp["__type"] == "file" and resp["path"].endswith(".png") and resp["filename"] is None, str(resp))
    resp = await call("/astrbot_plugin_webui/files/<file_id>", "GET", file_id="f_missing")
    check("K-7 未知 file_id 404", resp["status"] == 404)

    # send + file_ids 端到端（v0.2 内核：附件按 attachment_id 注入，宿主管道消费）
    stub_request.set_json({"persona_id": None})
    resp = await call("/astrbot_plugin_webui/conversations", "POST")
    cid = resp["data"]["cid"]
    stub_request.set_json({"cid": cid, "text": "看看这两个附件", "file_ids": [fid_text, fid_img]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    gen_id = resp["data"].get("gen_id", "")
    check("K-8 send 恒 200 {gen_id}", resp["status"] == 200 and len(gen_id) == 32)

    # 注入 payload parts 校验（经桩队列捕获；等生成任务完成注入三步）
    check("K-8b 注入落地", await wait_for(lambda: cid in _stub_queue_mgr().queues and bool(plugin.context.message_history_manager.rows), timeout=2))
    queued = await asyncio.wait_for(_stub_queue_mgr().queues[cid].get(), timeout=2)
    payload = queued[2]
    types = [p["type"] for p in payload["message"]]
    check("K-9 payload parts 含 plain+image+file", types[0] == "plain" and "image" in types and "file" in types, str(types))
    full_img = await attachment_service.get_file(plugin.data_dir(), fid_img)
    img_part = next(p for p in payload["message"] if p["type"] == "image")
    check("K-10 image part 携带 attachment_id+path", img_part.get("attachment_id") == full_img["attachment_id"] and "path" in img_part, str(img_part))

    # 排水收尾（空 end：无 bot 行），断言任务收尾与队列纪律
    await feed_frames(gen_id, [{"type": "end", "data": "", "streaming": False, "message_id": gen_id}])
    entry = chat_service._GENERATIONS[gen_id]
    check("K-11 排水收尾", await wait_for(lambda: entry["task"].done(), timeout=5))

    # 用户平台历史：媒体 parts 落库（path 剥除）；索引引用绑定
    user_rows = [r for r in plugin.context.message_history_manager.rows if r.content.get("type") == "user"]
    media_parts = [p for p in user_rows[0].content["message"] if p["type"] in ("image", "file")]
    check("K-12 用户媒体 parts 落库且剥 path", len(media_parts) == 2 and all("path" not in p and p.get("attachment_id") for p in media_parts), str(media_parts))
    bound_text = await attachment_service.get_file(plugin.data_dir(), fid_text)
    bound_img = await attachment_service.get_file(plugin.data_dir(), fid_img)
    check("K-13 索引引用绑定 cid", bound_text["cid"] == cid and bound_img["cid"] == cid)

    # history 端点：attachments 经索引反查（与用户消息 attachments 同构）
    stub_request.set_query([("page", "1"), ("size", "30")])
    resp = await call("/astrbot_plugin_webui/history/<cid>", "GET", cid=cid)
    msgs = resp["data"]["messages"]
    check("K-14 history user attachments 反查", [a["file_id"] for a in msgs[0].get("attachments") or []] == [fid_text, fid_img], str(msgs[0]))

    # send：未知 file_id 400；仅附件无文本 200
    stub_request.set_json({"cid": cid, "text": "", "file_ids": ["f_missing"]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    check("K-15 未知 file_id 400", resp["status"] == 400)
    stub_request.set_json({"cid": cid, "text": "", "file_ids": [fid_text]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    gen2 = resp["data"]["gen_id"]
    check("K-16 纯附件发送 200", resp["status"] == 200 and len(gen2) == 32)
    await feed_frames(gen2, [{"type": "end", "data": "", "streaming": False, "message_id": gen2}])
    check("K-16b 纯附件任务收尾", await wait_for(lambda: chat_service._GENERATIONS[gen2]["task"].done(), timeout=5))

    # 删除会话级联：附件 db 行 + 磁盘 + 索引 + 平台历史 + 队列
    db_count_before = len(plugin.context.db.attachments)
    stub_request.set_json(None)
    resp = await call("/astrbot_plugin_webui/conversations/<cid>/delete", "POST", cid=cid)
    check("K-17 删除会话 ok", resp["status"] == 200 and resp["data"] == {"ok": True})
    check("K-18 附件索引级联删除", await attachment_service.get_file(plugin.data_dir(), fid_text) is None and await attachment_service.get_file(plugin.data_dir(), fid_img) is None)
    check("K-19 附件磁盘删除", not text_upload.saved_to.exists() and not png_upload.saved_to.exists())
    check("K-20 db 附件行级联删除", len(plugin.context.db.attachments) == db_count_before - 2, str(len(plugin.context.db.attachments)))
    check("K-21 平台历史清空", plugin.context.message_history_manager.rows == [])
    check("K-22 级联 offset_sec=99999999", any(d["offset_sec"] == 99999999 and d["user_id"] == cid for d in plugin.context.message_history_manager.deleted_offsets))
    check("K-23 remove_queues", cid not in _stub_queue_mgr().queues)


# ---------------------------------------------------------------------------
# U. 用户侧分段契约（v0.6.1）：合并发送 = 1 条用户展示历史行（单换行合并正文
# + content.segments 元数据）→ 历史回读透传 segments（前端按显式数组重切气泡，
# 绝不按换行反推）；非法 segments 400 拒绝且不写库/不占位；session_busy 不回归
# ---------------------------------------------------------------------------


async def _wait_user_injected(gen_id: str, cid: str, hm: FakeHistoryManager) -> bool:
    """等待生成任务完成注入三步（平台历史 + back_queue + 会话队列 put）。"""
    mgr = _stub_queue_mgr()
    return await wait_for(
        lambda: gen_id in mgr.back_queues and cid in mgr.queues
        and mgr.queues[cid].qsize() >= 1 and bool(hm.rows),
        timeout=2,
    )


async def _finish_user_generation(gen_id: str) -> None:
    """喂 end 帧并等待生成任务收尾（U 组测试辅助，保持队列纪律可断言）。"""
    await feed_frames(gen_id, [{"type": "end", "data": "", "streaming": False, "message_id": gen_id}])
    await asyncio.wait_for(chat_service._GENERATIONS[gen_id]["task"], timeout=5)


def _u_route_handlers(plugin: FakePlugin) -> dict[tuple[str, tuple[str, ...]], object]:
    """注册路由并返回 {(route, sorted(methods)): view} 表（U 组测试辅助）。"""
    routes.register_routes(plugin)
    handlers: dict[tuple[str, tuple[str, ...]], object] = {}
    for route, view, methods, _desc in plugin.context.routes:
        handlers[(route, tuple(sorted(methods)))] = view
    return handlers


async def _test_user_segments_contract() -> None:
    print("== U. 用户侧分段契约（合并发送 → 单换行合并行 + segments 元数据 → 历史回读透传） ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    handlers = _u_route_handlers(plugin)

    async def call(route: str, method: str, **kwargs):
        return await handlers[(route, tuple(sorted([method])))](**kwargs)

    async def new_cid() -> str:
        stub_request.set_json({"persona_id": None})
        resp = await call("/astrbot_plugin_webui/conversations", "POST")
        return resp["data"]["cid"]

    mgr = _stub_queue_mgr()
    hm = plugin.context.message_history_manager

    # —— 纯函数契约 ——
    try:
        user_segments.normalize_user_segments("123")
        check("U0-1 normalize 非 list 抛 InvalidSegmentsError", False)
    except user_segments.InvalidSegmentsError:
        check("U0-1 normalize 非 list 抛 InvalidSegmentsError", True)
    check(
        "U0-2 normalize strip/去空/保留段内换行",
        user_segments.normalize_user_segments([" a\nb ", " ", "\n"]) == ["a\nb"],
        str(user_segments.normalize_user_segments([" a\nb ", " ", "\n"])),
    )
    check(
        "U0-3 canonical 单换行 join + effective 不足 2 段为 None",
        user_segments.canonical_segment_text(["a", "b"]) == "a\nb"
        and user_segments.effective_user_segments([" ", "only"]) is None
        and user_segments.effective_user_segments(None) is None
        and user_segments.effective_user_segments(["a", "b"]) == ["a", "b"],
    )

    # —— U1 基本契约：POST /send segments=["123","456"] ——
    cid = await new_cid()
    stub_request.set_json({"cid": cid, "text": "123\n456", "file_ids": [], "segments": ["123", "456"]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    gen_id = resp["data"].get("gen_id", "") if isinstance(resp["data"], dict) else ""
    check("U1-1 POST /send 带 segments 返回 200 + gen_id", resp["status"] == 200 and len(gen_id) == 32, str(resp))
    check("U1-2 注入三步落地", await _wait_user_injected(gen_id, cid, hm))
    check("U1-3 会话队列只收到 1 次 put", mgr.queues[cid].qsize() == 1, str(mgr.queues[cid].qsize()))
    creator, qcid, payload = await asyncio.wait_for(mgr.queues[cid].get(), timeout=2)
    check(
        "U1-4 队列 tuple 形状 + payload.message_id=gen_id",
        creator == "astrbot_plugin_webui" and qcid == cid and payload["message_id"] == gen_id,
        str(payload)[:200],
    )
    check(
        "U1-5 payload 首 plain part text == '123\\n456'（prompt 无分段标记）",
        payload["message"][0] == {"type": "plain", "text": "123\n456"}
        and [p["type"] for p in payload["message"]] == ["plain"],
        str(payload["message"]),
    )
    check("U1-6 payload.turn_id 非空", isinstance(payload.get("turn_id"), str) and bool(payload["turn_id"]))
    user_rows = [r for r in hm.rows if r.content.get("type") == "user"]
    check("U1-7 用户平台展示历史只新增 1 行", len(hm.rows) == 1 and len(user_rows) == 1, str(len(hm.rows)))
    row_content = user_rows[0].content
    check(
        "U1-8 历史行 content.type=user 且 plain 拼接 == '123\\n456'",
        row_content.get("type") == "user"
        and pipeline_bridge.collect_plain_text_from_message_parts(row_content["message"]) == "123\n456",
        str(row_content),
    )
    check(
        "U1-9 历史行 content.segments == ['123','456']",
        row_content.get("segments") == ["123", "456"],
        str(row_content.get("segments")),
    )
    check("U1-10 turn_id 与队列 payload 一致", user_rows[0].turn_id == payload["turn_id"], f"{user_rows[0].turn_id} != {payload['turn_id']}")
    hist = await conversation_service.page_history(plugin.context, sandbox, cid, 1, 30)
    msgs = hist["messages"]
    check(
        "U1-11 page_history 回读：role=user、text='123\\n456'、segments=['123','456']",
        len(msgs) == 1 and msgs[0]["text"] == "123\n456"
        and msgs[0].get("segments") == ["123", "456"] and msgs[0]["role"] == "user",
        str(msgs),
    )
    check(
        "U1-12 user 历史行不含 bot 专属字段",
        not any(k in msgs[0] for k in ("reasoning", "tools", "usage", "stats")),
        str(msgs[0].keys()),
    )
    await _finish_user_generation(gen_id)
    check("U1-13 收尾：back_queue 清理 + active=None", gen_id not in mgr.back_queues and chat_service.active_generation_id(cid) is None)

    # —— U2 段内换行保留（不被拆段）——
    cid2 = await new_cid()
    before = len(hm.rows)
    stub_request.set_json({"cid": cid2, "text": "ignored", "file_ids": [], "segments": ["line1\nline2", "next"]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    gen2 = resp["data"].get("gen_id", "")
    check("U2-0 段内换行情景发送 200", resp["status"] == 200 and len(gen2) == 32, str(resp))
    await _wait_user_injected(gen2, cid2, hm)
    payload2 = (await asyncio.wait_for(mgr.queues[cid2].get(), timeout=2))[2]
    row2 = [r for r in hm.rows[before:] if r.content.get("type") == "user"][0]
    check(
        "U2-1 段内换行保留：segments 精确 2 段（不被拆成 3 段）",
        row2.content.get("segments") == ["line1\nline2", "next"] and len(row2.content["segments"]) == 2,
        str(row2.content.get("segments")),
    )
    check(
        "U2-2 正文 = 'line1\\nline2\\nnext'（历史与 prompt 同源）",
        pipeline_bridge.collect_plain_text_from_message_parts(row2.content["message"]) == "line1\nline2\nnext"
        and payload2["message"][0]["text"] == "line1\nline2\nnext",
        str(payload2["message"][0]),
    )
    await _finish_user_generation(gen2)

    # —— U2b 首尾空白规范化 ——
    cid3 = await new_cid()
    before = len(hm.rows)
    stub_request.set_json({"cid": cid3, "text": "x", "file_ids": [], "segments": [" 123 ", " 456 "]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    gen3 = resp["data"].get("gen_id", "")
    check("U2b-0 首尾空白情景发送 200", resp["status"] == 200 and len(gen3) == 32, str(resp))
    await _wait_user_injected(gen3, cid3, hm)
    payload3 = (await asyncio.wait_for(mgr.queues[cid3].get(), timeout=2))[2]
    row3 = [r for r in hm.rows[before:] if r.content.get("type") == "user"][0]
    check(
        "U2b-1 首尾空白规范化：正文 '123\\n456' + 元数据 ['123','456']",
        row3.content.get("segments") == ["123", "456"]
        and pipeline_bridge.collect_plain_text_from_message_parts(row3.content["message"]) == "123\n456"
        and payload3["message"][0]["text"] == "123\n456",
        str(row3.content),
    )
    await _finish_user_generation(gen3)

    # —— U3 body.text 与 segments 不一致：以 segments 派生正文为准 ——
    cid4 = await new_cid()
    before = len(hm.rows)
    stub_request.set_json({"cid": cid4, "text": "garbage", "file_ids": [], "segments": ["甲", "乙"]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    gen4 = resp["data"].get("gen_id", "")
    await _wait_user_injected(gen4, cid4, hm)
    payload4 = (await asyncio.wait_for(mgr.queues[cid4].get(), timeout=2))[2]
    row4 = [r for r in hm.rows[before:] if r.content.get("type") == "user"][0]
    hist4 = await conversation_service.page_history(plugin.context, sandbox, cid4, 1, 30)
    check(
        "U3-1 text 不一致时以 '\\n'.join(segments) 为准（历史+prompt+回读）",
        pipeline_bridge.collect_plain_text_from_message_parts(row4.content["message"]) == "甲\n乙"
        and row4.content.get("segments") == ["甲", "乙"]
        and payload4["message"][0]["text"] == "甲\n乙"
        and hist4["messages"][0]["text"] == "甲\n乙"
        and hist4["messages"][0].get("segments") == ["甲", "乙"],
        str((row4.content, payload4["message"], hist4["messages"])),
    )
    await _finish_user_generation(gen4)

    cid5 = await new_cid()
    before = len(hm.rows)
    stub_request.set_json({"cid": cid5, "text": "123\n\n456", "file_ids": [], "segments": ["123", "456"]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    gen5 = resp["data"].get("gen_id", "")
    await _wait_user_injected(gen5, cid5, hm)
    await asyncio.wait_for(mgr.queues[cid5].get(), timeout=2)
    row5 = [r for r in hm.rows[before:] if r.content.get("type") == "user"][0]
    check(
        "U3-2 旧 \\n\\n 拼接正文被规范为单换行",
        pipeline_bridge.collect_plain_text_from_message_parts(row5.content["message"]) == "123\n456"
        and row5.content.get("segments") == ["123", "456"],
        str(row5.content),
    )
    await _finish_user_generation(gen5)

    # —— U4 单段 / 未传 segments 负向用例：不写 segments 元数据 ——
    for idx, (seg_payload, text, expected_text) in enumerate(
        [
            (["123"], "123", "123"),
            ([], "单段正文", "单段正文"),
            ([" ", "123"], "123", "123"),
        ],
        start=1,
    ):
        cid_n = await new_cid()
        before = len(hm.rows)
        body = {"cid": cid_n, "text": text, "file_ids": [], "segments": seg_payload}
        stub_request.set_json(body)
        resp = await call("/astrbot_plugin_webui/send", "POST")
        gen_n = resp["data"].get("gen_id", "")
        ok_send = resp["status"] == 200 and len(gen_n) == 32
        injected = await _wait_user_injected(gen_n, cid_n, hm) if ok_send else False
        check(f"U4-{idx}a 不足 2 段发送 200", ok_send, str(resp))
        if injected:
            await asyncio.wait_for(mgr.queues[cid_n].get(), timeout=2)
        row_n = [r for r in hm.rows[before:] if r.content.get("type") == "user"]
        hist_n = await conversation_service.page_history(plugin.context, sandbox, cid_n, 1, 30)
        check(
            f"U4-{idx}b 不足 2 段不写 content.segments 且正文沿用原 text",
            len(row_n) == 1 and "segments" not in row_n[0].content
            and pipeline_bridge.collect_plain_text_from_message_parts(row_n[0].content["message"]) == expected_text
            and "segments" not in hist_n["messages"][0]
            and hist_n["messages"][0]["text"] == expected_text,
            str((row_n[0].content if row_n else None, hist_n["messages"])),
        )
        if ok_send:
            await _finish_user_generation(gen_n)

    # 单条 text 含换行（Shift+Enter，未传 segments）：保留原换行、不写 segments
    cid6 = await new_cid()
    before = len(hm.rows)
    stub_request.set_json({"cid": cid6, "text": "第一行\n第二行", "file_ids": []})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    gen6 = resp["data"].get("gen_id", "")
    await _wait_user_injected(gen6, cid6, hm)
    await asyncio.wait_for(mgr.queues[cid6].get(), timeout=2)
    row6 = [r for r in hm.rows[before:] if r.content.get("type") == "user"][0]
    hist6 = await conversation_service.page_history(plugin.context, sandbox, cid6, 1, 30)
    check(
        "U4-4 单条 text 含换行（未传 segments）：正文保留换行、无 segments 元数据",
        pipeline_bridge.collect_plain_text_from_message_parts(row6.content["message"]) == "第一行\n第二行"
        and "segments" not in row6.content
        and hist6["messages"][0]["text"] == "第一行\n第二行"
        and "segments" not in hist6["messages"][0],
        str((row6.content, hist6["messages"])),
    )
    await _finish_user_generation(gen6)

    check(
        "U4-5 全部生成收尾无残留",
        all(gen not in mgr.back_queues for gen in (gen_id, gen2, gen3, gen4, gen5, gen6))
        and chat_service._active_count() == 0,
    )
    stub_request.set_json(None)


async def _test_user_segments_attachments() -> None:
    print("== U. 用户侧分段 + 附件（展示历史剥 path、page_history attachments/segments 完整） ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    set_stub_host_data(sandbox)
    config = {"attachment_text_whitelist": ["txt", "md"], "upload_image_max_mb": 1, "upload_text_max_kb": 200}
    plugin = make_plugin(sandbox, config=config)
    handlers = _u_route_handlers(plugin)

    async def call(route: str, method: str, **kwargs):
        return await handlers[(route, tuple(sorted([method])))](**kwargs)

    mgr = _stub_queue_mgr()
    hm = plugin.context.message_history_manager

    upload = FakeUpload("u.md", "text/markdown", "附件正文\n第二行".encode("utf-8"))
    stub_request.set_files({"file": upload})
    resp = await call("/astrbot_plugin_webui/upload", "POST")
    fid = resp["data"].get("file_id", "")
    check("U5-0 附件上传取得 file_id", resp["status"] == 200 and fid.startswith("f_"), str(resp))
    stub_request.set_files({})

    stub_request.set_json({"persona_id": None})
    resp = await call("/astrbot_plugin_webui/conversations", "POST")
    cid = resp["data"]["cid"]
    stub_request.set_json({"cid": cid, "text": "ignored", "file_ids": [fid], "segments": ["看附件", "另一段"]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    gen = resp["data"].get("gen_id", "")
    check("U5-1 附件 + segments 发送 200", resp["status"] == 200 and len(gen) == 32, str(resp))
    check("U5-2 注入落地", await _wait_user_injected(gen, cid, hm))
    payload = (await asyncio.wait_for(mgr.queues[cid].get(), timeout=2))[2]
    queue_media = [p for p in payload["message"] if p.get("type") in ("image", "file")]
    check(
        "U5-3 队列 payload plain 权威正文 + 媒体 part 保留 path",
        payload["message"][0] == {"type": "plain", "text": "看附件\n另一段"}
        and len(queue_media) == 1 and "path" in queue_media[0],
        str(payload["message"]),
    )
    user_rows = [r for r in hm.rows if r.content.get("type") == "user"]
    content = user_rows[0].content
    media = [p for p in content["message"] if p.get("type") in ("image", "file")]
    check(
        "U5-4 展示历史含 plain 文本 + 媒体 part（path 已剥）",
        pipeline_bridge.collect_plain_text_from_message_parts(content["message"]) == "看附件\n另一段"
        and len(media) == 1 and "path" not in media[0] and media[0].get("attachment_id"),
        str(content),
    )
    check("U5-5 展示历史 content.segments 正确", content.get("segments") == ["看附件", "另一段"], str(content.get("segments")))
    hist = await conversation_service.page_history(plugin.context, sandbox, cid, 1, 30)
    msg = next(m for m in hist["messages"] if m["role"] == "user")
    check(
        "U5-6 page_history attachments 非空 + text/segments 正确",
        [a.get("file_id") for a in msg.get("attachments") or []] == [fid]
        and msg["text"] == "看附件\n另一段"
        and msg.get("segments") == ["看附件", "另一段"],
        str(msg),
    )
    await _finish_user_generation(gen)
    check("U5-7 收尾：队列清理 + active=None", gen not in mgr.back_queues and chat_service.active_generation_id(cid) is None)
    stub_request.set_json(None)


async def _test_user_segments_rejections() -> None:
    print("== U. 非法 segments 拒绝（400 invalid_segments / 不写库 / 不占位 / 不卡 busy） ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    handlers = _u_route_handlers(plugin)

    async def call(route: str, method: str, **kwargs):
        return await handlers[(route, tuple(sorted([method])))](**kwargs)

    mgr = _stub_queue_mgr()
    hm = plugin.context.message_history_manager
    stub_request.set_json({"persona_id": None})
    resp = await call("/astrbot_plugin_webui/conversations", "POST")
    cid = resp["data"]["cid"]

    invalid_cases = [
        ("U6-1 非数组 segments", {"cid": cid, "text": "x", "file_ids": [], "segments": "123"}, "invalid_segments"),
        ("U6-2 含非字符串项", {"cid": cid, "text": "x", "file_ids": [], "segments": ["a", 2]}, "invalid_segments"),
        ("U6-3 超 50 段数组", {"cid": cid, "text": "x", "file_ids": [], "segments": [f"s{i}" for i in range(51)]}, "invalid_segments"),
        (
            "U6-4 单段超长",
            {"cid": cid, "text": "x", "file_ids": [], "segments": ["a" * (user_segments.MAX_SEGMENT_CHARS + 1), "b"]},
            "invalid_segments",
        ),
        (
            "U6-5 拼接总长超限",
            {"cid": cid, "text": "x", "file_ids": [], "segments": ["a" * 60000, "b" * 60000]},
            "invalid_segments",
        ),
        ("U6-6 全空白段且无有效正文", {"cid": cid, "text": "", "file_ids": [], "segments": [" ", "\n"]}, "invalid_request"),
    ]
    for name, body, slug in invalid_cases:
        stub_request.set_json(body)
        resp = await call("/astrbot_plugin_webui/send", "POST")
        data = resp.get("data") if isinstance(resp.get("data"), dict) else {}
        check(
            f"{name} -> 400 {slug} 契约错误包",
            resp.get("status") == 400 and data.get("error") == slug and data.get("code") == 400
            and set(data.keys()) == {"code", "error", "message"},
            str(resp),
        )
        check(
            f"{name} 不写历史/不入队/不留 _GENERATIONS 占位",
            hm.rows == [] and (cid not in mgr.queues or mgr.queues[cid].qsize() == 0)
            and chat_service._GENERATIONS == {},
            str((len(hm.rows), mgr.queues.get(cid).qsize() if cid in mgr.queues else None, dict(chat_service._GENERATIONS))),
        )

    # 非法请求后正常发送：未被卡 busy、占位已清
    stub_request.set_json({"cid": cid, "text": "恢复发送", "file_ids": [], "segments": ["恢复", "发送"]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    gen = resp["data"].get("gen_id", "") if isinstance(resp["data"], dict) else ""
    check("U6-7 非法请求后正常发送 200（未被卡 busy）", resp.get("status") == 200 and len(gen) == 32, str(resp))
    check("U6-8 恢复发送注入落地", await _wait_user_injected(gen, cid, hm))
    await asyncio.wait_for(mgr.queues[cid].get(), timeout=2)
    await _finish_user_generation(gen)
    check(
        "U6-9 恢复发送收尾：队列清理 + active=None",
        gen not in mgr.back_queues and chat_service.active_generation_id(cid) is None,
    )
    stub_request.set_json(None)


async def _test_user_segments_session_busy() -> None:
    print("== U. 用户侧分段 session_busy 409（合法 segments 不绕过 single-flight） ==")
    chat_service._GENERATIONS.clear()
    sandbox = fresh_sandbox()
    plugin = make_plugin(sandbox)
    handlers = _u_route_handlers(plugin)

    async def call(route: str, method: str, **kwargs):
        return await handlers[(route, tuple(sorted([method])))](**kwargs)

    mgr = _stub_queue_mgr()
    hm = plugin.context.message_history_manager
    stub_request.set_json({"persona_id": None})
    resp = await call("/astrbot_plugin_webui/conversations", "POST")
    cid = resp["data"]["cid"]

    stub_request.set_json({"cid": cid, "text": "第一", "file_ids": [], "segments": ["第一", "段"]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    gen = resp["data"].get("gen_id", "")
    check("U7-0 首个分段发送 200", resp["status"] == 200 and len(gen) == 32, str(resp))
    check("U7-0b 注入落地", await _wait_user_injected(gen, cid, hm))
    await asyncio.wait_for(mgr.queues[cid].get(), timeout=2)
    rows_before = len(hm.rows)

    stub_request.set_json({"cid": cid, "text": "二\n三", "file_ids": [], "segments": ["二", "三"]})
    resp = await call("/astrbot_plugin_webui/send", "POST")
    data = resp.get("data") if isinstance(resp.get("data"), dict) else {}
    check(
        "U7-1 活跃生成时带 segments 再发送 -> 409 session_busy",
        resp.get("status") == 409 and data.get("error") == "session_busy" and data.get("code") == 409,
        str(resp),
    )
    check(
        "U7-2 被拒不新增用户历史行",
        len(hm.rows) == rows_before and len([r for r in hm.rows if r.content.get("type") == "user"]) == 1,
        str(len(hm.rows)),
    )
    check("U7-3 被拒不入队", mgr.queues[cid].qsize() == 0, str(mgr.queues[cid].qsize()))

    await _finish_user_generation(gen)
    check(
        "U7-4 收尾：队列清理 + active=None",
        gen not in mgr.back_queues and chat_service.active_generation_id(cid) is None,
    )
    stub_request.set_json(None)


# ---------------------------------------------------------------------------
# R. 宿主实源锚点（条件核对）：.astrbot-src 为 gitignored 的本地 vendored 宿主
# 源（4.30.3），存在时核对条目4/7 的承重假设（三路投递/仅被动兜底落库/complete
# 帧消息边界/ws_sub_ 前缀/back_queues 字段/end 唯一性）；缺席（未随 checkout）
# 仅跳过不判败——桩面 W/D 组已覆盖行为等价，锚点只防 vendored 源漂移。
# ---------------------------------------------------------------------------


def test_host_source_anchors() -> None:
    print("== R. 宿主实源锚点（.astrbot-src 存在时核对，缺席跳过） ==")
    host_root = PLUGIN_ROOT / ".astrbot-src" / "astrbot"
    if not host_root.is_dir():
        print("  SKIP  无 vendored 宿主源码（.astrbot-src 未随 checkout，gitignored）——锚点核对不适用")
        return
    version_file = host_root / "__init__.py"
    version_ok = version_file.is_file() and "__version__ = \"4.30." in version_file.read_text(encoding="utf-8", errors="ignore")
    check("R0 vendored 宿主版本 4.30.x（假设适用版本）", version_ok, str(version_file))
    anchors = [
        ("适配器 ws_sub_ 流/被动分流", "core/platform/sources/webchat/webchat_adapter.py", 'startswith("ws_sub_")'),
        ("适配器 list_back_request_ids 按 cid 寻址", "core/platform/sources/webchat/webchat_adapter.py", "list_back_request_ids"),
        ("适配器 仅被动队列兜底 _save_proactive_message", "core/platform/sources/webchat/webchat_adapter.py", "_save_proactive_message"),
        ("webchat_event complete 帧（消息边界）", "core/platform/sources/webchat/webchat_event.py", '"type": "complete"'),
        ("webchat_event end 帧（收尾唯一出口）", "core/platform/sources/webchat/webchat_event.py", '"type": "end"'),
        ("队列管理器 list_back_request_ids", "core/platform/sources/webchat/webchat_queue_mgr.py", "def list_back_request_ids"),
        ("队列管理器 _conversation_back_requests 登记", "core/platform/sources/webchat/webchat_queue_mgr.py", "_conversation_back_requests"),
        ("队列管理器 back_queues 字段（存活自检依据）", "core/platform/sources/webchat/webchat_queue_mgr.py", "self.back_queues"),
        ("live_chat ws_sub_ 被动订阅范式", "dashboard/services/live_chat_service.py", 'ws_sub_{uuid'),
        ("live_chat finally remove_back_queue", "dashboard/services/live_chat_service.py", "remove_back_queue"),
        ("scheduler 收尾 event.send(None)（end 唯一性）", "core/pipeline/scheduler.py", "await event.send(None)"),
        ("run_util agent_stats 帧直接投递", "core/astr_agent_runtime/runner.py", 'resp.type == "agent_stats"'),
        ("run_util 非流式 reasoning 跳过", "core/astr_agent_runtime/runner.py", 'chain.type == "reasoning" and not show_reasoning'),
    ]
    for desc, rel, needle in anchors:
        path = host_root / rel
        ok = path.is_file() and needle in path.read_text(encoding="utf-8", errors="ignore")
        check(f"R1 宿主锚点 {desc}", ok, str(path))


# ---------------------------------------------------------------------------
# F. 仍为桩的面：NotImplementedError 桩契约（当前无桩面，骨架保留）
# ---------------------------------------------------------------------------

STUB_CASES: list[tuple[str, object, tuple, str]] = [
    # M3 评审修复后：standalone 已实现（鉴权/限速/token 为纯逻辑见 L 组；start/stop
    # 延迟导入 aiohttp，无 aiohttp 环境行为见 L-14）——当前无桩面，列表保留空态。
]


def test_stub_surfaces() -> None:
    print("== F. 未实现面保持 NotImplementedError 桩契约（当前空态） ==")

    async def run_async(func, args):
        await func(*args)

    for desc, func, args, kind in STUB_CASES:
        try:
            if kind == "sync":
                func(*args)
            else:
                asyncio.run(run_async(func, args))
        except NotImplementedError:
            check(desc, True)
        except Exception as exc:  # noqa: BLE001
            check(desc, False, f"抛出了 {type(exc).__name__}: {exc}")
        else:
            check(desc, False, "未抛出 NotImplementedError（骨架契约被提前实现？）")


# ---------------------------------------------------------------------------
# I. i18n config 契约（宿主 configText 只查当前 locale，缺键回退 schema 原文）
# ---------------------------------------------------------------------------

def check_i18n_contract() -> None:
    """i18n 双语言 config 段覆盖 _conf_schema.json 全键且逐条含 description+hint。"""
    print("== I. i18n config 契约（覆盖 schema 全键，双语言 description+hint 齐备） ==")
    schema_keys = set(_schema_defaults())
    for locale in ("zh-CN", "en-US"):
        path = PLUGIN_ROOT / ".astrbot-plugin" / "i18n" / f"{locale}.json"
        config = json.loads(path.read_text(encoding="utf-8-sig")).get("config", {})
        check(
            f"I-1 {locale} config 段覆盖 schema 全键",
            set(config) == schema_keys,
            f"missing={sorted(schema_keys - set(config))} extra={sorted(set(config) - schema_keys)}",
        )
        broken = sorted(
            f"{key}.{attr}"
            for key, item in config.items()
            for attr in ("description", "hint")
            if not isinstance(item.get(attr), str) or not item[attr].strip()
        )
        check(f"I-2 {locale} config 条目均含非空 description+hint", not broken, ", ".join(broken))


def check_docstrings() -> None:
    """core/ 全部公开函数保留 docstring（M1 契约延续）。"""
    print("== G. docstring 契约 ==")
    modules = (
        routes, persona_service, conversation_service, chat_service,
        attachment_service, pipeline_bridge, uistore, sse, standalone,
        watch_service, user_segments,
    )
    bad: list[str] = []
    for module in modules:
        for name, obj in inspect.getmembers(module, inspect.isfunction):
            if name.startswith("_"):
                continue
            if getattr(obj, "__module__", "") != module.__name__:
                continue
            if not obj.__doc__:
                bad.append(f"{module.__name__}.{name}")
    check("G1 公开函数均有 docstring", not bad, ", ".join(bad))


def main() -> int:
    sweep_stale_sandboxes()
    test_sse()
    asyncio.run(_test_uistore())
    asyncio.run(_test_conversation_service())
    asyncio.run(_test_conversation_index())
    asyncio.run(_test_unread_activity_persistence())
    asyncio.run(_test_list_reconcile_no_activity())
    asyncio.run(_test_standalone_route_parity())
    asyncio.run(_test_chat_happy_path())
    asyncio.run(_test_chat_session_busy())
    asyncio.run(_test_chat_concurrency())
    asyncio.run(_test_chat_abort())
    asyncio.run(_test_chat_idle_timeout())
    asyncio.run(_test_chat_queue_discipline())
    asyncio.run(_test_chat_media_frames())
    asyncio.run(_test_streaming_flags())
    asyncio.run(_test_chat_concurrent_send())
    asyncio.run(_test_delete_while_generating())
    asyncio.run(_test_sse_ping())
    asyncio.run(_test_chat_segmented_flush())
    asyncio.run(_test_chat_segment_stats_tools())
    asyncio.run(_test_chat_streamed_segments())
    asyncio.run(_test_chat_mixed_stream_segments())
    asyncio.run(_test_chat_orphan_solidified_segments())
    asyncio.run(_test_stream_replay_no_duplicate())
    asyncio.run(_test_watch_channel())
    asyncio.run(_test_watch_buffer_cap())
    asyncio.run(_test_watch_routes())
    test_attachment_unit()
    asyncio.run(_test_attachment_store())
    asyncio.run(_test_orphan_sweep())
    asyncio.run(_test_standalone_logic())
    test_routes()
    asyncio.run(_test_routes_attachments())
    asyncio.run(_test_user_segments_contract())
    asyncio.run(_test_user_segments_attachments())
    asyncio.run(_test_user_segments_rejections())
    asyncio.run(_test_user_segments_session_busy())
    test_stub_surfaces()
    test_host_source_anchors()
    check_i18n_contract()
    check_docstrings()

    total = PASSED + len(FAILURES)
    print(f"\nselftest: {total} 项断言，通过 {PASSED}，失败 {len(FAILURES)}")
    if FAILURES:
        for f in FAILURES:
            print(f"  FAIL  {f}")
        return 1
    print("selftest 全部通过")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        shutil.rmtree(SANDBOX, ignore_errors=True)
