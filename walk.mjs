// walk.mjs COMMANDS: types the commands of the list as they stand there, on a fresh computer, then uses WHEEL once.
// Replaced are only the words that stand for a value of the reader: CONFIG_DIR, 名前, パスワード.
// Added is only -e WHEEL_USE_HTTP=1, for a trial on one's own computer without a certificate.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const { SOURCE_REPO, SOURCE_BRANCH, SOURCE_TREE } = process.env;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "walk-"));
const CONFIG = path.join(work, "wheel-config");
const [user, password] = ["reader", randomBytes(12).toString("hex")];
const base = "http://localhost:8089";
fs.mkdirSync("out", { recursive: true });
const lines = [];
const hidden = [[password, "(password)"]]; // blanked in the console and in the log file
const say = (raw)=>{ const text = hidden.reduce((t, [value, word])=>t.replaceAll(value, word), raw); console.log(text); lines.push(text); fs.writeFileSync("out/walk.log", lines.join("\n") + "\n"); };
if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${password}`);
const check = (name, ok, detail = "")=>{ say(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`); if (!ok) throw new Error(name); };

function type(command, cwd) {
  say(`$ ${command}`);
  const start = Date.now();
  const r = spawnSync("bash", ["-c", command], { cwd, encoding: "utf8", maxBuffer: 1 << 28 });
  const said = (r.stdout + r.stderr).trimEnd().split("\n").slice(-6).map((l)=>`    ${l.slice(0, 200)}`).join("\n");
  say(`${said}\n    (exit ${r.status}, ${Math.round((Date.now() - start) / 1000)} s)`);
  check("the command ends without an error", r.status === 0);
  return r.stdout.trim();
}
async function until(name, ask, seconds) {
  const start = Date.now();
  while (Date.now() - start < seconds * 1000) {
    if (await ask().catch(()=>false)) return check(name, true, `after ${Math.round((Date.now() - start) / 1000)} s`);
    await new Promise((r)=>setTimeout(r, 1000));
  }
  say(spawnSync("docker", ["logs", "--tail", "40", "wheel"], { encoding: "utf8" }).stdout);
  check(name, false, `not within ${seconds} s`);
}

// "# step N" and the command below it
const steps = {};
for (const part of fs.readFileSync(process.argv[2], "utf8").split(/^# step /m).slice(1)) {
  const [number, ...body] = part.trimEnd().split("\n");
  steps[Number(number)] = body.join("\n");
}
check("commands for the steps 1, 3, 4, 5 and 7", Object.keys(steps).join() === "1,3,4,5,7");
const command = (i)=>steps[i].replaceAll("CONFIG_DIR", CONFIG).replaceAll("名前", user).replaceAll("パスワード", password);

type(`git clone -q -b ${SOURCE_BRANCH} ${SOURCE_REPO} source`, work);
const source = path.join(work, "source");
check("the source is the expected version", type("git rev-parse HEAD^{tree}", source) === SOURCE_TREE);

say("\nstep 1"); type(command(1), source);
say("\nstep 2"); type(`mkdir ${CONFIG}`, source);
say("\nstep 3"); type(command(3), source);
const token = fs.readFileSync(path.join(CONFIG, "mcp-token"), "utf8").trim();
hidden.push([token, "(token)"]);
if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${token}`);
say("\nstep 4"); type(command(4).replace(/\n( *)wheel:ai$/, "\n$1-e WHEEL_USE_HTTP=1 \\\n$1wheel:ai"), source);
await until("WHEEL answers", async ()=>(await fetch(base)).ok, 90);
say("\nstep 5"); type(command(5), source);

say("\nstep 6");
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: "ja-JP", colorScheme: "light" });
const page = await context.newPage();
async function login() {
  await page.goto(base);
  await page.waitForURL(/\/login$/);
  await page.locator('[data-cy="username"] input').fill(user);
  await page.locator('[data-cy="password"] input').fill(password);
  await page.screenshot({ path: "out/login.png" });
  await page.locator('[data-cy="submit"] button').click();
  await page.waitForURL((url)=>!/\/login/.test(url.pathname));
}
try {
  await login();
  await page.waitForLoadState("networkidle").catch(()=>{});
  await page.screenshot({ path: "out/first-page.png" });
  check("the first page opens after signing in", true, page.url());

  // a small workflow, asked for through the address that an AI agent uses
  let session, id = 0;
  const post = async (body)=>{
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", "Accept": "application/json, text/event-stream", "Authorization": `Bearer ${token}`, ...(session ? { "Mcp-Session-Id": session } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", ...body }) });
    session ??= r.headers.get("mcp-session-id") ?? undefined;
    const text = await r.text();
    if (!r.ok) throw new Error(`/mcp answered ${r.status}`);
    const found = text.split("\n").filter((l)=>l.startsWith("data:")).map((l)=>l.slice(5)).concat(text.startsWith("{") ? [text] : []).filter((l)=>l.trim()).map((l)=>JSON.parse(l));
    return found.find((m)=>m.id === body.id);
  };
  const call = async (name, args)=>{
    const { result, error } = await post({ id: ++id, method: "tools/call", params: { name, arguments: args } });
    if (error || result.isError) throw new Error(`${name}: ${JSON.stringify(error ?? result.content).slice(0, 400)}`);
    return JSON.parse(result.content[0].text);
  };
  check("a wrong token is refused", (await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer wrong" }, body: "{}" })).status === 401);
  await post({ id: ++id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "install-walk", version: "1" } } });
  await post({ method: "notifications/initialized" });
  const project = (await call("project_create", { name: "install_walk" })).id;
  const { refs } = await call("workflow_apply_batch", { project, operations: [
    { op: "add_component", ref: "numbers", type: "task", name: "numbers", pos: { x: 300, y: 150 } },
    { op: "write_file", id: "$numbers", filename: "run.sh", content: "#!/bin/bash\nseq 1 100 > numbers.txt\n" },
    { op: "update_component", id: "$numbers", props: { script: "run.sh" } },
    { op: "add_output_file", id: "$numbers", name: "numbers.txt" },
    { op: "add_component", ref: "total", type: "task", name: "total", pos: { x: 300, y: 350 } },
    { op: "write_file", id: "$total", filename: "run.sh", content: "#!/bin/bash\nawk '{ s += $1 } END { print s }' numbers.txt > total.txt\n" },
    { op: "update_component", id: "$total", props: { script: "run.sh" } },
    { op: "add_input_file", id: "$total", name: "numbers.txt" },
    { op: "add_file_link", src: "$numbers", src_file: "numbers.txt", dst: "$total", dst_file: "numbers.txt" }
  ] });
  await call("project_run", { project });
  const end = await call("project_wait", { project, timeout_s: 120 });
  check("the small workflow ends", end.state === "finished", `state ${end.state}`);
  const total = (await call("component_read_file", { project, component_id: refs.total, filename: "total.txt" })).content.trim();
  check("the sum of 1 to 100 is right", total === "5050", total);

  say("\nstep 7");
  const [stop, start] = command(7).split("\n");
  type(stop, source);
  check("WHEEL has stopped", await fetch(base).then(()=>false, ()=>true));
  type(start, source);
  await until("WHEEL answers again", async ()=>(await fetch(base)).ok, 90);
  await context.clearCookies();
  await login();
  await page.getByText("install_walk").first().waitFor();
  await page.screenshot({ path: "out/after-restart.png" });
  check("the user and the project are still there", true);
  say("\nWALK COMPLETE");
} finally {
  await browser.close();
}
