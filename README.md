# pz-agent

让一个 AI 自己玩 Project Zomboid 单人档：搜刮、搬货、睡觉、看求生节目、遇险回家锁门，死了就换下一代继续，
同时把整个过程做成能直接推流的直播画面。

项目由两部分组成：

* **`bridge/`**：一个纯 JDK 的 Java agent，用 `-javaagent` 挂进游戏客户端，把角色看到的东西（血量、背包、周围的
  门/窗/床/电视/僵尸）通过 `127.0.0.1:18799` 的 HTTP 接口暴露出来，并把动作交给游戏自己的 Lua 定时动作执行。
* **`runtime/`**：Bun 写的常驻进程，负责决策、任务、控制台页面和直播页面。它通过任何 OpenAI 兼容接口调用模型。

## 特点

* **不改游戏**：不替换客户端、不改 Lua、不打包 jar，也不碰存档结构；`-javaagent` 只读取游戏对象并排队游戏原生的
  动作，客户端仍然通过 `DoLuaChecksum`。停止时删掉启动参数即可，游戏回到原样。
* **单人持久生存**：角色死亡后自动开新世界、新一代接手，世代记录（跑通的打法、死因与瓶颈、条件调整、下一代的
  课题）写进四栏台账，并成为新一代的简报，长期跑下去会越来越稳。
* **直播画面**：`/overlay` 是透明叠加层，只占游戏原版 HUD 的空隙（右上胶囊、右下卡片），`/standby` 是待机报告页；
  守护进程按「AI 代管 / 玩家接管 / 待机」三态自动切 OBS 场景，只有角色真的在游戏里才显示游戏画面。
* **看得见的花费**：按 `.env` 里填的单价和汇率，把最近 24 小时的 token 花费显示在叠加层和待机页上。
* **一个控制台**：浏览器打开 `http://<主机>:18899/`，可以看状态、雷达、对话、策略，下指令、暂停接管、安全退服。

## 需要什么

| 依赖 | 版本 / 说明 |
|---|---|
| Project Zomboid | Build 42（开发时对照 42.22.2），Windows 客户端 |
| JDK | 25 或更高（编译 `bridge` 用，PZ B42 的 `projectzomboid.jar` 为 Java 25 字节码；运行时用游戏自带 JRE 即可） |
| Bun | 1.2 或更高（runtime 的运行时和测试） |
| OBS Studio | 可选；28+ 自带 obs-websocket 5.x，建议 30+ |
| 模型接口 | 任何 OpenAI 兼容的 `chat/completions`（DeepSeek、OpenAI、本地 vLLM 等） |

## 快速开始

### 1. 编译 bridge

```powershell
$env:PZ_JDK_BIN = 'C:\path\to\jdk\bin'     # 可选：默认依次找 JAVA_HOME、PATH、常见安装目录
$env:PZ_GAME_DIR = 'D:\Games\Steam\steamapps\common\ProjectZomboid'   # 可选：默认从 Steam 库配置里找
bridge\build.ps1
```

产物是 `bridge\build\pz-agent-bridge.jar`。

### 2. 配置 runtime

```powershell
cd runtime
bun install --linker=hoisted --backend=copyfile     # Windows 上用 copyfile，避免符号链接报错
copy .env.example .env
```

打开 `runtime\.env`，填下面这几项：

```ini
PZ_LLM_BASE_URL=https://api.deepseek.com/v1
PZ_LLM_API_KEY=你的密钥
PZ_LLM_MODEL=deepseek-chat
PZ_CONTROL_TOKEN=随便一串自己生成的随机字符
```

`PZ_LLM_CONTEXT_WINDOW` / `PZ_LLM_MAX_OUTPUT_TOKENS` 要填模型真实的上下文和输出上限；单价和汇率（`PZ_PRICE_*`、
`PZ_CURRENCY_RATE`、`PZ_CURRENCY_SYMBOL`）不填就是 0，花费显示为 0.00。完整列表见 `.env.example`。

### 3. 游戏设置

* 用**窗口化**进游戏（`fullScreen=false`），全屏时部分采集方式会黑屏。
* 单人档切出游戏窗口默认会暂停，AI 代管时别让游戏停住：关掉游戏后编辑
  `C:\Users\<你>\Zomboid\options.ini`，把 `focusloss=true` 改成 `focusloss=false`（没有这一行就直接在末尾加一行）。

### 4. 起 bridge 和守护进程

```powershell
bridge\launch.ps1            # 用带 -javaagent 的方式启动游戏客户端
cd runtime; bun run start    # 另开一个窗口
```

单人开局进游戏后，守护进程会自动把角色所在的初始房子登记为安全屋并归类屋里的冰箱、柜子、书架、药柜等收纳点；
如果想换基地，站进目标房子里点控制台上的「设为安全屋」按钮（等价于 `POST /control/set_safehouse_here`）即可。
也可以先写一份 `patch.json` 再 `bun run scripts/seed-policy.ts patch.json`，其中 `"safehouse": "here"` 表示取当前坐标。

### 5. OBS

1. OBS 里打开 工具 → WebSocket 服务器设置（默认端口 4455），需要密码就填到 `OBS_WS_PASSWORD`。
2. `scripts\generate-obs-scene.ps1` 生成 `runtime\data\obs-scene-collection.json`，在 OBS 里「场景集合 → 导入」，
   然后在 `PZ-Game` 源里重新选一次游戏窗口。
3. **先起守护进程，再起 OBS**：OBS 的浏览器源只在加载时请求一次 `127.0.0.1:18899`，如果先起 OBS，叠加层和待机页会停在空白页，需要右键浏览器源手动刷新一次。

浏览器打开 `http://127.0.0.1:18899/`，输入 `PZ_CONTROL_TOKEN`，就能看到控制台。

## 目录

```
bridge/     Java agent：源码、build.ps1、launch.ps1
runtime/    Bun 守护进程：决策、任务、控制台、直播页、测试
docs/       bridge 的 HTTP 接口说明、runtime 架构说明
scripts/    编译/启动之外的小工具：OBS 场景集合、OBS 探测、截图
```

## 说明

* 模型调用失败、OBS 掉线、bridge 不可达都只写日志，不会让进程退出；OBS 掉线会自动重连。
* 只处理一个本地客户端、一个角色；多人服务器能连，但换代循环只在单人档里跑。
* 遇到打不开的门窗不会砸玻璃，走不通就换一家或者回家。

接口细节见 `docs/bridge-api.md`，内部结构、配置项和控制器路由见 `docs/runtime-architecture.md`。

## 许可与 AI 研究互惠

本项目采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE) 许可，源码公开，但不是标准 MIT 许可。此前按 MIT 发布的版本仍适用原许可，第三方材料仍按各自的条款使用。

我们支持开发者使用本项目训练、评估和改进 AI 模型。Anthropic [宣布限制公众使用新模型开展 LLM 预训练研究](https://www.anthropic.com/news/expanding-safeguards-ai-research)，同时豁免了自己的内部研究模型。出于互惠原则，我们不向 Anthropic 及许可第 2 条所列的其他主体授予使用权。如果 Anthropic 取消这种差别限制，我们会重新考虑这项排除条款。
