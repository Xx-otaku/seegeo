let token;
async function apiResponse(path, method = "GET", body) {
  if (method !== "GET" && !token) token = (await api("/state")).token;
  const response = await fetch("/api" + path, {
    method,
    headers: { ...(token && { "X-Seegeo-Token": token }), ...(body !== undefined && { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    if (response.status === 403) token = undefined;
    throw Object.assign(new Error(data.error || "操作未完成"),{status:response.status});
  }
  return response;
}

export async function api(path, method = "GET", body) {
  return (await apiResponse(path,method,body)).json();
}

export async function downloadSelection(format, ids) {
  const response = await apiResponse(`/export/results.${format}`,"POST",{ids});
  const url = URL.createObjectURL(await response.blob());
  const link = el("a",{href:url,download:`seegeo-results.${format}`});
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (typeof value === "boolean") { if (value) node.setAttribute(key,""); }
    else if (value != null) node.setAttribute(key,String(value));
  }
  node.append(...children.flat(Infinity).filter(x => x != null).map(x => x instanceof Node ? x : String(x)));
  return node;
}

export function message(text, error = false) {
  const node = document.querySelector(error ? "#error" : "#notice");
  node.textContent = text;
  node.hidden = !text;
}

export function button(text, action, className = "", disabled = false) {
  return el("button",{class:className,disabled,onclick:async event => {
    const node = event.currentTarget;
    message("",true);
    message("");
    node.disabled = true;
    try { await action(); }
    catch (error) { message(error.message,true); }
    finally { node.disabled = disabled; }
  }},text);
}

export function select(items, value, change, label) {
  const node = el("select",{"aria-label":label,onchange:event => change(event.target.value)},
    items.map(([id,name]) => el("option",{value:id},name)));
  node.value = String(value);
  return node;
}

export function field(label, element) { return el("label",{class:"field"},label,element); }
export function bar(...children) { return el("div",{class:"bar"},children); }
export function empty(text) { return el("p",{class:"empty"},text); }
export function table(headers, rows) {
  return el("div",{class:"table-wrap"},el("table",{},
    el("thead",{},el("tr",{},headers.map(h => el("th",{scope:"col"},h)))),
    el("tbody",{},rows.map(row => el("tr",{},row.map(value => el("td",{},value)))))));
}
const clock = new Intl.DateTimeFormat("zh-CN",{ timeZone:"Asia/Shanghai", year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false });
export const time = value => value ? clock.format(new Date(value)) : "—";
const states = { draft:"待开始",queued:"等待执行",pending:"等待执行",running:"执行中",paused:"已暂停",waiting:"等待登录或验证",waiting_login:"等待登录",waiting_verification:"等待验证",succeeded:"采集成功",partial:"采集异常",failed:"采集异常",skipped:"采集异常",uncertain:"待核对",completed:"已完成",not_run:"未执行",cancelled:"已取消" };
export const status = value => states[value] || value || "—";
export function link(url,text) {
  try {
    const parsed = new URL(url);
    if (["http:","https:"].includes(parsed.protocol)) return el("a",{href:parsed.href,target:"_blank",rel:"noopener noreferrer"},text || parsed.href);
  } catch {}
  return document.createTextNode(text || "URL 缺失");
}
export function capture(r) {
  const env = r.environment;
  const net = env?.network;
  const searched = r.searchTriggered ?? r.mode?.searchTriggered;
  const lookup = net?.status === "recorded" ? (net.ip ?? "—") : net?.status === "disabled" ? "未开启" : "查询失败";
  const environmentRows = env ? [
    ["系统", [env.os.name,env.os.version].filter(Boolean).join(" ")],
    ["浏览器",env.browser],["访问端",env.client],["模型",env.modelName ?? (env.modelStatus === "unavailable" ? "读取失败" : "平台未公开")],
    ["模型版本",env.modelVersion ?? (env.modelStatus === "unavailable" ? "读取失败" : "平台未公开")],["回答模式",env.answerMode],
    ["实际联网搜索",searched == null ? "无法判断" : searched ? "已触发" : "未触发"],["公网 IP",lookup],
    ["IP 估算位置",[net?.country,net?.region,net?.city].filter(Boolean).join(" / ")],
    ["IP 查询来源",net?.provider],["IP 查询时间",net?.checkedAt ? time(net.checkedAt) : null],
    ["环境记录时间",time(env.observedAt)],["采集时区",env.timeZone],["SeeGeo 版本",env.seegeoVersion],
  ].map(([label,value])=>[label,value || "—"]) : [];
  const evidence = r.search ?? r.mode?.sourceEvidence;
  const search = r.searchSources ?? r.sources?.filter(s => s.kind === "search") ?? [];
  const cites = r.citations ?? r.sources?.filter(s => s.kind === "citation") ?? [];
  const refs = items => items.length ? el("ol",{class:"sources"},items.map(s => el("li",{},
    el("strong",{},s.title || "未显示标题"), s.marker ? " · " + s.marker : "", s.site ? " · " + s.site : "",
    el("div",{},link(s.url)), s.issue ? el("small",{},s.issue) : null))) : null;
  const groups = evidence?.groups ?? [];
  const resolved = groups.reduce((count, group) => count + group.resolved, 0);
  const searchSummary = groups.length ? (resolved === evidence.visible
    ? `豆包报告 ${evidence.reported} 篇，网页可见并已采集 ${resolved} 条`
    : `豆包报告 ${evidence.reported} 篇，网页可见 ${evidence.visible} 条，已采集 ${resolved} 条`) : "";
  const groupRows = groups.map(g => [
    String(g.group),g.keywords.join("、") || "—",String(g.reported),String(g.visible),String(g.resolved),
    [g.issue,...g.missing.map(m => `${m.title || "资料 " + m.position}：URL 缺失`)].filter(Boolean).join("；") || "—",
  ]);
  const grouped = groups.flatMap(group => {
    const byKeyword = new Map();
    for (const source of search) {
      for (const match of source.searchMatches ?? []) {
        if (match.group !== group.group) continue;
        const label = match.keywords.join("、") || "未展示关键词";
        if (!byKeyword.has(label)) byKeyword.set(label,[]);
        byKeyword.get(label).push({...source,title:match.title,marker:String(match.position)});
      }
    }
    return [...byKeyword].map(([label,items]) => el("div",{},el("h4",{},label),refs(items)));
  });
  return el("article",{class:"capture"},
    r.question ? el("h2",{},r.question) : null,
    r.status ? el("p",{class:"muted"},[status(r.status),r.plannedAt && "原定 " + time(r.plannedAt),r.startedAt && "实际采集 " + time(r.startedAt),r.recapturedAt && "补采 " + time(r.recapturedAt)].filter(Boolean).join(" · ")) : null,
    r.error ? el("p",{class:"warning"},r.error) : null,
    searchSummary ? el("p",{class:"muted"},searchSummary) : null,
    r.conversationUrl ? link(r.conversationUrl,"打开豆包原对话") : null,
    r.questionSetVersion ? el("p",{class:"muted"},`问题集 v${r.questionSetVersion} · 本批选 ${r.batchSelectedCount}/${r.questionSetSize} 题`) : null,
    r.recaptureMethod ? el("p",{class:"muted"},r.recaptureMethod === "original_conversation" ? "补采方式：恢复原对话" : "补采方式：新回答") : null,
    el("details",{},el("summary",{},"采集环境"),environmentRows.length ? table(["记录项","值"],environmentRows) : el("p",{class:"muted"},"历史未记录")),
    el("h3",{},"回答正文"),el("div",{class:"answer"},r.answer || "暂无正文"),
    el("h3",{},"顶部工具与搜索"), ...(evidence?.tools ?? []).map(t => el("p",{class:"muted"},t)),
    evidence?.issue ? el("p",{class:"warning"},evidence.issue) : null,
    groupRows.length ? table(["组","关键词","报告","展示","解析","备注"],groupRows) : null,
    grouped.length ? grouped : refs(search) ?? el("p",{class:"muted"},"暂无已提取的搜索资料"),
    el("h3",{},"正文引用"),refs(cites) ?? el("p",{class:"muted"},r.sourceStatus === "none" || evidence?.citations === "none" ? "无引用" : "暂无已提取的引用"));
}
