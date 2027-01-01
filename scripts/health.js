// Do the sources still return PLAYABLE streams? (`npm run ping` only proves that a homepage answers:
// FaselHD once answered fine while every search was refused.)
// Stops per source once 2 titles play; `npm run test:live` runs every title.
//   npm run health                          -> all sources; disabled ones are retried on their `movedTo` address
//   npm run health -- faselhd               -> only that source
//   npm run health -- laroza=larooza.net    -> try a candidate address without editing any file
// Exit code 1 when an enabled source passes nothing, or a disabled one works again.
const path = require("path");
const { execFile } = require("child_process");

const ROOT = path.join(__dirname, "..");
const SOURCES = require("../src/sources/registry");
const LIMIT_MS = 110000; // per source; they run side by side

function run(src, bases) {
  return new Promise((resolve) => {
    const env = Object.assign({ ARABHUB_ENOUGH: "2" }, process.env, bases ? { ARABHUB_BASES: bases.join(","), ARABHUB_GIVEUP: "3" } : {});
    execFile(process.execPath, [path.join(ROOT, "tests", "live.js"), src.id], { env, cwd: ROOT, timeout: LIMIT_MS, maxBuffer: 1e7, encoding: "utf8" }, (err, out) => {
      const m = /summary: \S+ (\d+)\/(\d+)/.exec(out || "");
      resolve({ pass: m ? +m[1] : 0, total: m ? +m[2] : 0, timedOut: !m, lines: (out || "").split("\n").filter((l) => /^\s+(PASS|NONE|DEAD)/.test(l)) });
    });
  });
}

(async () => {
  const wanted = process.argv.slice(2).map((a) => a.split("="));
  const list = SOURCES.filter((s) => !wanted.length || wanted.some((w) => w[0] === s.id));
  const rows = await Promise.all(list.map(async (s) => {
    const w = wanted.find((x) => x[0] === s.id);
    const off = s.enabled === false;
    const bases = w && w[1] ? w[1].split(",").map((h) => (/^https?:/.test(h) ? h : "https://" + h)) : off ? s.movedTo || [] : null;
    if (bases && !bases.length) return { s, off, r: null, bases };
    return { s, off, bases, r: await run(s, bases) };
  }));
  let attention = 0;
  for (const { s, off, r, bases } of rows) {
    let state;
    if (!r) state = "DISABLED, no address to try";
    else if (off) state = r.pass ? "DISABLED BUT WORKS AGAIN" : "DISABLED, still not reachable";
    else state = r.pass ? "OK" : r.timedOut ? "TIMED OUT" : "BROKEN";
    if (r && (off ? r.pass : !r.pass)) attention++;
    console.log(`${s.id.padEnd(10)} ${(r ? `${r.pass}/${r.total}` : "-").padEnd(5)} ${state.padEnd(30)} ${(bases || s.bases).slice(0, 2).join(" ")}`);
    if (r && !off) for (const l of r.lines.filter((x) => !/PASS/.test(x))) console.log("          " + l.trim());
  }
  process.exit(attention ? 1 : 0);
})();
