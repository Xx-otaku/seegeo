import "./style.css";
import {message} from "./core.js";
import {libraries} from "./libraries.js";
import {tasks} from "./tasks.js";
import {doubao} from "./doubao.js";
import {data} from "./data.js";

import {publication} from "./publication.js";

const pages={libraries,tasks,doubao,data,publication};
const routes=[...document.querySelectorAll("nav a")];
const target=document.querySelector("#content");
let generation=0;
async function render() {
  const key=location.hash.slice(1).split("?")[0];
  const route=Object.hasOwn(pages,key) ? key : "libraries";
  const current=++generation;
  const view=document.createElement("div");
  message("",true);
  for(const a of routes) {
    const active=a.hash==="#"+route;
    if(active) document.querySelector("h1").textContent=a.textContent;
    if(active) a.setAttribute("aria-current","page"); else a.removeAttribute("aria-current");
  }
  try {
    await pages[route](view,render);
    if(generation===current) target.replaceChildren(view);
  } catch(error) {
    if(generation===current) {
      target.replaceChildren();
      message(error.message,true);
    }
  }
}
window.addEventListener("hashchange",()=>{message("");void render()});
void render();
