/**
 * sidebar.js — 左侧会话列表列（社交改版）：
 * 品牌块 + 当前人格下拉 + 会话 N / 一键新建 + 搜索过滤 + 纸面会话卡（统一 AI 头像 /
 * 标题 / 单行摘要 / 时间 / 未读数字印章 / 生成中小橙点）+ 左槽导轨与青柠滑块。
 *
 * 删除入口在右侧资料抽屉（走 confirmDialog），侧栏卡不再带删除按钮；
 * 窄屏（<=900px）选中会话后自动收起抽屉。
 */

import { el, icon } from "../icons.js";
import { toast } from "./panels.js";
import { buildAvatar } from "./avatar.js";

/** 手机端竖屏（抽屉模式，W3）：选中会话/人格后自动收起抽屉。 */
function collapseDrawerOnMobile(store) {
  if (window.matchMedia("(max-width: 900px)").matches && !store.state.sidebarCollapsed) {
    store.setSidebarCollapsed(true);
  }
}

/** @param {string} iso @returns {string} MM/DD */
function shortDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")}`;
}

/** 今天显示 HH:MM，其余显示 MM/DD。@param {string} iso @returns {string} */
function formatConvoTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) {
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
  return shortDate(iso);
}

/**
 * @param {{root: HTMLElement, store: any, t: Function, version: string}} deps
 */
export function createSidebar({ root, store, t, version }) {
  const inner = el("div", { class: "sidebar-inner" });
  /** 版本号统一去掉前导 v 再拼，避免 health 已带 v 时出现 vv。 */
  const versionText = () => `astrbot_plugin_webui // v${String(version ?? "").replace(/^v+/i, "")}`;

  let personaSwitching = false;
  let searchQuery = "";

  /* ── 品牌块（logo 由 app.syncLogoMarks 按主题切换 src） ── */

  const brandName = el("span", { class: "brand-name", text: t("title", "对话") });
  const brandSub = el("span", { class: "brand-sub", text: t("brand.sub", "ASTRBOT // PLUGIN VIEW") });
  const brandStamp = el("span", { class: "brand-stamp", text: t("brand.chatStamp", "CHAT") });
  const brandBlock = el("div", { class: "sidebar-brand" },
    el("div", { class: "brand" },
      el("img", {
        "data-logo-mark": "1",
        src: "./assets/logo-mark.svg",
        alt: "",
        style: { width: "28px", height: "28px" },
      }),
      el("div", { style: { display: "flex", flexDirection: "column", lineHeight: "1.1" } },
        brandName,
        brandSub,
      ),
    ),
    brandStamp,
  );

  /* ── 当前人格下拉（单一人格上下文：一个朴素 select，不做多人格窄轨） ── */

  const personaLabel = el("label", {
    class: "pc-label",
    for: "persona-select",
    text: t("persona.current", "当前人格"),
  });
  const personaSelect = el("select", {
    id: "persona-select",
    class: "persona-select",
    "data-testid": "persona-select",
    "aria-label": t("persona.current", "当前人格"),
    onchange: () => onPersonaChange(),
  });
  const personaBlock = el("div", { class: "persona-current" }, personaLabel, personaSelect);

  /** 当前会话生效人格 id（不在人格列表中时回退默认/首个人格）。@returns {string} */
  function currentPersonaId() {
    const personas = store.state.personas ?? [];
    const bound = store.conversationOf(store.state.currentCid)?.persona_id;
    if (bound && personas.some((item) => item.id === bound)) return bound;
    return personas.find((item) => item.is_default)?.id ?? personas[0]?.id ?? "";
  }

  /** 下拉始终显示当前会话人格（切换/加载/语言变化后同步）。 */
  function syncPersonaSelect() {
    if (personaSwitching) return;
    const target = currentPersonaId();
    if (target && personaSelect.value !== target) personaSelect.value = target;
  }

  /** @param {any[]} personas */
  function renderPersonaSelect(personas) {
    const options = personas.length === 0
      ? [el("option", { value: "", disabled: true, text: t("persona.empty", "宿主暂未配置人格") })]
      : personas.map((persona) => el("option", { value: String(persona.id), text: persona.name ?? persona.id }));
    personaSelect.replaceChildren(...options);
    personaSelect.disabled = personas.length === 0;
    syncPersonaSelect();
  }

  /**
   * 切换当前人格：先确保会话列表已装载（未装载成功绝不新建）→ 优先打开该人格最近
   * updated_at 的现有会话；确认无历史会话才新建绑定该人格的会话。失败回滚下拉显示。
   */
  async function onPersonaChange() {
    if (personaSwitching) return;
    const targetId = personaSelect.value;
    if (!targetId) return;
    personaSwitching = true;
    try {
      await store.ensureConversationsLoaded();
      const current = store.conversationOf(store.state.currentCid);
      if (current?.persona_id === targetId) return;
      const candidates = store.state.conversations
        .filter((convo) => !convo.legacy && convo.persona_id === targetId)
        .sort((a, b) => (Date.parse(b.updated_at || "") || 0) - (Date.parse(a.updated_at || "") || 0));
      if (candidates.length > 0) {
        await store.switchConversation(candidates[0].cid);
        toast(t("toast.personaOpened", "已打开该人格会话"), "success");
      } else {
        await store.createConversation(targetId);
        toast(t("toast.personaSwitched", "已新建人格会话"), "success");
      }
    } catch (error) {
      toast(error?.message || t("error.loadFailed", "加载失败"), "error");
    } finally {
      personaSwitching = false;
      syncPersonaSelect();
      collapseDrawerOnMobile(store);
    }
  }

  /* ── 会话标题行：会话 N + 一键新建当前人格会话（不弹窗） ── */

  const convoCount = el("span", { class: "ch-label", text: t("convo.count", "会话 {n}").replace("{n}", "0") });
  const newButton = el("button", {
    class: "ch-new",
    type: "button",
    "data-testid": "convo-new",
    "aria-label": t("convo.new", "新建会话"),
    title: t("convo.new", "新建会话"),
    onclick: async () => {
      const personaId = store.conversationOf(store.state.currentCid)?.persona_id
        ?? store.state.personas.find((item) => item.is_default)?.id
        ?? store.state.personas[0]?.id;
      if (!personaId) {
        toast(t("persona.empty", "宿主暂未配置人格"), "warning");
        return;
      }
      try {
        await store.createConversation(personaId);
        toast(t("toast.created", "会话已创建"), "success");
      } catch (error) {
        toast(error?.message || t("error.loadFailed", "加载失败"), "error");
        return;
      }
      collapseDrawerOnMobile(store);
    },
  }, icon("plus", { size: 14 }));
  const convoHead = el("div", { class: "convo-head" }, convoCount, newButton);

  /* ── 搜索框（纯前端实时过滤：标题 / 人格名 / 最后消息摘要） ── */

  const searchInput = el("input", {
    class: "convo-search",
    type: "search",
    "data-testid": "convo-search",
    placeholder: t("convo.searchPlaceholder", "搜索会话标题或内容"),
    "aria-label": t("convo.searchPlaceholder", "搜索会话标题或内容"),
    oninput: () => {
      searchQuery = String(searchInput.value ?? "");
      renderConversations();
    },
  });
  const searchWrap = el("div", { class: "convo-search-wrap" },
    el("span", { class: "convo-search-icon" }, icon("search", { size: 13 })),
    searchInput,
  );

  /* ── 会话卡列表 + 左槽导轨 / 青柠滑块 ────────────────── */

  const railThumb = el("div", { class: "convo-rail-thumb" });
  const convoRail = el("div", { class: "convo-rail" }, railThumb);
  const convoList = el("div", { class: "convo-list", role: "list" });
  const listWrap = el("div", { class: "convo-list-wrap" }, convoRail, convoList);

  function scheduleRailSync() {
    window.requestAnimationFrame(() => syncRailThumb());
  }

  /** 青柠方块滑块居中跟随激活卡（transform: translateY，不动画 top/height）。 */
  function syncRailThumb() {
    const active = convoList.querySelector(".convo-item.is-active");
    if (!active) {
      railThumb.style.opacity = "0";
      return;
    }
    railThumb.style.opacity = "1";
    const wrapRect = listWrap.getBoundingClientRect();
    const cardRect = active.getBoundingClientRect();
    const center = cardRect.top - wrapRect.top + listWrap.scrollTop + cardRect.height / 2;
    railThumb.style.transform = `translateY(${Math.max(0, center - 5.5)}px)`;
  }

  /**
   * 会话卡（纸面小卡：统一 AI 头像 + 标题 + 摘要 + 时间/未读/生成中）。
   * @param {any} convo
   * @param {boolean} active
   * @param {boolean} pinned
   * @param {Record<string, any>} settings
   */
  function buildConvoCard(convo, active, pinned, settings) {
    const busy = Boolean(convo.busy) || Boolean(store.streamForCid(convo.cid));
    const legacy = Boolean(convo.legacy);
    const personaName = store.personaOf(convo.persona_id)?.name ?? convo.persona_id ?? "";
    const title = convo.title || t("convo.untitled", "新会话");
    const fallbackExcerpt = t("convo.fallbackExcerpt", "与 {persona} 的会话")
      .replace("{persona}", personaName || t("msg.roleAssistant", "AI"));
    const excerpt = store.excerptOf(convo.cid) || fallbackExcerpt;
    const unread = store.unreadOf(convo.cid);
    const unreadNode = el("span", {
      class: "ci-unread",
      text: unread > 99 ? "99+" : String(unread),
      style: unread > 0 ? undefined : { display: "none" },
      "aria-label": t("convo.unread", "{n} 条未读").replace("{n}", String(unread)),
    });
    return el("button", {
      class: `convo-item${active ? " is-active" : ""}${pinned ? " is-pinned" : ""}${legacy ? " is-legacy" : ""}`,
      type: "button",
      role: "listitem",
      "data-testid": "convo-item",
      "data-cid": convo.cid,
      "data-legacy": legacy ? "1" : undefined,
      "aria-current": active ? "true" : undefined,
      onclick: () => {
        store.switchConversation(convo.cid);
        collapseDrawerOnMobile(store);
      },
    },
      el("span", { class: "ci-avatar" }, buildAvatar("assistant", settings)),
      el("span", { class: "ci-main" },
        el("span", { class: "ci-title", text: title, title }),
        legacy ? el("span", { class: "badge is-legacy", text: t("convo.legacyBadge", "旧版") }) : null,
        el("span", { class: "ci-excerpt", text: excerpt, title: excerpt }),
      ),
      el("span", { class: "ci-side" },
        el("span", { class: "ci-time", text: formatConvoTime(convo.updated_at) }),
        unreadNode,
        busy ? el("span", { class: "ci-busy" }, el("span", { class: "busy-dot" })) : null,
      ),
    );
  }

  function renderConversations() {
    const conversations = store.pinnedSortedConversations();
    const currentCid = store.state.currentCid;
    const settings = store.state.uiSettings ?? {};
    convoCount.textContent = t("convo.count", "会话 {n}").replace("{n}", String(store.state.conversations.length));
    if (conversations.length === 0) {
      convoList.replaceChildren(el("div", {
        class: "convo-empty",
        text: t("convo.empty", "暂无会话：点上方 + 新建"),
      }));
      scheduleRailSync();
      return;
    }
    const query = searchQuery.trim().toLowerCase();
    const visible = query
      ? conversations.filter((convo) => {
          const personaName = store.personaOf(convo.persona_id)?.name ?? convo.persona_id ?? "";
          return [convo.title || "", personaName, store.excerptOf(convo.cid)]
            .join(" ")
            .toLowerCase()
            .includes(query);
        })
      : conversations;
    if (visible.length === 0) {
      convoList.replaceChildren(el("div", {
        class: "convo-empty",
        text: t("convo.searchEmpty", "无匹配会话"),
      }));
      scheduleRailSync();
      return;
    }
    const pinnedSet = new Set(Array.isArray(settings.pinnedCids) ? settings.pinnedCids : []);
    convoList.replaceChildren(...visible.map((convo) => (
      buildConvoCard(convo, convo.cid === currentCid, pinnedSet.has(convo.cid), settings)
    )));
    scheduleRailSync();
  }

  /* ── 装配 ───────────────────────────────────────────── */

  inner.append(
    brandBlock,
    personaBlock,
    convoHead,
    searchWrap,
    listWrap,
    el("div", { class: "sidebar-foot", text: versionText() }),
  );
  root.appendChild(inner);

  window.addEventListener("resize", () => scheduleRailSync());
  listWrap.addEventListener("scroll", () => syncRailThumb(), { passive: true });
  if (typeof ResizeObserver === "function") {
    try {
      const observer = new ResizeObserver(() => syncRailThumb());
      observer.observe(listWrap);
    } catch {
      /* 旧环境无 ResizeObserver */
    }
  }
  try {
    document.fonts?.ready?.then?.(() => syncRailThumb());
  } catch {
    /* 忽略 */
  }

  /** @param {Set<string>} topics */
  function onStoreChange(topics) {
    if (topics.has("personas") || topics.has("ui")) renderPersonaSelect(store.state.personas ?? []);
    if (topics.has("personas") || topics.has("conversations") || topics.has("ui") || topics.has("stream") || topics.has("inbox")) {
      renderConversations();
    } else if (topics.has("messages")) {
      // 历史页加载完成仅 emit("messages")：就地刷新回退摘要，避免流式期间整表重建
      root.querySelectorAll(".convo-item[data-cid]").forEach((card) => {
        const text = store.excerptOf(card.getAttribute("data-cid"));
        const node = card.querySelector(".ci-excerpt");
        if (node && text && node.textContent !== text) {
          node.textContent = text;
          node.title = text;
        }
      });
    }
  }

  function renderTexts() {
    brandName.textContent = t("title", "对话");
    brandSub.textContent = t("brand.sub", "ASTRBOT // PLUGIN VIEW");
    brandStamp.textContent = t("brand.chatStamp", "CHAT");
    personaLabel.textContent = t("persona.current", "当前人格");
    personaSelect.setAttribute("aria-label", t("persona.current", "当前人格"));
    newButton.setAttribute("aria-label", t("convo.new", "新建会话"));
    newButton.setAttribute("title", t("convo.new", "新建会话"));
    const searchLabel = t("convo.searchPlaceholder", "搜索会话标题或内容");
    searchInput.setAttribute("placeholder", searchLabel);
    searchInput.setAttribute("aria-label", searchLabel);
    const foot = root.querySelector(".sidebar-foot");
    if (foot) foot.textContent = versionText();
    renderPersonaSelect(store.state.personas ?? []);
    renderConversations();
  }

  return { onStoreChange, renderTexts, syncPersonaSelect, syncRailThumb };
}
