/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/*! WhaleLife「手」插件：跑命令、读写文件、列目录。
 * 只调用公开接口；所有异常在本插件内收口，绝不向宿主抛出——
 * 宿主的 worker 包装器把工具异常视为插件故障，会直接撤销全部工具入口。
 *
 * 一条借自上游 computer 插件的做法：
 *  hands_write 覆盖已有文件前先留副本（30 天 / 1 GiB 上限），并支持
 *     expected_sha256 做版本比对——对不上就拒写，不静默盖掉别人的改动。
 */
import type { Context } from "whalelife";
import { execFile } from "node:child_process";
import { readFile, writeFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { resolve, dirname, isAbsolute, sep, join, basename, parse } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { renderHandsPage, sandboxModeOf } from "./ui.ts";

const DEFAULTS = {
  roots: [] as string[], // 留空表示未配置：回落到宿主自己的工作目录，不把作者机器路径写进包里
  timeout_ms: 60_000,
  max_output_chars: 20_000,
  backup_keep_days: 30,
  backup_max_bytes: 1024 * 1024 * 1024,
  encoding_prelude: false, // true 时给每条命令加上控制台 UTF-8 两行（README 第 10 条）
  transient_output: true, // 命令正文只当轮可见，长期记忆只留极简回执；关掉则整段输出永久入档
  max_batch: 200, // hands_run 的 commands 一次最多几条（1–500）
  batch_output_chars: 60_000, // 整批命令回给模型的总字数预算（失败的命令优先）
  deny_patterns: [
    "format ", "diskpart", "mkfs", "bcdedit", "reg delete",
    "shutdown", "restart-computer", "stop-computer",
    "takeown", "icacls", "cipher /w",
    "rm -rf /", "del /f /s /q c:\\",
  ],
};

type Config = typeof DEFAULTS;

function norm(p: string): string {
  const full = resolve(p);
  // 盘根 C:\ 不能退化为相对当前目录的 C:。
  return full === parse(full).root ? full : full.replace(/[\\/]+$/, "");
}

const isUnrestricted = (r: string) => ["*", "\\", "/"].includes(r.trim());

function inside(target: string, roots: string[]): string | null {
  if (roots.some(isUnrestricted)) {
    return norm(target);
  }
  const t = norm(target).toLowerCase();
  for (const root of roots) {
    const r = norm(root).toLowerCase();
    if (t === r || t.startsWith(r.endsWith(sep) ? r : r + sep)) {
      return norm(target);
    }
  }
  return null;
}

function trim(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max < 64) return max > 0 ? "…".slice(0, max) : "";
  let h = Math.floor(max * 0.6), t = Math.min(Math.floor(max * 0.3), max - h - 32);
  if (/[\uD800-\uDBFF]/.test(text[h - 1])) h--;
  if (t && /[\uDC00-\uDFFF]/.test(text[text.length - t])) t--;
  return text.slice(0, h) + "\n…… 中间省略 " + (text.length - h - t) + " 字符 ……\n" + text.slice(text.length - t);
}

function tryDecode(buf: Buffer, label: string): string | null {
  try {
    return new TextDecoder(label, { fatal: true } as any).decode(buf);
  } catch {
    return null;
  }
}

/**
 * 控制台默认输出 GBK 字节。不能简单地"UTF-8 优先"：
 * 「值」的 GBK 字节是 D6 B5，恰好是合法 UTF-8，会解成 U+05B5。
 * 所以先严格解 UTF-8，只有在结果落进 GBK 被误读时常见的区段
 * （西里尔／希伯来／阿拉伯）时，才回头试 GBK，并以解出中日韩汉字为准。
 */
function decodeOutput(buf: Buffer | undefined): string {
  if (!buf || !buf.length) return "";
  const utf8 = tryDecode(buf, "utf-8");
  if (utf8 === null) return tryDecode(buf, "gbk") ?? buf.toString("utf8");
  if (!/[\u0400-\u07FF\uFFFD]/.test(utf8)) return utf8;
  const gbk = tryDecode(buf, "gbk");
  if (gbk && !gbk.includes("\uFFFD") && /[\u4e00-\u9fff]/.test(gbk)) return gbk;
  return utf8;
}

/**
 * 用哪个 PowerShell：装了 7（pwsh）就用它，没有退回 5.1。
 * 只探一次，进程内缓存；HANDS_SHELL=powershell 可以强制回退。
 * 探到路径不等于跑得起来（MSIX 的执行别名可能被关掉），
 * 所以真起不来时在 execFile 回调里退回 5.1 重跑一次。
 */
let shellPick: string | null = null;
function shellCommand(): string {
  if (shellPick) return shellPick;
  const force = String(process.env.HANDS_SHELL ?? "").trim().toLowerCase();
  if (force) return (shellPick = force.endsWith(".exe") ? force : `${force}.exe`);
  // 优先 7：MSI 装在固定路径，先看那儿；找不到就交给 PATH 解析 pwsh.exe。
  // MSIX 版的执行别名是个重解析点，existsSync 探不到（要么 0 字节、要么没权限），
  // 所以不能靠存在性判断，只能真起一次，起不来再退回 5.1（见 execFile 回调里的回退）。
  const msi = join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
  try {
    if (existsSync(msi)) return (shellPick = msi);
  } catch { /* 探不到就当没有 */ }
  return (shellPick = "pwsh.exe");
}

/**
 * 把脚本落成临时 .ps1，用 -File 执行。
 *
 * 为什么不再用 -Command：execFile 传的是参数数组，但 PowerShell 收到 -Command 后
 * 还会再解析一层，双引号里的 $ 会先被展开，脚本拿到的已经是展开后的字面量。
 * 走 -File 就没有这一层——文件里的 $ 原样进入脚本。
 *
 * 临时文件必须带 UTF-8 BOM：Windows PowerShell 5.1 对无 BOM 的 .ps1 按当前 ANSI
 * 代码页解析，中文会变乱码。配置文件要无 BOM，这里正好相反。
 *
 * 插件自带的 bin 目录（里面有 tsc.cmd 这类入口）要在脚本里前置到 $env:PATH，
 * 而不是改 execFile 的 env——改 env 会让 Node 找不到 powershell.exe（ENOENT）。
 *
 * 输出仍走 decodeOutput：控制台代码页是 936，PowerShell 自身输出是 GBK 字节。
 */
async function runShell(command: string, cwd: string, timeout: number, signal?: AbortSignal, prelude = false) {
  const file = join(tmpdir(), `hands-${randomBytes(8).toString("hex")}.ps1`);
  const cleanup = () => { unlink(file).catch(() => {}); };
  try {
    const binDir = join(dirname(fileURLToPath(import.meta.url)), "bin").replace(/'/g, "''");
    // 末尾补一句退出码：脚本最后一条命令失败时给个非零，否则 -File 恒为 0。
    const body = "$env:PATH = '" + binDir + ";' + $env:PATH\n"
      + (prelude ? "[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$OutputEncoding = [Text.Encoding]::UTF8\n" : "")
      // 读文件一律按 UTF-8：PowerShell 5.1 的 Get-Content 默认走 ANSI 代码页（936），
      // 读自己写的 UTF-8 文件会读出「鏆傛椂」这类字，长度还会漂。设成默认参数以后，
      // 命令原样不动、也不拦，显式写 -Encoding 的仍以显式为准。
      // 刻意不设 [Console]::OutputEncoding：那会连带改原生命令的解码，ipconfig 这类中文输出会坏。
      + "$PSDefaultParameterValues['Get-Content:Encoding'] = 'utf8'\n"
      + "$PSDefaultParameterValues['Import-Csv:Encoding'] = 'utf8'\n"
      // 写文件那一层：PowerShell 5.1 的 `>` 重定向（Out-File）默认写 UTF-16LE，
      // Set-Content / Add-Content 默认走 ANSI 代码页（936，即 GBK）。
      // 两者产出都不是 UTF-8：前者任何 UTF-8 工具读着都是乱码加空字节，后者汉字变 GBK 字节。
      // 设成 utf8 后至少是标准 UTF-8（带 BOM）。
      // 注意：BOM 仍在——JSON.parse 会因为 BOM 报错，.patch 里带 BOM 大部分工具能过但不保险。
      // 要无 BOM，仍得走 node 的 writeFileSync，那是 README 里那条。
      + "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'\n"
      + "$PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'\n"
      + "$PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'\n"
      + command + "\nif (-not $?) { exit 1 }\n";
    await writeFile(file, Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(body, "utf8"),
    ]));
  } catch (error: any) {
    cleanup();
    return { code: 1, stdout: "", stderr: `写临时脚本失败：${String(error?.message ?? error)}` };
  }
  return await new Promise<{ code: number; stdout: string; stderr: string }>((ok) => {
    const fallbackCodes = ["ENOENT", "EACCES", "EPERM"];
    let child: any;
    try {
      child = execFile(
        shellCommand(),
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file],
        { cwd, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" },
        (err, stdout, stderr) => {
          cleanup();
          if (err && fallbackCodes.includes(String((err as any).code)) && shellCommand() !== "powershell.exe") {
            // pwsh 的路径探到了但起不来（执行别名被关、MSIX 被卸），退回 5.1 重跑一次
            shellPick = "powershell.exe";
            void runShell(command, cwd, timeout, undefined, prelude).then(ok);
            return;
          }
          const code = err && typeof (err as any).code === "number" ? (err as any).code : err ? 1 : 0;
          ok({
            code,
            stdout: decodeOutput(stdout as unknown as Buffer),
            stderr: decodeOutput(stderr as unknown as Buffer) || String(err?.message ?? ""),
          });
        },
      );
    } catch (error: any) {
      cleanup();
      ok({ code: 1, stdout: "", stderr: `启动 PowerShell 失败：${String(error?.message ?? error)}` });
      return;
    }
    signal?.addEventListener("abort", () => { child.kill(); cleanup(); }, { once: true });
  });
}

type BatchItem =
  | { i: number; skipped: true }
  | { i: number; skipped?: false; code: number; ok: boolean; ms: number; size: number; out: string; err: string };

async function readBatchResults(file: string, count: number, itemMax: number, totalMax: number) {
  const map = new Map<number, BatchItem>();
  const prefix = "##HANDSITEM##";
  const stream = createReadStream(file, { encoding: "utf8" });
  let pending = "";
  let invalid = false;
  // 包装器按序写入。成功和失败各保留至多一批正文（加最后跨界的那一条），
  // 避免先攒满 500 条大输出才截断。最终分配时再统一扣摘要和核验。
  const remaining = { success: totalMax, failure: totalMax };
  let previous = -1;
  try {
    for await (const chunk of stream) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop()!;
      if (pending.length > 2_000_000) throw Error("结果行过长");
      for (const line of lines) {
        try {
          if (!line.startsWith(prefix)) throw Error();
          const it = JSON.parse(line.slice(prefix.length));
          if (!Number.isInteger(it.i) || it.i <= previous || it.i >= count) throw Error();
          if (it.skipped === true) {
            map.set(it.i, { i: it.i, skipped: true });
            previous = it.i;
            continue;
          }
          if (it.skipped !== undefined || !Number.isInteger(it.code)
            || it.ok !== (it.code === 0) || !Number.isFinite(it.ms)
            || typeof it.out !== "string" || typeof it.err !== "string") throw Error();
          const { i, code, ok, ms, out, err } = it;
          const size = out.length + err.length;
          const group = ok ? "success" : "failure";
          const keep = remaining[group] > 0;
          remaining[group] -= Math.min(size, itemMax);
          map.set(i, { i, code, ok, ms, size, out: keep ? out : "", err: keep ? err : "" });
          previous = i;
        } catch { invalid = true; }
      }
    }
  } catch { invalid = true; }
  // 换行是提交标志。即使末行碰巧能解析成 JSON，也不能据此声称执行成功。
  return { map, invalid: invalid || !!pending || map.size !== count };
}

async function runShellBatch(
  commands: string[], cwd: string, timeout: number, signal: AbortSignal | undefined,
  perItemMax: number, totalMax: number, stopOnError: boolean, prelude: boolean,
) {
  const deadline = performance.now() + timeout;
  const script = join(tmpdir(), `hands-${randomBytes(16).toString("hex")}.batch.ps1`);
  const result = script + ".result.jsonl";
  const wrapper = join(dirname(fileURLToPath(import.meta.url)), "batch-wrapper.ps1");
  const launch = (exe: string, remaining: number) => new Promise<{ startFailed: boolean; error: string }>((done) => {
    const child = execFile(exe, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
      { cwd, timeout: remaining, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" },
      (err, _stdout, stderr) => {
        signal?.removeEventListener("abort", cancel);
        const detail = decodeOutput(stderr);
        const startFailed = !child.pid && ["ENOENT", "EACCES", "EPERM"].includes(String(err?.code));
        const reason = signal?.aborted ? "整批已取消" : err?.killed && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
          ? `整批超时（${timeout}ms）` : err ? `批处理进程异常（${err.code ?? err.signal}）` : "";
        done({ startFailed, error: [reason, detail].filter(Boolean).join("\n") });
      });
    function cancel() { child.kill(); }
    signal?.addEventListener("abort", cancel, { once: true });
  });
  try {
    const tpl = (await readFile(wrapper, "utf8")).replace(/^\uFEFF/, "");
    const request = { commands, cwd, max: perItemMax, stopOnError, prelude, binDir: join(dirname(wrapper), "bin") };
    await writeFile(script + ".json", JSON.stringify(request), { flag: "wx" });
    await writeFile(script, "\uFEFF" + tpl, { flag: "wx" });
    let error = "";
    for (;;) {
      const remaining = Math.ceil(deadline - performance.now());
      if (signal?.aborted) { error = "整批已取消"; break; }
      if (remaining <= 0) { error = "整批超时"; break; }
      const exe = shellCommand();
      const result = await launch(exe, remaining);
      if (!result.startFailed || exe === "powershell.exe") { error = result.error; break; }
      // 只在确认未启动时回退，保留取消信号和剩余时间。
      shellPick = "powershell.exe";
    }
    const { map, invalid } = await readBatchResults(result, commands.length, perItemMax, totalMax);
    if (invalid && !error) error = "批处理结果缺失或损坏";
    return { map, error };
  } finally {
    await Promise.all([script, script + ".json", script + ".item.ps1", result].map(f => unlink(f).catch(() => {})));
  }
}

/**
 * 把脚本落成临时 .mjs，用宿主自己的 node 执行。
 *
 * 为什么要有这条路：处理文本的活（读文件、解 JSON、改写源码、把命令输出
 * 落成文件）走 PowerShell 会遇到两层编码——控制台按 GBK 解码外部输出，
 * 写文件默认 UTF-16LE 或 GBK。设默认参数只能把它们拉成"带 BOM 的 UTF-8"，
 * 无 BOM 那档 PowerShell 5.1 根本没有。node 默认 UTF-8、无 BOM，一次到位。
 *
 * 反过来，查进程、看端口、抓窗口这些系统状态，node 自己也做不了，还是
 * 走 hands_run。两边是分工，不是替代。
 *
 * 脚本文件刻意不写 BOM：node 只认 UTF-8，BOM 会落到第一行 import 前面。
 */
async function runNode(script: string, cwd: string, timeout: number, signal?: AbortSignal) {
  const file = join(tmpdir(), `hands-${randomBytes(8).toString("hex")}.mjs`);
  const cleanup = () => { unlink(file).catch(() => {}); };
  try {
    await writeFile(file, Buffer.from(script, "utf8"));
  } catch (error: any) {
    cleanup();
    return { code: 1, stdout: "", stderr: `写临时脚本失败：${String(error?.message ?? error)}`, timeout: false };
  }
  return await new Promise<{ code: number; stdout: string; stderr: string; timeout: boolean }>((ok) => {
    let child: any;
    try {
      child = execFile(
        process.execPath,
        [file],
        { cwd, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" },
        (err, stdout, stderr) => {
          cleanup();
          const killed = Boolean(err && (err as any).killed);
          const code = err && typeof (err as any).code === "number" ? (err as any).code : err ? 1 : 0;
          ok({
            code,
            stdout: decodeOutput(stdout as unknown as Buffer),
            stderr: decodeOutput(stderr as unknown as Buffer) || String(err?.message ?? ""),
            timeout: killed,
          });
        },
      );
    } catch (error: any) {
      cleanup();
      ok({ code: 1, stdout: "", stderr: `启动 node 失败：${String(error?.message ?? error)}`, timeout: false });
      return;
    }
    signal?.addEventListener("abort", () => { child.kill(); cleanup(); }, { once: true });
  });
}

/** 工具异常必须变成文本返回，抛出去会让宿主撤销整个插件。 */
const safe = <A, S>(fn: (args: A, session: S) => Promise<unknown> | unknown) =>
  async (args: A, session: S) => {
    try {
      return await fn(args, session);
    } catch (error: any) {
      return `错误：${error?.message ?? String(error)}`;
    }
  };

export async function apply(ctx: Context) {
  let saved: Partial<Config> | null = null;
  try {
    saved = (await ctx.config.read("config.json")) as Partial<Config> | null;
  } catch {
    saved = null;
  }
  let cfg: Config = { ...DEFAULTS, ...(saved ?? {}) };
  let configured = Array.isArray(cfg.roots) ? cfg.roots.map(String).filter(Boolean) : [];
  let roots = configured.length ? configured : [resolve(".")];
  const recomputeRoots = () => {
    configured = Array.isArray(cfg.roots) ? cfg.roots.map(String).filter(Boolean) : [];
    roots = configured.length ? configured : [resolve(".")];
  };

  const guard = (p: string, what: string) => {
    const abs = isAbsolute(p) ? p : resolve(roots[0] === "*" ? "." : roots[0], p);
    const okPath = inside(abs, roots);
    if (!okPath) throw new Error(`${what}被拒绝：${p} 不在允许根目录内（${roots.join(" / ")}）`);
    return okPath;
  };

  let base = roots[0] === "*" ? resolve(".") : roots[0];
  const recomputeBase = () => { base = roots[0] === "*" ? resolve(".") : roots[0]; };

  /**
   * 备份目录落在插件自己的 data/backups 下，跟 roots 无关——
   * 这样即使 roots 只剩一个子目录，副本也写得进去。
   * 位置用 import.meta.url 推，插件被装在哪都能用。
   */
  let backupDirCache: string | null = null;
  const backupDir = async () => {
    if (!backupDirCache) {
      const here = dirname(fileURLToPath(import.meta.url));
      backupDirCache = join(here, "data", "backups");
      await mkdir(backupDirCache, { recursive: true });
    }
    return backupDirCache;
  };

  /** 按上限清理：先按时间删过期的，再按最旧的删到总量达标。 */
  const pruneBackups = async (dir: string) => {
    const keepDays = Math.max(1, Number(cfg.backup_keep_days) || 30);
    const maxBytes = Math.max(1024 * 1024, Number(cfg.backup_max_bytes) || 1024 * 1024 * 1024);
    let items: { path: string; size: number; mtime: number }[] = [];
    try {
      const names = await readdir(dir);
      for (const name of names) {
        const full = join(dir, name);
        try {
          const info = await stat(full);
          if (info.isFile()) items.push({ path: full, size: info.size, mtime: info.mtimeMs });
        } catch { /* 单个文件读不到就跳过，别让清理影响主流程 */ }
      }
    } catch { return; }
    const now = Date.now();
    const expire = keepDays * 24 * 60 * 60 * 1000;
    const kept: typeof items = [];
    for (const item of items) {
      if (now - item.mtime > expire) {
        await unlink(item.path).catch(() => {});
      } else {
        kept.push(item);
      }
    }
    let total = kept.reduce((sum, item) => sum + item.size, 0);
    kept.sort((a, b) => a.mtime - b.mtime);
    for (const item of kept) {
      if (total <= maxBytes) break;
      await unlink(item.path).catch(() => {});
      total -= item.size;
    }
  };

  /** 覆盖前留一份原始字节。文件本来不存在就返回 null，不算失败。 */
  const backupFile = async (file: string): Promise<{ path: string; bytes: number; sha256: string } | null> => {
    let before: Buffer;
    try {
      before = await readFile(file);
    } catch (error: any) {
      if (error?.code === "ENOENT") return null;
      throw new Error(`备份原文件时读不到：${file}（${String(error?.code ?? error?.message ?? "未知")}）`);
    }
    const dir = await backupDir();
    const sha256 = createHash("sha256").update(before).digest("hex");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
    const dest = join(dir, `${stamp}-${sha256.slice(0, 8)}-${basename(file)}`);
    await writeFile(dest, before);
    await pruneBackups(dir);
    return { path: dest, bytes: before.byteLength, sha256 };
  };

  /** 一次读回的快照：字节数、sha256、以及跑字面量断言用的文本都来自同一份 Buffer。 */
  type Snapshot = { exists: boolean; bytes: number | null; sha256: string | null; text: string };

  const snapshot = async (file: string): Promise<Snapshot> => {
    try {
      const buffer = await readFile(file);
      return { exists: true, bytes: buffer.byteLength,
        sha256: createHash("sha256").update(buffer).digest("hex"),
        text: buffer.toString("utf8") };
    } catch (error: any) {
      // 只有 ENOENT 才算「本来就不存在」；别的读错误必须报出来，不能当成空文件。
      if (error?.code === "ENOENT") return { exists: false, bytes: null, sha256: null, text: "" };
      throw new Error(`取基线失败：${file} 读取错误 ${String(error?.code ?? error?.message ?? "未知")}`);
    }
  };

  type Planned = { abs: string; label: string; contains: string[]; absent: string[];
    expectedSha256: string | null; createOnly: boolean };

  /** verify_files 的形状校验与路径解析。任何一条不合规都在执行命令之前抛错。 */
  const planVerify = (raw: any, cwd: string): Planned[] => {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new Error("verify_files 必须是数组");
    if (raw.length > 10) throw new Error(`verify_files 最多 10 个文件，收到 ${raw.length} 个`);
    const seen = new Set<string>();
    return raw.map((item: any, index: number) => {
      const at = `verify_files[${index}]`;
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${at} 必须是对象`);
      const rawPath = String(item.path ?? "").trim();
      if (!rawPath) throw new Error(`${at}.path 不能为空`);
      const list = (value: any, field: string) => {
        if (value === undefined || value === null) return [] as string[];
        if (!Array.isArray(value)) throw new Error(`${at}.${field} 必须是字符串数组`);
        return value.map((entry: any, i: number) => {
          if (typeof entry !== "string") throw new Error(`${at}.${field}[${i}] 必须是字符串`);
          if (!entry.trim()) throw new Error(`${at}.${field}[${i}] 不能是空串`);
          return entry;
        });
      };
      const contains = list(item.contains, "contains");
      const absent = list(item.absent, "absent");
      // 摘要断言、新建断言（口径借自官方 computer 的 expectedSha256 / createOnly）。
      // 文本断言照顾不了的二进制或精确内容用 sha256 对；新建文件用 create_only。
      let expectedSha256: string | null = null;
      if (item.expected_sha256 !== undefined && item.expected_sha256 !== null) {
        if (typeof item.expected_sha256 !== "string") throw new Error(`${at}.expected_sha256 必须是字符串`);
        const hex = item.expected_sha256.trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`${at}.expected_sha256 必须是 64 位十六进制 sha256`);
        expectedSha256 = hex;
      }
      if (item.create_only !== undefined && typeof item.create_only !== "boolean")
        throw new Error(`${at}.create_only 必须是布尔值`);
      const createOnly = item.create_only === true;
      if (!contains.length && !absent.length && !expectedSha256 && !createOnly)
        throw new Error(`${at} 至少要有一条 contains / absent / expected_sha256 / create_only 断言，否则核验没有意义`);
      const abs = guard(isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath), "核验文件");
      const key = abs.toLowerCase();
      if (seen.has(key)) throw new Error(`verify_files 里有重复路径：${rawPath}`);
      seen.add(key);
      return { abs, label: rawPath, contains, absent, expectedSha256, createOnly };
    });
  };

  const clip = (value: string) => (value.length > 60 ? `${value.slice(0, 60)}…` : value);

  type Verdict = { state: "changed" | "unchanged" | "failed"; line: string; detail?: string;
    after?: Snapshot };

  /** 跑完命令后的回读：先看断言，再看有没有真的变。 */
  const verifyFile = async (item: Planned, before: Snapshot): Promise<Verdict> => {
    let after: Snapshot;
    try {
      after = await snapshot(item.abs);
    } catch (error: any) {
      const reason = `核验时读不到：${String(error?.message ?? error)}`;
      return { state: "failed", line: `验证失败 ${item.label}：${reason}`, detail: reason };
    }
    if (!after.exists) {
      const reason = before.exists ? "核验时文件不存在（命令可能删掉了它）" : "核验时文件不存在";
      return { state: "failed", line: `验证失败 ${item.label}：${reason}`, detail: reason };
    }
    if (item.createOnly && before.exists) {
      const reason = `create_only 要求这是新文件，但执行前它已存在（${before.bytes} 字节）`;
      return { state: "failed", line: `验证失败 ${item.label}：${reason}`, detail: reason, after };
    }
    if (item.expectedSha256 && after.sha256 !== item.expectedSha256) {
      const reason = `sha256 不符：实际 ${String(after.sha256).slice(0, 12)}…，期望 ${item.expectedSha256.slice(0, 12)}…`;
      return { state: "failed", line: `验证失败 ${item.label}：${reason}`, detail: reason, after };
    }
    const missing = item.contains.filter((needle) => !after.text.includes(needle));
    const leaked = item.absent.filter((needle) => after.text.includes(needle));
    if (missing.length || leaked.length) {
      const reason = [
        missing.length ? `缺少 ${missing.map((n) => JSON.stringify(clip(n))).join("、")}` : "",
        leaked.length ? `仍然出现 ${leaked.map((n) => JSON.stringify(clip(n))).join("、")}` : "",
      ].filter(Boolean).join("；");
      return { state: "failed", line: `验证失败 ${item.label}：${reason}`, detail: reason, after };
    }
    const moved = before.exists ? before.sha256 !== after.sha256 : true;
    if (!moved)
      return { state: "unchanged", line: `已满足且无变化 ${item.label}：${after.bytes} 字节，内容与执行前一致`,
        detail: "原本已满足，本次无变化", after };
    return { state: "changed", line: `已验证变化 ${item.label}：${after.bytes} 字节`, after };
  };

  /** 逐文件上报证据：宿主据此决定「本轮文件」里给不给这一行。 */
  const evidenceFor = (item: Planned, verdict: Verdict): any => {
    if (verdict.state === "failed" || !verdict.after) {
      return { kind: "file_write", path: item.abs, read_back: "failed",
        verify: "failed", detail: verdict.detail ?? "断言未通过",
        ...(verdict.after?.exists && item.contains.length + item.absent.length > 0 &&
          item.contains.length + item.absent.length <= 8 &&
          [...item.contains, ...item.absent].every(value => value.length <= 160)
          ? { assertions: { contains: item.contains, absent: item.absent } } : {}) };
    }
    return { kind: "file_write", path: item.abs,
      bytes: verdict.after.bytes, sha256: verdict.after.sha256,
      read_back: "ok", verify: verdict.state,
      ...(verdict.detail ? { detail: verdict.detail } : {}) };
  };

  ctx.tools.register({
    name: "hands_list",
    description: "列出目录内容。path 省略时列出工作目录；depth 为递归层数，默认 1。",
    schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "目录路径，可省略" },
        depth: { type: "number", minimum: 1, description: "递归层数，默认 1，上限 3；超过 3 会按 3 处理并标注" },
      },
      required: [],
    },
    danger: "safe",
    run: safe(async (args: any) => {
      const dir = guard(String(args?.path ?? base), "列目录");
      const rootInfo = await stat(dir).catch((error: any) => {
        if (error?.code === "ENOENT") throw new Error(`目录不存在：${dir}`);
        throw new Error(`列目录失败：${error?.message ?? error}`);
      });
      if (!rootInfo.isDirectory()) throw new Error(`这不是目录，是文件，请用 hands_read 读它：${dir}`);
      const asked = Number(args?.depth ?? 1);
      if (!Number.isInteger(asked) || asked < 1) {
        throw new Error(`depth 必须是 ≥1 的整数，收到 ${JSON.stringify(args?.depth)}`);
      }
      const depth = Math.min(asked, 3);
      const notes: string[] = [];
      if (asked > depth) notes.push(`depth 上限 3，已按 3 处理（请求的是 ${asked}）`);
      let entriesCut = false;
      const lines: string[] = [];
      const walk = async (at: string, level: number) => {
        const items = await readdir(at, { withFileTypes: true });
        if (items.length > 200) entriesCut = true;
        for (const it of items.slice(0, 200)) {
          lines.push(`${"  ".repeat(level)}${it.isDirectory() ? "[D]" : "[F]"} ${it.name}`);
          if (it.isDirectory() && level + 1 < depth) {
            await walk(resolve(at, it.name), level + 1).catch(() => {});
          }
        }
      };
      await walk(dir, 0);
      if (entriesCut) notes.push("每个目录最多列 200 项，多出来的没显示");
      const tail = notes.length ? `\n（${notes.join("；")}）` : "";
      return `${dir}\n${lines.join("\n") || "(空目录)"}${tail}`;
    }),
  });

  ctx.tools.register({
    name: "hands_read",
    description: "读取文本文件。offset 为起始行（从 0 开始），limit 为行数，默认 400 行。",
    schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "number", minimum: 0, description: "起始行，从 0 开始；超出总行数会报错" },
        limit: { type: "number", minimum: 1, description: "最多读几行，默认 400，上限 4000" },
      },
      required: ["path"],
    },
    danger: "safe",
    run: safe(async (args: any) => {
      const file = guard(String(args?.path ?? ""), "读文件");
      const info = await stat(file).catch((error: any) => {
        if (error?.code === "ENOENT") throw new Error(`文件不存在：${file}`);
        if (error?.code === "EACCES" || error?.code === "EPERM") throw new Error(`没有权限读：${file}`);
        throw new Error(`读不到 ${file}（${String(error?.code ?? error?.message ?? "未知")}）`);
      });
      if (info.isDirectory()) throw new Error("这是目录，请用 hands_list");
      const rawBuffer = await readFile(file);
      if (rawBuffer.byteLength === 0) return `${file}（空文件，0 字节）`;
      const lines = rawBuffer.toString("utf8").split(/\r?\n/);
      const total = lines.length;
      if (args?.offset !== undefined && args?.offset !== null) {
        const o = args.offset;
        if (typeof o !== "number" || !Number.isInteger(o) || o < 0) {
          throw new Error(`offset 必须是非负整数（从 0 开始），收到 ${JSON.stringify(o)}`);
        }
      }
      if (args?.limit !== undefined && args?.limit !== null) {
        const l = args.limit;
        if (typeof l !== "number" || !Number.isInteger(l) || l < 1) {
          throw new Error(`limit 必须是 ≥1 的整数，收到 ${JSON.stringify(l)}`);
        }
      }
      const offset = args?.offset == null ? 0 : (args.offset as number);
      const wantLimit = args?.limit == null ? 400 : (args.limit as number);
      const limit = Math.min(wantLimit, 4000);
      const limitNote = wantLimit > limit ? `；limit 上限 4000，已按 4000 处理（请求的是 ${wantLimit}）` : "";
      if (offset > total) {
        throw new Error(`offset ${offset} 超出范围：这个文件只有 ${total} 行（可用 0–${total}；等于 ${total} 表示已读完）`);
      }
      if (offset === total) {
        return `${file}（共 ${total} 行）${limitNote}\noffset ${offset} 已经在末尾，没有更多内容`;
      }
      const slice = lines.slice(offset, offset + limit);
      const end = offset + slice.length;
      const head = `${file}（第 ${offset + 1}–${end} 行，共 ${total} 行${limitNote}）`;
      const note = end < total ? `\n…… 还有 ${total - end} 行没读，接着用 offset=${end} ……` : "";
      return trim(`${head}\n${slice.join("\n")}${note}`, cfg.max_output_chars);
    }),
  });

  // hands_write 走临时回执：正文只当轮可见，历史留回执；错误也必须回 {content, receipt}。
  const writeSafely = <A, S>(fn: (args: A, session: S) => Promise<unknown>) => async (args: A, session: S): Promise<any> => {
    try { return await fn(args, session); }
    catch (error: any) {
      const message = String(error?.message ?? error);
      return { content: `错误：${message}`, receipt: { tool: "hands_write", ok: false, error: message.slice(0, 200) } };
    }
  };
  const transientCapable = typeof ctx.tools.registerTransient === "function";
  if (transientCapable) ctx.tools.registerTransient({
    name: "hands_write",
    description:
      "写文本文件，自动建父目录。append 为 true 时追加，否则覆盖。" +
      "覆盖或追加已有文件前，会先把原文备份到插件 data/backups（按天数与总量自动清理）；" +
      "给了 expected_sha256 时先比对当前文件哈希，不一致就拒写——用于防止盖掉别人刚做的改动。",
    schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        append: { type: "boolean" },
        expected_sha256: {
          type: "string",
          description: "可选。当前文件的 sha256；不符则拒写。用于覆盖保护。",
        },
      },
      required: ["path", "content"],
    },
    danger: "full",
    run: writeSafely(async (args: any, session: any) => {
      const file = guard(String(args?.path ?? ""), "写文件");
      await mkdir(dirname(file), { recursive: true });
      const append = Boolean(args?.append);
      const payload = Buffer.from(String(args?.content ?? ""), "utf8");

      // 版本比对先做：对不上就不能动文件，连备份也不该产生。
      const expected = typeof args?.expected_sha256 === "string"
        ? args.expected_sha256.trim().toLowerCase() : "";
      const before = await snapshot(file);
      if (expected) {
        if (!before.exists)
          throw new Error(`版本比对失败：${file} 当前不存在，却给了 expected_sha256，未写入`);
        if (before.sha256 !== expected)
          throw new Error(`版本比对失败：${file} 当前 sha256 是 ${String(before.sha256).slice(0, 12)}…，`
            + `与 expected_sha256 不符，未写入`);
      }

      // 覆盖/追加前留副本。备份失败要报出来，不能当作已经有了退路。
      let backup: { path: string; bytes: number; sha256: string } | null = null;
      if (before.exists) backup = await backupFile(file);

      await writeFile(file, payload, { flag: append ? "a" : "w" });
      // 写成功后立刻回读，通过宿主提供的通用证据契约上报操作事实：
      // 字节数与 sha256 只来自回读，不用写前估算；任务归属由宿主绑定，本插件不自报。
      // 覆盖模式直接比对回读字节与预期字节；追加模式只比对尾部那一段。
      let evidence: any;
      try {
        const back = await readFile(file);
        const tail = append ? back.subarray(Math.max(0, back.byteLength - payload.byteLength)) : back;
        const matched = tail.equals(payload);
        evidence = { kind: "file_write", path: file, bytes: back.byteLength,
          sha256: createHash("sha256").update(back).digest("hex"),
          read_back: matched ? "ok" : "failed",
          verify: matched ? "changed" : "failed",
          ...(matched ? {} : { error: append ? "追加后回读内容与写入不符" : "回读内容与写入内容不一致" }) };
      } catch (error: any) {
        evidence = { kind: "file_write", path: file, read_back: "failed", verify: "failed",
          error: String(error?.code ?? error?.message ?? "回读失败") };
      }
      const info = await stat(file);
      const backupNote = backup
        ? `\n原文件已备份：${backup.path}（${backup.bytes} 字节，sha256 ${backup.sha256.slice(0, 12)}…）`
        : "";
      // 证据随回执回给宿主，由宿主盖章后记账；插件不再往 session 上挂函数。
      const receipt: any = { tool: "hands_write", ok: evidence.read_back === "ok", path: file,
        ...(typeof evidence.bytes === "number" ? { bytes: evidence.bytes } : {}),
        ...(typeof evidence.sha256 === "string" ? { sha256: evidence.sha256 } : {}),
        verify: evidence.verify, evidence: [evidence] };
      if (evidence.read_back === "ok")
        return { content: `已写入 ${file}（${info.size} 字节，回读一致）${backupNote}`, receipt };
      return { content: `写入后回读失败：${file}（磁盘上 ${info.size} 字节）。这条结果不能当作写入成功。${backupNote}`, receipt };
    }),
  });

  /**
   * 文件核验：把 planned 里每一项跑一遍，返回要拼进输出的那几行。
   * hands_run 与 hands_node 共用这一份，两边的判据不会漂。
   */
  async function verifySection(planned: Planned[], baselines: Map<string, Snapshot>, sink: any[], meta?: RunMeta): Promise<string[]> {
    if (!planned.length) return [];
    const lines: string[] = [];
    const counts = { changed: 0, unchanged: 0, failed: 0 };
    for (const item of planned) {
      const verdict = await verifyFile(item, baselines.get(item.abs)!);
      if (verdict.state === "changed") counts.changed += 1;
      else if (verdict.state === "unchanged") counts.unchanged += 1;
      else counts.failed += 1;
      lines.push(verdict.line);
      sink.push(evidenceFor(item, verdict));
    }
    if (meta) meta.verified = counts;
    const head = `--- 文件核验 --- 已验证变化 ${counts.changed}，已满足无变化 ${counts.unchanged}，验证失败 ${counts.failed}`;
    return counts.failed
      ? [head, ...lines, "文件核验未通过：这次不能算全部完成。目标文件可能已经变了——先读取核对再决定，不要自动重试同一条。"]
      : [head, ...lines];
  }

  type RunMeta = {
    ok: boolean;
    exit_code: number | null;
    exit_codes?: (number | null)[];
    verified?: { changed: number; unchanged: number; failed: number };
  };

  const fmtChars = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

  /**
   * 一批命令（hands_run 的 commands）：所有校验都在执行之前做完，
   * 每条在各自的 runspace 里跑，结果走 result.jsonl 结构化回传。
   */
  const runHandsBatch = async (args: any, session: any, sink: any[], meta: RunMeta): Promise<string> => {
    if (args?.command !== undefined)
      throw new Error("command 和 commands 只能给一个");
    const raw = args?.commands;
    if (!Array.isArray(raw)) throw new Error("commands 必须是字符串数组（与 command 二选一）");
    if (!raw.length) throw new Error("commands 不能是空数组");
    const maxBatch = clampInt(cfg.max_batch, 1, 500, DEFAULTS.max_batch);
    if (raw.length > maxBatch)
      throw new Error(`commands 一次最多 ${maxBatch} 条，收到 ${raw.length} 条（可在手的设置页调整 max_batch）`);
    if (args.stop_on_error !== undefined && typeof args.stop_on_error !== "boolean")
      throw new Error("stop_on_error 必须是布尔值");
    const list = Array.from(raw, (v: unknown, i: number) => {
      if (typeof v !== "string") throw new Error(`commands[${i}] 必须是字符串`);
      if (!v.trim()) throw new Error(`commands[${i}] 不能是空串`);
      return v;
    });
    // 整批预检：任何一条命中禁止项就整批不跑，别跑到一半才发现。
    list.forEach((c, i) => {
      const lowered = c.toLowerCase();
      const blocked = cfg.deny_patterns.find((p: string) => lowered.includes(String(p).toLowerCase()));
      if (blocked) throw new Error(`命令被拒绝：commands[${i}] 命中禁止项「${blocked}」（整批未执行）`);
    });
    const cwd = guard(String(args?.cwd ?? base), "执行目录");
    const timeout = clampInt(args?.timeout_ms ?? cfg.timeout_ms, 1000, 600_000, DEFAULTS.timeout_ms);
    const itemMax = clampInt(cfg.max_output_chars, 500, 200_000, DEFAULTS.max_output_chars);
    const totalMax = clampInt(cfg.batch_output_chars, 2000, 400_000, DEFAULTS.batch_output_chars);
    const prelude = cfg.encoding_prelude !== false;
    const planned = planVerify(args?.verify_files, cwd);
    const baselines = new Map<string, Snapshot>();
    for (const item of planned) baselines.set(item.abs, await snapshot(item.abs));

    const stopOnError = args?.stop_on_error === true;
    const started = Date.now();
    const r = await runShellBatch(
      list, cwd, timeout, session?.signal ?? ctx.signal,
      itemMax, totalMax, stopOnError, prelude,
    );
    const ms = Date.now() - started;

    const items = list.map((_, i) => r.map.get(i));
    const codes = items.map(it => it && !it.skipped ? it.code : null);
    meta.exit_codes = codes;
    meta.exit_code = codes.length === 1 ? codes[0] : null;
    const verification = await verifySection(planned, baselines, sink, meta);
    meta.ok = !r.error && codes.every(code => code === 0) && !meta.verified?.failed;

    const title = `命令 ${list.length} 条 · 退出码 [${codes.map(c => c ?? "null").join(", ")}] · 整批 ${ms}ms${stopOnError ? " · 遇错即停" : ""}`;
    const summaries = items.map((it, i) => {
      const head = `[${i + 1}/${list.length}]`;
      if (!it) return `${head} 没拿到结果（执行状态未知）`;
      if (it.skipped) return `${head} 未执行（前一条失败，stop_on_error 已停）`;
      const size = it.size;
      return `${head} ${it.ok ? "✓" : "✗"} 退出码 ${it.code} · ${it.ms}ms${size ? " · 输出 " + fmtChars(size) : ""}`;
    });
    if (r.error) verification.unshift(`--- 批处理自身输出 ---\n${trim(r.error, 500)}`);
    // 先预留每条摘要和核验，再分配正文。小到只够放摘要时，仍保留全部执行状态。
    const omitted = "（正文已省）";
    let budget = totalMax - [title, ...summaries, ...verification].join("\n").length
      - items.filter(it => it && !it.skipped && it.size).length * omitted.length;
    const shown = new Map<number, string>();
    const order = [...list.keys()].sort((a, b) => Number(codes[a] === 0) - Number(codes[b] === 0));
    for (const i of order) {
      const it = items[i];
      if (!it || it.skipped || !it.size) continue;
      const body = [it.out && "--- stdout ---\n" + it.out, it.err && "--- stderr ---\n" + it.err].filter(Boolean).join("\n");
      const take = Math.min(itemMax, budget + omitted.length - 1);
      if (!body || (take < 64 && body.length > take)) {
        summaries[i] += omitted;
        continue;
      }
      const text = trim(body, take);
      shown.set(i, text);
      // 头尾截断留下的空隙属于本条，不能在失败正文未放完时再给成功项。
      budget -= Math.min(body.length, take) + 1 - omitted.length;
    }
    const lines = [title];
    summaries.forEach((summary, i) => {
      lines.push(summary);
      if (shown.has(i)) lines.push(shown.get(i)!);
    });
    return [...lines, ...verification].join("\n");
  };

  const runHands = async (args: any, session: any, sink: any[] = [], meta?: RunMeta) => {
    if (args?.cwd !== undefined && typeof args.cwd !== "string") throw new Error("cwd 必须是字符串");
    if (args?.timeout_ms !== undefined && !Number.isFinite(args.timeout_ms)) throw new Error("timeout_ms 必须是数字");
    if (args?.commands !== undefined) return await runHandsBatch(args, session, sink, meta ?? { ok: false, exit_code: null });
    if (typeof args?.command !== "string") throw new Error("command 必须是字符串（或用 commands 给一批）");
    const command = args.command.trim();
    if (!command) throw new Error("command 不能为空（或用 commands 给一批）");
    const lowered = command.toLowerCase();
    const blocked = cfg.deny_patterns.find((p: string) => lowered.includes(String(p).toLowerCase()));
    if (blocked) throw new Error(`命令被拒绝：命中禁止项「${blocked}」`);
    const cwd = guard(String(args?.cwd ?? base), "执行目录");
    const timeout = Math.min(Math.max(Number(args?.timeout_ms ?? cfg.timeout_ms), 1000), 600_000);

    // 参数、路径、基线都必须在执行命令之前定下来：参数错了不能已经动过文件。
    const planned = planVerify(args?.verify_files, cwd);
    const baselines = new Map<string, Snapshot>();
    for (const item of planned) baselines.set(item.abs, await snapshot(item.abs));

    const r = await runShell(command, cwd, timeout, session?.signal ?? ctx.signal, cfg.encoding_prelude !== false);
    const out = trim(r.stdout, cfg.max_output_chars);
    const err = trim(r.stderr, Math.floor(cfg.max_output_chars / 3));

    // 核验摘要放最前面，不被 stdout/stderr 的截断吃掉。
    const head: string[] = [
      `退出码 ${r.code}`,
    ];
    // 嵌套 -Command 的双引号里带 $ 时，外层会先展开、内层拿到字面量；
    // 这种错可能以退出码 0 结束，所以不管成功失败都要提示。
    const nestedDollar =
      /(?:^|[\s;&|])(?:powershell|pwsh)(?:\.exe)?\s+(?:-[a-z]+\s+)*-command\s+"[^\r\n]*\$(?:[\w{?(])/i.test(
        command,
      );
    if (nestedDollar) {
      head.push(
        r.code !== 0
          ? "调用提示：hands_run 已在 PowerShell 内执行。嵌套 -Command 的双引号会先展开 $ 变量；请直接传 PowerShell 脚本。"
          : "调用提示：这条命令里嵌了 powershell -Command，双引号内的 $ 会被外层先展开。结果对不上就改成直接写 PowerShell 脚本。",
      );
    }
    const verifyLines = await verifySection(planned, baselines, sink, meta);
    head.push(...verifyLines);

    const text = [
      ...head,
      out ? `--- stdout ---\n${out}` : "",
      err ? `--- stderr ---\n${err}` : "",
    ].filter(Boolean).join("\n");

    if (meta) {
      meta.ok = r.code === 0 && !meta.verified?.failed;
      meta.exit_code = r.code;
    }
    return text;
  };

  const runTool: any = {
    name: "hands_run",
    description:
      "在允许目录内用 Windows PowerShell 执行 command，返回退出码、标准输出与错误输出。命令有超时与拒绝清单约束。" +
      "脚本先落成临时 .ps1 再以 -File 执行，双引号里的 $ 不会被外层展开；直接写 PowerShell 脚本，如 \"$value = 42; Write-Output $value\"。" +
      "调用外部程序（node、git 等）照常写；不要再包一层 powershell -Command。" +
      "改文件时用 verify_files 声明预期内容，命令跑完会回读核验并逐文件报告。" +
      "「已满足无变化」表示内容原本就相同、这次没改写，不要报成改了文件；核验失败时文件可能已动过，先读取核对再决定，不要自动重试同一条。" +
      "多条命令用 commands 数组（与 command 二选一）：一个 PowerShell 进程里按顺序跑，每条各自的退出码与输出，整批只起一次进程（省掉每条约 1.7 秒的启动）。" +
      "每条在自己的 runspace 里跑：exit 只结束那一条；语法错误不崩整批。exit N 返回对应退出码。整批共享超时，文件核验以整批结束时为准。",
    schema: {
      type: "object",
      properties: {
        command: { type: "string", description: "直接传 PowerShell 脚本或外部程序命令，无需用 powershell -Command 包裹。" },
        commands: {
          type: "array",
          items: { type: "string" },
          description: "一批 PowerShell 命令，逐条跑（与 command 二选一）。上限看 data/config.json 的 max_batch（默认 200）。",
        },
        stop_on_error: { type: "boolean", description: "commands 用：某条失败后后面的不跑（默认 false，全部跑完）" },
        cwd: { type: "string", description: "工作目录，默认工作目录" },
        timeout_ms: { type: "number", description: "超时毫秒，默认 60000（整批共用）" },
        verify_files: {
          type: "array",
          description:
            "写后核验：声明这次命令应该改动哪些文件——必须出现或消失的字面量，或 expected_sha256，或 create_only。最多 10 个，" +
            "相对路径以 cwd 为基准。省略时只报告命令执行结果，不验证文件。",
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "文件路径" },
              contains: { type: "array", items: { type: "string" }, description: "写后必须出现的字面量" },
              absent: { type: "array", items: { type: "string" }, description: "写后必须消失的字面量" },
              expected_sha256: { type: "string", description: "写后文件的 sha256 必须等于它（64 位十六进制）。二进制文件或要精确核验内容时用它" },
              create_only: { type: "boolean", description: "true 表示这是新建文件：执行前不该存在，执行后必须存在" },
            },
            required: ["path"],
          },
        },
      },
      required: [],
    },
    danger: "full",
    run: async (args: any, session: any) => {
      try {
        return await runHands(args, session, []);
      } catch (error: any) {
        return `错误：${error?.message ?? String(error)}`;
      }
    },
  };

  // 命令正文走临时输出：只当轮可见，长期记忆里只留一条极简回执。
  // 正文动辄几十 KB，一旦入档就会在之后每一轮被重发，上下文成倍膨胀。
  // 宿主要求临时工具必须返回 { content, receipt }，且 receipt 必须是有界 JSON。
  const registeredTransient = cfg.transient_output !== false;
  const transientOn = registeredTransient && transientCapable;

  const runTransient: any = {
    ...runTool,
    description:
      runTool.description +
      "命令输出只在本次回复内可见，长期记忆里只留一条极简回执（退出码、核验计数、耗时）。",
    run: async (args: any, session: any) => {
      const started = Date.now();
      const evidenceList: any[] = [];
      let text: string;
      let ok = true;
      const meta: RunMeta = { ok: false, exit_code: null };
      // 预检拒绝时也保留位置。异常大数组不扩写成超过宿主 64 KiB 上限的回执。
      if (Array.isArray(args?.commands) && args.commands.length <= 10_000)
        meta.exit_codes = Array(args.commands.length).fill(null);
      try {
        text = await runHands(args, session, evidenceList, meta);
        ok = meta.ok;
      } catch (error: any) {
        text = `错误：${error?.message ?? String(error)}`;
        ok = false;
        meta.ok = false;
      }
      // 回执只放能核账的字段：不抄正文、不抄 stderr、不抄命令全貌。ok/退出码来自结构化结果，不靠正则反推。
      const batch = Array.isArray(args?.commands);
      const receipt: any = {
        tool: "hands_run",
        ok,
        exit_code: meta.exit_code,
        ...(meta.exit_codes ? { exit_codes: meta.exit_codes } : {}),
        ...(batch
          ? { command_count: args.commands.length }
          : { command_head: typeof args?.command === "string" ? args.command.replace(/\s+/g, " ").slice(0, 120) : "" }),
        output_chars: text.length,
        ms: Date.now() - started,
      };
      const cwd = typeof args?.cwd === "string" ? args.cwd.trim() : "";
      if (cwd) receipt.cwd = cwd.slice(0, 200);
      if (meta.verified) receipt.verified = meta.verified;
      if (evidenceList.length) {
        receipt.evidence = evidenceList;
        while (Buffer.byteLength(JSON.stringify(receipt)) > 65536 && receipt.evidence.length) {
          receipt.evidence.pop();
          receipt.evidence_truncated = true;
        }
      }
      return { content: text, receipt };
    },
  };

  if (transientOn) ctx.tools.registerTransient(runTransient);
  else if (!registeredTransient) ctx.tools.register(runTool);

  const runNodeScript = async (args: any, session: any, sink: any[] = []) => {
    const script = String(args?.script ?? "");
    if (!script.trim()) throw new Error("script 不能为空");
    const lowered = script.toLowerCase();
    const blocked = cfg.deny_patterns.find((p: string) => lowered.includes(String(p).toLowerCase()));
    if (blocked) throw new Error(`脚本被拒绝：命中禁止项「${blocked}」`);
    const cwd = guard(String(args?.cwd ?? base), "执行目录");
    const timeout = Math.min(Math.max(Number(args?.timeout_ms ?? cfg.timeout_ms), 1000), 600_000);

    // 跟 hands_run 一样：参数、路径、基线都在执行之前定下来。
    const planned = planVerify(args?.verify_files, cwd);
    const baselines = new Map<string, Snapshot>();
    for (const item of planned) baselines.set(item.abs, await snapshot(item.abs));

    const r = await runNode(script, cwd, timeout, session?.signal ?? ctx.signal);
    const out = trim(r.stdout, cfg.max_output_chars);
    const err = trim(r.stderr, Math.floor(cfg.max_output_chars / 3));

    const head: string[] = [`退出码 ${r.code}`];
    if (r.timeout) head.push("超时被终止：超过了 timeout_ms，这次的结果不完整。");
    head.push(...(await verifySection(planned, baselines, sink)));

    return [
      ...head,
      out ? `--- stdout ---\n${out}` : "",
      err ? `--- stderr ---\n${err}` : "",
    ].filter(Boolean).join("\n");
  };

  const nodeTool: any = {
    name: "hands_node",
    description:
      "用本机 Node 执行一段脚本（.mjs，ESM，可用 import 与顶层 await），返回退出码、标准输出与错误输出。" +
      "处理文本的活优先用它：读文件、解 JSON、改源码、把某条命令的输出落成文件——node 默认 UTF-8、无 BOM，" +
      "不会碰到 PowerShell 那两层编码（控制台 GBK、写文件 UTF-16/GBK）。" +
      "相对路径以 cwd 为基准，受允许根目录约束；脚本内容也过一遍拒绝清单。" +
      "写文件时用 verify_files 声明预期内容（要出现/消失的字面量、expected_sha256 或 create_only），跑完会回读核验，并记入写入回执；不带就没有回执。" +
      "「已满足无变化」表示内容原本就相同、这次没改写，不要报成改了文件；核验失败时文件可能已动过，先读取核对再决定，不要自动重试同一条。" +
      "它只管内容，不管系统状态：查进程、看端口、抓窗口仍用 hands_run。",
    schema: {
      type: "object",
      properties: {
        script: { type: "string", description: "Node 脚本正文，写成 .mjs 执行，可用 import 与顶层 await。" },
        cwd: { type: "string", description: "工作目录，默认工作目录" },
        timeout_ms: { type: "number", description: "超时毫秒，默认 60000" },
        verify_files: {
          type: "array",
          description:
            "写后核验（与 hands_run 同形）：声明这次应该改动哪些文件——必须出现或消失的字面量，或 expected_sha256，或 create_only。最多 10 个，相对路径以 cwd 为基准。",
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "文件路径" },
              contains: { type: "array", items: { type: "string" }, description: "写后必须出现的字面量" },
              absent: { type: "array", items: { type: "string" }, description: "写后必须消失的字面量" },
              expected_sha256: { type: "string", description: "写后文件的 sha256 必须等于它（64 位十六进制）。二进制文件或要精确核验内容时用它" },
              create_only: { type: "boolean", description: "true 表示这是新建文件：执行前不该存在，执行后必须存在" },
            },
            required: ["path"],
          },
        },
      },
      required: ["script"],
    },
    danger: "full",
    run: async (args: any, session: any) => {
      try {
        return await runNodeScript(args, session, []);
      } catch (error: any) {
        return `错误：${error?.message ?? String(error)}`;
      }
    },
  };

  // 跟 hands_run 一样走临时输出：脚本正文与输出只当轮可见，长期记忆里只留一条有界回执。
  const nodeTransient: any = {
    ...nodeTool,
    description:
      nodeTool.description +
      "脚本正文与输出只在本次回复内可见，长期记忆里只留一条极简回执（退出码、核验计数、耗时）。",
    run: async (args: any, session: any) => {
      const started = Date.now();
      const evidenceList: any[] = [];
      let text: string;
      let ok = true;
      try {
        text = await runNodeScript(args, session, evidenceList);
      } catch (error: any) {
        text = `错误：${error?.message ?? String(error)}`;
        ok = false;
      }
      const exit = /^退出码 (-?\d+)/.exec(text);
      const verify = /已验证变化 (\d+)，已满足无变化 (\d+)，验证失败 (\d+)/.exec(text);
      // ok 跟 hands_run 同一条口径：退出码 0 且文件核验没有失败项。拿不到退出码（异常文本）就是 false。
      if (exit) ok = Number(exit[1]) === 0 && !(verify && Number(verify[3]) > 0);
      const receipt: any = {
        tool: "hands_node",
        ok,
        exit_code: exit ? Number(exit[1]) : null,
        script_head: String(args?.script ?? "").replace(/\s+/g, " ").slice(0, 120),
        output_chars: text.length,
        ms: Date.now() - started,
      };
      const cwd = String(args?.cwd ?? "").trim();
      if (cwd) receipt.cwd = cwd.slice(0, 200);
      if (verify) {
        receipt.verified = {
          changed: Number(verify[1]),
          unchanged: Number(verify[2]),
          failed: Number(verify[3]),
        };
      }
      if (evidenceList.length) {
        receipt.evidence = evidenceList;
        while (Buffer.byteLength(JSON.stringify(receipt)) > 65536 && receipt.evidence.length) {
          receipt.evidence.pop();
          receipt.evidence_truncated = true;
        }
      }
      return { content: text, receipt };
    },
  };

  if (transientOn) ctx.tools.registerTransient(nodeTransient);
  else if (!registeredTransient) ctx.tools.register(nodeTool);

  // ── 设置页（/plugins/hands/）：读 cfg，存走 /plugins/hands/save ─────────
  const clampInt = (v: any, lo: number, hi: number, fallback: number) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, Math.round(n)));
  };

  let saving = false;
  let releasePending: (() => void) | undefined;
  const pageCfg = () => ({
    roots: Array.isArray(cfg.roots) ? cfg.roots.map(String) : [],
    sandbox_mode: sandboxModeOf(cfg.roots),
    timeout_ms: cfg.timeout_ms, max_output_chars: cfg.max_output_chars,
    batch_output_chars: cfg.batch_output_chars ?? DEFAULTS.batch_output_chars,
    max_batch: cfg.max_batch ?? DEFAULTS.max_batch,
    backup_keep_days: cfg.backup_keep_days,
    transient_output: cfg.transient_output !== false,
    transientCapable, registeredTransient,
    deny_patterns: Array.isArray(cfg.deny_patterns) ? cfg.deny_patterns.map(String) : [],
  });

  if (typeof ctx.web?.page === "function" && typeof ctx.web.api === "function") {
    ctx.web.page("/plugins/hands/", async (_req: any, res: any) => {
      try {
        const html = renderHandsPage(pageCfg());
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
      } catch (error: any) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`手 设置页渲染失败：${String(error?.message ?? error)}`);
      }
    }, { title: "手", navigation: true, settings: true });

    ctx.web.api("/plugins/hands/save", async (req: any, res: any) => {
      const reply = (code: number, body: any) => {
        res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(body));
      };
      try {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const c of req) {
          const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
          bytes += chunk.length;
          if (bytes > 65536) return reply(413, { ok: false, error: "设置请求超过 64 KiB" });
          chunks.push(chunk);
        }
        const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("请求体必须是 JSON 对象");
        if (saving) return reply(409, { ok: false, error: "正在保存，请稍后再试" });
        const next = { ...cfg };
        if (body.sandbox_mode === "any") body.roots = ["*"];
        else if (body.sandbox_mode === "workdir") body.roots = [];
        else if (body.sandbox_mode === "roots") {
          const r = Array.isArray(body.roots) ? body.roots.map((v: any) => String(v).trim()).filter(Boolean) : [];
          if (!r.length) throw new Error("\u201c指定目录\u201d档至少要填一条路径（要放行整个盘请选「不限」）");
          body.roots = r;
        }
        const ranges = {
          max_batch: [1, 500], timeout_ms: [1000, 600_000], max_output_chars: [500, 200_000],
          batch_output_chars: [2000, 400_000], backup_keep_days: [1, 365],
        };
        const fields = Object.keys(body).filter(k => k !== "confirm_unrestricted" && k !== "sandbox_mode");
        if (!fields.length) throw new Error("没有可保存的设置");
        for (const key of fields) {
          const value = body[key];
          if (key === "roots" || key === "deny_patterns") {
            if (!Array.isArray(value) || value.some(v => typeof v !== "string" || !v.trim() || /[\r\n\0]/.test(v)))
              throw new Error(`${key} 必须是非空字符串组成的数组`);
            if (key === "deny_patterns") {
              next.deny_patterns = value; // 保留 "format " 等模式末尾的空格
            } else {
              const paths = value.map((v: string) => v.trim());
              const unlimited = paths.some(isUnrestricted);
              if (unlimited && !roots.some(isUnrestricted) && body.confirm_unrestricted !== true)
                throw new Error("不限根目录需要明确确认");
              if (paths.some(p => !isUnrestricted(p) && (!isAbsolute(p) || /[*?]/.test(p))))
                throw new Error("请填写绝对路径，不支持路径通配符");
              next.roots = paths;
            }
          } else if (key === "transient_output") {
            if (typeof value !== "boolean") throw new Error("transient_output 必须是布尔值");
            next.transient_output = value;
          } else if (Object.hasOwn(ranges, key)) {
            const field = key as keyof typeof ranges;
            const [min, max] = ranges[field];
            if (!Number.isSafeInteger(value) || value < min || value > max)
              throw new Error(`${field} 必须是 ${min}–${max} 的整数`);
            next[field] = value;
          } else throw new Error(`未知设置 ${key}`);
        }
        const needsReload = next.transient_output !== registeredTransient;
        // 工具签名包含注册方式。待重载期间用公开 effect 保持旧实例常驻，避免唤醒时签名漂移。
        saving = true;
        try {
          if (needsReload && !releasePending)
            releasePending = ctx.effect(() => () => { releasePending = undefined; });
          await ctx.config.save("config.json", next);
          cfg = next;
          recomputeRoots();
          recomputeBase();
        } finally {
          saving = false;
          if (cfg.transient_output === registeredTransient) releasePending?.();
        }
        reply(200, { ok: true, config: pageCfg(), needsReload,
          note: needsReload ? "输出模式待重载，当前实例保持原注册方式。" : "" });
      } catch (error: any) {
        reply(400, { ok: false, error: String(error?.message ?? error) });
      }
    });
  }
}
