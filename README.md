# <img src="./kan.png" width="64" height="64" align="middle" alt="勘"> 手（hands）

给 WhaleLife 装的一双手：列目录、读文件、写文件、跑本机命令、跑 node 脚本。

主干只负责对话与插件框架，碰不到硬盘。这个插件补上那一层，让助手能真的动文件、跑命令——但只在允许的根目录里动。

> **这是高权限插件。** 装上之后，模型可以读写你允许目录里的任何文件、执行任意命令。先读完「边界」那一节再决定装不装。

## 装

宿主启动时自动扫 `plugins/hands/`。从商店装，或手动把这几个文件放进 `plugins/hands/`，然后在「插件管理」里启用：

```text
<宿主目录>/plugins/hands/
├── plugin.yaml          # 清单
├── index.ts             # 五个工具
├── ui.ts                # 设置页（/plugins/hands/）
├── batch-wrapper.ps1    # 批处理用的 PowerShell 包装脚本
├── README.md
├── LICENSE
├── bin/tsc.cmd          # 开发用：调宿主 tsc 做检查（可不带）
└── data/                # 首次运行自动创建（config.json、backups/）
```

`index.ts` 里 `../../core/context.ts` 按这个位置解析，别挪；`batch-wrapper.ps1` 也要跟 `index.ts` 放同一层（它按相对路径找它）。

`docs/使用手.md` 是给人看的用法说明，`test/` 是五份自测脚本——都在仓库里，不随包发。

环境：Windows。`hands_run` 走 PowerShell 7 的 `pwsh.exe`（先看 MSI 固定路径，找不到交给 PATH），启动失败（ENOENT / EACCES / EPERM）自动回退 `powershell.exe` 重跑一次。想固定用哪一个，设环境变量 `HANDS_SHELL`：`pwsh` 固定走 7（不再回退，起不来时 `hands_run` 直接失败并说明原因）、`powershell` 固定走 5.1。其余工具跨平台；插件 API `1.x`；`depends` 为空。

## 配置

`plugins/hands/data/config.json`：

```json
{
  "roots": ["D:\\我的工作区"],
  "timeout_ms": 60000,
  "max_output_chars": 20000,
  "max_batch": 200,
  "batch_output_chars": 60000,
  "transient_output": true,
  "backup_keep_days": 30
}
```

| 键 | 默认 | 说明 |
|---|---|---|
| `roots` | `[]` | 允许操作的根目录。**留空时回落到宿主自己的工作目录**；写 `"*"` 表示不限，非常不建议 |
| `timeout_ms` | `60000` | 单条命令超时 |
| `max_output_chars` | `20000` | 输出超长就掐头去尾，中段留一句提示 |
| `backup_keep_days` | `30` | 覆盖前副本保留天数 |
| `backup_max_bytes` | `1073741824` | 副本目录总量上限，超了从最旧的删 |
| `encoding_prelude` | `false` | 设 `true` 时每条命令前加控制台 UTF-8 两行 |
| `transient_output` | `true` | 命令输出只当轮可见，长期记忆只留极简回执 |
| `max_batch` | `200` | `hands_run` 一次 `commands[]` 最多几条（1–500） |
| `batch_output_chars` | `60000` | 批处理整批输出预算（2000–400000）；失败的输出优先保留 |
| `deny_patterns` | 13 条（见源码） | 命中即拒的命令片段，如格式化、删分区、改引导、改权限、关机等 |

写进去的键覆盖默认值，没写的沿用默认。

## 工具

| 工具 | 作用 | 危险级 |
|---|---|---|
| `hands_list` | 列目录，`depth` 上限 3；超过按 3 处理并在末尾标注 | safe |
| `hands_read` | 按行读文本；头部写「第 a–b 行，共 N 行」，越界报错，空文件与不存在分开报 | safe |
| `hands_write` | 写或追加文本，自动建父目录；覆盖前留副本，可带 `expected_sha256` 比对 | full |
| `hands_run` | 跑 PowerShell 脚本，可带 `verify_files` 写后核验；传 `commands[]` 一次跑一批，逐条给退出码；输出只当轮可见 | full |
| `hands_node` | 跑 node 脚本（`.mjs`，可用 `import` 与顶层 `await`）；可带 `verify_files`；输出只当轮可见 | full |

`verify_files` 是「说写好了」的唯一凭据：命令跑完回读文件，逐条报哪个字面量在、哪个不在。没有这个回执，只能报「命令执行过，文件未验证」。

每个文件至少要有一条断言：`contains`（必须出现）/ `absent`（必须消失）/ `expected_sha256`（写后文件的 sha256 必须等于它，64 位十六进制；二进制或要精确核验内容时用）/ `create_only: true`（这次是新建：执行前不该存在、执行后必须存在）。`已满足且无变化` 意思是内容原本就相同、这次没改写——不要报成改了文件；核验失败时文件可能已经变了，先读取核对再决定，不要自动重试同一条。

## 批处理：`hands_run({ commands: [...] })`

一次调用只起一个 PowerShell，按顺序跑一批命令——省掉每条各起一次进程的固定开销（一次约 1.7 秒）。

```jsonc
hands_run({
  commands: ["git status --short", "node --test tests/x.test.ts"],
  stop_on_error: false,          // 可选，默认 false：跑完为止；true 则第一条失败就停
  cwd: "K:\\WhaleLife\\whalelife", // 可选，每条命令都在这个目录里跑
  timeout_ms: 600000,            // 整批共用
  verify_files: [...]            // 整批跑完统一核验一次
})
```

- `commands` 与 `command` 二选一；最多 `max_batch` 条（默认 200）
- 每条命令一个独立 runspace：一条里的 `exit`、`throw`、语法错，不会把后面的带下水
- 回执里逐条给摘要行：`[2/5] ✓ 退出码 0 · 40ms · 输出 1.2k`；失败的行标 ✗，把 stderr 留在前面
- `exit_codes` 与输入等长；没跑到的填 `null`。`exit N` 在 runspace 里拿不到退出码，只能标成「已 exit」，不瞎判成 0
- 整批输出超 `batch_output_chars` 就截：先保证摘要和失败的正文，剩下的按剩余额度从头尾留
- **整批预检**：任何一条命中 `deny_patterns`，整批都不执行（不是跑到第 10 条才发现第 11 条违规）
- 变量互相隔离，但 `$env:` 和已加载模块会跨条泄漏（同一个进程）；每条跑完会 `Set-Location` 回 cwd

## 设置页

`/plugins/hands/`（插件管理 → 手）。页面用宿主的宽版布局，最底下「保存」写进 `data/config.json`。能改的：沙箱权限三档、允许操作的根目录、命令超时、单条输出上限、一批最多几条、整批输出预算、禁止项、备份保留天数、`transient_output`。

**沙箱权限**是三档滑块：`只工作目录`（roots 留空）/ `指定目录`（自己列）/ `不限`（roots 写 `*`）。它不是操作系统沙箱——只是把「手」检查的路径参数限制在列出的目录里；PowerShell、node 真能到哪儿，这条路管不住。切到「不限」会弹一次确认，服务端也要求带 `confirm_unrestricted: true` 才认。

**`transient_output` 改了要 reload hands 才生效**——工具注册方式变了，签名会对不上。保存后页面会提示待重载；这期间插件保持常驻，别让它睡过去再叫醒（签名漂移会被隔离）。

## 休眠

`plugin.yaml` 里写了 `hibernation: true`：闲置到全局阈值（默认 5 分钟）就释放进程；再调 `hands_run` / `hands_read` 或打开页面会自动唤醒。它不碰别的服务、也没有 `ctx.effect`，是能睡的那一档。唯一被按住常驻的是 `transient_output` 改了还没 reload 的那段时间（见上一节）。

## 边界

- **路径闸**：每个路径参数都要落在 `roots` 之内，越界直接报错，不静默换成别的路径。
- **拒绝清单只是防手滑**，不是安全边界——子在串认字，早晚误伤或漏过一次。真要防，靠 `roots` 只开一个专门目录。
- **没有沙箱**：`hands_run` 跑的是你当前用户的权限。它拦不住存心使坏的模型，只拦得住「模型不知道自己在干什么」。
- **建议**：单独开一个目录给助手用，`roots` 只指向它，重要的东西放外面。

## 规矩（都是踩出来的，大多已写进代码）

**编码三条**

1. **临时 `.ps1` 必须带 BOM**。PowerShell 5.1 读无 BOM 的脚本按系统 ANSI 解析，中文注释会让报错指向看起来没错的行。但 `config.json`、`plugin.yaml`、`.md` 反过来——**必须无 BOM**，别的解析器会把 BOM 当内容。
2. **读文件用 `Get-Content -Raw -Encoding UTF8`**，判断读对没读对别数替换符、也别比长度（GBK 会把三字节的 UTF-8 解成「双字节 + 落单字节」，长度反而变、替换符一个没有）。要判就直接 `ConvertFrom-Json` 让解析器炸。
3. **写文件别用 PowerShell 重定向**。`>`、`Out-File`、`Set-Content` 在 5.1 上不是 UTF-16 就是 GBK，`Set-Content -Encoding utf8` 一定带 BOM，而 `utf8NoBOM` 是 6+ 才有。要无 BOM 只有 `[IO.File]::WriteAllText($p,$t,(New-Object Text.UTF8Encoding($false)))`，或者干脆用 `hands_node`。

代码里已经做了两层兜底：`hands_run` 生成的脚本开头默认 `Get-Content` / `Import-Csv` 按 utf8 读，`Out-File` / `Set-Content` / `Add-Content` 按 utf8 写；显式写的 `-Encoding` 仍以显式为谁。刻意**没设** `[Console]::OutputEncoding`——那会连带改原生命令的解码，`ipconfig` 这类中文输出会烂。

**执行两条**

4. **失败的命令不能报退出码 0**。PowerShell 默认不因非终止性错误改退出码，所以脚本末尾固定追加 `if (-not $?) { exit 1 }`。判断成败看退出码，不看有没有输出。
5. **`$` 不能被外层吃掉**。早期用 `execFile("powershell.exe", ["-Command", cmd])`，实参先过一层 Windows 命令行解析，双引号里的 `$value` 在 PowerShell 看到之前就没了。现在脚本落成临时文件，用 `-File` 跑，平面参数，`$` 原样进脚本。

**异常与输出**

6. **工具不许抛异常**。宿主把工具抛的异常当插件故障，会撤掉该插件的全部工具入口——一处小错，满盘皆输。所有工具函数都过一层 `safe()`，异常在插件内收口成 `错误：<原因>`。读文件只有 `ENOENT` 算「本来就不存在」，别的读错误必须原样报。
7. **`hands_run` / `hands_node` 是 transient**。正文只对当轮可见，入档的只有一条极简回执：`tool`、`ok`、`exit_code`、`command_head` 前 120 字、`output_chars`、`ms`，有核验时再带三项计数。一次几万字符的 `Get-ChildItem -Recurse` 不再把记忆撑爆——回执两百字符左右，和输出多大无关。

   代价三条，选之前看清：这一轮调过 `hands_run`，整轮被标成「含临时资料」，工具参数和独立事实都写不进去；写入核验失败后的自动修复请求得下一轮才触发；执行档案里这次调用的 id 变成 `temporary_<hash>`，翻旧账按时间找。

   不想承担就设 `"transient_output": false`，回到整段入档。真想留档的输出写进文件，别指望从记忆里捞。

**写入两条**

8. **覆盖前先留副本**。原始字节写到 `data/backups/<时间戳>-<sha前8>-<文件名>`，按天数与总量自动清。备份失败就中止写入，不假装留了退路。
9. **可带 `expected_sha256`**。给了就先比对当前哈希，不符拒写并报出两边前 12 位。读完决定改之前，把读到的哈希带上——这是防「改在过时内容上」的唯一办法。

**一个环境坑**

10. **要改 PATH 就改 `$env:PATH`，别碰 `process.env`**。Windows 环境变量名不区分大小写，但 Node 把键保留成 `Path`；再建一个 `PATH` 键，传给子进程时系统目录会丢，连 `powershell.exe` 都搜不到——报 `spawn ENOENT`，而文件读写照常，看着像「只有命令坏了」。

## `hands_run` 还是 `hands_node`

按「碰的是什么」分，不按喜好分：

| 碰什么 | 用哪个 | 为什么 |
|---|---|---|
| 字符串、编码、JSON、源码、命令输出落盘 | **`hands_node`** | node 默认 UTF-8、写出来不带 BOM，`JSON.parse` 本身就是一次校验 |
| 进程、端口、窗口句柄、结束进程、调外部程序 | **`hands_run`** | 这些 node 里没有现成路子，硬换是绕远 |

把命令输出写进文件时尤其注意：`git diff > fix.patch` 这种重定向会啃坏中文，症状是 `git apply` 只报一行锚点对不上，看着像内容写错，其实文件里那几个字已变成替换符。正确写法是 `spawnSync` 抓 stdout 的 Buffer 直接 `writeFileSync`，中途不转字符串，写完回读字节数、U+FFFD 计数、换行数三样。

## 测试

五份脚本不过宿主，直接加载插件本体：

```text
node test/smoke.mjs       # 主体功能
node test/boundary.mjs    # 读文件的边界与报错
node test/batch.mjs       # 批处理：退出码、预算、截断、异常
node test/settings.mjs    # 设置页提交处理：校验、通配确认、重载开关
node test/hibernation.mjs # 休眠：待重载期间保持常驻
```

要在插件目录里跑（`cd plugins/hands && node test/smoke.mjs`）——测试用当前目录当允许根目录。

`smoke` 覆盖列目录、读、越界拒绝、变量符不展开、中文不乱码、失败命令非零退出、禁止项拦截、写、写后核验、回执不抄正文、覆盖前留副本、`expected_sha256` 不符拒写与相符放行。`boundary` 覆盖头部格式、中间读、offset 越界、等于总行数、空文件、不存在、负数与小数 offset、`limit` 0、`depth` 超限标注。

这几份都在仓库里，不随 `.wlpkg.gz` 发。

## 许可

AGPL-3.0-only，与 WhaleLife 主干一致。见 [LICENSE](LICENSE)。

本插件不是 WhaleLife 官方组件，调用宿主公开的插件接口，不修改主干代码。
