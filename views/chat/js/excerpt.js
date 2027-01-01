/**
 * excerpt.js — 会话摘要纯文本化（剥离 Markdown / LaTeX 标记后折叠为单行）。
 *
 * 供侧栏会话卡摘要、档案选择弹窗预览与本地回退摘要共用；纯函数、无 DOM/宿主依赖。
 */

const DOLLAR_PLACEHOLDER = "@@DOLLAR@@";

/**
 * 把常见 LaTeX 片段转成可读纯文本（\frac{a}{b}→a/b、\sqrt{a}→sqrt(a)、去花括号与命令反斜杠）。
 * @param {string} src
 * @returns {string}
 */
function simplifyMath(src) {
  return String(src)
    .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, "$1/$2")
    .replace(/\\sqrt\s*\{([^{}]*)\}/g, "sqrt($1)")
    .replace(/\\(?:left|right)\b/g, "")
    .replace(/\\([a-zA-Z]+)/g, "$1")
    .replace(/[{}]/g, "");
}

/**
 * 把任意正文清洗为单行可读摘要。
 * @param {any} text 原始文本
 * @param {number} [limit=80] 最大字符数
 * @returns {string}
 */
export function plainExcerpt(text, limit = 80) {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 80;
  let s = String(text ?? "");
  if (!s) return "";
  s = s.replace(/```[a-zA-Z0-9_-]*\n?/g, "")
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, m) => simplifyMath(m))
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, m) => simplifyMath(m))
    .replace(/\$\$([\s\S]*?)\$\$/g, (_, m) => simplifyMath(m));
  s = simplifyMath(s);
  // 保护 $5 这类价格数字，再去掉成对公式符号剩余的 $（用占位符避免空格被误替换）
  s = s.replace(/\$(?=\d)/g, DOLLAR_PLACEHOLDER).replace(/\$/g, "").split(DOLLAR_PLACEHOLDER).join("$");
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]{0,3}>[ \t]?/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/`+/g, "");
  return s.replace(/\s+/g, " ").trim().slice(0, max);
}
