/*! WhaleLife「手」hands 设置页：/plugins/hands/
 * 只读 data/config.json 的字段，存走 POST /plugins/hands/save（走 ctx.config.save，跟别的插件一样）。
 * 改完立刻生效（下次工具调用读 cfg）；transient_output 例外——它影响工具注册方式，要 reload。
 */
export type SandboxMode = "workdir" | "roots" | "any";

export type HandsPageCfg = {
  roots: string[];
  sandbox_mode?: SandboxMode;
  timeout_ms: number;
  max_output_chars: number;
  batch_output_chars: number;
  max_batch: number;
  backup_keep_days: number;
  transient_output: boolean;
  transientCapable: boolean;
  registeredTransient: boolean;
  deny_patterns: string[];
};

/** 从 roots 反推档位：留空 → 只工作目录，单个 *（或 \\ /）→ 不限，其余 → 指定目录。 */
export function sandboxModeOf(roots: unknown): SandboxMode {
  const r = (Array.isArray(roots) ? roots : []).map((s) => String(s ?? "").trim()).filter(Boolean);
  if (!r.length) return "workdir";
  if (r.length === 1 && (r[0] === "*" || r[0] === "\\" || r[0] === "/")) return "any";
  return "roots";
}

const SB: SandboxMode[] = ["workdir", "roots", "any"];
const SB_NAME: Record<SandboxMode, string> = { workdir: "只工作目录", roots: "指定目录", any: "不限" };
const SB_DESC: Record<SandboxMode, string> = {"workdir":"roots 留空：本插件检查的路径参数只能落在宿主自己的工作目录（启动时那个目录）。最保守，但那个目录里可能有配置和记忆。","roots":"只放行下面列出来的这些目录（含写权限）。读写在哪儿、心里有数。","any":"roots 写成 *：不限，本插件检查的路径参数一律放行。最省事，也最宽。"};

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
}

export function renderHandsPage(cfg: HandsPageCfg): string {
  const roots = (cfg.roots ?? []).join("\n");
  const deny = (cfg.deny_patterns ?? []).join("\n");
  const mode = cfg.sandbox_mode ?? sandboxModeOf(cfg.roots);
  const sbIdx = Math.max(0, SB.indexOf(mode));
  const sbTicks = SB.map((m, i) => `<span${i === sbIdx ? ' class="on"' : ""}>${SB_NAME[m]}</span>`).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>手 · 设置</title>
<link rel="stylesheet" href="/ui/plugin-base.css">
<script src="/ui/plugin-theme.js"></script>
<style>
.hands-page{overflow-wrap:anywhere;box-sizing:border-box;padding-bottom:36px}
.hands-page h2{margin:0 0 4px;font-size:18px}
.hands-page .lead{color:var(--wl-muted-fg,#666674);font-size:13px;margin:0 0 16px}
.hands-page .panel{margin-bottom:14px}
.hands-page label{display:block;font-weight:600;margin:12px 0 4px}
.hands-page .hint{font-size:12px;color:var(--wl-muted-fg,#666674);line-height:1.6;margin:2px 0 6px}
.hands-page input[type=number],.hands-page textarea{width:100%;box-sizing:border-box}
.hands-page textarea{min-height:96px;font-family:ui-monospace,Consolas,monospace;font-size:12.5px}
.hands-page .row{display:flex;gap:14px;flex-wrap:wrap}
.hands-page .row>div{min-width:0;flex:1 1 200px;display:flex;flex-direction:column}
.hands-page .row .hint{flex:1 1 auto}
.hands-page .sb-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px}
.hands-page .sb-head h2{margin:0;font-size:14px;font-weight:600}
.hands-page .sc-cur{color:var(--wl-accent,var(--accent,#5b5bd6));font-weight:600;font-size:14px}
.hands-page .sc-range{width:100%;max-width:520px;accent-color:var(--wl-accent,var(--accent,#5b5bd6));height:24px;cursor:pointer;display:block}
.hands-page .sc-ticks{display:flex;justify-content:space-between;max-width:520px;font-size:12px;color:var(--wl-muted-fg,#666674)}
.hands-page .sc-ticks .on{font-weight:600}
.hands-page .sc-desc{margin:4px 0 10px;font-size:12.5px;color:var(--wl-muted-fg,#666674);line-height:1.6;max-width:640px;min-height:2.6em}
.hands-page .sc-dim{opacity:.5}
.hands-page .warn{color:var(--wl-danger,#b3261e);font-size:13px;line-height:1.6;margin:4px 0 8px}
.hands-page .cardcheck{display:flex;align-items:flex-start;gap:8px;border:1px solid var(--wl-border,#d6d6de);border-radius:10px;padding:10px 12px;background:var(--wl-card,#fafafd)}
.hands-page .cardcheck input{margin-top:3px}
.hands-page .cardcheck .t{font-weight:600}
.hands-page .cardcheck .hint{display:block}
.hands-page .actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:14px}
.hands-page .msg{font-size:13px}
.hands-page .msg.ok{color:var(--wl-success,#1b7f3b)}
.hands-page .msg.err{color:var(--wl-danger,#b3261e)}
.hands-page .cardcheck span,.hands-page .actions>*{min-width:0}
@media(max-width:640px){.hands-page{padding:12px}.hands-page .row>div{flex-basis:100%}}
@media(pointer:coarse){.hands-page input,.hands-page button{min-height:44px}}
</style></head><body>
<div class="wl-page wl-page-wide hands-page">
<p class="lead">这个插件是高权限的：读写允许目录里的任何文件、跑本机命令。下面的字段改完点「保存」就生效（transient 开关除外，见说明）。</p>
<form id="hands-form">
<section class="wl-card panel">
  <div class="sb-head"><h2>沙箱权限</h2><span class="sc-cur" id="sb_name">${SB_NAME[mode]}</span></div>
  <input class="sc-range" type="range" id="sandbox" min="0" max="2" step="1" value="${sbIdx}" aria-label="沙箱权限">
  <div class="sc-ticks" id="sb_ticks">${sbTicks}</div>
  <p class="sc-desc" id="sb_desc">${SB_DESC[mode]}</p>
  <div id="roots_box"${mode === "roots" ? "" : ' class="sc-dim"'}>
    <label for="roots">允许操作的根目录（一行一条）</label>
    <div class="warn">⚠ 这等于把那些盘交给「手」：写权限也在里面。留空 = 回落到宿主自己的工作目录；单独的 <code>*</code>、<code>/</code> 或 <code>\\</code> 都会解除整份列表的限制。保存前请确认。</div>
    <textarea class="wl-textarea" id="roots" name="roots" placeholder="例如 D:\\我的工作区">${esc(roots)}</textarea>
    <div class="hint">每行一条绝对路径。这里只约束本插件自己检查的路径参数；PowerShell / node 命令本身能到哪儿，不受这个列表限制。</div>
  </div>
</section>
<section class="wl-card panel">
  <div class="row">
    <div>
      <label for="timeout_ms">命令超时（毫秒）</label>
      <div class="hint">单条命令，或一批命令的整批上限。范围 1000–600000。</div>
      <input required class="wl-input" type="number" id="timeout_ms" name="timeout_ms" min="1000" max="600000" value="${esc(cfg.timeout_ms)}">
    </div>
    <div>
      <label for="max_output_chars">单条输出上限（字符）</label>
      <div class="hint">超限时保留头尾，省略中段。默认 20000。</div>
      <input required class="wl-input" type="number" id="max_output_chars" name="max_output_chars" min="500" max="200000" value="${esc(cfg.max_output_chars)}">
    </div>
  </div>
</section>
<section class="wl-card panel">
  <div class="row">
    <div>
      <label for="max_batch">一批命令最多几条</label>
      <div class="hint">hands_run 的 commands 数组上限，1–500，默认 200。</div>
      <input required class="wl-input" type="number" id="max_batch" name="max_batch" min="1" max="500" value="${esc(cfg.max_batch)}">
    </div>
    <div>
      <label for="batch_output_chars">整批输出预算（字符）</label>
      <div class="hint">默认 60000。先留摘要和核验，剩余字数优先给失败命令。仅摘要和核验就超限时仍完整保留。</div>
      <input required class="wl-input" type="number" id="batch_output_chars" name="batch_output_chars" min="2000" max="400000" value="${esc(cfg.batch_output_chars)}">
    </div>
  </div>
</section>
<section class="wl-card panel">
  <label for="deny_patterns">禁止项（一行一条，命中就整批 / 整条拒绝）</label>
  <textarea class="wl-textarea" id="deny_patterns" name="deny_patterns">${esc(deny)}</textarea>
  <div class="hint">大小写不敏感的子串匹配，保留行首和行尾空格。默认拦 format / diskpart / reg delete / shutdown 之类。</div>
  <div class="row" style="margin-top:12px">
    <div>
      <label for="backup_keep_days">覆盖前副本保留天数</label>
      <div class="hint">hands_write 覆盖已有文件前会在 data/backups 留一份。默认 30。</div>
      <input required class="wl-input" type="number" id="backup_keep_days" name="backup_keep_days" min="1" max="365" value="${esc(cfg.backup_keep_days)}">
    </div>
  </div>
</section>
<section class="wl-card panel">
  <label class="cardcheck" for="transient_output">
    <input type="checkbox" id="transient_output" name="transient_output"${cfg.transient_output ? " checked" : ""}>
    <span><span class="t">命令输出只当轮可见（transient）</span>
    <span class="hint">勾选后，hands_run 和 hands_node 的原始输出只供当轮使用，宿主保留回执。取消勾选后，输出可能进入历史。<b>修改后需重载 hands，等待期间插件常驻。</b></span>
    <span class="hint" id="current">${cfg.transientCapable ? (cfg.registeredTransient ? "当前使用临时输出" : "当前使用普通输出") : "当前宿主不支持临时工具，临时模式下命令工具不可用"}</span>
    <span class="warn" id="pending"${cfg.transient_output === cfg.registeredTransient ? " hidden" : ""}>已保存的输出模式尚未生效，请重载 hands。</span></span>
  </label>
</section>
<div class="actions">
  <button type="submit" class="wl-btn wl-btn-primary">保存</button>
  <span id="msg" class="msg" role="status"></span>
</div>
</form>
<script>
(function(){
  var SB=["workdir","roots","any"];
  var SB_NAME={workdir:"只工作目录",roots:"指定目录",any:"不限"};
  var SB_DESC={"workdir":"roots 留空：本插件检查的路径参数只能落在宿主自己的工作目录（启动时那个目录）。最保守，但那个目录里可能有配置和记忆。","roots":"只放行下面列出来的这些目录（含写权限）。读写在哪儿、心里有数。","any":"roots 写成 *：不限，本插件检查的路径参数一律放行。最省事，也最宽。"};
  var sbEl=document.getElementById("sandbox");
  function paintTicks(box,i){ var c=box.children; for(var k=0;k<c.length;k++) c[k].className=(k===i?"on":""); }
  function paintSb(){
    if(!sbEl) return;
    var i=Number(sbEl.value)||0;
    document.getElementById("sb_name").textContent=SB_NAME[SB[i]];
    document.getElementById("sb_desc").textContent=SB_DESC[SB[i]];
    paintTicks(document.getElementById("sb_ticks"), i);
    document.getElementById("roots_box").className=(SB[i]==="roots"?"":"sc-dim");
  }
  if(sbEl) sbEl.oninput=paintSb;
  paintSb();
  var f=document.getElementById('hands-form'), m=document.getElementById('msg');
  f.addEventListener('submit', async function(ev){
    ev.preventDefault();
    m.className='msg'; m.textContent='保存中…';
    var lines=function(id){return document.getElementById(id).value.split(/\\r?\\n/).map(function(s){return id==='roots'?s.trim():s;}).filter(function(s){return s.trim();});};
    var num=function(id){var v=Number(document.getElementById(id).value); return Number.isFinite(v)?v:undefined;};
    var mode=sbEl?SB[Number(sbEl.value)||0]:undefined;
    var body={
      sandbox_mode: mode,
      roots: mode==="any" ? ["*"] : (mode==="workdir" ? [] : lines('roots')),
      deny_patterns: lines('deny_patterns'),
      timeout_ms: num('timeout_ms'),
      max_output_chars: num('max_output_chars'),
      max_batch: num('max_batch'),
      batch_output_chars: num('batch_output_chars'),
      backup_keep_days: num('backup_keep_days'),
      transient_output: document.getElementById('transient_output').checked
    };
    if(body.roots.some(function(p){return p==='*'||p==='/'||p==='\\\\';})){
      if(!window.confirm('这将允许插件读写任意目录，确认解除根目录限制？')){
        m.textContent='已取消，设置未保存。'; return;
      }
      body.confirm_unrestricted=true;
    }
    try{
      var r=await fetch('/plugins/hands/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      var j=await r.json().catch(function(){return {};});
      if(!r.ok||!j.ok){ m.className='msg err'; m.textContent='没保存成：'+((j&&j.error)||r.status); return; }
      document.getElementById('pending').hidden=!j.needsReload;
      var c=j.config||{};
      document.getElementById('timeout_ms').value=c.timeout_ms;
      document.getElementById('max_output_chars').value=c.max_output_chars;
      document.getElementById('max_batch').value=c.max_batch;
      document.getElementById('batch_output_chars').value=c.batch_output_chars;
      document.getElementById('backup_keep_days').value=c.backup_keep_days;
      if(c.sandbox_mode){ var mi=SB.indexOf(c.sandbox_mode); if(mi>=0 && sbEl){ sbEl.value=mi; paintSb(); } }
      if(typeof c.roots!=='undefined') document.getElementById('roots').value=(c.roots||[]).join("\\n");
      m.className='msg ok'; m.textContent=j.needsReload?'已保存。transient 开关改了，reload hands 后生效。':'已保存。'+(j.note||'');
    }catch(e){ m.className='msg err'; m.textContent='保存失败：'+e; }
  });
})();
</script>
</div></body></html>`;
}
/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
