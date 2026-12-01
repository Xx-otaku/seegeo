import {taskEditor} from "./task-editor.js";
import {versionLink} from "./versions.js";
import {api,el,button,bar,table,empty,select,message,time,field} from "./core.js";
let libraryId = "";
async function askName(title, initial = "", isQuestion = false) {
  const input = el(isQuestion ? "textarea" : "input",{required:true,maxlength:isQuestion ? 20000 : 100,value:initial});
  input.value = initial;
  const dialog = el("dialog",{},el("form",{method:"dialog"},el("h2",{},title),
    el("label",{class:"field"},isQuestion ? "问题原文" : "名称",input),bar(el("button",{value:"cancel",formnovalidate:true},"取消"),el("button",{value:"save",class:"primary"},"保存"))));
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener("close",() => {
      const result = dialog.returnValue === "save" ? input.value.trim() : "";
      dialog.remove();
      resolve(result);
    },{once:true});
    dialog.showModal();
  });
}

export async function libraries(root, refresh) {
  const all = await api("/libraries");
  if (!all.some(x => String(x.id) === libraryId)) libraryId = all[0] ? String(all[0].id) : "";
  const add = button("新建问题库",async () => {
    const name = await askName("新建问题库");
    if (!name) return;
    libraryId = String((await api("/libraries","POST",{name})).id);
    await refresh();
  },all.length ? "" : "primary");
  if (!libraryId) { root.append(bar(add),empty("创建一个问题库后即可导入问题。")); return; }
  const library = all.find(x => String(x.id) === libraryId);
  const path = "/libraries/" + library.id;
  const [rows,versions] = await Promise.all([api(path + "/questions"),api(path + "/versions")]);
  const history = el("details",{},el("summary",{},versions.length ? `问题集版本（最近使用 v${versions[0].version}）` : "问题集版本"),
    versions.length ? table(["版本","题数","生成时间"],versions.map(v=>[versionLink(v.id,`v${v.version}`),v.total,time(v.createdAt)]))
      : empty("创建首个批次时生成 v1。"));
  const selected = new Set();
  const input = el("textarea",{rows:4,placeholder:"每行输入一个问题","aria-label":"导入问题"});
  const mutate = async (url, method, body) => { await api(url,method,body); await refresh(); };
  const attribute = select([["","未设置"],["核心问题","核心问题"],["非核心问题","非核心问题"]],
    library.questionSetType ?? "",()=>{},"默认问题集属性");
  const queue = button("加入任务列表",()=>taskEditor({libraries:all,refresh,initialLibrary:library.id,questionIds:[...selected]}),
    "primary",!rows.some(q => q.enabled));
  root.append(bar(select(all.map(l => [l.id,l.name]),libraryId,async value => { libraryId=value; await refresh(); },"问题库"),add,
    button("重命名",async () => { const name=await askName("重命名问题库",library.name); if(name) await mutate(path,"PATCH",{name}); }),
    button("清空当前库",async () => { if(confirm(`清空「${library.name}」的 ${rows.length} 条问题？`)) await mutate(path+"/questions","DELETE"); },"danger",!rows.length),
    button("删除当前库",async () => { if(confirm(`删除「${library.name}」及其 ${rows.length} 条问题？`)) await mutate(path,"DELETE"); },"danger")),
    bar(field("默认问题集属性",attribute),button("保存属性",async ()=>{
      await mutate(path+"/question-set-type","PUT",{questionSetType:attribute.value || null});
      message("问题集属性已保存，创建新批次时采用");
    })),
    history,
    el("section",{},el("h2",{},"导入问题"),input,bar(button("导入",async () => {
      const r=await api(path+"/questions","POST",{text:input.value});
      await refresh();
      message(`已导入 ${r.added} 条，跳过 ${r.skipped} 条重复问题`);
    }))),
    el("section",{},bar(el("h2",{},"库内问题"),queue,el("small",{},"勾选个别题目可只加入所选题目")),
      rows.length ? table(["选择","问题","状态","操作"],rows.map((q,index) => {
        const url = path + "/questions/" + q.id;
        return [el("input",{type:"checkbox",disabled:!q.enabled,"aria-label":"选择 "+q.text,onchange:e => e.target.checked ? selected.add(q.id) : selected.delete(q.id)}),
          q.text,q.enabled ? "启用" : "停用",bar(button("编辑",async () => {
            const text = await askName("编辑问题",q.text,true);
            if(text) await mutate(url,"PATCH",{text});
          }),button(q.enabled?"停用":"启用",() => mutate(url,"PATCH",{enabled:!q.enabled})),
          button("上移",()=>mutate(url+"/move","POST",{direction:-1}),"",index===0),
          button("下移",()=>mutate(url+"/move","POST",{direction:1}),"",index===rows.length-1),
          button("删除",async () => { if(confirm("删除这条问题？")) await mutate(url,"DELETE"); },"danger"))];
      })) : empty("当前库还没有问题。")));
}
