/**
 * panels.js — 共享 UI 组件：工具调用折叠面板 / 页内自绘确认框 / 灯箱 / Toast。
 * 沙箱 iframe 无原生 alert/confirm —— 一切确认经 confirmDialog（M2 ⑤ / M4 ②）。
 */

import { el, icon } from "../icons.js";
import { normalizeThemeMode } from "../theme.js";

/* ══ 工具调用面板（M3 ③ / §6.3） ═══════════════════════ */

/**
 * 创建一个工具面板实例；调用 update(tool) 原位刷新（增量渲染，避免整列表重建）。
 * 开合规则（v0.5.0 条目2）：live 流式面板未手动干预时按 phase 感知——执行中
 * 自动展开（实时查看参数）、结果回填后自动收起；历史/终态消息恒为初始折叠
 *（done 落定后默认全部折叠），用户点过头部（manualToggled）后 update() 不再
 * 改写开合，手动展开全程尊重。
 * @param {(key: string, fallback?: string) => string} t
 * @param {{live?: boolean}} [options] live=true 仅流式生成中的面板（phase 感知自动开合）
 */
export function createToolPanel(t, { live = false } = {}) {
  const root = el("div", { class: "tool-panel" });
  const head = el("button", { class: "tp-head", type: "button" });
  const body = el("div", { class: "tp-body" });
  root.append(head, body);

  let isOpen = false;
  let manualToggled = false;

  function applyOpen() {
    root.classList.toggle("is-open", isOpen);
  }

  head.addEventListener("click", () => {
    isOpen = !isOpen;
    manualToggled = true;
    applyOpen();
  });

  /**
   * @param {{id: string, name: string, args?: any, result?: string, error?: string, elapsed_ms?: number, phase?: string}} tool
   */
  function update(tool) {
    const running = tool.phase === "running";
    const failed = Boolean(tool.error);

    // 头部：▶ TOOL_CALL · name · 状态
    head.replaceChildren(
      icon("tool", { size: 13, className: "tp-tool-icon" }),
      el("span", { class: "tp-tag", text: t("tools.tag", "TOOL_CALL") }),
      el("span", { class: "tp-name", text: tool.name || "—" }),
      el("span", {
        class: `tp-status${failed ? " is-error" : running ? "" : " is-done"}`,
      }, running
        ? [icon("refresh", { size: 11, className: "spin-icon" }), t("tools.running", "RUNNING")]
        : failed
          ? t("tools.failed", "FAILED")
          : `${t("tools.done", "DONE")}${tool.elapsed_ms ? ` · ${tool.elapsed_ms}ms` : ""}`),
      icon("chevronDown", { size: 13, className: "tp-chevron" }),
    );

    // 内容：参数 JSON 折叠 + 结果/错误
    const argsNode = el("pre", { class: "tp-args", text: safeJson(tool.args ?? {}) });
    const children = [
      el("span", { class: "tp-section-label", text: t("tools.args", "ARGS") }),
      argsNode,
    ];
    if (running) {
      children.push(el("div", { class: "stream-wait" }, el("span", { class: "spinner" }), t("tools.running", "RUNNING")));
    } else if (failed) {
      children.push(
        el("span", { class: "tp-section-label", text: t("tools.result", "RESULT") }),
        el("div", { class: "tp-result is-error", text: String(tool.error) }),
      );
    } else if (tool.result !== undefined) {
      children.push(
        el("span", { class: "tp-section-label", text: t("tools.result", "RESULT") }),
        el("div", { class: "tp-result", text: String(tool.result) }),
      );
    }
    body.replaceChildren(...children);
    // phase 感知开合（v0.5.0 条目2）：仅 live 面板自动开合且未被手动干预；
    // 历史/终态渲染（live=false）保持初始折叠，done 落定后全部折叠
    if (live && !manualToggled) isOpen = tool.phase === "running";
    applyOpen();
  }

  return { root, update };
}

/* ══ 工具调用组（v0.5.0 条目2 组级折叠） ═══════════════ */

/**
 * 把一条消息的全部工具调用收进一个可折叠组（组级折叠，v0.5.0 条目2 语义修正）：
 * 折叠时整组只显示一行组头（TOOL_CALLS · 工具调用 · N），不再逐条罗列各调用的
 * 头部行；展开后内部仍是各工具面板（参数/结果详情各自可折叠，phase 感知逻辑
 * 不变）。开合规则与思考区一致：open 为初始态（终态/历史默认 false=整组折叠，
 * 流式默认展开看执行过程）；用户点组头经 onToggle 上报（message.js 持久到
 * toolGroupToggled，跨重建尊重手动选择）；流式期间 autoOpen() 在首个工具到达时
 * 展开整组，用户手动收起后不再自动改写。
 * @param {(key: string, fallback?: string) => string} t
 * @param {{count?: number, open?: boolean, onToggle?: (open: boolean) => void}} [options]
 */
export function createToolGroup(t, { count = 0, open = false, onToggle } = {}) {
  const root = el("div", { class: "tool-group" });
  const head = el("button", { class: "tg-head", type: "button" });
  const body = el("div", { class: "tg-body" });
  root.append(head, body);

  let isOpen = Boolean(open);
  let manualToggled = false;
  let n = count;

  function applyOpen() {
    root.classList.toggle("is-open", isOpen);
  }

  head.addEventListener("click", () => {
    isOpen = !isOpen;
    manualToggled = true;
    applyOpen();
    onToggle?.(isOpen);
  });

  function renderHead() {
    head.replaceChildren(
      icon("tool", { size: 13 }),
      el("span", { class: "tg-title", text: t("tools.groupTitle", "TOOL_CALLS · 工具调用") }),
      el("span", { class: "tg-state", text: n > 0 ? `· ${n}` : "" }),
      icon("chevronDown", { size: 13, className: "tg-chevron" }),
    );
  }

  /** 更新计数并同步空组可见性（无工具时整组隐藏，首个工具到达时切回）。 */
  function setCount(next) {
    n = next;
    renderHead();
    root.style.display = n > 0 ? "" : "none";
  }

  /** 流式首个工具到达时展开整组；用户手动收起（manualToggled）后不再自动改写。 */
  function autoOpen() {
    if (manualToggled || isOpen) return;
    isOpen = true;
    applyOpen();
  }

  function appendPanel(node) {
    body.appendChild(node);
  }

  renderHead();
  applyOpen();
  setCount(n);
  return { root, body, setCount, autoOpen, appendPanel };
}

/**
 * 字节数 → 可读尺寸（非法输入返回 ""）。灯箱文件卡与消息附件卡共用。
 * @param {number} size
 */
export function formatSize(size) {
  if (!Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / (1024 * 1024)).toFixed(1)}MB`;
}

/** @param {any} value */
function safeJson(value) {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value);
  }
}

/* ══ 剪贴板复制（消息操作条 / 资料抽屉通讯记录副本共用） ══ */

/**
 * 复制纯文本到剪贴板：navigator.clipboard 优先；不可用/被拒时退回隐藏 textarea
 * + document.execCommand("copy")（沙箱 iframe 无 allow-same-origin 下 clipboard
 * API 可能被拒）。绝不抛错，返回是否成功。
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyText(text) {
  const value = String(text ?? "");
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* 权限被拒 → 走 execCommand 兜底 */
  }
  try {
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "-9999px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = typeof document.execCommand === "function" && document.execCommand("copy");
    area.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

/* ══ 页内自绘确认框（沙箱无 confirm） ═══════════════════ */

/**
 * @param {{kicker?: string, title: string, body: string, confirmText: string, cancelText: string, danger?: boolean}} options
 * @returns {Promise<boolean>} true = 用户确认
 */
export function confirmDialog(options) {
  return new Promise((resolve) => {
    const cleanup = (confirmed) => {
      document.removeEventListener("keydown", onKeydown);
      overlay.remove();
      resolve(confirmed);
    };
    const onKeydown = (event) => {
      if (event.key === "Escape") cleanup(false);
    };

    const cancelButton = el("button", {
      class: "btn-secondary",
      type: "button",
      text: options.cancelText,
      onclick: () => cleanup(false),
    });
    const confirmButton = el("button", {
      class: `btn-primary${options.danger ? " is-danger" : ""}`,
      type: "button",
      text: options.confirmText,
      onclick: () => cleanup(true),
    });
    const card = el("div", { class: "dialog-card", role: "document" },
      options.kicker ? el("div", { class: "dc-kicker", text: options.kicker }) : null,
      el("div", { class: "dc-title", text: options.title }),
      el("div", { class: "dc-body", text: options.body, style: { whiteSpace: "pre-line" } }),
      el("div", { class: "dc-actions" }, cancelButton, confirmButton),
    );
    const overlay = el("div", {
      class: "overlay-root",
      role: "dialog",
      "aria-modal": "true",
      onclick: (event) => {
        if (event.target === overlay) cleanup(false);
      },
    }, card);

    document.addEventListener("keydown", onKeydown);
    document.body.appendChild(overlay);
    confirmButton.focus();
  });
}

/* ══ 灯箱（页内，禁止 window.open；M3 ④） ══════════════ */

/** 附件 kind → 灯箱图标（v0.5.0 条目1；未知 kind 回退文件图标）。 */
function kindIcon(kind) {
  if (kind === "image") return "image";
  if (kind === "record") return "record";
  if (kind === "video") return "video";
  return "fileText";
}

/** 文件卡信息行：mime + 可读尺寸（都缺失时占位「—」）。 */
function fileMetaLine(meta) {
  const mime = String(meta.mime ?? "").trim();
  const size = formatSize(Number(meta.size ?? 0));
  const parts = [mime, size].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "—";
}

/**
 * @param {{
 *   meta: {file_id: string, name?: string, preview?: string, kind?: string,
 *          mime?: string, size?: number|string},
 *   api: {downloadFile: Function, mediaUrl: Function},
 *   t: (key: string, fallback?: string) => string,
 *   canFetchOriginal: boolean,
 * }} options
 */
export function openLightbox({ meta, api, t, canFetchOriginal }) {
  const originalUrl = canFetchOriginal && typeof api.mediaUrl === "function"
    ? api.mediaUrl(meta.file_id)
    : "";

  // v0.5.0 条目1：按附件 kind 分支渲染——图片保持图片预览 +「下载原图」；
  // 非图片（file/record/video/text 及未知 kind 兜底）显示文件卡（对应图标 +
  // 文件名 + mime/大小信息行）+「下载文件」，不再一律按图片 <img> 处理
  //（bot 发送的非图片文件此前点开是破图占位的图片式页面）。
  let body;
  let downloadKey = "lightbox.downloadFile";
  let downloadFallback = "下载文件";
  if (meta.kind === "image") {
    downloadKey = "lightbox.download";
    downloadFallback = "下载原图";
    const img = el("img", { src: meta.preview || "", alt: meta.name || "image" });
    // 缩略/原图皆不可用（如无 PIL 环境 preview 缺省）：占位图标而非破图。
    // 有原图时以原图裁决：preview 失败先等原图换入，原图也失败才回退；
    // preview 存活时原图失败不打断预览
    const showFallback = () => img.replaceWith(
      el("span", { class: "ap-file-icon" }, icon("image", { size: 28 })));
    let previewOk = false;
    img.addEventListener("load", () => {
      previewOk = true;
    });
    img.addEventListener("error", () => {
      if (!originalUrl && !previewOk) showFallback();
    });
    if (originalUrl) {
      const full = new Image();
      full.onload = () => {
        img.src = originalUrl;
      };
      full.onerror = () => {
        if (!previewOk) showFallback();
      };
      full.src = originalUrl;
    }
    body = img;
  } else {
    // 非图片文件卡（契约：file/record/video 帧 preview=None，preview 不作 src 用）
    const parts = [
      el("div", { class: "lb-file" },
        el("span", { class: "lb-file-icon" }, icon(kindIcon(meta.kind), { size: 34 })),
        el("span", { class: "lb-file-info" },
          el("span", { class: "lb-file-name", text: meta.name || "file" }),
          el("span", { class: "lb-file-meta", text: fileMetaLine(meta) }),
        ),
      ),
    ];
    // 契约：text 附件 preview 是内容摘要（非图片 src）——文件卡下方保留摘要
    if (meta.kind === "text" && meta.preview) {
      parts.push(el("pre", { class: "lb-text", text: meta.preview }));
    }
    body = el("div", { class: "lb-file-wrap" }, ...parts);
  }

  const downloadButton = el("button", { class: "btn-secondary", type: "button" },
    icon("download", { size: 13 }),
    ` ${t(downloadKey, downloadFallback)}`);
  downloadButton.addEventListener("click", () => {
    try {
      api.downloadFile(meta.file_id, meta.name || undefined);
    } catch {
      /* 下载失败静默（预览仍可看） */
    }
  });

  const overlay = el("div", {
    class: "lightbox",
    role: "dialog",
    "aria-modal": "true",
    onclick: (event) => {
      if (event.target === overlay) close();
    },
  },
    el("button", {
      class: "lb-close",
      type: "button",
      "aria-label": t("dialog.close", "关闭"),
      onclick: () => close(),
    }, icon("close", { size: 16 })),
    el("div", { class: "lb-img-wrap" }, body),
    // 仅图片分支且无原图直链时提示沙箱缩略限制；文件卡/文本块无预览链路，不提示
    el("div", {
      class: "lb-note",
      text: meta.kind === "image" && !originalUrl
        ? t("lightbox.previewOnly", "内嵌模式受沙箱限制，仅显示缩略预览")
        : "",
    }),
    el("div", { class: "lb-actions" }, downloadButton),
  );

  const onKeydown = (event) => {
    if (event.key === "Escape") close();
  };
  function close() {
    document.removeEventListener("keydown", onKeydown);
    overlay.remove();
  }
  document.addEventListener("keydown", onKeydown);
  document.body.appendChild(overlay);
}

/* ══ 设置面板（W7：UI 布局与组件自定义；数据经 store.uiSettings 持久化） ══ */

/** 头像文件 → 160px PNG data URL（压缩体积以适配 safeStorage）。 */
async function avatarToDataUrl(file) {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 160 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    return canvas.toDataURL("image/png");
  } catch {
    return "";
  }
}

/**
 * @param {{store: any, t: (key: string, fallback?: string) => string}} deps
 */
export function openSettingsPanel({ store, t }) {
  const fileInput = el("input", { type: "file", accept: "image/*", style: { display: "none" } });
  const unsubscribers = [];
  let pickingKey = "";
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0] ?? null;
    fileInput.value = "";
    if (!file || !pickingKey) return;
    const dataUrl = await avatarToDataUrl(file);
    if (dataUrl) store.updateUiSettings({ [pickingKey]: dataUrl });
    else toast(t("settings.avatar.decodeFailed", "图片解析失败，请换一张图片"), "error");
  });

  /** 开关行（role=switch，写回 uiSettings）。 */
  function switchRow(labelKey, fallback, settingKey) {
    const sw = el("button", {
      class: "ui-switch",
      type: "button",
      role: "switch",
      "aria-checked": String(Boolean(store.state.uiSettings[settingKey])),
      onclick: () => {
        const next = sw.getAttribute("aria-checked") !== "true";
        sw.setAttribute("aria-checked", String(next));
        store.updateUiSettings({ [settingKey]: next });
      },
    }, el("span", { class: "ui-switch-thumb" }));
    return el("div", { class: "sp-row" },
      el("span", { class: "sp-label", text: t(labelKey, fallback) }),
      sw,
    );
  }

  /** 头像选择行：圆形预览 + 上传/清除。 */
  function avatarRow(labelKey, fallback, settingKey) {
    const preview = el("span", { class: "sp-avatar-preview" });
    const syncPreview = () => {
      const url = store.state.uiSettings[settingKey];
      preview.replaceChildren();
      preview.classList.toggle("has-img", Boolean(url));
      if (url) preview.appendChild(el("img", { src: String(url), alt: "" }));
      else preview.appendChild(icon("camera", { size: 18 }));
    };
    syncPreview();
    // ui topic（设置变更）时刷新预览；面板关闭时退订
    unsubscribers.push(store.on((topics) => {
      if (topics.has("ui")) syncPreview();
    }));
    const uploadBtn = el("button", {
      class: "btn-secondary sp-btn",
      type: "button",
      text: t("settings.avatar.upload", "上传"),
      onclick: () => {
        pickingKey = settingKey;
        fileInput.click();
      },
    });
    const clearBtn = el("button", {
      class: "btn-secondary sp-btn",
      type: "button",
      text: t("settings.avatar.clear", "清除"),
      onclick: () => store.updateUiSettings({ [settingKey]: "" }),
    });
    return el("div", { class: "sp-row" },
      el("span", { class: "sp-label", text: t(labelKey, fallback) }),
      el("span", { class: "sp-avatar-controls" }, preview, uploadBtn, clearBtn),
    );
  }

  /** 消息流宽度分段选择。 */
  function flowWidthRow() {
    const options = [
      { value: "normal", label: t("settings.flowWidth.normal", "标准") },
      { value: "wide", label: t("settings.flowWidth.wide", "宽") },
      { value: "full", label: t("settings.flowWidth.full", "全宽") },
    ];
    const seg = el("div", { class: "sp-seg" });
    const render = () => {
      seg.replaceChildren(...options.map((opt) => el("button", {
        class: `sp-seg-btn${store.state.uiSettings.flowWidth === opt.value ? " is-active" : ""}`,
        type: "button",
        text: opt.label,
        onclick: () => {
          store.updateUiSettings({ flowWidth: opt.value });
          render();
        },
      })));
    };
    render();
    return el("div", { class: "sp-row" },
      el("span", { class: "sp-label", text: t("settings.flowWidth", "消息流宽度") }),
      seg,
    );
  }

  /** 主题模式分段选择（light / dark / breach / auto），即时生效并持久化。 */
  function themeRow() {
    const options = [
      { value: "light", label: t("theme.light", "浅色纸面") },
      { value: "dark", label: t("theme.dark", "深色仪器") },
      { value: "breach", label: t("theme.breach", "黑化档案") },
      { value: "auto", label: t("theme.auto", "跟随宿主") },
    ];
    const seg = el("div", { class: "sp-seg" });
    const currentMode = () => normalizeThemeMode(store.state.uiSettings?.themeMode);
    const render = () => {
      const active = currentMode();
      seg.replaceChildren(...options.map((opt) => el("button", {
        class: `sp-seg-btn${active === opt.value ? " is-active" : ""}`,
        type: "button",
        "data-theme-option": opt.value,
        text: opt.label,
        onclick: () => {
          store.updateUiSettings({ themeMode: opt.value });
          render();
        },
      })));
    };
    render();
    // 顶栏主题按钮 / 其它入口改动主题时同步选中态（面板关闭时退订）
    unsubscribers.push(store.on((topics) => {
      if (topics.has("ui") && seg.isConnected) render();
    }));
    return el("div", { class: "sp-row" },
      el("span", { class: "sp-label", text: t("settings.theme", "主题 / Theme") }),
      seg,
    );
  }

  function section(label, ...rows) {
    return el("div", { class: "sc-section" },
      el("div", { class: "sc-section-label", text: label }),
      ...rows,
    );
  }

  const closeButton = el("button", {
    class: "sc-close",
    type: "button",
    "aria-label": t("dialog.close", "关闭"),
    onclick: () => close(),
  }, icon("close", { size: 14 }));

  const card = el("div", { class: "settings-card", role: "document" },
    el("div", { class: "sc-head" },
      el("div", { class: "sc-title", text: t("settings.title", "界面设置") }),
      closeButton,
    ),
    el("div", { class: "sc-body" },
      section(
        t("settings.section.theme", "主题 / Theme"),
        themeRow(),
        el("div", { class: "sc-hint", text: t("settings.themeHint", "浅色纸面为默认主题；深色仪器适配暗光环境；黑化档案为高对比暗黑风格；跟随宿主读取宿主当前明暗。") }),
      ),
      section(
        t("settings.section.avatars", "头像"),
        switchRow("settings.showAvatars", "显示消息头像", "showAvatars"),
        avatarRow("settings.avatarUser", "用户头像", "avatarUser"),
        avatarRow("settings.avatarAssistant", "AI 头像", "avatarAssistant"),
        el("div", { class: "sc-hint", text: t("settings.avatarHint", "社交模式默认显示头像；未上传时 AI 显示统一几何徽标（所有会话一致），用户显示图标。") }),
      ),
      section(
        t("settings.section.layout", "布局"),
        flowWidthRow(),
        switchRow("settings.compact", "紧凑模式", "compact"),
      ),
      section(
        t("settings.section.components", "消息组件"),
        switchRow("settings.showTimestamps", "显示时间戳", "showTimestamps"),
        switchRow("settings.showUsage", "显示 TOKENS 用量", "showUsage"),
        switchRow("settings.showReasoningDefault", "思考内容默认展开", "showReasoningDefault"),
      ),
    ),
    fileInput,
  );

  const overlay = el("div", {
    class: "overlay-root",
    role: "dialog",
    "aria-modal": "true",
    "aria-label": t("settings.title", "界面设置"),
    onclick: (event) => {
      if (event.target === overlay) close();
    },
  }, card);

  const onKeydown = (event) => {
    if (event.key === "Escape") close();
  };
  function close() {
    document.removeEventListener("keydown", onKeydown);
    for (const off of unsubscribers) off();
    overlay.remove();
  }
  document.addEventListener("keydown", onKeydown);
  document.body.appendChild(overlay);
}

/* ══ Toast（413/415/409 等即时提示；M3 ② / M4 ②） ══════ */

let toastRoot = null;

/**
 * @param {string} message
 * @param {"info"|"warning"|"error"|"success"} [kind]
 */
export function toast(message, kind = "info") {
  if (!toastRoot || !toastRoot.isConnected) {
    toastRoot = el("div", { id: "toast-root", "aria-live": "polite" });
    document.body.appendChild(toastRoot);
  }
  const item = el("div", { class: `toast is-${kind}`, role: "status", text: message });
  toastRoot.appendChild(item);
  window.setTimeout(() => {
    item.classList.add("is-leaving");
    window.setTimeout(() => item.remove(), 220);
  }, 4200);
  // 同时最多 4 条
  while (toastRoot.children.length > 4) {
    /** @type {HTMLElement} */ (toastRoot.firstChild)?.remove();
  }
}
