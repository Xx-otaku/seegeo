import type { Page, Locator, Route } from "playwright";
import {
  CollectorError,
  type Platform,
  type Capture,
  type Source,
  type SearchGroupEvidence,
  type SourceEvidence,
  type Task,
} from "./types.js";
import { platformUrls } from "./browser.js";

export const selectors = {
  deepseek: {
    input: "textarea",
    answer: ".ds-assistant-message-main-content",
    human: ".ds-message",
    stop: '[aria-label="停止生成"], [aria-label="停止回答"]',
  },
  doubao: {
    input:
      '[data-testid="chat_input_input"] [contenteditable="true"], textarea[data-testid="chat_input_input"]',
    answer:
      '[data-testid="receive_message"] [data-testid="message_text_content"]',
    human: '[data-message-role="user"] [data-testid="message_text_content"]',
    stop: '[data-testid="chat_input_local_break_button"]',
  },
  yuanbao: {
    input:
      '.ql-editor[contenteditable="true"], .yb-im-input-editor[contenteditable="true"]',
    answer: '[data-conv-speaker="ai"] .hyc-content-md',
    human: '[data-conv-speaker="human"] .hyc-content-text',
    stop: '#yuanbao-send-btn[aria-label="停止回答"]',
  },
} as const;
/** Platforms may insert presentation whitespace around numbers/CJK; all other characters must match. */
export function normalizeQuestion(value: string) {
  return value.normalize("NFKC").replace(/[\s\u200b\u200c\u200d\ufeff]+/g, "");
}
async function visible(locator: Locator) {
  return await locator
    .first()
    .isVisible()
    .catch(() => false);
}
export function isDoubaoLoggedOut(url: URL) {
  return url.origin === new URL(platformUrls.doubao).origin && url.searchParams.get("from_logout") === "1";
}

export async function checkAccess(page: Page) {
  const url = new URL(page.url());
  if (/sign_in|login|passport/.test(url.pathname) || isDoubaoLoggedOut(url))
    throw new CollectorError("请先在采集窗口中登录", "login");
  if (
    await visible(
      page.locator(
        '[class*="captcha"] iframe, iframe[src*="captcha"], [id*="captcha"] canvas',
      ),
    )
  )
    throw new CollectorError(
      "平台要求人工验证，请在采集窗口完成后继续",
      "verification",
    );
  if (await visible(page.getByRole("dialog").filter({ hasText: /登录|扫码/ })))
    throw new CollectorError("登录已失效，请在采集窗口重新登录", "login");
}
const doubaoReply = '[data-testid="receive_message"]';
const doubaoBody = '[data-testid="message_text_content"]';

function currentAnswer(page: Page, platform: Platform) {
  return platform === "doubao"
    ? page.locator(doubaoReply).last().locator(doubaoBody)
    : page.locator(selectors[platform].answer).last();
}
async function answerText(answer: Locator) {
  return (await answer.allInnerTexts()).filter(text => text.trim()).join("\n\n");
}
async function answerHtml(answer: Locator) {
  return (await answer.evaluateAll(nodes => nodes.map(node => node.innerHTML))).join("\n");
}

export async function isComplete(page: Page, p: Platform): Promise<boolean> {
  if (await visible(page.locator(selectors[p].stop))) return false;
  if (p === "deepseek")
    return visible(
      page
        .locator(".ds-message:has(.ds-assistant-message-main-content)")
        .last()
        .locator("..")
        .getByRole("button", { name: "朗读", exact: true }),
    );
  if (p === "doubao")
    return currentAnswer(page,p).evaluateAll(nodes =>
      nodes.length > 0 && nodes.every(node => node.getAttribute("data-streaming") === "false"));
  return (
    (await page
      .locator(
        '[data-conv-speaker="ai"][data-conv-outputting="false"] .hyc-content-md-done',
      )
      .count()) > 0 &&
    (await visible(
      page
        .locator('[data-conv-speaker="ai"]')
        .last()
        .locator('[aria-label="复制"]')
        .first(),
    ))
  );
}
async function toggle(locator: Locator, target: boolean, name: string) {
  if (!(await visible(locator)))
    throw new CollectorError(`未找到${name}开关，未提交问题`, "mode");
  const state = await locator.first().getAttribute("aria-pressed");
  if (state !== "true" && state !== "false")
    throw new CollectorError(`无法确认${name}状态，未提交问题`, "mode");
  if ((state === "true") !== target) await locator.first().click();
  if ((await locator.first().getAttribute("aria-pressed")) !== String(target))
    throw new CollectorError(`${name}设置未生效，未提交问题`, "mode");
}
async function waitForChatInput(page: Page, p: Platform, signal?: AbortSignal) {
  const deadline = Date.now() + 30000;
  const input = page.locator(selectors[p].input);
  do {
    signal?.throwIfAborted();
    await checkAccess(page);
    if (await visible(input)) return;
    await page.waitForTimeout(250);
  } while (Date.now() < deadline);
  throw new CollectorError("找不到聊天输入框，请检查平台页面", "selector");
}

async function newConversation(page: Page, p: Platform, signal: AbortSignal) {
  await page.goto(platformUrls[p], {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });
  await waitForChatInput(page, p, signal);
  signal.throwIfAborted();
  if (p === "doubao")
    await page.locator('[data-testid="create_conversation_button"]').click();
  if (p === "deepseek")
    await page.getByText("开启新对话", { exact: true }).first().click();
  if (p === "yuanbao") {
    const know = page.getByText("我知道了", { exact: true });
    for (let i = 0; i < 3 && (await visible(know)); i++)
      await know
        .first()
        .click()
        .catch(() => {});
    await page
      .locator('[role="button"][aria-label="新建对话"]')
      .first()
      .click();
  }
  await waitForChatInput(page, p, signal);
  await page.waitForTimeout(800);
  await checkAccess(page);
  if (p === "deepseek" && (await page.locator(".ds-message").count()))
    throw new CollectorError("新对话仍包含旧消息，未提交问题", "selector");
  if (
    p === "yuanbao" &&
    (await page.locator('[data-conv-speaker="human"]').count())
  )
    throw new CollectorError("新对话仍包含旧消息，未提交问题", "selector");
  if (
    p === "doubao" &&
    (await page.locator('[data-testid="message_text_content"]').count())
  )
    throw new CollectorError("新对话仍包含旧消息，未提交问题", "selector");
}
async function configureMode(
  page: Page,
  p: Platform,
  allowAuto: boolean,
): Promise<{ model: string | null; mode: Capture["mode"] }> {
  if (p === "deepseek") {
    await toggle(
      page
        .locator(".ds-toggle-button")
        .filter({ hasText: /智能搜索|联网搜索/ }),
      true,
      "智能搜索",
    );
    await toggle(
      page.locator(".ds-toggle-button").filter({ hasText: "深度思考" }),
      false,
      "深度思考",
    );
    return {
      model: null,
      mode: { search: "enabled", thinking: false, searchTriggered: null },
    };
  }
  if (!allowAuto)
    throw new CollectorError(
      "该平台当前采用自动联网，无法确认强制搜索；请在设置中确认采样口径",
      "mode",
    );
  if (p === "doubao") {
    const mode = page.locator('[data-testid="chat_input_action_model"]');
    if (!(await visible(mode)))
      throw new CollectorError("无法确认豆包快速模式", "mode");
    if ((await mode.innerText()).trim() !== "快速") {
      await mode.click();
      await page.getByRole("menuitem", { name: "快速", exact: true }).click();
    }
    if ((await mode.innerText()).trim() !== "快速")
      throw new CollectorError("豆包快速模式未生效", "mode");
    return {
      model: null,
      mode: { search: "auto", thinking: false, searchTriggered: null },
    };
  }
  const mode = page.locator("[data-thinking-mode-switcher-trigger]");
  await mode.click();
  const quick = page.getByRole("menuitemradio").filter({ hasText: "快速回答" });
  await quick.waitFor({ state: "visible" });
  if ((await quick.getAttribute("aria-checked")) !== "true")
    await quick.click();
  const model = await page
    .getByRole("menuitem", { name: "选择模型", exact: true })
    .innerText()
    .catch(() => "");
  await page.keyboard.press("Escape");
  if (!(await mode.innerText()).includes("快速回答"))
    throw new CollectorError("元宝快速回答模式未生效", "mode");
  return {
    model: model.replace(/^模型\s*/, "").trim() || null,
    mode: { search: "auto", thinking: false, searchTriggered: null },
  };
}

const doubaoSearchLabel = /^搜索\s*[\d０-９]+\s*个?关键词\s*[，,、]?\s*参考\s*([\d０-９]+)\s*篇资料$/u;
const doubaoToolLabel = /^(?:工具执行(?:完成|成功)|已完成工具调用|已阅读内容|搜索(?:网页)?完成)$/;
const doubaoSearchLinks = "[data-thinking-box-tool-call]";

function doubaoDestination(href: string) {
  try {
    let url = new URL(href);
    if (url.hostname === "link.wtturl.cn") {
      const target = url.searchParams.get("target");
      if (!target) return "";
      url = new URL(target);
    }
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

const doubaoDuration = /^共用时\s*[\d０-９.]+\s*(?:秒|分钟)(?:\s*[\d０-９]+\s*秒)?$/u;
const doubaoKeyword = /^[“「\x22]\s*[^“”「」\x22]+\s*[”」\x22]$/u;

async function clickedDoubaoLink(page: Page, control: Locator) {
  const timeout = 3500;
  const origin = new URL(page.url()).origin;
  let resolveNavigation: (url: string) => void;
  const navigation = new Promise<string>(resolve => { resolveNavigation = resolve; });
  const preserveConversation = (route: Route) => {
    const request = route.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame() &&
        new URL(request.url()).origin !== origin) {
      resolveNavigation(request.url());
      return route.abort();
    }
    return route.fallback();
  };
  await page.route("**/*", preserveConversation);
  const capture = await page.evaluateHandle(() => {
    let report!: (url: string) => void;
    const destination = new Promise<string>(resolve => { report = resolve; });
    const originalOpen = window.open;
    const hook = {
      record(value: string | URL | undefined) {
        try {
          const url = new URL(String(value ?? ""), document.baseURI);
          if (value && /^https?:$/.test(url.protocol)) report(url.href);
        } catch { /* An unparseable destination remains unresolved. */ }
      },
      open(url?: string | URL) {
        hook.record(url);
        // Some cards open an empty target before assigning its location.
        const location = {
          set href(value: string) { hook.record(value); },
          assign: hook.record,
          replace: hook.record,
        };
        return {
          get location() { return location; },
          set location(value: string | typeof location) {
            if (typeof value === "string") hook.record(value);
          },
          opener: null, closed: false, close() {}, focus() {},
        } as unknown as Window;
      },
      interceptAnchor(event: MouseEvent) {
        const anchor = event.composedPath().find(node => node instanceof HTMLAnchorElement);
        if (anchor instanceof HTMLAnchorElement && anchor.target.toLowerCase() === "_blank" && !event.defaultPrevented) {
          event.preventDefault();
          hook.record(anchor.href);
        }
      },
    };
    window.open = hook.open;
    window.addEventListener("click",hook.interceptAnchor);
    return { destination, stop() {
      if (window.open === hook.open) window.open = originalOpen;
      window.removeEventListener("click",hook.interceptAnchor);
      report("");
    } };
  }).catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!capture) return "";
    await control.click({ timeout });
    const url = await Promise.race([
      navigation,
      capture.evaluate(state => state.destination).catch(() => ""),
      new Promise<string>(resolve => { timer = setTimeout(() => resolve(""), timeout); }),
    ]);
    return doubaoDestination(url);
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
    await capture?.evaluate(state => state.stop()).catch(() => {});
    await capture?.dispose().catch(() => {});
    await page.unroute("**/*", preserveConversation).catch(() => {});
  }
}

async function doubaoSearchGroups(page: Page, ai: Locator) {
  const headings = ai.getByText(doubaoSearchLabel).filter({ visible: true });
  const tools = ai.getByText(doubaoToolLabel).filter({ visible: true });
  const duration = ai.getByText(doubaoDuration).filter({ visible: true });
  const keywords = ai.getByText(doubaoKeyword).filter({ visible: true });
  const links = ai.locator(`${doubaoSearchLinks}, a[href], [role="link"], button`).filter({ visible: true });
  const boundaries = ai.getByTestId("message_text_content").filter({ visible: true });
  const snapshot = async () => {
    const [visibleLinks, headingNodes, toolNodes, keywordNodes] = await Promise.all(
      [links,headings,tools,keywords].map(locator => locator.elementHandles()),
    );
    try {
      return await headings.or(links).or(keywords).or(tools).or(boundaries).evaluateAll((elements, { searchLabel, keywordLabel, cardSelector, visibleLinks, headingNodes, toolNodes, keywordNodes, toolLabel }) => {
        const pattern = new RegExp(searchLabel, "u");
        const keywordPattern = new RegExp(keywordLabel, "u");
        const toolPattern = new RegExp(toolLabel, "u");
        const groups: {
          reported: number;
          keywords: string[];
          cards: { linkIndex: number; href: string; title: string; site: string; position: number; keywords: string[] }[];
        }[] = [];
        let active: typeof groups[number] | undefined;
        let pendingKeywords: string[] = [];
        let cardKeywords: string[] = [];
        let pastBody = false;
        for (const element of elements) {
          const text = (element as HTMLElement).innerText?.trim() || "";
          const linkIndex = visibleLinks.indexOf(element);
          if (linkIndex >= 0 && !element.matches(cardSelector) && element.parentElement?.closest(cardSelector)) continue;
          if (linkIndex >= 0 && !pattern.test(text.normalize("NFKC")) && !toolPattern.test(text) && !keywordPattern.test(text)) {
            if (!active) continue;
            const number = text.match(/^([\d０-９]+)[.．、]\s*/u);
            if (!element.matches(cardSelector) && (pastBody || !((pendingKeywords.length || cardKeywords.length) && number))) continue;
            const anchor = element instanceof HTMLAnchorElement ? element : element.querySelector<HTMLAnchorElement>("a[href]");
            const href = anchor?.getAttribute("href")?.trim();
            const position = Number(number?.[1]?.normalize("NFKC")) || active.cards.length + 1;
            if (pendingKeywords.length) {
              cardKeywords = pendingKeywords;
              pendingKeywords = [];
            }
            active.cards.push({
              linkIndex,
              href: href && !href.startsWith("#") ? anchor?.href ?? "" : "",
              title: element.getAttribute("title") || text.slice(number?.[0].length ?? 0),
              site: element.getAttribute("data-site") || "",
              position,
              keywords: cardKeywords,
            });
          } else if (element.matches('[data-testid="message_text_content"]')) {
            pastBody = true;
          } else if (toolNodes.includes(element)) {
            active = undefined;
          } else {
            const reported = Number(text.normalize("NFKC").match(pattern)?.[1]);
            if (headingNodes.includes(element) && Number.isFinite(reported)) {
              active = { reported, keywords: [], cards: [] };
              groups.push(active);
              pendingKeywords = [];
              cardKeywords = [];
              pastBody = false;
            } else if (active && keywordNodes.includes(element) && keywordPattern.test(text)) {
              const keyword = text.slice(1, -1).trim();
              if (!active.keywords.includes(keyword)) active.keywords.push(keyword);
              if (!pendingKeywords.includes(keyword)) pendingKeywords.push(keyword);
            }
          }
        }
        return groups;
      }, { searchLabel: doubaoSearchLabel.source, keywordLabel: doubaoKeyword.source, cardSelector: doubaoSearchLinks, visibleLinks, headingNodes, toolNodes, keywordNodes, toolLabel: doubaoToolLabel.source });
    } finally {
      await Promise.all([...visibleLinks,...headingNodes,...toolNodes,...keywordNodes].map(handle => handle.dispose()));
    }
  };

  let issue: string | undefined;
  const open = async (label: Locator) => {
    const clickable = label.locator('xpath=ancestor-or-self::*[contains(@class,"group/thinking-title") or self::button or @role="button"][1]');
    const target = (await clickable.count()) ? clickable : label;
    if (await target.getAttribute("aria-expanded", {timeout:2000}) !== "true")
      await target.click({ timeout: 2500 });
  };
  const expand = async (control: Locator, revealed: Locator) => {
    await open(control);
    await revealed.first().waitFor({ state: "visible", timeout: 2500 });
  };
  if (!(await headings.count()) && !(await tools.count()) && (await duration.count())) {
    try {
      await expand(duration.first(), tools.or(headings));
    } catch {
      issue = "未确认是否有来源：用时面板未能展开或未显示搜索工具。";
    }
  }
  if (!(await headings.count()) && (await tools.count())) {
    for (let index = 0, count = await tools.count(); index < count && !(await headings.count()); index++) {
      await expand(tools.nth(index), headings).catch(() => {});
    }
    if (!(await headings.count())) issue = "未确认是否有来源：工具面板未显示可识别的搜索组。";
  }

  const groups = await snapshot();
  const sources = new Map<string, Source>();
  const evidence: SearchGroupEvidence[] = [];
  for (const [index, group] of groups.entries()) {
    let current = (await snapshot())[index] || group;
    let groupIssue: string | undefined;
    if (current.cards.length < group.reported) {
      try {
        if (!current.cards.length) await open(headings.nth(index));
        const deadline = Date.now() + 2500;
        do {
          current = (await snapshot())[index] || group;
          if (current.cards.length >= group.reported) break;
          await new Promise(resolve => setTimeout(resolve, 100));
        } while (Date.now() < deadline);
      } catch {
        groupIssue = "搜索组无法展开";
      }
    }
    if (group.reported && !current.cards.length) groupIssue ||= "搜索组未展示可识别的资料";
    const entry: SearchGroupEvidence = {
      group: index + 1, keywords: current.keywords, reported: group.reported,
      visible: current.cards.length, resolved: 0, missing: [], issue: groupIssue,
    };
    const lastPosition = new Map<string[], number>();
    for (const [cardIndex, card] of current.cards.entries()) {
      const position = (lastPosition.get(card.keywords) || 0) + 1;
      if (card.position !== position && card.position !== cardIndex + 1)
        entry.issue ||= "资料编号不连续";
      lastPosition.set(card.keywords, card.position);
      let url = doubaoDestination(card.href);
      if (!url) url = await clickedDoubaoLink(page, links.nth(card.linkIndex));
      if (!url) {
        entry.missing.push({ position: card.position, title: card.title, ...(card.site ? {site:card.site} : {}), keywords: card.keywords });
        continue;
      }
      entry.resolved++;
      const match = { group: entry.group, keywords: card.keywords.length ? card.keywords : current.keywords, position: card.position, title: card.title };
      const existing = sources.get(url);
      if (existing) {
        existing.searchMatches!.push(match);
      } else {
        sources.set(url, {
          kind: "search", url, title: card.title, marker: String(card.position),
          site: card.site || new URL(url).hostname, snippet: "", order: sources.size + 1,
          searchMatches: [match],
        });
      }
    }
    if (current.cards.length > group.reported) entry.issue ||= "展示资料数超过平台报告数";
    evidence.push(entry);
  }
  return {
    sources: [...sources.values()],
    reported: groups.reduce((sum, group) => sum + group.reported, 0),
    visibleCount: evidence.reduce((sum, group) => sum + group.visible, 0),
    groups: evidence,
    tools: [...new Set(await tools.or(duration).allInnerTexts())],
    issue,
    failed: !!issue || evidence.some(group => group.issue || group.missing.length),
  };
}

async function doubaoCitations(page: Page, answer: Locator): Promise<Source[]> {
  const chips = answer.locator([
    '[data-testid*="citation"]', '[data-testid*="reference"]',
    '[data-citation-index]', '[data-source-index]', '[data-citation-url]',
    '[aria-label^="引用来源"]', 'span[class*="container-sWvQla"]',
  ].join(", ")).filter({ visible: true });
  const sources: Source[] = [];
  for (let i = 0, count = await chips.count(); i < count; i++) {
    const chip = chips.nth(i);
    const raw = (await chip.innerText({ timeout: 1200 }).catch(() => "")).trim();
    const marker = await chip.getAttribute("data-citation-index").catch(() => null)
      ?? await chip.getAttribute("data-source-index").catch(() => null)
      ?? raw.match(/^\[?(\d+)\]?$/)?.[1];
    const passage = await chip.locator("..").innerText({ timeout: 1500 }).catch(() => "");
    const result: Source = { kind: "citation", presentation: "card", url: "", title: raw,
      site: "", marker, passage, order: i + 1, snippet: "" };
    try {
      const direct = await chip.evaluate(el => el.getAttribute("data-citation-url")
        ?? (el instanceof HTMLAnchorElement ? el.href : el.querySelector("a[href]")?.getAttribute("href")));
      result.url = doubaoDestination(direct ?? "");
      if (!result.url) {
        await page.keyboard.press("Escape");
        await chip.hover({ timeout: 1800 }).catch(() => {});
        const pop = page.locator('.semi-popover-wrapper-show[role="tooltip"], [data-testid*="citation-popover"], [role="tooltip"]:has(a)').filter({ visible: true }).last();
        if (!(await pop.waitFor({ state: "visible", timeout: 800 }).then(() => true).catch(() => false)))
          await chip.click({ timeout: 1800 });
        await pop.waitFor({ state: "visible", timeout: 2500 });
        const title = pop.locator('[class^="title-"], [data-testid*="title"], a[href]').first();
        result.title = await title.innerText({ timeout: 1500 }).catch(() => raw);
        result.site = await pop.locator('[class*="footer-website-"], [data-testid*="site"]').first().innerText({ timeout: 600 }).catch(() => "");
        const href = await title.getAttribute("href", { timeout: 700 }).catch(() => null);
        result.url = doubaoDestination(href ?? "") || await clickedDoubaoLink(page,title);
      }
    } catch {
      // Keep visible metadata when a card cannot be opened or has no usable URL.
    }
    if (result.url) result.site ||= new URL(result.url).hostname;
    else result.issue = "正文引用 URL 缺失";
    sources.push(result);
  }
  // Some replies cite an explicit page URL as a rendered Markdown link.
  const inline = await answer.locator("a[href]").evaluateAll(anchors => anchors.flatMap(el => {
    const link = el as HTMLAnchorElement;
    const label = link.innerText.trim();
    const passage = link.closest("p,li")?.textContent?.trim() ?? "";
    if (!/^https?:\/\//i.test(label) && !/^(?:来源|出处|原文|参考(?:资料|链接)?)[：:]/u.test(passage)) return [];
    return [{ href: link.href, label, passage }];
  }));
  for (const item of inline) {
    const url = doubaoDestination(item.href);
    if (!url || sources.some(source => source.url === url && source.passage === item.passage)) continue;
    sources.push({kind:"citation",presentation:"inline-link",url,title:item.label,site:new URL(url).hostname,
      order:sources.length+1,snippet:"",passage:item.passage});
  }
  return sources;
}

/** Only links in the current answer or explicitly opened source panel are eligible. */
export async function extractSources(
  page: Page,
  p: Platform,
  answer: Locator,
  doubaoScope?: Locator,
): Promise<{
  sources: Source[];
  status: Capture["sourceStatus"];
  searched: boolean | null;
  evidence?: SourceEvidence;
}> {
  const sources: Source[] = [];
  if (p === "yuanbao") {
    const ai = page.locator('[data-conv-speaker="ai"]').last();
    const markers = await answer.locator("[data-idx-list]").evaluateAll((els) =>
      els.flatMap((el) =>
        (el.getAttribute("data-idx-list") || "")
          .split(",")
          .filter(Boolean)
          .map((marker) => ({
            marker,
            passage: (el.closest(".ybc-p") as HTMLElement)?.innerText || "",
          })),
      ),
    );
    const trigger = ai.locator('[data-toolbar-type="citation"]');
    if (!(await visible(trigger)))
      return {
        sources: [],
        status: markers.length ? "failed" : "none",
        searched: markers.length ? true : null,
      };
    await trigger.click();
    await page
      .locator("#chatReferenceList .hyc-common-markdown__ref_card")
      .first()
      .waitFor({ state: "visible", timeout: 7000 });
    const cards = await page
      .locator("#chatReferenceList .hyc-common-markdown__ref_card")
      .evaluateAll((els) =>
        els.map((el) => ({
          url: el.getAttribute("data-url") || "",
          title:
            (
              el.querySelector(
                ".hyc-common-markdown__ref_card-title",
              ) as HTMLElement
            )?.innerText || "",
          site:
            (
              el.querySelector(
                ".hyc-common-markdown__ref_card-foot__txt",
              ) as HTMLElement
            )?.innerText || "",
          snippet:
            (
              el.querySelector(
                ".hyc-common-markdown__ref_card-desc",
              ) as HTMLElement
            )?.innerText || "",
          marker: el.getAttribute("data-idx") || undefined,
        })),
      );
    for (const c of cards)
      if (c.url && c.title) {
        sources.push({
          ...c,
          kind: "search",
          order: sources.filter((s) => s.kind === "search").length + 1,
        });
        const cited = markers.filter((m) => m.marker === c.marker);
        if (cited.length)
          sources.push({
            ...c,
            kind: "citation",
            order: sources.filter((s) => s.kind === "citation").length + 1,
            passage: cited.map((m) => m.passage).join("\n"),
          });
      }
    const expected = Number(
      (await trigger.getAttribute("aria-label"))?.match(/\d+/)?.[0] || 0,
    );
    return {
      sources,
      status:
        cards.length &&
        (!expected || cards.length === expected) &&
        markers.every((m) => cards.some((c) => c.marker === m.marker))
          ? "extracted"
          : "failed",
      searched: true,
    };
  }
  if (p === "doubao") {
    const ai = answer.locator('xpath=ancestor::*[@data-testid="receive_message"][1]').first();
    const thread = page.getByTestId("message-list");
    const singleTurn = await page.locator(selectors.doubao.human).count() === 1 && await thread.count() === 1;
    const search = await doubaoSearchGroups(page, doubaoScope ?? (singleTurn ? thread : ai));
    sources.push(...search.sources);
    const citations = await doubaoCitations(page, ai.locator(doubaoBody));
    sources.push(...citations);
    const unresolved = citations.some(source => !source.url);
    const explicitEmpty = await visible(ai.getByText(/^(?:未联网搜索|未使用搜索|未引用任何来源)$/));
    const issue = search.issue || (!explicitEmpty && !search.groups.length && !sources.length && !unresolved
      ? "未确认是否有来源：未识别到搜索资料或正文引用。" : undefined);
    return {
      sources,
      status: issue || search.failed || unresolved ? "failed" : sources.length ? "extracted" : "none",
      searched: search.groups.length || sources.length || unresolved ? true : null,
      evidence: {
        reported: search.reported,
        tools: search.tools,
        visible: search.visibleCount,
        ...(search.groups.length ? { groups: search.groups } : {}),
        ...(issue ? { issue } : {}),
        citations: unresolved ? "unresolved" : sources.some(source => source.kind === "citation") ? "present" : "none",
      },
    };
  }
  const addLinks = async (scope: Locator, kind: Source["kind"]) => {
    const links = await scope
      .locator(
        kind === "citation"
          ? 'a[href]:has(.ds-markdown-cite), a[href][data-citation-index], [class*="citation"] a[href]'
          : "a[href]",
      )
      .evaluateAll((els) =>
        els.map((el) => {
          const a = el as HTMLAnchorElement;
          const parent =
            a.closest(
              '[class*="card"], [class*="item"], [class*="reference"]',
            ) || a;
          return {
            url: a.href,
            title: (a.innerText || a.getAttribute("title") || "").trim(),
            snippet: (parent as HTMLElement).innerText?.trim() || "",
            marker:
              a.getAttribute("aria-label") ||
              a.getAttribute("data-index") ||
              a.getAttribute("data-citation-index") ||
              undefined,
            passage: (a.closest("p, li") as HTMLElement)?.innerText,
          };
        }),
      );
    for (const link of links) {
      let u: URL;
      try {
        u = new URL(link.url);
      } catch {
        continue;
      }
      if (
        !["http:", "https:"].includes(u.protocol) ||
        /(^|\.)(doubao\.com|deepseek\.com|yuanbao\.tencent\.com)$/.test(
          u.hostname,
        )
      )
        continue;
      if (
        !link.title ||
        sources.some((s) => s.kind === kind && s.url === link.url)
      )
        continue;
      sources.push({
        kind,
        url: link.url,
        title: link.title,
        site: u.hostname,
        snippet: link.snippet.slice(0, 3000),
        marker: link.marker,
        passage: link.passage,
        order: sources.filter((s) => s.kind === kind).length + 1,
      });
    }
  };
  // Ordinary inline hyperlinks are visible answer links, but are not automatically search citations.
  const marks = answer.locator(
    '.ds-markdown-cite, [data-testid*="citation"], [class*="citation"], [class*="reference"]',
  );
  const markCount = await marks.count();
  if (markCount) await addLinks(answer, "citation");
  let trigger: Locator;
  if (p === "deepseek")
    trigger = page
      .locator(".ds-message")
      .last()
      .getByText(/^\d+ 个网页$/)
      .last();
  else if (p === "doubao")
    trigger = page
      .locator(
        '[data-testid*="search_reference"], [data-testid*="search_result"]',
      )
      .filter({ hasText: /来源|搜索|参考/ })
      .last();
  else
    trigger = page
      .locator(
        '[class*="search-ref"], [class*="searchRef"], [class*="reference"]',
      )
      .filter({ hasText: /来源|搜索|参考/ })
      .last();
  const hasTrigger = await visible(trigger);
  if (hasTrigger) {
    try {
      await trigger.click({ timeout: 5000 });
      await page.waitForTimeout(700);
    } catch {
      return { sources, status: "failed", searched: true };
    }
    if (p === "deepseek") {
      await page
        .locator(".search-view-card__title")
        .first()
        .waitFor({ state: "visible", timeout: 5000 });
      const cards = await page
        .locator("a:has(.search-view-card__title)")
        .evaluateAll((els) =>
          els.map((el) => ({
            url: (el as HTMLAnchorElement).href,
            title:
              (el.querySelector(".search-view-card__title") as HTMLElement)
                ?.innerText || "",
            snippet:
              (el.querySelector(".search-view-card__snippet") as HTMLElement)
                ?.innerText || "",
            marker:
              el.querySelector(".ds-markdown-cite")?.textContent || undefined,
            site:
              (
                el.querySelector(".site_logo_back")
                  ?.nextElementSibling as HTMLElement
              )?.innerText || "",
          })),
        );
      for (const card of cards)
        sources.push({
          ...card,
          kind: "search",
          order: sources.filter((s) => s.kind === "search").length + 1,
        });
      for (const s of sources.filter((s) => s.kind === "citation")) {
        const card = cards.find((c) => c.url === s.url);
        if (card) {
          s.title = card.title;
          s.snippet = card.snippet;
          s.site = card.site;
          s.marker = card.marker;
        }
      }
      const expected = Number(
        (await trigger.innerText()).match(/\d+/)?.[0] || 0,
      );
      if (
        (expected && cards.length !== expected) ||
        sources.some(
          (s) => s.kind === "citation" && !cards.some((c) => c.url === s.url),
        )
      )
        return { sources, status: "failed", searched: true };
    } else {
      const panel = page.locator(
        '[role="dialog"], [class*="search-reference"], [class*="search-result"], [class*="reference-panel"]',
      );
      if (await visible(panel)) await addLinks(panel, "search");
    }
  }
  if (sources.length) return { sources, status: "extracted", searched: true };
  return {
    sources,
    status: markCount || hasTrigger ? "failed" : "none",
    searched: markCount || hasTrigger ? true : null,
  };
}

export async function collect(
  page: Page,
  p: Platform,
  question: string,
  onPhase: (
    phase: string,
    details?: { mode: Capture["mode"]; model: string | null },
  ) => void,
  signal: AbortSignal,
  options: { allowAutoSearch: boolean; timeoutMs: number; beforeSubmit?: () => Promise<void> } =
    { allowAutoSearch: false, timeoutMs: 300000 },
): Promise<Capture> {
  const startedAt = new Date().toISOString();
  let submitted = false;
  const abort = () => {
    if (signal.aborted)
      throw new CollectorError(
        "任务已暂停，需核对原会话后继续",
        "cancelled",
        submitted,
      );
  };
  try {
    abort();
    onPhase("opening");
    await newConversation(page, p, signal);
    abort();
    onPhase("mode");
    const mode = await configureMode(page, p, options.allowAutoSearch);
    abort();
    await checkAccess(page);
    onPhase("mode_ready", mode);
    const input = page.locator(selectors[p].input).first();
    await input.fill(question);
    const value = await input.evaluate((el) =>
      el instanceof HTMLTextAreaElement
        ? el.value
        : (el as HTMLElement).innerText,
    );
    if (value.trim() !== question.trim())
      throw new CollectorError(
        "输入框中的问题与原文不一致，未提交",
        "selector",
      );
    await options.beforeSubmit?.();
    await checkAccess(page);
    abort();
    onPhase("submitting");
    submitted = true;
    await input.press("Enter");
    onPhase("submitted");
    const answer = currentAnswer(page,p);
    let previous = "",
      stable = 0,
      userConfirmed = false;
    const deadline = Date.now() + options.timeoutMs;
    while (Date.now() < deadline) {
      abort();
      await checkAccess(page);
      const text = await answerText(answer).catch(() => "");
      const generating =
        (await visible(page.locator(selectors[p].stop))) ||
        (p === "yuanbao" &&
          (await page
            .locator('[data-conv-speaker="ai"][data-conv-outputting="true"]')
            .count()) > 0);
      userConfirmed ||= (
        await page.locator(selectors[p].human).allInnerTexts()
      ).some((t) => normalizeQuestion(t) === normalizeQuestion(question));
      onPhase("submitted");
      stable = text && text === previous ? stable + 1 : 0;
      previous = text;
      // Require the platform completion signal as well as stable text.
      const done = await isComplete(page, p);
      if (text && stable >= 3 && !generating && done) break;
      await page.waitForTimeout(2000);
    }
    if (!previous || stable < 3 || Date.now() >= deadline)
      throw new CollectorError(
        "回答生成未确认完成，保留为未完成结果",
        "timeout",
        true,
        {
          answer: previous,
          conversationUrl: page.url(),
          startedAt,
          finishedAt: new Date().toISOString(),
          ...mode,
        },
      );
    if (
      previous.trim().length < 80 &&
      /^(服务器繁忙|服务繁忙|网络异常|请求失败|系统繁忙)/.test(previous.trim())
    )
      throw new CollectorError(
        "平台返回服务错误：" + previous.trim(),
        "uncertain",
        true,
      );
    const human = page.locator(selectors[p].human);
    const texts = await human.allInnerTexts();
    if (
      !userConfirmed &&
      !texts.some((t) => normalizeQuestion(t) === normalizeQuestion(question))
    )
      throw new CollectorError(
        "无法将回答与本次问题核对，需人工检查会话",
        "uncertain",
        true,
        { answer: previous, conversationUrl: page.url(), ...mode },
      );
    onPhase("extracting");
    const html = await answerHtml(answer);
    const extracted = await extractSources(page, p, answer).catch(() => ({
      sources: [] as Source[],
      status: "failed" as const,
      searched: null,
    }));
    mode.mode.searchTriggered = extracted.searched;
    if ("evidence" in extracted && extracted.evidence) mode.mode.sourceEvidence = extracted.evidence;
    return {
      answer: previous,
      html,
      sources: extracted.sources,
      sourceStatus: extracted.status,
      conversationUrl: page.url(),
      startedAt,
      finishedAt: new Date().toISOString(),
      ...mode,
    };
  } catch (e) {
    abort();
    if (!(e instanceof CollectorError) || e.kind === "mode" || e.kind === "selector") {
      try { await checkAccess(page); }
      catch (access) { if (access instanceof CollectorError) e = access; }
    }
    if (e instanceof CollectorError) {
      e.submitted ||= submitted;
      throw e;
    }
    throw new CollectorError(
      e instanceof Error ? e.message : String(e),
      submitted ? "uncertain" : "network",
      submitted,
    );
  }
}

export async function recoverExisting(
  page: Page,
  p: Platform,
  question: string,
  mode: Capture["mode"],
  model: string | null = null,
  startedAt = new Date().toISOString(),
  signal?: AbortSignal,
  timeoutMs = 300000,
): Promise<Capture> {
  await waitForChatInput(page, p, signal);
  await page.waitForTimeout(1500);
  await checkAccess(page);
  // Inputs can become visible before the SPA restores its conversation messages.
  const questionDeadline = Date.now() + Math.min(timeoutMs, 15000);
  let confirmed = false;
  while (Date.now() < questionDeadline) {
    if (signal?.aborted)
      throw new CollectorError("原会话恢复已中断", "cancelled", true);
    await checkAccess(page);
    let humans = await page.locator(selectors[p].human).allInnerTexts();
    const eligible = p === "doubao" ? humans.slice(-1) : humans;
    confirmed = eligible.some(t => normalizeQuestion(t) === normalizeQuestion(question));
    if (confirmed) break;
    if (p === "doubao") {
      const list = page.locator('[data-testid="message-list"]');
      if (await list.count())
        await list.evaluate((el) => {
          let node: HTMLElement | null = el as HTMLElement;
          while (node) {
            if (node.scrollHeight > node.clientHeight + 10) node.scrollTop = 0;
            node = node.parentElement;
          }
        });
    }
    await page.waitForTimeout(1000);
  }
  if (!confirmed)
    throw new CollectorError(
      "原会话中无法核对问题原文，不能自动恢复",
      "uncertain",
      true,
    );
  const answer = currentAnswer(page,p);
  const deadline = Date.now() + timeoutMs;
  let text = "",
    previous = "",
    stable = 0;
  while (Date.now() < deadline) {
    if (signal?.aborted)
      throw new CollectorError("原会话恢复已中断", "cancelled", true);
    await checkAccess(page);
    if (await answer.count()) {
      text = await answerText(answer);
      const complete = await isComplete(page, p);
      if (
        complete &&
        text &&
        text === previous &&
        !(await visible(page.locator(selectors[p].stop)))
      )
        stable++;
      else stable = 0;
      previous = text;
      if (stable >= 2) break;
    }
    await page.waitForTimeout(1500);
  }
  if (stable < 2)
    throw new CollectorError("原会话未在等待时间内完成", "timeout", true);
  if (signal?.aborted)
    throw new CollectorError("原会话恢复已中断", "cancelled", true);
  const extracted = await extractSources(page, p, answer).catch(() => ({
    sources: [] as Source[],
    status: "failed" as const,
    searched: null,
  }));
  return {
    answer: text,
    html: await answerHtml(answer),
    sources: extracted.sources,
    sourceStatus: extracted.status,
    mode: { ...mode, searchTriggered: extracted.searched, ...("evidence" in extracted && extracted.evidence ? { sourceEvidence: extracted.evidence } : {}) },
    model,
    conversationUrl: page.url(),
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

/** Locate the archived reply in the original conversation without sending another question. */
export async function readArchivedDoubaoSources(page: Page, task: Task) {
  const answers = page.locator(doubaoReply);
  const messages = page.locator(selectors.doubao.human).or(answers);
  const originalUrl = new URL(task.conversation_url!);
  const deadline = Date.now() + 12000;
  do {
    await checkAccess(page);
    const currentUrl = new URL(page.url());
    if (currentUrl.origin !== originalUrl.origin || currentUrl.pathname !== originalUrl.pathname)
      throw new Error("未能打开保存的豆包原会话");
    const turns = await messages.evaluateAll((elements, {humanSelector,bodySelector}) =>
      elements.map(el => {
        const human = el.matches(humanSelector);
        const parts = human ? [(el as HTMLElement).innerText]
          : [...el.querySelectorAll<HTMLElement>(bodySelector)].map(part => part.innerText).filter(text => text.trim());
        return {human,parts};
      }), {humanSelector:selectors.doubao.human,bodySelector:doubaoBody});
    let question = "";
    let answerIndex = 0;
    const matching: number[] = [];
    for (const turn of turns) {
      if (turn.human) question = normalizeQuestion(turn.parts.join(""));
      else {
        const prior = normalizeQuestion(task.answer!);
        if (question === normalizeQuestion(task.question_text) &&
            (normalizeQuestion(turn.parts.join("")) === prior || normalizeQuestion(turn.parts.at(-1) ?? "") === prior)) matching.push(answerIndex);
        answerIndex++;
      }
    }
    if (matching.length > 1) throw new Error("原会话中存在多个相同回答，无法唯一核对");
    if (matching.length === 1 && !(await visible(page.locator(selectors.doubao.stop)))) {
      const answer = answers.nth(matching[0]).locator(doubaoBody);
      return { ...(await extractSources(page, "doubao", answer)), answer:await answerText(answer), html:await answerHtml(answer) };
    }
    await page.waitForTimeout(300);
  } while (Date.now() < deadline);
  throw new Error("无法在原会话中核对这条已保存的回答");
}
