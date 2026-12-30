// Cabin overheat protection: start the A/C when a parked car's cabin gets too hot, and
// optionally close the roof blind (set OVERHEAT_BLIND to "on").
// The command formats follow Fryyyyy/zeekr_homeassistant (climate.py, cover.py).

import { SessionLost } from "./zeekr.js";
import { insideFence } from "./sentry.js";

const ON_AT_C = 40; // default trigger temperature (override with OVERHEAT_TEMP, or "off")
const TARGET_C = 24; // temperature the A/C aims for
const RUN_MIN = 15; // each start runs this long, then the car switches it off
const WAIT_MIN = 20; // minimum gap between two starts
const MAX_STARTS = 8; // at most this many starts per 24 hours (2 hours of A/C)
const MIN_BATTERY = 30; // % : never run the A/C below this
const COMMAND_GAP_MS = 20000; // pause between the A/C and blind commands
const REOPEN_TRIES = 3; // how many checks may try to reopen the blind while driving

// If this Worker closed the blind, reopen it once the car is being driven.
async function reopenBlind(client, env, vin, car, status, dryRun, log) {
  const key = `blind:${vin}`;
  const flag = await env.STATE.get(key, { type: "json" });
  if (!flag || dryRun || car.gear === null || car.gear === "P") return;

  const tag = `car …${vin.slice(-6)}`;
  // Anything other than "1" means it is open again (by us or by you), so we are done.
  const stillClosed = String(status.additionalVehicleStatus?.climateStatus?.curtainOpenStatus) === "1";
  if (!stillClosed || flag.tries >= REOPEN_TRIES) {
    await env.STATE.delete(key);
    if (stillClosed) log(`${tag} gave up reopening the roof blind`);
    return;
  }
  await env.STATE.put(key, JSON.stringify({ tries: flag.tries + 1 }));
  try {
    await client.setSunshade(vin, true);
    log(`${tag} roof blind open sent`);
  } catch (err) {
    if (err instanceof SessionLost) throw err;
    log(`${tag} roof blind failed: ${err.message}`);
  }
}

// Pure decision: returns { start, reason, state }. `state` is remembered between checks.
export function decideOverheat(car, status, state, onAt, now = Date.now()) {
  const extra = status.additionalVehicleStatus ?? {};
  const raw = extra.climateStatus?.interiorTemp;
  const temp = raw === undefined || raw === null || raw === "" ? NaN : Number(raw);
  const active = ["1", "true"].includes(String(extra.climateStatus?.preClimateActive).toLowerCase());
  const no = (reason) => ({ start: false, reason, state });

  if (!Number.isFinite(temp)) return no("cabin temperature unknown");
  const seen = `cabin ${temp}°C`;
  if (temp < onAt) return no(`${seen}, below ${onAt}°C`);
  if (car.gear !== "P") return no(`${seen}, not parked`);
  if (["4", "13"].includes(car.usage)) return no(`${seen}, car in use`);
  if (car.comfort) return no(`${seen}, Parking Comfort or Camp Mode is on`);
  if (car.doorOpen) return no(`${seen}, a door is open`);
  if (active) return no(`${seen}, A/C already running`);
  if (car.battery === null || car.battery < MIN_BATTERY) return no(`${seen}, battery too low or unknown`);

  // Start a fresh 24-hour count when the old one has expired.
  const s = state && now - state.since < 24 * 3600_000 ? state : { since: now, count: 0, last: 0 };
  // One minute of slack so a 5-minute tick is not pushed to the next one.
  if (now - s.last < (WAIT_MIN - 1) * 60_000) return no(`${seen}, waiting after the last start`);
  if (s.count >= MAX_STARTS) return no(`${seen}, daily limit of ${MAX_STARTS} reached`);
  return { start: true, reason: `${seen}, starting A/C`, state: { since: s.since, count: s.count + 1, last: now } };
}

export async function protectCabin(client, env, vin, car, status, dryRun, log, fences = []) {
  // Runs even if the overheat feature was since switched off.
  await reopenBlind(client, env, vin, car, status, dryRun, log);

  const setting = String(env.OVERHEAT_TEMP ?? "").trim();
  if (setting.toLowerCase() === "off") return;
  const onAt = Number(setting) || ON_AT_C;

  // OVERHEAT_SKIP lists geofence names (e.g. "Home") where the protection stays off.
  const names = String(env.OVERHEAT_SKIP ?? "").toLowerCase().split(",").map((n) => n.trim()).filter(Boolean);
  const skipped = fences.filter((f) => names.includes(f.name.toLowerCase()));
  const here = car.position && insideFence(car.position, skipped);
  if (here) return log(`car …${vin.slice(-6)} overheat: inside "${here.name}", skipped`);

  const key = `overheat:${vin}`;
  const before = await env.STATE.get(key, { type: "json" });
  const { start, reason, state } = decideOverheat(car, status, before, onAt);
  log(`car …${vin.slice(-6)} overheat: ${reason}`);
  if (!start || dryRun) return;

  // Saved before sending, so a failed command still counts towards the limits.
  await env.STATE.put(key, JSON.stringify(state));

  const tag = `car …${vin.slice(-6)}`;

  // 1. A/C first, because it matters most. A failure must not stop the blind closing.
  try {
    await client.startClimate(vin, TARGET_C, RUN_MIN);
    log(`${tag} A/C start sent (${RUN_MIN} min, ${TARGET_C}°C)`);
  } catch (err) {
    if (err instanceof SessionLost) throw err;
    log(`${tag} A/C failed: ${err.message}`);
  }

  // 2. Give the car time to act, then ask it whether the A/C is really on.
  await new Promise((resolve) => setTimeout(resolve, COMMAND_GAP_MS));
  try {
    const now = await client.status(vin);
    const on = ["1", "true"].includes(String(now.additionalVehicleStatus?.climateStatus?.preClimateActive).toLowerCase());
    log(`${tag} ${on ? "A/C is on" : "A/C not reported on yet"}`);
  } catch (err) {
    if (err instanceof SessionLost) throw err;
    log(`${tag} could not check the A/C: ${err.message}`);
  }

  // 3. Then the roof blind.
  const closeBlind = /^(on|true|1|yes)$/i.test(String(env.OVERHEAT_BLIND ?? "").trim());
  // The car reports "1" when the blind is already closed.
  if (closeBlind && String(status.additionalVehicleStatus?.climateStatus?.curtainOpenStatus) !== "1") {
    try {
      await client.setSunshade(vin, false);
      // Remember that we closed it, so it can be reopened when you drive.
      await env.STATE.put(`blind:${vin}`, JSON.stringify({ tries: 0 }));
      log(`${tag} roof blind close sent`);
    } catch (err) {
      if (err instanceof SessionLost) throw err;
      log(`${tag} roof blind failed: ${err.message}`);
    }
  }
}
