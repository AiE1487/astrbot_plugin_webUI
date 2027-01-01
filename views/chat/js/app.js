/**
 * app.js — 装配与启动（社交改版外壳 + 朴素阶段进度加载屏）。
 *
 * 启动顺序：
 *   加载屏（朴素 logo + 1px 墨框进度条 + LOADING - XX% / 跳过按钮）
 *   → initTransport（bridge 探测 / postMessage 兜底 / standalone；全部失败 →
 *     加载屏错误态「加载不成功，请刷新后重试」）
 *   → standalone 401 时登录卡（页内自绘，POST /api/login）
 *   → personas/conversations/settings/history/watch 阶段推进进度
 *     （最短展示 300ms / 硬上限 1200ms / 跳过 / reduced-motion 直进）
 *   → 心跳（30s + visibilitychange）驱动断线重连横幅 + 主动消息 watch 自愈。
 *
 * 外壳（grid areas：sidebar / topbar / main / composer / profile）：
 * - 顶栏：移动端/折叠会话列表菜单钮 + 当前会话标题/人格 + 生成中「正在输入…」或
 *   连接状态 + 语言(standalone) / 会话档案选择 / 资料抽屉 / 三态主题循环 / 设置；
 * - 右侧资料抽屉（#profile-drawer）由 store.state.profileOpen 控制开合；
 * - 主题：light / dark / breach（黑化档案，首帧一次性 ≤280ms 切片 glitch）/ auto。
 */

import { PLUGIN_NAME, PLUGIN_VERSION, initTransport, lookupLocaleText } from "./bridge-client.js";
import { createApi } from "./api.js";
import { createStore } from "./store.js";
import { normalizeThemeMode } from "./theme.js";
import { createSidebar } from "./components/sidebar.js";
import { createMessageFlow } from "./components/message.js";
import { createComposer } from "./components/composer.js";
import { createProfileDrawer } from "./components/profile.js";
import { openArchivePicker } from "./components/archive-picker.js";
import { openSettingsPanel, toast } from "./components/panels.js";
import { el, icon } from "./icons.js";

/** 加载屏真实阶段 → i18n 文案键。 */
const STAGE_LABEL_KEYS = {
  personas: "loading.personas",
  conversations: "loading.conversations",
  settings: "loading.settings",
  history: "loading.history",
  watch: "loading.watch",
  ready: "loading.done",
};
/** 加载屏最短展示时长（防闪烁）与硬上限（数据慢到上限即进界面）。 */
const BOOT_MIN_MS = 300;
const BOOT_CAP_MS = 1200;
/** boot 失败后阻止延迟结算（错误态保留重试，不再切进界面）。 */
let bootAborted = false;

/** @param {string} id */
function byId(id) {
  return /** @type {HTMLElement} */ (document.getElementById(id));
}

/** 手机端竖屏/窄视口（侧栏改抽屉模式）。 */
function isNarrowViewport() {
  return window.matchMedia("(max-width: 900px)").matches;
}

/** 去掉版本号前导 v（health 的 version 可能已带 v；统一拼成 vX.Y.Z，永不出现 vv）。 */
function stripLeadingV(value) {
  return String(value ?? "").replace(/^v+/i, "");
}

/** @param {string} version */
function formatVersion(version) {
  return `v${stripLeadingV(version)}`;
}

async function boot() {
  const loadingScreen = byId("loading-screen");
  const lsBar = loadingScreen?.querySelector(".ls-bar");
  const barFill = /** @type {HTMLElement|null} */ (loadingScreen?.querySelector(".ls-bar-fill"));
  const statusNode = /** @type {HTMLElement|null} */ (loadingScreen?.querySelector(".ls-status"));
  const subNode = /** @type {HTMLElement|null} */ (loadingScreen?.querySelector(".ls-sub"));
  const stampNode = /** @type {HTMLElement|null} */ (loadingScreen?.querySelector(".ls-stamp"));
  const skipBtn = /** @type {HTMLButtonElement|null} */ (loadingScreen?.querySelector(".ls-skip"));
  const leftCorner = /** @type {HTMLElement|null} */ (loadingScreen?.querySelector(".ls-left"));
  const rightCorner = /** @type {HTMLElement|null} */ (loadingScreen?.querySelector(".ls-right"));
  const appRoot = byId("app");
  const bannerSlot = byId("banner-slot");
  const topbar = byId("topbar");
  const sidebarRoot = byId("sidebar");
  const chatScroll = byId("chat-scroll");
  const composerRoot = byId("composer");
  const profileRoot = byId("profile-drawer");
  const profileBackdrop = byId("profile-backdrop");

  const reduceMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);

  /* ── 加载屏（朴素进度条：真实阶段 + 300ms 下限 + 1200ms 上限 + 跳过） ── */

  let t = (key, fallback = "") => lookupLocaleText(key, fallback);

  function renderStaticTexts() {
    if (subNode) subNode.textContent = t("loading.pluginView", "PLUGIN VIEW");
    if (stampNode) stampNode.textContent = t("loading.connecting", "CONNECTING");
    if (skipBtn) skipBtn.textContent = t("loading.skip", "跳过");
  }

  let lastProgress = -1;
  function setProgress(pct, labelKey) {
    const raw = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    const p = Math.max(lastProgress, raw); // aria-valuenow 单调不减
    lastProgress = p;
    if (barFill) barFill.style.width = `${p}%`;
    if (lsBar) lsBar.setAttribute("aria-valuenow", String(p));
    if (statusNode) statusNode.textContent = `${t(labelKey, "LOADING")} - ${p}% ......`;
  }

  let displayVersion = PLUGIN_VERSION;
  function renderVersionCorners() {
    const version = formatVersion(displayVersion);
    if (rightCorner) rightCorner.textContent = `${PLUGIN_NAME} // ${version}`;
    if (leftCorner) leftCorner.textContent = `${t("loading.version", "VERSION")} ${version}`;
  }
  renderVersionCorners();
  renderStaticTexts();
  setProgress(6, "loading.transport");

  // 「请求-待命」两段式 boot 结算：transport/装配完成前只记录 pendingFinish，
  // 装配完成后结算（绝不在组件创建前解引用 store/composer，避免 TDZ）。
  let bootStartedAt = performance.now();
  let shellReady = false;
  let pendingFinish = "";
  let bootFinished = false;
  let dataReady = false;
  let bootCapTimer = 0;
  let allowCapTimer = true;
  /** @type {any} */
  let store = null;
  /** @type {any} */
  let composer = null;
  /** @type {any} */
  let api = null;

  function finishBoot({ skipped = false, timedOut = false } = {}) {
    if (bootAborted) return true;
    if (bootFinished) return true;
    if (!shellReady || !store || !composer) {
      pendingFinish = skipped ? "skip" : "timeout";
      return false;
    }
    bootFinished = true;
    window.clearTimeout(bootCapTimer);
    bootCapTimer = 0;
    loadingScreen?.classList.add("is-done");
    appRoot?.classList.add("app-ready");
    skipBtn?.setAttribute("hidden", "");
    composer.focus?.();
    if (!dataReady) store.setBootLoading(true); // 顶栏下方提示数据仍在加载
    return true;
  }

  function requestFinish(reason) {
    if (bootAborted) return;
    if (finishBoot({ skipped: reason === "skip", timedOut: reason === "timeout" })) pendingFinish = "";
    else pendingFinish = reason;
  }

  function armCapTimer(ms = BOOT_CAP_MS) {
    window.clearTimeout(bootCapTimer);
    const remaining = Math.max(0, ms - (performance.now() - bootStartedAt));
    bootCapTimer = window.setTimeout(() => {
      bootCapTimer = 0;
      if (allowCapTimer && !bootFinished) requestFinish("timeout");
    }, remaining);
  }

  skipBtn?.addEventListener("click", () => requestFinish("skip"));
  armCapTimer(BOOT_CAP_MS);

  /* ── 传输层 ─────────────────────────────────────────── */

  // 全部探测失败时 initTransport 抛 TransportError → boot catch 渲染加载屏
  // 错误态（不再有 mock 假数据兜底）
  const transport = await initTransport();
  t = transport.t;
  displayVersion = transport.version || PLUGIN_VERSION;
  renderVersionCorners();
  renderStaticTexts();
  setProgress(22, "loading.transport");

  api = createApi(transport);
  store = createStore({ api, transport, t });
  // 手机端竖屏默认收起侧栏（抽屉模式；W3）：点顶栏菜单钮展开为浮层
  if (isNarrowViewport()) store.state.sidebarCollapsed = true;

  /* ── 主题（light / dark / breach / auto） ───────────── */

  const docRoot = document.documentElement;
  // 宿主首屏注入的 data-theme（仅 light/dark 作 auto 信号；之后统一由 applyThemeMode 写入）
  const initialHostTheme = docRoot.dataset.theme === "dark" || docRoot.dataset.theme === "light"
    ? docRoot.dataset.theme
    : "";
  /** @type {{isDark?: boolean}} 最近一次宿主上下文信号（bridge onContext） */
  const hostContext = {};
  try {
    const rawCtx = transport.raw?.getContext?.();
    if (rawCtx && typeof rawCtx.isDark === "boolean") hostContext.isDark = rawCtx.isDark;
  } catch {
    /* 宿主无上下文信号 */
  }
  let resolvedTheme = "light";
  /** @type {HTMLButtonElement | null} */
  let themeBtn = null;
  let breachEnterTimer = 0;

  function themeFromUrl() {
    try {
      const value = new URLSearchParams(window.location.search).get("theme");
      return value === "dark" || value === "light" ? value : "";
    } catch {
      return "";
    }
  }

  /** auto：URL ?theme= > 宿主 onContext isDark > 首屏 data-theme > 系统偏好。 */
  function resolveAutoTheme() {
    const fromUrl = themeFromUrl();
    if (fromUrl) return fromUrl;
    if (typeof hostContext.isDark === "boolean") return hostContext.isDark ? "dark" : "light";
    if (initialHostTheme) return initialHostTheme;
    try {
      return window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
    } catch {
      return "light";
    }
  }

  /** 黑化档案入场首帧一次性 ≤280ms 切片 glitch（reduced-motion 关闭）。 */
  function triggerBreachEnterOnce() {
    if (reduceMotion) return;
    appRoot.classList.remove("breach-enter");
    void appRoot.offsetWidth;
    appRoot.classList.add("breach-enter");
    window.clearTimeout(breachEnterTimer);
    breachEnterTimer = window.setTimeout(() => appRoot.classList.remove("breach-enter"), 280);
  }

  function syncThemeButton() {
    if (!themeBtn) return;
    const label = t("theme.toggle", "切换主题");
    themeBtn.setAttribute("aria-label", label);
    themeBtn.setAttribute("title", label);
    const mode = normalizeThemeMode(store.state.uiSettings?.themeMode);
    let iconName = "moon";
    if (mode === "breach") iconName = "sun";
    else if (mode === "dark") iconName = "warning";
    else if (mode === "auto") iconName = resolvedTheme === "dark" ? "sun" : "moon";
    themeBtn.replaceChildren(icon(iconName, { size: 15 }));
  }

  // logo 映射：light → 浅色版；dark / breach → 深色版（黑化档案复用深色 logo，不整体反相）
  const logoMarkSrc = () => (resolvedTheme === "light" ? "./assets/logo-mark.svg" : "./assets/logo-mark-dark.svg");

  function syncLogoMarks() {
    const next = logoMarkSrc();
    document.querySelectorAll("img[data-logo-mark]").forEach((node) => {
      if (node.getAttribute("src") !== next) node.setAttribute("src", next);
    });
  }

  function applyThemeMode() {
    const mode = normalizeThemeMode(store.state.uiSettings?.themeMode);
    const next = mode === "auto" ? resolveAutoTheme() : mode;
    const prev = resolvedTheme;
    resolvedTheme = next;
    docRoot.dataset.theme = resolvedTheme;
    const scheme = resolvedTheme === "light" ? "light" : "dark";
    docRoot.style.colorScheme = scheme;
    document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", scheme);
    // 镜像主题模式到 localStorage，供新标签/新 iframe 首屏 theme-init.js 同步读取
    try {
      window.localStorage.setItem("webui.themeMode", mode);
    } catch {
      /* 存储不可用忽略 */
    }
    if (resolvedTheme === "breach" && prev !== "breach") triggerBreachEnterOnce();
    syncThemeButton();
    syncLogoMarks();
  }

  // 尽早应用一次本地缓存主题（避免首屏先深后浅闪屏）
  applyThemeMode();

  /* ── 顶栏（会话头 + 状态 + 资料/档案/主题/设置入口） ─── */

  const sidebarToggle = el("button", {
    class: "icon-btn",
    type: "button",
    "data-testid": "sidebar-toggle",
    "aria-label": t("sidebar.toggle", "会话列表"),
    title: t("sidebar.toggle", "会话列表"),
    onclick: () => store.setSidebarCollapsed(!store.state.sidebarCollapsed),
  }, icon("menu", { size: 15 }));

  const tbTitle = el("div", { class: "tb-title", text: t("convo.untitled", "新会话") });
  const tbPersona = el("div", { class: "tb-persona", text: "—" });
  const tbConvo = el("div", { class: "tb-convo" }, tbTitle, tbPersona);

  const connDot = el("span", { class: "conn-dot" });
  const connText = el("span", { text: "" });
  const connChip = el("div", { class: "conn-chip" }, connDot, connText);
  const typingSpan = el("span", { class: "tb-typing" });
  typingSpan.style.display = "none";
  const tbStatus = el("div", { class: "tb-status" }, typingSpan, connChip);

  const localeBtn = el("button", {
    class: "locale-btn",
    type: "button",
    title: "language",
    onclick: () => {
      const next = store.state.locale.startsWith("zh") ? "en-US" : "zh-CN";
      if (typeof transport.setLocale === "function") transport.setLocale(next);
      store.setLocale(next);
      renderTexts();
    },
  });

  const archiveBtn = el("button", {
    class: "icon-btn",
    type: "button",
    "data-testid": "archive-picker-open",
    "aria-label": t("archivePicker.open", "选择历史会话"),
    title: t("archivePicker.open", "选择历史会话"),
    onclick: () => openArchivePicker({ store, api, t }),
  }, icon("archive", { size: 15 }));

  const profileToggle = el("button", {
    class: "icon-btn",
    type: "button",
    "data-testid": "profile-drawer-toggle",
    "aria-label": t("topbar.profileToggle", "资料与文件"),
    title: t("topbar.profileToggle", "资料与文件"),
    "aria-expanded": "false",
    onclick: () => store.setProfileOpen(!store.state.profileOpen),
  }, icon("panelRight", { size: 15 }));

  themeBtn = el("button", {
    class: "icon-btn theme-btn",
    type: "button",
    "aria-label": t("theme.toggle", "切换主题"),
    title: t("theme.toggle", "切换主题"),
    onclick: () => {
      // 三态循环：浅色 → 深色仪器 → 黑化档案 → 浅色（auto 下点一次进入显式浅色）
      const mode = normalizeThemeMode(store.state.uiSettings?.themeMode);
      const current = mode === "auto" ? "light" : mode;
      const next = current === "light" ? "dark" : current === "dark" ? "breach" : "light";
      store.updateUiSettings({ themeMode: next });
      applyThemeMode();
    },
  }, icon(resolvedTheme === "dark" ? "sun" : "moon", { size: 15 }));

  const settingsBtn = el("button", {
    class: "icon-btn",
    type: "button",
    "aria-label": t("settings.title", "界面设置"),
    title: t("settings.title", "界面设置"),
    onclick: () => openSettingsPanel({ store, t }),
  }, icon("settings", { size: 15 }));

  topbar.append(
    sidebarToggle,
    tbConvo,
    tbStatus,
    el("div", { class: "topbar-spacer" }),
    el("div", { class: "topbar-actions" }, localeBtn, archiveBtn, profileToggle, themeBtn, settingsBtn),
  );
  syncThemeButton();

  // 手机端抽屉 backdrop（W3）：点击空白收起抽屉
  byId("sidebar-backdrop")?.addEventListener("click", () => store.setSidebarCollapsed(true));
  // 资料抽屉窄屏遮罩：点击关闭（桌面端由 CSS 隐藏）
  profileBackdrop?.addEventListener("click", () => store.setProfileOpen(false));

  /* ── 组件 ───────────────────────────────────────────── */

  const sidebar = createSidebar({ root: sidebarRoot, store, t, version: transport.version });
  const jumpChip = byId("jump-bottom");
  if (jumpChip) {
    // 图标统一走 icons.js（index.html 只保留空按钮壳）；文案在 renderTexts 里经 t() 同步
    jumpChip.replaceChildren(icon("arrowDown", { size: 16 }));
    jumpChip.addEventListener("click", () => messageFlow.scrollToBottom());
  }
  const messageFlow = createMessageFlow({
    scrollEl: chatScroll,
    store,
    api,
    transport,
    t,
    onPinnedChange: (pinned) => {
      jumpChip?.classList.toggle("is-visible", !pinned);
    },
  });
  composer = createComposer({ root: composerRoot, store, api, t });
  const profileDrawer = createProfileDrawer({ root: profileRoot, store, api, transport, t });

  store.on((topics) => {
    sidebar.onStoreChange(topics);
    messageFlow.onStoreChange(topics);
    composer.onStoreChange(topics);
    profileDrawer.onStoreChange(topics);
    if (topics.has("ui")) applyThemeMode();
    renderChrome();
  });

  /* ── 横幅 / 顶栏（M4 ②③） ───────────────────────────── */

  /** @type {HTMLElement|null} */
  let streamBanner = null;
  /** @type {HTMLElement|null} */
  let goneBanner = null;
  // 用户关闭标记（评审发现 7）：关闭后短路重建条件，横幅不再随 store flush 复活
  let streamBannerDismissed = false;

  function buildBanner(kind, text, dismissible, onDismiss) {
    const banner = el("div", { class: `banner ${kind}`, role: "status" });
    banner.appendChild(el("span", { class: "banner-text", text }));
    if (dismissible) {
      banner.appendChild(el("button", {
        class: "banner-close",
        type: "button",
        "aria-label": t("dialog.close", "关闭"),
        onclick: () => {
          banner.remove();
          if (banner === streamBanner) streamBanner = null;
          if (banner === goneBanner) {
            goneBanner = null;
            store.dismissBannerGone();
          }
          onDismiss?.();
        },
      }, icon("close", { size: 12 })));
    }
    return banner;
  }

  function renderChrome() {
    // 连接状态
    const conn = store.state.conn;
    connChip.className = `conn-chip${conn === "reconnecting" ? " is-reconnecting" : conn === "offline" ? " is-offline" : ""}`;
    connText.textContent = conn === "reconnecting"
      ? t("conn.reconnecting", "重连中")
      : conn === "offline"
        ? t("conn.offline", "离线")
        : t("conn.ok", "已连接");

    // 当前会话标题 / 人格名 / 生成中状态
    const convo = store.conversationOf(store.state.currentCid);
    const personaName = store.personaOf(convo?.persona_id)?.name
      ?? store.state.personas.find((item) => item.is_default)?.name
      ?? "—";
    tbTitle.textContent = convo ? (convo.title || t("convo.untitled", "新会话")) : t("convo.untitled", "新会话");
    tbPersona.textContent = personaName;
    const currentCid = store.state.currentCid;
    const generating = Boolean(currentCid) && (store.isBusy(currentCid) || Boolean(store.streamForCid(currentCid)));
    typingSpan.style.display = generating ? "" : "none";
    connChip.style.display = generating ? "none" : "";
    if (generating) {
      typingSpan.textContent = t("topbar.typing", "{persona} 正在输入…").replace("{persona}", personaName);
    }

    // 横幅组（重建轻量，频率低）
    bannerSlot.replaceChildren();
    if (conn === "reconnecting" || conn === "offline") {
      bannerSlot.appendChild(buildBanner(
        conn === "offline" ? "is-error" : "is-warning",
        t("banner.reconnecting", "与后端的连接中断，正在自动重连…"),
        false,
      ));
    }
    if (store.state.bootLoading) {
      bannerSlot.appendChild(buildBanner(
        "is-info",
        t("banner.loadingSlow", "数据仍在加载中…"),
        false,
      ));
    }
    if (store.state.streamAvailable) {
      // 流式能力恢复后重置关闭标记（再次失效时横幅重新出现）
      streamBannerDismissed = false;
    }
    if (!store.state.streamAvailable && !streamBanner && !streamBannerDismissed) {
      streamBanner = buildBanner(
        "is-warning",
        t("banner.streamUnavailable", "流式不可用：回复将在生成完成后经历史刷新显示"),
        true,
        () => {
          streamBannerDismissed = true;
        },
      );
    }
    if (streamBanner) bannerSlot.appendChild(streamBanner);
    if (store.state.bannerGone) {
      goneBanner = buildBanner("is-warning", t("banner.gone", "生成流已失效（会话已结束或缓冲过期），已停止恢复"), true);
      bannerSlot.appendChild(goneBanner);
    }

    // 侧栏折叠（W3）：折叠态挂 #app（桌面网格列归零 → 对话区扩展；手机端抽屉收起）
    appRoot.classList.toggle("app-sidebar-collapsed", store.state.sidebarCollapsed);
    sidebarRoot.classList.toggle("sidebar-collapsed", store.state.sidebarCollapsed);
    // 资料抽屉开合（桌面挤占右列 / 窄屏覆盖滑出；profileDrawer 自身同步 aria-hidden）
    const profileOpen = Boolean(store.state.profileOpen);
    appRoot.classList.toggle("profile-open", profileOpen);
    profileToggle.setAttribute("aria-expanded", String(profileOpen));
    // 布局/密度自定义（W7 设置面板 → CSS 变量与类）
    const uiSettings = store.state.uiSettings ?? {};
    appRoot.classList.toggle("flow-wide", uiSettings.flowWidth === "wide");
    appRoot.classList.toggle("flow-full", uiSettings.flowWidth === "full");
    appRoot.classList.toggle("density-compact", Boolean(uiSettings.compact));
    localeBtn.style.display = store.state.mode === "bridge" || store.state.mode === "fallback" ? "none" : "";
    localeBtn.textContent = store.state.locale.startsWith("zh") ? "EN" : "中";
  }

  function renderTexts() {
    renderStaticTexts();
    connText.textContent = store.state.conn === "reconnecting"
      ? t("conn.reconnecting", "重连中")
      : store.state.conn === "offline"
        ? t("conn.offline", "离线")
        : t("conn.ok", "已连接");
    document.title = `${t("title", "对话")} · astrbot_plugin_webui`;
    const settingsLabel = t("settings.title", "界面设置");
    settingsBtn.setAttribute("aria-label", settingsLabel);
    settingsBtn.setAttribute("title", settingsLabel);
    const sidebarLabel = t("sidebar.toggle", "会话列表");
    sidebarToggle.setAttribute("aria-label", sidebarLabel);
    sidebarToggle.setAttribute("title", sidebarLabel);
    const archiveLabel = t("archivePicker.open", "选择历史会话");
    archiveBtn.setAttribute("aria-label", archiveLabel);
    archiveBtn.setAttribute("title", archiveLabel);
    const profileLabel = t("topbar.profileToggle", "资料与文件");
    profileToggle.setAttribute("aria-label", profileLabel);
    profileToggle.setAttribute("title", profileLabel);
    if (jumpChip) {
      const jumpLabel = t("composer.scrollBottom", "滚动到底部");
      jumpChip.setAttribute("aria-label", jumpLabel);
      jumpChip.setAttribute("title", jumpLabel);
    }
    renderVersionCorners();
    sidebar.renderTexts();
    composer.renderTexts();
    messageFlow.renderAll();
    profileDrawer.renderTexts();
    renderChrome();
    syncThemeButton();
  }

  /* ── standalone 登录卡（401 时；页内自绘） ──────────── */

  function showLogin() {
    const errorNode = el("div", { class: "lc-error" });
    const input = el("input", {
      type: "password",
      placeholder: t("login.placeholder", "访问密码"),
      "aria-label": t("login.placeholder", "访问密码"),
    });
    const submit = el("button", { class: "btn-primary", type: "submit", text: t("login.submit", "进入") });
    const form = el("form", {
      onsubmit: async (event) => {
        event.preventDefault();
        errorNode.textContent = "";
        submit.disabled = true;
        submit.textContent = t("login.checking", "验证中…");
        try {
          await transport.login(input.value);
          if (typeof transport.reprobe === "function") await transport.reprobe();
          store.state.needsLogin = false;
          overlay.remove();
          allowCapTimer = true;
          bootStartedAt = performance.now();
          armCapTimer(BOOT_CAP_MS);
          await loadData();
          store.ping(); // 立即落定连接徽标（否则要等下一轮 30s 心跳才从「重连中」恢复）
        } catch (error) {
          const locked = error?.status === 429 || /lock|限速|too many/i.test(String(error?.message ?? ""));
          errorNode.textContent = locked
            ? t("login.locked", "错误次数过多，请 60 秒后再试")
            : (error?.message || t("login.failed", "密码错误或服务不可用"));
          submit.disabled = false;
          submit.textContent = t("login.submit", "进入");
        }
      },
    },
      input,
      errorNode,
      submit,
    );
    const card = el("div", { class: "login-card" },
      el("div", { class: "lc-logo" },
        el("img", { "data-logo-mark": "1", src: logoMarkSrc(), alt: "" }),
        el("div", { class: "lc-title", text: t("login.title", "独立端口访问") }),
      ),
      el("div", { class: "lc-hint", text: t("login.hint", "已配置访问授权码") }),
      form,
      el("div", { class: "lc-foot", text: `${PLUGIN_NAME} // ${formatVersion(transport.version)}` }),
    );
    const overlay = el("div", { class: "overlay-root overlay-deep", role: "dialog", "aria-modal": "true" }, card);
    document.body.appendChild(overlay);
    input.focus();
  }

  /* ── 数据装载与加载屏收尾 ───────────────────────────── */

  async function loadData() {
    setProgress(40, "loading.data");
    try {
      await store.loadInitial({
        onStage: (name, pct) => setProgress(pct, STAGE_LABEL_KEYS[name] ?? "loading.data"),
      });
    } catch (error) {
      toast(error?.message || t("error.loadFailed", "加载失败"), "error");
    }
    // 远端 uiSettings 合并后再次应用主题（本地缓存与远端可能不同）
    applyThemeMode();
    dataReady = true;
    setProgress(100, "loading.done");
    store.setBootLoading(false); // 若曾超时/跳过进界面，数据补齐后清掉提示横幅
    if (bootFinished) return; // 已超时/跳过进界面：不重复结算
    if (reduceMotion) {
      finishBoot();
      return;
    }
    // 最短展示约 300ms 防闪烁；数据就绪后经 CSS transition 淡出
    const wait = Math.max(0, BOOT_MIN_MS - (performance.now() - bootStartedAt));
    window.setTimeout(() => finishBoot(), wait);
  }

  // 组件装配完成 → 允许 boot 结算（此前挂起的跳过/超时请求立即生效）
  shellReady = true;
  applyThemeMode(); // 侧栏品牌 logo 已挂载，按主题同步 data-logo-mark
  renderChrome();
  renderTexts();
  if (pendingFinish) {
    const reason = pendingFinish;
    pendingFinish = "";
    finishBoot({ skipped: reason === "skip", timedOut: reason === "timeout" });
  }

  if (store.state.needsLogin) {
    allowCapTimer = false;
    window.clearTimeout(bootCapTimer);
    bootCapTimer = 0;
    if (skipBtn) skipBtn.hidden = true;
    setProgress(30, "loading.initial");
    showLogin();
  } else {
    if (!bootFinished) armCapTimer(BOOT_CAP_MS);
    await loadData();
  }

  /* ── 心跳（断线重连横幅驱动） ───────────────────────── */

  // 未登录（standalone 401）时跳过心跳：此时 health 必 401，会把连接徽标
  // 误置为「重连中」；登录成功后 needsLogin 翻 false 恢复心跳。
  window.setInterval(() => {
    if (!document.hidden && !store.state.needsLogin) store.ping();
  }, 30000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !store.state.needsLogin) {
      store.ping();
      store.ensureWatch();
      store.markCurrentRead(); // 回到可见页：当前会话视为已读（只 emit inbox）
    }
  });
  window.addEventListener("focus", () => {
    if (!document.hidden && !store.state.needsLogin) store.markCurrentRead();
  });

  /* ── 语言/上下文变化（bridge onContext；语言切换重渲染 + 宿主明暗信号） ── */

  transport.onContext((ctx) => {
    if (ctx && typeof ctx === "object") {
      if (typeof ctx.isDark === "boolean") hostContext.isDark = ctx.isDark;
    }
    store.setLocale(transport.getLocale());
    renderTexts();
    applyThemeMode();
  });

  // 系统明暗变化仅在 auto 模式下跟随（其余模式保持用户选择）
  try {
    window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", () => {
      if (normalizeThemeMode(store.state.uiSettings?.themeMode) === "auto") applyThemeMode();
    });
  } catch {
    /* 旧环境无 matchMedia 事件 */
  }
}

boot().catch((error) => {
  console.error("[webui] boot failed:", error);
  renderBootFailure();
});

/**
 * boot 失败终态（mock 演示模式移除后的统一失败出口）——传输层探测全部失败/
 * 装配异常时在加载屏渲染「加载不成功，请刷新后重试」+ 刷新按钮（保留跳过隐藏）。
 * 文案经 lookupLocaleText 按浏览器语言取内置字典（transport 未就绪，组件层 t 不可用）。
 */
function renderBootFailure() {
  bootAborted = true;
  const screen = document.getElementById("loading-screen");
  if (!screen) return;
  screen.querySelector(".ls-skip")?.setAttribute("hidden", "");
  const statusNode = screen.querySelector(".ls-status");
  if (statusNode) {
    statusNode.classList.add("is-error");
    statusNode.textContent = lookupLocaleText("error.transportUnavailable", "加载不成功，请刷新后重试");
  }
  if (screen.querySelector(".ls-retry")) return; // 防重复渲染
  screen.appendChild(el("div", { class: "ls-retry" },
    el("button", {
      class: "btn-primary",
      type: "button",
      text: lookupLocaleText("error.refresh", "刷新重试"),
      onclick: () => window.location.reload(),
    }),
  ));
}
