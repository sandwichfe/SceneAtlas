# 出图台 UI 优化清单

> 面向后续维护者。记录「出图台」在布局、样式、交互上的问题、改法与推进顺序。
> 代码位置：`assets/studio.js` 的 `SaStudio.mount()`（公共件在 `assets/core.js`，样式在 `assets/app.css` 的 `pl-*` 段）。
> 改这块前先读一遍，避免把已经踩过的坑再踩一次。

## 1. 目标与边界

出图台是「不挂作品、写提示词就出图」的一级视图，历史是全局的。它的核心任务是三件事：

1. 写提示词 → 出图，路径要短
2. 出图中要知道「在出什么、还有几个、大概多久」
3. 出完能对比、能复现、能带走参数

不追求做成通用 ComfyUI 客户端：不加模型切换、LoRA、ControlNet 这些参数面板，
参数仍然只来自「设置里的模板」+ 本次的宽高 / 数量。

## 2. 现状诊断（改之前）

一句话：**内容质量不错，但被塞进了一张 760px 的窄表单里。**

- `.studio-body` 固定 `max-width: 760px`，宽屏左右各空 340px；出图与历史必须二选一（tab）
- 结果卡排在提示词框上方且 `max-height: 300px`，出完一张图就把尺寸/模板控件挤出首屏
- 出图过程中主区域没有任何反馈，只有顶部一条细虚线队列条
- CSS 里备好了完整骨架卡（`.pl-skel`，含 `--pl-ratio` 占位与移动端限宽），JS 里一次都没用过
- 取消入口只藏在历史页每一行里；主按钮提交后 1 秒就恢复「出图」，看不出还在跑
- 手机端 `.pl-direct` 仍是「textarea + 按钮」并排，输入框被挤到 250px 左右
- 队列状态在三个地方重复表达：队列条、tab 角标、历史 pending 区

## 3. 参考对标

| 站点 | 借鉴的点 |
|---|---|
| Krea / Playground | 桌面左参数栏 + 右画布，提示词条常驻底部；参数折叠成一行摘要 |
| Leonardo | 队列条常驻、每条带进度；比例用带形状的 chip |
| Midjourney web | 结果网格 + hover 操作；reroll / 同 seed 重出 |
| Civitai / Tensor.art | 历史用网格而不是列表，批量按网格成组 |
| ComfyUI | 队列有明确的「正在跑 / 排队中」和停止按钮 |

## 4. 分波次推进

### P0 · 布局骨架（第一波，本次已做）

- [x] 宽屏（≥1024px）双栏：左「提示词 + 参数」、右「结果 + 历史」；窄屏保留两个 tab
- [x] 「最近出图」与骨架卡在两种布局里是同一份 DOM，切换断点时整体搬位置，状态不丢
- [x] 接上骨架卡：提交后按本次宽高比占位，1s 刷新阶段与用时，出完原位换真图，列表不跳
- [x] 失败在结果位留一张可重试的卡（`.pl-fail`），而不是只弹一个会消失的 toast
- [x] 队列条加「停止」，取消正在跑的那一个，不用去历史里找
- [x] 提示词框改竖向：快捷键提示 + 占满整行的主按钮，手机端不再并排挤宽度

验收：1440×900 下左栏 380px、右栏自适应；出图时右栏出现与所选比例一致的骨架；
点「停止」任务被取消且骨架收起；375px 宽下按钮整行、tab 仍在。

### P1 · 参数与结果表达（第二波，本次已做）

- [x] 参数区收成「比例形状 chip + 一行摘要」，分辨率 / 数量 / 宽高 / 模板点开才展开
- [x] 比例 chip 改成形状 chip（按真实比例画矩形），比 `16:9` 文本更快认出构图
- [x] 宽高输入 `blur` 时就对齐 64 并钳在 256-2048，展开区里写明规则
- [x] 详情弹窗里批量结果由扇形改网格（2×2 / 3×2）；扇形只留在「最近出图」做装饰
- [x] ~~空状态给 4 条示例提示词 chip~~ 上线后判定没用，已移除（见第 10 节）
- [x] 历史支持列表 / 网格切换（只切 class，行仍是同一份 DOM）
- [x] 提示词历史：`↑` 调出上一条 / 继续往前翻，`↓` 往回收，localStorage 存最近 20 条
- [x] 详情弹窗加「同 seed 重出」，用于复现某一批

### P2 · 打磨（第三波，本次已做）

- [x] 删除 / 取消确认统一走 `openModal`（`confirmModal`），删除给 3 秒撤销 toast
- [x] `paintHistory` 删除后记录 `scrollTop` 再还原，不再弹回顶部
- [x] 轮询：前台 2s、后台 10s；`pendTickOnce` 改认 `studioActive`，不再依赖 `APP.mode`
- [x] a11y：图标按钮补 `aria-label`，输入框 / 弹窗补 `:focus-visible`，textarea 焦点加外环
- [x] 状态合并：去掉 tab 角标和标题里的「N 个进行中」，只在队列条（概要+停止）和历史任务行（明细）表达
- [ ] 标签字号 10.5px → 11.5px；`mini-btn` 触控目标 ≥32px（留给下一轮，涉及全局按钮尺寸）

## 5. 顺手修复清单

| 问题 | 位置 | 处理 |
|---|---|---|
| `.pl-skel*`、`.pl-fail` 是死样式（JS 无引用） | `app.css:1091-1125` | 已接线：骨架卡 + 失败卡 |
| 手机端提示词框与按钮并排 | `.pl-direct` | 已改为竖向 |
| 主按钮提交后无运行态 | `genBtn.onclick` | 由队列条 + 骨架承担（按钮保持可点，允许连续提交） |
| 宽屏下 `#plLast` 的「到出图历史」无处可去 | `paintLast` | 宽屏隐藏该按钮 |
| 时间 / 阶段文案在骨架与任务行各写一遍 | — | 复用 `pendStageText` / `elapsedText`，不另起一套 |
| 骨架每秒重建会重启动画 | — | 只在比例变化时重建 DOM，其余只改文本 |

## 6. 关键决策

**为什么最后拆成了独立页 `studio.html`？** 后端本来就支持（`/api/custom/*` 与作品无关、
静态目录直接挂载），问题从来不是接口，而是逻辑全在 `app.js` 里，复制一份就要双改。
做法不是复制而是抽组件：公共件（DOM 工具 / toast / 弹窗 / 大图预览 / 调用日志 / 尺寸换算 /
全局设置）进 `assets/core.js`，设置弹窗进 `assets/settings.js`（两页共用），出图台主体进
`assets/studio.js` 的 `SaStudio.mount()`，两个页面共用同一份 `assets/app.css`。
设置仍是全局的（后端 `data/settings.json`）：两个页面都能就地打开设置弹窗，
出图台另在进入页面、以及重新获得焦点时各读一次，在别处改完模板切回来也能生效。

**为什么主按钮在出图中仍可点？** 这是有意设计：提交即返回，用户可以接着写下一条
（见 `app.js:3112` 的注释）。运行态交给队列条和骨架卡表达，把主按钮禁用反而挡住了连续创作。

**为什么窄屏仍保留 tab？** 手机上一屏塞不下「控制 + 结果 + 历史」，硬堆叠会让提示词框
被挤到需要滚动才能看到。断点取 1024px：低于它时信息密度撑不起双栏。

## 7. 第一波改动落点

| 文件 | 改动 |
|---|---|
| `assets/app.js` | 新增 `#plSkel` / `#plStageSlot` / `.pl-prompt-foot` 标记；`applyWide()` 按断点搬 DOM；`paintStage()` / `paintStageFail()`；`paintPending` / `refreshPendRows` 接入结果位；队列条加「停止」；`studioResume` 宽屏补历史页 |
| `assets/app.css` | `.pl-direct` 改竖向 + `.pl-prompt-foot` / `.pl-kbd`；`.pl-skel-wrap` / `.pl-stage-slot` / `.pl-fail-acts`；`.pl-shell.wide` 双栏与参数两列网格；手机端主按钮整行 |
| `index.html` | 静态资源版本号 `app.css?v=35` / `app.js?v=42` |

验证：`node --check assets/app.js` 通过。浏览器里的实际观感（1440 / 1024 / 375 三档）
需要打开页面确认——本次没有自动化 UI 测试。

## 8. 第二波改动落点

| 文件 | 改动 |
|---|---|
| `assets/app.js` | 参数区重排（`.pl-params` / `#plSummary` / `#plMore` / 形状 chip）；`paintSummary()` 与各处联动；宽高 `blur` 对齐；`#plIdeas` 示例词；`rememberPrompt()` + `↑/↓` 翻历史；历史列表/网格切换（`histView`）；详情弹窗改 `batchGridHtml()` 并加「同 seed 重出」；`submitTask` 新增 `seed` 参数 |
| `assets/app.css` | `.pl-ideas` / `.ratio-chip` / `.pl-summary` / `.pl-more` / `.pl-size-note`；`.pl-hist.grid` 网格视图与角标；`.pl-batch-grid` |
| `index.html` | `app.css?v=36` / `app.js?v=43` |

两个数据都存浏览器，不落 settings.json：

- `sa.promptHist`：最近 20 条提示词（去重，最新在前）
- `sa.histView`：`list` / `grid`

注意：`submitTask` 的 `seed` 只在「同 seed 重出」时传，其余路径仍是 `null`（后端按毫秒生成），
保证正常出图不会因为复用种子而出重复图。

验证：`node --check assets/app.js` 通过；仍未做浏览器实测。

## 9. 第三波改动落点

| 文件 | 改动 |
|---|---|
| `assets/app.js` | `toast()` 支持 `{ text, fn }` 撤销按钮并返回元素；新增 `confirmModal()`（`openModal` 支持 `danger` 按钮与关闭按钮 `aria-label`）；删除改为延后 3.2s 真删 + 撤销；`cancelJob` 拆成确认 + `doCancelJob`；轮询改递归 `setTimeout`（前台 2s / 后台 10s），用 `studioActive` 替代 `APP.mode`；去掉 tab 角标与「N 个进行中」；删/取消/收起按钮补 `aria-label` |
| `assets/app.css` | `.btn.danger` / `.confirm-text` / `.toast.has-act` / `.toast-act`；`:focus-visible` 焦点环；textarea 焦点外环；删掉 `.pl-tab-badge` |
| `index.html` | `app.css?v=37` / `app.js?v=44` |

**延后删除的取舍**：点删除先只从列表摘掉，3.2 秒后才发 DELETE。这样「撤销」才成立——
后端删的是记录和文件，一旦发出就找不回。代价是这 3 秒内关掉页面，删除不会生效（图还在）。
两条路都有代价，这里选了「宁可不删，也别删错」。

**轮询为什么改递归 `setTimeout`**：`setInterval` 的间隔是固定的，想按页面可见性切换
2s / 10s 只能每次判断再跳过；递归 `setTimeout` 每次 tick 结束再决定下一次等多久，简单且准。
另外 `studioActive` 是视图自己的开关，`studioResume` / `studioPause` 负责置位，
以后真抽成独立页时只改这一处判断。

## 10. 第四波（体验微调）

- [x] 移除空状态的 4 条示例提示词（`#plIdeas` / `.pl-ideas` / `.pl-idea` / `syncIdeas()`）：
  实际用起来是摆设——出图台的开场不是「不知道写什么」，而是已经在别处想好了词。
  占一屏高度还抢提示词框的空间，一并删掉
- [x] 出图历史加「↑ 顶部」：`position: sticky` 在滚动容器底部，滚过 320px 才出现，
  点一下 `scrollTo({ behavior: 'smooth' })` 回顶；重画历史 / 切回历史页都会重新判断显示

| 文件 | 改动 |
|---|---|
| `assets/app.js` | 删示例词相关代码；新增 `#plHistTop` 与 `syncHistTop()`（scroll、`paintHistory` 里各调一次） |
| `assets/app.css` | 删 `.pl-ideas` / `.pl-idea`；新增 `.pl-hist-top` |
| `index.html` | `app.css?v=38` / `app.js?v=45` |

## 11. 移动端布局修复（按钮被挡住 / 参数行大空白）

**症状**：手机上展开「分辨率 / 一次出几张」后，「出图」按钮消失，位置被比例 chip 和参数块占了；
展开区里每一行之间还有 100px 左右空白。

**原因一：按钮被挤出盒子。**
`.pl-direct` 是 `flex: 1 1 auto`，pane 高度不够时它会被压缩到 `min-height:116px`；
但里面的 textarea 有 `min-height:120px`，按钮只能排到容器外面。`.pl-params` 在 DOM 中更靠后，
绘制时压在按钮上面，于是按钮看起来「消失」了。键盘弹出会缩短 pane 高度，触发同样的压缩。
修法：`.pl-direct` 改 `flex: 1 0 auto`——只长不缩，放不下让 pane 自己滚。

**原因二：行内 flex-basis 在竖排里变成了高度。**
参数行的列宽以前写成行内 `style="flex:0 0 96px"`。手机媒体查询把 `.mrow` 改成
`flex-direction: column` 后，这个 flex-basis 直接当高度用，于是 96 / 116 / 140px 的行高
把展开区撑出一堆空白。
修法：列宽挪到 `.pl-f-count` / `.pl-f-wh` 类（`.pl-more .mrow > .mfield` 统一可伸缩），
手机端再加一条 `.pl-more .mrow > .mfield { flex: 0 0 auto; }`。

**顺带**：`promptBox` 聚焦时用 `visualViewport` 量一下「出图」按钮是否被键盘盖住，
盖住就把 make pane 往下滚一点（只在 ≤720px 生效）。

验证方式：用无头 Edge 在 390×700 下渲染同样结构量 `getBoundingClientRect`——
修复前 `.pl-direct` 高 116、按钮 y=233 而 `.pl-params` y=234（完全重叠）；
修复后 `.pl-direct` 高 200、按钮 y=271 结束于 305，`.pl-params` 从 318 开始，无重叠。

## 12. 第五波：出图耗时

**记什么**：`images.meta.elapsed`（毫秒），worker 里每张图从「提交这张」到「取回图片」计时，
和已有的 `meta.params` 参数快照一样跟着图片落库。不新增表、不改接口——历史列表本来就带 `meta`。

**为什么是每张而不是每批**：一批多张是串行出的，每张耗时本来就不同（模型预热的第一张明显更慢）。
记每张，总耗时 = 各张相加、平均 = 总耗时 ÷ 张数，两个数都能算出来；反过来只记总耗时，
就再也拆不出单张。老图没有这项，前端只收有值的再算平均，不会被旧图摊薄。

**为什么不含排队等待**：计时从本张提交开始，前面排队的任务不算进来。
否则「耗时」会跟着队列长度变，同一套参数在忙时看是 3 分钟、闲时看是 20 秒。

**显示位置**：
- 历史行：标签行加 `耗时 Xs`（多张时再加 `均 Ys/张`），和比例 / 尺寸 / 模板同一套胶囊
- 详情弹窗：总耗时 / 平均耗时 / 每张耗时（`1. 8.2s · 2. 8.4s`）
- 「最近出图」卡：头部时间后面补 `· 耗时 Xs`

| 文件 | 改动 |
|---|---|
| `server/worker.py` | 每张循环开头 `t_img`，落库前写 `meta.elapsed` |
| `assets/app.js` | 新增 `fmtDur()`；`groupImages()` 收 `g.elapsed`；新增 `durTags()`；`histRowHtml` / `openImageDetail` / `paintLast` 接上 |
| `assets/app.css` | `.pl-tag.time` / `.pl-tag.time.avg` |
| `index.html` | `app.css?v=41` / `app.js?v=48` |

### 下载文件名

`出图_<seed>.png` → `<工作流名>_<年-月-日>_<时-分-秒>[_序号].png`，一批多张再加 `_1` / `_2`（如
`SDXL写实_2026-12-08_14-30-25_2.png`）。四个取舍：

- **年在前、日期用连字符**：按名字排序天然就是时间顺序；`2026-12-08 14:30:25` 的读法最直观，
  而冒号不许进文件名，所以时分秒也用连字符，日期与时间之间用下划线分段
- **时间取下载那一刻**，不是出图时刻：连下几批时不会撞名；一批共用一个时间戳，靠序号成组
- **模板名要洗一遍**：模板库允许 `SDXL / 写实` 这种带斜杠、空格的名字，Windows 不许 `\ / : * ? " < > |`，
  统一换下划线并截断到 60 字，否则浏览器会自己乱改甚至丢掉后缀
- **没选模板（跟随设置）** 时设置里那份没有名字，统一叫 `默认模板`

### 出图中那一行丢了选中的模板名

**症状**：在出图台选了一个具名模板，任务还在「出图中」时行上却写「设置里的模板」，
比例标签也不见了；出完图落进历史又正常。

**原因**：`pollPending()` 把后端返回的进行中任务重新拼成前端对象时漏了两个字段——
`ratio` 和 `workflowName`。提交那一刻的乐观行带着它们，看着是对的；第一轮轮询
（提交后立刻发一次）一回来就把这行换成缺字段的版本，`paramTags()` 只能走
「设置里的模板」这条兜底，比例标签也一并消失。

**修法**：补上这两个字段即可。尺寸本来就在 opts 里（出图台提交时一定带宽高），
所以只回 opts 原样值，不额外算「设置 + 本次覆盖」——那套合并逻辑留给 worker，
展示层跟着 opts 走就够，不必再维护第二份。

| 文件 | 改动 |
|---|---|
| `assets/app.js` | `pollPending()` 的行对象补 `ratio` / `workflowName` |
| `index.html` | `app.js?v=53` |

> 中途试过「后端算好实际模型 / 尺寸回给前端」的方案（`effective_image` +
> `comfy.template_model` + `params.modelUsed`），显示上更准但链路太长，已按需求回退。
