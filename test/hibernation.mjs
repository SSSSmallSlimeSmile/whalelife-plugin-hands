/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 仅用于纯净版仓库的隔离宿主回归。无模型、无正式配置、无重载。
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { boot } from "../../../core/index.ts";
import { temporaryDirectory } from "../../../tests/temporary-directory.ts";

test("v0.1.42 休眠、POST 唤醒、签名待重载时常驻", async t => {
  const root = await temporaryDirectory("whale-hands-sleep-");
  const dir = join(root, "plugins", "hands");
  await mkdir(dir, { recursive: true });
  for (const file of ["plugin.yaml", "index.ts", "ui.ts", "batch-wrapper.ps1"])
    await copyFile(new URL("../" + file, import.meta.url), join(dir, file));
  await mkdir(join(root, "config"));
  await writeFile(join(root, "config", "config.json"), JSON.stringify({
    log: { level: "error" }, web: { port: 0, open_browser_on_start: false },
    plugin_runtime: { hibernation: { enabled: true, idleMinutes: 1, alwaysOn: [] } },
    providers: [], models: [], model_bindings: {},
    personas: { a: { name: "A", file: "a.md" } },
    channels: { web: { persona: "a", permission: "full" } }, memory: { root: "memory", budget_tokens: 6000 },
  }));
  const app = await boot(root);
  t.after(() => app.close());
  const row = () => app.runtime.hibernationSnapshot().find(r => r.id === "hands");
  const idle = () => app.runtime.collectIdle(Date.now() + 61000);
  const url = "http://127.0.0.1:" + app.web.server.address().port;
  const login = await fetch(url + "/api/login", { method: "POST", body: "{}" });
  assert.equal(login.status, 200);
  const headers = { Cookie: login.headers.get("set-cookie").split(";")[0], "Content-Type": "application/json" };
  const save = async body => {
    const r = await fetch(url + "/plugins/hands/save", { method: "POST", headers, body: JSON.stringify(body) });
    const data = await r.json();
    assert.equal(r.status, 200, JSON.stringify(data));
    return data;
  };
  assert.equal(row()?.state, "running", JSON.stringify(row()));
  await idle();
  assert.equal(row().state, "sleeping", JSON.stringify(row()));
  assert.equal((await save({ max_batch: 5 })).needsReload, false);
  await idle();
  assert.equal(row().state, "sleeping");
  assert.equal((await save({ transient_output: false })).needsReload, true);
  await idle();
  assert.equal(row().state, "running");
  assert.equal(row().eligible, false);
  assert.equal((await save({ max_batch: 6 })).needsReload, true);
  const page = await fetch(url + "/plugins/hands/", { headers });
  assert.match(await page.text(), /id="pending">/);
  console.log("sleep → POST → sleep → transient_output=false →", row().state, "eligible =", row().eligible);
});
