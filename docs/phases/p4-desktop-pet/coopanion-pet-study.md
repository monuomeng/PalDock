# Coopanion 桌宠功能与踩坑整理（对照 PalDock P4）

> 2026-11-27。来源：[Pal-AI-Lab/Coopanion](https://github.com/Pal-AI-Lab/Coopanion) 的中文 README、`packages/cortico-world-desktop-pet` 的提示词和工具定义、`docs/releases/` v0.1.5–v0.2.25 的发布说明，以及 370 条 issue 中约 200 条和桌宠相关的。只读，未运行。
> Coopanion 是 AGPL-3.0，形象素材另有权利：**只借鉴交互设计，不复制代码和素材**。

## 一、先说结论

- **PalDock 现在的桌宠**（P4-03/04/05）是一个**状态指示器**：6 种静态姿态 + CSS 动画、可拖动、右键菜单、点开气泡看待办、快速输入、设置和形象包导入。
- **Coopanion 的桌宠**是一个**有身体的角色**：
  - 会自己走、眨眼、打盹，眼睛跟着鼠标转；
  - 戳、摸、拎起来、甩出去，都有当场的反射动作；
  - 头顶的状态气泡实时说它在干什么；
  - 说话时边打字边做表情，有音效；
  - 你一动鼠标它就让路，锁屏就睡觉。
- 交互感主要来自四样东西：**身体反射**、**自主小动作**、**说出正在做什么**、**声音和动效反馈**。这四样都不依赖模型，由本地宿主直接做，成本很低。
- **建议 PalDock 的方向**：桌宠仍然是工作助手的「脸」，不做闲聊伴侣。把团队状态、任务事件映射成身体语言和状态气泡；反射和小动作全在本地做，不调模型；只有你主动问它时才走协调助手。

## 二、Coopanion 桌宠功能清单

### 1. 身体与自主行为

| 功能 | 说明 | 出处 |
|---|---|---|
| 沿屏幕底边走动 | 有走、跑、跳、坐下、睡觉、转身；「走动多少」可调；可以只在当前这块屏幕上走 | README，v0.1.6、v0.1.11 |
| 待机小动作 | 眨眼、张望、打盹、打呼噜，眼睛跟着鼠标看；有人反馈过「待机表情太单调」（[#482](https://github.com/Pal-AI-Lab/Coopanion/issues/482)） | ENV_PROMPT，v0.1.6 |
| 站上窗口顶边、爬窗口 | 把桌面窗口的可见顶边当地面，会走到窗口侧面爬上去；窗口关掉或挪走就掉下来 | [PR #251](https://github.com/Pal-AI-Lab/Coopanion/pull/251)、[#51](https://github.com/Pal-AI-Lab/Coopanion/pull/51) |
| 多显示器 | 拎到另一块屏幕上松手就留在那边；拔掉显示器就回主屏 | v0.1.11 |
| 记住位置 | 只记横向比例（可选） | v0.1.11 |
| 底部间距、不盖住任务栏 | 可以设成不贴着任务栏 | [#725](https://github.com/Pal-AI-Lab/Coopanion/issues/725)、v0.2.21 |
| 大小、透明度 | 大小 0–1000%，每个形象分别记住自己的大小；透明度 0–95% | v0.1.19、v0.2.24 |
| 全屏时变淡或隐藏 | 前台窗口全屏时自动变淡（Windows，默认 40%） | v0.1.16、v0.2.24 |
| 帧率 | 静止时降帧；可选 60/120/144/不限 | v0.1.13、v0.1.19 |
| 减少动态效果 | 低 / 中 / 高 / 跟随系统 | [PR #816](https://github.com/Pal-AI-Lab/Coopanion/pull/816) |

### 2. 你和它的身体互动（反射在本地当场做完）

| 动作 | 反射 | 说明 |
|---|---|---|
| 点一下 = 戳 | 换个表情或蹦一下；睡着时被戳会吓醒 | 反射做完以后，才把 `[touch]` 事件告诉模型 |
| 在头上来回划 = 摸头 | 露出喜欢或害羞的表情 | 后来加了「按住不动也算摸」（[#686](https://github.com/Pal-AI-Lab/Coopanion/issues/686)） |
| 按住拖 = 拎起来 | 被拎起的姿态 | |
| 拖到一半松手 = 甩出去 | 抛物线飞出去；落地太重会摔晕几秒 | 有人要求在半空中能接住（[#147](https://github.com/Pal-AI-Lab/Coopanion/issues/147)） |
| 回应模式 | 安静 / 默认 / 积极 / 自定义 | 默认只有被戳时才叫醒模型；安静模式把互动先记着，等你说话时一起回应（v0.1.21）。**这样控制了模型成本** |

### 3. 气泡

| 功能 | 说明 |
|---|---|
| 台词气泡 | 打字机效果，约每秒 20 字；可以夹带表情和动作标记：`【开心】` 先做动作再换个气泡，`<眨眼>` 打到这里时做 |
| 状态气泡 | 它在做事时头顶显示「在想」「在看 · 日记.md」「在点」「在定闹钟 · 18:30」，连续做同类事写「等 N 个」；等待时倒数秒数（v0.1.18、[PR #687](https://github.com/Pal-AI-Lab/Coopanion/pull/687)、[#692](https://github.com/Pal-AI-Lab/Coopanion/issues/692)） |
| 提问气泡 `pet_ask` | 1–3 个选项，外加一个自己写的格子；关掉不答也会告诉模型 |
| 确认气泡 | 插到台词前面；露面才开始计时；响一声提醒；确认期间身体不动（[PR #641](https://github.com/Pal-AI-Lab/Coopanion/pull/641)、[#651](https://github.com/Pal-AI-Lab/Coopanion/pull/651)、[#696](https://github.com/Pal-AI-Lab/Coopanion/pull/696)） |
| 交互细节 | 鼠标悬停时气泡不消失；点一下跳过剩下的话；关闭按钮放在气泡外；停留时长可选自动或固定 1–60 秒；有「播放示例」（[#398](https://github.com/Pal-AI-Lab/Coopanion/issues/398)、[#690](https://github.com/Pal-AI-Lab/Coopanion/issues/690)、[PR #793](https://github.com/Pal-AI-Lab/Coopanion/pull/793)） |
| 外部推送 | `POST /api/bubble`：别的程序推一句话进气泡，不经过模型，带 `from` 字段说明是谁推的（[PR #802](https://github.com/Pal-AI-Lab/Coopanion/pull/802)） |
| 先存再播 | 窗口没连上时，回复仍然进对话页（[#801](https://github.com/Pal-AI-Lab/Coopanion/issues/801)） |

### 4. 输入

| 功能 | 说明 |
|---|---|
| 打字框 | 点身旁的按钮打开；全局快捷键（默认连按两下左 Ctrl）；500 字 + 4 张图；超长时可以「在对话页继续编辑」 |
| 说话键 | 点一下左 Alt 再按住说话；本地识别（FunASR / Whisper / Windows 自带）；说出的话会打断当前工作 |
| 拖入文件、粘贴图片 | 用户要求过（[#716](https://github.com/Pal-AI-Lab/Coopanion/issues/716)、[#382](https://github.com/Pal-AI-Lab/Coopanion/issues/382)） |

### 5. 菜单与控制

| 功能 | 说明 |
|---|---|
| 悬停按钮 | 鼠标停在身上时两侧弹出最多 6 个按钮，可选：打字、语音、走动、夜间、音效、隐藏、鼠标穿透、大小、透明度、装扮、电脑操作、「我的 World」；按钮有悬浮说明（[#666](https://github.com/Pal-AI-Lab/Coopanion/issues/666)） |
| 右键菜单 | 同一组操作，再加设置、暂停或继续、退出；有进出动画（[PR #664](https://github.com/Pal-AI-Lab/Coopanion/pull/664)） |
| 鼠标穿透 | 开启后点击落到下面的窗口；按住「暂停穿透键」（默认右 Ctrl）就能临时点到它（[PR #827](https://github.com/Pal-AI-Lab/Coopanion/pull/827)） |
| 装扮轮盘 | 停在「装扮」上滚滚轮，切换收藏的形象 |
| 暂停 / 临时安静 | `pet_quiet`：安静一段时间，到点自动恢复，不改设置 |
| 锁屏休眠 | 用户要求后加入（[#822](https://github.com/Pal-AI-Lab/Coopanion/issues/822)） |

### 6. 声音与外观

- **音效**：分动作、互动、表情、打呼、说话、提示六类，可以分别开关；能按桌宠在屏幕上的位置分左右声道；还有「说话声」，出字时念短音节。
- **形象包**：从 zip 或文件夹导入；绘制代码在隔离页面里跑，不能联网；可以自带移动方式和表情、动作词表；有收藏和配色。
- **它能自己改设置**：可以自己换装、调走动多少；要改大小、音效这些，先在气泡里问你，问的时候带一个「以后都可以」的选项。

### 7. 和工作相关的

- **电脑操作**：截图、鼠标、键盘；四档询问；你一动鼠标它就停手；语音说「停」能打断。
- **闹钟和定时唤醒**、**节日事件**。
- **导出 OBS 画面**、**对话页**、**用量与成本页**。

## 三、和 PalDock 现状对比

| 维度 | Coopanion | PalDock 现状（P4-03/04/05） | 差距 |
|---|---|---|---|
| 身体动作 | 走、跑、跳、坐、睡，眼睛跟鼠标 | 6 种姿态 + CSS 动画，不走动 | **大** |
| 身体互动 | 戳、摸、拎、甩，各有反射 | 只能拖动换位置 | **大** |
| 正在做什么 | 状态气泡写明在看哪个文件、在等什么，带倒数 | 姿态表示「在跑 / 在想」，点开气泡才有详情 | **中** |
| 说话 | 打字机效果 + 表情标记 + 音效 | 静态列表式气泡 | **中** |
| 输入 | 打字框 + 快捷键 + 语音 | 快速输入 + Ctrl+Alt+Space | 小（语音放二期） |
| 菜单 | 悬停按钮 + 右键 + 轮盘 | 右键菜单 | 中 |
| 全屏 / 锁屏 | 变淡、隐藏、锁屏睡觉 | 全屏隐藏还没做 | 中 |
| 声音 | 六类音效 | 无 | 中 |
| 审批 | 确认在气泡里，插队、露面才计时 | 气泡里**不放**批准按钮（P4-04 定的），点开回到原对话 | 这是有意的设计，保持 |

## 四、建议 PalDock 加的交互（按投入产出排序）

不调模型、本地就能做的放前面。

| 优先 | 功能 | 怎么映射到 PalDock 的工作语义 | 备注 |
|---|---|---|---|
| 高 | **状态气泡**：头顶一行字说团队在干嘛 | 「开发助手在改 snake.ts」「测试助手在跑 npm test · 42 秒」「在等你确认推送」；数据直接取团队动态（P4-16）的事件，同类事件合并成「等 N 个」 | 交互感最强、成本最低，和 P4-16 共用数据 |
| 高 | **事件驱动的表情和动作** | 任务完成时蹦一下、开心；检查失败时挠头、担心；在等你时举手或看向你；协调助手在想时托腮；免打扰时戴耳机或闭眼；空闲久了坐下打盹 | 由宿主事件触发，不调模型；姿态从 6 种扩成「姿态 + 一次性动作」 |
| 高 | **身体反射**：戳、摸、拎、甩 | 戳一下：蹦一下并显示「你在忙什么」的一句话摘要（宿主直接答）；摸头：开心（纯反馈）；拎起来晃：犯晕；甩出去：抛物线落地 | 反射全在本地；默认**不**叫醒协调助手（学 Coopanion 的「回应模式」，默认安静） |
| 高 | **待机小动作** | 眨眼、眼睛跟鼠标、偶尔张望、伸懒腰；空闲越久越困，最后睡着 | 静止时降帧，省 GPU |
| 中 | **沿底边走动**（可关） | 空闲时慢慢走，有事要告诉你时走到靠近鼠标的一侧；免打扰时不动 | 移动的是**小窗口本身**，不要改成全屏透明层，原因见第五节 |
| 中 | **悬停按钮** | 打开对话、快速输入、免打扰、穿透、隐藏，最多 4–6 个 | 比右键好发现 |
| 中 | **气泡交互细节** | 打字机效果；悬停时不消失；点一下跳过；关闭按钮放在外面；停留时长可调 | |
| 中 | **鼠标穿透 + 按住某个键临时可点** | | 和全屏隐藏一起做（P4-00 要验证） |
| 中 | **锁屏睡觉、全屏变淡或隐藏、你在打字时让开** | | 锁屏检测 P1 已经做过 |
| 中 | **音效**（默认关或低音量，分类开关） | 完成、提醒、戳的反馈音 | 提醒音和投递规则（P4-02）一致：只打断一次 |
| 低 | 拖入文件，作为快速输入的附件 | | P5 / 附件功能一起做 |
| 低 | 说话键语音输入 | | 二期 |
| 低 | 爬窗口、站窗口顶边 | | 投入大，Windows 窗口枚举坑多 |
| 不做 | 闲聊人设、节日烟花、OBS 画面、让它自己改设置 | 和工作助手的定位无关 | |

**形象包规范要提前扩展**：现在是 manifest + 各姿态图。建议加上：
- 一次性动作：开心、担心、举手、蹦、晕；
- 待机循环：眨眼、张望、打盹；
- 走路帧；
- 「被拎起」「落地」帧。

缺少的动作回退到最接近的姿态。Coopanion 用表情和动作词表让模型挑，PalDock 由宿主按事件挑，词表固定就行。

## 五、Coopanion 在桌宠上踩过的坑

### 1. 全屏透明置顶窗口是最大的坑源（PalDock 用小窗口，要保持）

Coopanion 的桌宠窗口铺满整个工作区、透明、置顶、点击穿透，再用鼠标钩子逐个事件转发。由此带来这些问题：

- 鼠标回报率超过 500Hz 时整体卡顿（[#414](https://github.com/Pal-AI-Lab/Coopanion/issues/414)）；有动态壁纸时光标延迟、拖影（[#400](https://github.com/Pal-AI-Lab/Coopanion/issues/400)）；
- 新开的终端等窗口拿不到焦点（[#616](https://github.com/Pal-AI-Lab/Coopanion/issues/616)）；系统截图和 QQ 截图的「窗口模式」被挡住（[#371](https://github.com/Pal-AI-Lab/Coopanion/issues/371)）；
- 任务栏自动隐藏时，底部唤起热区失效（[#66](https://github.com/Pal-AI-Lab/Coopanion/issues/66)）；悬停时浏览器视频画面冻结（[#44](https://github.com/Pal-AI-Lab/Coopanion/issues/44)）；
- Win11 + AMD 显卡整屏闪烁（[#814](https://github.com/Pal-AI-Lab/Coopanion/issues/814)）；NVIDIA 上整窗变黑（[#372](https://github.com/Pal-AI-Lab/Coopanion/issues/372)）；黑屏、闪烁的汇总帖（[#303](https://github.com/Pal-AI-Lab/Coopanion/issues/303)）；运行 63 小时后 GPU 内存泄漏 15 GB（[#813](https://github.com/Pal-AI-Lab/Coopanion/issues/813)）；
- 透明区域太大，有人专门提出来（[#744](https://github.com/Pal-AI-Lab/Coopanion/issues/744)）。

**对 PalDock 的意义**：
- 走动时移动小窗口（setBounds），不要改成全屏透明层。
- 窗口尺寸只包住身体和气泡，气泡展开时再临时扩大。

### 2. Windows 渲染进程和沙箱

- 默认沙箱下渲染进程崩溃，退出码 0x80000003，表现为白屏或桌宠不出现：[#239](https://github.com/Pal-AI-Lab/Coopanion/issues/239)、[#391](https://github.com/Pal-AI-Lab/Coopanion/issues/391)、[#832](https://github.com/Pal-AI-Lab/Coopanion/issues/832)、[#833](https://github.com/Pal-AI-Lab/Coopanion/issues/833)、[#835](https://github.com/Pal-AI-Lab/Coopanion/issues/835)、[#843](https://github.com/Pal-AI-Lab/Coopanion/issues/843)、[#851](https://github.com/Pal-AI-Lab/Coopanion/issues/851)。其中 #851 的用户把 `data\pet-window` 换成干净目录就恢复了，说明是窗口的配置或缓存坏了。
- 混合显卡下 GPU 进程崩溃，整个应用退出（[#345](https://github.com/Pal-AI-Lab/Coopanion/issues/345)）。
- 应对：开 crashReporter 留 minidump（[PR #840](https://github.com/Pal-AI-Lab/Coopanion/pull/840)）；渲染进程退出要写进日志（[PR #836](https://github.com/Pal-AI-Lab/Coopanion/pull/836)）。
- **PalDock**：
  - 桌宠崩溃不能带走主程序。
  - 渲染进程退出时自动重建窗口，并设上限。
  - 桌宠窗口的缓存放在单独目录，能一键重置。
  - P4-00 实验加一项「默认沙箱能否起来」。

### 3. WebGL、内存和资源泄漏

- WebGL 上下文丢失后桌宠无声消失，没有恢复路径（[#36](https://github.com/Pal-AI-Lab/Coopanion/issues/36)）；来回换形象会累积 WebGL 上下文，耗尽后画面空白（[#41](https://github.com/Pal-AI-Lab/Coopanion/issues/41)）。
- 事件数组无上限增长（[#40](https://github.com/Pal-AI-Lab/Coopanion/issues/40)）；麦克风和 AudioContext 泄漏，录音指示灯常亮（[#38](https://github.com/Pal-AI-Lab/Coopanion/issues/38)）。
- **PalDock**：
  - 形象尽量用 CSS 或精灵图，不上 WebGL / Live2D；真要用，就监听 `webglcontextlost` 并重建。
  - 换形象时释放旧资源。
  - 一日验收记录桌宠进程的内存、GPU 内存和句柄数。

### 4. 多显示器与 DPI

- 两块屏缩放不同时，拖到副屏后身体沉到屏幕下方（[#453](https://github.com/Pal-AI-Lab/Coopanion/issues/453)）、坐标整体偏移（[#395](https://github.com/Pal-AI-Lab/Coopanion/issues/395)）。
- 缩放从 200% 改回 100% 后，桌宠悬在半空（[#787](https://github.com/Pal-AI-Lab/Coopanion/issues/787)，仍开着；[PR #819](https://github.com/Pal-AI-Lab/Coopanion/pull/819) 修了「改缩放后重新铺满」）；整只沉到任务栏下面（[#714](https://github.com/Pal-AI-Lab/Coopanion/issues/714)）。
- 早期只能待在主屏、拖不到副屏（[#11](https://github.com/Pal-AI-Lab/Coopanion/issues/11)、[#14](https://github.com/Pal-AI-Lab/Coopanion/issues/14)）；拖到另一块屏时会先在旧位置闪一下（[PR #826](https://github.com/Pal-AI-Lab/Coopanion/pull/826)）。
- **PalDock**：P4-03 已经按显示器记位置、拔掉屏幕回主屏。还要补：
  - 监听 `display-metrics-changed`，改了缩放、工作区或任务栏位置就重新贴底；
  - 跨不同 DPI 的屏幕拖动要测；
  - 加进 P4-00。

### 5. 全屏应用与置顶

- 全屏游戏里桌宠被盖住后就不再恢复（[#393](https://github.com/Pal-AI-Lab/Coopanion/issues/393)、[#648](https://github.com/Pal-AI-Lab/Coopanion/issues/648)），要加「保持置顶」开关和可调的检查间隔。
- 有人要全屏时隐藏、全屏时关掉音效（[#777](https://github.com/Pal-AI-Lab/Coopanion/issues/777)、[#136](https://github.com/Pal-AI-Lab/Coopanion/issues/136)）；玩游戏时要「锁定模式」（[#557](https://github.com/Pal-AI-Lab/Coopanion/issues/557)）。
- 关掉 Windows「照片」应用，桌宠窗口就消失了（[#415](https://github.com/Pal-AI-Lab/Coopanion/issues/415)）。
- **PalDock**：
  - 全屏检测用前台窗口矩形和显示器比较（Windows），定时检查要有节流。
  - 置顶层级被抢走后要能自己恢复。

### 6. 气泡可靠性：「回执说显示了，实际没显示」反复出现

- 气泡没显示，回执却是「已开始显示」：[#553](https://github.com/Pal-AI-Lab/Coopanion/issues/553)、[#834](https://github.com/Pal-AI-Lab/Coopanion/issues/834)（仍开着）。
- 同一轮连发两条，第二条不显示（[#637](https://github.com/Pal-AI-Lab/Coopanion/issues/637)）；回合里有工具调用时文字丢失（[#619](https://github.com/Pal-AI-Lab/Coopanion/issues/619)）；以动作标记开头的话不进对话页（[#609](https://github.com/Pal-AI-Lab/Coopanion/issues/609)）。
- 气泡永久卡住（[#530](https://github.com/Pal-AI-Lab/Coopanion/issues/530)）；「忙」状态没收尾，「…」一直挂着（[#270](https://github.com/Pal-AI-Lab/Coopanion/issues/270)）；思考几分钟看起来像空闲（[#692](https://github.com/Pal-AI-Lab/Coopanion/issues/692)）。
- **PalDock**：
  - 气泡只是投递出口之一，状态以投递记录（P4-02，迁移 022）为准。
  - 渲染页回报「已显示」才算送达；一定时间没回报，就回退到系统通知。
  - 每个忙碌状态都要有结束事件，或者超时自动收尾。

### 7. 输入与焦点

- 出现时抢焦点，影响输入法候选窗（v0.1.5 修过 macOS 的层级和焦点）；双击打字框无法粘贴图片（[#382](https://github.com/Pal-AI-Lab/Coopanion/issues/382)）。
- 数位板、手写笔环境下悬停失效，指针在「抓取」和「箭头」之间闪烁（[#26](https://github.com/Pal-AI-Lab/Coopanion/issues/26)）。
- Linux/X11 上光标坐标是不更新的死值，点不到（[#119](https://github.com/Pal-AI-Lab/Coopanion/issues/119)）；Wayland 下拿不到 WebGL（[#369](https://github.com/Pal-AI-Lab/Coopanion/issues/369)）。
- 媒体键一直被上报为按下，导致双击快捷键永久失效（[#693](https://github.com/Pal-AI-Lab/Coopanion/issues/693)）；连按两下 Ctrl 的快捷键在复制粘贴时误触发（[#598](https://github.com/Pal-AI-Lab/Coopanion/issues/598)）。
- **PalDock**：Ctrl+Alt+Space 是组合键，没有双击误触的问题，保持。只有点击和快捷键打开输入框时才拿焦点。

### 8. 交互体验类的反馈（用户真实想要的）

- 能拖到屏幕任意位置，不只在底边（[#383](https://github.com/Pal-AI-Lab/Coopanion/issues/383)、[#554](https://github.com/Pal-AI-Lab/Coopanion/issues/554)、[#810](https://github.com/Pal-AI-Lab/Coopanion/issues/810)）；能拖到屏幕外面藏一半（[#668](https://github.com/Pal-AI-Lab/Coopanion/issues/668)）。
- 有人要横向「跟随鼠标」（[#675](https://github.com/Pal-AI-Lab/Coopanion/issues/675)）；有人要「主动打扰度」滑杆（[#285](https://github.com/Pal-AI-Lab/Coopanion/issues/285)）；有人希望默认的点击、摸头、待机行为能配置概率（[#440](https://github.com/Pal-AI-Lab/Coopanion/issues/440)）。
- 有人要「打字中」的动作，让人看出它在忙（[#824](https://github.com/Pal-AI-Lab/Coopanion/issues/824)）；有人要它分得清你是「正在打字」还是「已经发出」（[#282](https://github.com/Pal-AI-Lab/Coopanion/issues/282)）。
- 有人希望同时养多只（[#365](https://github.com/Pal-AI-Lab/Coopanion/issues/365)）。**这对 PalDock 很有意思**：可以让每个专业助手一只小形象，正在工作的那只站出来，直观显示团队分工。可以放进 P4-16 之后的候选里。

## 六、建议的落地方式

1. **P4-00 实验清单**补上：
   - 默认沙箱能否启动；
   - 渲染进程崩溃后能否自动重建；
   - 不同 DPI 的两块屏之间拖动；
   - 改缩放、任务栏位置后能否重新贴底；
   - 全屏游戏和视频；
   - 锁屏；
   - 长时间运行的 GPU 内存和句柄数。
2. **新增一项「桌宠交互」**（P4-19 或并入 P4-03/04），第一批只做第四节里的「高」：
   - 状态气泡（接 P4-16 的事件）；
   - 事件驱动的表情和动作；
   - 戳、摸、拎、甩的反射；
   - 待机小动作。

   全部在本地做，0 次模型调用。先出一版动效样稿（沿用 `scripts/p4/pet-preview.mjs`）给你看，再写代码。
3. **形象包 manifest 扩展**：加一次性动作、待机循环和走路帧；缺少的动作回退到姿态。
4. **第二批**：沿底边走动（移动小窗口）、悬停按钮、气泡细节、音效、穿透 + 按键临时可点、全屏变淡。
