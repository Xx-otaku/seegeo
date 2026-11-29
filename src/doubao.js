import {api,el,button,bar,field,capture,message} from "./core.js";
const names={unknown:"未检查",ready:"已登录",login:"等待登录",verification:"等待人工验证"};
export async function doubao(root) {
  const {status,inUse}=await api("/doubao");
  const badge=el("span",{class:"pill",role:"status"},names[status] || status);
  const question=el("textarea",{rows:4,placeholder:"输入一条测试问题"});
  const preview=el("div",{});
  const check=async action=>{
    const r=await api("/doubao/"+action,"POST");
    badge.textContent=names[r.status]||r.status;
  };
  root.append(el("section",{},el("h2",{},"登录状态"),bar(badge,button("打开豆包登录窗口",()=>check("login"),"primary",inUse),
    button("检查登录或验证",async()=>{await check("check");message("如有等待中的批次，可到任务页继续。");}))),
    el("section",{},el("h2",{},"单题采集测试"),field("测试问题",question),bar(button("测试采集",async()=>{
      preview.replaceChildren(el("p",{role:"status"},"正在采集，等待豆包完成回答…"));
      try { preview.replaceChildren(capture(await api("/doubao/test","POST",{question:question.value}))); }
      catch(error) { preview.replaceChildren(); await check("check").catch(()=>{}); throw error; }
    },"primary",inUse)),preview));
}
