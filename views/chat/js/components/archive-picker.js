/**
 * archive-picker.js — 「会话档案选择」弹窗（SELECT FILES：挑历史会话，不新建）。
 *
 * - 左栏：亚克力历史会话卡组（FILE NO. 编号 + 时间 + 标题），选中项反白右移；
 *   左缘 1px 导轨 + 青柠方块滑块居中跟随选中卡。
 * - 右栏：选中会话档案预览（摘要 + 最近 2 条文本摘录 + 消息/附件计数 +
 *   几何档案封面 SVG，不用角色头像）；历史预览经 api.getHistory 懒加载并按 cid 缓存。
 * - 底部「取消」仅关闭；「打开该会话」调 store.switchConversation 直接打开选中
 *   已有会话，绝不调用 createConversation（会话总数保持不变）。
 * - 关闭路径：取消 / 右上关闭 / 遮罩点击 / Esc；关闭时移除全局 keydown 监听，
 *   重复打开先关闭旧弹窗防重复绑定。
 */

import { el, icon, hexPatternSvg } from "../icons.js";
import { toast } from "./panels.js";
import { plainExcerpt } from "../excerpt.js";

/** 历史预览懒加载缓存：cid → { total, attachments, snippets, error }。 */
const previewCache = new Map();

/** 当前打开的弹窗句柄（防重复打开/重复绑定监听）。 */
let activePicker = null;

/** @param {number} value */
function pad2(value) {
  return String(value).padStart(2, "0");
}

/** @param {string} iso @returns {string} MM/DD */
function shortDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
}

/** @param {string} iso @returns {string} 今天 HH:MM，否则 MM/DD */
function pickerTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return shortDate(iso);
}

/** @param {any} text @returns {string} 折叠空白后的单行文本 */
function collapse(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

const svgParser = new DOMParser();

/**
 * 几何档案/文档封面插画（静态受信 SVG，不用角色头像）。
 * @param {string} ariaLabel
 * @returns {SVGSVGElement}
 */
function archiveCoverSvg(ariaLabel) {
  const doc = svgParser.parseFromString(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 150" role="img">`
    + `<rect x="14" y="10" width="78" height="104" fill="none" stroke="currentColor" stroke-width="1.5"/>`
    + `<path d="M76 10v18h16" fill="none" stroke="currentColor" stroke-width="1.5"/>`
    + `<path d="M26 46h46M26 60h46M26 74h34" fill="none" stroke="currentColor" stroke-width="1.2"/>`
    + `<rect x="26" y="88" width="18" height="6" fill="currentColor" opacity="0.18"/>`
    + `<rect x="80" y="12" width="8" height="8" fill="#EA6B1F"/>`
    + `<rect x="50" y="118" width="56" height="24" fill="none" stroke="currentColor" stroke-width="1.5"/>`
    + `<path d="M58 130h40M58 136h26" fill="none" stroke="currentColor" stroke-width="1"/>`
    + `</svg>`,
    "image/svg+xml",
  );
  if (doc.querySelector("parsererror")) throw new Error("archive cover svg parse error");
  const svg = /** @type {SVGSVGElement} */ (doc.documentElement);
  svg.setAttribute("aria-label", ariaLabel);
  svg.setAttribute("focusable", "false");
  return svg;
}

/**
 * 打开会话档案选择弹窗。
 * @param {{store: any, api: any, t: (key: string, fallback?: string) => string}} deps
 */
export function openArchivePicker({ store, api, t }) {
  if (activePicker) activePicker.close();

  const conversations = store.pinnedSortedConversations();
  let selectedCid = conversations.some((convo) => convo.cid === store.state.currentCid)
    ? store.state.currentCid
    : (conversations[0]?.cid ?? "");
  let previewToken = 0;
  let previewLoadingCid = "";

  /* ── 头部 ───────────────────────────────────────────── */

  const closeBtn = el("button", {
    class: "picker-close",
    type: "button",
    "aria-label": t("dialog.close", "关闭"),
    title: t("dialog.close", "关闭"),
    onclick: () => close(),
  }, icon("close", { size: 14 }));

  const head = el("div", { class: "picker-head" },
    el("div", { class: "picker-head-text" },
      el("div", { class: "picker-kicker", text: t("picker.kicker", "SELECT FILES") }),
      el("div", { class: "picker-title", text: t("picker.title", "会话档案") }),
    ),
    closeBtn,
  );

  /* ── 左栏：历史会话卡组 + 导轨滑块 ──────────────────── */

  const railThumb = el("div", { class: "picker-rail-thumb" });
  const rail = el("div", { class: "picker-rail" }, railThumb);
  const pickerList = el("div", { class: "picker-list" });
  const listWrap = el("div", { class: "picker-list-wrap" }, rail, pickerList);

  /** @type {Map<string, HTMLElement>} */
  const cardByCid = new Map();

  function syncThumb() {
    const target = cardByCid.get(selectedCid);
    if (!target) {
      railThumb.style.opacity = "0";
      return;
    }
    railThumb.style.opacity = "1";
    const wrapRect = listWrap.getBoundingClientRect();
    const cardRect = target.getBoundingClientRect();
    const center = cardRect.top - wrapRect.top + listWrap.scrollTop + cardRect.height / 2;
    railThumb.style.transform = `translateY(${Math.max(0, center - 5.5)}px)`;
  }

  /** 把选中卡滚入列表可视区（默认选中的当前会话可能排在列表靠后位置）。 */
  function ensureSelectedVisible() {
    const target = cardByCid.get(selectedCid);
    if (!target) return;
    const wrapRect = listWrap.getBoundingClientRect();
    if (wrapRect.height <= 0) return; // 尚未布局（面板未展开）
    const cardRect = target.getBoundingClientRect();
    if (cardRect.top < wrapRect.top) {
      listWrap.scrollTop -= wrapRect.top - cardRect.top;
    } else if (cardRect.bottom > wrapRect.bottom) {
      listWrap.scrollTop += cardRect.bottom - wrapRect.bottom;
    }
  }

  function scheduleThumb() {
    window.requestAnimationFrame(() => {
      ensureSelectedVisible();
      syncThumb();
    });
  }

  /* ── 右栏：选中会话档案预览 ─────────────────────────── */

  const previewBox = el("div", { class: "picker-preview" });

  function countText(key, fallback, value) {
    const shown = value === null || value === undefined ? t("profile.empty", "—") : String(value);
    return t(key, fallback).replace("{n}", shown);
  }

  function loadedCounts(cid) {
    const entry = store.historyEntryOf(cid);
    if (!entry || !entry.loaded) return { total: null, attachments: null };
    let attachments = 0;
    for (const msg of entry.messages ?? []) {
      if (Array.isArray(msg?.attachments)) attachments += msg.attachments.length;
    }
    return { total: Number(entry.total ?? 0), attachments };
  }

  function renderPreview() {
    previewBox.replaceChildren();
    const convo = conversations.find((item) => item.cid === selectedCid) ?? store.conversationOf(selectedCid);
    if (!selectedCid || !convo) {
      previewBox.appendChild(el("div", {
        class: "picker-preview-empty",
        text: t("picker.empty", "暂无可选会话"),
      }));
      return;
    }
    const title = convo.title || t("convo.untitled", "新会话");
    const excerpt = store.excerptOf(selectedCid) || t("profile.empty", "—");
    const cached = previewCache.get(selectedCid);
    const loading = previewLoadingCid === selectedCid && !cached;
    const native = loadedCounts(selectedCid);
    const total = cached && !cached.error && cached.total !== null ? cached.total : native.total;
    const attachments = cached && !cached.error && cached.attachments !== null
      ? cached.attachments
      : native.attachments;

    const children = [
      el("div", { class: "picker-hex-pattern" }, hexPatternSvg()),
      el("div", { class: "picker-section-label", text: t("picker.section", "SECTION: SESSION FILE") }),
      el("div", { class: "picker-preview-title", text: title }),
      el("div", { class: "picker-preview-excerpt", text: excerpt }),
    ];

    if (loading) {
      children.push(el("div", { class: "picker-snippets is-loading" },
        el("div", { class: "picker-preview-loading", text: t("picker.previewLoading", "读取档案中…") })));
    } else if (cached && !cached.error && Array.isArray(cached.snippets) && cached.snippets.length > 0) {
      const snippets = el("div", { class: "picker-snippets" });
      for (const snippet of cached.snippets) {
        const roleLabel = snippet.role === "user"
          ? t("msg.roleUser", "USER")
          : t("msg.roleAssistant", "AI");
        snippets.appendChild(el("div", { class: "picker-snippet" },
          el("span", { class: "picker-snippet-role", text: roleLabel }),
          el("span", { class: "picker-snippet-text", text: snippet.text, title: snippet.full }),
        ));
      }
      children.push(snippets);
    }

    children.push(el("div", { class: "picker-meta-tags" },
      el("span", { class: "picker-meta-tag", text: countText("picker.messages", "消息 {n}", total) }),
      el("span", { class: "picker-meta-tag", text: countText("picker.attachments", "附件 {n}", attachments) }),
    ));
    children.push(el("div", { class: "picker-cover" },
      archiveCoverSvg(t("picker.sessionImageAlt", "会话档案封面"))));

    previewBox.append(...children);
  }

  async function loadPreview(cid) {
    if (!cid || previewCache.has(cid)) return;
    previewLoadingCid = cid;
    const token = ++previewToken;
    renderPreview();
    try {
      const data = await api.getHistory(cid, { page: 1, size: 10 });
      const messages = Array.isArray(data?.messages) ? data.messages : [];
      const textMessages = messages.filter((msg) => (
        (msg?.role === "user" || msg?.role === "assistant")
        && String(msg?.text ?? "").trim().length > 0
      ));
      const recent = textMessages.slice(-2).map((msg) => ({
        role: msg.role === "user" ? "user" : "assistant",
        full: plainExcerpt(msg.text, 240),
        text: plainExcerpt(msg.text, 90),
      }));
      const attachments = messages.reduce(
        (sum, msg) => sum + (Array.isArray(msg?.attachments) ? msg.attachments.length : 0),
        0,
      );
      const total = Number(data?.total);
      previewCache.set(cid, {
        total: Number.isFinite(total) ? total : messages.length,
        attachments,
        snippets: recent,
        error: false,
      });
    } catch {
      previewCache.set(cid, { total: null, attachments: null, snippets: [], error: true });
    } finally {
      if (previewLoadingCid === cid) previewLoadingCid = "";
      if (token && selectedCid === cid) renderPreview();
    }
  }

  /* ── 卡片选择 ───────────────────────────────────────── */

  function selectCard(cid) {
    selectedCid = cid;
    for (const [key, node] of cardByCid.entries()) {
      const active = key === cid;
      node.classList.toggle("is-selected", active);
      node.setAttribute("aria-selected", String(active));
    }
    scheduleThumb();
    renderPreview();
    loadPreview(cid);
  }

  function renderList() {
    pickerList.replaceChildren();
    cardByCid.clear();
    if (conversations.length === 0) {
      selectedCid = "";
      pickerList.appendChild(el("div", { class: "picker-empty", text: t("picker.empty", "暂无可选会话") }));
      renderPreview();
      return;
    }
    conversations.forEach((convo, index) => {
      const title = convo.title || t("convo.untitled", "新会话");
      const active = convo.cid === selectedCid;
      const card = el("button", {
        class: `picker-card${active ? " is-selected" : ""}`,
        type: "button",
        "data-testid": "archive-picker-item",
        "data-cid": convo.cid,
        "aria-selected": String(active),
        onclick: () => selectCard(convo.cid),
      },
        el("span", {
          class: "picker-file-no",
          text: t("picker.fileNo", "FILE NO. {n}").replace("{n}", pad2(index + 1)),
        }),
        el("span", { class: "picker-time", text: pickerTime(convo.updated_at) }),
        el("span", { class: "picker-card-title", text: title, title }),
      );
      cardByCid.set(convo.cid, card);
      pickerList.appendChild(card);
    });
    renderPreview();
    loadPreview(selectedCid);
    scheduleThumb();
  }

  /* ── 底部操作 ───────────────────────────────────────── */

  const cancelBtn = el("button", {
    class: "btn-secondary",
    type: "button",
    "data-testid": "archive-picker-cancel",
    text: t("dialog.cancel", "取消"),
    onclick: () => close(),
  });
  const confirmBtn = el("button", {
    class: "btn-primary",
    type: "button",
    "data-testid": "archive-picker-open-confirm",
    text: t("picker.open", "打开该会话 ▸"),
    onclick: () => {
      const target = selectedCid;
      close();
      if (!target) return;
      Promise.resolve(store.switchConversation(target)).catch((error) => {
        toast(error?.message || t("error.loadFailed", "加载失败"), "error");
      });
    },
  });
  const actions = el("div", { class: "picker-actions" }, cancelBtn, confirmBtn);

  /* ── 组装与关闭清理 ─────────────────────────────────── */

  const panel = el("div", { class: "picker-panel" },
    head,
    el("div", { class: "picker-body" },
      el("div", { class: "picker-list-col" }, listWrap),
      el("div", { class: "picker-preview-col" }, previewBox),
    ),
    actions,
  );

  const overlay = el("div", {
    class: "overlay-root archive-picker-overlay",
    role: "dialog",
    "aria-modal": "true",
    "data-testid": "archive-picker",
    onclick: (event) => {
      if (event.target === overlay) close();
    },
  }, panel);

  let closed = false;
  const onKeydown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };
  const onResize = () => scheduleThumb();

  const handle = { close };
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKeydown);
    window.removeEventListener("resize", onResize);
    overlay.remove();
    if (activePicker === handle) activePicker = null;
  }
  activePicker = handle;

  document.addEventListener("keydown", onKeydown);
  window.addEventListener("resize", onResize);
  listWrap.addEventListener("scroll", () => syncThumb(), { passive: true });
  document.body.appendChild(overlay);
  renderList();
  scheduleThumb();
}
