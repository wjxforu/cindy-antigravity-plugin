# 调试这份插件

链路是三层：**Cindy（宿主）→ `agy-acp.js`（本插件的中继）→ `agy acp`**。任何「没反应 / 卡住 / 没有输出」都先判断是这三层里的哪一层，再动手。

## 1. 先分清哪一层

三条互相独立的证据，缺一不可：

| 层 | 证据在哪 | 说明 |
|---|---|---|
| Cindy → 插件 | 插件 trace（见 §2）或插件 stderr | 有没有收到那一帧 |
| 插件 → agy | `~/.gemini/antigravity-cli/log/acp-server-<时间>-<pid>.log` | 搜 `ACP Request received: <method>`；agy 收到什么一目了然 |
| 宿主自己的判断 | `~/Library/Application Support/CindyGlobal/logs/main-YYYY-MM-DD.log` 与 `agent-YYYY-MM-DD.ndjson` | 例如 `acp: agent did not settle a cancelled prompt in time` 表示宿主以为发出去了 |

典型组合：

- **插件 trace 有帧、agy 日志没有请求** → 中继在插件内部丢了（分帧/缓冲问题）。
- **插件 trace 没有帧、agy 也没有** → 帧在插件之前就没了，查宿主（Cindy 版本、传输上限）。
- **agy 收到了但没输出** → 往模型/上游查，别再怀疑中继。

单次会话的日志在 `.../logs/sessions/<sessionId>/YYYY-MM-DD.ndjson`。

## 2. 诊断版插件（只记形状，不记内容）

不要改安装目录，复制一份源码再改：

```sh
cp -R ~/code/cindy-antigravity-plugin /tmp/agy-debug && rm -rf /tmp/agy-debug/.git /tmp/agy-debug/*.cindy
```

加一个 trace 模块，写 `~/.config/cindy-antigravity/debug/<name>-<ts>-<pid>.jsonl`，**只记形状**：

- `initialize`：`agentCapabilities.promptCapabilities`、`agentCapabilities.sessionCapabilities`
- 每一帧：method、字节数、行尾是否 LF
- `session/prompt` 的内容块：`type` / `mimeType` / `dataChars` / `textChars` / URI 的 scheme 与后缀
- 不写正文、不写图片字节、不写完整路径

挂载点只有两个：

- `agy-acp.js` 里 `input.pipe(traced)`：在 `attachSteering` 之前插一个 `lineTransform`，逐帧记录**收到什么**。
- 同文件里 `output` 的 `lineTransform`：记录 **agy 回了什么**，以及 `initialize` 的能力。

然后 `ghost_forge_install({dir:"/tmp/agy-debug"})` 覆盖安装（同版本号也行，会原位更新），复现一次真实会话，读 jsonl，最后用仓库源码再装一次**恢复干净版**：

```sh
# 恢复
ghost_forge_install({dir:"~/code/cindy-antigravity-plugin"})
```

核对恢复成功：安装目录里没有 trace 模块，且 `agy-acp.js` 与仓库逐字一致。

注意：插件进程是**按会话**起的，改完必须新开会话才生效。

## 3. 直接打通 agy（跳过 Cindy 和插件）

最小的 ACP 客户端：`spawn` 本机 `agy`，参数 `['--settings', '{"useG1Credits":false}', 'acp', '--disable-telemetry']`，stdin/stdout 各一行一条 JSON。

```js
// initialize → 拿到 agentCapabilities
{ jsonrpc:'2.0', id:1, method:'initialize', params:{ protocolVersion:1,
  clientCapabilities:{ fs:{ readTextFile:false, writeTextFile:false } } } }

// 开会话（cwd 必填；additionalDirectories 可选）
{ jsonrpc:'2.0', id:2, method:'session/new', params:{ cwd:'/path/to/project', mcpServers:[],
  additionalDirectories:['/path/to/extra'] } }

// 一轮提示（内容块数组；图片就是下面这种块）
{ jsonrpc:'2.0', id:3, method:'session/prompt', params:{ sessionId, prompt:[
  { type:'image', mimeType:'image/png', data:'<base64>' },
  { type:'text', text:'这张图里写着什么？' } ] } }
```

几个零成本或低成本的探测技巧：

- **验证帧能解析**：把 `sessionId` 写成一个不存在的值。agy 回 `Session not found`，说明整帧被正确解析（不会跑模型）。
- **验证 skill 发现**：`session/new` 之后 agy 会推 `session/update` 的 `available_commands_update`。带与不带 `additionalDirectories` 各开一次，比较 `availableCommands` 的数量与名字——完全不用跑模型。
- **验证能力声明**：`initialize` 的返回里，`agentCapabilities.promptCapabilities.image`、`agentCapabilities.sessionCapabilities.additionalDirectories` 决定后续能不能用对应功能（注意都在 `agentCapabilities` 下面）。

同样的脚本把 `agy` 换成 `node agy-acp.js` 就是**走真实中继**的验证：两边结论一致，说明中继没动内容。

## 4. 已经踩过的坑（判据都留在这里）

- **一条消息被拆成多条**：看字节数差。U+2028/U+2029 被当成换行时，7 个分隔符会让帧少 **14 字节**（各 3 字节换行成 1 字节）。判定方法：`Buffer.byteLength` 对比。
- **大帧整段消失**：Cindy 0.1.143（2026-11-20 构建）把整条 ACP 消息一次 base64 写入，接收端对 >2 MiB 的帧**静默丢弃**。表现为插件 trace 无帧、agy 无请求、宿主日志 `did not settle a cancelled prompt in time`。上游 `ad154c685c`（11-22）改为按 2 MiB 切段后修复。阈值换算：单条消息 >约 1.5 MiB，图片 >约 1.1 MB。
- **「能不能读文件」不能用来验证附加目录**：agy 的读文件工具不受 workspace 限制（不带任何目录也能读 `/tmp`，零权限请求）。判据必须用 §3 的 `available_commands_update`。
- **插件自己的单帧上限**：`agy-steering.js` 的 `lineTransform` 默认 64 MiB；超过会终止会话。一张 13 MB 的图就是 17.6 MB 的单行。

## 5. 隐私约定

诊断日志只记形状与计数，不记提示词正文、不记图片字节、不记完整路径；文件权限 `0600`，目录 `0700`。排查结束后把 `~/.config/cindy-antigravity/debug/` 一起清掉。
