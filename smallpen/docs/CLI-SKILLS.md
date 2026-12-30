# CLI 与场景 Skill

SmallPen 是通用设计画布和素材工具。设计包是一组 HTML 文件，AI 直接编辑；CLI 负责检查、查看、导出和报告改动，Skill 提供场景里的使用规则。

## CLI

换机器或升级后用 `smallpen version --json` 核对 `contractRevision` 和 `checkOptions`。同一个版本号可能有不同构建。旧版没有这些字段时，用 `smallpen schema command check --json` 查支持的参数。

AI 不安装 Skill，也能通过 `help` → `help OBJECT` → `help OBJECT ACTION` → 返回的 schema 查询独立学会 CLI。文件格式由 `help rules format`（文件、元素、属性、尺寸）和 `help rules classes`（Token 变量和 class）说明，完整规范见 [HTML-FORMAT.md](HTML-FORMAT.md)。

`init PATH` 创建空白包：`index.html` 和 `tokens.css`，没有 Token、组件和页面。成功后保存顶层的 `revision`。已有目标不会被覆盖；目标包可读时，错误中的 `error.details.currentRevision` 可用于核对版本。公开入口不收集业务问卷。

每次改完文件运行 `smallpen check PACKAGE`：每个问题一行，带文件、行、列和改法；有错误时退出码为 1。`check` 同时是闸门：通过的版本被接受；有错误时，不出错的改动照样接受，出错的文件被拒绝，`check --revert` 把它们恢复成已接受版本（多个 AI 并发时用 `--file PATH` 只退回自己的文件）。`--render` 再加上渲染检查。`check` 报出的 revision 会被记住，之后可用 `changes --since` 问这之后改了什么，包括人在 App 里的修改。

普通 `check --json` 在顶层返回 `writeState`、`changed`、`changedFiles`、`previousRevision` 和 `contentRevision`。首次建立基线会返回 `baselineCreated: true`，这一步没有改写源文件。此时 `previousRevision` 为 `null`。通过检查后保存 `revision`，部分通过时保存 `acceptedRevision`。即使有错误，`contentRevision` 也涵盖本次检查的 HTML、CSS 和素材。用 `cliVersion` 核对 CLI 版本，用 `contractRevision` 和安装的 Skill 核对命令契约，无须每次再查版本。

普通检查可加 `--if-revision REV` 限定上次接受的版本，或加 `--if-content HASH` 限定检查时磁盘上的内容。每次新操作指定新的 `--request-id ID`。重试同一操作时沿用 ID 和参数。命中时返回 `replayed: true`，不会重复写入。`originalResult` 给出首次写入状态和文件数量，路径过多时另报省略数。不同操作复用同一个 ID 会收到 `request_conflict`。

| 要保护的内容 | 参数 | 值从哪里取 |
|---|---|---|
| 上次接受的版本 | `--if-revision` | 上次通过检查的 `revision` 或部分通过的 `acceptedRevision` |
| 磁盘上刚读到的文件 | `--if-content` | 不带草稿的 `view` 顶层 `revision` 或 `check` 的 `contentRevision` |

文件编辑后，这两个值可能不同。还没有已接受版本时，先用 `--if-content`。检查通过后再保存基线。草稿的布局版本只用于预览。

每个包的本机历史缓存保留最近 64 份详细回执，自定义回滚 ID 超出窗口后仍会保留已用标记。即使两次错误编辑的内容完全相同，先前已结束的检查也不能取得新一轮回滚授权。更换环境、删除缓存或使用旧版已淘汰的 ID 时，无法依赖旧记录。同一路径换了包 ID 时，先对新包运行一次通过的检查。

同一用户在本机的同一个私有临时目录下共享已接受版本的摘要和回滚标记。可恢复的文件内容保存在历史缓存中。一个缓存恢复了文件，另一个缓存不能再用此前的授权恢复下一次相同编辑。手动替换文件后，即使内容相同，也可能需要重新检查。旧版授权缺少文件身份信息时，请重新检查。跨机器、跨临时目录或清理缓存后，先在当前环境确认基线。若本地 `acceptedRevision` 与 `observedRevision` 不同，切换到包含新版的历史缓存或先修好文件再检查。

命令报错时读取 `error.writeState`。文件检查和渲染分两步执行，渲染失败时，文件可能已经恢复或通过检查。带请求 ID 的重试还会在 `error.details` 中说明 `replayed`、`originalResult` 和 `acceptedRevision`。

`check --draft` 不写入正式包，也不更新回滚基线。图片路径按草稿放在 `pages/` 下解析，例如 `../assets/logo.png`。JSON 回执标记 `writeState: not-applied`，并分别列出 `draftErrors` 和 `packageErrors`。如果只有正式包报错，请先检查包内源文件。这里的 `issues` 只列草稿自身的问题。

| 状态 | 如何继续 |
|---|---|
| `committed` | 已更新回滚基线或恢复文件。核对 revision 和文件清单，避免重复回滚。 |
| `unchanged` | 本次无需重新写入。仍需核对包内其他错误和警告。 |
| `not-applied` | 本次没有写入。阅读错误或只读提示，修正后再试。 |
| `unknown` | 无法确认全部操作的结果。先检查文件和 `error.details.written` 中已知的产物。请求发出后断连不会自动重放。 |

获得回滚授权后，使用 `gate.revert.argv` 并追加 `--file PATH` 限定文件。JSON 回执里的命令自带 `--json`，还包含版本、内容摘要和请求 ID。生成的命令只对应当次拒绝的改动。请使用同一构建执行回滚，保留完整的 `revert/v2/` 前缀。不支持文件身份校验的旧版会拒绝此 ID。已完成的旧回滚仍可用原 ID 重试。带两项版本条件的回滚保留裸 UUID 兼容旧命令，手动请求可使用 `job-` 前缀。文件变动会返回 `stale_content`，已接受版本变化会返回 `stale_revision`，回滚请求失效会返回 `stale_revert`。遇到其中任一种，先去掉 `--revert` 重新检查，核对新命令和文件清单。不要把旧命令改成裸 `--revert` 重试。如果其他文件仍有错误，即使指定文件已恢复，退出码仍为 1。

收到 `stale_content`、`stale_revision` 或 `stale_baseline` 时保留现场，检查他人的改动和历史缓存。基线冲突时从 `error.details.issues` 获取具体文件错误。

带 `--render` 时，`ok` 表示文件检查结果，`renderOk` 表示渲染检查是否完整执行。即使完整执行，也要检查 `render.visualStatus`、`render.issueCount` 和 `render.coverage`。`--limit 0` 时 `render.issues` 为空。没有渲染目标时 `renderOk` 为假，`visualStatus` 为 `not-checked`。`--all-themes` 的组合名若已超出单份报告的容量，会返回 `theme_matrix_too_large`，此时请用 `--theme` 选定组合。带请求 ID 的检查会在本地历史目录缓存近期完整且无需外部报告文件的渲染结果，每个包合计最多 256 KiB。版本、构建、请求和报告格式匹配时可复用，返回 `renderReplayed: true`。升级前创建的分页或超时请求，先按原参数重试一次以验证旧回执。翻页时保留相同请求 ID，调整 `--limit` 和 `--offset`。超时后可沿用该 ID 并调高 `--target-timeout`。超时、有跳过项或中断的报告不会复用。

`--revert` 只恢复被拒绝的改动。`gate.revertStatus` 为 `reverted`、`partial` 或 `unchanged`，逐项核对 `gate.reverted` 和 `gate.note`。有效的编辑仍可通过检查。超长输出按 `resultFile.path` 读取完整清单。

`changes --since REV` 比较两版设计的净差异，`mode` 为 `diff`。不传 `--since` 时 `mode` 为 `history`，只列已记录的保存批次，直接编辑文件不会生成批次。`--limit 0` 仅查询数量，`hasMore` 为假。分页时保持筛选条件，用 `--offset` 前进，若版本变化则从头读取。

`view --pages` 可按页取图，输出序号沿用完整清单。单图和单张线框图需要完整返回，不能用 `--limit` 或 `--offset`。`--scale` 仅对 PNG 和 HTML 评审生效。问题检查用 `--limit 0` 只统计，仍需核对 `issueCount` 和 `coverage`。完整问题报告沿用原有行为，同时传 `--full` 和正数上限时会返回全部问题并附 `paginationNote`，要分页请去掉 `--full`。

批量预览 PNG 和线框图时，用 `selection.themes` 核对生效主题。PNG 的 `items[].renderHash` 是各文件的 SHA-256。只根据文件名或页面名称无法判断图片是否更新。回执过长时通过 `resultFile.path` 读取完整列表。

自动生成的临时文件每次调用都有新路径，回执会标记 `temporary: true`。指定 `--output` 的 PNG、文本、证据和 Token 导出会比较文件内容，完全相同时保留文件时间并返回 `writeState: unchanged`。以 `changedFiles` 和返回的路径清单为准，检查 `warnings` 中的旧证据或未选中的文件。`token export --output DIR` 接受目录。显式筛选无匹配时保留原文件并返回 `empty_token_selection`。同组的 `--by` 会覆盖 `--theme` 并提示。HTML 仍要求空目录，已有评审的错误包含可识别的 `existingRevision` 和当前的 `currentRevision`。

把评审和导出文件放在设计包之外。CLI 会拦截可能覆盖其他包源文件或素材的路径。若 `unknown_file` 指出页面或组件被忽略，先把文件移到支持的层级再统计用量。被忽略文件中的引用不计入 `uses`，这时不要根据 `--unused` 直接删除 Token。

检查指定目标或主题需要 `--render`。选择 `--theme` 或 `--all-themes` 其中一种。检查期间若文件版本发生变化并收到 `check_revision_changed`，重新读取文件后再检查。只读的 `view --pages --as issues` 和 `view --page NAME --as issues` 默认覆盖该范围内的所有页面版本，指定平台或元素时缩小范围。`view --output` 仅保存 PNG，保存规格使用 `export --format spec --output FILE`。避免将产物写入源文件或素材目录。

`--element` 只查一个页面版本或组件变体。CLI 从多个版本里默认选中一个时，`check --render` 的 `render.scopeNote` 和 `view --as issues` 的 `scopeNote` 会说明检查范围。用 `--platform`、`--variant` 明确选中其他目标。想检查整页或整个组件时，去掉这些选择和 `--element`。即使选择 `--all-themes`，元素检查也只覆盖已选的那个版本。

同目录下的 PNG、规格、线框、证据和 Token 文件会按批次串行写入。同类导出可以覆盖旧文件。要同时保留两个版本，请指定不同路径。筛选 CSS 时，`external_token_dependencies` 会列出需要另行提供的变量。切换导出方式后，按返回的 `files` 读取本次产物。

Token、PNG 证据和 HTML 评审建议分别存放。例如 `--by mode` 写出的 `night.json` 可能与 `night.png` 的证据同名。自动生成的 JSON 路径也可能撞上已有的项目文件，例如 `package.json`。检测到不同格式的 JSON 文档或评审文件冲突时，CLI 会在写入前返回 `output_artifact_conflict`。换一个 `--output` 名称或目录即可。普通文件仍可能被覆盖。单独更新图片或规格时，如收到 `stale_evidence`，请用 `--evidence` 重新导出整组文件。草稿源文件与自动生成的路径冲突时会返回 `output_overwrites_draft`。

遇到 `output_not_accessible` 时请先检查路径和权限。单独更新图片、规格或线框时，`evidence_unverified` 表示 CLI 无法确认旁边的 JSON 是否仍能证明本次结果。先核对文件归属，再决定是否在新目录重建证据。超过 64 MiB 的 Token 和证据 JSON 只接受字节完全相同的重试。内容变化时请换用新的输出路径。

现在的 CLI 有 `init`、`check`、`view`、`export`、`changes`、`token list|export`、`help`、`schema`、`version`。查页面、组件、素材、连线，AI 直接读文件。

`help rules` 按需说明主题、Token、组件、目标、输出、文件和检查的技术规则。旧 `help workflow` 查询同一组规则。

主题组和选项写在 `tokens.css`（`:root[data-GROUP="option"]`），项目默认值写在 `index.html` 的 `<html data-GROUP="option">`。省略 `--theme` 使用默认值，`--theme` 只覆盖本次调用的指定组；查询不保存组合，也不改 App 当前选择。

查询从小数据开始，输出紧凑 JSON。大结果放入可搜索的结果文件；文字描述和线稿先行，PNG 明确请求。文件名随机且格式固定，半小时前的旧临时文件按现有规则清理；正式交付用 `--output`。

`export PACKAGE --format html --canvas NAME --output DIR` 从包内真实页面、版本与原型入口生成离线评审网页，含模块分组、搜索、原生 PNG、可见节点的实际热区、前进返回及本地规格/证据链接。`--page NAME` 导出该页全部版本，`--platform` 可缩小到一个版本；省略页面/画布只允许唯一画布，多个画布必须明示。主题只导出本次一组组合。PNG、规格、线稿和证据共享同次 native solve，manifest 记录 revision、hash、页数和连线覆盖。

网页只执行已声明的 click/navigate（所选页面根）和 click/prev-screen；overlay、其他触发、同一源多动作、范围外目标、隐藏源和缺失 native geometry 都明确 unresolved，不猜热区，不模拟录音、保存或真实业务。输出目录必须在源包之外且为新建/空目录，不清空旧内容；全部产物完成后最后写入 index。网页及静态资源可直接离线打开，无外部服务请求。这是 CLI 的通用导出能力，Skill 无需维护手写页面目录或业务模拟器。

## 生成与安装

`help rules start` 给出常用路线：改文件、check、按名字查看、`check --render`，App 改过后用 `changes --since` 接续。
Skill 按任务说明常用操作，完整命令以已安装 CLI 的帮助为准。
不要求先建完整 Token 或组件库。

直接编辑 `skills/smallpen-ui-design/SKILL.md`。运行 `npm run build:cli` 时，构建脚本将正本复制到 npm CLI 和独立构建中。

只读检查用 `view --as issues`，避免更新源包的回滚基线。改动后需要检查页面所有主题时，用 `check PACKAGE --render --page NAME --all-themes --json`，核对告警、分页、组合和跳过项。只读、导出或小改不主动维护项目文档。

`help skills --json` 返回 Skill 的实际文件路径和安装目录，适用于源码、独立 CLI 和 npm CLI。AI 可按该路径读取，也可通过宿主的 Skill 安装机制安装后使用。附带文件、安装成功和本轮实际加载是三件事；Skill 的验收必须让独立 AI 读取交付材料并实际执行任务。

共同基础不复制全部命令或 schema，具体操作仍通过 CLI 查询。以后增加场景时内嵌同一份基础并追加自己的流程。

## 应用设计

1. 新设计项目先确认软件用途、用户、主要任务、预计平台和首个交付端。信息完整时直接继续；关键缺项先问，一般视觉细节由 AI 决定并记录。
2. 完整设计或用户要求维护文档时，优先使用既有设计入口，必要时创建一份 `DESIGN.md`，记录规格链接、假设、设计规则、结构差异和验收结果。业务规格可来自设计包或仓库文档，每条规则保留一份正文；Skill 引导读取，设计入口不复制正文。
3. 先复用/定义 Token（`tokens.css`），再制作组件及变体（`components/*.html`），最后组装页面（`pages/`）。AI 在制作时用 Token class 完成绑定，避免交给开发补绑定。
4. 同一业务内容优先共用页面，通过 Token 组合改变宽高、间距、字体和样式；局部结构差异优先变体；整体结构或交互确实差异很大才增加配置或页面，记录理由。缩小视口不允许默默删减能力。
5. 使用同一目标及组合查看、检查和导出，核对实际绑定、组件引用、业务能力和检查覆盖。按需要连接元素触发和目标，验证具体导航步骤。
6. 交付可编辑设计文件、需要的导出和检查说明。原型跳转不等于真实输入、数据保存或应用代码。

同一份 Skill 覆盖两种用法，也允许混用：

- **完整稿和流程**：保存页面及状态，设置起点、触发元素和目标；在页面文件里查 `data-flow` 和 `data-click` 核对要求的分支。实际在 App 中走过的导航另行记录，不能用连线存在代替交互验证。
- **组件系统和内容预览**：先交付 Token、组件、变体和通用页面部件；AI 再写一个用这些组件的样例页面，用 `view`/`export` 获取原生 PNG、规格、线稿和证据。只要求预览时，样例页面写在包的副本里，不留在源包。

预览应记录源包版本、组合、布局 hash 和实际检查结果。保存稿按需进行 App 验收；若要在 App 中看未定的候选，使用独立审阅副本。

当前 Token 能改变已绑定数值，string/boolean Token 可绑定文字和可见性；Token 不能切换布局方向、节点树或组件变体。通用页面结构可由共享部件围绕业务内容组装，当前实例 API 没有任意内容插槽。Skill 要如实报告工具缺口，不假定缺失能力或用整页复制代替复用。

## 后续场景

动画素材主要供 HyperFrames 使用；具体流程和风格统一需求后续细化。漫剧角色设定是多素材、多角度、多动作画板，不要求 Token，暂按用户从外部生成素材后导入组织的流程考虑。这两项的草稿放在 `skill-src/drafts/`，不作为可安装成品。

## 验收

用现有 CLI 黑盒入口验证空白建包、参数发现、直接写文件、check、改动报告和导出；用生成/检查命令验证确定输出及过期检测。已有主题默认、组合覆盖、App 矩阵和投影规则继续使用同一逻辑。自动检查有效不代表视觉或业务验收通过。

安装说明见 [Skill 目录](../skills/README.md)。
