import {versionLink} from "./versions.js";
import {api,el,button,bar,table,empty,select,field,message,time,status} from "./core.js";
let batchFilter = "", taskFilter = "", planLibrary = "", page = 0;
const pageSize = 30;
const taskSet = new Set();
const controls = {
  draft:[["开始","start"],["取消","cancel"]], queued:[["暂停","pause"],["取消","cancel"]],
  running:[["暂停","pause"],["取消","cancel"]], paused:[["继续","resume"],["取消","cancel"]],
  waiting:[["验证完成，继续","resume"],["取消","cancel"]],
};
export async function tasks(root,refresh) {
  const query = new URLSearchParams({...(batchFilter && {batchId:batchFilter}),...(taskFilter && {status:taskFilter})});
  const [batches,all,missed,libs] = await Promise.all([
    api("/batches"),api("/tasks?"+query),api("/missed-slots"),api("/libraries"),
  ]);
  if (!libs.some(l => String(l.id)===planLibrary)) planLibrary = libs[0] ? String(libs[0].id) : "";
  const run = async (path,body) => { const r=await api(path,"POST",body); await refresh(); return r; };
  const available = new Set(all.map(t=>t.id));
  for (const id of taskSet) if (!available.has(id)) taskSet.delete(id);
  const checkboxes = [];
  const remove = async ids => {
    if (!ids.length) return message("请先选择任务",true);
    const running = all.filter(t => ids.includes(t.id) && t.status === "running").length;
    if (confirm(`删除 ${ids.length} 条任务及对应结果？其中 ${running} 条正在执行。`)) await run("/tasks/delete",{ids});
  };
  const master = el("input",{type:"checkbox","aria-label":"全选筛选范围",checked:all.length>0 && all.every(t=>taskSet.has(t.id)),disabled:!all.length,onchange:e => {
    taskSet.clear();
    if(e.target.checked) for(const t of all) taskSet.add(t.id);
    for(const checkbox of checkboxes) checkbox.checked = e.target.checked;
  }});
  master.indeterminate = taskSet.size>0 && !master.checked;
  if (page * pageSize >= all.length) page = Math.max(0,Math.ceil(all.length/pageSize)-1);
  const plan = libs.find(l => String(l.id) === planLibrary);
  const settings = el("section",{},el("h2",{},"定时计划"));
  if (plan) {
    const active = el("input",{type:"checkbox",checked:!!plan.schedule?.enabled});
    const weekdays = ["日","一","二","三","四","五","六"].map((d,i) => {
      const checkbox = el("input",{type:"checkbox",value:i,checked:plan.schedule?.weekdays.includes(i) ?? false});
      return {checkbox,label:el("label",{class:"toggle"},checkbox,"周"+d)};
    });
    const times = el("input",{type:"text",value:plan.schedule?.times.join("，") || "",placeholder:"09:00，14:00，20:00"});
    settings.append(bar(select(libs.map(l=>[l.id,l.name]),planLibrary,async v => { planLibrary=v; await refresh(); },"计划所属问题库"),
      el("label",{class:"toggle"},active,"启用定时采集")),
      bar(weekdays.map(w => w.label)),bar(field("采集时间（北京时间）",times),button("保存计划",async () => {
        await api(`/libraries/${plan.id}/schedule`,"PUT",{enabled:active.checked,weekdays:weekdays.filter(w=>w.checkbox.checked).map(w=>Number(w.checkbox.value)),times:times.value.split(/[，,\s]+/).filter(Boolean)});
        await refresh();
        message("计划已保存");
      },"primary")));
  } else settings.append(empty("创建问题库后可设置定时计划。"));
  const chosen = new Set();
  const replay = async ids => {
    if (!ids.length) return message("请选择要执行的错过时段",true);
    const result = await run("/missed-slots/replay",{ids});
    message(`已入队 ${result.batches.length} 轮${result.skipped.length ? `，${result.skipped.length} 轮无法执行` : ""}`);
  };
  root.append(
    el("section",{},bar(el("h2",{},"批次"),button("刷新",refresh),button("一键重采异常",async () => {
      const r=await run("/tasks/repair"); message(`已排队 ${r.count} 条异常任务`);
    },"primary")),
    batches.length ? table(["批次","问题库","版本 / 选题","原定","实际开始","进度","状态","操作"],batches.map(b => [
      "#"+b.id,b.library_name || "历史批次",
      b.version_id ? versionLink(b.version_id,`v${b.library_version} · ${b.selected_count}/${b.version_total} 题`,b.id) : "历史未记录",time(b.scheduled_at),time(b.actual_at),`${b.done} / ${b.total}`,status(b.control_state),
      bar((controls[b.control_state] ?? []).map(([label,action])=>button(label,async () => {
        if(action === "cancel" && !confirm("取消这轮采集？")) return;
        await run(`/batches/${b.id}/${action}`);
      },action === "start" ? "primary" : ""))),
    ])) : empty("在问题库中选择「加入任务列表」创建批次。")),
    el("section",{},el("h2",{},"采集任务"),bar(
      select([["","全部批次"],...batches.map(b=>[b.id,"#"+b.id+" "+(b.library_name||"历史批次")])],batchFilter,async v=>{batchFilter=v;page=0;taskSet.clear();await refresh()},"筛选批次"),
      select([["","全部状态"],...["pending","running","paused","succeeded","anomaly","cancelled"].map(v=>[v,v==="anomaly"?"采集异常":status(v)])],taskFilter,async v=>{taskFilter=v;page=0;taskSet.clear();await refresh()},"筛选状态"),
      el("label",{class:"toggle"},master,`全选筛选结果（${all.length}）`),button("删除所选",()=>remove([...taskSet]),"danger")),
    all.length ? table(["选","批次","问题","状态","尝试","异常","操作"],all.slice(page*pageSize,(page+1)*pageSize).map(t=>{
      const checkbox=el("input",{type:"checkbox",checked:taskSet.has(t.id),"aria-label":"选择任务 "+t.id,onchange:e=>{
        if(e.target.checked) taskSet.add(t.id); else taskSet.delete(t.id);
        master.checked=taskSet.size===all.length;
        master.indeterminate=taskSet.size>0 && !master.checked;
      }});
      checkboxes.push(checkbox);
      return [checkbox,"#"+t.batchId,t.question,status(t.status),String(t.attempts),t.error,button("删除",()=>remove([t.id]),"danger")];
    })) : empty("当前筛选没有任务。"),
    all.length>pageSize ? bar(button("上一页",async()=>{page--;await refresh();},"",page===0),`第 ${page+1} 页`,button("下一页",async()=>{page++;await refresh();},"",(page+1)*pageSize>=all.length)) : null),
    settings,
    el("section",{},bar(el("h2",{},"错过的计划"),button("执行所选",()=>replay([...chosen]),"primary",!missed.some(s=>!s.batch_id&&!s.reason))),
      missed.length ? table(["选","问题库","原定时间","状态","操作"],missed.map(s => [
        el("input",{type:"checkbox",disabled:!!s.batch_id||!!s.reason,"aria-label":`选择 ${s.library_name} ${time(s.planned_at)}`,onchange:e=>e.target.checked?chosen.add(s.id):chosen.delete(s.id)}),
        s.library_name,time(s.planned_at),s.batch_id ? `补跑批次 #${s.batch_id}` : (s.reason || "已错过"),
        button("开始执行",()=>replay([s.id]),"",!!s.batch_id||!!s.reason),
      ])) : empty("暂无错过的计划。")));
}
