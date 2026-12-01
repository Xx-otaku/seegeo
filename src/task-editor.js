import {api,el,button,bar,field,select,message} from "./core.js";

export function classification(value = "") {
  return select([["","请选择"],["核心问题","核心问题"],["非核心问题","非核心问题"]],value,()=>{},"问题集属性");
}

export function dataTypeEditor(value = "") {
  const match = value.match(/^常规监测(W\d+D[1-7])$/);
  const cycle = el("input",{value:match?.[1] ?? "W1D1",pattern:"W[1-9][0-9]*D[1-7]",maxlength:16});
  const cycleField = field("监测周期",cycle);
  const mode = select([["","请选择"],...["基线诊断","常规监测","验收测试"].map(v=>[v,v])],
    match?"常规监测":value,v=>{ cycleField.hidden=v!=="常规监测"; },"数据类型");
  cycleField.hidden = mode.value!=="常规监测";
  return {
    node:bar(field("数据类型",mode),cycleField),
    value:()=>{
      if (!mode.value) throw new Error("请选择数据类型");
      if (mode.value!=="常规监测") return mode.value;
      const input = cycle.value.trim().toUpperCase();
      if (!/^W[1-9][0-9]{0,8}D[1-7]$/.test(input)) throw new Error("请输入监测周期，例如 W1D1");
      return "常规监测"+input;
    },
  };
}

const weekdays = ["日","一","二","三","四","五","六"];
const localDateTime = date=>new Date(Date.parse(date)+8*3600000).toISOString().slice(0,16);
const lines = text=>text.split(/[，,\n]+/).map(part=>part.trim()).filter(Boolean);

export async function taskEditor({libraries,refresh,rule=null,timed=false,initialLibrary,questionIds}) {
  const config = rule?.config;
  const saveType = dataTypeEditor(config?.dataType ?? "");
  const error = el("p",{class:"warning",role:"alert",hidden:true});
  const unavailable = (config?.libraries ?? []).filter(item=>!libraries.some(l=>l.id===item.libraryId))
    .map(item=>({id:item.libraryId,name:`问题集 #${item.libraryId}（已删除）`,enabledCount:0}));
  const selected = [...libraries,...unavailable].filter(library=>!initialLibrary || library.id===initialLibrary).map(library=>{
    const preset = config?.libraries.find(item=>item.libraryId===library.id);
    const check = el("input",{type:"checkbox",checked:!!preset || library.id===initialLibrary,disabled:!!initialLibrary});
    const attribute = classification(preset?.questionSetType ?? library.questionSetType ?? "");
    const runs = el("input",{type:"number",min:1,max:1000,step:1,value:preset?.runs ?? 1});
    const count = library.id===initialLibrary && questionIds?.length ? questionIds.length : library.enabledCount;
    return {library,check,attribute,runs,count};
  });
  const preview = el("p",{role:"status"});
  const updateCount = ()=>{ preview.textContent=`预计采集 ${selected.reduce((sum,x)=>sum+(x.check.checked?x.count*(Number(x.runs.value)||0):0),0)} 条`; };
  const groups = selected.map(x=>{
    x.check.addEventListener("change",updateCount);
    x.runs.addEventListener("input",updateCount);
    return bar(el("label",{class:"toggle"},x.check,`${x.library.name}（${x.count} 题）`),
      field("问题集属性",x.attribute),field("每题次数",x.runs));
  });
  updateCount();
  const name = el("input",{value:rule?.name ?? "",maxlength:100});
  const dates = el("textarea",{rows:3,placeholder:"YYYY-MM-DD HH:mm，每行一个时间"});
  dates.value = (config?.dates ?? []).filter(date=>Date.parse(date)>Date.now()).map(localDateTime).join("\n").replaceAll("T"," ");
  const days = weekdays.map((day,value)=>{
    const check = el("input",{type:"checkbox",checked:config?.weekdays?.includes(value) ?? false});
    return {check,label:el("label",{class:"toggle"},check,"周"+day),value};
  });
  const times = el("input",{value:config?.times?.join("，") ?? "",placeholder:"09:00，15:00"});
  const total = el("input",{type:"number",min:Math.max(1,rule?.used ?? 1),step:1,value:rule?.total ?? (rule?"":1)});
  const exact = field("执行日期时间（北京时间）",dates);
  const weekly = el("div",{},bar(days.map(day=>day.label)),bar(field("执行时间（北京时间）",times),
    field(rule?.total===null?"执行总次数（留空表示持续运行）":"执行总次数",total)));
  const scheduleMode = select([["dates","指定日期时间"],["weekly","按周重复"]],config?.mode ?? "dates",showMode,"排期方式");
  function showMode(value) { exact.hidden=value!=="dates"; weekly.hidden=value!=="weekly"; }
  showMode(scheduleMode.value);
  const enabled = el("input",{type:"checkbox",checked:rule?.enabled ?? true});
  const timing = timed ? el("section",{},bar(field("规则名称",name),field("排期方式",scheduleMode),el("label",{class:"toggle"},enabled,"启用规则")),exact,weekly) : null;
  const title = timed?(rule?"编辑定时规则":"新建定时规则"):"新建手动任务";
  const dialog = el("dialog",{},el("h2",{},title),saveType.node,groups,preview,timing,error,
    bar(el("form",{method:"dialog"},el("button",{},"取消")),button("保存",async ()=>{
      error.hidden=true;
      try {
        const items = selected.filter(group=>group.check.checked).map(({library,attribute,runs})=>{
          if (!attribute.value) throw new Error(`请设置「${library.name}」的问题集属性`);
          const count = Number(runs.value);
          if (!Number.isInteger(count) || count<1 || count>1000) throw new Error("每题次数须为 1 至 1000 的整数");
          return {libraryId:library.id,questionSetType:attribute.value,runs:count,
            ...(questionIds?.length && library.id===initialLibrary ? {questionIds}: {})};
        });
        if (!items.length) throw new Error("请选择问题集");
        const setup = {dataType:saveType.value(),libraries:items};
        if (timed) {
          const mode = scheduleMode.value;
          const config = mode==="dates"
            ? {...setup,mode,dates:lines(dates.value).map(value=>value.replace(" ","T")+":00+08:00")}
            : {...setup,mode,weekdays:days.filter(day=>day.check.checked).map(day=>day.value),times:lines(times.value)};
          const payload = {name:name.value,enabled:enabled.checked,config,total:mode==="weekly" && total.value?Number(total.value):null};
          await api(rule?`/schedule-rules/${rule.id}`:"/schedule-rules",rule?"PUT":"POST",payload);
          dialog.close();
          await refresh();
          message("定时规则已保存");
        } else {
          const result = await api("/batches","POST",setup);
          dialog.close();
          await refresh();
          message(`任务 #${result.id} 已创建，等待开始`);
        }
      } catch (e) { error.textContent=e.message; error.hidden=false; }
    },"primary")));
  dialog.addEventListener("close",()=>dialog.remove(),{once:true});
  document.body.append(dialog);
  dialog.showModal();
}
