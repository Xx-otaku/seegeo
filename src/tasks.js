import {saveExportSelection} from "./export-selection.js";
import {versionLink} from "./versions.js";
import {taskEditor} from "./task-editor.js";
import {api,el,button,bar,table,empty,select,message,time,status} from "./core.js";

let selected = new Set();
let detail = "";
let filter = "";
let page = 0;
const pageSize = 30;
const controls = {
  draft:[["开始","start"],["取消","cancel"]], queued:[["暂停","pause"],["取消","cancel"]],
  running:[["暂停","pause"],["取消","cancel"]], paused:[["继续","resume"],["取消","cancel"]],
  waiting:[["继续","resume"],["取消","cancel"]],
};

export async function tasks(root,refresh) {
  const [batches,missed,libraries,rules] = await Promise.all([
    api("/batches"),api("/missed-slots"),api("/libraries"),api("/schedule-rules"),
  ]);
  const visible = batches.filter(batch=>!filter || batch.control_state===filter);
  selected = new Set([...selected].filter(id=>visible.some(batch=>batch.id===id)));
  const run = async (path,body) => {const result=await api(path,"POST",body); await refresh(); return result;};
  const remove = async ids=>{
    const found = visible.filter(batch=>ids.includes(batch.id));
    if (!found.length) return message("请先选择要删除的任务",true);
    const captures=found.reduce((count,batch)=>count+batch.total,0);
    const active=found.filter(batch=>["running","waiting"].includes(batch.control_state)).length;
    if (confirm(`删除任务 ${found.map(batch=>"#"+batch.id).join("、")}？涉及 ${captures} 条采集记录，${active} 个任务正在执行或等待验证。`))
      await run("/batches/delete",{ids});
  };
  const master=el("input",{type:"checkbox","aria-label":"全选筛选范围",disabled:!visible.length});
  const checks=new Map();
  const exportButton=button("导出所选",()=>{
    saveExportSelection(selected);
    location.hash="#data?scope=selected";
  });

  function updateChecks() {
    exportButton.disabled=!selected.size;
    master.checked=visible.length>0 && selected.size===visible.length;
    master.indeterminate=selected.size>0 && !master.checked;
    for (const [id,check] of checks) check.checked=selected.has(id);
  }
  master.addEventListener("change",()=>{ selected=new Set(master.checked?visible.map(batch=>batch.id):[]); updateChecks(); });
  const rows = visible.map(batch=>{
    const check=el("input",{type:"checkbox","aria-label":`选择任务 #${batch.id}`,onchange:e=>{
      if(e.target.checked) selected.add(batch.id); else selected.delete(batch.id);
      updateChecks();
    }});
    checks.set(batch.id,check);
    const links = batch.libraries.map(library=>el("div",{},library.name+" ",
      library.question_set_type ?? "",library.reason ? " · "+library.reason : ` · ${library.selected_count} 题 × ${library.runs} 次`,
      library.version_id ? versionLink(library.version_id,`v${library.version}`,batch.id) : null));
    return [check,"#"+batch.id,batch.data_type ?? "待补标签",links,time(batch.scheduled_at),
      `${batch.done} / ${batch.total}`,status(batch.control_state),bar(
        button("详情",async()=>{detail=String(batch.id);page=0;await refresh();},"text-button"),
        batch.exportable ? el("a",{class:"button",href:`#data?task=${batch.id}`},"导出") : null,
        batch.control_state === "waiting" ? button("打开豆包登录或验证窗口",()=>run("/doubao/login")) : null,
        (controls[batch.control_state] ?? []).map(([label,action])=>button(label,async()=>{
          if(action==="cancel" && !confirm("取消该任务？")) return;
          await run(`/batches/${batch.id}/${action}`);
        },action==="start"?"primary":"")),
        button("删除",()=>remove([batch.id]),"danger"))];
  });
  updateChecks();

  const detailBatch=batches.find(batch=>String(batch.id)===detail);
  const captures=detailBatch ? await api("/tasks?batchId="+detail) : [];
  const configEditor = rule=>taskEditor({libraries,refresh,rule,timed:true});
  const pending = new Set();
  const replay = async ids=>{
    if (!ids.length) return message("请先选择错过的时段",true);
    const result = await run("/missed-slots/replay",{ids});
    message(`已处理 ${result.batches.length} 个时段${result.skipped.length?`，${result.skipped.length} 个无法执行`:""}`);
  };

  root.append(
    el("section",{},bar(el("h2",{},"执行任务"),button("新建手动任务",()=>taskEditor({libraries,refresh}),"primary",!libraries.length),
      button("刷新",refresh),button("一键重采异常",async()=>{
        const result=await run("/tasks/repair"); message(`已排队 ${result.count} 条采集记录`);
      })),
      bar(select([["","全部状态"],...["draft","queued","running","paused","waiting","completed","not_run","cancelled"].map(v=>[v,status(v)])],
        filter,async value=>{filter=value;await refresh();},"筛选任务状态"),
      el("label",{class:"toggle"},master,`全选筛选结果（${visible.length}）`),exportButton,button("删除所选",()=>remove([...selected]),"danger")),
      rows.length?table(["选","任务编号","数据类型","问题集","原定时间","进度","状态","操作"],rows):empty("当前范围没有任务。")),
    detailBatch ? el("section",{},bar(el("h2",{},`任务 #${detail} 采集记录`),button("关闭详情",async()=>{detail="";await refresh();})),
      captures.length ? table(["问题集","问题","第几次","状态","尝试","异常"],captures.slice(page*pageSize,(page+1)*pageSize).map(r=>[
        r.library,r.question,r.runNumber,status(r.status),r.attempts,r.error,
      ])) : empty("该任务没有采集记录。"),
      captures.length>pageSize ? bar(button("上一页",async()=>{page--;await refresh();},"",page===0),
        `第 ${page+1} 页`,button("下一页",async()=>{page++;await refresh();},"",(page+1)*pageSize>=captures.length)) : null) : null,
    el("section",{},bar(el("h2",{},"定时规则"),button("新建定时规则",()=>configEditor(null),"primary",!libraries.length)),
      rules.length ? table(["规则","问题集","排期","下次执行","已计入 / 总次数","状态","操作"],rules.map(rule=>[
        rule.name,rule.config.libraries.map(item=>`${libraries.find(l=>l.id===item.libraryId)?.name ?? "已删除问题集"}（每题 ${item.runs} 次）`).join("、"),
        rule.config.mode==="weekly" ? `周${rule.config.weekdays.map(day=>["日","一","二","三","四","五","六"][day]).join("、")} ${rule.config.times.join("、")}`
          : rule.config.dates.map(time).join("、"),
        time(rule.next),`${rule.used} / ${rule.total ?? "持续"}`,
        rule.missing ? "待补配置" : !rule.enabled ? "已暂停" : rule.next ? "已启用" : "无剩余时段",
        bar(button("编辑",()=>configEditor(rule)),button(rule.enabled?"暂停":"启用",async()=>{
          await api(`/schedule-rules/${rule.id}`,"PATCH",{enabled:!rule.enabled});await refresh();
        }),button("删除",async()=>{
          if (confirm(`删除定时规则「${rule.name}」？已有任务保留。`)) {
            await api(`/schedule-rules/${rule.id}`,"DELETE");await refresh();
          }
        },"danger")),
      ])) : empty("还没有定时规则。")),
    el("section",{},bar(el("h2",{},"错过或未执行的时段"),button("执行所选",()=>replay([...pending]),"primary",!missed.some(slot=>slot.canReplay))),
      missed.length?table(["选","规则","原定时间","状态","操作"],missed.map(slot=>[
        el("input",{type:"checkbox",disabled:!slot.canReplay,"aria-label":`选择 ${slot.library_name} ${time(slot.planned_at)}`,
          onchange:e=>e.target.checked?pending.add(slot.id):pending.delete(slot.id)}),
        slot.library_name,time(slot.planned_at),slot.batch_id ? `#${slot.batch_id} · ${slot.reason ?? "已补跑"}` : slot.reason || "待补配置",
        button("开始执行",()=>replay([slot.id]),"",!slot.canReplay),
      ])):empty("暂无相关时段。")));
}
