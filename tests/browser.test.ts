import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { BrowserContext } from "playwright";
import { BrowserPool } from "../server/browser.js";
import { Doubao } from "../server/doubao.js";
import type { Task } from "../server/types.js";

test("Doubao reuses a visible workspace, raises the original challenge, and resets in place",async()=>{
  const events: string[] = [];
  const profiles = new Set<string>();
  let live = false;
  let challenge = true;
  let loggedOut = false;
  let stopAfterNavigation = false;
  const finishedVerification = new Error("stop after navigation for this test");
  const conversation = "https://www.doubao.com/chat/example";
  const pool = new BrowserPool(async (profile, options) => {
    assert.equal(live,false,"a persistent profile must only have one live context");
    live = true;
    profiles.add(profile);
    const mode = options?.headless ? "hidden" : "visible";
    events.push("launch "+mode);
    let url = "about:blank";
    let closed = false;
    const emitter = new EventEmitter();
    const locator = (shown: boolean) => ({first:()=>({isVisible:async()=>shown})});
    const page = {
      isClosed:()=>closed, url:()=>url,
      goto:async (value:string)=>{
        events.push("navigate "+mode+" "+value);
        url=loggedOut && value===conversation ? "https://www.doubao.com/chat/?from_logout=1" : value;
        if (stopAfterNavigation) throw finishedVerification;
      },
      bringToFront:async()=>{events.push("foreground "+mode);},
      locator:(query:string)=>locator(query.includes("captcha") ? challenge : !challenge),
      getByRole:()=>({filter:()=>locator(false)}),
    };
    return Object.assign(emitter,{
      pages:()=>[page],
      close:async()=>{
        await new Promise(resolve=>setImmediate(resolve));
        events.push("close "+mode);
        live = false;
        closed = true;
        emitter.emit("close");
      },
    }) as unknown as BrowserContext;
  });
  const doubao = new Doubao(pool);
  const run = () => doubao.restore({} as Task,conversation,new AbortController().signal,false);
  try {
    await assert.rejects(run(),{kind:"verification"});
    assert.deepEqual(events,["launch visible","navigate visible "+conversation]);
    assert.equal(await doubao.login(),"verification");
    assert.deepEqual(events.slice(-2),["navigate visible "+conversation,"foreground visible"]);
    challenge=false;
    assert.equal(await doubao.check(),"ready");
    loggedOut=true;
    await assert.rejects(run(),{kind:"login"});
    assert.equal(await doubao.login(),"ready");
    assert.deepEqual(events.slice(-2),["navigate visible https://www.doubao.com/chat/","foreground visible"]);
    loggedOut=false;
    stopAfterNavigation=true;
    await assert.rejects(run(),error=>error===finishedVerification);
    await assert.rejects(run(),error=>error===finishedVerification);
    stopAfterNavigation=false;
    await doubao.interrupt();
    assert.deepEqual(events.slice(-3),["navigate visible "+conversation,"navigate visible "+conversation,"navigate visible about:blank"]);
    assert.equal(events.filter(event=>event.startsWith("launch")).length,1);
    assert.equal(events.filter(event=>event.startsWith("foreground")).length,2);
    assert.equal(profiles.size,1);
  } finally { await doubao.close(); }
});
