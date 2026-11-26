import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "playwright";
import { extractSources, isComplete } from "../server/collector.js";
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
  assert.deepEqual(result.evidence, { reported: 3, visible: 2, citations: "none" });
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
    const result = await extractSources(page, 'doubao', page.locator('[data-testid="message_text_content"]'));
    assert.equal(result.status, 'extracted');
    assert.equal(result.sources.find(s => s.kind === 'citation')?.url, 'https://gov.example/guide.pdf');
    assert.equal(result.evidence?.citations, 'present');
  } finally { await page.context().unroute('https://link.wtturl.cn/**'); }
});

test("Doubao expands nested search groups, collecting each accordion section before opening the next", async () => {
  await page.setContent(`
    <article data-testid="receive_message">
      <div>搜索 1 个关键词，参考 1 篇资料</div>
      <a data-thinking-box-tool-call href="https://old.example/a">1.旧回答的资料</a>
    </article>
    <article data-testid="receive_message">
      <button onclick="document.querySelector('#tools').hidden = false">工具执行完成</button>
      <div id="tools" hidden>
        <button onclick="openSearch('first')"><span>搜索 1 个关键词，参考 3 篇资料</span></button>
        <div id="first" hidden>
          <a data-thinking-box-tool-call href="https://one.example/a">1.第一篇</a>
          <a data-thinking-box-tool-call href="https://two.example/b">2.重复文章</a>
        </div>
        <button onclick="openSearch('second')">搜索2个关键词，参考2篇资料</button>
        <div id="second" hidden>
          <a data-thinking-box-tool-call href="https://link.wtturl.cn/?target=https%3A%2F%2Ftwo.example%2Fb">1.重复文章</a>
          <a data-thinking-box-tool-call href="https://three.example/c">2.第三篇</a>
        </div>
        <button>工具执行完成</button>
      </div>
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
  assert.deepEqual(result.evidence, { reported: 5, visible: 4, citations: "none" });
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
  assert.deepEqual(result.evidence, { reported: 2, visible: 1, citations: "none" });
  assert.deepEqual(result.sources.map(source => source.url), ["https://source.example/a"]);
});
