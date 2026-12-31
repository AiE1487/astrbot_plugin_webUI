# 更新日志

## v0.7.0（2026-12-31）

本地公式渲染、用户侧分段显示与临床瑞士纸面风格重设：KaTeX 0.19.6（含 mhchem）
随插件本地分发，离线渲染行内/块级公式与化学式；合并发送的多段用户输入以显式
`segments` 传递，界面实时与刷新后均拆成多条用户气泡（后端对话历史与模型上下文
保持单条换行合并文本）；用户与 LLM 发言统一为同左轴、同宽度、同骨架的版式；
UI 由明日方舟深色风重设为临床瑞士纸面风格（暖白 `#EEEDE8`、信号橙 `#EA6B1F`、
青柠小标、本地字体、零圆角、硬偏移细节，浅色默认 / 深色 / 跟随宿主）。

### ① 本地 KaTeX 公式渲染（离线、零外链）

- **本地 vendor（views/chat/vendor/katex/）**：KaTeX 0.19.6 + contrib `mhchem`
  （`katex.min.js` / `mhchem.min.js` / `katex.min.css` / 20 个 woff2 字体），
  原样复制未改字节（逐文件大小与 sha256 见 `VENDOR.json`，MIT 许可文本随附）；
  `index.html` 以相对路径经典脚本加载（mhchem 在 KaTeX 之后注册 `\ce` / `\pu`），
  不引入 CDN、外链字体或构建步骤。
- **定界符（新增 views/chat/js/math.js，接入 markdown.js）**：行内 `$...$`、
  `\(...\)`；块级 `$$...$$`、`\[...\]` 与常见裸数学环境（`align` / `equation` /
  `gather` / `multline` / `cases` / `matrix` / `pmatrix` / `bmatrix` /
  `array` 等，见 `MATH_ENVS`）；`\$` 与奇数反斜杠转义不开启公式。
- **防误判与保护**：
  - 行内 `$` 采用 Pandoc/GitHub 防货币规则（开头 `$` 后不能空白、闭合 `$` 前不能
    空白、闭合 `$` 后不能紧跟数字）；
  - 围栏代码块（``` / ~~~）与行内代码（`x` / `` `a` $b$ ``）内公式永不解析
    （行内代码与公式按最早出现者竞争、同位置代码优先）；
  - 表格切分 `splitTableRow` 感知公式/行内代码/转义：`$|x|$`、`\left|x\right|`、
    `\begin{array}{|c|c|}`、`\|` 不再被误当列分隔符；
  - 块级公式跨行整体成块，内部空行 / `---` / `#` / `|` 不参与块级语法判定；
    `$a*b*c$` 内 `*` 不被斜体规则吃掉，粗体/斜体/链接文字内嵌套公式照常渲染。
- **安全与降级（math.js）**：KaTeX 一律 `trust:false` + `throwOnError:true` +
  `strict:"warn"` + `maxSize:50` + `maxExpand:1000`，tex 长度上限 20000；解析
  失败或 KaTeX 未加载一律降级为 `.math-fallback` 纯文本节点（`textContent`，
  零 innerHTML），解析失败加 `.is-error` 且 title 走 i18n `msg.mathError`。
- **性能**：成功渲染的公式节点走有界 LRU 缓存（上限 200 条，命中返回
  `cloneNode` 副本）——流式重渲染同一公式不重复执行 TeX 解析。
- **流式适配**：未闭合的定界符在流式期间按字面文本输出（不抖动为错误节点），
  闭合后整块渲染；呼吸光标 `placeCursorAtEnd` 不深入 `.katex` / `.math-block`，
  段落末尾为行内公式时光标挂在公式节点之后。
- **样式（新增 views/chat/css/math.css）**：块级公式横向滚动、行内公式可换行不
  撑破容器，KaTeX 显示公式自带上下间距归一化；行内公式与紧随的中文收尾标点
  粘合（`.md-math-glue`）避免标点折到行首。

### ② 用户侧分段显示（合并发送 = 多条用户气泡 + 单条合并历史）

- **显式 segments 契约（新增 core/user_segments.py，路由/服务/桥接共用）**：
  `segments: list[str]` 为有序多段用户输入；规范化 = 每项 `strip()` 去首尾空白、
  过滤空项、**段内换行保留**（单条内 Shift+Enter 手打多行仍属同一段）；规范化后
  ≥2 段才生效，权威正文 `"\n".join(segments)`（单换行、不改段内换行）；上限
  50 段 / 单段 100000 字符 / 总长 100000 字符，非法类型或超限报 400
  `invalid_segments`（在写库、入队与占位之前拒绝）。
- **前端发送（composer.js / store.js / api.js）**：合并按钮把当前输入并入待合并
  队列（按钮显示队列计数徽标）；点发送时按序收集队列各项与当前输入为显式
  `segments`，≥2 段时连同请求与本地乐观消息一起携带（发送前按后端同口径校验
  上限，避免先渲染再被 400 回滚）；单段/纯附件沿用原 `text` 逻辑；绝不按换行
  反推段边界。
- **后端与模型上下文（routes.py / chat_service.py / pipeline_bridge.py）**：
  `POST send` 接收 `segments`，平台历史仍落一条用户行，正文为单换行合并文本；
  历史 content 顶层写 `segments` 元数据（注入队列与历史的 plain 正文统一为权威
  合并文本，不向 LLM prompt 加任何分隔标记），AstrBot 对话历史与模型上下文
  保持单条合并正文。
- **历史回读与渲染（conversation_service.py / store.js / message.js）**：历史
  出参把 user 行 `content.segments`（≥2 段）透传为消息字段（与 bot 行同一透传
  路径）；消息带 `segments` 时拆为 N 个独立用户气泡（id `m_<行id>:<index>`），
  实时与刷新后同构，多段消息在 meta 行标注段序（`SEG 01/02`）；队列预览卡与
  单条内容不拆。

### ③ 用户与 LLM 发言统一版式

- 用户消息与助手消息统一为同左轴、同宽度、同骨架的档案版式（`message.js` 统一
  以 `.msg-surface` 承载正文/附件，用户保留 `.msg-bubble`、助手保留 `.msg-card`
  类名但几何与宽度完全一致，CSS 同步收敛到同一组 token）；
- meta 行统一为「角色印章 + 段序/时间 + 状态徽标」结构，待合并徽标的移除钮固定
  在 meta 行右缘；用户与助手共用同一 `.msg-text`（全局 `.md-content`）Markdown/
  公式渲染宿主。

### ④ UI 重设：临床瑞士纸面风格

- **设计 token（css/tokens.css）**：整体由明日方舟深色风重设为临床瑞士纸面
  风格 —— 默认浅色纸面（暖白 `#EEEDE8` 主背景、纸面卡片 `#FCFBF8`、墨色
  `#111111`、1px 建筑细线、**零圆角** `--radius: 0px`、硬偏移零模糊阴影），
  信号橙 `#EA6B1F` 仅作小方点/细线/悬停态点缀，青柠 `#9CD12F` 作小方块滑轨
  标记；深色仪器主题为暗光环境变体。
- **本地字体（views/chat/assets/fonts/，OFL-1.1）**：Barlow Condensed
  （700/800/900）与 JetBrains Mono（400/500/700）latin 子集 woff2，经
  `@font-face` 本地声明（相对 `../assets/fonts/`），零网络请求；许可文本随附。
- **主题切换（新增 js/theme.js，接入 app.js / store.js / panels.js）**：支持
  浅色默认 / 深色 / 跟随宿主三态，顶栏一键切换、设置面板可选；`auto` 依次取
  URL `?theme=`、宿主 `onContext.isDark`、首屏注入 `data-theme`、系统
  `prefers-color-scheme`；`themeMode` 默认 `light` 并经 `normalizeThemeMode`
  归一化（旧脏值回退 light）；切换经 `applyThemeMode` 统一落 `data-theme`，
  首屏尽早应用避免闪屏。
- **清除外部参考站痕迹**：移除明日方舟式青色/半调网点/无限符号 `∞` 与外链文案；
  右轨改为真实会话序号 + 会话总数 + 小橙方块；移除加载屏箭头符号，图标统一走
  `icons.js` 内联 SVG；新增主题/加载屏/顶栏/段序等文案同步四处 i18n
  （`.astrbot-plugin/i18n/{zh-CN,en-US}.json` 与 `bridge-client.js` 的
  `TRANSLATIONS`）。
- **输入区与排版细节**：输入框 autoGrow 计入边框高度（空输入框不再常驻滚动条）；
  窄屏（≤600px）切换短占位文案并放大输入字号（iOS 聚焦不缩放）；表格外层新增
  横向滚动容器。

### 顺带修复与元数据

- **版本号重复 v 修复**：加载屏与侧栏脚注在 health 的版本已带 `v` 时曾显示
  `vvX.Y.Z`；现统一经 `formatVersion` / `stripLeadingV` 去掉前导 `v` 再拼
  `vX.Y.Z`（`app.js`、`sidebar.js`）。
- **PLUGIN_VERSION 漂移同步**：`views/chat/js/bridge-client.js` 的
  `PLUGIN_VERSION` 从 `0.5.3` 同步到 `0.7.0`，与 `metadata.yaml` 版本一致。
- **许可声明**：新增根目录 `THIRD_PARTY_NOTICES.md`，列明 KaTeX 0.19.6（MIT，
  含完整许可文本与 mhchem）及 Barlow Condensed / JetBrains Mono（OFL-1.1）
  本地分发信息；`README.md` 与 `metadata.yaml` 同步更新版本、风格与功能描述。
- **自测更新（tests/selftest.py）**：新增 U 组用户侧分段契约（合并发送 → 单换行
  合并行 + segments 元数据 → 历史回读透传 / 附件组合 / 非法 segments 400 拒绝 /
  session_busy 不绕过）与 `user_segments` docstring 覆盖，`selftest` 断言数增至
  518 项；配套 Node 公式单测（30 项）与无头 Edge 端到端验收（8 组场景）。

## v0.6.0（2026-12-05）

分段回复契约重构：「一次分段内容一条消息；后端保持一轮一条合并行」（SSE
`flush` 事件废止，新 `segment` 事件 + 单行合并落库 + `content.segments` 元数
据）——非流式分段（outputPro / platform_settings.segmented_reply，真实可达）
从逐段落库改为一轮一条合并行；流式会话中 outputPro 分段不生效（宿主结构性限
制，见下），流式段帧处理服务真实来源「流式期间工具/插件独立 send」；并修复
桩宿主包缺 `astrbot.api.util` 导致的自测中断。

- **SSE 契约变更：`flush` → `segment`（后端 core/pipeline_bridge.py + core/sse.py）**：
  v0.5.x 的逐段落库（N 段 = N 行 bot 历史 + N-1 个 `flush{message_id}` 事件）
  与 v0.6.0 初版的流式分支都建立在一个错误前提上——以为 outputPro 的分段在流
  式会话可达。宿主实源独立复核确认（4.30.3）其**结构性不可达**：流式 agent
  子阶段只 yield 一次（`internal.py:192-211` / `third_party.py:222-241` 置
  `STREAMING_FINISH` 后均无后续 yield，`:255-280` 的 yield 属非流式处理器），
  `scheduler.py:49-70` 按 yield 次数重入下游，故 result_decorate/respond 对
  `STREAMING_FINISH` 永不重入（respond/stage.py:205-210 的跳过分支不可达），
  且 `STREAMING_RESULT` 那一次 result 无 chain，result_decorate/stage.py:134-137
  在钩子循环前 return——**outputPro 的 on_decorating_result 钩子流式下从不执
  行，流式会话中其分段不生效**（需宿主侧支持，插件侧无法单侧修复；outputPro
  v2.4.1 已同口径说明）。流式段帧唯一真实来源 = 宿主流式期间工具/插件的独立
  send 帧（respond/stage.py:271 实源注释 "Tool/plugin sends during generation
  are independent responses."；v0.5.3 的 flush 逐段落库下此类文本各自成行可
  见，v0.6.0 初版会把段帧前的流式文本整体 drop 丢内容）。现改为：
  - 新事件 `segment`，载荷 `{index, text, streaming}`（index 段序号 0 起、
    text 该段权威显示文本、streaming 标记是否流式模式），非终态，SSE 全量重
    放语义不变（前端按 index 覆盖写入幂等）；
  - 非流式正文帧（plain, streaming=False）= 段帧：照旧 emit `text_delta` 供
    前端占位 + emit `segment{streaming:false}`；
  - 流式模式：流式增量照旧积累与 emit `text_delta`；首个段帧到达后切换段模
    式——此后段帧只 emit `segment{streaming:true}` 不再 emit `text_delta`
    （防重复上屏）；首个段帧把已存在的流式正文（含中间帧固化进 parts 的
    plain + pending）与段帧文本比对——无包含关系（独立 send 文本）则逐块登记
    为段不丢内容，仅当拼接全文以段文本为前缀（outputPro 分段回放，防御性保
    留该判定）才整体替换；
  - 「宿主自身分段回复（platform_settings.segmented_reply）」与独立 send 段
    帧不可区分——统一按段帧处理；
  - **流式增量与段帧交错**（独立 send 帧序真实可达；评审修复）：段模式中的流
    式增量在 pending 为空（当前段已被 reasoning/tool_call/媒体/actionrow 等
    中间帧固化）或流式段未开启时结束当前段并开为新段（绝不并入当前段 pending
    防无分隔符粘接），emit text_delta（段帧之后的新文本无重复上屏风险）+ 按
    index 覆盖 emit segment{streaming:true, text=该段已累积全量}（前端按
    index 覆盖写入，终态拆分与刷新后行级 segments 精确衔接）；段间换行不再依
    赖文本精确匹配（pending 与 segments[-1] 恒一致，另留未预期形状的兜底补换
    行）。
- **一轮一条合并行（后端 core/pipeline_bridge.py）**：`end` 帧落库从「末段一
  行」改为「整轮一行」——正文 = 段文本以换行符 join（`append_segment_newline`
  补段间换行，段独立成块经 `BotMessageAccumulator.seal_segment_text` 绕开宿主
  相邻 plain 合并语义；单段/无段保持现有积累语义），工具段照旧穿插 parts，
  `content.segments` = 段文本数组（≥2 段时写入，纯附加显示元数据，不改变正文
  拼接），agent_stats 绑定该行（原 flush 双变量 last_agent_stats/pending_stats
  简化为单变量），`done{message_id, usage}` 语义不变（usage 取最后一次 stats，
  message_id 恒为合并行真实 id）。停止/超时/级联删除路径行为不变；watch_service
  不涉及（主动消息通道不经过 result_decorate，无分段）。
- **历史出参透传（后端 core/conversation_service.py）**：`page_history`（与
  routes 历史端点）把 bot 行 `content.segments` 透传为消息字段 `segments`
  （≥2 段），前端刷新后据此重切段气泡显示；正文 text 保持换行合并拼接不变。
- **前端段气泡（views/chat/js/store.js + components/message.js）**：
  - `segment` 处理取代 `flush`：streaming=false → 定格当前占位为段气泡（临时
    id `seg:<genId>:<index>`，入 `stream.segments`）并清空占位；streaming=true
    → 只把 text 记入 `stream.segments`（占位不动——流式增量已在上屏；流式延
    续增量按 index 覆盖）。SSE 重订阅全量重放的重复 segment 按 index 覆盖写
    入幂等（onStreamReset 清空后由重放重建）；
  - 终态 done：本轮 segments 非空 → 该行渲染为 N 个段气泡（幂等合并 id =
    `m_<行id>:<index>`，与刷新后重切精确衔接），不追加整条合并气泡；否则行为
    不变；stopped/error 照旧（已定格段并入历史 + 整条消息）；
  - 历史渲染：消息带 segments 元数据（≥2 段）→ 拆为 N 个段气泡（同 id 规则
    `m_<行id>:<index>`，一段一条）；整轮修饰（reasoning/tools/attachments/
    usage/stats/stopped/error）挂末段——与终态段气泡构造同构（stats/usage 挂
    末段为最小改动选择，行级修饰在多段下会逐段重复渲染）。
- **测试桩修复（tests/stub/astrbot/api/util.py 新增）**：桩宿主包缺
  `astrbot.api.util`，attachment_service.host_attachments_dir 的
  `from astrbot.api.util import get_astrbot_data_path` 失败即抛
  HostStorageUnavailableError，媒体帧注册全被跳过——D7 媒体组用例连挂并在
  selftest 统计前崩溃退出（测试基建失效，真实宿主有 `astrbot.api.util`）。
  桩 re-export 桩版 `get_astrbot_data_path`（来自
  tests/stub/astrbot/core/utils/astrbot_path.py）后 D7 全组恢复。
- **自测更新（tests/selftest.py）**：D11/D12 重写为新契约（非流式 3 段帧 =
  1 行 + 3 个 segment 事件 + done.message_id = 合并行 id + content.segments
  断言；工具段穿插跨工具段的段间换行；单段不写 segments；stats 绑定合并行）；
  新增 D14 流式+分段用例（先流式增量全文再段帧）断言无重复全文行、喂入的末
  段帧不丢、行文本 = 段的换行合并；新增 D15 混合帧序组（独立 send 的纯文本
  交错：无粘接、内容不丢、segments 与行正文一致）与 D16 孤儿固化变体组（流式
  文本被 tool_call/媒体/actionrow 等中间帧固化进 parts 后段帧才到达：固化
  plain 逐块登记为段、content.segments 拼接 ≡ 行正文、流式段被中间帧打断后
  延续增量开新段）；C20-2 历史出参 segments 透传断言；其余既有断言保持通过。
- **与 outputPro 联动说明（README 增补）**：分段回复生效条件（**非流式会话**
  ——流式下 outputPro 分段结构性不生效、流式期间独立 send 消息照常显示；
  平台门默认放行 webchat；`split.max_length` 默认 200 会跳过超长回复分段，
  建议按需调大或设 0）。

## v0.5.3（2026-12-05）

AI 名称显示人格名修复（后端 + 前端）。

- **AI 消息名称显示当前会话生效人格名**（修复）：v0.3.1 引入的「消息 meta 行
  显示人格名」此前仅在会话绑定了 persona_id 且人格列表能命中时生效——绑定
  缺省（宿主 `new_conversation` 允许 `persona_id=None`，实际按默认人格回复）
  或绑定的人格后来被删除时，meta 行与头像首字徽标回退显示字面 "AI"，与侧栏/
  头部展示的人格名不一致（即「AI 的名称显示不是当前的人格名」）。现两级修复：
  - **后端（权威）**：`conversation_service` 新增 `_effective_persona_id`——
    经 `persona_service.get_persona_for_conversation` 解析会话生效人格（绑定
    存在原样返回；缺省/已删除回退该会话 umo 的默认人格，与宿主 LLM 时解析
    同口径；4.30.3 实源核对：`get_persona_v3_by_id` 对 None/空 id 返回 None、
    `get_default_persona_v3(umo)` 按会话级配置解析并兜底内置
    DEFAULT_PERSONALITY，不会返回 None）。`GET conversations` 列表项与
    `create_conversation` 响应的 `persona_id` 均回填为生效人格。宿主侧绑定
    **保持原值不回写**——`persona_id=None` 的「跟随默认人格」语义不冻结，
    后续切换全局默认人格时旧会话照常跟随；解析失败（桩/宿主降级）回退原值，
    不阻塞会话列表。
  - **前端（防御 + 口径对齐）**：`message.js` 的 `assistantLabel` 回退链对齐
    renderChrome/侧栏（人格列表命中 → 默认人格名 → "AI"），覆盖人格刚被删、
    列表未刷新与 legacy 归档（persona_id 恒 None）等场景；空会话占位提示的
    人格名同口径。头像首字徽标与等待行「{persona} 正在回复中」文案随之修正。
- 自测新增 C17b–C17e（绑定有效原样返回 / 新建响应回填生效人格 / 已删人格
  回退默认人格 / 宿主侧绑定不回写），共 430 项断言全过。

## v0.5.2（2026-12-05）

宿主 4.30.x 兼容修复 + 新建会话 id 改 4 位十六进制 + 配置面板英文界面文案修复
（后端为主 + i18n；**宿主要求升至 ≥ 4.30**，见下）。

- **宿主 4.30.x 兼容修复**（后端）：宿主升级 AstrBot 4.30.3 后发消息报
  ``PlatformMessageHistoryManager.insert() got an unexpected keyword argument
  'llm_checkpoint_id'``——根因是宿主 4.30 大版本把平台历史 insert 的关键字
  参数与 webchat 会话队列 payload 键从 ``llm_checkpoint_id`` 统一改名为
  ``turn_id``。插件注入链全线对齐 4.30.3 形状：``inject_user_message`` 的
  insert 关键字、会话队列 payload 键与返回 dict 键、``consume_generation`` /
  ``save_bot_history`` 形参及内部调用、``chat_service`` 消费键同步改名，相关
  调用点注释出处逐处对照 4.30.3 实源刷新。语义不变：turn_id 仍是注入时自生成
  的同源 uuid4hex，用户行与 bot 行共用；不做 4.29 双兼容，
  ``metadata.yaml`` 的 ``astrbot_version`` 随之抬到 ``>=4.30,<5``（低版本宿主
  不再加载本插件）。
- **新建会话 id 改为 4 位十六进制**（后端）：新建会话 cid 从 32 位 uuid4hex
  改为固定 4 位小写 hex（``[0-9a-f]{4}``，``secrets`` 加密安全随机），id 空间
  上限 65536。生成纪律：候选选出后先进程内同步登记（``_RESERVED_CIDS``，先于
  任何 await，封死「占用查询与创建之间」的并发窗口）→ 查宿主
  platform_session 与 legacy 归档是否占用 → 被占换候选重试，最多 16 次；
  全碰撞抛 ``CidGenerationError``，routes 映射为 ``POST conversations`` 的
  500 契约错误包 ``{code, error:"cid_exhausted", message}``（干净 JSON 无
  堆栈，message 指导清理旧会话后重试；正常运营下 65536 空间几乎不可能耗尽）。
  占用查询不可用（桩/宿主降级）时保持旧行为接受候选、不阻断新建；会话删除后
  cid 不回收复用。存量 32 位 cid 会话与 v0.1.x legacy 归档**不做迁移不改名**，
  列表 / 打开 / 历史 / 发送 / 删除各环节照常可用（前端一直把 cid 当不透明
  字符串，对本次变更无感知）。
- **配置面板英文界面文案修复**（i18n）：v0.3.6 新增的配置项
  ``user_display_name`` 此前未录入 ``.astrbot-plugin/i18n/`` 双语言 config
  段，英文界面 Dashboard 配置面板回退显示 schema 中文原文；且既有 8 个配置键
  均只有 description 无 hint，英文界面下所有 hint 都显示为中文。现 en-US /
  zh-CN config 段补齐 ``user_display_name`` 条目并为 8 键各补 hint（zh 与
  schema 中文逐字一致，en 为完整英文翻译）；selftest 新增 I 组 i18n config
  契约检查（双语言键集合 == schema 全键、每条目 description+hint 非空）防
  回归。
- 自测新增 C 组碰撞纪律块（C31–C37：platform_session / legacy 归档占用重试、
  耗尽抛错不落库、查询降级接受候选、并发新建候选不同、存量 32 位 cid 全环节
  回归）、E12b/E12c 耗尽错误包映射与 I 组契约检查，共 426 项断言全过。

## v0.5.1（2026-11-29）

搜索结果引用渲染（前端）。

- **搜索引用徽章 + 来源列表**（前端）：宿主启用任一 `web_search_*` 内置工具
  时，主代理注入官方引用格式 `<ref>index</ref>`（`astr_main_agent.py`
  `WEB_SEARCH_CITATION_PROMPT`，index 为工具结果 `results[].index` 的
  `"<uuid>.<序号>"`），官方 WebChat 会渲染为可点击引用徽章，本插件 WebUI 此前
  无此规则、标签按原文字面透出。现新增 `views/chat/js/refs.js` 提取层（镜像
  dashboard `extract_web_search_refs`：遍历消息 `tools[].result` 识别
  `{"results":[{index,url,title,snippet}]}` 统一形状，坏 JSON/非该形状/超大
  载荷静默跳过，第三方工具不受影响）；markdown.js 新增 `<ref>` 行内规则——
  助手消息渲染为来源徽章（序号取 index 末段，悬浮标题，有合法 URL 则新开
  来源页；解析不到降级灰色静态徽章悬浮提示），用户消息不传上下文保留原文；
  正文引用过的来源另在消息卡片内以 chips 脚注列出（`SOURCES · 参考来源`，
  按首现顺序去重，仅列解析命中项，对齐官方 `used_refs` 口径）。流式期间来源
  映射按工具签名（id:phase）增量重建避免重复 JSON.parse、脚注随 100ms 合帧
  与正文同帧同步；历史/分段（flush）/主动消息同构生效。徽章与脚注 URL 均过
  `safeUrl` 协议白名单。新 i18n 键 `msg.sources` / `msg.refMissing`。
- **来源列表折叠**（前端）：来源 chips 脚注改为折叠块（结构对齐思考区/工具组
  范式）——头部「SOURCES · 参考来源 · N」可点击开合，默认折叠省纵向空间，
  手动开合按消息 id 记忆、跨流式合帧重建与全量重建尊重。

## v0.5.0（2026-11-27）

多功能更新（前后端，7 项）：主动回复实时上屏、分段回复逐段落库与气泡切分、
「生成时刷新出现两个回复」修复、演示模式移除、灯箱按附件类型分支、工具调用
组级折叠、思考区自动滚动跟随态修复。

- **主动回复实时上屏**（后端 + 前端）：其他插件（如主动聊天类经
  `context.send_message`）向本 UI 会话发来的主动消息，此前只有刷新页面/切会话
  后才可见（空闲期前端无任何数据刷新通道）。现镜像宿主 4.29.4 dashboard
  LiveChat 的 `ws_sub_` 被动订阅范式：插件为每个会话注册 `ws_sub_webui_` 前缀
  被动 back_queue，新建 `core/watch_service.py` 逐会话消费帧、以宿主
  `complete` 帧为消息边界，每条主动消息经新 SSE 端点 `GET watch`（独立端口与
  bridge 两链路同步注册）下发一个 `watch_message` 事件——载荷带 cid 多路复用，
  前端单连接收全部会话；`createWatchManager` 渲染为独立 assistant 消息（按
  message.id 幂等合并去重），页 1 历史整页替换自愈；回到可见时自愈重连。
  生成中会话的主动帧只进流队列（适配器语义）、不进 watch，与生成排水天然互不
  干扰；watch 不占用生成位、不伪造统计，断开/插件重载时服务端自动清理全部
  watch 队列（`main.terminate` 兜底 `shutdown_all`），缓冲设条数上限防长连接
  内存缓增。
- **分段回复逐段落库**（后端 + 前端）：宿主开启分段回复（或非流式下同链多段
  plain 帧）时，webui 此前把每帧直接覆盖正文累积器——历史只剩最后一段，与实时
  视图（全段拼接）不一致。现采纳 dashboard 判据「先 flush 再 accumulate」：
  每个非流式正文段先落独立 bot 行并 emit 新 SSE 事件 `flush`（载荷
  `{message_id: m_行id}`），末段保留到 end 落库——N 段 = N 行历史 + N-1 个
  flush；前端收到 flush 把当前流式占位定格为独立分段消息（真实行 id），后续
  text_delta 归入新占位，live 视图与刷新后历史逐段对齐。agent_stats 拆
  last/pending 双变量：stats 绑定首个落库行不双计，`done.usage` 仍取最后一次
  stats 帧（flush 不重置）。
- **修复「生成时刷新、回复完毕后出现两个回复」**：历史分页与 SSE 全量重放两条
  通道各下发一次同一 bot 内容（`done.message_id` 与历史行 id 同源），前端终态
  处理未按 id 去重、无条件 push 造成双气泡（再刷新即消失）。现终态消息经
  `mergeMessageById` 按 message_id 幂等合并（碰撞原位替换），空正文回复不再
  push 空气泡；该合并函数同时供 flush 分段与 watch 消息复用。顺手修复后端
  `iter_events` 游标未推进的缺陷——非终态订阅每次唤醒会重复投递上一条末尾
  事件（附回归断言）。
- **移除演示模式**：删除 mock.js（898 行假数据）与 `?mock=1` 入口，前端不再有
  「传输全部探测失败回退假数据」兜底——失败改为加载屏终态错误卡「加载不成功，
  请刷新后重试」+「刷新重试」按钮（新 i18n 键 `error.transportUnavailable` /
  `error.refresh`，`banner.mock` 全链路移除）。直开 `views/chat/index.html`
  显示该错误属预期；UI 预览改走独立端口页或 Dashboard 内嵌视图。
- **灯箱按附件类型分支**：非 text 附件此前一律按图片渲染——bot 发出的
  file/record/video 帧点开是破图占位 + 「下载原图」文案。现 image 保持图片
  预览 + 「下载原图」；file/record/video/未知类型显示文件卡（对应图标 + 文件名
  + mime/大小信息行）+「下载文件」（新 i18n 键 `lightbox.downloadFile`）；
  text 显示文件卡并保留内容摘要。icons.js 新增 record/video 图标，下载仍走
  既有 `GET files/<file_id>` 下载链路。
- **工具调用组级折叠**（条目2 语义修正）：一条消息的全部工具调用收进单个可
  折叠组——回复结束后整组折叠为一行「TOOL_CALLS · 工具调用 · N」汇总头（新
  i18n 键 `tools.groupTitle`），不再逐条罗列各调用的头部行；展开后内部仍是各
  工具面板（参数/结果详情各自可折叠）。生成期保留 phase 感知（执行中自动展开、
  结果回填自动收起），组随首个工具自动展开、用户手动收起后不再改写；手动开合
  经 toolGroupToggled 跨重建尊重。顺带修复：流式占位此前「仅有 tools 时才挂载
  容器」，而 tool_call 事件只 bump stream 话题、增量渲染把首个工具面板 append
  进游离节点，工具在下次全量重建前不可见——现流式占位恒挂载组根（无工具时
  整组隐藏）。
- **思考区自动滚动修复**：自动滚动此前带「距底 <40px 才滚」护栏但从未建立初始
  跟随态——增量合帧/重放一次跳增超 40px 后每个增量都被护栏拦下，面板永久停在
  开头。现引入显式跟随态（scroll 监听：距底 <60px 恢复跟随、上翻暂停跟随、
  程序化滚底自动回置），思考块收转开瞬间强制滚底一次建立跟随态；flush 切新
  占位时隐藏残留思考块并复位开合。
- 自测新增 W 组（watch 队列与多消息排水、重载/断开清理纪律）、R 组（宿主实源
  锚点条件核对）与分段 flush、终态去重回归断言，共 405 项断言全过。

## v0.4.3（2026-11-22）

缓存命中率改为会话累计口径：缓存 tokens / 总 tokens（含输出），对齐 NewAPI 等
面板软件的「累计命中率」计算方式（此前为最近一次生成的瞬时值、分母不含输出）。

- **后端口径**：`stats_from_agent_stats` 的 `cache_rate = input_cached /
  (input_cached + input_other + output)`（分母对齐 TokenUsage.total 实源，
  分母 0 仍为 null）。帧内该字段降级为契约兼容保留——统计栏展示改由前端
  累计聚合（消费该字段的展示路径已不存在）。
- **前端累计聚合**（store）：新增 `statsBarOf(cid)`——cache_rate 为会话累计
  `Σ缓存 / Σ(缓存+未命中+输出)`，来源 = 已加载消息的 stats 原始计数 + 流中
  生成的 live 帧；`statsOf` 移除（唯一消费方 composer 已切换）。防双计机制：
  stats 帧原始计数另存 `stream.statsLast`，终态随消息落地 `message.stats`，
  同时 `statsByCid.__live` 复位——同一份计数要么进流中聚合、要么进消息聚合，
  不叠加；流丢失（exhausted/gone）同样复位。历史恢复 seed 快照恒为非 live。
- **上下文栏不变**：`context_tokens` 仍是最近快照（上下文是「当前值」非累计），
  恢复/降级轮询 seeding 原样保留。
- **口径边界**：累计只覆盖已加载历史页（页1 + 已上翻页）——未翻到的更早行
  不参与（其消耗占比小）；provider 未上报缓存时累计为 0%、「--」仅当会话
  无任何带 stats 行（含 c3 空会话演示）。
- **mock 同构**：夹具 cache_rate 全部按新口径重算（0.512/0.856/0/0.835）。
- 自测断言随新口径更新（C20-1/D1-32 = 0.2、H1-7 = 1/9）。

## v0.4.2（2026-11-21）

统计栏常驻：缓存命中率/上下文用量不再「发消息后才出现」，刷新/切会话后恢复最近一次统计。

- **统计栏常驻渲染**（composer）：`.stats-bar` 两项恒渲染，无数据（新会话/
  agent_stats 缺省/cache_rate=null，`Number(null)` 会塌成 0 故先判空）以
  "--" 占位（「缓存 --」「上下文 --」）；移除 `.stats-bar:empty` 空态隐藏。
  此前 stats 仅由生成期 SSE 事件写入前端内存，刷新/切会话后 statsOf 为空 →
  栏清空 + `:empty` 隐藏，故只在发消息后可见。
- **历史统计恢复**：后端历史 bot 行附带 `stats` 字段（conversation_service
  复用 `stats_from_agent_stats`，agent_stats 缺失的 v0.4.0 前旧行/非 LLM
  回复不造值）；前端 normalizeMessage 白名单透传 stats，页1历史加载用最后
  一条带 stats 的 assistant 消息恢复 statsByCid（内存已有 live 值时不覆盖，
  流中较新值优先），降级轮询落定路径 force 覆盖（该模式无 SSE，seeding 是
  唯一写入方）。
- **mock 同构**：mock 历史（c1/c2）与流式落定消息补 stats，c2 演示
  cache_rate=null 的「缓存 --」占位；getHistory 透传。
- 自测 343 项断言全过（新增 C20-1 历史 stats 映射）。

## v0.4.1（2026-11-21）

修复附件预览破图（composer 把 text 附件的 preview 内容摘要当图片 URL 渲染）。

- **composer 预览条**：缩略图 img 仅在 `kind === "image"` 且有 preview 时渲染
  （契约中 text 附件 preview 是前 500 字内容摘要，此前被塞进 `<img src>` 触发
  浏览器破图 + 文件名 alt 换行）；img 换入时回收上传期占位图标，消除双框；
  preview 加载失败回退占位图标而非破图（`buildThumbImg` onerror）。
- **消息气泡缩略图**：`.attach-thumb` img 加载失败同样回退占位图标；补
  `.attach-thumb .ap-file-icon` 居中样式（原回退 span 只有内联宽高、无样式）。
- **灯箱**：text 附件点击改为文本块呈现（`pre.lb-text`，此前同样把内容摘要
  当 img src 破图）；图片灯箱占位/原图失败状态机——preview 失败等原图裁决，
  原图也失败才回退占位图标，preview 存活时原图失败不打断预览。
- 自测 342 项断言全过；浏览器 mock 实测：text chip 无破图、image chip 单缩略
  图、灯箱三态（文本块/正常图/损坏回退）全部符合预期。

## v0.4.0（2026-11-21）

多功能特性集（前后端，7 项）：多轮防抖合并发送、LLM 媒体实时上屏、后台回复
恢复、思考自动滚底、非流式配置适配、缓存/上下文统计栏、工具调用默认折叠。

- **多轮防抖合并发送**：输入区发送按钮左侧新增「并入下一条」按钮（手写 merge
  SVG 图标）——生成中（busy）也可把当前输入文本 + 就绪附件并入按会话的合并
  队列，队列消息以「待合并」徽标上屏、可单独移除；按原发送按钮/Enter 时队列
  各项与当前输入按空行拼接、附件拼接到队尾一次发出。合并发生在 composer 组装
  层，`sendMessage` 签名不变；成功后清队列、失败保留可重试。
- **LLM 媒体实时上屏**：back_queue 媒体帧（image/record/video/file，LLM 经
  send_message_to_user 发图/发文件）注册成功后逐帧发 SSE `media` 事件（载荷
  `{"attachment": public_meta}`，kind 归一 image|file，image 帧带 PIL 缩略
  preview）；前端流式占位内按 file_id 去重增量渲染附件，done 后透传进终态
  消息。任意后缀/无后缀文件按 file 卡片（名称/大小/mime）展示，图片可点开
  lightbox 预览。历史 part 与 save_bot_history 行为零变化。
- **后台回复支持**：`GET conversations` 非 legacy 项新增 `gen_id`（busy 时为
  进行中的 gen_id）；前端装载会话列表后对 busy 且有 gen_id 且本地无活跃 gen
  的会话自动 `setActiveGen` + `restoreStream`——关标签页/换浏览器回来不依赖
  sessionStorage 即可恢复订阅续流（服务端缓冲保留 ≥5 分钟，TTL 过期流 404
  时补拉一次最新历史 + 横幅提示）。生成任务本就在服务端与连接解耦，关闭窗口
  不中断生成。
- **思考内容自动滚到最新**：流式展开态（含手动点开）每次增量把
  `.reasoning-body` 滚到底（该容器本就有 max-height:320px + overflow-y:auto）。
- **非流式配置适配**：新增 `read_streaming_response(context)` 回读宿主
  `provider_settings.streaming_response`（桩/缺失兜底 True）作为注入
  `flags.enable_streaming`——原硬编码 True 等于强制流式，覆盖宿主配置；
  `GET config` 新增 `streaming_response` 透传；前端 `state.streamingResponse`
  装载，为 false 时流式占位等待行显示「{人格名} 正在回复中」。**升级行为
  变化**：宿主 `provider_settings.streaming_response` 默认 False，升级后插件
  默认显示「{人格名} 正在回复中」、回复生成完成后整段上屏，需逐字流式的
  用户请在宿主配置开启该项；官方 WebChat 不发送 enable_streaming（webchat
  场景恒流式），本插件与其语义有意不同。
- **缓存/上下文统计栏**：agent_stats 帧现额外发 SSE `stats` 事件
  `{cache_rate, context_tokens, max_context_tokens, input_cached, input_other,
  output}`（cache_rate = input_cached/(input_cached+input_other)，分母 0 为
  null；max_context_tokens 现阶段恒 null——宿主 per-provider
  max_context_tokens 不随 AgentStats 帧携带，前端有 noMax 兜底文案）；
  composer 顶部新增 `.stats-bar` 窄横栏（20px/11px/tabular-nums，:empty
  隐藏），显示「缓存 87% · 上下文 12.4k」。
- **工具调用默认折叠**：`createToolPanel` isOpen 初始 false，并移除 update()
  的自动开合逻辑（手动开合保留，RUNNING/DONE 头部可见）。
- **兼容性**：新增 SSE 事件类型 `media`/`stats` 与 REST 字段
  （`conversations[].gen_id`、`config.streaming_response`）均为增量字段，
  对独立端口与 bridge 两条传输链路无破坏性变更，旧前端忽略未知事件/字段。
- **i18n**：新增 `composer.mergeTip/queuedBadge/queuedRemove/replying` 与
  `stats.cache/context/contextNoMax`，zh/en 双语字典与 `.astrbot-plugin/i18n/`
  两侧键集合对齐；selftest 共 342 项断言全过。

## v0.3.6（2026-11-15）

用户显示名可自定义 + 宿主「用户识别」联动（前后端，1 新端点）。

- **新配置** `user_display_name`（string，默认 `USER`）：对话界面用户消息的
  显示名。前端经新增 `GET config` 端点装载（内嵌/独立端口共用，routes.py +
  standalone `_API_ROUTES` 各入一条；启动时拉取，改动后刷新页面生效）。
- **用户识别联动**：宿主 `provider_settings.identifier`（用户识别）开启时，
  插件命名空间 webchat 事件的 sender 身份被改写为配置名，随宿主
  `_append_system_reminders` 前缀进系统提示（"User ID: <名字>, Nickname:
  <名字>"），模型由此识别用户身份。实现为 main.py
  `@filter.platform_adapter_type(WEBCHAT)` 事件监听（ProcessStage 先于 LLM
  请求执行，不 yield 不停事件），核心逻辑在
  `pipeline_bridge.apply_sender_identity`（parse_umo 门控 + 桩环境降级）。
  **不改注入 creator**——宿主 webchat 适配器从队列 tuple 首元素同时派生
  sender 与 session_id/umo（webchat_adapter.py convert_message 实源），改
  creator 会搬家会话命名空间、断掉既有绑定，故走事件监听改写 sender 两字段。
- **i18n**：`msg.roleUser`（"USER"）保留为前端回退默认；配置名为空时回退。
- selftest 新增 9 项断言（C6a–f 联动语义 / E50–51 GET config / L-23 独立
  端口路由表），共 323 项。

## v0.3.5（2026-11-15）

独立端口登录卡的文案与表单布局微调（纯前端，无逻辑改动）。

- **文案**：登录卡提示语由「请输入访问密码（独立入口鉴权；留空密码时仅本机
  可访问）」改为「已配置访问授权码」；同步 `app.js` 兜底文案与 zh-CN / en-US
  双语字典（en 译作 "An access authorization code has been configured"）。
- **布局**：登录卡的密码输入框与「进入」按钮水平居中——表单改 flex 纵向布局，
  输入框 / 按钮等宽 `min(240px, 100%)`，窄屏自适应收窄；错误提示文案同步居中。

## v0.3.4（2026-11-14）

输入文字后发送按钮不点亮的修复（纯前端，1 文件）。

- **修复**：发送按钮的 `disabled` 只在 `updateButtons()` 里刷新，触发时机为
  附件变化 / store 通知（stream/conversations/ui/messages）/ 发送完成，而
  输入框的 `input` 事件此前只挂了 `autoGrow()`（调整高度）——文字从空到有
  不会经过任何一条路径，按钮永远停在旧态。回复完成后重新输入也表现为
  「有字但按钮灰」，日常靠 Enter 发送（`onSend` 实时算 `canSend`）掩盖了
  它；切语言 `emit("ui")` 顺带触发一次重算，即「切换中英文后就能发送」的
  现象。现 `input` 事件同时调 `updateButtons()`，图文混合粘贴的
  `insertTextAtCursor`（程序化改 value，不触发 input 事件）同样补齐；
  版本号 v0.3.3 → v0.3.4。

## v0.3.3（2026-11-14）

独立端口访问卡死在「连接宿主中 - 30%」的修复 + 登录期连接徽标误报（纯前端）。

- **修复（主）**：standalone 首次探测 `/api/health` 必然 401（未登录），前端转入
  登录分支调 `showLogin()`，但该分支从不淡出加载屏——登录卡
  （`.overlay-root.overlay-deep`，z-index 90）被全屏不透明加载屏
  （`#loading-screen`，z-index 100）完全盖住，页面上只剩永远停在 30% 的
  进度条，服务端无任何报错（日志为空属正常）。现给 `.overlay-deep`
  （唯一使用处即登录卡）提层至 z-index 110（高于加载屏 100、低于 toast 120），
  登录卡以 `--mask-deep` 罩在加载屏上呈现；登录成功遮罩移除后
  `loadData()` 的 40→100 进度继续可见。
- **修复（次）**：30s 心跳在未登录时照常 `ping()` `/api/health` → 必 401 →
  连接徽标误置「重连中」；且登录成功后 conn 不复位，徽标要再等 ≤30s 心跳才
  恢复「已连接」。现心跳（interval + visibilitychange）在 `needsLogin` 期间
  跳过，登录装载完成后立即 `ping()` 落定徽标；版本号 v0.3.2 → v0.3.3。

## v0.3.2（2026-11-14）

空态装饰图随「消息流宽度」设置拉伸变形的修复（纯前端，2 文件）。

- **修复**：空态插画（`empty-state.svg`，无会话/空会话两处）此前以
  仅含 `viewBox` 的 `<img>` 引入——SVG 无确定固有尺寸，flex 布局将其拉伸至
  容器全宽，随消息流宽度档位在 764/984/1200px 间跳动，构图全乱；
  现根节点补 `width="240" height="160"` 固有尺寸 + `.es-decoration` 显式
  `width: 240px; height: auto; flex: none`，三档位下装饰恒为 240×160
  （等比例、与宽度设置无关）；版本号 v0.3.1 → v0.3.2。

## v0.3.1（2026-11-14）

UI 设置宿主侧持久化（跨设备/跨入口生效）+ 附件按钮图标调整。

- **界面设置持久化到宿主**：新增 `GET/POST ui/settings` 端点（Dashboard 内嵌
  与独立端口两入口共用）——设置面板的全部自定义（头像开关、头像图、消息流
  宽度、紧凑模式、时间戳、TOKENS 用量、思考默认展开）现持久化到
  ``data/plugin_data/astrbot_plugin_webui/ui_settings.json``，任何设备/入口/
  浏览器打开都生效，不再局限于浏览器 sessionStorage（沙箱内嵌视图此前刷新
  即丢）；前端启动时拉取合并（宿主为准），本地 sessionStorage 仍作为会话级
  兜底，宿主不可达（mock/旧版后端）时静默降级；
- **头像文件化存储**：头像图不再存浏览器——上传的新头像统一命名为
  ``User_head.png``（用户）/ ``LLM_head.png``（AI）写入插件数据目录，
  **覆盖替换旧头像文件**；清除头像即删除文件；仅接受前端压缩产物
  PNG data URL（≤160px，防御上限 ≈1MB），设置 JSON 本身不落头像数据
  （读侧从文件回填），文件为唯一权威存储；
- **附件按钮图标**：输入框左侧附件按钮由「图片」图标改为「链接」图标，
  语义覆盖「上传附件（含图片与文本文件）」，不再暗示仅支持图片；
- mock 模式同步模拟 `ui/settings` 端点（内存文件层往返，`?mock=1` 可验收
  持久化交互）；版本号 v0.3.0 → v0.3.1；后端新增纯逻辑持久化层
  （`core/uistore.py` 增设「UI 设置与头像」节，原子写 + Windows 重试，
  自测覆盖）。

## v0.3.0（2026-11-14）

UI 界面批量改进（7 项）：Markdown 渲染、人格名标签、折叠布局修复、空态简化、
粘贴附件、消息头像与界面设置面板。后端零改动（纯前端 `views/chat/` + i18n）。

- **Markdown 渲染（LLM 回复与用户输入）**：新增 `views/chat/js/markdown.js`
  轻量渲染器——全程 DOM 构建、零 `innerHTML`（沿用项目安全铁律），URL 过协议
  白名单（http/https/data:image/mailto）；支持标题、列表（一层嵌套）、围栏
  代码块（语言标签）、引用、表格、分隔线、行内代码/粗斜体/删除线/链接/图片/
  自动链接；流式期间 markdown 重渲染经 rAF 合帧（text_delta 高频下只渲染最新
  一帧），呼吸光标跟进到最后一个文本块内；
- **AI 消息标签显示人格名**：消息 meta 行的 "AI" 改为当前会话人格名
  （无人格时回退 "AI"）；
- **侧栏折叠布局修复**：折叠类改挂 `#app`（原实现只把 `#sidebar` 宽度归零，
  网格列仍占 280px 导致对话区停在原地）——桌面端折叠时对话区/输入区真正
  扩展占满；手机端竖屏（≤900px）侧栏改为抽屉浮层：默认收起，点右上按钮滑出，
  选中会话/人格或点击遮罩自动收起；
- **无会话空态简化**：移除「开始对话」人格速选卡，仅提示「暂无对话」；
  发送消息即以宿主配置的默认人格自动建会话（原有行为，保持）；
- **Ctrl+V 直接粘贴附件**：输入框与全文档两级 paste 监听进入既有附件管线
  （白名单/压缩/预览条）；剪贴板文件无名时按 MIME 兜底命名；图文混合粘贴
  保留文字部分插入输入框；
- **消息头像（默认隐藏）**：设置面板开启后，AI/用户消息行显示头像——自定义
  头像图优先，未上传时 AI 显示人格名首字徽标、用户显示图标；
- **界面设置面板**：顶栏新增设置按钮，可自定义——头像开关与用户/AI 头像上传
  （160px PNG 压缩存储）、消息流宽度（标准 860/宽 1080/全宽）、紧凑模式、
  时间戳开关、TOKENS 用量开关、思考内容默认展开；设置持久化于
  `sessionStorage`（沙箱下自动退化为内存）；
- i18n 双字典同步新增 23 键；mock 模式新增 Markdown 演示消息（本机 `?mock=1`
  视觉验收用）；版本号 v0.2.0 → v0.3.0。

## v0.2.0（2026-11-14）

架构重构：插件退化为「纯前端 + 宿主管道对接层」。对话不再由插件直调 Provider、
自管人格/历史/工具循环，全部托管给 AstrBot 内置消息管道——插件只做
「webchat 队列注入 + back_queue 消费」，请求拼接、人格解析、历史、工具循环
全部归还宿主（前端 REST/SSE 契约逐字段保持，新增可选字段见下）。

- **工具调用 / 记忆 / RAG 全面生效**：宿主已注册的全部 LLM 工具与 MCP 工具在
  本 UI 对话中可用，工具调用折叠块照常实时展示「工具名 → 参数 → 结果」；
  长记忆、知识库（RAG）等依赖消息管道的插件在本界面照常触发——v0.1.x
  「直调不走管道」的已知限制解除；
- **LLM 错误以 bot 文本透传**（与官方 WebChat 一致）：Provider 错误作为一条
  bot 文本消息出现在对话里（如「LLM 响应错误: …」），不再有插件侧 fatal
  error 事件；发送前置校验（会话不存在等）仍返回 4xx；
- **旧版会话只读归档**：v0.1.x 产生的会话更新后保留为只读归档——列表带
  「旧版」徽标，可查看历史、可删除归档，不可继续对话，不做迁移；
- **附件存储位置变化**：上传附件改存宿主附件目录 `data/attachments/` 并注册
  宿主附件数据库（与官方 WebChat 同一存储），插件侧保留限额/白名单/索引；
  宿主 bot 侧发出的图片/文件同样进助手消息附件展示；
- **文本附件不再全文注入 prompt**：v0.2 起文本附件作为 file part 交宿主管道
  处理（不再拼接进本轮消息全文）；界面预览超过 `upload_text_max_kb` 仍截断；
- **配置项 `tool_loop_mode` 移除**：工具循环完全复用宿主 tool_loop，该配置项
  从 schema 中删除，更新后配置面板自动生效；
- 会话管理（新建/改名/删除/首条消息自动改题）与历史读取映射宿主
  ConversationManager 与平台历史，权威历史与官方 WebChat 同源；
- 前端新增增量能力：legacy 会话「旧版」徽标与续写禁用、助手消息附件渲染，
  i18n 双字典补齐对应文案。

**升级注意（v0.1.x → v0.2.0）**：

1. **旧会话变只读归档**：更新后 v0.1.x 的会话自动变为只读归档（「旧版」徽标），
   如需继续对话请新建会话；
2. **`tool_loop_mode` 配置移除**：已保存配置中的该项失效，从配置面板移除，
   无需手动清理；
3. **附件存储位置变化**：新附件存放于宿主数据区 `data/attachments/`；
   v0.1.x 时代存于 `data/plugin_data/astrbot_plugin_webui/uploads/` 的旧附件
   仅随归档历史引用展示，删除归档会话只清插件索引、不触宿主附件目录。

## v0.1.1

修复「无法加载 webUI 且日志无报错」的可诊断性问题（对照 AstrBot v4.29.4 源码
逐环节核查：插件视图发现/内容服务/bridge SDK 注入/父页面 postMessage 协议/插件
API 挂载均与宿主一致；前端在本机仿真宿主（UserPlan/debug/hostmock，复刻 v4.29.4
的 iframe sandbox、SDK 注入、安全响应头与 bridge 协议）实测 bridge 模式与
fallback 模式均完整渲染。症状根因不在代码，而是**独立端口默认关闭时打开
`http://<host>:6186` 连接被拒绝、且插件对「入口未启用」零日志输出**，用户无从
判断）：

- **独立端口默认改为开启**（`standalone_enabled` 默认 `true`）：安装即可直接
  打开 `http://127.0.0.1:6186/`；未设密码时仍仅允许本机 127.0.0.1/::1 访问，
  局域网访问需设置 `standalone_password`（安全默认不变）；
- **入口状态全程可见**：启动时无论独立端口「已启动 / 启动失败 / 未启用」，
  日志均有对应 INFO/WARNING 行注明原因与可用入口（未启用时注明应改用内嵌
  视图或开启配置），并记录宿主版本与内嵌视图能力（< 4.29 明示不可用），
  不再出现「日志一片空白」；
- **未设密码时的远程登录报错改为可行动文案**：明确提示「未设置访问密码，仅
  允许本机访问；远程访问需设置 standalone_password 并重载插件」，替代笼统的
  「密码错误或无本机访问权限」；
- **README 全面重写（面向大众）**：预览图 + 特性表 + 与内置 WebChat 对比表 +
  三种安装方式 + 快速开始 + 常见问题 FAQ + 故障排查对照表；开发向内容收进
  折叠区；
- **绑定正式仓库**：`metadata.yaml` 的 `author: AiE1487`、
  `repo: https://github.com/AiE1487/astrbot_plugin_webUI`（替换占位值
  `your-name`）；新增 `LICENSE`（MIT）文件，含第三方致谢声明。

## v0.1.0

首个发布版本（M1–M4 全量实现；功能验收需真实 AstrBot 环境，见 README 真机验收清单）。

- **对话与流式**：直调 Provider `text_chat_stream` 流式生成；SSE 事件
  （reasoning_delta / text_delta / done / stopped / error）按 seq 全量重放 +
  实时推送，缓冲保留 ≥5 分钟，刷新/断线后续流；同会话 single-flight（409
  `session_busy`）与全局并发上限（409 `concurrency_limit`，默认 2）；停止按钮
  先落终态再 cancel，保留已生成部分；历史双写（宿主 `conversation_manager`
  权威历史 + 插件侧每会话一份富历史 JSON，原子写）；
- **附件**：图片（png/jpg/jpeg/webp/gif）+ 文本文件（白名单后缀可配）；前端
  canvas 压缩长边 ≤2048（GIF 跳过）；图片进 `image_urls`，文本内容以
  `<attachment>` 区块注入 prompt（超 200KB 截断提示）；图片超限 413 拒收、
  文本落盘 16MB 硬上限；图片 preview 缩略（Pillow 缺失自动回退原图）；孤儿
  附件 24h 后台清理，删除会话级联清理附件；
- **工具调用**：`tool_loop_mode` 开关——`stream`（默认，自实现流式工具循环，
  正文保持流式）→ 不可用时自动降级 `loop_agent`（宿主 tool_loop_agent 逐步
  循环）→ 再降级无工具单轮（附非致命提示）；人格 `tools` 语义
  （None=全部 / []=禁用 / 列表=白名单）；UI 折叠块实时显示工具名、参数、结果
  与耗时，单次生成最多 8 轮；
- **双入口**：Dashboard 内嵌 Plugin Views（复用登录态；注入 bridge 401 时
  自动切换自研 postMessage 客户端兜底）+ 独立端口页（aiohttp，密码 + Bearer
  token，连错 5 次锁 60 秒，空密码仅允许 127.0.0.1，忽略转发头防伪造），
  两入口共用同一套 service 与会话池；
- **UI**：类 SillyTavern 布局 × 明日方舟官网风设计 token（深色 + 青色主视觉）；
  加载屏、思考折叠区（流式自动展开/收起）、工具折叠块、附件预览与 lightbox、
  页内自绘对话框（沙箱无 alert/confirm）、断线重连横幅、mock 模式
  （`?mock=1` 本机无宿主预览）；i18n 中文/英文（99 键两侧对齐）；
- **配置**：9 项 `_conf_schema.json`（独立端口开关/端口/密码、全局并发上限、
  图片与文本附件限额、思考区默认展开、文本附件白名单、`tool_loop_mode`），
  除注明需重载的三项外实时热生效；
- **已知限制**：直调 Provider 不经过消息管道，记忆类管道插件在本 UI 对话中
  不触发；工具循环方案 A 依赖宿主内部 API，未真机核实（probe 脚本
  `tests/probe_toolloop.py` 随仓库提供、不进 zip）；`metadata.yaml` 的
  `author` / `repo` 为占位值 `your-name`（v0.1.1 已替换为正式仓库）；ruff 未运行
  （本机环境无 ruff）。
