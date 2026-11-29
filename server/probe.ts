import { Doubao } from "./doubao.js";

const question = process.argv.slice(2).join(" ").trim();
if (!question) {
  console.error('用法：npm run probe -- "测试问题"');
  process.exit(1);
}
const collector = new Doubao();
try {
  const status = await collector.login();
  if (status !== "ready") throw new Error("请先在 SeeGeo 面板打开豆包登录窗口并完成登录，再关闭服务后重试");
  const result = await collector.fresh(question,AbortSignal.timeout(300000),() => {});
  console.log(JSON.stringify(result,null,2));
  if (result.sourceStatus === "failed") process.exitCode = 2;
} finally {
  await collector.close();
}
