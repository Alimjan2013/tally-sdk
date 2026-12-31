/**
 * Puts the trial on the real Cloudflare, sees how it does there, and takes it away again. About three minutes.
 *
 *   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… node test/cloudflare/trial/trial.mjs
 *
 * It makes a Worker and a bucket, both called tally-trial, with made-up data, and touches nothing else.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const token = randomUUID();
if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${token}`);
const wrangler = (...args) => execFileSync("npx", ["wrangler", ...args], { cwd: here, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const deploy = (...args) => /https:\/\/\S+\.workers\.dev/.exec(wrangler("deploy", "--var", `TOKEN:${token}`, ...args))[0];
/** The second deploy: objects at work may run on for half a minute instead of Cloudflare's five. */
const config = JSON.parse(readFileSync(`${here}/wrangler.jsonc`, "utf8").replace(/^\s*\/\/.*$/gm, ""));
config.durable_objects.code_update_strategy = { mode: "deferred", max_delay: 30 };
writeFileSync(`${here}/upgrade.jsonc`, JSON.stringify(config));
const wait = (s) => new Promise((r) => setTimeout(r, s * 1000));
const say = (what, o) => console.log(`RESULT ${what} ${JSON.stringify(o)}`);

let base;
/** The one file it makes. */
let saved;
async function call(path, method = "GET") {
  const started = performance.now();
  const res = await fetch(`${base}/${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return { ...(await res.json()), total: Math.round(performance.now() - started) };
}
/** One part of the trial. A part that fails is told and the others go on. */
async function part(name, run) {
  try {
    say(name, await run());
  } catch (e) {
    process.exitCode = 1;
    say(`${name} FAILED`, e.message);
  }
}
const ms = (list) => list.map((r) => r.ms);

const each = (list, run) => Promise.all(list.map(run));

async function wakeUp() {
  // Two reports and one empty request after a sleep, five ledgers each.
  const groups = ["ping", "report", "report"].map((path, g) => ({ path, ids: [0, 1, 2, 3, 4].map((i) => `w${g}-${i}`) }));
  const all = groups.flatMap((g) => g.ids);
  const fill = await each(all, (id) => call(`${id}/fill?n=2500`, "POST"));
  await call("w0-0/report");
  const warm = [];
  for (let i = 0; i < 5; i++) warm.push(await call("w0-0/report"));
  const { bytes } = await call("w0-0/operator/state");
  const before = Object.fromEntries(await each(all, async (id) => [id, (await call(`${id}/ping`)).instance]));
  await wait(40);
  const afterSleep = [];
  for (const { path, ids } of groups) {
    const first = [];
    for (const id of ids) first.push({ id, ...(await call(`${id}/${path}`)) });
    afterSleep.push({ path, slept: first.filter((r) => r.instance !== before[r.id]).length, ms: ms(first), total: first.map((r) => r.total) });
  }
  const fresh = [];
  for (let i = 0; i < 5; i++) fresh.push(await call(`new-${i}/ping`));
  return { fillMs: ms(fill), bytes, warmReportMs: ms(warm), afterSleep, neverUsedMs: ms(fresh) };
}

async function alarms() {
  const late = await each(["t1", "t2", "t3", "t4", "t5"], async (id) => {
    await call(`${id}/fill?n=1`, "POST");
    await call(`${id}/job?name=first&in=25000`, "POST");
    await call(`${id}/job?name=second&in=45000`, "POST");
    await wait(50);
    return (await call(`${id}/jobs`)).jobs.map((j) => j.last_ok_at && Date.parse(j.last_ok_at) - Date.parse(j.due_at));
  });
  return { lateMs: late };
}

async function failedAlarm() {
  await call("f/fill?n=1", "POST");
  await call("f/job?in=2000&fails=1", "POST");
  // The object keeps in memory how often to fail, so it stays awake until it did.
  for (let i = 0; i < 6; i++) { await wait(1); await call("f/ping"); }
  return { againInMinutes: Math.round(((await call("f/operator/state")).wakesAt - Date.now()) / 6000) / 10 };
}

async function goingBack() {
  await call("r/fill?n=2500", "POST");
  await call("r/job?name=kept&in=55000", "POST");
  await wait(10);
  const then = Date.now();
  await wait(10);
  await call("r/pay", "POST");
  await call("r/job?name=gone&in=25000", "POST");
  const wrong = await call("r/report");
  const back = await call(`r/operator/restore?to=${then}`);
  const right = await call("r/report");
  await wait(3);
  const { wakesAt } = await call("r/operator/state");
  const jobs = (await call("r/jobs")).jobs;
  await wait(40);
  const after = (await call("r/jobs")).jobs;
  const undone = await call(`r/operator/restore?to=${encodeURIComponent(back.undo)}`);
  return {
    rows: { wrong: wrong.rows, back: right.rows, undone: (await call("r/report")).rows },
    ms: back.ms, undoMs: undone.ms, jobs: jobs.map((j) => j.name), nextAlarmIsTheOldOne: !!jobs[0] && wakesAt === Date.parse(jobs[0].due_at),
    oldAlarmLateMs: after[0]?.last_ok_at ? Date.parse(after[0].last_ok_at) - Date.parse(after[0].due_at) : null,
  };
}

async function backup() {
  await call("a/fill?n=2500", "POST");
  const copy = await call("a/backup", "POST");
  saved = copy.key;
  const loaded = await call(`copy/operator/load?key=${saved}`);
  const [from, to] = [await call("a/report"), await call("copy/report")];
  return { saveMs: copy.ms, loadMs: loaded.ms, rows: loaded.rows, same: from.rows === to.rows && from.spent === to.spent };
}

async function upgrade() {
  await call("b/fill?n=2500", "POST");
  const before = await call("b/operator/state");
  const instance = (await call("a/ping")).instance;
  deploy("--define", "UPGRADED:true", "--config", "upgrade.jsonc");
  const at = Date.now();
  // "a" is kept busy the whole time; "b" isn't asked until later.
  let busy;
  while (!busy && Date.now() - at < 90_000) {
    if ((await call("a/operator/state")).steps > before.steps) busy = Math.round((Date.now() - at) / 1000);
    else await wait(2);
  }
  const first = await call("b/report");
  const state = await call("b/operator/state");
  const back = await call(`b/operator/restore?to=${encodeURIComponent(state.beforeUpgrade.bookmark)}`);
  return {
    steps: [before.steps, state.steps], busyOneChangedAfterSeconds: busy, restarted: (await call("a/ping")).instance !== instance,
    firstReportMs: first.ms, noted: state.beforeUpgrade.steps, backToBefore: { ms: back.ms, rows: (await call("b/report")).rows, steps: (await call("b/operator/state")).steps },
  };
}

// Outside the try: when there is a bucket of that name already, stop here and delete nothing.
wrangler("r2", "bucket", "create", "tally-trial");
try {
  base = deploy();
  for (let i = 0; ; i++) {
    try { await call("hello/ping"); break; } catch (e) { if (i > 20) throw e; await wait(5); }
  }
  // Alone first: the times of the others would show in it.
  await part("wake-up", wakeUp);
  await Promise.all([part("alarms", alarms), part("failed alarm", failedAlarm), part("going back", goingBack), part("backup", backup)]);
  // The next deploy starts objects anew, so it comes after the rest.
  await part("upgrade", upgrade);
  // A new cron can take a quarter of an hour to start, so not seen yet is no failure.
  await part("daily look", async () => ({ seen: (await call("watched/operator/state")).steps !== null }));
} finally {
  rmSync(`${here}/upgrade.jsonc`);
  try { wrangler("delete", "--force"); } catch (e) { console.error(e.message); process.exitCode = 1; }
  if (saved) try { wrangler("r2", "object", "delete", `tally-trial/${saved}`, "--remote"); } catch (e) { console.error(e.message); }
  try { wrangler("r2", "bucket", "delete", "tally-trial"); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
