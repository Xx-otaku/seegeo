import {api,button,bar,table,empty,select,capture,el,time,status} from "./core.js";
let batch, selected, includeIp = false;
export async function data(root,refresh) {
  const batches=await api("/results/batches");
  if(batch===undefined || (batch && !batches.some(b=>String(b.id)===batch))) batch=batches[0] ? String(batches[0].id) : "";
  const query=batch ? "?batchId="+batch : "";
  const records=await api("/results"+query);
  const details=el("div",{class:"details","aria-live":"polite"});
  const show=async id => { selected=id; details.replaceChildren(capture(await api("/results/"+id))); };
  const download = (label,style) => el("a",{class:"button "+style,href:""},label);
  const json = download("导出 JSON","primary");
  const excel = download("导出 Excel","");
  function updateLinks() {
    const params = new URLSearchParams(query);
    if (includeIp) params.set("includeIp","1");
    json.href = "/api/export/results.json?" + params;
    excel.href = "/api/export/results.xlsx?" + params;
  }
  updateLinks();
  const ipOption = el("label",{class:"toggle"},el("input",{type:"checkbox",checked:includeIp,onchange:e=>{
    includeIp = e.target.checked;
    updateLinks();
  }}),"包含完整 IP 地址");
  root.append(bar(select([["","全部批次"],...batches.map(b=>[b.id,`#${b.id} ${b.library_name || "历史批次"}`])],batch,async v=>{batch=v;selected=undefined;await refresh()},"导出范围"),
    records.length ? [json,excel,ipOption] : null,
    button("刷新",refresh)),
    records.length ? table(["批次","问题库","问题","状态","采集结束"],records.map(r=>[
      "#"+r.batchId,r.library,button(r.question,()=>show(r.taskId),"text-button"),status(r.status),time(r.finishedAt),
    ])) : empty("这个范围还没有采集记录。"),details);
  if(records.some(r=>r.taskId===selected)) await show(selected);
}
