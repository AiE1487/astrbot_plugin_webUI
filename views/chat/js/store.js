/**
 * store.js — 前端状态机（M2 ②）。
 *
 * 职责：
 * - 会话列表 / 当前会话 / 人格 / 富历史（分页）/ 流式缓冲状态机 / 连接与 UI 状态。
 * - 活跃 gen_id 存 sessionStorage（沙箱下经 safeStorage 退化为内存），刷新后由
 *   服务端全量重放续流（计划 F3）；收到 404 或任一终态后清理该 gen_id。
 *   兜底：GET conversations 对 busy 项下发 gen_id（跨浏览器/关标签页后
 *   sessionStorage 已丢），装载会话列表时据此恢复活跃 gen 订阅。
 * - busy 会话禁发（M2 ②）；流式中收到 error.code=model_not_multimodal 标记消息失败。
 * - 合并队列（按 cid）：busy 期间经 composer 并入的待合并消息，
 *   viewMessages 合成为 queued:true 的用户消息上屏，下一轮发送时合并发出。
 * - 上下文统计（stats 事件）按 cid 保留至该会话下次生成（终态不清理）；
 *   历史页1加载/降级轮询落定时用最后一条带 stats 的 assistant 消息恢复，
 *   内存已有 live 值时不覆盖——统计栏常驻（无数据由 composer 渲染 "--" 占位）。
 *   缓存命中率为会话累计口径（v0.4.3）：cache_rate = Σ缓存 / Σ(缓存+未命中+
 *   输出)，来源 = 已加载消息的 stats 原始计数 + 流中生成 live 帧（statsByCid
 *   __live 标记：帧到 true / 终态复位 false，落地计数随 message.stats 走，
 *   同一份计数不双计）；旧历史行无 stats 不参与累计。
 * - 通知采用 topic 批处理（微任务合并），组件按 topic 粒度重渲染；
 *   增量渲染合并 DOM 写入（text_delta 只增改流式消息的文本节点）。
 *
 * 流式状态机（单条生成）：
 *   sending → streaming（reasoning/text/tool 事件持续合入）
 *   → segment（段定界，v0.6.0 取代 v0.5.0 flush；后端一轮回复只落一条 bot
 *     合并行）：streaming=false 段帧定格当前占位为段气泡（临时 id
 *     seg:<genId>:<index>，入 stream.segments）并清空占位；streaming=true 段帧
 *     只把 text 记入 stream.segments（占位不动——流式增量已在上屏，防重复；
 *     段模式中的流式增量由后端开新段并按 index 覆盖 emit segment 全量文本）。
 *     SSE 重订阅从 seq=0 全量重放会重复送达 segment，按 index 覆盖写入幂等
 *     （onStreamReset 清空后由重放重建）
 *   → 终态 done：本轮 segments 非空 → 该行渲染为 N 个段气泡（幂等合并 id =
 *     m_<行id>:<index>，与刷新后按 segments 元数据重切精确衔接），不追加整条
 *     合并气泡；否则构造完整 assistant 消息入历史（与已加载历史行按 id 幂等
 *     合并——done.message_id 与历史行 id 同源，防「刷新后出现两个回复」条目6）
 *   → 终态 stopped：已定格段照旧并入历史 + 保留部分文本 + stopped 徽标
 *   → 终态 error(fatal)：错误面板；code=model_not_multimodal 用专门文案并标记失败
 *
 * watch 订阅（v0.5.0 条目4）：GET watch 单连接收全部会话的主动消息
 * watch_message 事件，当前会话按消息 id 幂等并入历史实时上屏；其余会话待
 * 切换时经历史页1整页替换拉到落库行（w_ 本地 id 不稳定，自愈去重）。
 */

import { safeStorage } from "./bridge-client.js";
import { createStreamManager, createWatchManager } from "./sse.js";
import { normalizeThemeMode } from "./theme.js";
import { toast } from "./components/panels.js";
import { plainExcerpt } from "./excerpt.js";

const KEY_CURRENT_CID = "webui.currentCid";
const KEY_ACTIVE_GENS = "webui.activeGens";
const KEY_UI_SETTINGS = "webui.uiSettings";

/** UI 设置宿主侧同步防抖（快速连点开关只发最后一帧全量）。 */
const UI_SETTINGS_SYNC_DEBOUNCE_MS = 400;

/** UI 设置迁移版本：<2 为社交改版前的旧数据（showAvatars 旧默认 false 整键忽略）。 */
const UI_SETTINGS_REVISION = 2;

/** 用户分段上限（与后端 core/user_segments.py MAX_SEGMENTS / MAX_SEGMENT_CHARS /
 *  MAX_TOTAL_CHARS 对齐）：发送前校验，避免先渲染 N 段乐观气泡再被 400 回滚 */
const MAX_SEGMENTS = 50;
const MAX_SEGMENT_CHARS = 100000;
const MAX_TOTAL_CHARS = 100000;

/** 会话摘要最大长度（与后端 uistore.EXCERPT_MAX_CHARS / 契约「前 80 字」一致）。 */
const EXCERPT_MAX_CHARS = 80;

/** 本地阅读游标最多保留条目数（防 uiSettings 无限膨胀）。 */
const READ_CURSORS_MAX_ENTRIES = 300;

/** UI 自定义默认值（社交改版）：头像默认显示，AI 全局统一徽标。 */
const UI_SETTINGS_DEFAULTS = {
  showAvatars: true,         // 消息头像（社交模式默认开启）
  avatarUser: "",            // 用户头像 data URL（空 = 图标兜底）
  avatarAssistant: "",       // AI 全局头像 data URL（空 = 统一几何徽标）
  showTimestamps: true,      // meta 行时间戳
  showUsage: true,           // TOKENS 用量脚注
  showReasoningDefault: false, // 思考内容默认展开（初值取宿主配置）
  flowWidth: "normal",       // 消息流宽度：normal(880) | wide(1080) | full(100%)
  compact: false,            // 紧凑模式（更小间距/内边距）
  themeMode: "light",        // 主题：light | dark | breach（黑化档案）| auto（跟随宿主）
  uiSettingsRevision: UI_SETTINGS_REVISION, // 迁移标记（缺省=旧数据）
  readCursors: {},           // { [cid]: ISO8601 } 本地阅读游标（后端游标兜底/离线立即清零）
  pinnedCids: [],            // string[] 置顶会话 cid
};

/**
 * 把任意文本清洗为单行纯文本摘要（剥离 Markdown/LaTeX 标记、折叠空白、截断）。
 * @param {any} text
 * @param {number} [limit]
 * @returns {string}
 */
function previewOf(text, limit = EXCERPT_MAX_CHARS) {
  return plainExcerpt(text, limit);
}

/**
 * 清洗本地阅读游标：仅保留 string → 非空 string；按时间倒序截断。
 * @param {any} value
 * @returns {Record<string, string>}
 */
function sanitizeReadCursors(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = [];
  for (const [cid, ts] of Object.entries(value)) {
    if (typeof cid !== "string" || !cid) continue;
    if (typeof ts !== "string" || !ts) continue;
    entries.push([cid, ts]);
  }
  entries.sort((a, b) => (Date.parse(b[1]) || 0) - (Date.parse(a[1]) || 0));
  /** @type {Record<string, string>} */
  const out = {};
  for (const [cid, ts] of entries.slice(0, READ_CURSORS_MAX_ENTRIES)) out[cid] = ts;
  return out;
}

/**
 * UI 设置迁移（local/远端统一入口）。
 * 旧数据（uiSettingsRevision < 2）的 showAvatars 是旧默认 false，整键忽略并显式
 * 写回社交默认 true（不得 delete——删除会让消费点 Boolean(undefined) 得 false，
 * 全新安装 src={} 同样走迁移分支，必须得到 true）。
 * @param {any} raw
 * @returns {Record<string, any>}
 */
function migrateUiSettings(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const legacy = !(Number(src.uiSettingsRevision) >= 2);
  const merged = { ...UI_SETTINGS_DEFAULTS, ...src };
  if (legacy) merged.showAvatars = UI_SETTINGS_DEFAULTS.showAvatars; // === true
  merged.uiSettingsRevision = UI_SETTINGS_REVISION;
  merged.showAvatars = merged.showAvatars === true;
  merged.readCursors = sanitizeReadCursors(src.readCursors);
  merged.pinnedCids = Array.isArray(src.pinnedCids)
    ? src.pinnedCids.filter((item) => typeof item === "string")
    : [];
  merged.themeMode = normalizeThemeMode(merged.themeMode);
  merged.flowWidth = ["normal", "wide", "full"].includes(merged.flowWidth) ? merged.flowWidth : "normal";
  return merged;
}

/**
 * 合并远端 uiSettings（旧远端 showAvatars:false 为旧默认，整键忽略，不得把本地
 * 已迁出的 true 覆盖回 false；新客户端保存的 uiSettingsRevision:2 显式关闭被尊重）。
 * @param {Record<string, any>} local
 * @param {any} remote
 * @returns {{settings: Record<string, any>, migrated: boolean}}
 */
function mergeRemoteUiSettings(local, remote) {
  const legacyRemote = !(Number(remote?.uiSettingsRevision) >= 2);
  const cleaned = remote && typeof remote === "object" && !Array.isArray(remote) ? { ...remote } : {};
  if (legacyRemote) {
    delete cleaned.showAvatars;
    delete cleaned.uiSettingsRevision;
  }
  const next = { ...local, ...cleaned };
  const migrated = migrateUiSettings(next);
  if (legacyRemote) migrated.showAvatars = true;
  return { settings: migrated, migrated: legacyRemote };
}

/** @returns {string} */
function localId() {
  try {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return `local_${crypto.randomUUID()}`;
  } catch {
    /* 回退 */
  }
  return `local_${Date.now()}_${Math.floor(Math.random() * 1e9)}`;
}

/** @param {string} text @param {Record<string, string>} vars */
function formatVars(text, vars) {
  let out = text;
  for (const [key, value] of Object.entries(vars)) {
    out = out.split(`{${key}}`).join(value);
  }
  return out;
}

/**
 * 历史消息归一化：缺失字段补默认（契约富历史消息节）。
 * @param {any} raw
 */
function normalizeMessage(raw) {
  return {
    id: String(raw?.id ?? localId()),
    role: raw?.role === "assistant" ? "assistant" : "user",
    ts: String(raw?.ts ?? ""),
    text: String(raw?.text ?? ""),
    attachments: Array.isArray(raw?.attachments) ? raw.attachments : [],
    reasoning: raw?.reasoning && typeof raw.reasoning === "object" && raw.reasoning.content
      ? { content: String(raw.reasoning.content) }
      : null,
    tools: Array.isArray(raw?.tools) ? raw.tools : [],
    usage: raw?.usage && typeof raw.usage === "object"
      ? { output: Number(raw.usage.output ?? 0), total: Number(raw.usage.total ?? 0) }
      : null,
    // stats 原样透传（cache_rate 为 null 时 Number() 会塌成 0，不得逐字段强转）
    stats: raw?.stats && typeof raw.stats === "object" && !Array.isArray(raw.stats)
      ? { ...raw.stats }
      : null,
    error: raw?.error ? String(raw.error) : null,
    // 失败分类：后端占位写 error_code（下划线），本地流式终态写 errorCode（驼峰）
    errorCode: String(raw?.errorCode ?? raw?.error_code ?? ""),
    // 段合并行元数据（v0.6.0）：后端 ≥2 段时透传 content.segments，渲染层按它
    // 重切 N 个段气泡（message.js splitSegmentedMessage）；正文 text 保持换行
    // 合并拼接不变，segments 为纯显示元数据
    segments: Array.isArray(raw?.segments) && raw.segments.length >= 2
      ? raw.segments.map((item) => String(item ?? ""))
      : null,
    stopped: Boolean(raw?.stopped),
    // failed 可由分类 code 派生（如刷新恢复 model_not_multimodal 的专属文案）
    failed: Boolean(raw?.failed) || String(raw?.error_code ?? raw?.errorCode ?? "") === "model_not_multimodal",
    // 段序显示元数据（SEG 01/02）：归一化必须保留，否则流式终态段气泡与刷新后
    // 历史行级拆分（message.js splitSegmentedMessage 注入同名字段）不同构
    segmentIndex: Number.isInteger(raw?.segmentIndex) ? raw.segmentIndex : null,
    segmentTotal: Number.isInteger(raw?.segmentTotal) ? raw.segmentTotal : null,
    local: Boolean(raw?.local),
    pendingPoll: Boolean(raw?.pendingPoll),
  };
}

/**
 * 按真实消息 id 幂等合并进历史（v0.5.0 条目6）：id 已存在则原位替换，否则
 * 追加。done.message_id 与 GET history/<cid> 返回的该行 id 精确相等（同为
 * "m_<平台行id>"，契约同源），刷新恢复场景下重放重建的终态消息与已加载历史
 * 行碰撞时替换而非再 push——此前无条件 push 产生第二条同文本消息（再刷新
 * 才消失，条目6 稳定复现根因）。供终态合并、段气泡升级（v0.6.0，段合并行
 * id m_<行id>:<index> 与刷新后重切精确衔接）与 watch 主动消息共用。
 * @param {{messages: any[]}} history @param {any} raw
 */
function mergeMessageById(history, raw) {
  const normalized = normalizeMessage(raw);
  const index = history.messages.findIndex((item) => item.id === normalized.id);
  if (index >= 0) history.messages[index] = normalized;
  else history.messages.push(normalized);
  return normalized;
}

/**
 * 段合并行终态段气泡（v0.6.0）：从整条终态消息派生第 index 段（id =
 * m_<行id>:<index>，与刷新后历史行按 segments 元数据重切的气泡 id 精确衔接）。
 * 整轮修饰（reasoning/tools/attachments/usage/stats/stopped/error）挂末段——
 * 与刷新后行级拆分渲染（message.js splitSegmentedMessage）同构；stats/usage
 * 挂末段为最小改动选择（行级 stats 在多段下会逐段重复渲染）。
 * @param {any} base streamToMessage 产出的整条终态消息（修饰来源）
 * @param {number} index 段序号（0 起）
 * @param {string} rowId 合并行 id（done.message_id）
 * @param {Array<{index: number, text: string, streaming: boolean, ts?: string}|undefined>} segments 段数组
 */
function segmentTerminalMessage(base, index, rowId, segments) {
  const segment = segments[index] ?? {};
  const message = /** @type {any} */ ({
    id: `${rowId}:${index}`,
    role: "assistant",
    ts: base.ts,
    text: String(segment.text ?? ""),
    // 与刷新后 splitSegmentedMessage 的段序元数据同构（meta 行 SEG 标一致）
    segmentIndex: index + 1,
    segmentTotal: segments.length,
  });
  if (index === segments.length - 1) {
    if (base.reasoning) message.reasoning = base.reasoning;
    if (Array.isArray(base.tools) && base.tools.length > 0) message.tools = base.tools;
    if (Array.isArray(base.attachments) && base.attachments.length > 0) message.attachments = base.attachments;
    if (base.usage) message.usage = base.usage;
    if (base.stats) message.stats = base.stats;
    if (base.stopped) message.stopped = true;
    if (base.error) {
      message.error = base.error;
      message.errorCode = base.errorCode;
      message.failed = base.failed;
    }
  }
  return message;
}

/**
 * @typedef {Object} StreamState
 * @property {string} genId
 * @property {string} cid
 * @property {"streaming"|"finalizing"} phase
 * @property {string} text
 * @property {string} reasoning
 * @property {boolean} reasoningActive 思考流式进行中（自动展开 + 呼吸光标依据）
 * @property {boolean} textActive 正文流式进行中（打字光标依据）
 * @property {any[]} tools
 * @property {any[]} attachments 流中收到的附件元数据（media 事件；渲染代理消费 streamView.attachments）
 * @property {Array<{index: number, text: string, streaming: boolean, ts?: string}|undefined>} segments
 *     段数组（v0.6.0 segment 事件按 index 覆盖写入；streaming=false 定格段由
 *     viewMessages 合成临时气泡 seg:<genId>:<index>，终态升级 m_<行id>:<index>；
 *     段模式中的流式增量由后端按同 index 覆盖 emit 段全量文本）
 * @property {any|null} statsLast 最后一条 stats 帧原始载荷（本轮生成累计 token 计数，终态随消息落地；无帧则 null）
 * @property {{message: string, fatal: boolean, code?: string}|null} lastNonFatalError
 * @property {boolean} failed 生成失败标记（model_not_multimodal 等）
 */

/**
 * @param {{api: any, transport: any, t: (key: string, fallback?: string) => string}} deps
 */
export function createStore({ api, transport, t }) {
  /** @type {Set<(topics: Set<string>) => void>} */
  const listeners = new Set();
  /** @type {Set<string>} */
  const dirtyTopics = new Set();
  let flushScheduled = false;

  /**
   * @param {string} topic
   */
  function emit(topic) {
    dirtyTopics.add(topic);
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      const topics = new Set(dirtyTopics);
      dirtyTopics.clear();
      for (const listener of listeners) {
        try {
          listener(topics);
        } catch (error) {
          console.error("[webui] store listener failed:", error);
        }
      }
    });
  }

  /** @type {Map<string, {messages: any[], page: number, size: number, total: number, hasMore: boolean, loading: boolean, loaded: boolean}>} */
  const histories = new Map();
  /** @type {Map<string, StreamState>} */
  const streamsByGen = new Map();
  /** @type {Map<string, string>} cid → genId */
  const activeGenByCid = new Map();
  /** 合并队列（T1）：cid → [{text, attachments}]，busy 排队场景，下一轮发送时合并发出。 */
  /** @type {Map<string, Array<{text: string, attachments: any[]}>>} */
  const queuedByCid = new Map();
  /** 上下文统计（T4）：cid → 最近一次 stats 事件负载；终态不清理，保留到下次生成。
   *  历史加载经 seedStatsFromHistory 恢复（常驻统计栏数据源）。 */
  /** @type {Map<string, Record<string, any>>} */
  const statsByCid = new Map();
  /** 未读计数（本次运行累加，切到该会话/窗口可见即清零）。@type {Map<string, number>} */
  const unreadByCid = new Map();
  /** 本地会话活动时刻（incoming 主动消息/后台回复到达时刻；列表刷新时与服务端
   *  updated_at 取较晚者，防旧后端/未追平窗口把刚置顶的会话打回旧位置）。
   *  @type {Map<string, string>} */
  const activityByCid = new Map();
  /** 本地会话摘要（本次运行收到/发出的最新消息；优先于远端索引）。@type {Map<string, string>} */
  const excerptByCid = new Map();
  /** 会话列表加载进行中的 promise（ensureConversationsLoaded 复用）。@type {Promise<any>|null} */
  let conversationsLoadPromise = null;

  const state = {
    mode: /** @type {string} */ (transport.mode),
    locale: transport.getLocale(),
    needsLogin: Boolean(transport.needsLogin),
    imageCapable: true,
    personas: /** @type {any[]} */ ([]),
    conversations: /** @type {any[]} */ ([]),
    currentCid: /** @type {string|null} */ (null),
    conn: /** @type {"ok"|"reconnecting"|"offline"} */ ("ok"),
    streamAvailable: transport.streamSupported !== false,
    sidebarCollapsed: false,
    switchTick: 0, // 会话切换动画标记（每次切换 +1，组件据此重播动画）
    bannerGone: false, // 流 404/过期横幅
    showReasoningDefault: false,
    userDisplayName: /** @type {string} */ (""), // 用户消息显示名（GET config；空回退 i18n USER）
    streamingResponse: /** @type {boolean} */ (true), // GET config streaming_response（缺省/旧后端 → true）
    uiSettings: { ...UI_SETTINGS_DEFAULTS },
    lastError: /** @type {{kind: string, message: string}|null} */ (null),
    // 社交骨架状态（不持久化）
    profileOpen: false, // 右侧资料抽屉开合
    quotePreview: /** @type {{text: string, role?: string, sender?: string, msgId?: string}|null} */ (null),
    bootLoading: false, // 启动超时后数据仍在后台装载（顶栏下方提示横幅）
    conversationsLoaded: false, // 会话列表是否已成功装载（人格切换守卫）
  };

  // 配置提示项（show_reasoning_default）：bridge context 若携带 config 则采用
  try {
    const contextConfig = transport.raw?.getContext?.()?.config;
    if (typeof contextConfig?.show_reasoning_default === "boolean") {
      state.showReasoningDefault = contextConfig.show_reasoning_default;
    }
  } catch {
    /* 保持默认 */
  }

  // UI 自定义（W6/W7）：默认 ← 宿主配置 ← 用户设置（持久于 safeStorage），统一走迁移
  let localSettingsLegacy = true;
  try {
    const storedSettings = safeStorage.getJson(KEY_UI_SETTINGS);
    const stored = storedSettings && typeof storedSettings === "object" && !Array.isArray(storedSettings)
      ? storedSettings
      : {};
    localSettingsLegacy = !(Number(stored.uiSettingsRevision) >= 2);
    state.uiSettings = migrateUiSettings({
      showReasoningDefault: state.showReasoningDefault,
      ...stored,
    });
  } catch {
    state.uiSettings = migrateUiSettings({ showReasoningDefault: state.showReasoningDefault });
  }
  let uiSettingsNeedsWriteback = localSettingsLegacy;

  /* ── UI 设置宿主侧持久化（v0.3.1：跨设备/跨入口） ────────
     本地 safeStorage 仍是会话级兜底；宿主侧为权威持久层：
     - 拉取：启动时 GET ui/settings 合并（宿主为准，含从
       User_head.png / LLM_head.png 回填的头像 data URL）；
     - 推送：updateUiSettings 防抖全量 POST，后端把头像 data URL
       落盘为固定文件（新头像覆盖旧文件）。旧版后端无此
       端点 → 静默沿用本地设置。 */

  /** @returns {Promise<void>} 拉取宿主设置并合并（失败静默，本地不受影响）。 */
  async function pullRemoteUiSettings() {
    try {
      const remote = await api.getUiSettings();
      if (remote && !Array.isArray(remote)) {
        const { settings, migrated } = mergeRemoteUiSettings(state.uiSettings, remote);
        state.uiSettings = settings;
        if (migrated) uiSettingsNeedsWriteback = true;
        emit("ui");
      }
    } catch {
      /* 旧版后端无此端点 → 沿用本地设置 */
    }
    // 旧数据迁移（本地或远端缺 revision）后回写宿主，避免每次启动重复迁移
    if (uiSettingsNeedsWriteback) {
      uiSettingsNeedsWriteback = false;
      safeStorage.setJson(KEY_UI_SETTINGS, state.uiSettings);
      scheduleUiSettingsSync();
    }
  }

  /** @returns {Promise<void>} 拉取插件展示配置（用户显示名 + 流式开关；失败静默回退默认）。 */
  async function pullRemoteConfig() {
    try {
      const config = await api.getConfig();
      if (config && typeof config.user_display_name === "string") {
        state.userDisplayName = config.user_display_name;
      }
      // T3 非流式配置装载：streaming_response 缺省（旧后端）或拉取异常 → 保持 true
      const streaming = typeof config?.streaming_response === "boolean" ? config.streaming_response : true;
      if (streaming !== state.streamingResponse) {
        state.streamingResponse = streaming;
        emit("ui");
      }
    } catch {
      /* 旧版后端无此端点 → 沿用 i18n 默认 USER，streamingResponse 保持 true */
    }
  }

  let uiSettingsSyncTimer = 0;

  function scheduleUiSettingsSync() {
    window.clearTimeout(uiSettingsSyncTimer);
    uiSettingsSyncTimer = window.setTimeout(() => {
      uiSettingsSyncTimer = 0;
      api.saveUiSettings({ ...state.uiSettings }).catch((error) => {
        console.warn("[webui] UI 设置宿主侧同步失败（本地已保存）:", error?.message ?? error);
      });
    }, UI_SETTINGS_SYNC_DEBOUNCE_MS);
  }

  /* ── 活跃 gen_id 持久化（刷新恢复） ─────────────────── */

  function loadActiveGens() {
    const stored = safeStorage.getJson(KEY_ACTIVE_GENS);
    if (stored && typeof stored === "object") {
      for (const [cid, genId] of Object.entries(stored)) {
        if (typeof genId === "string" && genId) activeGenByCid.set(cid, genId);
      }
    }
  }

  function saveActiveGens() {
    /** @type {Record<string, string>} */
    const out = {};
    for (const [cid, genId] of activeGenByCid.entries()) out[cid] = genId;
    safeStorage.setJson(KEY_ACTIVE_GENS, out);
  }

  function clearActiveGen(cid) {
    if (activeGenByCid.delete(cid)) saveActiveGens();
  }

  function setActiveGen(cid, genId) {
    activeGenByCid.set(cid, genId);
    saveActiveGens();
  }

  /* ── 流式状态机 ─────────────────────────────────────── */

  /**
   * 把流式缓冲构造成可入历史的 assistant 消息（终态时调用）。
   * @param {StreamState} stream
   * @param {"done"|"stopped"|"error"} terminalType
   * @param {any} terminalData
   */
  function streamToMessage(stream, terminalType, terminalData) {
    const message = /** @type {any} */ ({
      id: terminalType === "done" && terminalData?.message_id
        ? String(terminalData.message_id)
        : localId(),
      role: "assistant",
      ts: new Date().toISOString(),
      text: stream.text,
    });
    if (stream.reasoning) message.reasoning = { content: stream.reasoning };
    if (stream.tools.length > 0) message.tools = stream.tools;
    if (Array.isArray(stream.attachments) && stream.attachments.length > 0) {
      // media 事件附件随终态消息落本地历史（与真后端富历史一致，刷新前仍可见）；
      // 防御性按 file_id 去重（与 media 事件入流查重同一规则，缺失 file_id 直通）
      const deduped = [];
      const seenFileIds = new Set();
      for (const item of stream.attachments) {
        const fileId = item?.file_id === undefined || item?.file_id === null
          ? ""
          : String(item.file_id);
        if (fileId) {
          if (seenFileIds.has(fileId)) continue;
          seenFileIds.add(fileId);
        }
        deduped.push({ ...item });
      }
      if (deduped.length > 0) message.attachments = deduped;
    }
    if (terminalType === "done" && terminalData?.usage) {
      message.usage = {
        output: Number(terminalData.usage.output ?? 0),
        total: Number(terminalData.usage.total ?? 0),
      };
    }
    // 本轮生成的累计 token 计数随消息落地（累计统计栏的聚合来源之一；落地后
    // statsByCid __live 复位，同一份计数不再进流中聚合——不双计）。stopped/
    // error 也照落：已收到的帧是已发生的消耗；后端历史行落库与否刷新后自愈。
    if (stream.statsLast && typeof stream.statsLast === "object") {
      message.stats = { ...stream.statsLast };
    }
    if (terminalType === "stopped") message.stopped = true;
    if (terminalType === "error") {
      message.error = terminalData?.message
        ? String(terminalData.message)
        : t("error.loadFailed", "加载失败");
      message.errorCode = terminalData?.code ? String(terminalData.code) : "";
      if (String(terminalData?.code ?? "") === "model_not_multimodal") message.failed = true;
    }
    return message;
  }

  /**
   * @param {string} genId
   * @param {import("./sse.js").StreamEvent} event
   */
  function onStreamEvent(genId, event) {
    const stream = streamsByGen.get(genId);
    if (!stream) return;
    const data = event.data ?? {};
    switch (event.type) {
      case "reasoning_delta": {
        stream.reasoning += String(data.delta ?? "");
        stream.reasoningActive = true;
        emit("stream");
        break;
      }
      case "text_delta": {
        stream.text += String(data.delta ?? "");
        stream.textActive = true;
        if (stream.reasoningActive) {
          stream.reasoningActive = false; // 正文开始 → 思考区自动收起
        }
        emit("stream");
        break;
      }
      case "tool_call": {
        if (data.phase === "start" && data.id) {
          stream.tools.push({
            id: String(data.id),
            name: String(data.name ?? ""),
            args: data.args ?? {},
            phase: "running",
          });
          emit("stream");
        }
        break;
      }
      case "tool_result": {
        const tool = stream.tools.find((item) => item.id === String(data.id));
        if (tool) {
          if (data.result !== undefined && data.result !== null) {
            tool.result = typeof data.result === "string" ? data.result : JSON.stringify(data.result);
          } else if (data.error) {
            tool.error = String(data.error);
          }
          tool.elapsed_ms = Number(data.elapsed_ms ?? 0) || undefined;
          tool.phase = "done";
          emit("stream");
        }
        break;
      }
      case "media": {
        // 流中附件（契约 SSE media 事件）：累入 stream.attachments，渲染层经
        // viewMessages 的 streamView.attachments 消费；按 file_id 查重后 push
        //（sse 层重订阅会从 seq=0 全量重放 media 事件，不去重会重复累积；
        // 缺失 file_id 的载荷无法比对，直接 push）
        const attachment = data?.attachment;
        if (attachment && typeof attachment === "object") {
          if (!Array.isArray(stream.attachments)) stream.attachments = [];
          const fileId = attachment.file_id === undefined || attachment.file_id === null
            ? ""
            : String(attachment.file_id);
          const duplicated = fileId
            ? stream.attachments.some((item) => item && String(item.file_id) === fileId)
            : false;
          if (!duplicated) {
            stream.attachments.push(attachment);
            emit("stream");
          }
        }
        break;
      }
      case "segment": {
        // 段定界（v0.6.0 契约，取代 v0.5.0 flush 逐段落库）：非流式正文帧即
        // 一段，后端一轮回复只落一条 bot 合并行（正文 = 段文本换行 join）。
        // streaming=false：定格当前占位为段气泡（临时 id seg:<genId>:<index>，
        // live 渲染由 viewMessages 合成）并清空占位正文——text_delta 已把段文
        // 本累积进 stream.text，此处以后端权威显示文本 data.text 为准；
        // streaming=true：只把 text 记入 stream.segments，占位不动——流式增量
        // 已在上屏（流式会话中 outputPro 分段不生效，streaming 段帧来自宿主
        // 流式期间工具/插件的独立 send）；宿主流式期间独立 send 的帧序下，后端
        // 会把段模式中的流式增量开为新段并按 index 覆盖 emit segment（text=该
        // 段已累积全量），前端按 index 覆盖写入即与其终态拆分/刷新后行级
        // segments 精确衔接。
        // SSE 重订阅从 seq=0 全量重放会重复送达 segment——按 index 覆盖写入本
        // 身幂等（同 index 后到覆盖先到），onStreamReset 清空后由重放重建；
        // segment 非终态（sse 层 TERMINAL_TYPES 无需包含）
        const index = Number(data.index);
        const text = String(data.text ?? "");
        if (!Number.isInteger(index) || index < 0) break;
        const streaming = data.streaming === true;
        // 按段序号覆盖写入（index 连续由后端保证；空洞防御保留 undefined 位）
        stream.segments[index] = { index, text, streaming, ts: new Date().toISOString() };
        if (!streaming) {
          // 非流式段帧：占位正文定格清零，后续 text_delta 归入新占位。
          // reasoning/tools/attachments 保留（整轮属性，终态挂末段气泡——与
          // 刷新后行级拆分渲染同构）；stats 不清（done.usage 仍来自最后一帧）
          stream.text = "";
          stream.textActive = false;
          stream.reasoningActive = false;
          // 段气泡即时上屏：viewMessages 的段定格气泡经 renderAll 合成（段帧
          // 频率低，全量重建可接受；仅 emit("stream") 的 patchStreaming 只改
          // 占位，段气泡要拖到终态才出现——v0.5.0 flush 同款缺陷，此处顺带修复）
          emit("messages");
        }
        emit("stream");
        break;
      }
      case "stats": {
        // 上下文统计（契约 SSE stats 事件）：按 cid 写入并保留到下次生成（终态
        // 不清理）；原始计数另存 stream.statsLast（终态随消息落地），并打
        // __live 标记供累计聚合区分「流中帧（计入）」与「落地/恢复快照（不计
        // 入，计数随 message.stats 走）」——同一份计数不双计
        const payload = data && typeof data === "object" ? data : {};
        stream.statsLast = { ...payload };
        statsByCid.set(stream.cid, { ...(statsByCid.get(stream.cid) ?? {}), ...payload, __live: true });
        emit("stream");
        break;
      }
      case "error": {
        // fatal 已由 sse 层转终态；这里只接流内非 fatal 错误（流继续）
        stream.lastNonFatalError = {
          message: String(data.message ?? ""),
          fatal: false,
          code: data.code ? String(data.code) : undefined,
        };
        emit("stream");
        break;
      }
      default:
        break;
    }
  }

  /**
   * @param {string} genId
   * @param {"done"|"stopped"|"error"} terminalType
   * @param {any} terminalData
   */
  function onStreamTerminal(genId, terminalType, terminalData) {
    const stream = streamsByGen.get(genId);
    if (!stream) return;
    clearActiveGen(stream.cid);
    streamsByGen.delete(genId);
    // statsByCid 保留终帧供上下文栏显示（终态不清理），但 __live 复位：本轮
    // 计数已随 message.stats 落地，累计聚合改从消息走（防双计）
    markStatsLive(stream.cid, false);
    const message = streamToMessage(stream, terminalType, terminalData);
    const history = ensureHistory(stream.cid);
    // 替换本地占位：移除此前插入的流式占位（若有）
    history.messages = history.messages.filter((item) => item.id !== `stream:${genId}`);
    const rowId = terminalType === "done" && terminalData?.message_id
      ? String(terminalData.message_id)
      : "";
    const hasSegments = Array.isArray(stream.segments) && stream.segments.some(Boolean);
    if (terminalType === "done" && hasSegments && rowId) {
      // 段合并行终态（v0.6.0）：本轮 segments 非空 → 该行渲染为 N 个段气泡
      //（幂等合并 id = m_<行id>:<index>，与刷新后按 segments 元数据重切精确
      // 衔接），不追加整条合并气泡。base 已有整条行时移除（理论时序不可达
      // ——合并行 end 才落库、终态先行；防御重放竞态），段气泡替代整条行。
      history.messages = history.messages.filter((item) => item.id !== rowId);
      for (const [index] of stream.segments.entries()) {
        if (!stream.segments[index]) continue;
        mergeMessageById(history, segmentTerminalMessage(message, index, rowId, stream.segments));
      }
    } else {
      // 旧行为（stopped/error 照旧；done 无段/无行 id 的防御退路）：已定格段
      // 先并入历史（临时 id seg:<genId>:<index>，刷新后页1整页替换自愈——
      // v0.5.0 flush 段并入行为对齐），整条消息幂等合并（v0.5.0 条目6）：
      // done.message_id 与历史行 id 精确相等，碰撞即原位替换。空正文 done
      //（done.message_id 为随机兜底、无库行）不再 push 空气泡
      for (const segment of stream.segments ?? []) {
        if (!segment || segment.streaming) continue;
        mergeMessageById(history, {
          id: `seg:${genId}:${segment.index}`,
          role: "assistant",
          ts: segment.ts || message.ts,
          text: String(segment.text ?? ""),
        });
      }
      const hasContent = Boolean(message.text)
        || (Array.isArray(message.attachments) && message.attachments.length > 0)
        || (Array.isArray(message.tools) && message.tools.length > 0)
        || Boolean(message.reasoning);
      if (terminalType !== "done" || hasContent) {
        mergeMessageById(history, message);
      }
    }
    state.bannerGone = false;
    // 会话摘要/未读（social-ui-spec §6）：终态落定后更新该会话摘要；用户切走时
    // 后台生成完成 → 累加未读，当前可见会话 → 视为已读并刷新阅读游标
    const finalText = terminalType === "done" && hasSegments && rowId
      ? stream.segments.filter(Boolean).map((item) => String(item.text ?? "")).join("\n")
      : String(message.text ?? "");
    if (previewOf(finalText) || (Array.isArray(message.attachments) && message.attachments.length > 0)) {
      noteConversationActivity(stream.cid, finalText, { incoming: true });
    }
    emit("messages");
    emit("conversations"); // busy 解除 + updated_at 变化
    refreshConversationsSoon();
  }

  /**
   * 清理未落定的流式占位（评审发现 3：exhausted/gone 路径与终态同样清理）。
   * @returns {string|null} 被清理的流所属 cid（流已不存在时 null）
   */
  function discardStreamPlaceholder(genId) {
    const stream = streamsByGen.get(genId);
    if (!stream) return null;
    const { cid } = stream;
    clearActiveGen(cid);
    // 流丢失（exhausted/gone）无终态落地：__live 同样复位，累计聚合退回
    // 消息计数（本轮消耗是否落库由刷新后历史行裁决）
    markStatsLive(cid, false);
    streamsByGen.delete(genId);
    const history = ensureHistory(cid);
    history.messages = history.messages.filter((item) => item.id !== `stream:${genId}`);
    // 已定格段（非流式 segment 定格）并入历史保持可见（临时 id，刷新后页1整
    // 页替换自愈；流丢失只影响未定格的末段）；流式段文本已随流式增量上屏，
    // 无终态拆分依据，不重复并入
    for (const segment of stream.segments ?? []) {
      if (!segment || segment.streaming) continue;
      mergeMessageById(history, {
        id: `seg:${genId}:${segment.index}`,
        role: "assistant",
        ts: segment.ts || new Date().toISOString(),
        text: String(segment.text ?? ""),
      });
    }
    emit("messages");
    return cid;
  }

  /**
   * @param {string} genId
   * @param {string} streamState
   */
  function onStreamState(genId, streamState) {
    if (streamState === "retrying") {
      state.conn = "reconnecting";
      emit("conn");
    } else if (streamState === "exhausted") {
      // 重试耗尽：与终态同样清理占位，避免「发送中…」永久残留（评审发现 3）
      discardStreamPlaceholder(genId);
      state.bannerGone = true;
      emit("stream");
      refreshConversationsSoon();
    } else if (streamState === "open") {
      if (state.conn !== "ok") {
        state.conn = "ok";
        emit("conn");
      }
    }
    // "closed"：本地主动 abort（会话删除/停止后本地落定），由调用方负责清理
  }

  /**
   * @param {string} genId
   */
  function onStreamGone(genId) {
    const cid = discardStreamPlaceholder(genId);
    state.bannerGone = true;
    emit("stream");
    refreshConversationsSoon();
    // T2 兜底：流缓冲过期（终局）时「离开期间已完成」的回复不在流里——
    // 若为当前会话补拉最新历史让回复直接出现（失败静默，横幅已提示）。
    // 按已加载页数依序补拉：page1 整页替换、后续页 prepend，最终顺序正确，
    // 保留用户此前向上加载的分页（单次整页替换会把它们清掉）。
    if (cid && cid === state.currentCid) {
      const entry = histories.get(cid);
      if (entry) {
        const pages = Math.max(1, entry.page || 1);
        (async () => {
          for (let page = 1; page <= pages; page += 1) {
            try {
              await fetchHistoryPage(cid, page);
            } catch {
              return; // 补拉失败静默（横幅已提示）
            }
          }
        })();
      }
    }
  }

  /**
   * sse 层每次订阅开始时通知（onReset）：服务端从 seq=0 全量重放，重放即重建。
   * 重置该 genId 流的积累态，防止断线重连/切回会话时重放事件把 text/tools/
   * attachments 重复累加；restoreStream 刚建的空流经此重置为无操作，安全。
   * 只动积累字段，不动 phase/genId/cid（订阅身份与占位位置保持不变）。
   * @param {string} genId
   */
  function onStreamReset(genId) {
    const stream = streamsByGen.get(genId);
    if (!stream) return;
    stream.text = "";
    stream.reasoning = "";
    stream.tools = [];
    stream.attachments = [];
    // 段数组同样由重放重建（重放事件流里 segment 按 index 覆盖写入幂等；
    // 不清空会被旧段 + 重放段双份占据）
    stream.segments = [];
    stream.lastNonFatalError = null;
    stream.reasoningActive = false;
    stream.textActive = false;
    stream.failed = false;
    emit("stream");
  }

  loadActiveGens();

  // 流式订阅管理：回调直接接入本 store 的事件/终态处理（函数声明已提升）
  const streams = createStreamManager(transport, {
    onEvent: onStreamEvent,
    onTerminal: onStreamTerminal,
    onState: onStreamState,
    onGone: onStreamGone,
    onReset: onStreamReset,
  });

  /* ── 主动消息 watch 订阅（v0.5.0 条目4：GET watch 全 cid 多路复用） ── */

  /**
   * watch_message 事件落地：按 cid 渲染为独立 assistant 消息（role=assistant，
   * 现有 buildMessage 直接可渲染）。仅当前会话直接并入历史（消息 id 幂等合并
   * ——重连后服务端从 seq=0 重放缓冲会重复送达同一条消息，w_ 本地 id 对同一
   * 消息稳定，原地替换去重）；其余会话待切换时经 loadHistory 页1拉到落库行
   * （页1整页替换自愈）。每次事件都刷新会话列表（updated_at 排序/busy 徽标）。
   * @param {{eventType?: string, parsed?: any}} payload
   */
  function onWatchPayload(payload) {
    const type = String(payload?.eventType || "message");
    if (type !== "watch_message") return; // ping/未知类型忽略
    const data = payload?.parsed;
    if (!data || typeof data !== "object") return;
    const raw = data.message;
    const cid = String(data.cid ?? "");
    if (!raw || typeof raw !== "object" || !cid) return;
    // 会话摘要/未读：无论是否当前会话都计入活动（非当前会话累加未读并更新排序）
    const hasContent = Boolean(previewOf(raw.text))
      || (Array.isArray(raw.attachments) && raw.attachments.length > 0);
    if (hasContent) noteConversationActivity(cid, raw.text, { incoming: true });
    refreshConversationsSoon();
    if (cid !== state.currentCid) return;
    const entry = ensureHistory(cid);
    mergeMessageById(entry, raw);
    emit("messages");
  }

  const watch = createWatchManager(transport, { onMessage: onWatchPayload });

  /** 启动/恢复主动消息 watch（幂等；降级模式无 SSE 通道不订阅）。 */
  function ensureWatch() {
    if (state.streamAvailable) watch.ensure();
  }

  /* ── 历史与数据装载 ─────────────────────────────────── */

  function ensureHistory(cid) {
    let entry = histories.get(cid);
    if (!entry) {
      entry = {
        messages: [],
        page: 0,
        size: 30,
        total: 0,
        hasMore: false,
        loading: false,
        loaded: false,
      };
      histories.set(cid, entry);
    }
    return entry;
  }

  /** statsByCid live 标记复位（帧到 true / 终态·流丢失 false；无快照则无操作）。
   *  @param {string} cid @param {boolean} live */
  function markStatsLive(cid, live) {
    const snapshot = statsByCid.get(cid);
    if (!snapshot || typeof snapshot !== "object") return;
    if (Boolean(snapshot.__live) === live) return;
    statsByCid.set(cid, { ...snapshot, __live: live });
  }

  /**
   * 累计统计栏聚合（v0.4.3 口径）：cache_rate = Σ缓存 / Σ(缓存+未命中+输出)。
   * Σ 来源：当前会话已加载消息的 stats 原始计数（bot 行各携带本轮生成的累计
   * token——宿主 AgentStats.token_usage 为 run 内累加值）+ 流中生成的 live 帧
   * （消息尚未落地；落地后 __live 复位不双计）。仅覆盖已加载历史页：更早页
   * 未翻到时不参与累计（其消耗占比小，刷新只载页1——口径为「已加载消息累计」）。
   * 全零/无 stats（provider 未上报缓存、非 LLM 回复、新会话）→ rate null，
   * composer 渲染「--」。
   * @param {string|null} cid @returns {{cached: number, other: number, output: number, rate: number|null}}
   */
  function cacheAggregateOf(cid) {
    const history = cid ? histories.get(cid) : null;
    let cached = 0;
    let other = 0;
    let output = 0;
    for (const message of history?.messages ?? []) {
      const stats = message?.stats;
      if (!stats || typeof stats !== "object") continue;
      cached += Number(stats.input_cached) || 0;
      other += Number(stats.input_other) || 0;
      output += Number(stats.output) || 0;
    }
    const live = cid ? statsByCid.get(cid) : null;
    if (live && live.__live) {
      cached += Number(live.input_cached) || 0;
      other += Number(live.input_other) || 0;
      output += Number(live.output) || 0;
    }
    const total = cached + other + output;
    return { cached, other, output, rate: total > 0 ? cached / total : null };
  }

  /**
   * 统计栏常驻恢复：取 messages 中最后一条带 stats 的 assistant 消息写入
   * statsByCid（后端自 v0.4.2 起在历史 bot 行附带最近一次 stats）。
   * 默认仅在内存尚无该会话统计时写入——切会话/刷新时保留流中已到的较新
   * live 值；降级轮询路径传 force（该模式无 SSE，seeding 是唯一写入方），
   * 每次落定后都能刷新到最新统计。无可恢复项时不动既有值。恢复快照恒为
   * 非 live（__live:false），不进累计聚合（计数已随各消息 stats 存在）。
   * @param {string} cid
   * @param {Array<any>} messages
   * @param {{force?: boolean}} [options]
   */
  function seedStatsFromHistory(cid, messages, { force = false } = {}) {
    if (!force && statsByCid.has(cid)) return;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const stats = messages[i]?.stats;
      if (stats && typeof stats === "object") {
        statsByCid.set(cid, { ...stats, __live: false });
        return;
      }
    }
  }

  /** @param {string} cid @param {number} page */
  async function fetchHistoryPage(cid, page) {
    const entry = ensureHistory(cid);
    if (entry.loading) return { prepended: [] };
    entry.loading = true;
    emit("messages");
    try {
      const data = await api.getHistory(cid, { page, size: entry.size });
      const incoming = data.messages.map(normalizeMessage);
      if (page <= 1) {
        entry.messages = incoming;
        entry.page = data.page || 1;
        seedStatsFromHistory(cid, incoming); // 常驻统计：页1含最新消息，恢复最近统计
      } else {
        // 向上 prepend 更早一页（页内旧→新，直接整页插到头部）
        entry.messages = [...incoming, ...entry.messages];
        entry.page = page;
      }
      entry.total = data.total;
      entry.hasMore = data.hasMore;
      entry.loaded = true;
      return { prepended: page > 1 ? incoming : [] };
    } finally {
      entry.loading = false;
      emit("messages");
    }
  }

  /** @param {string} cid */
  async function loadHistory(cid) {
    const entry = ensureHistory(cid);
    entry.messages = [];
    entry.page = 0;
    entry.hasMore = false;
    await fetchHistoryPage(cid, 1);
    // 若该会话有活跃 gen（刷新恢复），重建流式占位并重订阅；
    // 降级模式（流式不可用）不订阅，活跃 gen 保留供停止/轮询判定
    const genId = activeGenByCid.get(cid);
    if (genId && state.streamAvailable) {
      restoreStream(cid, genId);
    }
  }

  /**
   * 刷新/重进会话时的流恢复：重订阅靠服务端全量重放重建文本。
   * loadConversations 兜底恢复与 loadHistory 恢复可能竞态双执行：已有同名流时
   * 直接跳过，避免覆盖正在积累的流式状态（重放重建由 sse onReset 通道负责）。
   * @param {string} cid @param {string} genId
   */
  function restoreStream(cid, genId) {
    if (streamsByGen.has(genId)) return;
    const stream = /** @type {StreamState} */ ({
      genId,
      cid,
      phase: "streaming",
      text: "",
      reasoning: "",
      reasoningActive: false,
      textActive: false,
      tools: [],
      attachments: [],
      segments: [],
      statsLast: null,
      lastNonFatalError: null,
      failed: false,
    });
    streamsByGen.set(genId, stream);
    streams.ensure(genId);
    emit("stream");
  }

  /** @param {string} cid @returns {boolean} 是否确实触发了重订阅 */
  function resubscribeIfActive(cid) {
    const genId = activeGenByCid.get(cid);
    if (!genId) return false;
    if (!state.streamAvailable) return false; // 降级模式：不订阅（评审发现 9 配套）
    if (!streamsByGen.has(genId)) restoreStream(cid, genId);
    else streams.ensure(genId);
    return true;
  }

  /* ── 会话/人格 ──────────────────────────────────────── */

  async function loadPersonas() {
    const data = await api.listPersonas();
    state.imageCapable = data.imageCapable;
    state.personas = data.personas;
    emit("personas");
  }

  /**
   * 服务端会话项合并本地活动时刻：取「服务端 updated_at 与本地 incoming 时刻」
   * 较晚者（后端口径已含索引 last_message_at，陈旧后端/mock 未追平时保留本地
   * 较新时间；服务端追平即撤本地覆盖）。
   * @param {any} convo
   * @returns {any}
   */
  function withLocalActivity(convo) {
    const cid = String(convo?.cid ?? "");
    if (!cid) return convo;
    const localAt = activityByCid.get(cid);
    if (!localAt) return convo;
    const serverAt = String(convo?.updated_at || "");
    if ((Date.parse(localAt) || 0) > (Date.parse(serverAt) || 0)) {
      return { ...convo, updated_at: localAt };
    }
    activityByCid.delete(cid); // 服务端已追平
    return convo;
  }

  async function loadConversations() {
    const serverList = await api.listConversations();
    state.conversations = (Array.isArray(serverList) ? serverList : [])
      .map(withLocalActivity)
      .sort((a, b) => (Date.parse(b?.updated_at || "") || 0) - (Date.parse(a?.updated_at || "") || 0));
    // T2 后台回复兜底恢复：busy 项携带 gen_id（REST 契约）。本地无该 cid 的
    // 活跃 gen 且未订阅该 genId 时（关标签页/换浏览器后 sessionStorage 已丢），
    // 从列表 gen_id 重建活跃 gen；当前会话再重建流式占位与订阅（服务端全量重放）。
    for (const convo of state.conversations) {
      const genId = convo?.gen_id ? String(convo.gen_id) : "";
      if (!convo?.cid || !convo.busy || !genId) continue;
      if (activeGenByCid.has(convo.cid)) continue; // 本地已有记录（异常态保守跳过，不覆盖）
      if (streamsByGen.has(genId)) continue; // 已在订阅中
      setActiveGen(convo.cid, genId);
      if (convo.cid === state.currentCid && state.streamAvailable) {
        restoreStream(convo.cid, genId);
      }
    }
    state.conversationsLoaded = true;
    emit("conversations");
  }

  /**
   * 确保会话列表已成功装载（人格切换守卫）：已加载立即 resolve；否则复用/发起一次
   * loadConversations()（失败 rethrow 且不置 loaded，调用方绝不据此误建会话）。
   * @returns {Promise<void>}
   */
  function ensureConversationsLoaded() {
    if (state.conversationsLoaded) return Promise.resolve();
    if (!conversationsLoadPromise) {
      conversationsLoadPromise = loadConversations().finally(() => {
        conversationsLoadPromise = null;
      });
    }
    return conversationsLoadPromise.then(() => undefined);
  }

  let convoRefreshTimer = null;
  function refreshConversationsSoon() {
    if (convoRefreshTimer !== null) return;
    convoRefreshTimer = window.setTimeout(async () => {
      convoRefreshTimer = null;
      try {
        await loadConversations();
      } catch {
        /* 列表刷新失败不阻塞 UI */
      }
    }, 600);
  }

  /** @param {string} cid */
  function isBusy(cid) {
    const convo = state.conversations.find((item) => item.cid === cid);
    return Boolean(convo?.busy);
  }

  /** @param {string} cid @returns {any} */
  function conversationOf(cid) {
    return state.conversations.find((item) => item.cid === cid) || null;
  }

  /** @param {string} personaId @returns {any} */
  function personaOf(personaId) {
    return state.personas.find((item) => item.id === personaId) || null;
  }

  /* ── 社交状态：摘要 / 未读 / 置顶 / 抽屉 / 引用（topic: inbox / chrome / composer） ── */

  /**
   * 静默写入 UI 状态（不走 emit("ui")：避免触发 message.js renderAll 重建消息流）。
   * 持久化 safeStorage + 防抖同步宿主侧（与 updateUiSettings 同一写回链路）。
   * @param {Record<string, any>} patch
   * @param {"inbox"|"chrome"|"composer"} [topic]
   */
  function updateUiStateSilently(patch, topic = "inbox") {
    state.uiSettings = { ...state.uiSettings, ...(patch || {}) };
    safeStorage.setJson(KEY_UI_SETTINGS, state.uiSettings);
    scheduleUiSettingsSync();
    emit(topic);
  }

  /**
   * 某会话的最新阅读游标：本地 uiSettings.readCursors 与后端项 last_read_at 取较晚者。
   * @param {string} cid @returns {string}
   */
  function latestCursorOf(cid) {
    const local = String(state.uiSettings?.readCursors?.[cid] || "");
    const remote = String(conversationOf(cid)?.last_read_at || "");
    const candidates = [local, remote].filter(Boolean);
    if (candidates.length === 0) return "";
    candidates.sort((a, b) => (Date.parse(b) || 0) - (Date.parse(a) || 0));
    return candidates[0];
  }

  /**
   * 未读角标数：当前会话恒 0；本次运行累加计数优先；否则按「阅读游标早于
   * updated_at」派生 1（旧数据 last_read_at 缺省=updated_at，不会误标未读）。
   * updated_at 为后端会话活动时刻（宿主 updated_at ∪ 索引 last_message_at），
   * 因此刷新/新标签重开后主动消息未读仍可派生。
   * @param {string} cid @returns {number}
   */
  function unreadOf(cid) {
    if (!cid || cid === state.currentCid) return 0;
    const count = unreadByCid.get(cid) ?? 0;
    if (count > 0) return count;
    const convo = conversationOf(cid);
    if (!convo) return 0;
    const cursor = latestCursorOf(cid);
    const updated = String(convo.updated_at || "");
    const c = Date.parse(cursor);
    const u = Date.parse(updated);
    if (cursor && updated && Number.isFinite(c) && Number.isFinite(u) && c < u) return 1;
    return 0;
  }

  /**
   * 会话摘要回退链：本地最新活动 → 后端列表 last_excerpt → 已加载历史最后一条
   * 非空文本 → ""（侧栏据空值回退人格名文案，不报错）。
   * @param {string} cid @returns {string}
   */
  function excerptOf(cid) {
    if (!cid) return "";
    const local = excerptByCid.get(cid);
    if (local) return local;
    const remote = previewOf(conversationOf(cid)?.last_excerpt);
    if (remote) return remote;
    const messages = histories.get(cid)?.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const excerpt = previewOf(messages[i]?.text);
      if (excerpt) return excerpt;
    }
    return "";
  }

  /**
   * 置顶优先的会话排序（不修改 state.conversations 顺序）：置顶集合在前，其余按
   * updated_at 降序；列表渲染只读它，原始顺序保持供既有逻辑使用。
   * @returns {any[]}
   */
  function pinnedSortedConversations() {
    const pinned = new Set(Array.isArray(state.uiSettings?.pinnedCids) ? state.uiSettings.pinnedCids : []);
    return [...state.conversations].sort((a, b) => {
      const ap = pinned.has(a?.cid);
      const bp = pinned.has(b?.cid);
      if (ap !== bp) return ap ? -1 : 1;
      return (Date.parse(b?.updated_at || "") || 0) - (Date.parse(a?.updated_at || "") || 0);
    });
  }

  /**
   * 切换某会话置顶状态（silent：只 emit "inbox"，不重建消息流）。
   * @param {string} cid @returns {boolean} 切换后的置顶状态
   */
  function togglePinned(cid) {
    if (!cid) return false;
    const list = Array.isArray(state.uiSettings?.pinnedCids) ? state.uiSettings.pinnedCids : [];
    const exists = list.includes(cid);
    const next = exists ? list.filter((item) => item !== cid) : [...list, cid];
    updateUiStateSilently({ pinnedCids: next }, "inbox");
    return !exists;
  }

  /**
   * 标记某会话已读：清本地未读计数 + 写本地阅读游标（立即清零派生未读）+ 通知
   * 后端 POST conversations/<cid>/read（新后端会话项含 last_read_at 才调用；旧后端/
   * 旧 mock 跳过，避免 404 噪声；失败静默由本地游标兜底）。
   * @param {string} cid
   */
  function markConversationRead(cid) {
    if (!cid) return;
    const hadUnread = (unreadByCid.get(cid) ?? 0) > 0;
    if (hadUnread) unreadByCid.delete(cid);
    const convo = conversationOf(cid);
    const now = new Date().toISOString();
    const cursor = latestCursorOf(cid);
    const updatedAt = String(convo?.updated_at || "");
    const needsCursor = hadUnread
      || !cursor
      || (updatedAt && (Date.parse(cursor) || 0) < (Date.parse(updatedAt) || 0));
    if (needsCursor) {
      const readCursors = sanitizeReadCursors({ ...(state.uiSettings?.readCursors || {}), [cid]: now });
      updateUiStateSilently({ readCursors }, "inbox");
    }
    const backendIndexed = Boolean(convo) && Object.prototype.hasOwnProperty.call(convo, "last_read_at");
    if (!backendIndexed || typeof api.markConversationRead !== "function") return;
    api.markConversationRead(cid, now).then((result) => {
      const item = result?.conversation;
      if (!item || typeof item !== "object") return;
      const serverUpdated = String(item.updated_at || "");
      // 服务端在本轮已读落盘前又推进了活动时刻（如刚收到的回复）：视为同时已读
      // （否则刷新后「游标 < updated_at」会把自己正在看的会话误判未读）
      if (serverUpdated && (Date.parse(serverUpdated) || 0) > (Date.parse(latestCursorOf(cid)) || 0)) {
        const readCursors = sanitizeReadCursors({ ...(state.uiSettings?.readCursors || {}), [cid]: serverUpdated });
        updateUiStateSilently({ readCursors }, "inbox");
      }
      state.conversations = state.conversations.map((entry) => (
        entry.cid === cid
          ? {
              ...entry,
              updated_at: (Date.parse(serverUpdated) || 0) > (Date.parse(entry.updated_at || "") || 0)
                ? serverUpdated
                : entry.updated_at,
              last_read_at: String(item.last_read_at || entry.last_read_at || ""),
              last_excerpt: item.last_excerpt === undefined
                ? entry.last_excerpt
                : String(item.last_excerpt ?? ""),
            }
          : entry
      ));
      emit("inbox");
    }).catch(() => {
      /* 旧后端/网络失败：本地游标兜底，静默 */
    });
  }

  /** 当前会话标为已读（窗口重新可见 / 聚焦时调用；只触发 inbox 不重建消息流）。 */
  function markCurrentRead() {
    if (state.currentCid) markConversationRead(state.currentCid);
  }

  /**
   * 会话活动统一入口：更新摘要；incoming 时更新 updated_at 与排序；当前可见会话
   * 立即已读，非当前会话累加未读（发自己消息 incoming=false 只更新摘要不累加）。
   * @param {string} cid @param {any} text
   * @param {{incoming?: boolean}} [options]
   */
  function noteConversationActivity(cid, text, { incoming = false } = {}) {
    if (!cid) return;
    const excerpt = previewOf(text);
    if (excerpt) excerptByCid.set(cid, excerpt);
    const convo = conversationOf(cid);
    if (incoming) {
      const nowIso = new Date().toISOString();
      // 记本地活动时刻：随后的列表刷新（600ms 防抖）据此保留较新的 updated_at
      activityByCid.set(cid, nowIso);
      if (convo) {
        state.conversations = state.conversations
          .map((item) => (item.cid === cid ? { ...item, updated_at: nowIso } : item))
          .sort((a, b) => (Date.parse(b?.updated_at || "") || 0) - (Date.parse(a?.updated_at || "") || 0));
      }
    }
    const viewingNow = cid === state.currentCid
      && typeof document !== "undefined"
      && !document.hidden;
    if (incoming) {
      if (viewingNow) {
        markConversationRead(cid);
      } else {
        unreadByCid.set(cid, (unreadByCid.get(cid) ?? 0) + 1);
        emit("inbox");
      }
    } else {
      emit("inbox");
    }
  }

  /**
   * 资料抽屉开合（chrome topic：不重建消息流、不重播消息动画）。
   * @param {boolean} open
   */
  function setProfileOpen(open) {
    const next = Boolean(open);
    if (state.profileOpen === next) return;
    state.profileOpen = next;
    emit("chrome");
  }

  /**
   * 设置引用草稿（消息操作条「引用」→ 输入区引用预览条）。
   * @param {{text: string, role?: string, sender?: string, msgId?: string}|null} payload
   */
  function setQuotePreview(payload) {
    if (!payload || !String(payload.text ?? "").trim()) {
      clearQuotePreview();
      return;
    }
    state.quotePreview = {
      text: String(payload.text ?? ""),
      role: payload.role === "user" ? "user" : "assistant",
      sender: String(payload.sender ?? ""),
      msgId: String(payload.msgId ?? ""),
    };
    emit("composer");
  }

  /** 清空引用草稿（composer topic）。 */
  function clearQuotePreview() {
    if (!state.quotePreview) return;
    state.quotePreview = null;
    emit("composer");
  }

  /**
   * 启动超时后数据仍在后台装载时置真（chrome topic → 顶栏下方提示横幅）。
   * @param {boolean} value
   */
  function setBootLoading(value) {
    const next = Boolean(value);
    if (state.bootLoading === next) return;
    state.bootLoading = next;
    emit("chrome");
  }

  /** @param {string} cid */
  async function switchConversation(cid) {
    if (state.currentCid === cid) return;
    // 切换会话清空待发送引用草稿（引用只属于一次发送，不跨会话残留）
    if (state.quotePreview) clearQuotePreview();
    state.currentCid = cid;
    safeStorage.set(KEY_CURRENT_CID, cid);
    state.switchTick += 1;
    state.bannerGone = false;
    emit("ui");
    emit("messages");
    markConversationRead(cid); // 切到即清零未读并刷新阅读游标（inbox topic）
    const entry = ensureHistory(cid);
    if (!entry.loaded) {
      await loadHistory(cid);
    } else {
      resubscribeIfActive(cid);
    }
  }

  /** @param {string} personaId @param {string} [title] */
  async function createConversation(personaId, title) {
    const cid = await api.createConversation({ personaId, title });
    await loadConversations();
    await switchConversation(cid);
    return cid;
  }

  /** @param {string} cid */
  async function deleteConversation(cid) {
    // abort 该会话所有活跃流（本地关闭，不再重试）并中止降级轮询
    activePolls.delete(cid);
    for (const [genId, stream] of Array.from(streamsByGen.entries())) {
      if (stream.cid === cid) {
        streams.abort(genId);
        streamsByGen.delete(genId);
        clearActiveGen(cid);
      }
    }
    queuedByCid.delete(cid); // 合并队列随会话一并清空（T1）
    statsByCid.delete(cid); // 统计栏随会话一并清空（T4）
    unreadByCid.delete(cid);
    activityByCid.delete(cid);
    excerptByCid.delete(cid);
    // 置顶/本地阅读游标随会话一并清理（静默，不触发消息流重建）
    const pinned = Array.isArray(state.uiSettings?.pinnedCids) ? state.uiSettings.pinnedCids : [];
    const readCursors = { ...(state.uiSettings?.readCursors || {}) };
    if (pinned.includes(cid) || cid in readCursors) {
      delete readCursors[cid];
      updateUiStateSilently({ pinnedCids: pinned.filter((item) => item !== cid), readCursors }, "inbox");
    }
    if (state.quotePreview) clearQuotePreview(); // 引用草稿简单起见一律清空
    await api.deleteConversation(cid);
    histories.delete(cid);
    await loadConversations();
    if (state.currentCid === cid) {
      const next = state.conversations[0]?.cid ?? null;
      state.currentCid = null;
      if (next) await switchConversation(next);
      else {
        safeStorage.remove(KEY_CURRENT_CID);
        emit("ui");
        emit("messages");
      }
    }
  }

  /* ── 发送 / 停止 ────────────────────────────────────── */

  /** @param {number} ms @returns {Promise<void>} */
  function sleep(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  /** 降级轮询进行中的 cid 集合（stopGeneration / 会话删除据此中止轮询）。@type {Set<string>} */
  const activePolls = new Set();

  /**
   * 流式不可用（兜底通道仅保 REST）时的降级：发送成功后轮询历史。
   * 完成判定用服务端 total 增量——页长封顶 30（size 上限 30），与本地条数
   * 对比在长历史（total≥30）下恒不命中（评审发现 4）。约 2 分钟超时后清理
   * pendingPoll 占位并提示；stopGeneration / 会话删除会中止轮询。
   * @param {string} cid @param {number} baselineTotal 发送前服务端 total
   */
  async function pollHistoryUntilReply(cid, baselineTotal) {
    activePolls.add(cid);
    try {
      for (let attempt = 0; attempt < 30; attempt += 1) {
        await sleep(4000);
        if (!activePolls.has(cid)) return; // 已被停止/删除会话中止
        try {
          const data = await api.getHistory(cid, { page: 1, size: 30 });
          if (Number(data.total) > baselineTotal) {
            const entry = ensureHistory(cid);
            entry.messages = data.messages.map(normalizeMessage);
            entry.page = data.page || 1;
            entry.total = data.total;
            entry.hasMore = data.hasMore;
            entry.loaded = true;
            seedStatsFromHistory(cid, data.messages, { force: true }); // 常驻统计：降级路径唯一写入方
            clearActiveGen(cid); // 回复已落定，清活跃 gen（停止按钮随之切回发送）
            emit("messages");
            refreshConversationsSoon();
            return;
          }
        } catch {
          /* 单次轮询失败继续 */
        }
      }
      // 超时：清理 pendingPoll 占位并提示（评审发现 4）
      const entry = ensureHistory(cid);
      entry.messages = entry.messages.filter((item) => !item.pendingPoll);
      clearActiveGen(cid);
      emit("messages");
      toast(tf("error.pollTimeout", "等待回复超时：生成可能仍在进行，稍后刷新查看"), "warning");
    } finally {
      activePolls.delete(cid);
    }
  }

  /**
   * 发送消息。attachmentMetas 为 composer 上传完成后的附件元数据（契约同构）。
   * segments（v0.6.1 用户侧分段）：规范化后 ≥2 段时作为显式段边界随消息
   * 发送与本地乐观消息携带（渲染层按它立即重切 N 个用户气泡）；否则忽略并
   * 沿用原单条 text 行为（绝不按换行反推段边界）。
   * @param {{text: string, segments?: string[]|null, attachments?: any[]}} params
   */
  async function sendMessage({ text, segments = null, attachments = [] }) {
    let cid = state.currentCid;
    if (!cid) {
      // 无会话时按默认人格自动建会话（F6：无引导可完成「选人格→发消息」）
      const personaId = state.personas.find((item) => item.is_default)?.id ?? state.personas[0]?.id;
      if (!personaId) throw new Error("no persona available");
      cid = await createConversation(personaId);
    }
    // v1.1 可选字段 legacy:true：旧版归档只读。composer 已禁发（canSend 短路），
    // 这里兜底拦截绕过 UI 的直调路径；deleteConversation 不受限。
    if (conversationOf(cid)?.legacy) {
      throw new Error(t("composer.legacyNotice", "旧版会话为只读归档，无法继续对话"));
    }
    // 分段规范化（与后端 user_segments 契约一致）：strip、去空，≥2 段才保留；
    // 保留后正文以单换行 join 为权威（与后端历史/回读同源），不足 2 段原样用 text
    const cleanSegments = Array.isArray(segments)
      ? segments
        .map((item) => String(item ?? "").trim())
        .filter((item) => item.length > 0)
      : [];
    const keptSegments = cleanSegments.length >= 2 ? cleanSegments : null;
    // 与后端一致的上限校验（仅多段发送时生效；单段/普通 text 不受此限制）
    if (
      keptSegments
      && (keptSegments.length > MAX_SEGMENTS
        || keptSegments.some((item) => item.length > MAX_SEGMENT_CHARS)
        || keptSegments.join("\n").length > MAX_TOTAL_CHARS)
    ) {
      throw new Error(t("error.segmentsTooLarge", "合并内容过多：最多 50 段，且总长度不超过 100000 字符"));
    }
    const fullText = keptSegments ? keptSegments.join("\n") : text;
    const fileIds = attachments.map((meta) => String(meta.file_id));
    const userMessage = normalizeMessage({
      id: localId(),
      role: "user",
      ts: new Date().toISOString(),
      text: fullText,
      segments: keptSegments,
      attachments,
      local: true,
    });
    const entry = ensureHistory(cid);
    entry.messages.push(userMessage);
    emit("messages");
    // 会话摘要即时更新（自己发送只更新摘要与排序，不累加未读）
    noteConversationActivity(cid, fullText, { incoming: false });

    // 乐观气泡回滚：api.send 抛错时把刚 push 的用户气泡从历史移除再上抛——
    // composer 失败分支保留合并队列供重试，不回滚会在重试成功后出现重复气泡。
    // 降级分支的 pendingPoll 占位在 api.send 成功后才 push，无需回滚。
    try {
      // 降级分支：流式不可用 → 不建流式占位，发送后轮询历史（total 增量判定，
      // 评审发现 4）；登记活跃 gen_id 使 stop/<gen_id> 在降级模式同样可用（发现 9）
      if (!state.streamAvailable) {
        const baselineTotal = Number(entry.total ?? 0);
        const genId = await api.send(cid, fullText, fileIds, keptSegments);
        entry.messages.push(normalizeMessage({
          id: localId(),
          role: "assistant",
          ts: new Date().toISOString(),
          text: "",
          pendingPoll: true,
        }));
        emit("messages");
        setActiveGen(cid, genId);
        pollHistoryUntilReply(cid, baselineTotal);
        refreshConversationsSoon();
        return { cid, genId };
      }

      const genId = await api.send(cid, fullText, fileIds, keptSegments);
      const stream = /** @type {StreamState} */ ({
        genId,
        cid,
        phase: "streaming",
        text: "",
        reasoning: "",
        reasoningActive: false,
        textActive: false,
        tools: [],
        attachments: [],
        segments: [],
        statsLast: null,
        lastNonFatalError: null,
        failed: false,
      });
      streamsByGen.set(genId, stream);
      setActiveGen(cid, genId);
      // 流式占位消息（done 时替换为正式消息）
      entry.messages.push(normalizeMessage({
        id: `stream:${genId}`,
        role: "assistant",
        ts: new Date().toISOString(),
        text: "",
        streamingGenId: genId,
      }));
      emit("stream");
      streams.ensure(genId);
      refreshConversationsSoon();
      return { cid, genId };
    } catch (error) {
      const bubbleIndex = entry.messages.indexOf(userMessage);
      if (bubbleIndex >= 0) entry.messages.splice(bubbleIndex, 1);
      emit("messages");
      throw error;
    }
  }

  /** @param {string} cid */
  async function stopGeneration(cid) {
    const genId = activeGenByCid.get(cid);
    if (!genId) return false;
    // 降级模式：无流式订阅，无 SSE 终态事件可等 —— 本地收尾（评审发现 9）
    const isDegrade = !streamsByGen.has(genId);
    try {
      await api.stop(genId);
      if (isDegrade) {
        activePolls.delete(cid);
        clearActiveGen(cid);
        const entry = ensureHistory(cid);
        entry.messages = entry.messages.filter((item) => !item.pendingPoll);
        emit("messages");
        emit("stream");
        refreshConversationsSoon();
      }
      // 流式模式：契约规定服务端先写入 stopped 终态再 cancel，等终态事件落 UI
      return true;
    } catch (error) {
      const status = error?.status ?? 0;
      if (status === 404) {
        // gen 不存在或已结束：本地按 stopped 落定
        streams.abort(genId);
        activePolls.delete(cid);
        const stream = streamsByGen.get(genId);
        if (stream) {
          streamsByGen.delete(genId);
          clearActiveGen(cid);
          const history = ensureHistory(cid);
          history.messages = history.messages.filter((item) => item.id !== `stream:${genId}`);
          history.messages.push(normalizeMessage(streamToMessage(stream, "stopped", { message: "" })));
          emit("messages");
        }
        return true;
      }
      throw error;
    }
  }

  /* ── 合并队列（T1 多轮防抖合并发送） ─────────────────── */

  /**
   * 把一条待发送消息并入该会话的合并队列（busy 排队场景：composer 在 busy 时
   * 经此入队；下一轮发送时与输入合并成一条消息一次发出）。仅入队不发送。
   * @param {string} cid
   * @param {{text?: string, attachments?: any[]}} params attachments 为上传完成的元数据（契约同构）
   */
  function queueMessage(cid, { text = "", attachments = [] } = {}) {
    if (!cid) return;
    const list = queuedByCid.get(cid) ?? [];
    list.push({
      text: String(text ?? ""),
      attachments: Array.isArray(attachments) ? attachments : [],
    });
    queuedByCid.set(cid, list);
    emit("messages");
  }

  /**
   * 从合并队列移除一条待合并消息（队列消息卡上的移除按钮）。
   * @param {string} cid @param {number} index viewMessages 合成时的 queuedIndex
   */
  function removeQueued(cid, index) {
    const list = queuedByCid.get(cid);
    if (!list || !Number.isInteger(index) || index < 0 || index >= list.length) return;
    list.splice(index, 1);
    if (list.length === 0) queuedByCid.delete(cid);
    emit("messages");
  }

  /**
   * @param {string} cid
   * @returns {Array<{text: string, attachments: any[]}>} 该会话的合并队列（无队列返回 []）
   */
  function queuedOf(cid) {
    return cid ? queuedByCid.get(cid) ?? [] : [];
  }

  /* ── 连接心跳 ───────────────────────────────────────── */

  async function ping() {
    try {
      await api.health();
      if (state.conn !== "ok") {
        state.conn = "ok";
        emit("conn");
      }
      return true;
    } catch {
      if (state.conn === "ok") {
        state.conn = "reconnecting";
        emit("conn");
      }
      return false;
    }
  }

  /** @param {"ok"|"reconnecting"|"offline"} value */
  function setConn(value) {
    if (state.conn !== value) {
      state.conn = value;
      emit("conn");
    }
  }

  /* ── 派生读取 ───────────────────────────────────────── */

  function currentHistory() {
    return state.currentCid ? histories.get(state.currentCid) ?? null : null;
  }

  /**
   * 渲染用消息列表：历史消息 + 合并队列合成消息 + 当前会话的流式占位合成。
   * 队列合成消息插在历史之后、流式占位之前（T1）。
   * @param {string} cid
   */
  function viewMessages(cid) {
    const entry = histories.get(cid);
    const base = entry ? entry.messages : [];
    // 合并队列合成消息（queued:true 供渲染层加「待合并」徽标与移除按钮）
    const queued = queuedOf(cid).map((item, idx) => ({
      id: `queued:${cid}:${idx}`,
      role: "user",
      ts: "",
      text: String(item?.text ?? ""),
      attachments: Array.isArray(item?.attachments) ? item.attachments.map((a) => ({ ...a })) : [],
      queued: true,
      queuedIndex: idx,
      local: true,
    }));
    const genId = activeGenByCid.get(cid);
    const stream = genId ? streamsByGen.get(genId) : null;
    if (!stream) {
      // 降级模式（无流式状态）：队列消息同样插到 pendingPoll 占位之前，
      // 与流式分支时序一致（等待占位恒在列表最末）
      const copy = base.map((item) => ({ ...item }));
      const pendingIndex = copy.findIndex((item) => item.pendingPoll);
      if (pendingIndex >= 0) {
        return [...copy.slice(0, pendingIndex), ...queued, ...copy.slice(pendingIndex)];
      }
      return [...copy, ...queued];
    }
    // 流式占位：动态合成（消息列表里的占位仅保证顺序位置）
    const placeholderIndex = base.findIndex((item) => item.id === `stream:${genId}`);
    // 段定格气泡（v0.6.0）：stream.segments 中 streaming=false 的非流式段合成
    // 临时气泡（id seg:<genId>:<index>，与刷新后按 segments 元数据重切的
    // m_<行id>:<index> 在终态升级时精确衔接）；流式段（streaming=true）不合成
    // ——流式增量已在占位上屏，段文本仅记录供终态拆分。v0.6.0 一轮一行、
    // 合并行 end 才落库，段帧期间 base 无该轮行，无 v0.5.0 flush 的 baseIds
    // 碰撞窗口（原刷新恢复过滤不再需要）
    const segmentViews = (stream.segments ?? [])
      .filter((segment) => segment && segment.streaming === false)
      .map((segment) => normalizeMessage({
        id: `seg:${genId}:${segment.index}`,
        role: "assistant",
        ts: segment.ts || "",
        text: String(segment.text ?? ""),
        // 流式未终态时总段数未知：只记段序，终态/刷新后补全 SEG 标
        segmentIndex: Number.isInteger(segment.index) ? segment.index + 1 : null,
      }));
    const streamView = {
      id: `stream:${genId}`,
      role: "assistant",
      ts: new Date().toISOString(),
      text: stream.text,
      reasoning: stream.reasoning ? { content: stream.reasoning } : null,
      reasoningActive: stream.reasoningActive,
      textActive: stream.textActive,
      tools: stream.tools.map((tool) => ({ ...tool })),
      attachments: Array.isArray(stream.attachments) ? stream.attachments.map((a) => ({ ...a })) : [],
      usage: null,
      error: stream.lastNonFatalError?.message ?? null,
      streaming: true,
      failed: stream.failed,
    };
    if (placeholderIndex >= 0) {
      const copy = base.map((item) => ({ ...item }));
      copy[placeholderIndex] = streamView;
      // 段定格气泡先于合并队列（沿用 v0.5.0 评审修正）：分段是本轮生成已产出
      // 的 bot 内容，队列气泡保持紧邻流式占位（T1 合并语义：下一轮发送时队列
      // 在占位之前合并发出），否则排队用户消息会显示在早于它的 bot 分段之前
      return [...copy.slice(0, placeholderIndex), ...segmentViews, ...queued, ...copy.slice(placeholderIndex)];
    }
    return [...base.map((item) => ({ ...item })), ...segmentViews, ...queued, streamView];
  }

  /* ── i18n 便捷（带 {var} 格式化） ───────────────────── */

  function tf(key, fallback, vars) {
    return formatVars(t(key, fallback), vars || {});
  }

  return {
    state,
    emit,
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    tf,
    t,
    ensureHistory,
    fetchHistoryPage,
    loadHistory,
    loadPersonas,
    loadConversations,
    loadInitial: async ({ onStage } = {}) => {
      /** 阶段进度回调（加载屏真实里程碑驱动；回调异常不影响启动） */
      const stage = (name, pct) => {
        try {
          onStage?.(name, pct);
        } catch {
          /* 忽略回调异常 */
        }
      };
      loadActiveGens();
      // 宿主侧 UI 设置（含头像）、展示配置与人格/会话并行拉取；首条消息渲染前完成合并
      const remoteSettingsTask = pullRemoteUiSettings();
      const remoteConfigTask = pullRemoteConfig();
      stage("personas", 40);
      await loadPersonas();
      stage("conversations", 60);
      await ensureConversationsLoaded();
      stage("settings", 72);
      await Promise.all([remoteSettingsTask, remoteConfigTask]);
      // 恢复上次会话，否则取最新一条
      const stored = safeStorage.get(KEY_CURRENT_CID);
      const initial = (stored && state.conversations.some((item) => item.cid === stored))
        ? stored
        : state.conversations[0]?.cid ?? null;
      if (initial) {
        stage("history", 82);
        await switchConversation(initial);
      }
      // 主动消息实时上屏（v0.5.0 条目4）：一条 watch 连接收全部会话（幂等；
      // 登录后 loadData 会再次进入 loadInitial，ensure 自身短路）
      stage("watch", 94);
      ensureWatch();
      stage("ready", 100);
    },
    switchConversation,
    createConversation,
    deleteConversation,
    isBusy,
    conversationOf,
    personaOf,
    ensureConversationsLoaded,
    pinnedSortedConversations,
    togglePinned,
    unreadOf,
    excerptOf,
    markConversationRead,
    markCurrentRead,
    noteConversationActivity,
    setProfileOpen,
    setQuotePreview,
    clearQuotePreview,
    setBootLoading,
    sendMessage,
    stopGeneration,
    queueMessage,
    removeQueued,
    queuedOf,
    // 统计栏载荷（累计口径）：cache_rate 为会话累计聚合（cacheAggregateOf），
    // context_tokens/max 仍取最近快照（statsByCid，上下文是「当前值」非累计）
    statsBarOf: (cid) => {
      const snapshot = cid ? statsByCid.get(cid) ?? null : null;
      return {
        cache_rate: cacheAggregateOf(cid).rate,
        context_tokens: snapshot?.context_tokens ?? null,
        max_context_tokens: snapshot?.max_context_tokens ?? null,
      };
    },
    ping,
    ensureWatch,
    setConn,
    currentHistory,
    viewMessages,
    historyEntryOf: (cid) => histories.get(cid) ?? null,
    activeGenOf: (cid) => activeGenByCid.get(cid) ?? null,
    streamOfGen: (genId) => streamsByGen.get(genId) ?? null,
    streamForCid: (cid) => {
      const genId = activeGenByCid.get(cid);
      return genId ? streamsByGen.get(genId) ?? null : null;
    },
    setLocale: (value) => {
      state.locale = value;
      emit("ui");
    },
    setSidebarCollapsed: (value) => {
      state.sidebarCollapsed = value;
      emit("ui");
    },
    /** UI 自定义合并写入（设置面板；持久化 safeStorage + 防抖同步宿主侧，W7/v0.3.1）。 */
    updateUiSettings: (patch) => {
      const nextPatch = patch && typeof patch === "object" ? { ...patch } : {};
      if ("themeMode" in nextPatch) nextPatch.themeMode = normalizeThemeMode(nextPatch.themeMode);
      state.uiSettings = { ...state.uiSettings, ...nextPatch };
      safeStorage.setJson(KEY_UI_SETTINGS, state.uiSettings);
      emit("ui");
      scheduleUiSettingsSync();
    },
    dismissBannerGone: () => {
      state.bannerGone = false;
      emit("ui");
    },
    setStreamAvailable: (value) => {
      state.streamAvailable = value;
      emit("ui");
    },
  };
}
