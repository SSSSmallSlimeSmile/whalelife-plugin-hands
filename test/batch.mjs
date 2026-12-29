/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { temporaryDirectory } from "../../../tests/temporary-directory.ts";
import { apply } from "../index.ts";

const root = await temporaryDirectory("whale-hands-batch-");
const cwd = join(root, "中文 目录 ' __RESULT_FILE__");
await mkdir(cwd);
const oldTemp = process.env.TEMP;
after(() => {
  if (oldTemp === undefined) delete process.env.TEMP;
  else process.env.TEMP = oldTemp;
});
process.env.TEMP = cwd;
async function fixture(config = {}, register = apply) {
  const tools = {};
  await register({
    config: { read: () => ({ roots: [cwd], ...config }) },
    tools: { register: d => tools[d.name] = d, registerTransient: d => tools[d.name] = d },
  });
  return async (args, signal) => {
    const { content, receipt } = await tools.hands_run.run(args, { signal });
    assert.ok(Buffer.byteLength(JSON.stringify(receipt)) <= 65536);
    assert.equal(receipt.output_chars, content.length);
    return { content, ...receipt };
  };
}
const run = await fixture();
const marker = "Set-Content -LiteralPath forbidden.txt -Value bad";
const noMarker = () => assert.equal(existsSync(join(cwd, "forbidden.txt")), false);

test("空、超量、互斥、类型、deny 及核验预检都在执行之前", async () => {
  for (const args of [
    { commands: [] }, { commands: Array(201).fill(marker) }, { commands: [marker, " "] },
    { commands: [marker, 3] }, { commands: [marker], command: "" }, { command: marker, commands: "bad" },
    { commands: [marker], stop_on_error: "true" }, { commands: [marker, "'DISKPART'"] },
    { commands: [marker], verify_files: [{ path: "x" }] },
    { commands: [marker], verify_files: [{ path: "../x", absent: ["x"] }] },
    { commands: [marker], timeout_ms: "bad" },
    { commands: [marker], cwd: { toString: 1 } },
  ]) {
    const r = await run(args);
    assert.equal(r.ok, false);
    assert.match(r.content, /^错误：/);
    assert.equal(r.exit_code, null);
    if (Array.isArray(args.commands)) assert.deepEqual(r.exit_codes, args.commands.map(() => null));
  }
  noMarker();
});

test("第二条语法错、throw、非终止错误、exit 表达式、原生退出码和后续成功", async () => {
  const r = await run({ commands: ["'first'", "if (", "throw 'bad'", "Write-Error 'err';'later'",
    "exit 0", "exit (1 + 2)", "cmd /c exit 7", "'last'"] });
  assert.deepEqual(r.exit_codes, [0, 1, 1, 1, 0, 3, 7, 0], r.content);
  assert.equal(r.ok, false);
  assert.match(r.content, /last/);
  assert.equal(r.exit_code, null);
  console.log("exit_codes", JSON.stringify(r.exit_codes));
});

test("stop_on_error 只在失败时停止，后续填 null", async () => {
  for (const [command, code] of [["exit 3", 3], ["if (", 1], ["Write-Error 'bad'; 'after'", 1]]) {
    const r = await run({ commands: ["exit 0", command, marker], stop_on_error: true });
    assert.deepEqual(r.exit_codes, [0, code, null], r.content);
    assert.match(r.content, /未执行/);
    assert.equal(r.ok, false);
  }
  noMarker();
});

test("长命令、中文与引号、标记文本、环境恢复、同一进程且工作目录独立", async () => {
  const r = await run({ commands: [
    "'长命令'; #" + "x".repeat(100000),
    "'pid=' + $PID; $env:HANDS_TEST_FLAG='yes'; $env:PATH='changed'; Set-Location ..; exit 0",
    "'pid=' + $PID; if ($env:HANDS_TEST_FLAG -or $env:PATH -eq 'changed') {throw 'env'}; (Get-Location).Path",
    "Write-Host '中文值'; '##HANDSITEM##{}'; '__STOP_ON_ERROR__'; 'a''b'",
  ] });
  assert.deepEqual(r.exit_codes, [0, 0, 0, 0], r.content);
  assert.equal(r.ok, true);
  assert.ok(r.content.includes(cwd), r.content);
  assert.match(r.content, /中文值/);
  assert.match(r.content, /a'b/);
  assert.match(r.content, /长命令/);
  const pids = r.content.match(/pid=\d+/g);
  assert.equal(pids.length, 2);
  assert.equal(pids[0], pids[1]);
  const { content, ...receipt } = r;
  assert.doesNotMatch(JSON.stringify(receipt), /长命令|中文值/);
});

test("单元素退出码、整批前后核验和单命令失败核验", async () => {
  const verify_files = [{ path: "check.txt", contains: ["最后"], absent: ["最初"] }];
  const a = await run({ commands: ["Set-Content check.txt 最初", "Set-Content check.txt 最后"], verify_files });
  assert.equal(a.ok, true, a.content);
  assert.deepEqual(a.verified, { changed: 1, unchanged: 0, failed: 0 });
  const b = await run({ commands: ["exit 0"], verify_files });
  assert.equal(b.exit_code, 0);
  assert.equal(b.verified.unchanged, 1);
  for (const input of [{ commands: ["'noop'"] }, { command: "'noop'" }]) {
    const r = await run({ ...input, verify_files: [{ path: "check.txt", contains: ["missing"] }] });
    assert.equal(r.exit_code, 0);
    assert.equal(r.ok, false, r.content);
    assert.equal(r.verified.failed, 1);
    assert.equal(r.evidence[0].verify, "failed");
  }
  console.log("verify", a.verified, b.verified);
});

test("整批超时保留先前记录和核验，预取消不执行", async () => {
  const r = await run({ timeout_ms: 3000, commands: ["Set-Content before.txt done", "Start-Sleep 12", marker],
    verify_files: [{ path: "before.txt", contains: ["done"] }] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.exit_codes, [0, null, null], r.content);
  assert.match(r.content, /整批超时/);
  assert.equal(r.verified.changed, 1);
  console.log("timeout", r.ms, JSON.stringify(r.exit_codes));
  const canceled = await run({ commands: [marker] }, AbortSignal.abort());
  assert.match(canceled.content, /已取消/);
  noMarker();
});

test("预算、失败优先、头尾、极小剩余、代理对", async () => {
  const limited = await fixture({ max_output_chars: 5000, batch_output_chars: 2000 });
  const r = await limited({ commands: ["'SUCCESS' * 2000", "'HEAD' + ('🐋'*6000) + 'TAIL'; exit 4", "'other' * 500"] });
  assert.equal(r.ok, false);
  assert.ok(r.content.length <= 2000, String(r.content.length));
  assert.match(r.content, /HEAD[\s\S]*中间省略[\s\S]*TAIL/);
  assert.ok(r.content.isWellFormed());
  assert.doesNotMatch(r.content, /SUCCESS/);
  assert.match(r.content, /\[3\/3\]/);
  const small = await fixture({ max_output_chars: 500, batch_output_chars: 2000 });
  const b = await small({ commands: Array(6).fill("'head'+('x'*5000)+'tail'") });
  assert.ok(b.content.length <= 2000);
  assert.match(b.content, /head[\s\S]*tail/);
  console.log("budget", r.content.length, b.content.length);
});

test("500 条各有摘要，最后一条失败优先拿正文", async () => {
  const large = await fixture({ max_batch: 500, batch_output_chars: 60000, timeout_ms: 120000 });
  const commands = Array(500).fill("'x'*20000");
  commands[499] = "'LAST-FAIL'; exit 12";
  const r = await large({ commands });
  assert.deepEqual(r.exit_codes, [...Array(499).fill(0), 12]);
  assert.equal(r.content.match(/^\[\d+\/500\]/gm)?.length, 500);
  assert.equal(r.ok, false);
  assert.ok(r.content.length <= 60000);
  assert.match(r.content, /LAST-FAIL/);
  console.log("scale", r.command_count, r.ms, r.output_chars, r.exit_codes[499]);
});

test("JSONL 末行缺换行或残缺、包装进程异常均不报成功", async () => {
  const dir = join(root, "fixture");
  await mkdir(dir);
  for (const file of ["index.ts", "ui.ts"]) await copyFile(new URL("../" + file, import.meta.url), join(dir, file));
  const simulated = await fixture({}, (await import(pathToFileURL(join(dir, "index.ts")))).apply);
  const row = i => "##HANDSITEM##" + JSON.stringify({ i, code: 0, ok: true, out: "", err: "", ms: 1 });
  for (const [tail, code] of [[row(1), 0], [row(1).slice(0, -3), 0], [row(1) + "\n", 9]]) {
    await writeFile(join(dir, "batch-wrapper.ps1"),
      "[IO.File]::WriteAllText($PSCommandPath + '.result.jsonl', '" + row(0) + "\n" + tail + "')\nexit " + code);
    const r = await simulated({ commands: ["'a'", "'b'"] });
    assert.deepEqual(r.exit_codes, [0, code === 9 ? 0 : null], r.content);
    assert.equal(r.ok, false);
  }
  assert.deepEqual((await readdir(cwd)).filter(name => name.startsWith("hands-")), []);
});
