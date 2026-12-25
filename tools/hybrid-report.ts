// Run the staged application with the same native renderer used by the game.
// Only --analyze launches it. No instrumentation is injected into game code.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coverageColors, type Coverage, type HybridReport } from "../packages/three/src/hybrid/materials/diagnostics.ts";

import type { Timeline } from "../webgpu/entry/timeline.ts";

const labels = {
  full: "已覆盖", partial: "部分近似", raster: "仅光栅", risk: "需检查", overlay: "独立合成",
};
const order: Coverage[] = ["risk", "partial", "raster", "overlay", "full"];
const escapeHtml = (text: unknown) => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

export function buildReport(frame: number, views: HybridReport[], timeline?: Timeline) {
  const counts = { full: 0, partial: 0, raster: 0, risk: 0, overlay: 0 };
  for (const view of views) for (const row of view.draws) counts[row.coverage]++;
  return { version: 1, frame, counts, views, ...(timeline ? { timeline } : {}) };
}

export function reportHTML(report: ReturnType<typeof buildReport>, image: string) {
  const { counts, views, frame, timeline } = report;
  const h = escapeHtml;
  const badges = order.map(k => `<button data-filter="${k}" style="--key:${coverageColors[k]}">${labels[k]} <b>${counts[k]}</b></button>`);
  const peak = timeline?.frames.reduce((worst, f) => f.counts.risk > worst.counts.risk ? f : worst);
  const gone = timeline?.findings.filter(f => f.last < frame).length;
  const history = timeline?.findings.map(f => ({
    d: f.draw, scope: f.last < frame ? "past" : "active",
    view: `${h(f.scene)} / ${h(f.camera)}<br>首见 ${f.first} · 末见 ${f.last} · 共 ${f.frames} 帧`,
  })) ?? [];
  const rows = views.flatMap((v, i) => v.draws.map(d => ({ d, scope: "last", view: "视图 " + (i+1) })))
    .concat(history)
    .sort((a, b) => order.indexOf(a.d.coverage) - order.indexOf(b.d.coverage));
  const table = rows.map(({view, scope, d}) => {
    const issues = d.issues.map(issue => `<p><code>${h(issue.slot ?? issue.reason)}</code>
      ${issue.slot ? h(issue.reason) : ""} ${h(issue.needs?.join(", ") ?? "")}<br>${h(issue.action)}</p>`).join("");
    return `<tr data-scope="${scope}" ${scope === "last" ? "" : "hidden"} data-kind="${h(d.coverage)}"><td style="color:${coverageColors[d.coverage]}">${labels[d.coverage]}</td>
      <td>${h(d.object)} <small>#${h(d.objectId)} · ${h(d.instances)} 实例</small><br><small>${h(d.path)}</small>
      <br><small>${view}${d.group === null ? "" : " · 组 " + h(d.group) + " · 材质槽 " + h(d.materialIndex ?? "–")} · [${h(d.start)}, ${h(d.start+d.count)})</small></td>
      <td>${h(d.material)} <small>#${h(d.materialId)}</small><br><small>${h(d.materialType)} · ${h(d.role)}</small>
      ${d.hitModel ? "<br><small>二次命中模型 " + h(d.hitModel) + "</small>" : ""}
      ${d.alphaTest ? "<br>alphaTest " + h(d.alphaTest) : ""}
      ${d.compiled.length ? "<br><small>已编译 " + h(d.compiled.join(", ")) + "</small>" : ""}</td>
      <td>${issues || "当前配置未发现已知限制"}
      ${d.packedTextures?.length ? "<br><small>共享纹理数组，分辨率可能变化　" + h(d.packedTextures.join(", ")) + "</small>" : ""}</td></tr>`;
  }).join("");
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>ThreeRT · 材质兼容性</title><style>
*{box-sizing:border-box}body{background:#0c1119;color:#eaf0f7;margin:0 auto;max-width:1380px;padding:3vw 4vw 7vw;font:15px/1.62 system-ui,sans-serif}
h1{font-size:clamp(26px,3vw,40px);margin:.25em 0;font-weight:600}header{display:flex;gap:3vw;align-items:center;margin-bottom:24px}
header div{flex:1}img{display:block;width:54%;height:auto;border-radius:10px}small,header p,footer{color:#a8b5c7}small{font-size:13px}
em{color:#71e2cf;font-style:normal;font-size:13px;letter-spacing:2px}p{margin:6px 0 12px}
nav{display:flex;gap:8px;flex-wrap:wrap;margin:16px 0}button,input,select{background:#192331;color:#e8f1fc;border:1px solid #314053;border-radius:8px;padding:9px 13px;font:inherit}
button{cursor:pointer;border-bottom:3px solid var(--key,#bccfe8)}button.active{background:#304055}
input{min-width:12em;flex:1}section{overflow:auto;max-height:75vh}thead th{position:sticky;top:0;background:#151f2f}table{width:100%;text-align:left;border-collapse:collapse;min-width:740px}
td,th{border-bottom:1px solid #253144;padding:12px 10px;vertical-align:top;overflow-wrap:anywhere}th{color:#a6b6ca}
td:first-child{white-space:nowrap}td:nth-child(2){width:29%}td:nth-child(3){width:24%}code{color:#ffe39e}footer{margin-top:18px}
@media(max-width:820px){header{display:block}img{width:100%;margin-top:18px}button{padding:6px 8px}}
</style><header><div><em>THREERT / HYBRID</em><h1>材质兼容性</h1>
第 ${frame} 帧 · ${views.length} 个主视图 · ${rows.length-history.length} 条绘制记录
${views.map((v,i) => `<p>${i+1}　${h(v.scene)} / ${h(v.camera)}<br>${v.active ? "硬件光追已启用" : "光栅回退 " + h(v.rasterReason)} · ${h(v.objects)} 个对象 · ${h(v.materials)} 个材质<br>${h(v.stats.triangles.toLocaleString("zh-CN"))} 个光追三角形 · ${h(v.stats.sampledTextures)} 张采样贴图<br>${h(v.stats.cubeTextures)} 张立方体贴图 · ${h(v.stats.packedTextures)} 个缩小纹理槽 · ${h(v.stats.decalGroups)} 组贴花</p>`).join("")}
<p>颜色表示当前视图中的兼容程度。独立合成层和后处理可能改变预览颜色。筛选下表可定位具体节点与原因。</p></div>
<img alt="兼容性着色预览" src="data:image/png;base64,${image}"></header>
${timeline && peak ? `<p>已采样 ${timeline.frames.length} / ${frame} 帧。需检查的绘制最多有 ${peak.counts.risk} 条，首次出现在第 ${peak.frame} 帧。${timeline.frames.filter(x=>x.fallbacks).length} 帧发生视图回退。</p>
<p><small>全程记录按对象、视图、材质组和问题去重。实例数与绘制区间取首次出现时的值，出现帧数可以不连续。上图展示末帧。</small></p>` : ""}
<nav>${timeline ? `<select aria-label="采样范围"><option value="last">末帧全部绘制</option><option value="history">全程兼容性提示（${history.length}）</option><option value="past">末帧已消失（${gone}）</option></select>` : ""}<button data-filter="" class="active">全部 <b>${rows.length-history.length}</b></button>${badges.join("")}
<input type="search" placeholder="搜索对象、材质、属性或节点" aria-label="搜索绘制记录"></nav>
<p><small role="status" aria-live="polite">显示 ${rows.length-history.length} 条记录</small></p><section><table><thead><tr><th>状态</th><th>场景对象</th><th>材质</th><th>原因和处理建议</th></tr></thead><tbody>${table}</tbody></table></section>
<footer>仅统计采样帧，含可能在屏幕外投影或被反射的对象。已覆盖表示本配置下未发现已知缺失，不保证与主视图逐像素等价。绘制区间采用左闭右开，组编号从零开始。</footer>
<script>
const buttons=document.querySelectorAll("button"),query=document.querySelector("input"),rows=[...document.querySelectorAll("tbody tr")];
const range=document.querySelector("select");
let kind="";
const index=rows.map(row=>row.textContent.toLowerCase());
function filter(){
  const text=query.value.toLowerCase().trim();
  let selected=0;
  const counts={},scope=range?.value||"last";
  rows.forEach((row,i)=>{
    const included = scope==="history"?row.dataset.scope!=="last":row.dataset.scope===scope;
    if(included){counts[""]=(counts[""]||0)+1;counts[row.dataset.kind]=(counts[row.dataset.kind]||0)+1}
    row.hidden=!included||!!(kind&&kind!==row.dataset.kind)||!index[i].includes(text);
    if(!row.hidden)selected++;
  });
  for(const button of buttons)button.querySelector("b").textContent=counts[button.dataset.filter]||0;
  document.querySelector('[role="status"]').textContent="显示 "+selected+" 条记录";
  document.querySelector("section").scrollTop=0;
}
for(const b of buttons)b.onclick=()=>{kind=b.dataset.filter;for(const item of buttons)item.classList.toggle("active",b===item);filter()};
query.oninput=filter;
if(range)range.onchange=filter;
</script></html>`;
}

export function analyzeHybrid(out: string, frame: number, all = false) {
  const exe = join(out, process.platform === "win32" ? "threert-hybrid.exe" : "threert-hybrid");
  if (!existsSync(exe)) throw new Error("--analyze needs a built host. Run again without --js-only.");
  const shot = join(out, "coverage.png");
  const result = spawnSync(exe, ["--mode","hybrid","--analyze",...(all ? ["--analyze-all"] : []),"--frames",String(frame),"--shot",shot,
    "--size","1280x720","--timeout",String(Math.max(90, frame / 4))], {
    cwd: out, encoding: "utf8", windowsHide: true, maxBuffer: 128 * 1024 * 1024,
    timeout: Math.max(120_000, frame * 300),
  });
  if (result.error) throw result.error;
  const log = result.stderr + result.stdout;
  const views: HybridReport[] = [];
  for (const match of log.matchAll(/^\[log\] threeRT-coverage (\{[^\r\n]+\})/gm)) {
    const view = JSON.parse(match[1]);
    if (view.version === 1 && Array.isArray(view.draws)) views.push(view);
  }
  if (result.status !== 0 || !views.length || !existsSync(shot)) {
    throw new Error("No complete coverage capture. Check the host, selected frame and main view.\n" + log.slice(-1700));
  }
  if (/\[error\]|uncaptured validation error|device lost/i.test(log)) {
    throw new Error("Errors during coverage capture\n" + log.match(/.*(?:\[error\]|uncaptured validation error|device lost).*/ig)?.slice(0,3).join("\n"));
  }
  let timeline: Timeline | undefined;
  if (all) {
    for (const match of log.matchAll(/^\[log\] threeRT-timeline (\{[^\r\n]+\})/gm)) {
      timeline = JSON.parse(match[1]);
    }
    if (timeline?.frames.at(-1)?.frame !== frame) {
      throw new Error("Missing timeline. Rebuild the native hybrid host without --js-only.");
    }
    console.log("[analyze] 采样",timeline.frames.length,"帧，兼容性提示",timeline.findings.length,"条，末帧已消失",timeline.findings.filter(f=>f.last<frame).length,"条");
  }
  const report = buildReport(frame, views, timeline);
  const html = join(out, "compatibility.html");
  writeFileSync(join(out, "compatibility.json"), JSON.stringify(report, null, 2));
  writeFileSync(html, reportHTML(report, readFileSync(shot).toString("base64")));
  console.log("[analyze] 第 " + frame + " 帧　" + order.map(k => labels[k] + " " + report.counts[k]).join("　"));
  for (const v of views) if (v.rasterReason) console.warn("[analyze] 视图回退 " + v.rasterReason);
  const issues = new Map<string, number>();
  for (const v of views) for (const d of v.draws) for (const note of d.issues) {
    const key = [note.slot, note.reason].filter(Boolean).join(" / ");
    issues.set(key, (issues.get(key) ?? 0) + 1);
  }
  for (const [k, count] of [...issues].sort((a,b) => b[1]-a[1]).slice(0, 12)) console.log("[analyze]", k, "×", count);
  console.log("[analyze]", html);
}
