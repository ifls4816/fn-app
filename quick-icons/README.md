# 快捷图标（quick-icons）

飞牛 fnOS 上的管理员小应用：把常用的 Docker Compose 项目和自定义地址收集到一个面板里，可以直接启停项目、按当前入口打开地址，并把选中的快捷方式同步成飞牛桌面图标。

当前版本：**0.6.1**（manifest 要求 fnOS ≥ 1.2.0，x86）

## 功能

- **两类快捷方式**（编辑时可以互相转换，也可以换绑另一个项目）：
  - **Docker Compose 项目**：按项目名绑定，一键启停项目里的全部容器，状态显示为「运行中 2/2」「部分运行 1/2」等。容器更新、重建后照样能用。
  - **自定义地址**：任意网址或飞牛站内路径，只提供打开，不能启停。
- **两套地址**：每个快捷方式可以填「局域网地址」和「反代地址」。用 IP 访问飞牛时打开局域网地址，用域名访问时打开反代地址；以 `/` 开头的飞牛站内路径（如 `/cgi/ThirdParty/…`）两种入口共用。
- **两种打开方式**：浏览器新标签页，或飞牛窗口模式（适合可嵌入的内网页和应用中心 CGI 页面）。
- **自定义图标**：上传 PNG/JPEG/WebP（≤ 8 MB），浏览器端缩放成 64 px 和 256 px 两张 PNG。
- **放到飞牛桌面**：勾选后点「同步图标」，快捷方式会作为独立图标出现在桌面上。
- 仅管理员可用（`allUsers: false`）。

## 目录结构

```
quick-icons/
├── manifest                 应用元数据：名称、版本、平台、入口
├── ICON.PNG, ICON_256.PNG   应用中心里的图标
├── cmd/main                 启动/停止/状态脚本（start-stop-daemon）
├── cmd/*_init, *_callback   安装/升级/卸载/配置钩子（目前都是空操作）
├── config/privilege         以 root 运行
├── wizard/                  （空）
├── app/
│   ├── server.py            HTTP 服务：面板页面、API、容器启停
│   ├── store.py             收藏列表与图标文件的读写
│   ├── desktop.py           同步飞牛桌面图标
│   ├── panel/               前端：面板、快捷方式跳转页、飞牛窗口 SDK
│   └── ui/                  应用中心入口配置与默认图标
├── tools/build-fpk.py       打包脚本
├── tests/run_tests.py       本地测试
├── build/                   打包输出（生成的 .fpk）
└── README.md
```

只有 `manifest`、`ICON*.PNG`、`app/`、`cmd/`、`config/`、`wizard/` 会打进安装包；`tools/`、`tests/`、`build/` 和 README 不会。

## 工作方式

**服务进程**：`cmd/main start` 用系统自带的 `/usr/bin/python3` 运行 `app/server.py`，监听 `$TRIM_APPDEST/app.sock`。飞牛网关把 `/app/quick-icons/*` 转发到这个 socket（见 `app/ui/config` 的 `gatewaySocket`）。服务是多线程的，停容器或同步图标时面板不会卡住；空闲时进程完全休眠，不会定时唤醒。

**权限检查**：每个请求都要求网关带上 `X-Trim-Isadmin: true`；所有非 GET 的 API 请求还必须带 `X-Docker-Quick-Control: 1`，用来挡跨站请求。

**Docker**：通过 `/var/run/docker.sock` 直接调用 Docker Engine API，不启动 docker 命令行。停止容器时等待 4 秒（`stop?t=4`）。

**按 Compose 项目匹配**：

- 快捷方式只记项目名，不记容器 ID。项目由容器上的 `com.docker.compose.project` 标签认出来。容器更新或 `docker compose up` 重建后 ID 会变，项目名不变，快捷方式照常可用。
- 没有 Compose 标签的容器（`docker run` 或飞牛「容器」页直接创建的）不会出现在列表里，可以用自定义快捷方式保存它的地址。
- `docker compose run` 留下的一次性容器（`com.docker.compose.oneoff=True`）不算在项目里。
- 启动时先启动被依赖的服务，再启动依赖它的服务；停止时顺序相反。依赖关系来自 Compose 写在容器上的 `com.docker.compose.depends_on` 标签（较新的 Compose v2 才有；没有这个标签时按服务名顺序处理）。同一层的容器同时处理。只启动「已创建/已停止」的容器，只停止「运行中/重启中」的容器。
- 至少一个容器在运行时就能打开地址。部分运行时卡片上的按钮是「启动」（启动其余容器），「⋯」菜单里有「停止全部容器」。

**数据存放**（都在 `$TRIM_PKGVAR`，升级时保留）：

| 路径 | 内容 |
| --- | --- |
| `favorites.json` | 快捷方式列表，图标只记版本号 |
| `icons/<id>-<版本号>_{64,256}.png` | 图标文件，不再被任何快捷方式引用时自动删除 |
| `desktop-sync` | 上次同步到桌面的内容摘要，用来判断是否需要重新同步 |
| `server.pid` | 服务进程号 |

**同步到桌面**（「同步图标」按钮，`desktop.py`）：

1. 把要上桌面的快捷方式写进飞牛应用中心的 Postgres 库（`appcenter` 库的 `app_service` 表，条目名 `quick-icons.Shortcut<id 前 24 位>`）。
2. 把自定义图标复制到 `app/ui/images/shortcut-<id>-<版本号>_{64,256}.png`，应用中心从这里取图标。
3. 执行 `systemctl restart trim_app_center.service` 让桌面生效。重启期间所有第三方应用图标会从桌面消失十几秒。

每次点击「同步图标」都会重新核对并写入桌面登记，即使快捷方式设置没变，也能补回丢失的登记。有桌面图标时，应用中心会重启以刷新飞牛桌面。升级会替换 `app/` 目录，服务启动时会按 `favorites.json` 把桌面图标文件补回去。

**缓存**：图标地址带内容版本号，浏览器可以永久缓存；面板的 HTML/JS/CSS 带 ETag，内容没变时返回 304；`trim-web-app-0.7.0.js` 文件名带版本号，永久缓存。API 响应一律不缓存。

## 页面和 API

页面（前缀 `/app/quick-icons`）：

| 路径 | 说明 |
| --- | --- |
| `/` | 管理面板 |
| `/shortcut/<id>`、`/launch/<id>` | 窗口模式的跳转页：已同步到桌面的快捷方式用前者，未同步的用后者 |
| `/open-tab/<id>` | 新标签页模式的桌面图标入口，302 跳到当前入口对应的地址 |

API（前缀 `/app/quick-icons/api`，返回 JSON）：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /favorites` | 快捷方式列表；Compose 项目带 `state`、`running`、`total` |
| `GET /projects` | 还没添加的 Compose 项目，含 `state`、`running`、`total` |
| `POST /favorites` | 添加；`kind` 为 `docker`（需 `project`）或 `link`（需 `name` 和至少一个地址） |
| `PUT /favorites/<id>` | 修改设置；带 `kind`、`project` 可以换类型或换项目（快捷方式 ID、图标、桌面入口不变）；`icons: null` 移除图标，不带 `icons` 保留原图标 |
| `DELETE /favorites/<id>` | 删除 |
| `POST /favorites/<id>/start`、`/stop` | 按依赖顺序启动/停止整个项目 |
| `POST /desktop` | 同步到飞牛桌面 |
| `GET /shortcuts/<id>`、`/launch/<id>` | 跳转页用来取地址；前者要求已勾选「放到飞牛桌面」，项目一个容器都没运行时都返回 409 |

`<id>` 是快捷方式自己的 64 位十六进制 ID，和容器 ID 无关；从 0.5.x 升级来的条目沿用当时的容器 ID 作为快捷方式 ID，所以图标和桌面入口不受影响。
| `GET /icons/<id>/<版本号>` | 256 px 图标 |

## 测试

只需要 Python 3.9+，不依赖第三方库，Windows 上也能跑。在 `quick-icons/` 目录下执行：

```
python tests/run_tests.py
```

脚本把 `app/` 复制到临时目录（所以不会在源码里留下 `__pycache__`），在 TCP 端口上运行 `server.py` 的请求处理器，逐项打印 PASS/FAIL，有失败时退出码为 1。外部依赖都是假的：Docker 用一个模拟的 Engine API 服务，psql 和 systemctl 打桩，初始数据用 0.5.5 的格式，所以迁移逻辑也会被覆盖到。覆盖范围：

- 旧数据迁移、升级后恢复桌面图标
- 0.5.x 的容器条目升级成 Compose 项目：按 ID 找、ID 已变时按容器名找、非 Compose 容器转成自定义快捷方式、Docker 不可用时延后升级
- 增删改、编辑时换类型/换项目、图标上传/替换/移除及文件清理、参数校验和错误码
- 项目启停：按 depends_on 顺序、同层并行停止、跳过一次性容器、部分运行时只启动其余容器、容器重建后仍能对上、项目被 down 后的状态
- 启停调用的接口与参数、Docker 出错时返回 503、全程不启动 docker 进程
- 20 个并发写入不丢数据，停容器时其他请求不被阻塞
- 同步桌面：登记、重启、同一份设置下重新同步，以及重启失败后的重试
- 缓存头、ETag 与 304、空闲时不唤醒

没有覆盖的：真实的 Docker、应用中心数据库、unix socket 和飞牛网关，这些要装到 NAS 上验证。

## 打包与安装

在 `quick-icons/` 目录下执行：

```
python tools/build-fpk.py [输出路径]
```

默认输出 `build/quick-icons-<manifest 里的版本>.fpk`，不需要 fnpack，Windows 和 Linux 都能用。

- 包结构与 fnpack 的产物一致：ustar 格式，app.tgz 里附带一份 config，manifest 末尾写入 app.tgz 的 MD5 校验。
- 会跳过 `.DS_Store` 和 `__pycache__`，并显式设置 cmd 脚本的可执行权限。
- 打包前会检查文本文件：任何文件带 UTF-8 BOM，或无后缀文件（`cmd/*`、`manifest`、`ui/config`）用 CRLF 换行，都会直接报错退出。Windows 编辑器带进来的 CRLF 会让脚本在 NAS 上无法执行。

如果要用飞牛官方的 fnpack，可以参考 `hd-sleep/tools/build-fpk.sh`：先把会打进包的几项复制到一个单独目录，再在那里执行 `fnpack build --nosign`。

发布新版本前先改 `manifest` 里的 `version`，应用中心按版本号判断是不是升级。

安装：应用中心 → 左下角「手动安装」→ 选择 `.fpk` 文件。本地构建的包没有签名，会出现未验证应用的提示，确认后继续即可。

## 从 0.5.x 升级到 0.6.x

0.5.x 的 Docker 快捷方式记的是单个容器的 ID。0.6.x 第一次收到请求时会自动转换（Docker 暂时不可用就等下一次请求）：

- 能按 ID、或者按容器名（容器更新后 ID 变了但名字不变）找到容器，而且它属于某个 Compose 项目：转成这个项目的快捷方式，显示名称变成项目名，别名、地址、图标、桌面设置保留。
- 容器不属于 Compose，或已经找不到：转成自定义快捷方式，保留地址，名称取原来的别名或容器名。如果它其实属于某个项目，在「编辑设置」里把类型改成「Docker Compose 项目」并选择项目即可，图标和桌面设置会保留。没填过地址的自定义快捷方式保存前需要补上地址。
- 以前把同一个项目的两个容器分别加过，升级后会出现两张同一项目的卡片，删掉一张即可。

显示名称变了，所以放到桌面的快捷方式需要点一次「同步图标」。

## 从 0.5.5 升级

- 旧版把图标以 base64 存在 `favorites.json` 里，新版启动时会自动拆成 `icons/` 下的文件，不需要手动处理。
- 桌面图标会在启动时自动恢复。同步状态的记录位置换了，升级后面板会认为桌面需要重新同步一次：窗口模式的快捷方式在同步之前仍能打开，建议升级后点一次「同步图标」。

## 已知限制

- 桌面同步直接写飞牛应用中心的数据库并重启应用中心服务，依赖 fnOS 内部实现，飞牛升级后可能失效。
- 局域网/反代入口只按访问地址是不是 IP 来判断：用 `nas.local` 或内网域名访问时会被当成反代入口。
- 面板样式用了 CSS `light-dark()`，需要 Chrome 123+、Safari 17.5+ 或 Firefox 120+。
- 卸载时没有主动清理写进 `app_service` 的桌面条目，是否由应用中心自动清理尚未验证。
- 只能启停已经存在的容器。项目被 `docker compose down` 删掉容器后，卡片显示「没有容器」，需要到飞牛 Docker 应用里重新启动项目：重建容器要读 compose 文件、运行 `docker compose up`，本应用不启动 docker 进程。
- Compose 的 `condition: service_healthy` 不会等待：被依赖的容器启动后马上启动下一层，不等健康检查通过。

## 版本

- `0.6.2` 「同步图标」会重新写入桌面登记，并在面板显示同步错误。
- `0.6.1` 编辑快捷方式时可以切换类型（自定义快捷方式 ↔ Compose 项目）、换绑另一个项目，快捷方式 ID、图标和桌面入口保留。
- `0.6.0` Docker 快捷方式改为按 Compose 项目匹配：启停整个项目（按 depends_on 顺序），容器更新、重建后不再失效；不再支持不属于 Compose 的单个容器。0.5.x 的条目自动转换。
- `0.5.6` 降低资源占用：通过 Docker Engine API 管理容器，不再启动 docker 进程；服务改为多线程，空闲时完全休眠；图标改为单独文件并长期缓存，面板文件用 ETag 校验。升级后桌面自定义图标不再丢失。
- `0.5.5` 此前的版本。
