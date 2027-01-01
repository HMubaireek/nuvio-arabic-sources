// Daily self-repair (run by .github/workflows/refresh.yml): when an enabled source returns no streams, find its
// current address and ADD it to the source's list, but ONLY after it returned playable streams. Needs no AI and no secrets.
//   node scripts/refresh.js            -> check, edit src/sources, bump versions (the workflow builds + commits)
//   node scripts/refresh.js --dry      -> report only
//
// Runs abroad (GitHub's servers), so it cannot see what the user's ISP blocks. A source that is
// broken from here may be fine at home (TopCinema serves other addresses abroad). Therefore it never replaces or
// reorders addresses, and never disables or re-enables a source: that is decided at home (npm run health). The
// plugin tries addresses in order, so an added one is used only when the earlier ones fail.
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const fetch = require("node-fetch");

const ROOT = path.join(__dirname, "..");
const DRY = process.argv.includes("--dry");
const SOURCES = require("../src/sources/registry");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

// what an address of each site looks like (stops a hijacked domain's redirect from being followed).
// anime4up is absent: it looks its rotating address up at run time.
const BRAND = { faselhd: /fasel/i, topcinema: /topcin/i, "3isk": /3isk|3ick|3esk|3sk/i, witanime: /witanime/i };
// actively maintained scrapers that list current addresses: used only when every known address is dead
const REPOS = ["Abodabodd/re-3arabi", "mo7AmMeD64/cs-ar", "ramailo1/arprov", "yuzono/anime-extensions"];
const FILES = { faselhd: /fasel/i, topcinema: /topcinema/i, "3isk": /3isk|eishk|esheeq/i, witanime: /witanime/i };

const originOf = (u) => (/^(https:\/\/[^\/?#]+)/i.exec(u || "") || [])[1] || "";

async function landsOn(base) {
  try {
    const r = await fetch(base + "/", { headers: { "User-Agent": UA, "Accept-Language": "ar,en;q=0.8" }, timeout: 15000 });
    await r.text();
    return { status: r.status, origin: originOf(r.url) };
  } catch (e) {
    return { status: 0, origin: "", why: e.code || e.type || e.message };
  }
}

async function github(api) {
  const headers = { "User-Agent": "nuvio-arabic-sources", Accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = "Bearer " + process.env.GITHUB_TOKEN;
  try {
    const r = await fetch("https://api.github.com/" + api, { headers, timeout: 15000 });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}

// addresses other maintained scrapers use for this site. Only text matching a URL is taken from them.
async function fromRepos(id) {
  const found = [];
  await Promise.all(REPOS.map(async (repo) => {
    const tree = await github(`repos/${repo}/git/trees/HEAD?recursive=1`);
    const files = ((tree && tree.tree) || []).filter((f) => /\.(kt|js)$/.test(f.path) && FILES[id].test(f.path)).slice(0, 6);
    for (const f of files) {
      const blob = await github(`repos/${repo}/git/blobs/${f.sha}`);
      const text = blob && blob.content ? Buffer.from(blob.content, "base64").toString("utf8") : "";
      for (const u of text.match(/https:\/\/[a-z0-9.-]+\.[a-z]{2,}/gi) || []) if (BRAND[id].test(u) && !found.includes(u)) found.push(u);
    }
  }));
  return found.slice(0, 8);
}

// passes / tried of the source's live suite (streams must really answer)
function streams(id, base) {
  return new Promise((resolve) => {
    const env = Object.assign({ ARABHUB_ENOUGH: "2" }, process.env, base ? { ARABHUB_BASES: base } : {});
    execFile(process.execPath, [path.join(ROOT, "tests", "live.js"), id], { env, cwd: ROOT, timeout: 150000, maxBuffer: 1e7, encoding: "utf8" }, (e, out) => {
      const m = /summary: \S+ (\d+)\/(\d+)/.exec(out || "");
      resolve(m ? [+m[1], +m[2]] : [0, 0]);
    });
  });
}

const bump = (v) => v.replace(/(\d+)$/, (n) => +n + 1);

async function check(src) {
  const row = { id: src.id, now: src.bases[0], pass: await streams(src.id), change: null, note: "" };
  if (!BRAND[src.id] || row.pass[0]) return row;
  const landed = await Promise.all(src.bases.map(landsOn));
  let candidates = landed.filter((l) => l.status === 200 && BRAND[src.id].test(l.origin)).map((l) => l.origin);
  row.note = landed.map((l) => l.status || l.why).join("/");
  if (!candidates.length) {
    const seen = await Promise.all((await fromRepos(src.id)).map(landsOn));
    candidates = seen.filter((l) => l.status === 200 && BRAND[src.id].test(l.origin)).map((l) => l.origin);
  }
  for (const c of [...new Set(candidates)].filter((x) => !src.bases.includes(x)).slice(0, 3)) {
    const p = await streams(src.id, c);
    if (p[0] > 0) { row.change = c; row.pass = p; break; }
  }
  return row;
}

(async () => {
  const active = SOURCES.filter((s) => s.enabled !== false);
  const rows = await Promise.all(active.map(check));
  const changed = rows.filter((r) => r.change);

  const md = ["| Source | Address | Playable titles | Result |", "|---|---|---|---|"];
  for (const r of rows) md.push(`| ${r.id} | ${r.change || r.now} | ${r.pass.join("/")} | ${r.change ? `added after ${r.now}` : r.pass[0] ? "ok" : `no streams from here (${r.note || "-"})`} |`);
  for (const s of SOURCES.filter((x) => x.enabled === false)) md.push(`| ${s.id} | ${(s.movedTo || ["-"])[0]} | - | disabled: blocked on the user's network |`);
  console.log(md.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md.join("\n") + "\n");

  if (!DRY && changed.length) {
    for (const r of changed) {
      const file = path.join(ROOT, "src", "sources", r.id + ".js");
      const src = active.find((s) => s.id === r.id);
      const bases = src.bases.slice(0, 5).concat(r.change); // the newest proven address is always kept
      const text = fs.readFileSync(file, "utf8");
      const next = text.replace(/^  bases: \[[^\]]*\]/m, () => "  bases: " + JSON.stringify(bases).replace(/","/g, '", "'));
      if (next === text) throw new Error(`could not update ${file}`);
      fs.writeFileSync(file, next);
    }
    const manifest = path.join(ROOT, "manifest.json");
    const m = JSON.parse(fs.readFileSync(manifest, "utf8"));
    const hub = m.scrapers.find((s) => s.id === "arabhub");
    const versions = [[manifest, `"version": "${m.version}"`, `"version": "${bump(m.version)}"`], [manifest, `"version": "${hub.version}"`, `"version": "${bump(hub.version)}"`],
      [path.join(ROOT, "package.json"), `"version": "${require("../package.json").version}"`, `"version": "${bump(m.version)}"`]];
    for (const [f, a, b] of versions) fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(a, b));
    const message = `Arab Hub ${bump(hub.version)}: ${changed.map((r) => `${r.id} also at ${r.change.replace("https://", "")}`).join(", ")}`;
    console.log("\n" + message);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `message=${message}\n`);
  }
})().catch((e) => { console.error(e); process.exit(1); });
