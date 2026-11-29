import {api,button,bar,table,empty,select,capture,el,time,status} from "./core.js";
let batch, selected;
export async function data(root,refresh) {
  const batches=await api("/results/batches");
  if(batch===undefined || (batch && !batches.some(b=>String(b.id)===batch))) batch=batches[0] ? String(batches[0].id) : "";
  const query=batch ? "?batchId="+batch : "";
  const records=await api("/results"+query);
  const details=el("div",{class:"details","aria-live":"polite"});
  const show=async id => { selected=id; details.replaceChildren(capture(await api("/results/"+id))); };
  root.append(bar(select([["","全部批次"],...batches.map(b=>[b.id,`#${b.id} ${b.library_name || "历史批次"}`])],batch,async v=>{batch=v;selected=undefined;await refresh()},"导出范围"),
    records.length ? el("a",{class:"button primary",href:"/api/export/results.json"+query},"导出 JSON") : null,
    records.length ? el("a",{class:"button",href:"/api/export/results.xlsx"+query},"导出 Excel") : null,
    button("刷新",refresh)),
    records.length ? table(["批次","问题库","问题","状态","采集结束"],records.map(r=>[
      "#"+r.batchId,r.library,button(r.question,()=>show(r.taskId),"text-button"),status(r.status),time(r.finishedAt),
    ])) : empty("这个范围还没有采集记录。"),details);
  if(records.some(r=>r.taskId===selected)) await show(selected);
}
