import {api,bar,button,el,field,message} from "./core.js";

const jobKey = "seegeo-analysis-job";
const downloadedKey = "seegeo-analysis-download";

export function analysisExport(scope, canExport) {
  const panel = el("section",{});
  const options = el("details",{});
  const status = el("p",{"role":"status"});
  const download = el("div",{});
  const progress = el("progress",{"aria-label":"分析导出进度",hidden:true});
  panel.append(options,status,progress,download);

  function showProgress(event) {
    progress.hidden = false;
    if (event.phase === "writing") {
      progress.removeAttribute("value");
      status.textContent = "正在生成 Excel…";
    } else {
      progress.max = event.total;
      progress.value = event.completed;
      status.textContent = `已处理 ${event.completed} / ${event.total} 条回答`;
    }
  }
  options.append(el("summary",{},"分析导出设置"));

  const brand = el("input",{type:"text",maxlength:120,required:true});
  const aliases = el("textarea",{rows:2,placeholder:"每行一个"});
  const endpoint = el("input",{type:"url",maxlength:512});
  const deepseekKey = el("input",{type:"password",autocomplete:"off"});
  const dashscopeKey = el("input",{type:"password",autocomplete:"off"});
  const configured = el("p",{});
  const runtime = el("p",{});
  let settings;
  let tracking = false;
  const submit = el("button",{class:"primary",type:"button",disabled:true},"导出分析 Excel");
  const updateSubmit = () => { submit.disabled = !canExport || !settings || tracking; };
  async function start() {
    const targetBrand = brand.value.trim();
    if (!targetBrand) {
      options.open = true;
      brand.focus();
      throw new Error("请填写目标品牌。");
    }
    if (!settings?.configured || !settings.ready) {
      options.open = true;
      throw new Error(settings?.ready ? "请先保存分析服务凭证。" : "分析环境未就绪，请运行 Setup.command。");
    }
    const job = await api("/export/analysis-jobs","POST",{
      ...scope,targetBrand,
      aliases:[...new Set(aliases.value.split(/\r?\n/).map(value=>value.trim()).filter(Boolean))],
    });
    sessionStorage.setItem(jobKey,job.id);
    showProgress(job.progress);
    download.replaceChildren();
    follow(job.id);
  }
  submit.addEventListener("click",async () => {
    submit.disabled = true;
    message("",true);
    try { await start(); }
    catch (error) { message(error.message,true); }
    finally { updateSubmit(); }
  });

  const save = button("保存凭证",async () => {
    applySettings(await api("/export/analysis-settings","PUT",{
      endpoint:endpoint.value.trim(),deepseekKey:deepseekKey.value.trim(),dashscopeKey:dashscopeKey.value.trim(),
    }), false);
    deepseekKey.value = "";
    dashscopeKey.value = "";
    message("分析服务凭证已保存");
  });
  options.append(bar(field("目标品牌",brand),field("已确认的别名",aliases)),
    el("p",{},"导出分析表时，回答正文会发送给 DeepSeek 和百炼。"),
    el("details",{},el("summary",{},"分析服务凭证"),configured,runtime,
      bar(field("DeepSeek API Key",deepseekKey),field("百炼 API Key",dashscopeKey)),
      bar(field("百炼 System One 地址",endpoint),save)));
  panel.prepend(bar(submit));

  function applySettings(value, initialize) {
    settings = value;
    updateSubmit();
    configured.textContent = value.configured ? "已配置。更新时，留空的 API Key 沿用当前值。" : "请填写并保存两个 API Key 和百炼地址。";
    runtime.textContent = value.ready ? "" : "分析环境未就绪，请运行 Setup.command。";
    endpoint.value = value.endpoint;
    if (initialize) {
      brand.value = value.targetBrand;
      aliases.value = value.aliases.join("\n");
      if (!value.configured || !value.targetBrand || !value.ready) options.open = true;
      if (!value.configured || !value.ready) runtime.closest("details").open = true;
    }
  }

  function follow(id) {
    tracking = true;
    updateSubmit();
    status.textContent = "正在检查分析任务…";
    const poll = async () => {
      if (!panel.isConnected || sessionStorage.getItem(jobKey) !== id) return;
      try {
        const job = await api("/export/analysis-jobs/" + id);
        if (!panel.isConnected || sessionStorage.getItem(jobKey) !== id) return;
        if (job.status === "running") {
          showProgress(job.progress);
          setTimeout(poll,1000);
          return;
        }
        tracking = false;
        progress.hidden = true;
        updateSubmit();
        if (job.status === "failed") {
          status.textContent = job.error;
          return;
        }
        status.textContent = "分析 Excel 已生成。";
        const link = el("a",{class:"button",href:`/api/export/analysis-jobs/${id}/file`,download:"seegeo-results-analysis.xlsx"},"重新下载分析 Excel");
        download.replaceChildren(link);
        if (sessionStorage.getItem(downloadedKey) !== id) {
          sessionStorage.setItem(downloadedKey,id);
          link.click();
        }
      } catch (error) {
        tracking = false;
        progress.hidden = true;
        updateSubmit();
        if (panel.isConnected) {
          if (error.status === 404) sessionStorage.removeItem(jobKey);
          status.textContent = error.message;
        }
      }
    };
    setTimeout(poll,100);
  }

  void api("/export/analysis-settings").then(value => applySettings(value,true)).catch(error => {
    runtime.textContent = error.message;
    options.open = true;
    runtime.closest("details").open = true;
  });
  const previous = sessionStorage.getItem(jobKey);
  if (previous) follow(previous);
  return panel;
}
