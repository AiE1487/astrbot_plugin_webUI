/**
 * profile.js — 右侧资料抽屉（PROFILE 资料 / FILES 会话附件双标签）。
 *
 * 数据纪律：只展示真实数据（人格名/ID/工具能力/会话标题/已加载消息数/置顶/
 * system_prompt_preview），不编造模型名或上下文窗口数字；附件列表汇总当前会话
 * 已加载消息携带的附件，点击复用 panels.openLightbox。
 *
 * 关闭路径：抽屉关闭按钮 / #profile-backdrop 点击（app.js 绑定）/ Esc 键。
 */

import { el, icon, hexPatternSvg } from "../icons.js";
import { buildAvatar } from "./avatar.js";
import { confirmDialog, copyText, formatSize, openLightbox, toast } from "./panels.js";

/**
 * @param {{
 *   root: HTMLElement,
 *   store: any,
 *   api: any,
 *   transport: any,
 *   t: (key: string, fallback?: string) => string,
 * }} deps
 */
export function createProfileDrawer({ root, store, api, transport, t }) {
  const canFetchOriginal = transport?.mode === "standalone";
  let activeTab = /** @type {"profile"|"files"} */ ("profile");
  /** @type {HTMLElement|null} */
  let profilePanelNode = null;
  /** @type {HTMLElement|null} */
  let filesPanelNode = null;
  let renderedOpen = false;

  root.classList.add("profile-drawer");
  root.setAttribute("aria-hidden", "true");

  /* ── 顶部双标签 + 关闭按钮 ───────────────────────────── */

  const tabProfile = el("button", {
    class: "pd-tab is-active",
    type: "button",
    role: "tab",
    "data-tab": "profile",
    "data-testid": "profile-tab-profile",
    "aria-selected": "true",
    onclick: () => switchTab("profile"),
  });
  const tabFiles = el("button", {
    class: "pd-tab",
    type: "button",
    role: "tab",
    "data-tab": "files",
    "data-testid": "profile-tab-files",
    "aria-selected": "false",
    onclick: () => switchTab("files"),
  });
  const closeBtn = el("button", {
    class: "pd-close",
    type: "button",
    "data-testid": "profile-drawer-close",
    "aria-label": t("dialog.close", "关闭"),
    title: t("dialog.close", "关闭"),
    onclick: () => store.setProfileOpen(false),
  }, icon("close", { size: 13 }));

  const tabs = el("div", { class: "pd-tabs", role: "tablist" },
    tabProfile,
    tabFiles,
    closeBtn,
  );
  const bodyHost = el("div", { class: "pd-body" });
  const inner = el("div", { class: "pd-inner" }, tabs, bodyHost);
  root.replaceChildren(inner);

  function applyTabState() {
    const isProfile = activeTab === "profile";
    tabProfile.classList.toggle("is-active", isProfile);
    tabFiles.classList.toggle("is-active", !isProfile);
    tabProfile.setAttribute("aria-selected", String(isProfile));
    tabFiles.setAttribute("aria-selected", String(!isProfile));
    if (profilePanelNode) {
      profilePanelNode.hidden = !isProfile;
      profilePanelNode.classList.toggle("is-active", isProfile);
    }
    if (filesPanelNode) {
      filesPanelNode.hidden = isProfile;
      filesPanelNode.classList.toggle("is-active", !isProfile);
    }
  }

  /** @param {"profile"|"files"} tab */
  function switchTab(tab) {
    activeTab = tab === "files" ? "files" : "profile";
    if (!profilePanelNode && !filesPanelNode) rebuild();
    else applyTabState();
  }

  /* ── 数据派生 ───────────────────────────────────────── */

  function currentContext() {
    const cid = store.state.currentCid ?? null;
    const convo = cid ? store.conversationOf(cid) : null;
    const personas = store.state.personas ?? [];
    const personaId = convo?.persona_id
      ?? personas.find((item) => item.is_default)?.id
      ?? personas[0]?.id
      ?? "";
    const persona = store.personaOf(personaId)
      ?? personas.find((item) => item.is_default)
      ?? personas[0]
      ?? null;
    return { cid, convo, personaId, persona };
  }

  /** @param {string|null} cid */
  function collectAttachments(cid) {
    const out = [];
    if (!cid) return out;
    const seen = new Set();
    for (const msg of store.viewMessages(cid)) {
      for (const meta of Array.isArray(msg?.attachments) ? msg.attachments : []) {
        if (!meta || typeof meta !== "object") continue;
        const key = String(meta.file_id ?? "");
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        out.push(meta);
      }
    }
    return out;
  }

  /* ── 资料面板（PROFILE） ─────────────────────────────── */

  function kvRow(keyText, valueNode) {
    const value = valueNode instanceof Node
      ? valueNode
      : el("span", { class: "pd-kv-v", text: String(valueNode) });
    return el("div", { class: "pd-kv-row" },
      el("span", { class: "pd-kv-k", text: keyText }),
      value,
    );
  }

  function buildProfilePanel() {
    const { cid, convo, personaId, persona } = currentContext();
    const settings = store.state.uiSettings ?? {};
    const personaName = persona?.name ?? t("profile.empty", "—");
    const preview = String(persona?.system_prompt_preview ?? "").trim();
    const messageCount = cid ? store.viewMessages(cid).length : 0;
    const pinnedCids = Array.isArray(settings.pinnedCids) ? settings.pinnedCids : [];
    const pinned = Boolean(cid) && pinnedCids.includes(cid);

    const avatarBlock = el("div", { class: "pd-avatar-block" },
      buildAvatar("assistant", settings),
      el("span", { class: "pd-avatar-tag", text: t("profile.avatarTag", "AVATAR") }),
    );

    const toolsValue = el("span", { class: "pd-kv-v" },
      persona?.has_tools
        ? el("span", { class: "badge is-tools", text: t("persona.badge.tools", "TOOLS") })
        : el("span", { class: "pd-kv-none", text: t("profile.kv.none", "—") }),
    );

    const pinState = el("span", {
      class: "pd-kv-pin-state",
      text: pinned ? t("profile.kv.pinOn", "已置顶") : t("profile.kv.pinOff", "未置顶"),
    });
    const pinSwitch = el("button", {
      class: "ui-switch",
      type: "button",
      role: "switch",
      "aria-checked": String(pinned),
      "aria-label": t("profile.kv.pin", "置顶"),
      disabled: !cid,
      onclick: () => {
        if (!cid) return;
        const next = store.togglePinned(cid);
        pinSwitch.setAttribute("aria-checked", String(next));
        pinState.textContent = next ? t("profile.kv.pinOn", "已置顶") : t("profile.kv.pinOff", "未置顶");
      },
    }, el("span", { class: "ui-switch-thumb" }));
    const pinValue = el("span", { class: "pd-kv-v pd-kv-pin" }, pinSwitch, pinState);

    const kv = el("div", { class: "pd-kv" },
      kvRow(t("profile.kv.persona", "当前人格"), personaName),
      kvRow(t("profile.kv.personaId", "人格 ID"), personaId || t("profile.kv.none", "—")),
      kvRow(t("profile.kv.tools", "工具能力"), toolsValue),
      kvRow(
        t("profile.kv.convoTitle", "当前会话"),
        convo ? (convo.title || t("convo.untitled", "新会话")) : t("profile.kv.none", "—"),
      ),
      kvRow(t("profile.kv.messageCount", "消息数"), String(messageCount)),
      kvRow(t("profile.kv.pin", "置顶"), pinValue),
    );

    const promptCard = el("div", { class: "pd-prompt-card" },
      el("div", { class: "pd-prompt-title", text: t("profile.promptSummary", "人格设定摘要") }),
      el("div", { class: "pd-prompt-body", text: preview || t("profile.empty", "—") }),
    );

    const newBtn = el("button", {
      class: "btn-primary",
      type: "button",
      "data-testid": "profile-new-convo",
      text: t("profile.action.newConvo", "新建会话"),
      onclick: async () => {
        const targetPersona = currentContext().convo?.persona_id
          ?? store.state.personas.find((item) => item.is_default)?.id
          ?? store.state.personas[0]?.id;
        if (!targetPersona) {
          toast(t("persona.empty", "宿主暂未配置人格"), "warning");
          return;
        }
        try {
          await store.createConversation(targetPersona);
          toast(t("toast.created", "会话已创建"), "success");
        } catch (error) {
          toast(error?.message || t("error.loadFailed", "加载失败"), "error");
        }
      },
    });

    const copyBtn = el("button", {
      class: "btn-secondary",
      type: "button",
      "data-testid": "profile-copy-transcript",
      text: t("profile.action.copyTranscript", "查看通讯记录副本"),
      onclick: async () => {
        const ctx = currentContext();
        const userLabel = String(store.state.userDisplayName ?? "").trim() || t("msg.roleUser", "USER");
        const aiLabel = ctx.persona?.name ?? t("msg.roleAssistant", "AI");
        const lines = (ctx.cid ? store.viewMessages(ctx.cid) : []).map((msg) => {
          const role = msg?.role === "user" ? userLabel : aiLabel;
          return `${role}: ${String(msg?.text ?? "")}`;
        });
        const ok = await copyText(lines.join("\n\n"));
        toast(ok ? t("profile.copied", "已复制通讯记录") : t("profile.copyFailed", "复制失败"), ok ? "success" : "error");
      },
    });

    const deleteBtn = el("button", {
      class: "btn-secondary is-danger",
      type: "button",
      "data-testid": "profile-delete-convo",
      text: t("profile.action.deleteConvo", "删除当前会话"),
      disabled: !cid,
      onclick: async () => {
        const ctx = currentContext();
        if (!ctx.cid) return;
        const title = ctx.convo?.title || t("convo.untitled", "新会话");
        let bodyText = t("dialog.deleteBody", "将删除「{title}」的权威历史、富历史与全部附件，且不可恢复。\n确认删除？")
          .replace("{title}", title);
        if (ctx.convo?.legacy) {
          bodyText = `${bodyText}\n${t("profile.legacyHint", "旧版会话为只读归档，不可继续对话")}`;
        }
        const confirmed = await confirmDialog({
          kicker: "DELETE",
          title: t("dialog.deleteTitle", "删除会话"),
          body: bodyText,
          confirmText: t("dialog.confirm", "确认删除"),
          cancelText: t("dialog.cancel", "取消"),
          danger: true,
        });
        if (!confirmed) return;
        try {
          await store.deleteConversation(ctx.cid);
          toast(t("toast.deleted", "会话已删除"), "success");
        } catch (error) {
          toast(error?.message || t("error.loadFailed", "加载失败"), "error");
        }
      },
    });

    const actions = el("div", { class: "pd-actions" }, newBtn, copyBtn, deleteBtn);
    const hex = el("div", { class: "pd-hex-pattern" }, hexPatternSvg());

    return el("section", { class: "pd-panel", "data-panel": "profile" },
      avatarBlock,
      el("div", { class: "pd-persona-name", text: personaName }),
      el("div", { class: "pd-persona-desc", text: preview || t("profile.empty", "—") }),
      kv,
      promptCard,
      actions,
      hex,
    );
  }

  /* ── 文件面板（FILES：当前会话已加载消息携带的附件） ── */

  function buildFileCard(meta) {
    const isImage = meta.kind === "image";
    let thumb;
    if (isImage && meta.preview) {
      const img = el("img", { src: meta.preview, alt: meta.name || "image" });
      img.addEventListener("error", () => {
        img.replaceWith(el("span", { class: "pd-file-icon" }, icon("image", { size: 18 })));
      }, { once: true });
      thumb = el("span", { class: "pd-file-thumb" }, img);
    } else {
      thumb = el("span", { class: "pd-file-icon" }, icon(isImage ? "image" : "fileText", { size: 18 }));
    }
    const parts = [String(meta.mime ?? ""), formatSize(Number(meta.size ?? 0))].filter(Boolean);
    return el("button", {
      class: "pd-file-card",
      type: "button",
      "data-file-id": String(meta.file_id ?? ""),
      onclick: () => openLightbox({ meta, api, t, canFetchOriginal }),
    },
      thumb,
      el("span", { class: "pd-file-info" },
        el("span", { class: "pd-file-name", text: String(meta.name || "file") }),
        el("span", { class: "pd-file-meta", text: parts.join(" · ") || t("profile.empty", "—") }),
      ),
    );
  }

  function buildFilesPanel() {
    const cid = store.state.currentCid ?? null;
    const attachments = collectAttachments(cid);
    const content = attachments.length === 0
      ? el("div", { class: "pd-files-empty", text: t("profile.filesEmpty", "当前会话暂无附件") })
      : el("div", { class: "pd-file-list" }, ...attachments.map((meta) => buildFileCard(meta)));
    return el("section", { class: "pd-panel", "data-panel": "files", hidden: activeTab !== "files" }, content);
  }

  /* ── 重建 / 开合 ────────────────────────────────────── */

  function rebuild() {
    profilePanelNode = buildProfilePanel();
    filesPanelNode = buildFilesPanel();
    bodyHost.replaceChildren(profilePanelNode, filesPanelNode);
    applyTabState();
    renderedOpen = true;
  }

  function syncOpen() {
    const open = Boolean(store.state.profileOpen);
    root.setAttribute("aria-hidden", open ? "false" : "true");
    root.classList.toggle("is-open", open);
    if (open) {
      rebuild();
    } else {
      renderedOpen = false;
    }
  }

  /**
   * 显式设置开合（供 app 初始化/外部调用；等价于同步 store.state.profileOpen 的可视态）。
   * @param {boolean} open
   */
  function setOpen(open) {
    const next = Boolean(open);
    root.setAttribute("aria-hidden", next ? "false" : "true");
    root.classList.toggle("is-open", next);
    if (next && !renderedOpen) rebuild();
    if (!next) renderedOpen = false;
  }

  /* ── Esc 关闭（仅抽屉打开时响应；单次绑定） ─────────── */

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !store.state.profileOpen) return;
    // 其它页内弹窗（确认框/灯箱/设置/档案选择）打开时由它们自己处理 Esc
    if (document.querySelector(".overlay-root")) return;
    store.setProfileOpen(false);
  });

  /* ── 通知入口 ───────────────────────────────────────── */

  /** @param {Set<string>} topics */
  function onStoreChange(topics) {
    if (topics.has("chrome")) {
      syncOpen();
      return;
    }
    if (store.state.profileOpen && (
      topics.has("ui") || topics.has("messages") || topics.has("personas")
      || topics.has("conversations") || topics.has("inbox")
    )) {
      rebuild();
    }
  }

  function renderTexts() {
    tabProfile.textContent = t("profile.tabProfile", "资料 PROFILE");
    tabFiles.textContent = t("profile.tabFiles", "文件 FILES");
    const closeLabel = t("dialog.close", "关闭");
    closeBtn.setAttribute("aria-label", closeLabel);
    closeBtn.setAttribute("title", closeLabel);
    if (store.state.profileOpen) rebuild();
  }

  renderTexts();
  syncOpen();

  return { onStoreChange, renderTexts, setOpen };
}
