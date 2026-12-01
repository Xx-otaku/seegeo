import {analysisExport} from "./analysis-export.js";
import {api,button,bar,table,empty,select,capture,el,time,status,field,message} from "./core.js";
import {classification,dataTypeEditor} from "./task-editor.js";

let batch, selected, routeTask;
const missingLabels = task=>!task.data_type || task.libraries.some(library=>!library.question_set_type);

export async function data(root,refresh) {
  const batches=await api("/results/batches");
  const task=new URLSearchParams(location.hash.split("?")[1]).get("task");
  if (task!==routeTask && task) {batch=task;selected=undefined;}
  routeTask=task;
  if(batch===undefined || (batch && !batches.some(b=>String(b.id)===batch))) batch=batches[0] ? String(batches[0].id) : "";
  const query=batch ? "?batchId="+batch : "";
  const records=await api("/results"+query);
  const details=el("div",{class:"details","aria-live":"polite"});
  const show=async id=>{selected=id;details.replaceChildren(capture(await api("/results/"+id)));};
  const scope=batches.filter(task=>!batch || String(task.id)===batch);
  const missing=scope.filter(missingLabels);
  const download=(format,label,style)=>el("a",{class:"button "+style,href:`/api/export/results.${format}${query}`},label);
  root.append(bar(select([["","全部任务"],...batches.map(b=>[b.id,`#${b.id} ${b.library_name || "历史任务"}`])],
    batch,async value=>{
      batch=value;
      selected=undefined;
      routeTask=value || null;
      history.replaceState(null,"",value ? "#data?task="+value : "#data");
      await refresh();
    },"导出范围"),
    records.length && !missing.length ? [download("json","导出 JSON","primary"),download("xlsx","导出 Excel","")] : null,
    button("刷新",refresh)));
  root.append(analysisExport(batch, records.length > 0 && !missing.length));
  if (missing.length) root.append(el("section",{},el("h2",{},"补齐后可以导出"),
    missing.map(task=>exportLabels(task,refresh))));
  root.append(records.length ? table(["任务编号","问题集","问题","第几次","状态","采集结束"],records.map(r=>[
    "#"+r.batchId,r.library,button(r.question,()=>show(r.taskId),"text-button"),r.runNumber,status(r.status),time(r.finishedAt),
  ])) : empty("这个范围还没有采集记录。"),details);
  if(records.some(r=>r.taskId===selected)) await show(selected);
}

function exportLabels(task,refresh) {
  const type = dataTypeEditor(task.data_type ?? "");
  const libraries = task.libraries.map(library=>({library,input:classification(library.question_set_type ?? "")}));
  return el("section",{},el("h3",{},`任务 #${task.id} ${task.library_name ?? ""}`),type.node,
    bar(libraries.map(({library,input})=>field(library.name,input)),
      button("保存导出标签",async()=>{
        if (libraries.some(({input})=>!input.value)) throw new Error("请选择各问题集的属性");
        await api(`/batches/${task.id}/export-labels`,"PUT",{
          dataType:type.value(),libraries:libraries.map(({library,input})=>({id:library.id,questionSetType:input.value})),
        });
        await refresh();
        message("导出标签已保存");
      })));
}
