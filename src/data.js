import {analysisExport} from "./analysis-export.js";
import {api,button,bar,table,empty,select,capture,el,time,status,field,message,downloadSelection} from "./core.js";
import {classification,dataTypeEditor} from "./task-editor.js";

import {exportSelection,saveExportSelection} from "./export-selection.js";

let selected;
const missingLabels = task=>!task.data_type || task.libraries.some(library=>!library.question_set_type);

export async function data(root,refresh) {
  const batches=await api("/results/batches");
  const params=new URLSearchParams(location.hash.split("?")[1]);
  const multiple=params.get("scope")==="selected";
  const task=params.get("task");
  const batch=multiple ? "selected" : params.get("scope")==="all" ? "" :
    batches.some(b=>String(b.id)===task) ? task : String(batches[0]?.id ?? "");
  const query=batch && !multiple ? "?batchId="+batch : "";
  const chosen=multiple ? exportSelection() : [];
  const preview=multiple && chosen.length ? await api("/results/selection","POST",{ids:chosen}) : null;
  const records=multiple ? preview?.records ?? [] : await api("/results"+query);
  const details=el("div",{class:"details","aria-live":"polite"});
  const show=async id=>{selected=id;details.replaceChildren(capture(await api("/results/"+id)));};
  const missing=multiple ? preview?.missing ?? [] : batches.filter(task=>(!batch || String(task.id)===batch) && missingLabels(task));
  const unavailable=preview?.unavailableIds ?? [];
  const download=(format,label,style)=>multiple
    ? button(label,()=>downloadSelection(format,chosen),style)
    : el("a",{class:"button "+style,href:`/api/export/results.${format}${query}`},label);
  root.append(bar(select([["","全部任务"],["selected","多选任务"],...batches.map(b=>[b.id,`#${b.id} ${b.library_name || "历史任务"}`])],
    batch,async value=>{
      selected=undefined;
      const hash=value==="selected" ? "#data?scope=selected" : value ? "#data?task="+value : "#data?scope=all";
      history.replaceState(null,"",hash);
      await refresh();
    },"导出范围"),
    records.length && !missing.length && !unavailable.length ? [download("json","导出 JSON","primary"),download("xlsx","导出 Excel","")] : null,
    button("刷新",refresh)));
  if (multiple) root.append(selectionPanel(batches,chosen,unavailable,records.length,refresh));
  root.append(analysisExport(multiple ? {ids:chosen} : batch ? {batchId:Number(batch)} : {},
    records.length > 0 && !missing.length && !unavailable.length));
  if (missing.length) root.append(el("section",{},el("h2",{},"补齐后可以导出"),
    missing.map(task=>exportLabels(task,refresh))));
  root.append(records.length ? table(["任务编号","问题集","问题","第几次","状态","采集结束"],records.map(r=>[
    "#"+r.batchId,r.library,button(r.question,()=>show(r.taskId),"text-button"),r.runNumber,status(r.status),time(r.finishedAt),
  ])) : empty("这个范围还没有采集记录。"),details);
  if(records.some(r=>r.taskId===selected)) await show(selected);
}

function selectionPanel(batches,chosen,unavailable,count,refresh) {
  const change=async (id,checked)=>{
    const ids=new Set(exportSelection());
    if (checked) ids.add(id); else ids.delete(id);
    saveExportSelection(ids);
    await refresh();
  };
  const known=new Set(batches.map(batch=>batch.id));
  const entries=[...batches,...chosen.filter(id=>!known.has(id)).map(id=>({id}))];
  const summary=chosen.length
    ? `已选 ${chosen.slice().sort((a,b)=>b-a).map(id=>"#"+id).join("、")} · 可导出 ${count} 条记录`
    : "请选择要导出的任务";
  return el("section",{},el("p",{role:"status"},summary),
    unavailable.length ? el("p",{class:"warning"},`任务 ${unavailable.map(id=>"#"+id).join("、")} 已删除或没有可导出的记录，请调整选择。`) : null,
    el("details",{open:true},el("summary",{},"选择任务"),bar(entries.map(batch=>
      el("label",{class:"toggle"},el("input",{type:"checkbox",checked:chosen.includes(batch.id),
        onchange:event=>change(batch.id,event.target.checked)}),`#${batch.id} ${batch.library_name ?? "无可导出记录"}`)))));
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
