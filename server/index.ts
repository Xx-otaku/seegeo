import { appFor } from "./api.js";
import { port } from "./config.js";
import { Data } from "./data.js";
import { Doubao } from "./doubao.js";
import { networkSetting } from "./environment.js";
import { Libraries } from "./libraries.js";
import { Queue } from "./queue.js";

const data = new Data();
const libraries = new Libraries(data);
const queue = new Queue(data,libraries,new Doubao(undefined,() => data.getSetting<boolean>(networkSetting) === true));
const app = await appFor(data,libraries,queue,port);
try {
  await app.listen({host:"127.0.0.1",port});
  queue.start();
  console.log(`seegeo 已启动：http://127.0.0.1:${port}`);
} catch (error) {
  await app.close();
  data.close();
  throw error;
}
let closing = false;
async function stop() {
  if (closing) return;
  closing = true;
  await queue.stop();
  await app.close();
  data.close();
}
process.on("SIGINT",() => void stop());
process.on("SIGTERM",() => void stop());
