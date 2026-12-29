/*! WhaleLife「手」hands 设置页：/plugins/hands/
 * 只读 data/config.json 的字段，存走 POST /plugins/hands/save（走 ctx.config.save，跟别的插件一样）。
 * 改完立刻生效（下次工具调用读 cfg）；transient_output 例外——它影响工具注册方式，要 reload。
 */
export type HandsPageCfg = {
  roots: string[];
  timeout_ms: number;
  max_output_chars: number;
  batch_output_chars: number;
  max_batch: number;
  backup_keep_days: number;
  transient_output: boolean;
  transientCapable: boolean;
  deny_patterns: string[];
};

function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
}

export function renderHandsPage(cfg: HandsPageCfg): string {
  const roots = (cfg.roots ?? []).join("\n");
  const deny = (cfg.deny_patterns ?? []).join("\n");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>手 · 设置</title>
<link rel="stylesheet" href="/ui/styles.css">
<style>
.hands-page{padding:16px 18px 40px;max-width:900px}
.hands-page h2{margin:0 0 4px;font-size:18px}
.hands-page .lead{color:var(--muted,#7a7a85);font-size:13px;margin:0 0 16px}
.hands-page .panel{margin-bottom:14px}
.hands-page label{display:block;font-weight:600;margin:12px 0 4px}
.hands-page .hint{font-size:12px;color:var(--muted,#7a7a85);line-height:1.6;margin:2px 0 6px}
.hands-page input[type=number],.hands-page textarea{width:100%;box-sizing:border-box}
.hands-page textarea{min-height:96px;font-family:ui-monospace,Consolas,monospace;font-size:12.5px}
.hands-page .row{display:flex;gap:14px;flex-wrap:wrap}
.hands-page .row>div{flex:1 1 200px}
.hands-page .warn{color:#b3261e;font-size:13px;line-height:1.6;margin:4px 0 8px}
.hands-page .cardcheck{display:flex;align-items:flex-start;gap:8px;border:1px solid var(--line,#d6d6de);border-radius:10px;padding:10px 12px;background:var(--panel,#fafafd)}
.hands-page .cardcheck input{margin-top:3px}
.hands-page .cardcheck .t{font-weight:600}
.hands-page .cardcheck .hint{display:block}
.hands-page .actions{display:flex;align-items:center;gap:10px;margin-top:14px}
.hands-page .msg{font-size:13px}
.hands-page .msg.ok{color:#1b7f3b}
.hands-page .msg.err{color:#b3261e}
@media(max-width:520px){.hands-page{padding:12px}}
</style></head><body>
<div class="hands-page">
<h2>手 · 设置</h2>
<p class="lead">这个插件是高权限的：读写允许目录里的任何文件、跑本机命令。下面的字段改完点「保存」就生效（transient 开关除外，见说明）。</p>
<form id="hands-form" novalidate>
<section class="panel">
  <label for="roots">允许操作的根目录（一行一条）</label>
  <div class="warn">⚠ 这等于把那些盘交给「手」：写权限也在里面。留空 = 回落到宿主自己的工作目录；写 <code>*</code> = 不限（不推荐）。</div>
  <textarea id="roots" name="roots" placeholder="例如 D:\\我的工作区">${esc(roots)}</textarea>
  <div class="hint">每行一条路径。这里只约束本插件自己检查的路径参数；PowerShell / node 命令本身能到哪儿，不受这个列表限制。</div>
</section>
<section class="panel">
  <div class="row">
    <div>
      <label for="timeout_ms">命令超时（毫秒）</label>
      <div class="hint">单条命令，或一批命令的整批上限。范围 1000–600000。</div>
      <input type="number" id="timeout_ms" name="timeout_ms" min="1000" max="600000" value="${esc(cfg.timeout_ms)}">
    </div>
    <div>
      <label for="max_output_chars">单条输出上限（字符）</label>
      <div class="hint">超了就掐头去尾，中段留一句提示。默认 20000。</div>
      <input type="number" id="max_output_chars" name="max_output_chars" min="500" max="200000" value="${esc(cfg.max_output_chars)}">
    </div>
  </div>
</section>
<section class="panel">
  <div class="row">
    <div>
      <label for="max_batch">一批命令最多几条</label>
      <div class="hint">hands_run 的 commands 数组上限，1–500，默认 200。</div>
      <input type="number" id="max_batch" name="max_batch" min="1" max="500" value="${esc(cfg.max_batch)}">
    </div>
    <div>
      <label for="batch_output_chars">整批输出预算（字符）</label>
      <div class="hint">一批所有命令合起来回给模型的总字数，默认 60000；失败的命令优先拿，摘要行永远保留。</div>
      <input type="number" id="batch_output_chars" name="batch_output_chars" min="2000" max="400000" value="${esc(cfg.batch_output_chars)}">
    </div>
  </div>
</section>
<section class="panel">
  <label for="deny_patterns">禁止项（一行一条，命中就整批 / 整条拒绝）</label>
  <textarea id="deny_patterns" name="deny_patterns">${esc(deny)}</textarea>
  <div class="hint">大小写不敏感的子串匹配。默认拦 format / diskpart / reg delete / shutdown 之类。</div>
  <div class="row" style="margin-top:12px">
    <div>
      <label for="backup_keep_days">覆盖前副本保留天数</label>
      <div class="hint">hands_write 覆盖已有文件前会在 data/backups 留一份。默认 30。</div>
      <input type="number" id="backup_keep_days" name="backup_keep_days" min="1" max="365" value="${esc(cfg.backup_keep_days)}">
    </div>
  </div>
</section>
<section class="panel">
  <label class="cardcheck" for="transient_output">
    <input type="checkbox" id="transient_output" name="transient_output"${cfg.transient_output ? " checked" : ""}>
    <span><span class="t">命令输出只当轮可见（transient）</span>
    <span class="hint">勾上：hands_run / hands_node 的正文只在当下这一轮给模型看，长期记忆里只留一条极简回执（退出码、核验计数、耗时）。不勾：整段输出永久入档。<b>改了要 reload hands 才生效</b>——它决定工具怎么注册，不是运行期读的。${cfg.transientCapable ? "" : "（当前宿主不支持临时工具，这一项无效）"}</span></span>
  </label>
</section>
<div class="actions">
  <button type="submit" class="btn primary">保存</button>
  <span id="msg" class="msg"></span>
</div>
</form>
<script>
(function(){
  var f=document.getElementById('hands-form'), m=document.getElementById('msg');
  f.addEventListener('submit', async function(ev){
    ev.preventDefault();
    m.className='msg'; m.textContent='保存中…';
    var lines=function(id){return document.getElementById(id).value.split(/\r?\n/).map(function(s){return s.trim();}).filter(Boolean);};
    var num=function(id){var v=Number(document.getElementById(id).value); return Number.isFinite(v)?v:undefined;};
    var body={
      roots: lines('roots'),
      deny_patterns: lines('deny_patterns'),
      timeout_ms: num('timeout_ms'),
      max_output_chars: num('max_output_chars'),
      max_batch: num('max_batch'),
      batch_output_chars: num('batch_output_chars'),
      backup_keep_days: num('backup_keep_days'),
      transient_output: document.getElementById('transient_output').checked
    };
    try{
      var r=await fetch('/plugins/hands/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      var j=await r.json().catch(function(){return {};});
      if(!r.ok||!j.ok){ m.className='msg err'; m.textContent='没保存成：'+((j&&j.error)||r.status); return; }
      var c=j.config||{};
      document.getElementById('timeout_ms').value=c.timeout_ms;
      document.getElementById('max_output_chars').value=c.max_output_chars;
      document.getElementById('max_batch').value=c.max_batch;
      document.getElementById('batch_output_chars').value=c.batch_output_chars;
      document.getElementById('backup_keep_days').value=c.backup_keep_days;
      m.className='msg ok'; m.textContent=j.needsReload?'已保存。transient 开关改了，reload hands 后生效。':'已保存。'+(j.note||'');
    }catch(e){ m.className='msg err'; m.textContent='保存失败：'+e; }
  });
})();
</script>
</div></body></html>`;
}
