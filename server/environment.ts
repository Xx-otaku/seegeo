import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { release } from "node:os";
import type { CDPSession, Page } from "playwright";
import packageInfo from "../package.json" with { type: "json" };

export const networkSetting = "captureNetwork";
export const networkProvider = "ipapi.co";
export const networkEndpoint = "https://ipapi.co/json/";

function osVersion() {
  if (process.platform === "darwin") {
    try { return execFileSync("/usr/bin/sw_vers", ["-productVersion"], { encoding:"utf8", timeout:1000 }).trim(); }
    catch { return null; }
  }
  return release();
}

const system = {
  name: ({ darwin:"macOS", win32:"Windows", linux:"Linux" } as Record<string,string>)[process.platform] ?? process.platform,
  version: osVersion(),
};

export type Network = {
  status: "disabled" | "unavailable" | "recorded";
  provider?: string;
  checkedAt?: string;
  ip?: string;
  country?: string;
  region?: string;
  city?: string;
};

export type CaptureEnvironment = {
  observedAt: string;
  timeZone: string | null;
  client: "豆包网页版";
  seegeoVersion: string;
  os: typeof system;
  browser: string | null;
  modelName: string | null;
  modelVersion: string | null;
  modelStatus: "visible" | "undisclosed" | "unavailable";
  answerMode: string | null;
  network: Network;
};

async function readBrowser(page: Page) {
  const session = await page.context().newCDPSession(page);
  try { return (await session.send("Browser.getVersion")).product; }
  finally { await session.detach().catch(() => {}); }
}

export async function readDoubaoModel(page: Page) {
  const control = page.locator('[data-testid="chat_input_action_model"]');
  try {
    const [label,ariaLabel,title] = await control.evaluate(element => [
      (element as HTMLElement).innerText.trim(),element.getAttribute("aria-label"),element.getAttribute("title"),
    ],undefined,{timeout:1500});
    // The mode label alone does not identify the model. Read explicitly labelled metadata only.
    const labels = [label,ariaLabel,title].flatMap(value => value?.split(/[\n；;]/) ?? []);
    const published = (field: RegExp) => labels.map(value => value.trim().match(field)?.[1]?.trim()).find(Boolean) ?? null;
    const modelName = published(/^(?:模型名称|模型)\s*[:：]\s*(.+)$/u);
    const modelVersion = published(/^(?:模型版本|版本)\s*[:：]\s*(.+)$/u);
    return { answerMode:label?.split("\n")[0] || null,modelName,modelVersion,
      modelStatus:modelName || modelVersion ? "visible" as const : "undisclosed" as const };
  } catch {
    return {answerMode:null,modelName:null,modelVersion:null,modelStatus:"unavailable" as const};
  }
}

async function readNetwork(page: Page, signal: AbortSignal): Promise<Network> {
  const metadata = {provider:networkProvider,checkedAt:new Date().toISOString()};
  let tab: Page | undefined;
  let session: CDPSession | undefined;
  let targetId: string | undefined;
  const close = () => { void tab?.close().catch(() => {}); };
  const deadline = AbortSignal.any([signal,AbortSignal.timeout(3500)]);
  deadline.addEventListener("abort",close,{once:true});
  try {
    deadline.throwIfAborted();
    const context = page.context();
    session = await context.newCDPSession(page);
    const {targetInfo} = await session.send("Target.getTargetInfo");
    deadline.throwIfAborted();
    const url = `about:blank#seegeo-network-${randomUUID()}`;
    const opened = context.waitForEvent("page", {
      predicate: candidate => candidate.url() === url,
      timeout: 3500,
    }).catch(() => undefined);
    ({targetId} = await session.send("Target.createTarget", {url,background:true,browserContextId:targetInfo.browserContextId}));
    tab = await opened;
    if (!tab) throw new Error("未打开后台 IP 查询页");
    deadline.throwIfAborted();
    const response = await tab.goto(networkEndpoint,{waitUntil:"domcontentloaded",timeout:3000});
    if (!response?.ok() || response.url() !== networkEndpoint) throw new Error("IP 查询不可用");
    const data = await response.json();
    if (data.error || typeof data.ip !== "string" || !isIP(data.ip)) throw new Error("IP 查询不可用");
    const value = (key: string) => typeof data[key] === "string" ? data[key].trim().slice(0,100) || undefined : undefined;
    return { ...metadata,status:"recorded",ip:data.ip,country:value("country_name"),region:value("region"),city:value("city") };
  } catch {
    return { ...metadata,status:"unavailable" };
  } finally {
    deadline.removeEventListener("abort",close);
    if (tab) await tab.close().catch(() => {});
    else if (targetId) await session?.send("Target.closeTarget", {targetId}).catch(() => {});
    await session?.detach().catch(() => {});
  }
}

export async function observeEnvironment(page: Page, signal: AbortSignal, enabled: boolean): Promise<CaptureEnvironment> {
  const observedAt = new Date().toISOString();
  const [browser, model, network, timeZone] = await Promise.all([
    readBrowser(page).catch(() => null),readDoubaoModel(page),
    enabled ? readNetwork(page,signal) : Promise.resolve({status:"disabled"} as const),
    page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone).catch(() => null),
  ]);
  return { observedAt,timeZone,client:"豆包网页版",
    seegeoVersion:packageInfo.version,os:system,browser,...model,network };
}
