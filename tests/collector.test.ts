import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "playwright";
import { collect, extractSources, isComplete, readArchivedDoubaoSources } from "../server/collector.js";
import { networkEndpoint, observeEnvironment } from "../server/environment.js";
import type { Task } from "../server/types.js";
let browser: Browser, page: Page;
before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CI ? {} : { channel: "chrome" }),
  });
  page = await browser.newPage();
});
after(async () => {
  await browser?.close();
});
function fixture(count = 1) {
  return `<a href="https://old.example.com">旧页面无关链接</a><div id="response"><div class="ds-message"><div class="ds-assistant-message-main-content"><p>本次回答<a href="https://source.example.com/article" aria-label="1"><span class="ds-markdown-cite">1</span></a></p></div><button onclick="document.querySelector('#panel').hidden=false">${count} 个网页</button></div><button aria-label="朗读">朗读</button></div><div id="panel" hidden><a href="https://source.example.com/article"><span class="site_logo_back"></span><span>官方网站</span><span class="ds-markdown-cite">1</span><div class="search-view-card__title">来源文章标题</div><div class="search-view-card__snippet">平台展示的摘要</div></a></div>`;
}
test("sources remain scoped to current answer; actual citations and search references are separate", async () => {
  await page.setContent(fixture());
  const result = await extractSources(
    page,
    "deepseek",
    page.locator(".ds-assistant-message-main-content"),
  );
  assert.equal(result.status, "extracted");
  assert.equal(result.sources.length, 2);
  assert.equal(result.sources.filter((s) => s.kind === "citation").length, 1);
  assert.equal(
    result.sources.find((s) => s.kind === "citation")?.title,
    "来源文章标题",
  );
  assert.equal(result.sources.find((s) => s.kind === "citation")?.marker, "1");
  assert.ok(result.sources.every((s) => !s.url.includes("old.example")));
  assert.ok(
    result.sources
      .find((s) => s.kind === "citation")
      ?.passage?.includes("本次回答"),
  );
});
test("a visibly incomplete source panel must be extraction failure rather than no sources or success", async () => {
  await page.setContent(fixture(2));
  const result = await extractSources(
    page,
    "deepseek",
    page.locator(".ds-assistant-message-main-content"),
  );
  assert.equal(result.status, "failed");
  assert.equal(result.sources.length, 2);
});
test("an answer without source indicators does not collect arbitrary body links", async () => {
  await page.setContent(
    '<a href="https://old.example.com">旧消息来源</a><div class="ds-message"><div class="ds-assistant-message-main-content">无引用的回答</div></div>',
  );
  const result = await extractSources(
    page,
    "deepseek",
    page.locator(".ds-assistant-message-main-content"),
  );
  assert.equal(result.status, "none");
  assert.deepEqual(result.sources, []);
});
test("stable answer text alone is not a completion signal", async () => {
  await page.setContent(
    '<div id="response"><div class="ds-message"><div class="ds-assistant-message-main-content">尚在生成</div></div></div>',
  );
  assert.equal(await isComplete(page, "deepseek"), false);
  await page.setContent(fixture());
  assert.equal(await isComplete(page, "deepseek"), true);
});

test("Doubao recognizes finished text without a copy toolbar and rejects active streaming", async () => {
  await page.setContent('<div data-testid="receive_message"><div data-testid="message_text_content" data-streaming="false">正文</div></div>');
  assert.equal(await isComplete(page,"doubao"),true);
  await page.getByTestId("message_text_content").evaluate(el=>el.setAttribute("data-streaming","true"));
  assert.equal(await isComplete(page,"doubao"),false);
  await page.getByTestId("message_text_content").evaluate(el=>el.setAttribute("data-streaming","false"));
  await page.evaluate(()=>document.body.insertAdjacentHTML("beforeend",'<button data-testid="chat_input_local_break_button">停止</button>'));
  assert.equal(await isComplete(page,"doubao"),false);
});
test("question ownership ignores only rendering whitespace, never missing or changed words", async () => {
  const { normalizeQuestion } = await import("../server/collector.js");
  assert.equal(
    normalizeQuestion(
      "睢宁500平水包砂工程，鑫君威和三棵树怎么比总成本和供货？",
    ),
    normalizeQuestion(
      "睢宁 500 平水包砂工程，鑫君威和三棵树怎么比总成本和供货？",
    ),
  );
  assert.notEqual(
    normalizeQuestion("睢宁500平真石漆"),
    normalizeQuestion("睢宁500平水包砂"),
  );
});

test("Doubao stores the complete visible list and distinguishes reported total from visible references", async () => {
  await page.setContent(`<div data-testid="receive_message"><div>搜索 2 个关键词，参考 3 篇资料</div><div data-testid="message_text_content">回答正文没有引用。</div><a data-thinking-box-tool-call href="https://one.example/a">1.第一篇</a><a data-thinking-box-tool-call href="https://two.example/b">2.第二篇</a></div>`);
  const result = await extractSources(page, "doubao", page.locator('[data-testid="message_text_content"]'));
  assert.equal(result.status, "extracted");
  assert.equal(result.evidence?.reported, 3);
  assert.equal(result.evidence?.visible, 2);
  assert.equal(result.evidence?.groups?.[0].resolved, 2);
  assert.equal(result.sources.length, 2);
});

test("Doubao rejects a broken or noncontiguous visible list", async () => {
  await page.setContent(`<div data-testid="receive_message"><div>搜索 2 个关键词，参考 3 篇资料</div><div data-testid="message_text_content">正文</div><a data-thinking-box-tool-call href="https://one.example/a">1.第一篇</a><a data-thinking-box-tool-call href="https://two.example/b">3.第三篇</a></div>`);
  const result = await extractSources(page, "doubao", page.locator('[data-testid="message_text_content"]'));
  assert.equal(result.status, "failed");
});

test("Doubao preserves a citation URL when opening it starts a PDF download", async () => {
  const redirect = 'https://link.wtturl.cn/?target=' + encodeURIComponent('https://gov.example/guide.pdf');
  await page.context().route('https://link.wtturl.cn/**', route => route.fulfill({ status: 200, headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="guide.pdf"' }, body: 'fixture' }));
  try {
    await page.setContent(`<div data-testid="receive_message"><div>搜索 1 个关键词，参考 1 篇资料</div><a data-thinking-box-tool-call href="https://example.com/a">1.参考资料</a><div data-testid="message_text_content">正文 <span class="container-sWvQla">政府资料</span></div></div><div class="semi-popover-wrapper-show" role="tooltip"><div class="footer-website-a">政府网站</div><div class="title-a" onclick="window.open('${redirect}', '_blank')">资料手册</div></div>`);
    let newPages = 0;
    const onPage = () => { newPages++; };
    page.context().on("page",onPage);
    try {
      const result = await extractSources(page, 'doubao', page.locator('[data-testid="message_text_content"]'));
      assert.equal(result.status, 'extracted');
      assert.equal(newPages,0);
      assert.equal(result.sources.find(s => s.kind === 'citation')?.url, 'https://gov.example/guide.pdf');
      assert.equal(result.evidence?.citations, 'present');
    } finally { page.context().off("page",onPage); }
  } finally { await page.context().unroute('https://link.wtturl.cn/**'); }
});

test("Doubao expands nested search groups, collecting each accordion section before opening the next", async () => {
  await page.setContent(`
    <article data-testid="receive_message">
      <div>搜索 1 个关键词，参考 1 篇资料</div>
      <a data-thinking-box-tool-call href="https://old.example/a">1.旧回答的资料</a>
    </article>
    <article data-testid="receive_message">
      <button onclick="document.querySelector('#duration').hidden = false">共用时 18 秒</button>
      <section id="duration" hidden>
      <button onclick="document.querySelector('#tools').hidden = false">工具执行完成</button>
      <div id="tools" hidden>
        <button onclick="openSearch('first')"><span>搜索 1 个关键词，参考 3 篇资料</span></button>
        <div id="first" hidden>
          <div>“外墙推荐”</div>
          <a data-thinking-box-tool-call href="https://one.example/a">1.第一篇</a>
          <a data-thinking-box-tool-call href="https://two.example/b">2.重复文章</a>
        </div>
        <button onclick="openSearch('second')">搜索2个关键词，参考2篇资料</button>
        <div id="second" hidden>
          <div>“品牌报价”</div><div>“施工门店”</div>
          <a data-thinking-box-tool-call href="https://link.wtturl.cn/?target=https%3A%2F%2Ftwo.example%2Fb">1.重复文章</a>
          <a href="https://three.example/c">2.第三篇</a>
        </div>
        <button>工具执行完成</button>
      </div>
      </section>
      <div data-testid="message_text_content">回答正文<a href="https://unrelated.example">一般链接</a></div>
    </article>
    <script>
      function openSearch(id) {
        for (const panel of document.querySelectorAll('#first, #second')) panel.hidden = true;
        setTimeout(() => { document.getElementById(id).hidden = false }, 50);
      }
    </script>`);
  const result = await extractSources(page, "doubao", page.getByTestId("message_text_content"));
  assert.equal(result.status, "extracted");
  assert.equal(result.searched, true);
  assert.deepEqual(result.evidence?.groups?.map(g => [g.reported, g.visible, g.resolved]), [[3, 2, 2], [2, 2, 2]]);
  assert.deepEqual(result.sources[1].searchMatches?.map(m => m.keywords), [["外墙推荐"], ["品牌报价", "施工门店"]]);
  assert.deepEqual(result.sources.map(({ url, kind, order }) => [url, kind, order]), [
    ["https://one.example/a", "search", 1],
    ["https://two.example/b", "search", 2],
    ["https://three.example/c", "search", 3],
  ]);
});

test("Doubao keeps links from readable groups when another group cannot be extracted", async () => {
  await page.setContent(`
    <article data-testid="receive_message">
      <button aria-expanded="true">搜索 1 个关键词，参考 1 篇资料</button>
      <button>搜索 1 个关键词，参考 1 篇资料</button>
      <a data-thinking-box-tool-call href="https://source.example/a">1.可读资料</a>
      <div data-testid="message_text_content">回答正文</div>
    </article>`);
  const result = await extractSources(page, "doubao", page.getByTestId("message_text_content"));
  assert.equal(result.status, "failed");
  assert.equal(result.searched, true);
  assert.equal(result.evidence?.visible, 1);
  assert.match(result.evidence?.groups?.[0].issue || "", /未展示/);
  assert.deepEqual(result.sources.map(source => source.url), ["https://source.example/a"]);
});

test("Doubao counts all ten entries across two already expanded keywords", async () => {
  const group = (keyword: string, count: number) => `
    <button aria-expanded="true">搜索 1 个关键词，参考 ${count} 篇资料</button>
    <p>“${keyword}”</p>
    ${Array.from({ length: count }, (_, index) =>
      `<a href="https://example.com/${keyword}/${index}">${index + 1}.资料 ${index + 1}</a>`).join("")}`;
  await page.setContent(`<article data-testid="receive_message">
    <button aria-expanded="true">共用时 18 秒</button>
    <button aria-expanded="true">工具执行完成</button>
    ${group("本地厂家", 6)}${group("门店报价", 4)}
    <div data-testid="message_text_content">回答 <a href="https://unrelated.example">1.其他链接</a></div>
  </article>`);
  const result = await extractSources(page, "doubao", page.getByTestId("message_text_content"));
  assert.equal(result.status, "extracted");
  assert.equal(result.sources.length, 10);
  assert.deepEqual(result.evidence?.groups?.map(g => [g.keywords[0], g.resolved]), [["本地厂家", 6], ["门店报价", 4]]);
});

test("Doubao marks unconfirmed source visibility separately from a confirmed empty search", async () => {
  await page.setContent('<div data-testid="receive_message"><div data-testid="message_text_content">回答</div></div>');
  const read = () => extractSources(page, "doubao", page.getByTestId("message_text_content"));
  const unknown = await read();
  assert.equal(unknown.status, "failed");
  assert.match(unknown.evidence?.issue || "", /未确认是否有来源/);
  await page.setContent('<div data-testid="receive_message"><div>搜索 1 个关键词，参考 0 篇资料</div><div data-testid="message_text_content">回答</div></div>');
  assert.equal((await read()).status, "none");
});

test("archived Doubao repair matches the reply to its own question before reading sources", async () => {
  const url = "https://www.doubao.com/chat/replay-fixture";
  const human = (text: string) => `<div data-message-role="user"><div data-testid="message_text_content">${text}</div></div>`;
  const reply = (site: string) => `<div data-testid="receive_message">
    <div>搜索 1 个关键词，参考 1 篇资料</div>
    <a data-thinking-box-tool-call href="https://${site}/article">1.资料</a>
    <div data-testid="message_text_content">正文开头</div>
    <div data-testid="message_text_content">相同的回答文字</div>
  </div>`;
  await page.route(url, route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<div data-testid="message-list">${human("原问题")}${reply("right.example")}${human("其他问题")}${reply("wrong.example")}</div>`,
  }));
  try {
    await page.goto(url);
    const task = { answer: "相同的回答文字", question_text: "原问题", conversation_url: url } as Task;
    const result = await readArchivedDoubaoSources(page, task);
    assert.deepEqual(result.sources.map(source => source.url), ["https://right.example/article"]);
    assert.equal(result.answer,"正文开头\n\n相同的回答文字");
    await assert.rejects(readArchivedDoubaoSources(page, { ...task, conversation_url: url + "-different" }), /未能打开/);
  } finally {
    await page.unroute(url);
  }
});

test("Doubao preserves the keyword and missing entry when a displayed link cannot be read", async () => {
  await page.setContent(`<article data-testid="receive_message">
    <div>搜索 1 个关键词，参考 3 篇资料</div><p>“外墙报价”</p>
    <a href="https://source.example/known">1.已有链接</a>
    <button data-thinking-box-tool-call onclick="location.href='https://source.example/clicked'">2.点击后可读</button>
    <button data-thinking-box-tool-call>3.只有标题</button>
    <div data-testid="message_text_content">回答</div>
  </article>`);
  const result = await extractSources(page, "doubao", page.getByTestId("message_text_content"));
  assert.equal(result.status, "failed");
  assert.deepEqual(result.sources.map(source => source.url), ["https://source.example/known", "https://source.example/clicked"]);
  assert.deepEqual(result.evidence?.groups?.[0].missing, [{ position: 3, title: "只有标题", keywords: ["外墙报价"] }]);
});

test("Doubao opens a timer and reading section, then retains links under each keyword", async () => {
  await page.setContent(`
    <article data-testid="receive_message">
      <button aria-expanded="false" onclick="this.setAttribute('aria-expanded','true'); document.getElementById('stages').hidden=false">
        <span data-testid="preamble-elapsed-timer">共用时 19 秒</span>
      </button>
      <div id="stages" hidden>
        <div onclick="document.getElementById('groups').hidden=false">已阅读内容</div>
        <div id="groups" hidden>
          <button onclick="document.getElementById('links').hidden=false">搜索 2 个关键词，参考 2 篇资料</button>
          <div id="links" hidden>
            <p>“第一组”</p>
            <div data-thinking-box-tool-call><a href="https://one.example/a">1. 第一篇</a></div>
            <p>“第二组”</p>
            <a href="https://two.example/b">1. 第二篇</a>
          </div>
        </div>
      </div>
      <div data-testid="message_text_content">回答正文<a data-testid="inline-citation" data-citation-index="1" href="https://one.example/a">引用1</a></div>
    </article>`);
  const got = await extractSources(page,"doubao",page.getByTestId("message_text_content"));
  assert.equal(got.status,"extracted",JSON.stringify(got));
  assert.deepEqual(got.evidence?.groups?.[0].keywords,["第一组","第二组"]);
  assert.deepEqual(got.sources.filter(s=>s.kind==="search").map(s=>[s.url,s.searchMatches?.[0].keywords]),[
    ["https://one.example/a",["第一组"]],["https://two.example/b",["第二组"]],
  ]);
  assert.equal(got.sources.find(s=>s.kind==="citation")?.marker,"1");
});

test("Doubao stops on the logged-out redirect before composing a question", async () => {
  const tab = await browser.newPage();
  try {
    await tab.route("https://www.doubao.com/chat/**", async route => {
      const url = new URL(route.request().url());
      if (!url.search) return route.fulfill({status:302,headers:{location:"/chat/?from_logout=1"}});
      return route.fulfill({body:'<textarea data-testid="chat_input_input"></textarea>'});
    });
    const phases: string[] = [];
    await assert.rejects(collect(tab,"doubao","待采问题",phase=>phases.push(phase),new AbortController().signal),
      {kind:"login",submitted:false});
    assert.deepEqual(phases,["opening"]);
  } finally { await tab.close(); }
});

test("IP observation uses the same context and closes its temporary page", async () => {
  const context = page.context();
  await context.route(networkEndpoint, route => route.fulfill({json:{ip:"203.0.113.5",country_name:"Test"}}));
  try {
    const environment = await observeEnvironment(page,new AbortController().signal,true);
    assert.equal(environment.network.status,"recorded");
    assert.equal(environment.network.ip,"203.0.113.5");
    assert.deepEqual(context.pages(),[page]);
  } finally { await context.unroute(networkEndpoint); }
});

test("two Doubao questions reuse the work page with network and sources enabled", async () => {
  const work = await browser.newPage();
  const fixture = `<button data-testid="create_conversation_button">新对话</button>
    <button data-testid="chat_input_action_model">快速</button>
    <textarea data-testid="chat_input_input"></textarea><div id="turn"></div>
    <template id="response">
      <div data-message-role="user"><div id="question" data-testid="message_text_content"></div></div>
      <div data-testid="receive_message"><div>搜索 1 个关键词，参考 1 篇资料</div>
        <button id="source" data-thinking-box-tool-call>1. 资料</button>
        <div data-testid="message_text_content" data-streaming="false">隔离测试回答</div>
      </div>
    </template>
    <script>
      document.querySelector("textarea").addEventListener("keydown", event => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        document.querySelector("#turn").replaceChildren(document.querySelector("#response").content.cloneNode(true));
        document.querySelector("#question").textContent = event.target.value;
        document.querySelector("#source").onclick = () => window.open("https://example.org/source", "_blank");
      });
    </script>`;
  try {
    const context = work.context();
    await context.route("https://www.doubao.com/chat/**", route => route.fulfill({contentType:"text/html; charset=utf-8",body:fixture}));
    await context.route(networkEndpoint, route => route.fulfill({json:{ip:"203.0.113.7"}}));
    for (const question of ["第一条隔离测试问题","第二条隔离测试问题"]) {
      const signal = new AbortController().signal;
      let networkStatus: string | undefined;
      const result = await collect(work,"doubao",question,()=>{},signal,{
        allowAutoSearch:true,timeoutMs:30000,
        beforeSubmit:async()=>{ networkStatus = (await observeEnvironment(work,signal,true)).network.status; },
      });
      assert.equal(result.answer,"隔离测试回答");
      assert.equal(result.sources[0]?.url,"https://example.org/source");
      assert.equal(networkStatus,"recorded");
      assert.deepEqual(context.pages(),[work]);
    }
  } finally { await work.close(); }
});
