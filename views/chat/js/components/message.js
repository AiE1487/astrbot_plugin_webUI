/**
 * message.js — 消息流渲染（M2 ③ / M3 ④⑤ / M4 ② + W1/W2/W4/W6）。
 *
 * 渲染策略（增量渲染合并 DOM 写入）：
 * - 'messages' topic → 全量重建（页面加载 / 发送 / 终态落定 / 分页，频率低）；
 * - 'stream' topic → 仅原位更新流式占位消息的 markdown 正文 / 思考区 / 工具面板，
 *   不重建整列表；store 层已按微任务合并同帧多次事件，markdown 重渲染再经
 *   100ms 时间节流合帧（setTimeout 兜底，后台标签页 rAF 不触发的场景也能渲染）。
 * - 正文与用户输入均经 markdown.js 渲染（DOM 构建，零 innerHTML）；
 * - AI 消息的 meta 标签显示当前会话生效人格名（绑定缺省/已删时按默认人格
 *   名展示，无人格时回退 "AI"，与后端 persona_id 解析口径一致）；
 * - 搜索引用（C1）：助手消息正文 <ref>index</ref> 渲染为来源徽章（refs.js 从
 *   tools[].result 提取映射，markdown.js options.refs 消费），正文引用过的来源
 *   另以 chips 脚注列出；流式期间映射随 tool_result 增量重建、脚注随 100ms 合帧
 *   同步（refs 只随 text_delta 进入正文，无需独立节流通道）；
 * - 社交骨架（avatar.js 全局统一头像，showAvatars 默认开启）：AI 靠左（外侧
 *   头像槽 + .msg-card）、用户靠右（外侧头像槽 + .msg-bubble），同一角色相邻
 *   <5 分钟连续分组（后续条目隐藏头像与 meta，头像槽留空占位）；消息操作条
 *   （复制 / 引用）挂在 .msg 行内、.msg-surface 之外；富内容加 .msg-main.msg-wide；
 * - 段合并行拆分（v0.6.0 assistant / v0.6.1 user）：消息带显式 segments 元数据
 *   （≥2 段）时拆为 N 个段气泡（id = m_<行id>:<index>，整轮修饰挂末段），并包进
 *   .seg-group（SEG 微标始终可见）；流式终态/临时段气泡（segmentTotal>=2 且无
 *   segments 数组）在 renderAll 中按同源键 + 同 ts 连续合并进同一个 .seg-group；
 *   queued 预览卡每项本就独立、不受拆分影响；
 * - 无会话空态仅提示「暂无对话」（默认人格自动建会话，无需选人格组件）；
 * - 历史分页向上 prepend（页+1），滚动位置保持。
 */

import { el, icon } from "../icons.js";
import { renderMarkdown, placeCursorAtEnd, safeUrl } from "../markdown.js";
import { collectSearchSources, collectUsedRefs } from "../refs.js";
import { createToolGroup, createToolPanel, formatSize, openLightbox, toast, copyText } from "./panels.js";
import { buildAvatar } from "./avatar.js";

/** 同一角色相邻消息合并为一组的最大时间间隔。 */
const GROUP_WINDOW_MS = 5 * 60 * 1000;

/** @param {string} iso */
function hhmm(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * 连续消息分组判定（<5 分钟同角色相邻视为同组；流式/占位/队列始终开新组）。
 * @param {{role?: string, ts?: string}|null} prevMeta
 * @param {any} nextMsg
 */
function canGroupWith(prevMeta, nextMsg) {
  if (!prevMeta || !nextMsg) return false;
  if (nextMsg.streaming || nextMsg.pendingPoll || nextMsg.queued) return false;
  if (prevMeta.role !== nextMsg.role) return false;
  const a = Date.parse(prevMeta.ts || "");
  const b = Date.parse(nextMsg.ts || "");
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const d = b - a;
  return d >= 0 && d < GROUP_WINDOW_MS;
}

/**
 * 富内容宽卡豁免（.msg-main.msg-wide）：代码块 / 表格 / 块级公式 / 工具面板 /
 * 搜索来源卡 / 图片附件 / 正文超过约 360 字。
 * @param {any} msg
 * @param {HTMLElement|null} [surface]
 */
function isWideMessage(msg, surface = null) {
  if (String(msg?.text ?? "").length > 360) return true;
  if (Array.isArray(msg?.tools) && msg.tools.length > 0) return true;
  if (Array.isArray(msg?.attachments) && msg.attachments.some((item) => item?.kind === "image")) return true;
  if (surface && surface.querySelector(".md-code, .md-table, .math-block, .msg-sources .ms-chip, .msg-attachments .attach-thumb")) {
    return true;
  }
  return false;
}

/**
 * 分段气泡同源键（id 去掉末尾段序号）：m_<rowId>:<index> → m_<rowId>；
 * seg:<genId>:<index> → seg:<genId>。非分段 id 返回 ""。
 * @param {any} msg
 * @returns {string}
 */
function segmentSourceKey(msg) {
  const id = String(msg?.id ?? "");
  const index = id.lastIndexOf(":");
  return index > 0 ? id.slice(0, index) : "";
}

/**
 * markdown 正文渲染进宿主容器；流式光标放最后一块可承载文本内。
 * @param {HTMLElement} host
 * @param {string} text
 * @param {HTMLElement} [cursor] 光标（display:none 时不放置）
 * @param {{refs: Map<string, {url?: string, title?: string, snippet?: string}>, missingHint: string}|null} [refCtx] 引用徽章上下文（助手消息传，用户消息缺省）
 * @param {string} [mathErrorHint] 公式解析失败降级节点 title 提示（i18n）
 */
function applyMarkdown(host, text, cursor, refCtx = null, mathErrorHint = undefined) {
  host.replaceChildren();
  if (!text) {
    host.style.display = "none"; // 兜底（CSS :empty 同效果）
    return;
  }
  host.style.display = "";
  /** @type {any} */
  const options = {};
  if (refCtx) {
    options.refs = refCtx.refs;
    options.missingHint = refCtx.missingHint;
  }
  if (mathErrorHint !== undefined) options.mathErrorHint = mathErrorHint;
  host.appendChild(renderMarkdown(text, options));
  // 渲染后放置光标：placeCursorAtEnd 不深入 .math-block/.katex，段落末尾为行内
  // 公式时光标挂在公式节点之后（公式内部无光标节点）；纯空白文本无块级产出
  // 时 firstElementChild 为空，跳过放置（光标保持隐藏）
  if (cursor && cursor.style.display !== "none") {
    const content = /** @type {HTMLElement|null} */ (host.firstElementChild);
    if (content) placeCursorAtEnd(content, cursor);
  }
}

/**
 * @param {{
 *   scrollEl: HTMLElement,      // #chat-scroll（滚动容器）
 *   store: any,
 *   api: any,
 *   transport: any,
 *   t: (key: string, fallback?: string, vars?: Record<string, string>) => string,
 *   onPinnedChange?: (pinned: boolean) => void,
 * }} deps
 */
export function createMessageFlow({ scrollEl, store, api, transport, t, onPinnedChange }) {
  const flow = el("div", { class: "message-flow" });
  scrollEl.appendChild(flow);

  /** 引用 index 的徽章/脚注序号（"34b2.1" → "1"，无点分用全量，脚注与徽章同口径） */
  function refLabel(index) {
    const dot = index.lastIndexOf(".");
    return dot >= 0 && dot + 1 < index.length ? index.slice(dot + 1) : index;
  }

  /**
   * 来源 chips 脚注（C1）：正文引用过且解析命中的搜索来源，标题可点回源页。
   * 折叠结构对齐思考区/工具组范式：头部按钮（图标+标题+计数+箭头）控制
   * .is-open，默认折叠；手动开合经 sourcesToggled 跨重建（流式合帧重建/
   * 全量重建）尊重，按消息 id（流式占位 = "stream:<genId>"）记忆。
   * @param {string} key 开合记忆键（消息 id）
   * @param {Array<{index: string, url: string, title: string}>} used collectUsedRefs 产出
   */
  function buildSourcesFooter(key, used) {
    const list = el("div", { class: "ms-list" });
    for (const ref of used) {
      const text = ref.title || ref.url || ref.index;
      const url = safeUrl(ref.url);
      const chip = url
        ? el("a", { class: "ms-chip", href: url, target: "_blank", rel: "noopener noreferrer" })
        : el("span", { class: "ms-chip" });
      chip.title = text;
      chip.append(
        el("span", { class: "ms-n", text: refLabel(ref.index) }),
        el("span", { class: "ms-title", text }),
      );
      list.appendChild(chip);
    }
    const root = el("div", { class: "msg-sources" },
      el("button", {
        class: "ms-head",
        type: "button",
        onclick: () => {
          const open = !root.classList.contains("is-open");
          sourcesToggled.set(key, open);
          root.classList.toggle("is-open", open);
        },
      },
        icon("link", { size: 12, className: "ms-head-icon" }),
        el("span", { class: "ms-head-title", text: t("msg.sources", "SOURCES · 参考来源") }),
        el("span", { class: "ms-count", text: `· ${used.length}` }),
        icon("chevronDown", { size: 12, className: "ms-chevron" }),
      ),
      el("div", { class: "ms-body" }, list),
    );
    root.classList.toggle("is-open", Boolean(sourcesToggled.get(key)));
    return root;
  }

  /**
   * 来源脚注同步：按正文引用重建折叠块（无来源时隐藏），流式占位与终态同构；
   * 开合态从 sourcesToggled 读取，重建不丢手动选择。
   * @param {HTMLElement} holder .msg-sources 容器
   * @param {string} key 开合记忆键（消息 id）
   * @param {string} text 正文
   * @param {Map<string, {url: string, title: string, snippet: string}>} sources 来源映射
   */
  function syncSourcesFooter(holder, key, text, sources) {
    const used = sources.size > 0 ? collectUsedRefs(text, sources) : [];
    holder.replaceChildren();
    if (used.length === 0) {
      holder.style.display = "none";
      return;
    }
    holder.style.display = "";
    holder.appendChild(buildSourcesFooter(key, used));
  }


  let currentCid = /** @type {string|null} */ (null);
  let pinned = true;
  /** @type {Map<string, boolean>} 用户手动开合的 reasoning（id → open） */
  const reasoningToggled = new Map();
  /** @type {Map<string, boolean>} 用户手动开合的工具组（msgId → open，跨重建尊重手动选择） */
  const toolGroupToggled = new Map();
  /** @type {Map<string, boolean>} 用户手动开合的来源脚注（msgId → open，跨重建尊重；默认折叠） */
  const sourcesToggled = new Map();
  /** @type {Map<string, boolean>} 思考区「跟随最新输出」标志（id → follow；缺省=跟随）。
   *  滚动监听维护：距底 <60px 恢复跟随、上翻即暂停（v0.5.0 条目3）——程序化
   *  滚到底部同样触发监听自动回置跟随态，无需区分滚动来源。 */
  const reasoningFollow = new Map();
  /** @type {{genId: string, msgId: string, mdHost: HTMLElement, cursor: HTMLElement, latestText: string, refCtx: {refs: Map<string, {url?: string, title?: string, snippet?: string}>, missingHint: string}, sourcesHolder: HTMLElement, sourcesKey: string, reasoningWrap: HTMLElement, reasoningText: Text, reasoningCursor: HTMLElement, reasoningHeadState: HTMLElement, reasoningBlock: HTMLElement, reasoningBody: HTMLElement | null, attachmentsHolder: HTMLElement, attachmentIds: Set<string>, toolGroup: {root: HTMLElement, body: HTMLElement, setCount: Function, autoOpen: Function, appendPanel: Function} | null, waitRow: HTMLElement, waitLabel: HTMLElement, panels: Map<string, {update: Function}>} | null} */
  let streamingRefs = null;
  let loadMoreBusy = false;

  const canFetchOriginal = transport.mode === "standalone";

  /* ── 滚动与分页 ─────────────────────────────────────── */

  function isNearBottom() {
    return scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 90;
  }

  function scrollToBottom(instant = false) {
    if (instant) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
      return;
    }
    // setTimeout 而非 rAF：后台/节流标签页中 rAF 可能整帧不触发，
    // 会导致自动滚动失效（流式渲染同理，见下方时间节流说明）
    window.setTimeout(() => {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }, 0);
  }

  async function loadMore() {
    const cid = currentCid;
    const entry = cid ? store.historyEntryOf(cid) : null;
    if (!cid || !entry?.hasMore || entry.loading || loadMoreBusy) return;
    loadMoreBusy = true;
    const prevHeight = scrollEl.scrollHeight;
    const prevTop = scrollEl.scrollTop;
    try {
      await store.fetchHistoryPage(cid, entry.page + 1);
      // onStoreChange 里的 renderAll 已重建；恢复滚动锚点，使视觉停留在原消息
      window.setTimeout(() => {
        scrollEl.scrollTop = prevTop + (scrollEl.scrollHeight - prevHeight);
      }, 0);
    } catch (error) {
      toast(error?.message || t("error.loadFailed", "加载失败"), "error");
    } finally {
      loadMoreBusy = false;
    }
  }

  let loadMoreTimer = 0;
  scrollEl.addEventListener("scroll", () => {
    const nearBottom = isNearBottom();
    if (nearBottom !== pinned) {
      pinned = nearBottom;
      onPinnedChange?.(pinned);
    }
    if (scrollEl.scrollTop < 80 && !loadMoreBusy) {
      window.clearTimeout(loadMoreTimer);
      loadMoreTimer = window.setTimeout(loadMore, 180);
    }
  });

  /* ── 子结构构建 ─────────────────────────────────────── */

  /**
   * 当前会话的 AI 展示名：会话生效人格名（后端已对 persona_id 空缺/已删人格
   * 回退默认人格）；绑定人格不在列表（如人格刚被删、列表未刷新）时回退默认
   * 人格名，再回退 "AI"。与 renderChrome 头部/侧栏人格名口径一致（W2）。
   */
  function assistantLabel() {
    const convo = store.conversationOf(currentCid);
    return store.personaOf(convo?.persona_id)?.name
      ?? store.state.personas.find((p) => p.is_default)?.name
      ?? t("msg.roleAssistant", "AI");
  }

  /** 用户展示名（meta 行）：插件配置 user_display_name 优先，空回退 i18n 默认 USER。 */
  function userLabel() {
    return String(store.state.userDisplayName ?? "").trim() || t("msg.roleUser", "USER");
  }

  /**
   * 等待行文案（T5f）：宿主 provider 关闭流式（streaming_response=false）时
   * 显示「{persona} 正在回复中」，否则维持「发送中…」。
   */
  function waitText() {
    if (store.state.streamingResponse === false) {
      return t("composer.replying", "{persona} 正在回复中").replace("{persona}", assistantLabel());
    }
    return t("composer.sending", "发送中…");
  }

  /**
   * 头像（全局统一，avatar.js）：AI 用统一几何徽标/全局头像，用户用图标/全局头像。
   * @param {boolean} isUser
   */
  function avatarFor(isUser) {
    return buildAvatar(isUser ? "user" : "assistant", store.state.uiSettings ?? {});
  }

  /** @param {any} meta 附件元数据（契约 upload 响应 / 富历史 attachments 项） */
  function buildAttachment(meta) {
    const isImage = meta.kind === "image";
    if (isImage) {
      const thumb = el("button", {
        class: "attach-thumb",
        type: "button",
        "aria-label": meta.name || "image",
        onclick: () => openLightbox({ meta, api, t, canFetchOriginal }),
      });
      if (meta.preview) {
        const img = el("img", { src: meta.preview, alt: meta.name || "image" });
        // preview 加载失败（data URL 损坏等）：回退占位图标而非浏览器破图
        img.addEventListener("error", () => {
          img.replaceWith(el("span", { class: "ap-file-icon" }, icon("image", { size: 20 })));
        }, { once: true });
        thumb.appendChild(img);
      } else {
        // preview 缺失（如非图像素材）：占位图标而非空框
        thumb.appendChild(el("span", { class: "ap-file-icon" }, icon("image", { size: 20 })));
      }
      return thumb;
    }
    return el("button", {
      class: "attach-file",
      type: "button",
      onclick: () => openLightbox({ meta, api, t, canFetchOriginal }),
    },
      icon("fileText", { size: 18 }),
      el("span", { class: "af-info" },
        el("span", { class: "af-name", text: meta.name || "file" }),
        el("span", { class: "af-size" },
          `${meta.mime || ""} · ${formatSize(Number(meta.size ?? 0))}`,
          meta.truncated ? el("span", { class: "af-truncated", text: ` · ${t("attach.truncated", "已截断")}` }) : null,
        ),
      ),
    );
  }

  /**
   * 思考体滚动监听（v0.5.0 条目3）：距底 <60px 置跟随、上翻即暂停。程序化
   * 滚到底部同样触发本监听自动回置跟随态；回到底部后自动恢复跟随。
   * @param {string} id @param {HTMLElement} body
   */
  function attachReasoningFollow(id, body) {
    body.addEventListener("scroll", () => {
      const dist = body.scrollHeight - body.scrollTop - body.clientHeight;
      reasoningFollow.set(id, dist < 60);
    }, { passive: true });
  }

  /**
   * 思考折叠区。
   * @param {{id: string, reasoning?: any, reasoningActive?: boolean, streaming?: boolean}} msg
   */
  function buildReasoning(msg) {
    const block = el("div", { class: "reasoning" });
    const headState = el("span", { class: "reasoning-state" });
    const reasoningText = document.createTextNode("");
    const reasoningCursor = el("span", { class: "breathe-cursor", style: { display: "none" } });
    const body = el("div", { class: "reasoning-body" },
      el("span", { class: "reasoning-text" }, reasoningText, reasoningCursor),
    );
    const chevron = icon("chevronDown", { size: 12, className: "reasoning-chevron" });
    const head = el("button", {
      class: "reasoning-head",
      type: "button",
      onclick: () => {
        reasoningToggled.set(msg.id, !block.classList.contains("is-open"));
        syncReasoning();
      },
    },
      icon("terminal", { size: 12 }),
      el("span", { class: "reasoning-title", text: t("msg.reasoning", "THINKING · 思考内容") }),
      headState,
      chevron,
    );
    block.append(head, body);
    attachReasoningFollow(msg.id, body);

    /** 按当前状态决定开合与文案。 */
    function syncReasoning() {
      const active = Boolean(msg.reasoningActive);
      const content = msg.reasoning?.content ?? "";
      reasoningText.textContent = content;
      reasoningCursor.style.display = active && msg.streaming ? "" : "none";
      const wasOpen = block.classList.contains("is-open");
      let open;
      if (reasoningToggled.has(msg.id)) {
        open = /** @type {boolean} */ (reasoningToggled.get(msg.id));
      } else if (msg.streaming) {
        open = active; // 流式：思考中自动展开、正文开始自动收起
      } else {
        open = Boolean(store.state.uiSettings?.showReasoningDefault ?? store.state.showReasoningDefault);
      }
      block.classList.toggle("is-open", open && Boolean(content));
      headState.textContent = msg.streaming && active
        ? t("msg.thinking", "THINKING · 思考中")
        : t("msg.reasoningDone", "已完成思考");
      block.style.display = content || active ? "" : "none";
      // T4/条目3：流式期间展开且「跟随」时滚到底部。跟随态由滚动监听维护
      //（程序化滚底后自动回置 true；用户上翻 ≥60px 暂停抢滚动、回到底部自动
      // 恢复）；收→开的瞬间强制滚底一次以建立初始跟随态——此前的「距底
      // <40px」护栏在合帧/重放爆发（单帧跳增超 40px）下永远无法建立，
      // 面板会永久停在开头
      if (msg.streaming && open && Boolean(content)
        && (reasoningFollow.get(msg.id) !== false || !wasOpen)) {
        body.scrollTop = body.scrollHeight;
      }
    }
    syncReasoning();
    return { block, body, syncReasoning };
  }

  /**
   * @param {any} msg 归一化消息或流式合成视图
   * @param {{grouped?: boolean, segItem?: boolean}} [ctx]
   *        grouped=true 为连续分组后续条目（不渲染头像、CSS 隐藏 meta）；
   *        segItem=true 为分段条目（`.seg-item`，meta 与 SEG 微标始终可见）
   */
  function buildMessage(msg, ctx = {}) {
    const isUser = msg.role === "user";
    const settings = store.state.uiSettings ?? {};
    const showAvatars = Boolean(settings.showAvatars);
    const grouped = Boolean(ctx.grouped);
    const segItem = Boolean(ctx.segItem);
    const wrap = el("div", {
      class: `msg ${isUser ? "is-user" : "is-assistant"}${showAvatars ? " has-avatars" : ""}${grouped ? " is-grouped" : " is-group-head"}${segItem ? " seg-item" : ""}`,
      "data-msg-id": String(msg.id ?? ""),
      "data-role": isUser ? "user" : "assistant",
      "data-seg-index": segItem && Number.isInteger(msg.segmentIndex) ? String(msg.segmentIndex) : undefined,
    });
    // 外侧头像占位槽（依角色分边：AI 左 / 用户右；分组后续条目留空占位保持气泡轴对齐）
    const avatarSlot = el("div", { class: "msg-avatar-slot" });
    if (showAvatars && !grouped) avatarSlot.appendChild(avatarFor(isUser));
    wrap.appendChild(avatarSlot);

    const main = el("div", { class: "msg-main" });
    wrap.appendChild(main);

    // ── 统一 meta 行：角色标签 + 段序/时间 + 待合并徽标与移除钮（两种角色同位置） ──
    const metaChildren = [
      el("span", { class: "msg-role-tag", text: isUser ? userLabel() : assistantLabel() }),
    ];
    const metaSubParts = [];
    let segTitle = "";
    if (Number.isInteger(msg.segmentIndex) && Number.isInteger(msg.segmentTotal) && msg.segmentTotal >= 2) {
      metaSubParts.push(t("msg.segment", "SEG {index}/{total}")
        .replace("{index}", String(msg.segmentIndex).padStart(2, "0"))
        .replace("{total}", String(msg.segmentTotal).padStart(2, "0")));
      segTitle = t("msg.segConnector", "分段 {index}/{total}")
        .replace("{index}", String(msg.segmentIndex))
        .replace("{total}", String(msg.segmentTotal));
    }
    if (settings.showTimestamps !== false && hhmm(msg.ts)) {
      metaSubParts.push(hhmm(msg.ts));
    }
    if (metaSubParts.length > 0) {
      metaChildren.push(el("span", { class: "msg-meta-sub", text: metaSubParts.join(" · "), title: segTitle || undefined }));
    }
    if (msg.queued) {
      metaChildren.push(el("span", { class: "msg-queued-badge", text: t("composer.queuedBadge", "待合并") }));
      // 队列消息（T1f）：移除钮固定在 meta 行右缘；removeQueued 后 store emit("messages")
      // 触发整体重渲染，队列索引无需本地修正（索引非法时不渲染按钮，防误删）
      const queuedIndex = Number(msg.queuedIndex);
      if (Number.isInteger(queuedIndex)) {
        metaChildren.push(el("button", {
          class: "queued-remove",
          type: "button",
          title: t("composer.queuedRemove", "移除"),
          "aria-label": t("composer.queuedRemove", "移除"),
          onclick: () => store.removeQueued?.(currentCid, queuedIndex),
        }, icon("close", { size: 10 })));
      }
    }
    main.appendChild(el("div", { class: "msg-meta" }, metaChildren));

    // ── 统一 surface（用户保留 .msg-bubble，助手保留 .msg-card；承载容器不可改名） ──
    const surface = el("div", { class: `msg-surface ${isUser ? "msg-bubble" : "msg-card"}` });
    main.appendChild(surface);

    // 搜索引用上下文（C1）：助手消息恒传映射（含空映射——模型引用但工具结果
    // 缺失/已裁剪时徽章降级灰色样式，原文不再透出）；用户消息不传保留原文
    const refCtx = isUser ? null : {
      refs: collectSearchSources(msg.tools),
      missingHint: t("msg.refMissing", "未找到对应搜索来源"),
    };

    // 思考区（仅助手；流式占位始终渲染：空内容时隐藏，便于增量 patch）
    let reasoningBody = /** @type {HTMLElement | null} */ (null);
    if (!isUser && (msg.reasoning || msg.reasoningActive || msg.streaming)) {
      const reasoningParts = buildReasoning(msg);
      surface.appendChild(reasoningParts.block);
      reasoningBody = reasoningParts.body;
    }

    // 正文（两种角色同一 .msg-text 宿主 + 全局 .md-content 规则；流式增量只改这个容器）
    const textCursor = el("span", {
      class: "breathe-cursor",
      style: { display: msg.textActive ? "" : "none" },
    });
    const mdHost = el("div", { class: "msg-text" }, textCursor);
    applyMarkdown(
      mdHost,
      msg.text ?? "",
      textCursor,
      refCtx,
      t("msg.mathError", "公式解析失败"),
    );
    const hasText = isUser ? Boolean(msg.text) : Boolean(msg.text || msg.streaming || msg.pendingPoll);
    if (hasText) surface.appendChild(mdHost);

    // 附件（v1.1：两种角色同构，统一置于 surface 内同一位置；左对齐见 CSS；
    // T2f：助手流式占位容器常驻，media 事件经 patchStreaming 按 file_id 增量 append）
    const attachmentsHolder = el("div", { class: "msg-attachments" });
    const attachmentIds = new Set();
    const initialAttachments = Array.isArray(msg.attachments) ? msg.attachments : [];
    for (const meta of initialAttachments) {
      // 初始渲染同样按 file_id 去重（首个出现者渲染），与 patchStreaming 增量去重同层一致
      const key = String(meta?.file_id ?? "");
      if (key && attachmentIds.has(key)) continue;
      if (key) attachmentIds.add(key);
      attachmentsHolder.appendChild(buildAttachment(meta));
    }
    if (initialAttachments.length > 0) {
      surface.appendChild(attachmentsHolder);
    } else if (!isUser && msg.streaming) {
      attachmentsHolder.style.display = "none"; // 无附件隐藏，media 增量到达时切回
      surface.appendChild(attachmentsHolder);
    }

    // 来源 chips 脚注（C1）：正文引用过的搜索来源；流式占位恒挂载（空时隐藏），
    // patchStreaming 随 100ms 合帧增量重建（容器先建、挂载排在工具组之后）
    const sourcesHolder = el("div", { class: "msg-sources-holder" });
    if (!isUser) {
      syncSourcesFooter(sourcesHolder, String(msg.id), msg.text ?? "", refCtx.refs);
    }

    // 工具调用组（v0.5.0 条目2 组级折叠；仅助手。整条消息的 N 次调用收进一个
    // 折叠组，流式占位恒挂载组根（无工具时整组隐藏），tool_call 事件只 bump
    // "stream"，patchStreaming 是唯一增量路径）
    /** @type {Map<string, {update: Function}>} */
    const panels = new Map();
    let toolGroup = null;
    if (!isUser) {
      const isLive = Boolean(msg.streaming);
      const hasTools = Array.isArray(msg.tools) && msg.tools.length > 0;
      if (isLive || hasTools) {
        const groupOpen = toolGroupToggled.has(String(msg.id))
          ? /** @type {boolean} */ (toolGroupToggled.get(String(msg.id)))
          : isLive;
        toolGroup = createToolGroup(t, {
          count: hasTools ? msg.tools.length : 0,
          open: groupOpen,
          onToggle: (open) => toolGroupToggled.set(String(msg.id), open),
        });
        if (hasTools) {
          for (const tool of msg.tools) {
            const panel = createToolPanel(t, { live: isLive });
            panel.update(tool);
            panels.set(String(tool.id), panel);
            toolGroup.appendPanel(panel.root);
          }
        }
        surface.appendChild(toolGroup.root);
      }
    }

    // 来源脚注挂载（仅助手）
    if (!isUser && (sourcesHolder.style.display !== "none" || msg.streaming)) {
      surface.appendChild(sourcesHolder);
    }

    // 等待首增量 / 终态修饰 / usage（仅助手）
    let waitLabel = /** @type {HTMLElement | null} */ (null);
    let waitRow = /** @type {HTMLElement | null} */ (null);
    if (!isUser) {
      waitLabel = el("span", { text: waitText() });
      waitRow = el("div", { class: "stream-wait" }, el("span", { class: "spinner" }), waitLabel);
      const showWait = Boolean(msg.pendingPoll)
        || (Boolean(msg.streaming) && !msg.text && !msg.reasoningActive && !(msg.tools?.length));
      waitRow.style.display = showWait ? "" : "none";
      if (msg.streaming || msg.pendingPoll) surface.appendChild(waitRow);

      if (msg.stopped) {
        surface.appendChild(el("span", { class: "msg-stopped" }, icon("stop", { size: 10 }), t("msg.stopped", "已停止")));
      }
      if (msg.failed) {
        // model_not_multimodal（契约：按「发图被拒」呈现）
        surface.appendChild(el("div", { class: "msg-failed" },
          icon("warning", { size: 14 }),
          t("error.modelNotMultimodal", "当前模型不支持图片输入"),
        ));
      } else if (msg.error) {
        surface.appendChild(el("div", { class: "error-panel" },
          el("div", { class: "ep-head" }, icon("warning", { size: 13 }), t("msg.failed", "生成失败")),
          el("div", { class: "ep-message", text: msg.error }),
          msg.errorCode ? el("div", { class: "ep-code", text: `code: ${msg.errorCode}` }) : null,
        ));
      }

      // usage 脚注（可在设置面板关闭）
      if (msg.usage && settings.showUsage !== false) {
        surface.appendChild(el("div", { class: "msg-usage", text: t("msg.usage", "TOKENS {out}/{total}")
          .replace("{out}", String(msg.usage.output ?? 0))
          .replace("{total}", String(msg.usage.total ?? 0)) }));
      }
    }

    // 流式占位登记（供 patchStreaming 原位更新；字段名与 patchStreaming 读取一一对应）
    if (!isUser && msg.streaming) {
      const genId = store.activeGenOf(currentCid);
      if (genId) {
        const reasoningBlock = surface.querySelector(".reasoning");
        streamingRefs = {
          genId,
          msgId: msg.id,
          mdHost,
          cursor: textCursor,
          latestText: String(msg.text ?? ""),
          refCtx,
          sourcesHolder,
          sourcesKey: "",
          reasoningWrap: /** @type {HTMLElement} */ (reasoningBlock),
          reasoningText: /** @type {Text} */ (reasoningBlock?.querySelector(".reasoning-text")?.firstChild ?? document.createTextNode("")),
          reasoningCursor: /** @type {HTMLElement} */ (reasoningBlock?.querySelector(".breathe-cursor")),
          reasoningHeadState: /** @type {HTMLElement} */ (reasoningBlock?.querySelector(".reasoning-state")),
          reasoningBlock: /** @type {HTMLElement} */ (reasoningBlock),
          reasoningBody,
          attachmentsHolder,
          attachmentIds,
          toolGroup,
          waitRow,
          waitLabel,
          panels,
        };
      }
    }

    // 富内容宽卡豁免（.msg-main.msg-wide）：代码/表格/公式/工具/来源/图片/长文
    const wide = isWideMessage(msg, surface);
    main.dataset.wideBase = wide ? "1" : "0";
    main.classList.toggle("msg-wide", wide);

    // 悬停/聚焦操作条（外侧，surface 之外）：仅静态消息（非流式/占位/队列）挂载
    const canAct = !msg.streaming && !msg.pendingPoll && !msg.queued && String(msg.text ?? "").length > 0;
    if (canAct) {
      const senderName = isUser ? userLabel() : assistantLabel();
      wrap.appendChild(el("div", {
        class: "msg-actions",
        role: "group",
        "aria-label": t("msg.actionBarLabel", "消息操作"),
      },
        el("button", {
          class: "ma-btn",
          type: "button",
          "data-action": "copy",
          "data-testid": "msg-copy",
          "aria-label": t("msg.copy", "复制"),
          title: t("msg.copy", "复制"),
          onclick: async () => {
            const ok = await copyText(String(msg.text ?? ""));
            toast(ok ? t("msg.copied", "已复制") : t("msg.copyFailed", "复制失败"), ok ? "success" : "error");
          },
        }, icon("copy", { size: 13 })),
        el("button", {
          class: "ma-btn",
          type: "button",
          "data-action": "quote",
          "data-testid": "msg-quote",
          "aria-label": t("msg.quote", "引用"),
          title: t("msg.quote", "引用"),
          onclick: () => {
            store.setQuotePreview?.({
              text: String(msg.text ?? ""),
              role: isUser ? "user" : "assistant",
              sender: senderName,
              msgId: String(msg.id ?? ""),
            });
          },
        }, icon("quote", { size: 13 })),
      ));
    }
    return wrap;
  }

  /* ── 段合并行拆分（v0.6.0 assistant / v0.6.1 user） ─── */

  /**
   * 段合并行拆分：消息带显式 segments 元数据（assistant 为 v0.6.0 LLM 分段、
   * user 为 v0.6.1 合并发送的多段输入；后端 ≥2 段时透传 content.segments）
   * 时拆为 N 个段气泡（一段一条；assistant id = m_<行id>:<index>，与 live 终态
   * 段气泡精确衔接；user id = <本地/行id>:<index>），否则原样返回（整条渲染；
   * 绝不按换行反推段边界）。整轮修饰（reasoning/tools/attachments/usage/
   * stats/stopped/error）挂末段——与 store 终态段气泡构造
   * （segmentTerminalMessage）同构；stats/usage 挂末段为最小改动选择（行级
   * 修饰在多段下逐段重复渲染，且 usage 脚注/统计恢复以「最近一条带 stats 的
   * 消息」为准，末段即该行最后落点）。正文 text 保持换行合并拼接，拆分仅
   * 消费 segments 显示元数据，不改正文数据。
   * @param {any} msg 归一化消息
   * @returns {any[]} 段气泡消息数组（长度恒 ≥1）
   */
  function splitSegmentedMessage(msg) {
    const segments = msg?.segments;
    // user（v0.6.1 用户侧多段输入）与 assistant（v0.6.0 LLM 分段）共用同一
    // 显式 segments 契约：数组 ≥2 项且每项为非空字符串才拆；否则原样返回。
    // queued 预览卡无 segments（每项本就独立 text），自然走 [msg] 分支。
    if (
      !msg
      || (msg.role !== "user" && msg.role !== "assistant")
      || !Array.isArray(segments)
      || segments.length < 2
      || !segments.every((seg) => typeof seg === "string" && seg.length > 0)
    ) {
      return [msg];
    }
    return segments.map((text, index) => {
      const piece = /** @type {any} */ ({
        ...msg,
        id: `${msg.id}:${index}`,
        text: String(text ?? ""),
        segments: null,
        // 段序（纯显示元数据，供 meta 行 mono 微字标 SEG 序号）
        segmentIndex: index + 1,
        segmentTotal: segments.length,
      });
      if (index < segments.length - 1) {
        piece.reasoning = null;
        piece.tools = [];
        piece.attachments = [];
        piece.usage = null;
        piece.stats = null;
        piece.stopped = false;
        piece.error = null;
        piece.errorCode = "";
        piece.failed = false;
      }
      return piece;
    });
  }

  /* ── 空态 ───────────────────────────────────────────── */

  /** 无会话空态（W4）：只提示暂无对话；发送即以宿主默认人格建会话，不再展示人格速选卡。 */
  function buildEmptyNoConversation() {
    return el("div", { class: "empty-state", "data-watermark": t("empty.watermark", "DIALOGUE") },
      el("img", { src: "./assets/empty-state.svg", alt: "", class: "es-decoration" }),
      el("div", { class: "es-title", text: t("empty.noConvoTitle", "暂无对话") }),
      el("div", { class: "es-hint", text: t("empty.noConvoHint", "在下方输入框发送消息，即以宿主默认人格开启会话。") }),
    );
  }

  /** @param {string} cid */
  function buildEmptyConversation(cid) {
    const convo = store.conversationOf(cid);
    const personaName = store.personaOf(convo?.persona_id)?.name
      ?? store.state.personas.find((p) => p.is_default)?.name
      ?? "";
    return el("div", { class: "empty-state", "data-watermark": t("empty.watermark", "DIALOGUE") },
      el("img", { src: "./assets/empty-state.svg", alt: "", class: "es-decoration" }),
      el("div", { class: "es-hint", text: t("empty.emptyConvoHint", "发送第一条消息，开始与「{persona}」的对话。")
        .replace("{persona}", personaName) }),
    );
  }

  /* ── 全量渲染 ───────────────────────────────────────── */

  function renderAll() {
    window.clearTimeout(streamRenderTimer);
    streamRenderTimer = 0;
    streamRenderRefs = null;
    const cid = store.state.currentCid;
    const switched = cid !== currentCid;
    currentCid = cid;
    streamingRefs = null;
    flow.replaceChildren();

    if (!cid) {
      flow.appendChild(buildEmptyNoConversation());
      return;
    }

    const entry = store.historyEntryOf(cid);
    // 历史分页行（顶部）
    if (entry?.hasMore) {
      flow.appendChild(el("div", { class: "history-more is-clickable", onclick: loadMore },
        entry.loading ? el("span", { class: "spinner" }) : null,
        t("history.more", "加载更早消息"),
      ));
    } else if (entry?.loaded && entry.page > 1) {
      flow.appendChild(el("div", { class: "history-more", text: t("history.end", "已到最早消息") }));
    }

    const messages = store.viewMessages(cid);
    if (messages.length === 0) {
      flow.appendChild(buildEmptyConversation(cid));
    } else {
      /** @type {{role: string, ts: string}|null} 上一源消息的 {role, ts}（分组判定） */
      let prevMeta = null;
      let index = 0;
      while (index < messages.length) {
        const msg = messages[index];

        // ── 来源 A（历史行 / 乐观消息带显式 segments）：split 后包 .seg-group ──
        const pieces = splitSegmentedMessage(msg);
        if (pieces.length >= 2) {
          const group = el("div", {
            class: "seg-group",
            "data-seg-total": String(pieces.length),
            "data-role": msg.role === "user" ? "user" : "assistant",
          });
          pieces.forEach((piece, pieceIndex) => {
            group.appendChild(buildMessage(piece, {
              grouped: pieceIndex > 0,
              segItem: true,
            }));
          });
          flow.appendChild(group);
          prevMeta = { role: msg.role, ts: msg.ts };
          index += 1;
          continue;
        }

        // ── 来源 B（流式终态 / 临时段气泡 segmentTotal>=2 且无 segments）：连续合并 ──
        const segTotal = Number.isInteger(msg?.segmentTotal) && msg.segmentTotal >= 2 ? msg.segmentTotal : 0;
        const segSource = segTotal ? segmentSourceKey(msg) : "";
        if (segTotal && segSource && Number.isInteger(msg.segmentIndex)) {
          const run = [msg];
          let next = index + 1;
          while (next < messages.length) {
            const candidate = messages[next];
            if (!candidate || candidate.role !== msg.role) break;
            if (candidate.streaming || candidate.pendingPoll || candidate.queued) break;
            if (Number(candidate.segmentTotal) !== segTotal) break;
            if (!Number.isInteger(candidate.segmentIndex)) break;
            if (candidate.segmentIndex !== run[run.length - 1].segmentIndex + 1) break;
            if (segmentSourceKey(candidate) !== segSource) break;
            if (String(candidate.ts ?? "") !== String(msg.ts ?? "")) break;
            run.push(candidate);
            next += 1;
          }
          if (run.length >= 2 && run[0].segmentIndex === 1) {
            const group = el("div", {
              class: "seg-group",
              "data-seg-total": String(segTotal),
              "data-role": msg.role === "user" ? "user" : "assistant",
            });
            run.forEach((piece, pieceIndex) => {
              group.appendChild(buildMessage(piece, {
                grouped: pieceIndex > 0,
                segItem: true,
              }));
            });
            flow.appendChild(group);
            prevMeta = { role: msg.role, ts: msg.ts };
            index = next;
            continue;
          }
          // 异常态（缺前后连续段）：仍按 seg-item 渲染（SEG 微标不丢）但不包 seg-group
          const grouped = canGroupWith(prevMeta, msg);
          flow.appendChild(buildMessage(msg, { grouped, segItem: true }));
          prevMeta = { role: msg.role, ts: msg.ts };
          index += 1;
          continue;
        }

        // ── 普通消息（连续分组：同角色相邻 <5min） ──
        const grouped = canGroupWith(prevMeta, msg);
        flow.appendChild(buildMessage(msg, { grouped }));
        prevMeta = { role: msg.role, ts: msg.ts };
        index += 1;
      }
    }

    if (switched) {
      // 会话切换：200ms 淡入 + 8px 上移（纯 CSS 动画；不给 .msg 挂入场动画）
      flow.classList.remove("switch-enter");
      void flow.offsetWidth; // 重置动画
      flow.classList.add("switch-enter");
      scrollToBottom(true);
    } else if (pinned) {
      scrollToBottom();
    }
  }

  /* ── 流式原位更新 ───────────────────────────────────── */

  /**
   * 正文 markdown 重渲染节流（W1 修订）：text_delta 高频到达时合并到
   * 「最多每 100ms 一次」；尾帧用 setTimeout 兜底而非 rAF —— 实测后台/
   * 受控标签页 rAF 整帧不触发，会让流式内容永远空白（终态 renderAll
   * 是直渲染所以落定正常，但生成期间用户看不到任何文字）。
   */
  const STREAM_RENDER_MIN_INTERVAL = 100;
  let streamRenderAt = 0;
  let streamRenderTimer = 0;
  /** @type {typeof streamingRefs} */
  let streamRenderRefs = null;

  function renderStreamNow() {
    window.clearTimeout(streamRenderTimer);
    streamRenderTimer = 0;
    const refs = streamRenderRefs;
    if (!refs) return;
    streamRenderAt = Date.now();
    applyMarkdown(
      refs.mdHost,
      refs.latestText,
      refs.cursor,
      refs.refCtx,
      t("msg.mathError", "公式解析失败"),
    );
    // 来源脚注与正文同帧同步（refs 只随 text_delta 进入正文，无需独立节流）
    syncSourcesFooter(refs.sourcesHolder, refs.msgId, refs.latestText, refs.refCtx.refs);
    // 流式期间宽卡豁免随内容增量重估（长文 / 代码块 / 表格 / 块级公式）
    const mainEl = refs.mdHost.closest(".msg-main");
    if (mainEl) {
      const wide = mainEl.getAttribute("data-wide-base") === "1"
        || String(refs.latestText ?? "").length > 360
        || Boolean(refs.mdHost.querySelector(".md-code, .md-table, .math-block"));
      mainEl.classList.toggle("msg-wide", wide);
    }
    if (pinned) scrollToBottom();
  }

  function patchStreaming() {
    const cid = store.state.currentCid;
    if (!cid) return;
    const genId = store.activeGenOf(cid);
    const stream = genId ? store.streamOfGen(genId) : null;
    if (!genId || !stream) return;
    if (!streamingRefs || streamingRefs.genId !== genId) {
      renderAll(); // 占位刚建立（或切回会话后首次渲染）
      return;
    }
    const refs = streamingRefs;
    // 来源映射增量重建（C1）：viewMessages 的 streamView.tools 是快照拷贝，
    // 流式期间改用 refCtx.refs 常驻映射——按工具签名（id:phase，result 回填
    // 必伴随 phase 转变）检测变化后整体重建，避免每次合帧重复 JSON.parse
    const toolsKey = stream.tools.map((tool) => `${tool.id}:${tool.phase ?? ""}`).join("|");
    if (toolsKey !== refs.sourcesKey) {
      refs.sourcesKey = toolsKey;
      refs.refCtx.refs.clear();
      for (const [index, meta] of collectSearchSources(stream.tools)) {
        refs.refCtx.refs.set(index, meta);
      }
    }
    refs.latestText = stream.text;
    refs.cursor.style.display = stream.textActive ? "" : "none";
    streamRenderRefs = refs;
    const since = Date.now() - streamRenderAt;
    if (since >= STREAM_RENDER_MIN_INTERVAL) {
      renderStreamNow();
    } else if (!streamRenderTimer) {
      streamRenderTimer = window.setTimeout(renderStreamNow, STREAM_RENDER_MIN_INTERVAL - since);
    }
    // 思考区
    if ((stream.reasoning || stream.reasoningActive) && refs.reasoningBlock) {
      const active = stream.reasoningActive;
      refs.reasoningText.textContent = stream.reasoning;
      if (refs.reasoningCursor) refs.reasoningCursor.style.display = active ? "" : "none";
      const userToggled = reasoningToggled.has(`stream:${genId}`);
      const open = userToggled
        ? /** @type {boolean} */ (reasoningToggled.get(`stream:${genId}`))
        : active; // 流式：自动展开；正文开始（active=false）自动收起
      const wasOpen = refs.reasoningBlock.classList.contains("is-open");
      refs.reasoningBlock.classList.toggle("is-open", open);
      refs.reasoningBlock.style.display = "";
      if (refs.reasoningHeadState) {
        refs.reasoningHeadState.textContent = active
          ? t("msg.thinking", "THINKING · 思考中")
          : t("msg.reasoningDone", "已完成思考");
      }
      // T4/条目3：展开且「跟随」时滚到底部（跟随态由 buildReasoning 的滚动
      // 监听维护：上翻暂停、回底恢复；程序化滚底自动回置跟随）；收→开瞬间
      // 强制滚底一次以建立初始跟随态（合帧爆发曾让面板永久停在开头）
      if (open && refs.reasoningBody
        && (reasoningFollow.get(`stream:${genId}`) !== false || !wasOpen)) {
        const reasoningBodyEl = refs.reasoningBody;
        reasoningBodyEl.scrollTop = reasoningBodyEl.scrollHeight;
      }
    } else if (refs.reasoningBlock && !stream.reasoning && !stream.reasoningActive) {
      // segment（v0.6.0）定界后占位无思考内容：隐藏残留块并复位开合，
      // 使下一段思考由收→开时仍能强制滚底建立跟随态
      refs.reasoningBlock.style.display = "none";
      refs.reasoningBlock.classList.remove("is-open");
    }
    // 附件（T2f：media 事件 → stream.attachments，按 file_id 去重增量 append）
    if (Array.isArray(stream.attachments) && refs.attachmentsHolder) {
      for (const meta of stream.attachments) {
        const key = String(meta?.file_id ?? "");
        if (!key || refs.attachmentIds.has(key)) continue;
        refs.attachmentIds.add(key);
        refs.attachmentsHolder.appendChild(buildAttachment(meta));
      }
      refs.attachmentsHolder.style.display = refs.attachmentsHolder.childElementCount > 0 ? "" : "none";
    }
    // 工具面板（live=true：phase 感知自动开合，执行中展开/回填收起，条目2；
    // 组级折叠——首个工具到达时更新组计数并展开整组，组根已在 buildMessage
    // 恒挂载卡片，此处只管 append 与计数/可见性）
    for (const tool of stream.tools) {
      const id = String(tool.id);
      let panel = refs.panels.get(id);
      if (!panel) {
        const created = createToolPanel(t, { live: true });
        created.update(tool);
        refs.panels.set(id, created);
        if (refs.toolGroup) {
          refs.toolGroup.appendPanel(created.root);
          refs.toolGroup.setCount(refs.panels.size);
          refs.toolGroup.autoOpen();
        }
        panel = created;
      } else {
        panel.update(tool);
      }
    }
    // 等待行（T5f：文案随 streamingResponse 设置切换）
    const showWait = !stream.text && !stream.reasoningActive && stream.tools.length === 0;
    refs.waitLabel.textContent = waitText();
    refs.waitRow.style.display = showWait ? "" : "none";
    if (pinned) scrollToBottom();
  }

  /* ── 通知入口 ───────────────────────────────────────── */

  /** @param {Set<string>} topics */
  function onStoreChange(topics) {
    if (topics.has("stream")) patchStreaming();
    if (topics.has("messages") || topics.has("ui")) renderAll();
  }

  return {
    flow,
    onStoreChange,
    renderAll,
    isPinned: () => pinned,
    scrollToBottom,
  };
}
