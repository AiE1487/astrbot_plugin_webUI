/**
 * refs.js — 搜索引用提取（C1，镜像宿主 dashboard extract_web_search_refs）。
 *
 * 宿主启用 web_search_* 内置工具时，主代理注入官方引用格式 `<ref>index</ref>`
 * （astr_main_agent.py WEB_SEARCH_CITATION_PROMPT），index 对应工具结果 JSON
 * 的 results[].index（web_search_tools.py _search_result_payload，形如
 * "<uuid>.<序号>"，同一 uuid = 同一次搜索调用）。官方 WebChat 据此把引用渲染
 * 为来源徽章 + 来源列表；本模块为插件 WebUI 的同构前端提取层：
 *
 * - collectSearchSources(tools)：遍历消息 tools[].result（SSE tool_result 与
 *   富历史 tools 同源），识别 `{"results":[{index,url,title,snippet}]}` 形状
 *   （所有 web_search_* 工具的统一归一化形状；坏 JSON / 非该形状静默跳过，
 *   第三方搜索插件不受影响），产出 index→来源 Map（按工具顺序、同 index 后
 *   到覆盖先到——重试覆盖取最新）；
 * - collectUsedRefs(text, sources)：按正文首现顺序去重取已引用且解析到的来源
 *   （对齐官方 used_refs 只收解析命中项），供消息底部来源列表渲染。
 *
 * 纯函数无 DOM 依赖，输入全部防御性校验。
 */

/** 工具结果里的搜索结果 JSON 形状（_search_result_payload 实源） */
const REF_TEXT_RE = /<ref>([^<>\n]+)<\/ref>/g;

/**
 * @param {any} value
 * @returns {string} 字符串化（null/undefined → ""）
 */
function str(value) {
  return typeof value === "string" ? value : "";
}

/**
 * 从单个工具结果文本提取 results[] 来源（非 JSON / 非 results 形状返回空表）。
 * @param {string} resultText tools[].result 原文
 * @returns {Map<string, {url: string, title: string, snippet: string}>}
 */
function parseSourceResult(resultText) {
  const out = new Map();
  if (!resultText || resultText.length > 512 * 1024) return out; // 超大结果防御
  let data;
  try {
    data = JSON.parse(resultText);
  } catch {
    return out;
  }
  const results = data && typeof data === "object" && !Array.isArray(data)
    ? data.results
    : null;
  if (!Array.isArray(results)) return out;
  for (const item of results) {
    if (!item || typeof item !== "object") continue;
    const index = str(item.index).trim();
    if (!index || out.has(index)) continue;
    out.set(index, {
      url: str(item.url),
      title: str(item.title),
      snippet: str(item.snippet),
    });
  }
  return out;
}

/**
 * 提取一条消息全部工具结果中的搜索来源映射。
 * @param {any[]|undefined} tools 消息工具步骤（normalizeMessage 形状：{result?: string, ...}）
 * @returns {Map<string, {url: string, title: string, snippet: string}>} index → 来源（空 Map 合法）
 */
export function collectSearchSources(tools) {
  const out = new Map();
  if (!Array.isArray(tools)) return out;
  for (const tool of tools) {
    const result = tool?.result;
    if (typeof result !== "string" || !result) continue;
    for (const [index, meta] of parseSourceResult(result)) {
      out.set(index, meta);
    }
  }
  return out;
}

/**
 * 按正文 `<ref>` 首现顺序收集已引用且解析命中的来源（去重保序）。
 * @param {string} text 消息正文
 * @param {Map<string, {url: string, title: string, snippet: string}>} sources collectSearchSources 产出
 * @returns {Array<{index: string, url: string, title: string, snippet: string}>}
 */
export function collectUsedRefs(text, sources) {
  const used = [];
  const seen = new Set();
  const content = String(text ?? "");
  REF_TEXT_RE.lastIndex = 0;
  for (let match = REF_TEXT_RE.exec(content); match; match = REF_TEXT_RE.exec(content)) {
    const index = match[1].trim();
    if (!index || seen.has(index) || !sources.has(index)) continue;
    seen.add(index);
    used.push({ index, ...sources.get(index) });
  }
  return used;
}
