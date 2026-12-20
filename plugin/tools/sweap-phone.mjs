// sweap-phone.mjs — phone alerts as the board offers them: off, on, or handled by
// the owner's own command. One small file outside every project holds the alert
// address; hooks/phone-alert.sh reads it and does the sending.
import { randomInt } from "node:crypto";
import { execFile } from "node:child_process";
import { accessSync, constants, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = (home) => join(home, ".config", "sweap");
const ADDRESS = /^(https?:\/\/[A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9_-]+)$/;

export function phoneState(home) {
  const own = join(dir(home), "notify");
  try { accessSync(own, constants.X_OK); if (statSync(own).isFile()) return { mode: "own" }; } catch { /* none */ }
  let text = "";
  try { text = readFileSync(join(dir(home), "phone"), "utf8").split("\n")[0].trim(); } catch { return { mode: "off" }; }
  const m = ADDRESS.exec(text);
  return m ? { mode: "on", server: m[1], name: m[2] } : { mode: "off" };
}

// The name is the only thing that keeps a stranger out, and it is typed into a
// phone: 16 characters (80 bits) with no look-alikes.
function freshName() {
  const abc = "abcdefghijkmnpqrstuvwxyz23456789";
  const four = () => Array.from({ length: 4 }, () => abc[randomInt(abc.length)]).join("");
  return ["sweap", four(), four(), four(), four()].join("-");
}

// `given`: the name (or full address, for a private server) already used on
// another computer; empty makes a new one.
export function turnOn(home, given = "") {
  const v = String(given || "").trim();
  const address = !v ? `https://ntfy.sh/${freshName()}` : v.includes("/") ? v : `https://ntfy.sh/${v}`;
  const m = ADDRESS.exec(address);
  if (!m || m[2].length > 64) throw new Error("That is not an ntfy name. Use letters, digits, - and _ only.");
  if (m[2].length < 16) throw new Error("That name is too short. Anyone who guesses it can read your alerts, so use at least 16 characters.");
  mkdirSync(dir(home), { recursive: true });
  const file = join(dir(home), "phone"), tmp = `${file}.${process.pid}`;
  writeFileSync(tmp, address + "\n", { mode: 0o600 });
  renameSync(tmp, file);
  return phoneState(home);
}

export function turnOff(home) {
  rmSync(join(dir(home), "phone"), { force: true });
  return phoneState(home);
}

export function sendTest(home) {
  return new Promise((resolve) => {
    execFile("bash", [fileURLToPath(new URL("../hooks/phone-alert.sh", import.meta.url)), "--test"],
      { env: { ...process.env, HOME: home }, timeout: 45000 }, (err) => resolve(!err));
  });
}
