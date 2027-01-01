/**
 * api.js — REST 契约封装（契约「REST」节；全部网络出口之一）。
 *
 * - endpoint 均为插件内相对路径，勿以 / 开头（bridge / standalone 共用）。
 * - 删除会话统一走 POST conversations/<cid>/delete（契约别名端点，语义与
 *   DELETE conversations/<cid> 完全一致；bridge SDK 无 DELETE 方法，统一走
 *   别名可在两种入口共用同一条路径）。
 * - 错误归一化：同时兼容「包裹」{code,error,message} 与「裸 dict」两种形状；
 *   归一为 ApiError{status, slug, code, message}。
 */

import { TransportError } from "./bridge-client.js";

export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number, slug?: string, code?: number, cause?: any}} [meta]
   */
  constructor(message, meta = {}) {
    super(message);
    this.name = "ApiError";
    this.status = meta.status ?? 0;
    this.slug = meta.slug ?? "";
    this.code = meta.code ?? 0;
    this.cause = meta.cause ?? null;
  }

  /** @param {string} slug */
  isSlug(slug) {
    return this.slug === slug;
  }

  /** @param {number} status */
  isStatus(status) {
    return this.status === status;
  }
}

/**
 * 把传输层抛出的任意错误归一为 ApiError。
 * bridge 父页面 reject 的 message 可能是字符串化 JSON，尝试解析还原包裹形状。
 * @param {any} error
 * @returns {ApiError}
 */
export function normalizeError(error) {
  if (error instanceof ApiError) return error;
  if (error instanceof TransportError) {
    return new ApiError(error.message, {
      status: error.status,
      slug: error.slug,
      code: error.code,
      cause: error,
    });
  }
  // 兼容带 HTTP 元数据的普通 Error / plain object
  if (error && typeof error === "object" && typeof /** @type {any} */ (error).status === "number") {
    const anyError = /** @type {any} */ (error);
    return new ApiError(String(anyError.message ?? anyError.error ?? "request failed"), {
      status: anyError.status,
      slug: String(anyError.slug ?? ""),
      code: typeof anyError.code === "number" ? anyError.code : anyError.status,
      cause: error,
    });
  }
  if (error instanceof Error) {
    const text = error.message ?? String(error);
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") {
        return new ApiError(String(parsed.message ?? parsed.error ?? text), {
          status: typeof parsed.code === "number" ? parsed.code : 0,
          slug: String(parsed.error ?? parsed.slug ?? ""),
          code: typeof parsed.code === "number" ? parsed.code : 0,
          cause: error,
        });
      }
    } catch {
      /* 非 JSON 字符串错误 */
    }
    return new ApiError(text, { cause: error });
  }
  return new ApiError(String(error ?? "unknown error"), { cause: error });
}

/**
 * @param {import("./bridge-client.js").Transport} transport
 */
export function createApi(transport) {
  /**
   * GET health —— 连通性探测。
   * @returns {Promise<{status?: string, plugin?: string, version?: string}>}
   */
  async function health() {
    try {
      return await transport.apiGet("health", {});
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * GET personas → {"image_capable": bool, "personas": [...]}
   */
  async function listPersonas() {
    try {
      const data = await transport.apiGet("personas", {});
      return {
        imageCapable: Boolean(data?.image_capable),
        personas: Array.isArray(data?.personas) ? data.personas : [],
      };
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * GET conversations → {"conversations":[{cid,title,persona_id,updated_at,
   * last_excerpt,last_read_at,busy,gen_id,legacy?}]}。
   * last_excerpt/last_read_at 为后端会话索引字段（旧后端缺省时前端优雅回退）。
   */
  async function listConversations() {
    try {
      const data = await transport.apiGet("conversations", {});
      return Array.isArray(data?.conversations) ? data.conversations : [];
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * POST conversations/<cid>/read {read_at?} → {ok, conversation}
   * 标记会话已读（后端更新阅读游标并返回更新后的会话摘要项）。
   * @param {string} cid
   * @param {string} [readAt] 可选 ISO8601 游标时刻；缺省服务器当前时刻
   */
  async function markConversationRead(cid, readAt) {
    try {
      const body = {};
      if (readAt) body.read_at = readAt;
      const data = await transport.apiPost(`conversations/${encodeURIComponent(cid)}/read`, body);
      return {
        ok: Boolean(data?.ok),
        conversation: data?.conversation && typeof data.conversation === "object" ? data.conversation : null,
      };
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * POST conversations {persona_id, title?} → {cid}
   * @param {{personaId: string, title?: string}} params
   */
  async function createConversation({ personaId, title }) {
    try {
      const body = { persona_id: personaId };
      if (title) body.title = title;
      const data = await transport.apiPost("conversations", body);
      return String(data?.cid ?? "");
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * 删除会话：POST conversations/<cid>/delete（契约别名端点）。
   * @param {string} cid
   * @returns {Promise<{ok: boolean}>}
   */
  async function deleteConversation(cid) {
    try {
      const data = await transport.apiPost(`conversations/${encodeURIComponent(cid)}/delete`, {});
      return { ok: Boolean(data?.ok) };
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * GET history/<cid>?page=&size= → 富历史分页；page≥1，page=1 为最新一页，
   * 页内消息旧→新。
   * @param {string} cid
   * @param {{page?: number, size?: number}} [params]
   */
  async function getHistory(cid, params = {}) {
    const page = Math.max(1, params.page ?? 1);
    const size = Math.min(100, Math.max(1, params.size ?? 30));
    try {
      const data = await transport.apiGet(`history/${encodeURIComponent(cid)}`, {
        page,
        size,
      });
      return {
        cid: String(data?.cid ?? cid),
        page: Number(data?.page ?? page),
        size: Number(data?.size ?? size),
        total: Number(data?.total ?? 0),
        hasMore: Boolean(data?.has_more),
        messages: Array.isArray(data?.messages) ? data.messages : [],
      };
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * POST send {cid, text, file_ids[], segments?[]} → {gen_id}（恒 200；校验失败才 4xx）。
   * 409 双分支：session_busy（同会话生成中）/ concurrency_limit（全局并发满）。
   * segments（v0.6.1 用户侧分段）：仅当为 ≥2 项的数组时才随请求发送，后端以
   * "\n".join(segments) 为权威正文并在平台历史写入 segments 元数据。
   * @param {string} cid
   * @param {string} text
   * @param {string[]} fileIds
   * @param {string[]|null} [segments]
   */
  async function send(cid, text, fileIds, segments = null) {
    try {
      const body = {
        cid,
        text,
        file_ids: Array.isArray(fileIds) ? fileIds : [],
      };
      if (Array.isArray(segments) && segments.length >= 2) body.segments = segments;
      const data = await transport.apiPost("send", body);
      return String(data?.gen_id ?? "");
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * POST stop/<gen_id> → {ok:true, stopped:true}；gen_id 不存在或已结束 → 404。
   * @param {string} genId
   */
  async function stop(genId) {
    try {
      const data = await transport.apiPost(`stop/${encodeURIComponent(genId)}`, {});
      return { ok: Boolean(data?.ok), stopped: Boolean(data?.stopped) };
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * POST upload（multipart 字段名 file，单文件）→ 附件元数据。
   * 413 payload_too_large / 415 unsupported_media_type 由 ApiError.slug 区分。
   * onProgress 仅 standalone（XHR 真进度）会回调；
   * bridge/fallback 协议无进度事件，回调不会触发（UI 走不确定态）。
   * @param {File} file
   * @param {((p: {loaded: number, total: number}) => void) | undefined} [onProgress]
   */
  async function upload(file, onProgress) {
    try {
      return await transport.upload("upload", file, onProgress);
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * 触发浏览器下载原图（内嵌 bridge.download("files/<file_id>")；standalone 带 token 直链）。
   * @param {string} fileId
   * @param {string} [filename]
   */
  function downloadFile(fileId, filename) {
    return transport.download(`files/${encodeURIComponent(fileId)}`, {}, filename);
  }

  /**
   * 独立端口原图 <img src>（契约：/api/files/<id>?token=...）。
   * 内嵌模式无此能力（沙箱 iframe 无法带鉴权头），返回 null。
   * @param {string} fileId
   */
  function mediaUrl(fileId) {
    if (typeof transport.mediaUrl === "function") {
      return transport.mediaUrl(`files/${encodeURIComponent(fileId)}`, {});
    }
    return null;
  }

  /**
   * GET ui/settings → {settings} —— 宿主侧持久化的界面设置（头像字段由
   * User_head/LLM_head.png 回填 data URL）。旧版后端无此端点时抛
   * ApiError(404)，调用方按「沿用本地设置」降级处理。
   * 会话摘要与阅读游标不经此端点：随 GET conversations 项字段
   * （last_excerpt/last_read_at）下发，已读经 POST conversations/<cid>/read 落盘。
   * @returns {Promise<Record<string, any> | null>}
   */
  async function getUiSettings() {
    try {
      const data = await transport.apiGet("ui/settings", {});
      return data?.settings && typeof data.settings === "object" ? data.settings : null;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * POST ui/settings（body 为 uiSettings 全量）→ {ok, settings}。头像 data URL
   * 由后端落盘为固定文件（User_head.png / LLM_head.png，覆盖旧文件），响应
   * settings 为落盘后的权威回读。
   * @param {Record<string, any>} settings
   * @returns {Promise<Record<string, any> | null>}
   */
  async function saveUiSettings(settings) {
    try {
      const data = await transport.apiPost("ui/settings", settings ?? {});
      return data?.settings && typeof data.settings === "object" ? data.settings : null;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * GET config → {user_display_name, streaming_response} —— 插件展示配置
   * （用户消息显示名 + 非流式开关；streaming_response 为 T3 新增可选字段，
   * 旧版后端缺省，调用方按 boolean 缺省 true 处理）。
   * 旧版后端无此端点时抛 ApiError(404)，调用方按「沿用默认 USER」降级。
   * @returns {Promise<{user_display_name: string, streaming_response?: boolean} | null>}
   */
  async function getConfig() {
    try {
      const data = await transport.apiGet("config", {});
      return data && typeof data === "object" ? data : null;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  return {
    health,
    listPersonas,
    listConversations,
    markConversationRead,
    createConversation,
    deleteConversation,
    getHistory,
    send,
    stop,
    upload,
    downloadFile,
    mediaUrl,
    getConfig,
    getUiSettings,
    saveUiSettings,
  };
}
