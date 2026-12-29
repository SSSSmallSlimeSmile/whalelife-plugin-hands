/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { apply } from "../index.ts";

async function fixture(initial = {}, persist = () => {}) {
  const app = { modes: {}, holds: 0, config: initial };
  const register = mode => d => { app.modes[d.name] = mode; };
  const handler = fn => async (body = "") => {
    const result = {};
    await fn(Readable.from([typeof body === "string" ? body : JSON.stringify(body)]), {
      writeHead(code) { result.status = code; },
      end(data) { result.data = data.startsWith("<") ? data : JSON.parse(data); },
    });
    return result;
  };
  await apply({
    config: {
      read: () => initial,
      async save(name, cfg) {
        assert.equal(name, "config.json");
        await persist(cfg);
        app.config = cfg;
      },
    },
    web: {
      page(path, fn, flags) {
        assert.equal(path, "/plugins/hands/");
        assert.equal(flags.settings, true);
        app.page = handler(fn);
      },
      api(path, fn) {
        assert.equal(path, "/plugins/hands/save");
        app.save = handler(fn);
      },
    },
    tools: { register: register("normal"), registerTransient: register("transient") },
    effect(start) {
      app.holds++;
      const stop = start();
      return () => { app.holds--; stop(); };
    },
  });
  return app;
}

test("编译并实际调用设置页提交处理器，保留禁止项空格，通配需确认", async () => {
  const app = await fixture({ deny_patterns: ["</textarea><b>"] });
  const html = (await app.page()).data;
  assert.match(html, /&lt;\/textarea&gt;&lt;b&gt;/);
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  let submit, accepted = false, posted = 0;
  const elements = { "hands-form": { addEventListener(_name, cb) { submit = cb; } },
    roots: { value: "*" }, deny_patterns: { value: "format \r\nfoo" },
    transient_output: { checked: true }, msg: {}, pending: {} };
  for (const [, id, value] of html.matchAll(/type="number" id="(\w+)"[^>]+value="(\d+)"/g))
    elements[id] = { value };
  const fetch = async (url, opts) => {
    posted++;
    assert.equal(url, "/plugins/hands/save");
    assert.equal(opts.method, "POST");
    const r = await app.save(opts.body);
    return { ok: r.status === 200, json: async () => r.data };
  };
  new Function("document", "window", "fetch", script)(
    { getElementById: id => elements[id] }, { confirm: () => accepted }, fetch);
  await submit({ preventDefault() {} });
  assert.equal(posted, 0);
  accepted = true;
  await submit({ preventDefault() {} });
  assert.equal(posted, 1);
  assert.equal(elements.msg.className, "msg ok", elements.msg.textContent);
  assert.deepEqual(app.config.roots, ["*"]);
  assert.deepEqual(app.config.deny_patterns, ["format ", "foo"]);
});

test("错误类型、超限、未知字段、隐式解除限制均拒绝且不保存", async () => {
  const cfg = { max_batch: 3 };
  const app = await fixture(cfg);
  for (const body of ["", "bad", [], {}, { x: 1 }, { roots: 1 }, { roots: [null] }, { roots: ["relative"] },
    { roots: ["*"] }, { roots: ["/"] }, { roots: ["\\"] }, { roots: ["*"], confirm_unrestricted: "true" },
    { deny_patterns: [false] }, { max_batch: 501 }, { timeout_ms: -1 }, { timeout_ms: "1000" },
    { backup_keep_days: null }, { batch_output_chars: 1999 }, { max_output_chars: 500.1 }, { transient_output: 0 }]) {
    assert.equal((await app.save(body)).status, 400, JSON.stringify(body));
    assert.equal(app.config, cfg);
  }
  assert.equal((await app.save("x".repeat(65537))).status, 413);
  assert.equal((await app.save({ max_batch: 500, roots: [], deny_patterns: [] })).status, 200);
  assert.equal(app.config.max_batch, 500);
});

test("登记方式保持到下次 apply，重复保存、反向切换和写盘失败", async () => {
  for (const initial of [true, false]) {
    const app = await fixture({ transient_output: initial });
    const modes = { ...app.modes };
    assert.equal((await app.save({ transient_output: !initial })).data.needsReload, true);
    assert.equal((await app.save({ timeout_ms: 1234 })).data.needsReload, true);
    assert.equal(app.holds, 1);
    assert.deepEqual(app.modes, modes);
    assert.match((await app.page()).data, /id="pending">/);
    const next = await fixture(app.config);
    for (const name of ["hands_run", "hands_node"]) assert.notEqual(next.modes[name], modes[name]);
    assert.equal((await app.save({ transient_output: initial })).data.needsReload, false);
    assert.equal(app.holds, 0);
  }
  const failed = await fixture({}, () => { throw Error("disk"); });
  assert.equal((await failed.save({ transient_output: false })).status, 400);
  assert.equal(failed.holds, 0);
  assert.match((await failed.page()).data, /id="pending" hidden/);
});

test("旧宿主缺临时工具能力时不降级为普通持久输出", async () => {
  const names = [];
  await apply({ config: { read: () => null }, tools: { register: d => names.push(d.name) } });
  assert.deepEqual(names, ["hands_list", "hands_read"]);
});
