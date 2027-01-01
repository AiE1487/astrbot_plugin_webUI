/**
 * avatar.js — 全局统一头像构建器（侧栏会话卡 / 消息气泡 / 资料抽屉共用）。
 *
 * 设计约定：
 * - AI 在所有会话与资料卡里共用全局 avatarAssistant（未上传时统一几何徽标
 *   assistantMark），绝不按人格逐个换头像；用户使用全局 avatarUser（未上传用
 *   user 图标兜底）。
 * - 不接收尺寸/变体参数：尺寸只由外层容器 CSS（.msg-avatar-slot / .ci-avatar /
 *   .pd-avatar-block 下的 .msg-avatar）控制，保证三处 outerHTML 完全一致。
 */

import { el, icon } from "../icons.js";

/**
 * @param {"assistant"|"user"} kind
 * @param {Record<string, any>} [settings] store.state.uiSettings
 * @returns {HTMLElement} `.msg-avatar.is-assistant|.is-user` 节点
 */
export function buildAvatar(kind, settings = {}) {
  const isUser = kind === "user";
  const url = isUser ? settings?.avatarUser : settings?.avatarAssistant;
  const avatar = el("span", {
    class: `msg-avatar ${isUser ? "is-user" : "is-assistant"}`,
    "data-avatar-kind": isUser ? "user" : "assistant",
  });
  if (url) {
    avatar.appendChild(el("img", { src: String(url), alt: "" }));
    return avatar;
  }
  const fallback = el("span", {
    class: `msg-avatar-fallback ${isUser ? "is-user" : "is-assistant"}`,
  });
  fallback.appendChild(icon(isUser ? "user" : "assistantMark", { size: isUser ? 15 : 16 }));
  avatar.appendChild(fallback);
  return avatar;
}
