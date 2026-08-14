# dsh-mac-ocr — 让 DSH 聊天框支持贴图（本地 OCR 方案）

给 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的
Web 聊天框补上「贴图」能力：图片粘贴后先在本地用 **macOS 自带 Vision 框架 OCR**
转成文字，再发给模型。零联网、零 API 费用、图片不出本机。

> 适用场景：当前模型是纯文本模型（如 deepseek-v4-flash），GUI 贴图会报
> `Model ... does not support image input.` / `UNSUPPORTED_CONTENT`。

## 原理

```
你贴图 → GUI 存图到 ~/.dsh/attachments → 发送前适配器拦截 image 块
       → 读出图片字节 → macocr（macOS Vision 本地 OCR，支持中英文）
       → 替换成 [图片本地OCR识别结果] 文字块 → DeepSeek 接口只收到纯文本
```

- `macocr`：Swift + Vision 框架（`VNRecognizeTextRequest`）编译的命令行 OCR 工具，支持中文+英文。
- 补丁打在 `dsh-llm-deepseek` 适配器上：声明 image 输入能力（放行前置检查），
  并在发送前把 image 块转成文字（结果按 sha256 缓存，重复图片不重复识别）。

## 适用条件

| 条件 | 要求 |
|---|---|
| 系统 | macOS 13 (Ventura) 及以上（Vision 中文 OCR 的最低要求） |
| 软件 | 已安装 DSH（`dsh web` 能跑起来）；Node.js（DSH 自带依赖） |
| 编译 | 需要 `swiftc`（Xcode 命令行工具），或直接使用包内 arm64 预编译 macocr |
| 版本 | 已在 DSH 0.1.0-rc.6 验证；其他版本若锚点字符串不同，脚本会明确报错并跳过，不会破坏文件 |

## 安装（三步）

```bash
# 1. 解压本包（zip 或 git clone 都行），进入目录
cd dsh-mac-ocr

# 2. 一键安装（自动定位 DSH 适配器、编译 macocr、打补丁、语法自检）
bash install.sh

# 3. 重启 dsh web 服务（在运行 dsh web 的终端 Ctrl+C，再重新运行 dsh web）
```

安装后，在聊天框直接粘贴图片即可，模型会收到：

```
[图片本地OCR识别结果]
<图片中的文字内容，按阅读顺序>
```

图片没有文字时收到 `[图片：本地 OCR 未识别到文字内容]`，识别失败时收到
`[图片：OCR 识别失败]`。

## 手动打补丁（可选）

```bash
node patch-deepseek-image-ocr.mjs            # 打补丁（自动定位安装位置）
node patch-deepseek-image-ocr.mjs --list-targets   # 查看定位到的适配器文件
node patch-deepseek-image-ocr.mjs --revert   # 从备份还原（卸载）
node patch-deepseek-image-ocr.mjs --file <index.js 路径>   # 指定文件
```

- 首次打补丁前自动备份原文件为 `index.js.dsh-macocr.bak`；`--revert` 用它还原。
- 脚本幂等，重复运行安全；会自动**自愈**旧版（v1）补丁的
  `ocrMessages(options)` 传参 bug。
- 定位不到时：设置环境变量 `DSH_LLM_DEEPSEEK_INDEX=/path/to/dsh-llm-deepseek/lib/index.js`，
  或用 `--file` 指定。

## 卸载

```bash
bash uninstall.sh     # 还原适配器，然后重启 dsh web
```

## 单独使用 macocr（不装 DSH 也能用）

```bash
./macocr 图片.png                  # 输出识别文字（按阅读顺序）
./macocr --json 图片.png           # 结构化输出（文本+置信度+坐标）
./macocr --classify 图片.png       # 额外输出场景分类（尽力而为）
```

重新编译（Intel Mac 必须重新编译，包内预编译版是 arm64）：

```bash
swiftc -O macocr.swift -o macocr
# 若在受限环境编译失败，改用包内模块缓存：
# TMPDIR=.build-cache swiftc -O -module-cache-path .build-cache/modules macocr.swift -o macocr
```

## 已知限制

- 只认**文字**：截图、文档、表格、带文字的图效果很好；纯照片（无文字）识别不出内容。
- 子代理续聊里贴图仍被客户端拒绝（`SUBAGENT_IMAGE_UNSUPPORTED`），属另一处限制。
- 补丁只改本地文件；DSH 升级后补丁可能丢失，重跑一次 `bash install.sh` 即可。
- 若 DSH 换了新版本且代码结构变化，脚本会提示「未找到替换目标」并跳过，
  不影响原文件，可等待本包更新。

## 分享给其他人

- 直接发本目录的 zip（含 arm64 预编译 macocr），或推到 GitHub 让大家
  `git clone` 后按上面三步安装。
- Intel Mac 用户无需预编译版，install.sh 会自动用 swiftc 重新编译。
- 遇到定位不到适配器的情况，多半是 DSH 装在非标准位置，用
  `DSH_LLM_DEEPSEEK_INDEX` 指一下即可。
