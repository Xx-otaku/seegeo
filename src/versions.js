import {api,button,el,table,time} from "./core.js";

export function versionLink(id,label,batchId) {
  return button(label,async () => {
    const version=await api("/library-versions/"+id+(batchId ? "?batchId="+batchId : ""));
    const selected=version.selectedQuestionIds && new Set(version.selectedQuestionIds);
    const previous=new Map((version.previous ?? []).map((q,index)=>[q.id,{...q,index}]));
    const current=new Set(version.questions.map(q=>q.id));
    const rows=version.questions.map((q,index)=>{
      const old=previous.get(q.id);
      const changes=version.previous ? (old ? [
        q.text!==old.text && "改写",q.enabled!==old.enabled && (q.enabled ? "启用" : "停用"),index!==old.index && "顺序变化",
      ].filter(Boolean) : ["新增"]) : [];
      return [index+1,q.text,q.enabled ? "启用" : "停用",changes.join("、"),...(selected ? [selected.has(q.id) ? "是" : "—"] : [])];
    });
    for (const old of previous.values()) if (!current.has(old.id)) rows.push(["—",old.text,"—","删除",...(selected ? ["—"] : [])]);
    const dialog=el("dialog",{},el("h2",{},`问题集 v${version.version}`),el("p",{class:"muted"},time(version.createdAt)),
      el("form",{method:"dialog"},el("button",{},"关闭")),table(["顺序","问题","状态","与上一版相比",...(selected ? ["本批选中"] : [])],rows));
    dialog.addEventListener("close",()=>dialog.remove(),{once:true});
    document.body.append(dialog);
    dialog.showModal();
  },"text-button");
}
