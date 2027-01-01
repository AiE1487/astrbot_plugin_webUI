/**
 * app.js — 装配与启动（M1 ③ / M4 ①②③⑤）。
 *
 * 启动顺序：
 *   加载屏（暖纸底、1px 墨框通长进度条、左下版本、右下 astrbot_plugin_webui // vX.Y.Z）
 *   → initTransport（bridge 探测 / postMessage 兜底 / standalone；全部失败 →
 *     加载屏错误态「加载不成功，请刷新后重试」，v0.5.0 条目5 移除 mock 演示）
 *   → standalone 401 时登录卡（页内自绘，POST /api/login）
 *   → personas/conversations/history 装载（进度条推进）→ 加载屏淡出（数据就绪后）
 *   → 心跳（30s + visibilitychange）驱动断线重连横幅 + 主动消息 watch 自愈。
 *
 * 顶栏：Logo+插件名（左）、当前人格方框芯片（中）、连接状态/语言/主题/设置/侧栏折叠（右）。
 * 右轨：墨色会话序号 + 真实会话总数 + 小橙方块。
 * 主题：初始 / 切换 / 设置面板改动（store "ui" topic）均经 applyThemeMode 统一落 data-theme。
 */

import { PLUGIN_NAME, PLUGIN_VERSION, initTransport, lookupLocaleText } from "./bridge-client.js";
import { createApi } from "./api.js";
import { createStore } from "./store.js";
import { normalizeThemeMode } from "./theme.js";
import { createSidebar } from "./components/sidebar.js";
import { createMessageFlow } from "./components/message.js";
import { createComposer } from "./components/composer.js";
import { openSettingsPanel, toast } from "./components/panels.js";
import { el, icon } from "./icons.js";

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
  const barFill = /** @type {HTMLElement} */ (loadingScreen?.querySelector(".ls-bar-fill"));
  const statusNode = /** @type {HTMLElement} */ (loadingScreen?.querySelector(".ls-status"));
  const leftCorner = /** @type {HTMLElement} */ (loadingScreen?.querySelector(".ls-left"));
  const rightCorner = /** @type {HTMLElement} */ (loadingScreen?.querySelector(".ls-right"));
  const appRoot = byId("app");
  const bannerSlot = byId("banner-slot");
  const topbar = byId("topbar");
  const sidebarRoot = byId("sidebar");
  const chatColumn = byId("chat-column");
  const chatScroll = byId("chat-scroll");
  const rightRail = byId("right-rail");
  const composerRoot = byId("composer");

  /* ── 加载屏 ─────────────────────────────────────────── */

  let t = (key, fallback = "") => fallback || key;

  function setProgress(pct, labelKey) {
    if (barFill) barFill.style.width = `${pct}%`;
    if (statusNode) statusNode.textContent = `${t(labelKey, "LOADING")} - ${pct}% ......`;
  }
  let displayVersion = PLUGIN_VERSION;
  function renderVersionCorners() {
    const version = formatVersion(displayVersion);
    if (rightCorner) rightCorner.textContent = `${PLUGIN_NAME} // ${version}`;
    if (leftCorner) leftCorner.textContent = `${t("loading.version", "VERSION")} ${version}`;
  }
  renderVersionCorners();
  setProgress(4, "loading.initial");

  /* ── 传输层 ─────────────────────────────────────────── */

  // 全部探测失败时 initTransport 抛 TransportError → boot catch 渲染加载屏
  // 错误态（v0.5.0 条目5：不再有 mock 假数据兜底）
  const transport = await initTransport();
  t = transport.t;
  displayVersion = transport.version || PLUGIN_VERSION;
  renderVersionCorners();
  setProgress(22, "loading.initial");

  const api = createApi(transport);
  const store = createStore({ api, transport, t });
  // 手机端竖屏默认收起侧栏（抽屉模式；W3）：点右上按钮展开为浮层
  if (isNarrowViewport()) store.state.sidebarCollapsed = true;

  /* ── 主题（light 默认 / dark 仪器 / auto 跟随宿主） ──── */

  const docRoot = document.documentElement;
  // 宿主首屏注入的 data-theme（仅作 auto 信号；之后统一由 applyThemeMode 写入，避免自写自读循环）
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

  function syncThemeButton() {
    if (!themeBtn) return;
    const label = t("theme.toggle", "切换主题");
    themeBtn.setAttribute("aria-label", label);
    themeBtn.setAttribute("title", label);
    themeBtn.replaceChildren(icon(resolvedTheme === "dark" ? "sun" : "moon", { size: 15 }));
  }

  const logoMarkSrc = () => (resolvedTheme === "dark" ? "./assets/logo-mark-dark.svg" : "./assets/logo-mark.svg");

  function syncLogoMarks() {
    const next = logoMarkSrc();
    document.querySelectorAll("img[data-logo-mark]").forEach((node) => {
      if (node.getAttribute("src") !== next) node.setAttribute("src", next);
    });
  }

  function applyThemeMode() {
    const mode = normalizeThemeMode(store.state.uiSettings?.themeMode);
    resolvedTheme = mode === "auto" ? resolveAutoTheme() : mode;
    docRoot.dataset.theme = resolvedTheme;
    docRoot.style.colorScheme = resolvedTheme;
    // 镜像主题模式到 localStorage，供新标签/新 iframe 首屏 theme-init.js 同步读取
    try {
      window.localStorage.setItem("webui.themeMode", mode);
    } catch {
      /* 存储不可用忽略 */
    }
    syncThemeButton();
    syncLogoMarks();
  }

  // 尽早应用一次本地缓存主题（避免首屏先深后浅闪屏）
  applyThemeMode();

  /* ── 顶栏 ───────────────────────────────────────────── */

  const brandName = el("span", { class: "brand-name" });
  const brandSub = el("span", { class: "brand-sub", text: t("brand.sub", "ASTRBOT // PLUGIN VIEW") });
  const brand = el("div", { class: "brand" },
    (() => {
      const img = el("img", { "data-logo-mark": "1", src: logoMarkSrc(), alt: "", style: { width: "28px", height: "28px" } });
      return img;
    })(),
    el("div", { style: { display: "flex", flexDirection: "column", lineHeight: "1.1" } },
      brandName,
      brandSub,
    ),
  );

  const piLabel = el("span", { class: "pi-label", text: t("topbar.persona", "PERSONA") });
  const piName = el("span", { class: "pi-name", text: "—" });
  const personaIndicator = el("div", { id: "persona-indicator" }, piLabel, piName);

  const connDot = el("span", { class: "conn-dot" });
  const connText = el("span", { text: "" });
  const connChip = el("div", { class: "conn-chip" }, connDot, connText);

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
  const settingsBtn = el("button", {
    class: "icon-btn",
    type: "button",
    "aria-label": t("settings.title", "界面设置"),
    title: t("settings.title", "界面设置"),
    onclick: () => openSettingsPanel({ store, t }),
  }, icon("settings", { size: 15 }));

  themeBtn = el("button", {
    class: "icon-btn theme-btn",
    type: "button",
    "aria-label": t("theme.toggle", "切换主题"),
    title: t("theme.toggle", "切换主题"),
    onclick: () => {
      // 若当前为 auto，则按当前解析结果切到相反的固定主题
      const next = resolvedTheme === "dark" ? "light" : "dark";
      store.updateUiSettings({ themeMode: next });
      applyThemeMode();
    },
  }, icon(resolvedTheme === "dark" ? "sun" : "moon", { size: 15 }));

  const sidebarToggle = el("button", {
    class: "icon-btn",
    type: "button",
    "aria-label": "sidebar",
    title: "sidebar",
    onclick: () => store.setSidebarCollapsed(!store.state.sidebarCollapsed),
  }, icon("menu", { size: 15 }));

  topbar.append(
    brand,
    personaIndicator,
    el("div", { class: "topbar-spacer" }),
    el("div", { class: "topbar-actions" }, connChip, localeBtn, themeBtn, settingsBtn, sidebarToggle),
  );
  syncThemeButton();

  // 手机端抽屉 backdrop（W3）：点击空白收起抽屉
  byId("sidebar-backdrop")?.addEventListener("click", () => store.setSidebarCollapsed(true));

  /* ── 右轨 ───────────────────────────────────────────── */

  const railNum = el("div", { class: "rail-num", text: "00" });
  const railTotal = el("div", { class: "rail-total", text: "/ 00" });
  const railLabel = el("div", { class: "rail-label", text: t("rail.label", "SESSION") });
  rightRail.append(
    el("div", { class: "rail-deco" }),
    el("div", { class: "rail-content" }, railNum, railTotal, railLabel),
  );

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
  const composer = createComposer({ root: composerRoot, store, api, t });

  store.on((topics) => {
    sidebar.onStoreChange(topics);
    messageFlow.onStoreChange(topics);
    composer.onStoreChange(topics);
    if (topics.has("ui")) applyThemeMode();
    renderChrome(topics);
  });

  /* ── 横幅 / 顶栏 / 右轨（M4 ②③） ───────────────────── */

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

    // 当前人格名（方框芯片内，人格名后带小橙方点）
    const convo = store.conversationOf(store.state.currentCid);
    const personaName = store.personaOf(convo?.persona_id)?.name
      ?? store.state.personas.find((p) => p.is_default)?.name
      ?? "—";
    piName.textContent = personaName;

    // 右轨编号：当前会话在列表中的序号（01 起）；总数随 conversations 实时更新
    const index = store.state.conversations.findIndex((item) => item.cid === store.state.currentCid);
    railNum.textContent = index >= 0 ? String(index + 1).padStart(2, "0") : "00";
    railTotal.textContent = `/ ${String(store.state.conversations.length).padStart(2, "0")}`;

    // 横幅组（重建轻量，频率低）
    bannerSlot.replaceChildren();
    if (conn === "reconnecting" || conn === "offline") {
      bannerSlot.appendChild(buildBanner(
        conn === "offline" ? "is-error" : "is-warning",
        t("banner.reconnecting", "与后端的连接中断，正在自动重连…"),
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
    // 布局/密度自定义（W7 设置面板 → CSS 变量与类）
    const uiSettings = store.state.uiSettings ?? {};
    appRoot.classList.toggle("flow-wide", uiSettings.flowWidth === "wide");
    appRoot.classList.toggle("flow-full", uiSettings.flowWidth === "full");
    appRoot.classList.toggle("density-compact", Boolean(uiSettings.compact));
    localeBtn.style.display = store.state.mode === "bridge" || store.state.mode === "fallback" ? "none" : "";
    localeBtn.textContent = store.state.locale.startsWith("zh") ? "EN" : "中";
  }

  function renderTexts() {
    brandName.textContent = t("title", "对话");
    brandSub.textContent = t("brand.sub", "ASTRBOT // PLUGIN VIEW");
    piLabel.textContent = t("topbar.persona", "PERSONA");
    railLabel.textContent = t("rail.label", "SESSION");
    connText.textContent = store.state.conn === "reconnecting"
      ? t("conn.reconnecting", "重连中")
      : store.state.conn === "offline"
        ? t("conn.offline", "离线")
        : t("conn.ok", "已连接");
    document.title = `${t("title", "对话")} · astrbot_plugin_webui`;
    settingsBtn.setAttribute("aria-label", t("settings.title", "界面设置"));
    settingsBtn.setAttribute("title", t("settings.title", "界面设置"));
    if (jumpChip) {
      const jumpLabel = t("composer.scrollBottom", "滚动到底部");
      jumpChip.setAttribute("aria-label", jumpLabel);
      jumpChip.setAttribute("title", jumpLabel);
    }
    renderVersionCorners();
    sidebar.renderTexts();
    composer.renderTexts();
    messageFlow.renderAll();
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
      await store.loadInitial();
    } catch (error) {
      toast(error?.message || t("error.loadFailed", "加载失败"), "error");
    }
    // 远端 uiSettings 合并后再次应用主题（本地缓存与远端可能不同）
    applyThemeMode();
    setProgress(100, "loading.done");
    // 数据就绪 → 加载屏淡出（M4 ①：纯 CSS transition）
    window.setTimeout(() => {
      loadingScreen?.classList.add("is-done");
      appRoot.classList.add("app-ready");
      composer.focus();
    }, 120);
  }

  renderChrome();
  renderTexts();

  if (store.state.needsLogin) {
    setProgress(30, "loading.initial");
    showLogin();
  } else {
    await loadData();
  }

  /* ── 心跳（断线重连横幅驱动） ───────────────────────── */

  // 未登录（standalone 401）时跳过心跳：此时 health 必 401，会把连接徽标
  // 误置为「重连中」（v0.3.3 修复）；登录成功后 needsLogin 翻 false 恢复心跳。
  // 回到可见页时顺带恢复主动消息 watch（v0.5.0 条目4：重试耗尽后的自愈路径）
  window.setInterval(() => {
    if (!document.hidden && !store.state.needsLogin) store.ping();
  }, 30000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !store.state.needsLogin) {
      store.ping();
      store.ensureWatch();
    }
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
 * boot 失败终态（v0.5.0 条目5：mock 演示模式移除后的统一失败出口）——传输层
 * 探测全部失败/装配异常时在加载屏渲染「加载不成功，请刷新后重试」+ 刷新按钮。
 * 挂载点选加载屏：banner 与空态都依赖 store/组件装配，transport 失败时无任何
 * 数据，加载屏是唯一始终在场的 UI；文案经 lookupLocaleText 按浏览器语言取
 * 内置字典（transport 未就绪，组件层 t 不可用），具体报错仅进控制台。
 */
function renderBootFailure() {
  const screen = document.getElementById("loading-screen");
  if (!screen) return;
  const statusNode = screen.querySelector(".ls-status");
  if (statusNode) {
    statusNode.classList.add("is-error");
    statusNode.textContent = lookupLocaleText("error.transportUnavailable", "加载不成功，请刷新后重试");
  }
  screen.appendChild(el("div", { class: "ls-retry" },
    el("button", {
      class: "btn-primary",
      type: "button",
      text: lookupLocaleText("error.refresh", "刷新重试"),
      onclick: () => window.location.reload(),
    }),
  ));
}
