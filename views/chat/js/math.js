/**
 * math.js — LaTeX 公式解析与渲染（本地 KaTeX，纯 ESM 无构建）。
 *
 * 分层与边界约定：
 * - 模块顶层不触碰 window / document / katex：纯解析函数（extractMathSpans /
 *   normalizeInlineText / matchMathToken）可在 Node 中直接 import 做单测；
 *   renderMathNode 只在调用时惰性读取 globalThis.document 与 globalThis.katex。
 * - 代码屏蔽边界：extractMathSpans 只做「数学定界符」切分、不感知代码；
 *   围栏代码块由 markdown.js 块级循环先截获，行内代码由 markdown.js 在
 *   renderInline 里与公式 token 按「最早出现者优先、同位置代码优先」竞争，
 *   因此代码中的 $ / \( / \[ / \begin{ 永远不会进入公式解析。
 * - 安全：KaTeX 以 trust:false + maxExpand/maxSize 上限渲染；tex 长度有上限；
 *   任何失败一律降级为 textContent 纯文本（.math-fallback），绝不拼 innerHTML。
 *
 * 支持的定界符：
 *   块级：$$...$$、\[...\]、裸数学环境 \begin{env}...\end{env}
 *   行内：$...$（Pandoc/GitHub 防货币规则）、\(...\)
 *   转义：\$ 不开启/闭合公式；定界符前连续反斜杠个数为奇数时视为转义。
 */

/** 裸数学环境名（不带 $$ 也识别为块级公式） */
export const MATH_ENVS = Object.freeze([
  "align", "align*", "aligned", "alignat", "alignat*", "alignedat",
  "equation", "equation*", "gather", "gather*", "multline", "multline*",
  "cases", "dcases", "matrix", "pmatrix", "bmatrix", "Bmatrix",
  "vmatrix", "Vmatrix", "array", "smallmatrix", "split", "subarray",
]);

const MATH_ENV_SET = new Set(MATH_ENVS);

/** 单条 tex 长度上限（超长直接降级，防病态公式卡死页面） */
const MAX_TEX_LENGTH = 20000;
/** 成功渲染 DOM 的 LRU 缓存上限 */
const MATH_CACHE_LIMIT = 200;
/** 降级节点默认 title 提示 */
const DEFAULT_ERROR_HINT = "LaTeX parse error";

/** @type {Map<string, HTMLElement>} 已成功渲染外层节点缓存（LRU） */
const mathCache = new Map();

/* ── 纯解析 ───────────────────────────────────────────── */

/**
 * 定界符前连续反斜杠个数是否为奇数（奇数为转义）。
 * @param {string} src
 * @param {number} index
 * @returns {boolean}
 */
function isEscaped(src, index) {
  let n = 0;
  for (let k = index - 1; k >= 0 && src[k] === "\\"; k -= 1) n += 1;
  return n % 2 === 1;
}

/**
 * 查找 $$ 闭合位置（跳过被转义的 $$）。
 * @param {string} text
 * @param {number} from
 * @returns {number} 闭合起始下标；未找到返回 -1
 */
function findCloseDollarDollar(text, from) {
  for (let j = from; j <= text.length - 2; j += 1) {
    if (text[j] === "$" && text[j + 1] === "$" && !isEscaped(text, j)) return j;
  }
  return -1;
}

/**
 * 查找 \[ / \( 的对应闭合（\] / \)），跳过被转义的闭合。
 * @param {string} text
 * @param {number} from
 * @param {string} close 形如 "\\]" 或 "\\)"
 * @returns {number}
 */
function findCloseDelim(text, from, close) {
  const second = close[1];
  for (let j = from; j <= text.length - 2; j += 1) {
    if (text[j] === "\\" && text[j + 1] === second && !isEscaped(text, j)) return j;
  }
  return -1;
}

/**
 * 匹配裸数学环境 \begin{env}...\end{env}（同名嵌套按深度计数配对）。
 * @param {string} text
 * @param {number} start \begin 起始下标
 * @returns {{end: number, tex: string}|null}
 */
function matchBareEnvironment(text, start) {
  const head = /^\\begin\s*\{\s*([A-Za-z]+\*?)\s*\}/.exec(text.slice(start));
  if (!head) return null;
  const env = head[1];
  if (!MATH_ENV_SET.has(env)) return null;
  const tokenRe = /\\(begin|end)\s*\{\s*([A-Za-z]+\*?)\s*\}/g;
  tokenRe.lastIndex = start + head[0].length;
  let depth = 1;
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m[2] !== env || isEscaped(text, m.index)) continue;
    if (m[1] === "begin") {
      depth += 1;
    } else {
      depth -= 1;
      if (depth === 0) return { end: tokenRe.lastIndex, tex: text.slice(start, tokenRe.lastIndex) };
    }
  }
  return null;
}

/**
 * 尝试在 text 的 index 处识别数学定界符。
 * @param {string} text
 * @param {number} index
 * @returns {{type: "math", display: boolean, tex: string, end: number}
 *   | {type: "literal", end: number} | null}
 *   math：已闭合公式（tex 已去除外层定界符并 trim，内部原样保留）；
 *   literal：定界符前缀但未闭合/空内容，调用方应把 [index, end) 原样当文本并跳过；
 *   null：此处不是数学定界符。
 */
export function matchMathToken(text, index) {
  const src = String(text ?? "");
  const i = Number(index) | 0;
  if (i < 0 || i >= src.length) return null;
  const ch = src[i];

  // 块级 $$...$$
  if (ch === "$" && src[i + 1] === "$") {
    if (isEscaped(src, i)) return { type: "literal", end: i + 1 };
    const close = findCloseDollarDollar(src, i + 2);
    if (close < 0) return { type: "literal", end: i + 2 };
    const tex = src.slice(i + 2, close).trim();
    if (!tex) return { type: "literal", end: i + 2 };
    return { type: "math", display: true, tex, end: close + 2 };
  }

  // 反斜杠定界符：\[ / \( / \begin{env}
  if (ch === "\\") {
    if (isEscaped(src, i)) return null;
    if (src[i + 1] === "[") {
      const close = findCloseDelim(src, i + 2, "\\]");
      if (close < 0) return { type: "literal", end: i + 2 };
      const tex = src.slice(i + 2, close).trim();
      if (!tex) return { type: "literal", end: i + 2 };
      return { type: "math", display: true, tex, end: close + 2 };
    }
    if (src[i + 1] === "(") {
      const close = findCloseDelim(src, i + 2, "\\)");
      if (close < 0) return { type: "literal", end: i + 2 };
      const tex = src.slice(i + 2, close).trim();
      if (!tex) return { type: "literal", end: i + 2 };
      return { type: "math", display: false, tex, end: close + 2 };
    }
    if (src.startsWith("\\begin", i)) {
      const env = matchBareEnvironment(src, i);
      if (env) return { type: "math", display: true, tex: env.tex.trim(), end: env.end };
      const head = /^\\begin\s*\{\s*[A-Za-z]+\*?\s*\}/.exec(src.slice(i));
      if (head) return { type: "literal", end: i + head[0].length };
      return null;
    }
    return null;
  }

  // 行内 $...$（Pandoc/GitHub 规则防货币误判）
  if (ch === "$") {
    if (isEscaped(src, i)) return { type: "literal", end: i + 1 };
    const next = src[i + 1];
    if (next === undefined || /\s/.test(next)) return null;
    for (let j = i + 1; j < src.length; j += 1) {
      if (src[j] === "\\") {
        j += 1; // 跳过转义字符（如 \$ 不闭合）
        continue;
      }
      if (src[j] !== "$") continue;
      if (j <= i + 1) return null; // 空内容
      if (/\s/.test(src[j - 1])) continue; // 闭 $ 前不能是空白
      const after = src[j + 1];
      if (after !== undefined && after >= "0" && after <= "9") continue; // 闭 $ 后不能紧跟数字
      const tex = src.slice(i + 1, j).trim();
      if (!tex) continue;
      return { type: "math", display: false, tex, end: j + 1 };
    }
    return { type: "literal", end: i + 1 };
  }
  return null;
}

/**
 * 把输入字符串切成有序片段：普通文本 / 行内公式 / 块级公式。
 * 不感知代码（代码屏蔽由 markdown.js 分层处理，见模块头注释）。
 * @param {string} text
 * @returns {Array<{type: "text", text: string}
 *   | {type: "math", display: boolean, tex: string}>}
 */
export function extractMathSpans(text) {
  const src = String(text ?? "");
  /** @type {Array<{type: "text", text: string}|{type: "math", display: boolean, tex: string}>} */
  const out = [];
  let buf = "";
  let i = 0;
  while (i < src.length) {
    const token = matchMathToken(src, i);
    if (token && token.type === "math") {
      if (buf) {
        out.push({ type: "text", text: buf });
        buf = "";
      }
      out.push({ type: "math", display: token.display, tex: token.tex });
      i = token.end;
      continue;
    }
    if (token && token.type === "literal") {
      buf += src.slice(i, token.end);
      i = token.end;
      continue;
    }
    buf += src[i];
    i += 1;
  }
  if (buf) out.push({ type: "text", text: buf });
  return out;
}

/**
 * 普通文本片段中的转义还原：奇数个反斜杠后的 \$ 还原为字面 $。
 * （仅在非代码、非公式的普通文本段调用；代码与公式 tex 原样保留）
 * @param {string} text
 * @returns {string}
 */
export function normalizeInlineText(text) {
  const src = String(text ?? "");
  let out = "";
  let i = 0;
  while (i < src.length) {
    if (src[i] === "\\") {
      let n = 1;
      while (src[i + n] === "\\") n += 1;
      if (src[i + n] === "$" && n % 2 === 1) {
        out += "\\".repeat(n - 1) + "$";
        i += n + 1;
        continue;
      }
      out += "\\".repeat(n);
      i += n;
      continue;
    }
    out += src[i];
    i += 1;
  }
  return out;
}

/* ── 渲染 ─────────────────────────────────────────────── */

/** 清空公式 DOM 缓存（测试与异常恢复用） */
export function clearMathCache() {
  try {
    mathCache.clear();
  } catch {
    /* 忽略 */
  }
}

/**
 * LRU 读取：命中后移到队尾。
 * @param {string} key
 * @returns {HTMLElement|null}
 */
function cacheGet(key) {
  const hit = mathCache.get(key);
  if (!hit) return null;
  mathCache.delete(key);
  mathCache.set(key, hit);
  return hit;
}

/**
 * LRU 写入：超出上限淘汰最久未用项。
 * @param {string} key
 * @param {HTMLElement} node
 */
function cacheSet(key, node) {
  mathCache.delete(key);
  mathCache.set(key, node);
  while (mathCache.size > MATH_CACHE_LIMIT) {
    const oldest = mathCache.keys().next().value;
    if (oldest === undefined) break;
    mathCache.delete(oldest);
  }
}

/**
 * 构造安全降级节点（只用 textContent 放原始 TeX）。
 * @param {Document} doc
 * @param {boolean} display
 * @param {string} tex
 * @param {string} hint
 * @param {boolean} isError
 * @returns {HTMLElement}
 */
function buildFallback(doc, display, tex, hint, isError) {
  const outer = doc.createElement(display ? "div" : "span");
  outer.className = `${display ? "math-block" : "math-inline"} math-fallback${isError ? " is-error" : ""}`;
  if (hint) outer.setAttribute("title", hint);
  outer.textContent = tex;
  return outer;
}

/**
 * 渲染单个公式节点（行内 span.math-inline / 块级 div.math-block）。
 * 有界 LRU 缓存成功渲染的 DOM（返回 cloneNode 副本）；任何失败返回
 * .math-fallback 纯文本节点（解析失败另加 .is-error）。
 * @param {string} tex LaTeX 源码
 * @param {boolean} display 是否块级
 * @param {{document?: Document, errorHint?: string}} [options]
 *   document：测试可注入；缺省用 globalThis.document。
 *   errorHint：降级节点 title 提示，缺省 "LaTeX parse error"。
 * @returns {HTMLElement}
 */
export function renderMathNode(tex, display, options = {}) {
  const isDisplay = Boolean(display);
  const raw = String(tex ?? "");
  const doc = options.document || globalThis.document;
  if (!doc || typeof doc.createElement !== "function") {
    throw new Error("renderMathNode requires a document");
  }
  const hint = options.errorHint !== undefined ? String(options.errorHint) : DEFAULT_ERROR_HINT;
  const key = `${isDisplay ? "D" : "I"}\u0000${raw}`;

  // 1) 缓存命中：LRU 移位后返回克隆，避免流式重渲染重复跑 TeX 解析
  try {
    const cached = cacheGet(key);
    if (cached) {
      const copy = typeof cached.cloneNode === "function" ? cached.cloneNode(true) : null;
      if (copy) return copy;
      mathCache.delete(key);
    }
  } catch {
    /* 缓存异常不阻塞正常渲染 */
  }

  // 2) 超长输入或 KaTeX 未加载：降级为纯文本
  if (raw.length > MAX_TEX_LENGTH) return buildFallback(doc, isDisplay, raw, hint, true);
  const katex = globalThis.katex;
  if (!katex || typeof katex.render !== "function") {
    return buildFallback(doc, isDisplay, raw, hint, false);
  }

  // 3) KaTeX 渲染：throwOnError + try/catch 统一走 fallback；trust:false 防信任命令
  try {
    const outer = doc.createElement(isDisplay ? "div" : "span");
    outer.className = isDisplay ? "math-block" : "math-inline";
    const inner = doc.createElement(isDisplay ? "div" : "span");
    inner.className = "math-inner";
    katex.render(raw, inner, {
      displayMode: isDisplay,
      throwOnError: true,
      trust: false,
      strict: "warn",
      maxSize: 50,
      maxExpand: 1000,
    });
    outer.appendChild(inner);
    try {
      cacheSet(key, outer);
    } catch {
      /* 缓存写入失败不影响本次返回 */
    }
    return outer;
  } catch {
    return buildFallback(doc, isDisplay, raw, hint, true);
  }
}
