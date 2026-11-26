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
export async function checkAccess(page: Page) {
  if (/sign_in|login|passport/.test(new URL(page.url()).pathname))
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
    return (
      (await page
        .locator(selectors[p].answer)
        .last()
        .getAttribute("data-streaming")) === "false" &&
      (await visible(
        page
          .locator('[data-testid="receive_message"]')
          .last()
          .locator('[data-testid="message_action_copy"]'),
      ))
    );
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
async function newConversation(page: Page, p: Platform) {
  await page.goto(platformUrls[p], {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });
  await page
    .locator(selectors[p].input)
    .first()
    .waitFor({ state: "visible", timeout: 30000 })
    .catch(async () => {
      await checkAccess(page);
      throw new CollectorError("找不到聊天输入框，请检查平台页面", "selector");
    });
  await checkAccess(page);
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
  await page.locator(selectors[p].input).first().waitFor({ state: "visible" });
  await page.waitForTimeout(800);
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
const doubaoToolLabel = /^工具执行完成$/;
const doubaoSearchLinks = "a[data-thinking-box-tool-call], button[data-thinking-box-tool-call]";

function doubaoDestination(href: string) {
  try {
    let url = new URL(href);
    if (url.hostname === "link.wtturl.cn") {
      const target = url.searchParams.get("target");
      if (target) url = new URL(target);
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
  let sameTabUrl = "";
  const preserveConversation = (route: Route) => {
    const request = route.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame() &&
        new URL(request.url()).origin !== origin) {
      sameTabUrl = request.url();
      return route.abort();
    }
    return route.fallback();
  };
  await page.route("**/*", preserveConversation);
  try {
    const redirect = page.context().waitForEvent("request", {
      predicate: req => req.isNavigationRequest() && req.url().startsWith("https://link.wtturl.cn/"),
      timeout,
    }).then(req => req.url()).catch(() => "");
    const popupResult = page.waitForEvent("popup", { timeout }).catch(() => null);
    const clicked = await control.click({ timeout }).then(() => true).catch(() => false);
    const [redirectUrl, popup] = await Promise.all([redirect, popupResult]);
    try {
      if (!clicked) return "";
      if (sameTabUrl || redirectUrl) return doubaoDestination(sameTabUrl || redirectUrl);
      if (!popup || popup.isClosed()) return "";
      await popup.waitForURL(url => /^https?:$/.test(url.protocol), { timeout, waitUntil: "commit" });
      return doubaoDestination(popup.url());
    } catch {
      return "";
    } finally {
      if (popup && !popup.isClosed()) await popup.close().catch(() => {});
    }
  } finally {
    await page.unroute("**/*", preserveConversation).catch(() => {});
  }
}

async function doubaoSearchGroups(page: Page, ai: Locator) {
  const headings = ai.getByText(doubaoSearchLabel).filter({ visible: true });
  const tools = ai.getByText(doubaoToolLabel).filter({ visible: true });
  const duration = ai.getByText(doubaoDuration).filter({ visible: true });
  const keywords = ai.getByText(doubaoKeyword).filter({ visible: true });
  const links = ai.locator(`${doubaoSearchLinks}, a[href], [role="link"]`).filter({ visible: true });
  const boundaries = ai.getByTestId("message_text_content").filter({ visible: true });
  const snapshot = async () => {
    const visibleLinks = await links.elementHandles();
    try {
      return await headings.or(links).or(keywords).or(tools).or(boundaries).evaluateAll((elements, { searchLabel, keywordLabel, cardSelector, visibleLinks }) => {
        const pattern = new RegExp(searchLabel, "u");
        const keywordPattern = new RegExp(keywordLabel, "u");
        const groups: {
          reported: number;
          keywords: string[];
          cards: { linkIndex: number; href: string; title: string; position: number; keywords: string[] }[];
        }[] = [];
        let active: typeof groups[number] | undefined;
        let pendingKeywords: string[] = [];
        let cardKeywords: string[] = [];
        let pastBody = false;
        for (const element of elements) {
          const text = (element as HTMLElement).innerText?.trim() || "";
          const linkIndex = visibleLinks.indexOf(element);
          if (linkIndex >= 0 && !pattern.test(text.normalize("NFKC")) && text !== "工具执行完成" && !keywordPattern.test(text)) {
            if (!active) continue;
            const number = text.match(/^([\d０-９]+)[.．、]\s*/u);
            if (!element.matches(cardSelector) && (pastBody || !((pendingKeywords.length || cardKeywords.length) && number))) continue;
            const href = element.getAttribute("href")?.trim();
            const position = Number(number?.[1]?.normalize("NFKC")) || active.cards.length + 1;
            if (pendingKeywords.length) {
              cardKeywords = pendingKeywords;
              pendingKeywords = [];
            }
            active.cards.push({
              linkIndex,
              href: href && !href.startsWith("#") && element instanceof HTMLAnchorElement ? element.href : "",
              title: text.slice(number?.[0].length ?? 0),
              position,
              keywords: cardKeywords,
            });
          } else if (element.matches('[data-testid="message_text_content"]')) {
            pastBody = true;
          } else if (text === "工具执行完成") {
            active = undefined;
          } else {
            const reported = Number(text.normalize("NFKC").match(pattern)?.[1]);
            if (Number.isFinite(reported)) {
              active = { reported, keywords: [], cards: [] };
              groups.push(active);
              pendingKeywords = [];
              cardKeywords = [];
              pastBody = false;
            } else if (active && keywordPattern.test(text)) {
              const keyword = text.slice(1, -1).trim();
              if (!active.keywords.includes(keyword)) active.keywords.push(keyword);
              if (!pendingKeywords.includes(keyword)) pendingKeywords.push(keyword);
            }
          }
        }
        return groups;
      }, { searchLabel: doubaoSearchLabel.source, keywordLabel: doubaoKeyword.source, cardSelector: doubaoSearchLinks, visibleLinks });
    } finally {
      await Promise.all(visibleLinks.map(link => link.dispose()));
    }
  };

  let issue: string | undefined;
  const expand = async (control: Locator, revealed: Locator) => {
    if ((await control.evaluate(el => el.closest("[aria-expanded]")?.getAttribute("aria-expanded"), undefined, { timeout: 2000 })) !== "true")
      await control.click({ timeout: 2000 });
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
    try {
      await expand(tools.first(), headings);
    } catch {
      issue = "未确认是否有来源：工具面板未显示可识别的搜索组。";
    }
  }

  const groups = await snapshot();
  const sources = new Map<string, Source>();
  const evidence: SearchGroupEvidence[] = [];
  for (const [index, group] of groups.entries()) {
    let current = (await snapshot())[index] || group;
    let groupIssue: string | undefined;
    if (group.reported && !current.cards.length) {
      try {
        const heading = headings.nth(index);
        if ((await heading.evaluate(el => el.closest("[aria-expanded]")?.getAttribute("aria-expanded"), undefined, { timeout: 2000 })) !== "true")
          await heading.click({ timeout: 2000 });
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
      if (!url && card.title) url = await clickedDoubaoLink(page, links.nth(card.linkIndex));
      if (!url || !card.title) {
        entry.missing.push({ position: card.position, title: card.title, keywords: card.keywords });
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
          site: new URL(url).hostname, snippet: "", order: sources.size + 1,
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
    issue,
    failed: !!issue || evidence.some(group => group.issue || group.missing.length),
  };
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
    const ai = answer.locator('xpath=ancestor::*[@data-testid="receive_message"][1]');
    const thread = page.getByTestId("message-list");
    const singleTurn = await page.locator(selectors.doubao.human).count() === 1 && await thread.count() === 1;
    const search = await doubaoSearchGroups(page, doubaoScope ?? (singleTurn ? thread : ai));
    sources.push(...search.sources);
    // Inline Doubao source chips have no URL attributes. Their popovers are inspected separately.
    const chips = answer.locator('span[class*="container-sWvQla"]');
    let unresolved = false;
    for (let i = 0; i < (await chips.count()); i++) {
      await page.mouse.click(5, 5);
      await page.waitForTimeout(500);
      await chips.nth(i).hover();
      await page.waitForTimeout(700);
      const pop = page
        .locator('.semi-popover-wrapper-show[role="tooltip"]')
        .last();
      try {
        if (!(await visible(pop))) await chips.nth(i).click();
        await pop.waitFor({ state: "visible", timeout: 3000 });
        await page.waitForTimeout(400);
        const title = await pop.locator('[class^="title-"]').innerText();
        const site = await pop
          .locator('[class*="footer-website-"]')
          .innerText()
          .catch(() => "");
        const url = await clickedDoubaoLink(page, pop.locator('[class^="title-"]'));
        if (!url) throw new Error("来源链接未公开");
        const passage = await chips.nth(i).locator("..").innerText();
        if (!sources.some((s) => s.kind === "citation" && s.url === url))
          sources.push({
            url,
            title,
            site,
            snippet: "",
            marker: search.groups.length === 1 ? search.sources.find(source => source.url === url)?.marker : undefined,
            kind: "citation",
            order: sources.filter((s) => s.kind === "citation").length + 1,
            passage,
          });
      } catch {
        unresolved = true;
      }
    }
    const issue = search.issue || (!search.groups.length && !sources.length && !unresolved
      ? "未确认是否有来源：未识别到搜索资料或正文引用。" : undefined);
    return {
      sources,
      status: issue || search.failed || unresolved ? "failed" : sources.length ? "extracted" : "none",
      searched: search.groups.length || sources.length || unresolved ? true : null,
      evidence: {
        reported: search.reported,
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
  options = { allowAutoSearch: false, timeoutMs: 300000 },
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
    await newConversation(page, p);
    abort();
    onPhase("mode");
    const mode = await configureMode(page, p, options.allowAutoSearch);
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
    abort();
    onPhase("submitting");
    submitted = true;
    await input.press("Enter");
    onPhase("submitted");
    const answer = page.locator(selectors[p].answer).last();
    let previous = "",
      stable = 0,
      userConfirmed = false;
    const deadline = Date.now() + options.timeoutMs;
    while (Date.now() < deadline) {
      abort();
      await checkAccess(page);
      const text = await answer.innerText({ timeout: 1000 }).catch(() => "");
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
      // A platform completion toolbar is required; text stability alone is insufficient.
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
    const html = await answer.innerHTML();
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
  await page
    .locator(selectors[p].input)
    .first()
    .waitFor({ state: "visible", timeout: 30000 });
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
    confirmed = humans.some(
      (t) => normalizeQuestion(t) === normalizeQuestion(question),
    );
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
  const answer = page.locator(selectors[p].answer).last();
  const deadline = Date.now() + timeoutMs;
  let text = "",
    previous = "",
    stable = 0;
  while (Date.now() < deadline) {
    if (signal?.aborted)
      throw new CollectorError("原会话恢复已中断", "cancelled", true);
    await checkAccess(page);
    if (await answer.count()) {
      text = await answer.innerText();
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
    html: await answer.innerHTML(),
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
  const answers = page.locator(selectors.doubao.answer);
  const messages = page.locator(selectors.doubao.human).or(answers);
  const originalUrl = new URL(task.conversation_url!);
  const deadline = Date.now() + 12000;
  do {
    await checkAccess(page);
    const currentUrl = new URL(page.url());
    if (currentUrl.origin !== originalUrl.origin || currentUrl.pathname !== originalUrl.pathname)
      throw new Error("未能打开保存的豆包原会话");
    const turns = await messages.evaluateAll((elements, humanSelector) =>
      elements.map(el => ({
        human: el.matches(humanSelector),
        text: (el as HTMLElement).innerText,
      })), selectors.doubao.human);
    let question = "";
    let answerIndex = 0;
    const matching: number[] = [];
    for (const turn of turns) {
      if (turn.human) question = normalizeQuestion(turn.text);
      else {
        if (question === normalizeQuestion(task.question_text) &&
            normalizeQuestion(turn.text) === normalizeQuestion(task.answer!)) matching.push(answerIndex);
        answerIndex++;
      }
    }
    if (matching.length > 1) throw new Error("原会话中存在多个相同回答，无法唯一核对");
    if (matching.length === 1 && !(await visible(page.locator(selectors.doubao.stop))))
      return extractSources(page, "doubao", answers.nth(matching[0]));
    await page.waitForTimeout(300);
  } while (Date.now() < deadline);
  throw new Error("无法在原会话中核对这条已保存的回答");
}
