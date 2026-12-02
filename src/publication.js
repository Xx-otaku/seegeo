import {api, el, button, bar, empty, link} from "./core.js";

export async function publication(root, refresh) {
  const records = await api("/publication-links");
  const groups = new Map();
  for (const record of records) {
    if (!groups.has(record.domain)) groups.set(record.domain, []);
    groups.get(record.domain).push(record);
  }
  function editor(record) {
    const url = el("input",{type:"url",required:true,value:record?.url ?? "",placeholder:"https://…","aria-label":"已投放链接"});
    const form = el("form",{onsubmit:event=>event.preventDefault()});
    form.append(bar(url,button(record?"保存":"添加",async()=>{
      if (!form.reportValidity()) return;
      await api(record ? `/publication-links/${record.id}` : "/publication-links",record ? "PATCH" : "POST",{url:url.value});
      await refresh();
    },"primary"),record ? button("取消",refresh) : null));
    return form;
  }
  root.append(el("section",{},editor()));
  if (!groups.size) root.append(empty("还没有已投放链接。"));
  for (const [domain, items] of [...groups].sort(([a],[b])=>a.localeCompare(b))) {
    root.append(el("section",{},el("h2",{},domain + `（${items.length}）`),
      ...items.map(record=>{
        const row = bar(link(record.url,record.url), button("编辑",()=>row.replaceWith(editor(record))),
          button("删除",async()=>{
            if (!confirm("删除这条投放链接？")) return;
            await api(`/publication-links/${record.id}`,"DELETE");
            await refresh();
          },"danger"));
        return row;
      })));
  }
}
