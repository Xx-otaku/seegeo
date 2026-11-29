import {api,el,button,bar,field,capture,message} from "./core.js";
const names={unknown:"未检查",ready:"已登录",login:"等待登录",verification:"等待人工验证"};
export async function doubao(root) {
  const {status,inUse,captureNetwork,networkProvider}=await api("/doubao");
  const badge=el("span",{class:"pill",role:"status"},names[status] || status);
  const question=el("textarea",{rows:4,placeholder:"输入一条测试问题"});
  const preview=el("div",{});
  const check=async action=>{
    const r=await api("/doubao/"+action,"POST");
    badge.textContent=names[r.status]||r.status;
  };
  root.append(el("section",{},el("h2",{},"登录状态"),bar(badge,button("打开豆包登录窗口",()=>check("login"),"primary",inUse),
    button("检查登录或验证",async()=>{await check("check");message("如有等待中的批次，可到任务页继续。");}))),
    el("section",{},el("h2",{},"公网 IP 与位置"),
      el("label",{class:"toggle"},el("input",{type:"checkbox",checked:captureNetwork,onchange:async e=>{
        const checkbox=e.target;
        checkbox.disabled=true;
        try { await api("/doubao/network","PUT",{enabled:checkbox.checked}); message("采集设置已保存"); }
        catch (error) { checkbox.checked=!checkbox.checked; message(error.message,true); }
        finally { checkbox.disabled=false; }
      }}),"自动记录公网 IP 和估算位置"),
      el("p",{class:"muted"},`开启后，采集浏览器会连接 ${networkProvider} 查询出口 IP 和国家、省份、城市。分流代理可能让豆包看到不同的出口 IP。`)),
    el("section",{},el("h2",{},"单题采集测试"),field("测试问题",question),bar(button("测试采集",async()=>{
      preview.replaceChildren(el("p",{role:"status"},"正在采集，等待豆包完成回答…"));
      try { preview.replaceChildren(capture(await api("/doubao/test","POST",{question:question.value}))); }
      catch(error) { preview.replaceChildren(); await check("check").catch(()=>{}); throw error; }
    },"primary",inUse)),preview));
}
