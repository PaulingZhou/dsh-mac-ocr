#!/usr/bin/env node
// patch-deepseek-image-ocr.mjs — 给 dsh-llm-deepseek 适配器打「贴图 → 本地 OCR」补丁。
//
// 解决的问题：DeepSeek 官方适配器只声明 text 输入，GUI 贴图发送时被前置检查直接
// 拒绝（"Model ... does not support image input."）。本补丁：
//   1) inputModalities 声明 ["text", "image"] → 放行 GUI 贴图与 read_image 工具；
//   2) 适配器 request() 发送前把 image 块从附件库读出字节，交 macocr 本地 OCR，
//      替换成文字块；DeepSeek 接口永远只收到纯文本（结果按 sha256 缓存）。
//
// 用法:
//   node patch-deepseek-image-ocr.mjs            # 打补丁（自动定位 DSH 安装）
//   node patch-deepseek-image-ocr.mjs --revert   # 从备份还原
//   node patch-deepseek-image-ocr.mjs --file <index.js 路径>   # 指定文件
//
// 特性: 幂等（重复运行安全）；首次打补丁前自动备份（<file>.dsh-macocr.bak）；
//       自动定位常见安装位置（Homebrew / pnpm / nvm / ~/.dsh profile），
//       也可用环境变量 DSH_LLM_DEEPSEEK_INDEX 指定；可自愈 v1 旧版的
//       `ocrMessages(options)` 调用 bug；补丁后自动做 node --check 语法校验。

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const macocrBin = join(__dirname, "macocr");

const MARKER_V1 = "// [dsh-macocr-patch v1]";
const MARKER_V2 = "// [dsh-macocr-patch v2]";
const IMPORT_ANCHOR = 'import { EventSourceParserStream } from "eventsource-parser/stream";';
const BACKUP_SUFFIX = ".dsh-macocr.bak";
const CALL_SITE_OK = "serializeRequest({ ...options, messages: ocrMessages(options.messages) }, connection.defaults)";
const CALL_SITE_BUGGY = "serializeRequest(ocrMessages(options), connection.defaults)";
const CALL_SITE_ORIGINAL = "serializeRequest(options, connection.defaults)";

const helperBlock = `import { execFileSync } from "node:child_process";
import { existsSync as _existsSync, mkdirSync as _mkdirSync, readFileSync as _readFileSync, unlinkSync as _unlinkSync, writeFileSync as _writeFileSync } from "node:fs";
import { homedir as _homedir, tmpdir as _tmpdir } from "node:os";
import { join as _join } from "node:path";
${MARKER_V2}
const _OCR_BIN = process.env.DSH_MACOCR_BIN ?? ${JSON.stringify(macocrBin)};
const _OCR_CACHE = _join(_tmpdir(), "dsh-macocr-cache");
const _OCR_ROOT = _join(process.env.DSH_HOME ?? _join(_homedir(), ".dsh"), "attachments", "v1", "objects");
function _ocrImageBytes(block) {
	const ref = block.attachment;
	if (ref === void 0) return null;
	const match = /^sha256:([a-f0-9]{64})$/.exec(String(ref.attachmentId));
	if (match === null) return null;
	const sha = match[1];
	const cacheFile = _join(_OCR_CACHE, sha + ".txt");
	if (_existsSync(cacheFile)) return _readFileSync(cacheFile, "utf8");
	const src = _join(_OCR_ROOT, sha.slice(0, 2), sha);
	if (!_existsSync(src)) return null;
	const ext = ref.mediaType === "image/png" ? ".png" : ref.mediaType === "image/jpeg" ? ".jpg" : ref.mediaType === "image/webp" ? ".webp" : ".gif";
	const tmp = _join(_OCR_CACHE, sha + ext);
	let text = null;
	try {
		_mkdirSync(_OCR_CACHE, { recursive: true });
		_writeFileSync(tmp, _readFileSync(src));
		text = execFileSync(_OCR_BIN, [tmp], { encoding: "utf8", timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
	} catch {
		text = null;
	} finally {
		try { _unlinkSync(tmp); } catch {}
	}
	text = text === null ? null : text.trim();
	if (text !== null) {
		try { _writeFileSync(cacheFile, text); } catch {}
	}
	return text;
}
function _ocrBlocks(blocks) {
	const out = [];
	for (const block of blocks) {
		if (block.type === "image") {
			const text = _ocrImageBytes(block);
			if (text === null) {
				out.push({ type: "text", text: "[图片：OCR 识别失败]" });
			} else if (text.length === 0) {
				out.push({ type: "text", text: "[图片：本地 OCR 未识别到文字内容]" });
			} else {
				out.push({ type: "text", text: "[图片本地OCR识别结果]\\n" + text });
			}
			continue;
		}
		if (block.type === "tool-result" && Array.isArray(block.content)) {
			out.push({ ...block, content: _ocrBlocks(block.content) });
			continue;
		}
		out.push(block);
	}
	return out;
}
function ocrMessages(messages) {
	return messages.map((m) => ({ ...m, content: _ocrBlocks(m.content) }));
}
`;

const replacements = [
  // 1) 声明 image 输入能力（两处：modelInfo 与 resolveModel 回退分支）
  { from: 'inputModalities: ["text"]', to: 'inputModalities: ["text", "image"]', expect: 2 },
  // 2) 发送前 OCR 预处理（必须传 options.messages 数组，不能传整个 options 对象）
  { from: CALL_SITE_ORIGINAL, to: CALL_SITE_OK, expect: 1 },
];

// ── 定位目标文件 ──────────────────────────────────────────────────────────
// 兼容多种安装布局：npm 扁平 node_modules、pnpm 符号链接、@deepseek-ai/dsh 包内的
// 嵌套 node_modules。符号链接目录 isDirectory() 为 false，因此不依赖该判断，
// 只以「目标文件是否存在」为准。
function findInRoot(root, depth = 0) {
  const out = [];
  if (depth > 4 || !existsSync(root)) return out;
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(root, e.name);
    if (!(e.isDirectory() || e.isSymbolicLink())) continue;
    if (e.name === "dsh-llm-deepseek") {
      const ip = join(p, "lib", "index.js");
      if (existsSync(ip)) out.push(ip);
      continue;
    }
    if (e.name === "@deepseek-ai" || e.name === "node_modules" || existsSync(join(p, "node_modules"))) {
      out.push(...findInRoot(p, depth + 1));
    }
  }
  return out;
}

function locateTargets() {
  const explicit = process.env.DSH_LLM_DEEPSEEK_INDEX;
  const files = new Set();
  if (explicit && existsSync(explicit)) files.add(realpathSync(explicit));
  const roots = [
    "/opt/homebrew/lib/node_modules",
    "/usr/local/lib/node_modules",
    join(homedir(), ".dsh", "profiles", "node_modules"),
    join(homedir(), ".npm-global", "lib", "node_modules"),
    join(homedir(), ".local", "share", "pnpm", "global"),
    join(homedir(), "Library", "pnpm", "global"),
  ];
  if (process.env.NVM_DIR) roots.push(join(process.env.NVM_DIR, "versions", "node"));
  if (process.env.ASDF_DIR) roots.push(join(process.env.ASDF_DIR, "installs", "nodejs"));
  for (const root of roots) {
    for (const p of findInRoot(root)) {
      try { files.add(realpathSync(p)); } catch { files.add(p); }
    }
  }
  return [...files];
}

// ── 单个文件的处理 ────────────────────────────────────────────────────────
function revertFile(file) {
  const backup = file + BACKUP_SUFFIX;
  if (!existsSync(backup)) {
    console.log(`无备份可还原: ${file}`);
    return "nobackup";
  }
  copyFileSync(backup, file);
  console.log(`已还原: ${file}`);
  return "reverted";
}

function checkSyntax(file) {
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    return true;
  } catch (e) {
    console.error(`语法校验失败: ${file}`);
    console.error(String(e.stderr ?? e.message));
    return false;
  }
}

function patchFile(file) {
  const original = readFileSync(file, "utf8");

  // 已打过补丁：验证/自愈
  if (original.includes(MARKER_V1) || original.includes(MARKER_V2)) {
    if (original.includes(CALL_SITE_BUGGY)) {
      writeFileSync(file, original.split(CALL_SITE_BUGGY).join(CALL_SITE_OK));
      console.log(`自愈 v1 旧版 bug（ocrMessages(options) → options.messages）: ${file}`);
      if (!checkSyntax(file)) {
        console.error(`!! 语法校验失败，请手动检查: ${file}`);
        process.exitCode = 1;
      }
      return "healed";
    }
    if (original.includes(CALL_SITE_OK)) {
      // 检查注入的 macocr 路径是否与当前包位置一致（目录被移动/重命名后需要更新）
      const pathRe = /const _OCR_BIN = process\.env\.DSH_MACOCR_BIN \?\? ("[^"]*");/;
      const m = original.match(pathRe);
      const expected = JSON.stringify(macocrBin);
      if (m !== null && m[1] !== expected) {
        const next = original.replace(pathRe, `const _OCR_BIN = process.env.DSH_MACOCR_BIN ?? ${expected};`);
        writeFileSync(file, next);
        console.log(`已更新 macocr 路径（${m[1]} → ${expected}）: ${file}`);
        if (!checkSyntax(file)) {
          console.error(`!! 语法校验失败，请手动检查: ${file}`);
          process.exitCode = 1;
        }
        return "patched";
      }
      console.log(`已打过补丁且调用点正确，跳过: ${file}`);
      return "skipped";
    }
    console.warn(`已打过补丁但调用点未知，跳过（请人工检查）: ${file}`);
    return "failed";
  }

  if (!original.includes(IMPORT_ANCHOR)) {
    console.error(`未找到锚点 import 行（DSH 版本可能不兼容），跳过: ${file}`);
    return "failed";
  }

  // 首次打补丁：先备份
  const backup = file + BACKUP_SUFFIX;
  if (!existsSync(backup)) {
    copyFileSync(file, backup);
    console.log(`已备份原文件: ${backup}`);
  }

  let next = original;
  let ok = true;
  for (const { from, to, expect } of replacements) {
    const count = next.split(from).length - 1;
    if (count === 0) {
      console.error(`未找到替换目标「${from.slice(0, 60)}…」（DSH 版本可能不兼容），中止本文件: ${file}`);
      ok = false;
      break;
    }
    if (count !== expect) {
      console.warn(`替换目标出现 ${count} 次（预期 ${expect}），仍全部替换: ${from.slice(0, 60)}…`);
    }
    next = next.split(from).join(to);
  }
  if (!ok) return "failed";

  next = next.replace(IMPORT_ANCHOR, IMPORT_ANCHOR + "\n" + helperBlock);
  writeFileSync(file, next);

  if (!checkSyntax(file)) {
    console.error(`!! 语法校验失败，尝试从备份还原: ${file}`);
    copyFileSync(backup, file);
    return "failed";
  }
  console.log(`已补丁: ${file}`);
  return "patched";
}

// ── 入口 ──────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const revert = args.includes("--revert");
const listTargets = args.includes("--list-targets");
const fileFlag = args.findIndex((a) => a === "--file");
const explicitFile = fileFlag >= 0 ? args[fileFlag + 1] : void 0;

const targets = explicitFile ? [explicitFile] : locateTargets();
if (targets.length === 0) {
  console.error("未找到 dsh-llm-deepseek 适配器文件。");
  console.error("可用 --file <路径> 或环境变量 DSH_LLM_DEEPSEEK_INDEX 指定。");
  process.exit(1);
}

if (listTargets) {
  for (const file of targets) console.log(file);
  process.exit(0);
}

const results = [];
for (const file of targets) {
  results.push(revert ? revertFile(file) : patchFile(file));
}
const needsRestart = results.includes("patched") || results.includes("healed") || results.includes("reverted");
if (needsRestart) {
  console.log(revert ? "还原完成，请重启 dsh web 服务。" : "补丁完成，请重启 dsh web 服务后生效。");
} else if (results.some((r) => r === "failed")) {
  console.log("存在未完成项，请根据上方提示处理。");
} else {
  console.log("无变更，无需重启。");
}
