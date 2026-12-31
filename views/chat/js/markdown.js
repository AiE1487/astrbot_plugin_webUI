/**
 * markdown.js — 轻量 Markdown 渲染器（LLM 回复与用户输入；W1 + 公式支持）。
 *
 * 安全约定（与 icons.js 同一铁律）：
 * - 全程 DOM 构建（createElement / createTextNode / setAttribute），
 *   禁止 innerHTML —— 模型/用户内容永不进入 HTML 字符串。
 * - 链接与图片 URL 过协议白名单（http/https/data:image/mailto），
 *   其余一律降级为纯文本；a 带 rel="noopener noreferrer"。
 * - 公式由 math.js 的 renderMathNode 渲染（KaTeX trust:false，失败降级纯文本）。
 *
 * 支持范围（聊天场景够用）：
 *   块级：标题 #~######、段落（单换行→<br>）、围栏代码块 ```lang / ~~~lang、引用 >、
 *         无序/有序列表（一层嵌套）、表格 |a|b|、分隔线 ---、
 *         块级公式 $$...$$ / \[...\] / 裸数学环境 \begin{env}...\end{env}
 *   行内：`code` / ``code``、行内公式 $...$ / \(...\)、**粗体**、__粗体__、
 *         *斜体*、_斜体_、~~删除线~~、[文本](url)、![图](url)、
 *         裸链接自动识别、<ref>index</ref> 引用徽章
 *
 * 公式优先级：行内扫描中「行内代码 ≥ 公式 > 强调/链接规则」作为原子 token
 * 与旧规则按最早出现者竞争；强调/链接显示文字递归复用同一 renderInline，
 * 因此 **$E=mc^2$** 等嵌套公式同样渲染，而 $a*b*c$ 内的 * 不会被斜体吃掉。
 *
 * 引用徽章（C1）：宿主启用 web_search_* 工具时主代理注入官方引用格式
 * `<ref>index</ref>`（astr_main_agent.py WEB_SEARCH_CITATION_PROMPT），index
 * 为工具结果 results[].index（"<uuid>.<序号>"）。调用方经 options.refs 传入
 * index→{url,title,snippet} 映射（refs.js 从 tools[].result 提取）时，标签渲染
 * 为来源徽章（有 url 则可点击 + 悬浮标题；解析不到对应来源降级为灰色静态徽章）；
 * 未传 refs 的渲染（用户消息）保持原文字面输出。
 *
 * 性能：流式 patch 每次整段重渲染（聊天消息量级 O(n) 可接受），
 *       调用方（message.js）用 rAF 合帧，避免每 delta 重排。
 */

import { matchMathToken, normalizeInlineText, renderMathNode } from "./math.js";

const SAFE_URL_RE = /^(https?:\/\/|data:image\/|mailto:)/i;

/** 宿主官方搜索引用标签：<ref>index</ref>（index 形如 "<uuid>.<序号>"） */
const REF_RULE_RE = /<ref>([^<>\n]+)<\/ref>/;

/** @param {string} url 协议白名单校验，不通过返回 ""（调用方降级为纯文本） */
export function safeUrl(url) {
  const value = String(url ?? "").trim();
  return SAFE_URL_RE.test(value) ? value : "";
}

/**
 * 渲染上下文。
 * @typedef {{
 *   refs: Map<string, {url?: string, title?: string, snippet?: string}>|null,
 *   missingHint: string,
 *   mathErrorHint: string|undefined,
 * }} RenderCtx
 */

/**
 * 行内公式后紧跟的中文收尾标点（避头尾：标点不得被折到下一行行首）。
 * 行内公式（KaTeX inline-block 原子）与收尾标点之间会被浏览器视为可断行点，
 * 因此把「公式 + 连续收尾标点」包进 .md-math-glue（inline-block 原子整体换行），
 * 实测单独插 U+2060 不能阻止浏览器在原子内联块后断行。
 */
const CLOSING_PUNCT_RUN_RE = /^[，。、；：！？）】》」』…]+/;

/* ── 行内解析 ─────────────────────────────────────────── */

/**
 * 行内强调/链接规则（按优先级排列；同位置命中取先者，保证 ** 优先于 *）。
 * 代码与公式在 INLINE_RULES 之外由 token 竞争（见 findEarliestInlineToken）。
 * @type {Array<{type: string, re: RegExp}>}
 */
const INLINE_RULES = [
  { type: "ref", re: REF_RULE_RE },
  { type: "image", re: /!\[([^\]]*)\]\(([^)\s]+)\)/ },
  { type: "link", re: /\[([^\]]+)\]\(([^)\s]+)\)/ },
  { type: "bold", re: /\*\*([^*]+)\*\*/ },
  { type: "boldU", re: /__([^_]+)__/ },
  { type: "italic", re: /\*([^*\s][^*]*?)\*/ },
  { type: "italicU", re: /(?<![\w_])_([^_\s][^_]*?)_(?![\w_])/ },
  { type: "strike", re: /~~([^~]+)~~/ },
  { type: "autolink", re: /https?:\/\/[^\s<>()[\]{}"'`]+/ },
];

/**
 * 行内代码 span 匹配（`x` 或 `` `a` $b$ ``；内容非空、不跨行）。
 * 双反引号只被等长的反引号串闭合，不会误拆成两个单反引号空串。
 * @param {string} text
 * @param {number} i
 * @returns {{end: number, text: string}|null}
 */
function matchCodeSpanAt(text, i) {
  if (text[i] !== "`") return null;
  let n = 1;
  while (text[i + n] === "`") n += 1;
  const contentStart = i + n;
  let j = contentStart;
  while (j < text.length && text[j] !== "\n") {
    if (text[j] === "`") {
      let m = 1;
      while (text[j + m] === "`") m += 1;
      if (m === n) {
        if (j === contentStart) return null; // 空内容不视作代码（对齐旧行为）
        return { end: j + m, text: text.slice(contentStart, j) };
      }
      j += m;
      continue;
    }
    j += 1;
  }
  return null;
}

/**
 * 找出 text 中最早出现的行内代码 / 数学 token（代码同位置优先）。
 * @param {string} text
 * @returns {{type: "code", index: number, end: number, text: string}
 *   | {type: "math", index: number, end: number, display: boolean, tex: string}
 *   | null}
 */
function findEarliestInlineToken(text) {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "`") {
      const code = matchCodeSpanAt(text, i);
      if (code) return { type: "code", index: i, end: code.end, text: code.text };
      continue;
    }
    const token = matchMathToken(text, i);
    if (!token) continue;
    if (token.type === "math") {
      return { type: "math", index: i, end: token.end, display: token.display, tex: token.tex };
    }
    i = token.end - 1; // 未闭合定界符按字面文本跳过，避免二次误判
  }
  return null;
}

/**
 * 引用徽章（C1）：index 在 refs 映射中 → 来源徽章（悬浮标题，有合法 url 则
 * 可点击新开来源页）；解析不到 → 灰色静态徽章（悬浮 missingHint）。徽章文案
 * 取 index 末段序号（"34b2.1" → "1"，对齐脚注引用习惯），无点分则用全量。
 * @param {string} rawIndex <ref> 标签捕获（未 trim）
 * @param {RenderCtx} ctx
 * @returns {Node} 解析失败（或未启用 refs）时返回原文文本节点（字面透出）
 */
function buildRefBadge(rawIndex, ctx) {
  const index = String(rawIndex ?? "").trim();
  if (!ctx || !ctx.refs || !index) return document.createTextNode(`<ref>${rawIndex}</ref>`);
  const meta = ctx.refs.get(index);
  const tailDot = index.lastIndexOf(".");
  const label = tailDot >= 0 && tailDot + 1 < index.length ? index.slice(tailDot + 1) : index;
  const hint = meta?.title ? String(meta.title) : meta?.url ? String(meta.url) : "";
  const badge = meta && safeUrl(meta.url ?? "")
    ? document.createElement("a")
    : document.createElement("span");
  badge.className = `md-ref${meta ? "" : " is-missing"}`;
  badge.setAttribute("data-ref", index);
  if (badge.tagName === "A") {
    badge.href = safeUrl(meta.url);
    badge.target = "_blank";
    badge.rel = "noopener noreferrer";
  }
  // 悬浮文案：有来源用标题/链接；静态徽章（未解析或 URL 不合规）用 missingHint
  if (hint || (badge.tagName === "SPAN" && ctx.missingHint)) {
    badge.title = hint || ctx.missingHint;
  }
  badge.textContent = label;
  return badge;
}

/**
 * 普通文本节点输出（\$ → 字面 $）。
 * @param {DocumentFragment} frag
 * @param {string} text
 */
function appendPlainText(frag, text) {
  if (!text) return;
  frag.appendChild(document.createTextNode(normalizeInlineText(text)));
}

/** @param {RenderCtx} ctx @returns {{errorHint?: string}} */
function mathOpts(ctx) {
  return ctx && ctx.mathErrorHint !== undefined ? { errorHint: ctx.mathErrorHint } : {};
}

/**
 * 行内渲染：在「代码/公式 token」与强调/链接规则中取最早命中，递归还原前后文。
 * @param {string} text
 * @param {RenderCtx} ctx
 * @returns {DocumentFragment}
 */
function renderInline(text, ctx) {
  const frag = document.createDocumentFragment();
  let rest = String(text ?? "");
  for (;;) {
    const inlineToken = findEarliestInlineToken(rest);
    /** @type {{index: number, token?: any, rule?: any, match?: RegExpExecArray}|null} */
    let best = inlineToken ? { index: inlineToken.index, token: inlineToken } : null;
    for (const rule of INLINE_RULES) {
      const match = rule.re.exec(rest);
      if (match && match[0].length > 0 && (best === null || match.index < best.index)) {
        best = { index: match.index, token: null, rule, match };
      }
    }
    if (!best) {
      appendPlainText(frag, rest);
      return frag;
    }
    if (best.index > 0) appendPlainText(frag, rest.slice(0, best.index));
    if (best.token) {
      const token = best.token;
      if (token.type === "code") {
        const code = document.createElement("code");
        code.className = "md-code-inline";
        code.textContent = token.text;
        frag.appendChild(code);
        rest = rest.slice(token.end);
      } else {
        const mathNode = renderMathNode(token.tex, token.display, mathOpts(ctx));
        rest = rest.slice(token.end);
        const punct = token.display ? null : CLOSING_PUNCT_RUN_RE.exec(rest);
        if (punct) {
          // 行内公式 + 收尾标点粘合成不可拆分整体（避头尾），标点不再落到行首
          const glue = document.createElement("span");
          glue.className = "md-math-glue";
          glue.appendChild(mathNode);
          glue.appendChild(document.createTextNode(punct[0]));
          frag.appendChild(glue);
          rest = rest.slice(punct[0].length);
        } else {
          frag.appendChild(mathNode);
        }
      }
      continue;
    }
    const g = /** @type {RegExpExecArray} */ (best.match);
    const tail = rest.slice(best.index + g[0].length);
    switch (best.rule.type) {
      case "ref": {
        frag.appendChild(buildRefBadge(g[1], ctx));
        break;
      }
      case "image": {
        const url = safeUrl(g[2]);
        if (url) {
          const img = document.createElement("img");
          img.className = "md-img";
          img.src = url;
          img.alt = g[1] || "";
          img.loading = "lazy";
          img.setAttribute("referrerpolicy", "no-referrer");
          frag.appendChild(img);
        } else if (g[1]) {
          appendPlainText(frag, g[1]);
        }
        break;
      }
      case "link": {
        const url = safeUrl(g[2]);
        if (url) {
          const a = document.createElement("a");
          a.className = "md-link";
          a.href = url;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.appendChild(renderInline(g[1], ctx));
          frag.appendChild(a);
        } else {
          frag.appendChild(renderInline(g[1], ctx));
        }
        break;
      }
      case "bold":
      case "boldU": {
        const strong = document.createElement("strong");
        strong.appendChild(renderInline(g[1], ctx));
        frag.appendChild(strong);
        break;
      }
      case "italic":
      case "italicU": {
        const em = document.createElement("em");
        em.appendChild(renderInline(g[1], ctx));
        frag.appendChild(em);
        break;
      }
      case "strike": {
        const del = document.createElement("del");
        del.className = "md-strike";
        del.appendChild(renderInline(g[1], ctx));
        frag.appendChild(del);
        break;
      }
      case "autolink": {
        // 剥掉尾部标点（句号/逗号等属于句子）；() 只在不成对时剥
        let url = g[0];
        let punct = "";
        while (/[.,;:!?]$/.test(url) || (url.endsWith(")") && !url.includes("("))) {
          punct = url.slice(-1) + punct;
          url = url.slice(0, -1);
        }
        const a = document.createElement("a");
        a.className = "md-link";
        a.href = safeUrl(url);
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = url;
        frag.appendChild(a);
        if (punct) frag.appendChild(document.createTextNode(punct));
        break;
      }
      default:
        appendPlainText(frag, g[0]);
    }
    rest = tail;
  }
}

/* ── 块级解析 ─────────────────────────────────────────── */

const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^\s*(#{1,6})\s+(.*)$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE_RE = /^\s*>/;
const LIST_ITEM_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP_CELL_RE = /^:?-{3,}:?$/;
/** 块级公式开定界符位于行首（允许前导空白） */
const BLOCK_MATH_START_RE = /^\s*(?:\$\$|\\\[|\\begin\s*\{)/;

/**
 * 匹配围栏代码块开围栏（``` 或 ~~~；反引号围栏 info 不允许再含反引号）。
 * @param {string} line
 * @returns {{char: string, length: number, lang: string}|null}
 */
function matchFenceOpen(line) {
  const m = FENCE_OPEN_RE.exec(String(line ?? ""));
  if (!m) return null;
  const marker = m[2];
  const info = m[3];
  if (marker[0] === "`" && info.includes("`")) return null;
  return { char: marker[0], length: marker.length, lang: info.trim() };
}

/**
 * 是否为指定围栏的闭合行（前导空白 + 同字符连续 >= 开围栏长度 + 仅空白）。
 * @param {string} line
 * @param {string} char
 * @param {number} length
 * @returns {boolean}
 */
function isFenceClose(line, char, length) {
  const m = /^\s*(`+|~+)\s*$/.exec(line);
  return Boolean(m && m[1][0] === char && m[1].length >= length);
}

/** 行首（允许空白）是否以块级公式定界符开始 */
function startsBlockMath(line) {
  return BLOCK_MATH_START_RE.test(String(line ?? ""));
}

/**
 * 切分表格行：只在「公式/行内代码之外且未被转义」的 | 处切分。
 * 支持 `$|x|$`、`\left| x \right|`、`\begin{array}{|c|c|}`、`\|`。
 * `\|` 视为转义管道，输出时反转义为字面 `|`。
 * @param {string} row
 * @returns {string[]}
 */
export function splitTableRow(row) {
  const src = String(row ?? "").trim();
  /** @type {string[]} */
  const cells = [];
  let buf = "";
  const flush = () => {
    cells.push(buf.trim());
    buf = "";
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "|") {
      flush();
      i += 1;
      continue;
    }
    if (ch === "`") {
      const code = matchCodeSpanAt(src, i);
      if (code) {
        buf += src.slice(i, code.end);
        i = code.end;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }
    const token = matchMathToken(src, i);
    if (token) {
      // 闭合公式整体跳过；未闭合定界符（literal）也原样保留，不参与切分
      buf += src.slice(i, token.end);
      i = token.end;
      continue;
    }
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === "|") {
        buf += "|"; // \| → 字面 |
        i += 2;
        continue;
      }
      buf += next !== undefined ? ch + next : ch;
      i += next !== undefined ? 2 : 1;
      continue;
    }
    buf += ch;
    i += 1;
  }
  flush();
  // 去掉行首/行尾外层管道产生的空单元
  if (src.startsWith("|") && cells.length > 0 && cells[0] === "") cells.shift();
  if (src.endsWith("|") && cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
  return cells;
}

/** 表格分隔行：每格形如 :---: 的短横线，且含管道符（纯公式行不算） */
function isTableSeparator(line) {
  if (!line.includes("|") || startsBlockMath(line)) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => TABLE_SEP_CELL_RE.test(cell));
}

/** 当前行 + 下一行是否构成表格头（不被纯公式行误判） */
function isTableStart(line, nextLine) {
  if (!line.trim() || startsBlockMath(line)) return false;
  if (!line.includes("|")) return false;
  if (!nextLine || !isTableSeparator(nextLine)) return false;
  return splitTableRow(line).length > 0;
}

/** 表格数据行：含 | 且不是其它块级起始（避免吞掉后续公式块/代码块） */
function isTableBodyRow(line) {
  if (!line.trim() || !line.includes("|")) return false;
  return !(
    matchFenceOpen(line)
    || startsBlockMath(line)
    || HEADING_RE.test(line)
    || HR_RE.test(line)
    || QUOTE_RE.test(line)
    || LIST_ITEM_RE.test(line)
  );
}

/**
 * 从 lines[start] 起尝试消费一个块级公式块（开定界符位于行首）。
 * 跨行整体识别，内部空行、---、#、| 等均不参与块级语法判定。
 * @param {string[]} lines
 * @param {number} start
 * @returns {{tex: string, next: number, trailing: string}|null}
 */
function consumeBlockMath(lines, start) {
  const first = lines[start];
  if (!startsBlockMath(first)) return null;
  const lead = /^\s*/.exec(first);
  const offset = lead ? lead[0].length : 0;
  let joined = first;
  /** @type {number[]} 每行结束偏移（不含换行符） */
  const lineEnds = [joined.length];
  for (let k = start + 1; k < lines.length; k += 1) {
    joined += `\n${lines[k]}`;
    lineEnds.push(joined.length);
  }
  const token = matchMathToken(joined, offset);
  if (!token || token.type !== "math" || !token.display || !token.tex) return null;
  const endLineIndex = lineEnds.findIndex((end) => token.end <= end);
  if (endLineIndex < 0) return null;
  const trailing = joined.slice(token.end, lineEnds[endLineIndex]).trim();
  return { tex: token.tex, next: start + endLineIndex + 1, trailing };
}

/** 段落收集的终止条件：空行或块级起始 */
function isBlockBoundary(line, nextLine) {
  return !line.trim()
    || Boolean(matchFenceOpen(line))
    || HEADING_RE.test(line)
    || HR_RE.test(line)
    || QUOTE_RE.test(line)
    || LIST_ITEM_RE.test(line)
    || startsBlockMath(line)
    || isTableStart(line, nextLine);
}

/** @param {string[]} headerRow @param {string[][]} bodyRows @param {RenderCtx} ctx */
function buildTable(headerRow, bodyRows, ctx) {
  const table = document.createElement("table");
  table.className = "md-table";
  const thead = document.createElement("thead");
  const headTr = document.createElement("tr");
  for (const cell of headerRow) {
    const th = document.createElement("th");
    th.appendChild(renderInline(cell, ctx));
    headTr.appendChild(th);
  }
  thead.appendChild(headTr);
  table.appendChild(thead);
  if (bodyRows.length > 0) {
    const tbody = document.createElement("tbody");
    for (const row of bodyRows) {
      const tr = document.createElement("tr");
      for (let c = 0; c < headerRow.length; c += 1) {
        const td = document.createElement("td");
        if (c < row.length) td.appendChild(renderInline(row[c], ctx));
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
  }
  // 外层容器只负责横向滚动：table 本身保持 display:table + border-collapse，
  // 避免 display:block 把表格盒拉成满宽而单元格收缩成左上角一小块
  const wrap = document.createElement("div");
  wrap.className = "md-table-wrap";
  wrap.appendChild(table);
  return wrap;
}

/**
 * 列表（支持一层嵌套：子项缩进 >= 父项 + 2 空格）。
 * @param {string[]} lines
 * @param {number} start
 * @param {number} indent 首项缩进
 * @param {RenderCtx} ctx
 * @returns {{node: HTMLElement, next: number}}
 */
function parseList(lines, start, indent, ctx) {
  const first = LIST_ITEM_RE.exec(lines[start]);
  const ordered = /\d/.test(first[2]);
  const list = document.createElement(ordered ? "ol" : "ul");
  if (ordered) {
    const startNum = parseInt(first[2], 10);
    if (Number.isFinite(startNum) && startNum !== 1) list.setAttribute("start", String(startNum));
  }
  let i = start;
  /** @type {HTMLElement|null} 最后一项（嵌套/续行挂进去） */
  let lastLi = null;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // 空行：下一行仍是同级/子级列表项则继续，否则结束（松散列表按连续处理）
      const next = lines[i + 1] ?? "";
      if (LIST_ITEM_RE.test(next) && (LIST_ITEM_RE.exec(next)?.[1].length ?? 0) >= indent) {
        i += 1;
        continue;
      }
      break;
    }
    const item = LIST_ITEM_RE.exec(line);
    if (!item) {
      // 列表项续行：缩进更深且已有项 → 追加换行续文
      if (lastLi && line.length - line.trimStart().length > indent) {
        // 续行是块级公式定界符（$$ / \[ / \begin{env}）：整块跨行消费并渲染进该项，
        // 不能逐行 renderInline 切碎成字面文本
        if (startsBlockMath(line)) {
          const blockMath = consumeBlockMath(lines, i);
          if (blockMath) {
            lastLi.appendChild(renderMathNode(blockMath.tex, true, mathOpts(ctx)));
            i = blockMath.next;
            if (blockMath.trailing) {
              lastLi.appendChild(document.createElement("br"));
              lastLi.appendChild(renderInline(blockMath.trailing, ctx));
            }
            continue;
          }
        }
        lastLi.appendChild(document.createElement("br"));
        lastLi.appendChild(renderInline(line.trim(), ctx));
        i += 1;
        continue;
      }
      break;
    }
    const itemIndent = item[1].length;
    if (itemIndent < indent) break; // 回到父级
    if (itemIndent >= indent + 2 && lastLi) {
      // 嵌套子列表
      const sub = parseList(lines, i, itemIndent, ctx);
      lastLi.appendChild(sub.node);
      i = sub.next;
      continue;
    }
    lastLi = document.createElement("li");
    lastLi.appendChild(renderInline(item[3], ctx));
    list.appendChild(lastLi);
    i += 1;
  }
  return { node: list, next: i };
}

/**
 * 块级渲染主循环。
 * @param {string} text
 * @param {RenderCtx} ctx
 * @returns {DocumentFragment}
 */
function renderBlocks(text, ctx) {
  const frag = document.createDocumentFragment();
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const nextLine = lines[i + 1] ?? "";
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 围栏代码块（``` / ~~~）
    const fence = matchFenceOpen(line);
    if (fence) {
      const body = [];
      i += 1;
      while (i < lines.length && !isFenceClose(lines[i], fence.char, fence.length)) {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // 跳过闭合围栏（无闭合则吃到底）
      const wrap = document.createElement("div");
      wrap.className = "md-code";
      if (fence.lang) {
        const head = document.createElement("div");
        head.className = "md-code-lang";
        head.textContent = fence.lang;
        wrap.appendChild(head);
      }
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = body.join("\n");
      pre.appendChild(code);
      wrap.appendChild(pre);
      frag.appendChild(wrap);
      continue;
    }

    // 块级公式（$$ / \[ / 裸数学环境）：跨行整体消费
    const blockMath = consumeBlockMath(lines, i);
    if (blockMath) {
      frag.appendChild(renderMathNode(blockMath.tex, true, mathOpts(ctx)));
      i = blockMath.next;
      if (blockMath.trailing) {
        const tailP = document.createElement("p");
        tailP.appendChild(renderInline(blockMath.trailing, ctx));
        frag.appendChild(tailP);
      }
      continue;
    }

    // 标题
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = Math.min(6, heading[1].length + 1); // # → h2（正文场景 h1 过大）
      const node = document.createElement(`h${level}`);
      node.appendChild(renderInline(heading[2], ctx));
      frag.appendChild(node);
      i += 1;
      continue;
    }

    // 分隔线
    if (HR_RE.test(line)) {
      frag.appendChild(document.createElement("hr"));
      i += 1;
      continue;
    }

    // 引用
    if (QUOTE_RE.test(line)) {
      const quoted = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        quoted.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const blockquote = document.createElement("blockquote");
      blockquote.appendChild(renderBlocks(quoted.join("\n"), ctx));
      frag.appendChild(blockquote);
      continue;
    }

    // 表格
    if (isTableStart(line, nextLine)) {
      const header = splitTableRow(line);
      i += 2; // 头 + 分隔行
      const bodyRows = [];
      while (i < lines.length && isTableBodyRow(lines[i])) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      frag.appendChild(buildTable(header, bodyRows, ctx));
      continue;
    }

    // 列表
    const listItem = LIST_ITEM_RE.exec(line);
    if (listItem) {
      const list = parseList(lines, i, listItem[1].length, ctx);
      frag.appendChild(list.node);
      i = list.next;
      continue;
    }

    // 段落：收集到空行/块级起始；单换行 → <br>
    const paraLines = [];
    while (i < lines.length && !isBlockBoundary(lines[i], lines[i + 1] ?? "")) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length === 0) {
      // 防御：被判为边界但未被上面分支消费（如未闭合的块级公式定界符）→ 当行按普通文本消费
      paraLines.push(lines[i]);
      i += 1;
    }
    const p = document.createElement("p");
    paraLines.forEach((row, index) => {
      if (index > 0) p.appendChild(document.createElement("br"));
      p.appendChild(renderInline(row, ctx));
    });
    frag.appendChild(p);
  }
  return frag;
}

/**
 * 渲染 Markdown 为 DocumentFragment（调用方 append 到容器）。
 * 输入为空时返回空 fragment（容器保持 :empty 以便 CSS 隐藏）。
 * @param {string} text
 * @param {{
 *   refs?: Map<string, {url?: string, title?: string, snippet?: string}>,
 *   missingHint?: string,
 *   streaming?: boolean,
 *   mathErrorHint?: string,
 * }} [options]
 *   refs：搜索引用映射（refs.js 提取；传 Map 即启用 <ref> 徽章渲染——含空映射，
 *   助手消息恒传、用户消息不传以保留原文）；missingHint：未解析引用的悬浮文案；
 *   streaming：流式渲染标记（按 math-spec 保留的兼容字段：未闭合公式在流式与
 *   非流式下都按纯文本降级，两种模式渲染结果一致，当前不产生行为差异）；
 *   mathErrorHint：公式解析失败降级节点的 title 提示文案。
 * @returns {DocumentFragment}
 */
export function renderMarkdown(text, options = {}) {
  const refs = options.refs instanceof Map ? options.refs : null;
  const ctx = /** @type {RenderCtx} */ ({
    refs,
    missingHint: String(options.missingHint ?? ""),
    mathErrorHint: options.mathErrorHint !== undefined ? String(options.mathErrorHint) : undefined,
  });
  const frag = document.createDocumentFragment();
  const content = document.createElement("div");
  content.className = "md-content";
  content.appendChild(renderBlocks(text, ctx));
  // 无任何块级产出（全空文本）时保持容器为空
  if (content.childElementCount > 0) frag.appendChild(content);
  return frag;
}

/** 元素是否为公式相关节点（块级/行内公式、降级节点、KaTeX 内部、公式+标点粘合容器） */
function isMathElement(el) {
  const cls = typeof el.className === "string" ? el.className : "";
  return /(?:^|\s)(?:math-block|math-inline|math-fallback|math-inner|katex|md-math-glue)(?:\s|$)/.test(cls);
}

/**
 * 把「呼吸光标」放进最后一个可承载文本的块级元素末尾。
 * 代码块/表格/分隔线/公式块整体不进入（光标落在其后兄弟位置）；
 * 段落末尾是行内公式时光标挂在段落末尾（公式节点之后，不深入 .katex）。
 * @param {HTMLElement} host renderMarkdown 输出的挂载容器
 * @param {HTMLElement} cursor
 */
export function placeCursorAtEnd(host, cursor) {
  let target = /** @type {HTMLElement} */ (host);
  for (;;) {
    const last = /** @type {HTMLElement} */ (target.lastElementChild);
    if (!last) break;
    const tag = last.tagName;
    if (tag === "PRE" || tag === "TABLE" || tag === "HR") break; // 光标落在块之后
    // 围栏代码块（.md-code 包裹 div）、表格（.md-table-wrap 滚动容器）整体不进入，
    // 否则光标会被追加到代码块/表格容器内部（与注释「落在其后兄弟位置」相反）
    if (last.classList.contains("md-code") || last.classList.contains("md-table-wrap")) break;
    if (isMathElement(last)) break; // 公式块/行内公式不深入
    if (tag === "UL" || tag === "OL" || tag === "BLOCKQUOTE") {
      target = last;
      continue;
    }
    target = last;
    break;
  }
  target.appendChild(cursor);
}
