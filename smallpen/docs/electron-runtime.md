# SmallPen 最小 Electron 运行时

核对日期：2026-09-23。本文记录实现选择与测量方法，不承诺尚未测得的性能收益。

当前验证边界：构建工具锁文件已生成，固定 `@electron/packager@20.3.0`
和 `@electron/fuses@2.1.3`，共 49 个直接及传递依赖，来源均为 npm 官方
registry。生成时 npm 报告 0 个已知漏洞。依赖预检要求继续审查可执行入口
和平台相关依赖；这不是完整安全放行。尚未在本机执行这些新构建工具或
Electron 44.4.5，也没有 Windows/macOS 实包通过记录。CI 的构建及冒烟
测试是发版前仍需通过的关卡。

## 运行边界

Windows 与 macOS 共用同一套 Electron main 和现有纯 Web UI。主进程只负责窗口、菜单和生命周期；一个共享 `utilityProcess` 承载现有 Node HTTP 服务，各窗口继续加载自己的本机页面。Electron 支持 main、renderer 与 utility process；utility process 提供 Node 环境，并且必须等 `app` ready 后启动。因此不再打包独立 Node 可执行文件，也不为每个窗口复制服务。这是本项目的结构选择，实际内存差值必须测量。[Process model](https://www.electronjs.org/docs/latest/tutorial/process-model) [utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process)

纯网页无须调用 Electron API 时，省去 preload。显式保留 `nodeIntegration: false`、`contextIsolation: true`、`sandbox: true` 与 `webSecurity: true`；限制导航、新窗口和权限。已有回环 HTTP 服务仍需自己的鉴权与来源检查，renderer sandbox 不会替代服务器检查。[Security checklist](https://www.electronjs.org/docs/latest/tutorial/security)

## 项目文件监听

桌面和 Web 的本地 Node 服务监听项目父目录、项目根目录和实际存在的子目录，包括空目录及 `assets/fonts`。浏览器通过文件选择器授权的原始目录仍走浏览器同步流程。窗口重新获得焦点时，编辑器通过 `POST /v1/refresh` 校验当前项目，变化沿用已有事件流，响应不触发写回。

原生通知在 120 毫秒固定窗口内按路径合并。已知文件先查元数据，确认有变化后再读取和验证整个项目。缺失路径、目录结构变化或事件积压时执行全量检查。刷新期间的新通知留到下一批。提交与刷新串行执行，目录替换后按设备号与 inode 更新监听器。

正常本地盘每 60 秒兜底校验一次。监听失效、已识别的不可靠挂载或项目处于修复状态时，每秒检查一次。恢复后重新使用低频校验。手动保存始终检查磁盘，写入仍需通过版本与锁校验。

## 性能取舍

桌面和 Web 共用工作区加载流程。打开项目时，宿主通过 `GET /v1/workspace/route` 取得文件、默认页面和会话 ID，关闭项目时也用它查找会话。这一步不展开组件。编辑器随后请求 `GET /v1/workspace?view=editor&encoding=rows-v1&page-id=<uuid>`，只接收绘制与编辑所需的节点、正向 ID 映射和已应用的变量名。原始节点绑定和节点反向索引保留在本地服务中。需要完整数据的调用方继续使用 `GET /v1/workspace`。变量解析缓存只在单次投影中复用，切换主题或修改变量后重新计算。

编辑器按画布加载。首屏保留组件库、包含旧版主组件的画布和其他画布的名称与跳转目标。打开、复制或删除未加载的画布前，先等待当前编辑保存，再按页面 ID 请求内容。仅在文件、会话和修订一致时填入仍未加载的画布，已打开的画布保留在内存中。预览跨画布流程时读取完整工作区。未指定页面或无法匹配页面时也返回完整工作区。

`rows-v1` 只影响传输。每棵树的行保存节点 ID、运行时 UUID、共享属性索引和可选的子节点位置列表。前端在投影前恢复节点和 ID 映射。该格式不写入 HTML，也不改变 CLI 和默认工作区接口。

首次打开和切换画布时，编辑器每批转换最多 64 个节点，组件页按变体拆分。各批次之间检查 8 毫秒的时间预算。超出预算时将余下工作放入下一次浏览器任务。画布数据完整后才一次性交给编辑器，取消订阅会停止后续批次。超过 256 个对象的页面按每批 48 个对象发送给 Worker，Worker 按加载标识暂存，校验对象总数后建立选择和吸附索引。切换页面会丢弃上次未完成的批次。单批转换、画板合并和浏览器渲染仍可能超过预算。

首次进入超过 2,000 个对象且超过 8 个顶层图形的画布时，编辑器优先显示第一个未隐藏的画板。已有的视口位置优先。Shift+1 显示全部，Shift+2 聚焦选中内容。SVG 编辑器挂载视口及周围 96 像素内的顶层图形，并保留选中和正在编辑的画板。画布有 256 个或更多对象时，SVG 编辑器还会按同样的范围筛选画板内的图层，并保留选中和编辑对象的父级。蒙版、布尔组合、普通组和带模糊或阴影的画板保留完整子树。变换期间保留已挂载画板的全部子层。屏幕外文字的首次测量推迟到图层进入视口，已经开始的测量继续完成。该裁剪只影响编辑视图，图层列表、文件数据和导出使用完整画布。

原型模式下，SVG 和 WebGL 共用导航连线层。平移和框选复用当前画布的路径。图层变化、缩放或语言切换时重新计算。裁剪按线段、分支主干和标签的位置判断，额外保留 32 像素供箭头和圆角使用。即使两端画板都在视口外，穿过视口的线仍可见。避障仍使用完整画布的画板位置。

Electron 仍包含 Chromium 与 Node，并沿用 Chromium 的多进程结构。精简 JS 壳不能移除这部分运行时成本；不接受“几个启动参数便接近原生 WebView 内存或包体”的结论。不要使用 `--single-process`、`--no-sandbox` 或禁用 GPU 来追求进程数下降；进程数不是性能目标，画布体验和隔离边界需要保留。[Process model](https://www.electronjs.org/docs/latest/tutorial/process-model) [Security checklist](https://www.electronjs.org/docs/latest/tutorial/security)

优先减少应用自身工作：主进程不做同步磁盘扫描或重计算；延迟非必需模块；只载入当前窗口需要的内容；关闭不再使用的服务和计时器。Electron 官方建议先 profile，再优化最重的工作。上述选择不意味着任何确定的启动毫秒数或内存百分比收益。[Performance](https://www.electronjs.org/docs/latest/tutorial/performance)

## 打包边界

先生成一个按允许清单复制的 staging 目录，再交给 Packager：只含桌面入口、服务模块、所需运行时依赖、前端产物及必要许可证。排除测试、缓存、示例、旧原生壳、独立 Node 和开发工具。构建工具放在单独的 `apps/desktop/tools` 包，不进入运行时。当前 staging 手动复制完整运行时依赖，根清单不声明 npm 依赖，所以使用 `prune: false`，避免 Packager 删除这些模块；必须用产物测试核验清单。按平台和架构生成产物。[Packager options](https://electron.github.io/packager/main/interfaces/Options.html)

启用 ASAR 收纳代码；ASAR 是归档格式，不是压缩算法、加密或减少 Chromium 体积的办法。必须按真实磁盘路径访问的资源放在受控的 unpack/extraResource 范围，并测试打包后路径；不要假设开发目录中能打开就代表包内可用。[ASAR archives](https://www.electronjs.org/docs/latest/tutorial/asar-archives) [Packager ASAR options](https://electron.github.io/packager/main/interfaces/Options.html#asar)

发布时在签名前配置 fuses：禁用 `RunAsNode`、`EnableNodeOptionsEnvironmentVariable` 和 `EnableNodeCliInspectArguments`；启用 `OnlyLoadAppFromAsar`，并在构建链生成完整性数据后启用 `EnableEmbeddedAsarIntegrityValidation`。前者会令依赖 `ELECTRON_RUN_AS_NODE` 的 `child_process.fork` 失效，所以服务应使用 utility process。fuses 收紧功能边界，不代表删除对应二进制代码或降低内存。[Electron fuses](https://www.electronjs.org/docs/latest/tutorial/fuses)

CI 中的 macOS `arm64` 包可在 `ubuntu-24.04` 交叉打包，以避开 GitHub 托管 Apple Silicon runner 的长期排队：由于桌面端无原生 C++/Swift 扩展，`build-electron.mjs --platform darwin --arch arm64` 在 Linux 上先补写 Electron 41+ 的二进制 ASAR integrity digest 槽位、再写入 fuses，最后使用固定版本并校验 SHA256 的 `rcodesign`（`apple-codesign`）完成递归 ad-hoc 签名，并以 `zip -qry` 保留框架符号链接归档；随后由 `verify-macos-bundle.mjs --zip` 对解包后的 `.app` 核验目录结构、符号链接、`Info.plist`、ASAR digest、fuses 和 Mach-O 签名。在 macOS 本机打包时仍默认使用系统 `codesign`，并且可在 Apple Silicon 真机上执行 `node smallpen/e2e/desktop-smoke.mjs` 做启动冒烟。

## 验证记录

以下是项目测量方案，不是官方性能承诺。分别记录 Windows 与 macOS、CPU 架构、Electron 版本、发布构建及同一测试文件。比较同一机器上的基线与改动，至少重复五次，并分开冷启动与暖启动；不要拿不同系统的内存口径直接排序。Electron 提供 `app.getAppMetrics()` 获取进程 CPU 和内存信息，可与系统工具交叉核对。[app.getAppMetrics](https://www.electronjs.org/docs/latest/api/app#appgetappmetrics)

| 指标 | 记录方式 |
| --- | --- |
| 启动 | 启动到 Host ready、首窗出现、画布可交互，分别记时间 |
| 内存 | 记录全部所属进程及进程类型；说明 RSS/working set/private 等口径与共享页重复统计限制 |
| 空闲 CPU | 打开固定文件后稳定等待，连续采样 60 秒；同时记录窗口数量和后台活动 |
| 包体 | 分别记录下载归档字节、解包后字节、app.asar 和额外资源字节 |
| 使用与退出 | 验证编辑、保存、多窗口、服务崩溃及退出后无残留服务 |

在这些数据产出前，只能说结构减少了重复打包和服务启动路径，不能声称应用已快多少、少用多少内存或达到某个包体上限。
