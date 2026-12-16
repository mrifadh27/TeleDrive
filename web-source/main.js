import { Buffer } from "buffer";
import {
  runBackup, runRestore, normalizeLedger, pendingItems, summary, restoreSummary, Paused, abortable,
  migrate, selectMedia, listFolders, untilStopped, newResult,
} from "./engine.js";
import {
  createClient, login, listChannels, createChannel, uploadMedia,
  readHistory, writeHistory, listRemote, downloadFile, checkSession,
} from "./telegram.js";

const native = window.Android;
const $ = (id) => document.getElementById(id);
const load = (name, fallback) => {
  const raw = native.read(name);
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
};
const store = (name, value) => native.write(name, JSON.stringify(value));
const make = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};

let account = load("account", null); // { apiId, apiHash, session }
let settings = migrate(load("settings", {}), account);
store("settings", settings);
let client = null;
let busy = null; // "backup" or "restore"
let run_ = null; // the current backup or restore: { stopped, abandoned }
let scanStop = false;
let autoQueued = false;
let screen = "home";
let folderNames = new Map();

const ledgerName = (channelId) => "ledger-" + channelId;
const restoredState = () => ({ files: {}, hashes: {}, ...load("restored", {}) });
const errorText = (e) => (e && (e.errorMessage || e.message)) || String(e);

function message(text) { $("error").textContent = text || ""; }

async function get(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error((await res.text()) || "Could not read the file");
  return res;
}
const bytes = async (path) => Buffer.from(await (await get(path)).arrayBuffer());
const listMedia = async () => (await get("/list")).json();

async function connect() {
  if (!client) {
    const created = await createClient(account.apiId, account.apiHash, account.session);
    if (client) created.destroy().catch(() => {});
    else client = created;
  }
  if (!client.connected) await client.connect();
  return client;
}

async function disconnect() {
  const old = client;
  client = null;
  if (!old) return;
  // Never let a stuck connection keep the app "busy": that would block tomorrow's backup.
  await Promise.race([old.destroy().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
}

/** Runs a Telegram action; after a timeout the next action starts on a fresh connection. */
async function online(action) {
  const tg = await connect();
  try {
    return await action(tg);
  } catch (e) {
    // Only drop the connection this action used, never a newer one.
    if (e && e.message === "Network timeout" && client === tg) await disconnect();
    throw e;
  }
}

function runQueued() {
  if (!autoQueued) return false;
  autoQueued = false;
  setTimeout(() => run("auto"), 0);
  return true;
}

// ---- screens ----

function show(name) {
  for (const s of document.querySelectorAll("section")) s.hidden = s.id !== name;
}

function applyTheme() {
  const dark = settings.theme === "dark" || (settings.theme === "system" && native.systemDark());
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  native.setTheme(settings.theme);
}

function render() {
  $("theme").value = settings.theme;
  if (!account || !account.session) return show("login");
  show(screen);
  $("permission").hidden = native.hasPermission();
  $("battery").hidden = !settings.auto || native.batteryExempt();
  $("auto").checked = settings.auto;
  $("timeRow").hidden = !settings.auto;
  $("time").textContent = displayTime(settings.time);
  $("photos").checked = settings.photos;
  $("videos").checked = settings.videos;
  $("asGallery").checked = settings.gallery;
  $("asFiles").checked = !settings.gallery;
  $("wifi").checked = settings.wifiOnly;
  $("mobile").checked = !settings.wifiOnly;
  $("start").hidden = !!busy;
  $("stop").hidden = !busy;
  $("stop").disabled = $("restoreStop").disabled = !!(run_ && run_.stopped);
  $("restoreStop").hidden = !busy && !scanning;
  $("download").disabled = !!busy;
  const last = load("last", null);
  $("last").textContent = last ? `Last run ${new Date(last.at).toLocaleString()}: ${last.text}` : "";
  renderRules();
  renderFailed();
}

function renderRules() {
  const box = $("rules");
  box.textContent = "";
  if (!settings.rules.length) box.append(make("p", "muted", "No rules yet. Add one to choose a channel and its folders."));
  settings.rules.forEach((rule, index) => {
    const card = make("div", "rule");
    const folders = rule.folders.map((id) => folderNames.get(id) || "folder not found");
    card.append(make("b", "", rule.channel.title),
      make("div", "muted", folders.length ? folders.join(", ") : "No folders yet. Tap Edit."));
    const row = make("div", "buttons");
    const edit = make("button", "secondary", "Edit");
    edit.onclick = () => openEditor(index);
    const remove = make("button", "secondary", "Delete");
    let armed = false;
    remove.onclick = () => {
      if (busy) return message("Stop first.");
      if (!armed) {
        armed = true;
        remove.textContent = "Tap again to delete";
        return;
      }
      settings.rules.splice(index, 1);
      store("settings", settings);
      render();
      refreshCounts();
    };
    row.append(edit, remove);
    card.append(row);
    box.append(card);
  });
}

function renderFailed() {
  const failed = Object.values(load("failed", {}));
  $("failedCard").hidden = !failed.length;
  $("failedTitle").textContent = `Failed files (${failed.length})`;
  const box = $("failedList");
  box.textContent = "";
  for (const f of failed.slice(0, 50)) {
    const row = make("div", "rule");
    row.append(make("b", "", f.name), make("div", "muted", `${f.channel}: ${f.error}`));
    box.append(row);
  }
  if (failed.length > 50) box.append(make("p", "muted", `and ${failed.length - 50} more`));
  $("retry").hidden = !!busy;
}

async function refreshCounts() {
  if (!account || !account.session || !native.hasPermission()) return;
  try {
    const all = await listMedia();
    folderNames = new Map(listFolders(all).map((f) => [f.id, f.name]));
    const restored = restoredState().hashes;
    let total = 0, left = 0;
    for (const rule of settings.rules) {
      const items = selectMedia(all, settings, rule.folders);
      total += items.length;
      left += pendingItems(items, normalizeLedger(load(ledgerName(rule.channel.id), {})), restored).length;
    }
    $("counts").textContent = `${total - left} backed up · ${left} waiting`;
    renderRules();
  } catch (e) { $("counts").textContent = ""; }
}

function setStatus(text, fraction) {
  for (const id of ["status", "restoreStatus"]) $(id).textContent = text;
  for (const id of ["bar", "restoreBar"]) {
    $(id).hidden = fraction === undefined;
    if (fraction !== undefined) $(id).value = fraction;
  }
  native.notify(text, fraction === undefined ? -1 : Math.round(fraction * 100));
}

function throttledStatus() {
  let lastShown = 0;
  return (text, fraction) => {
    if (Date.now() - lastShown < 500 && text.endsWith("%)")) return;
    lastShown = Date.now();
    setStatus(text, fraction);
  };
}

// ---- backup ----

/** mode: "manual", "auto" (daily) or "retry" (failed files only). */
async function run(mode) {
  if (busy || scanning) {
    // The daily time arrived during a restore or a channel scan: run it afterwards.
    if (mode === "auto" && busy !== "backup") autoQueued = true;
    return;
  }
  const auto = mode === "auto";
  if (!account || !account.session || (auto && !settings.auto)) { native.done(); return; }
  busy = "backup";
  // Each run has its own Stop flag, so nothing left over from an earlier run can come back.
  const token = run_ = { stopped: false, abandoned: false };
  message("");
  render();
  const shouldStop = () => token.stopped;
  const result = newResult();
  const write = (name, value) => { if (!token.abandoned) store(name, value); };
  let report = null, retryLater = false;
  try {
    if (!native.hasPermission()) throw new Error("Allow access to photos and videos first.");
    if (!settings.rules.some((r) => r.folders.length)) throw new Error("Add a backup rule with at least one folder.");
    if (!native.canUpload()) {
      setStatus(settings.wifiOnly ? "Waiting for Wi-Fi." : "No internet connection.");
      retryLater = auto;
      return;
    }
    native.setRunning(true);
    setStatus("Connecting to Telegram…");
    await abortable(online(checkSession), shouldStop);
    const all = await listMedia();
    const jobs = settings.rules.map((r) => ({ channel: r.channel, items: selectMedia(all, settings, r.folders) }));
    const failed = load("failed", {});
    const only = mode === "retry" ? new Set(Object.keys(failed)) : null;
    const status = throttledStatus();
    const restored = restoredState().hashes;
    await untilStopped(runBackup({
      hash: async (m) => abortable(get(`/hash/${m.kind}/${m.id}`).then((r) => r.text()), shouldStop),
      canUpload: () => native.canUpload(),
      shouldStop,
      loadLedger: (id) => load(ledgerName(id), {}),
      saveLedger: (id, ledger) => write(ledgerName(id), ledger),
      restored: () => restored,
      readHistory: (channel, known) => abortable(online((tg) => readHistory(tg, channel, known)), shouldStop),
      writeHistory: (channel, text, old) => abortable(online((tg) => writeHistory(tg, channel, text, old)), shouldStop),
      saveFailed: (f) => write("failed", f),
      status: (text, fraction) => { if (!token.stopped) status(text, fraction); },
      upload: (channel, m, onProgress) => online((tg) => uploadMedia(tg, channel, m,
        (off, len) => bytes(`/chunk/${m.kind}/${m.id}?off=${off}&len=${len}`),
        () => bytes(`/thumb/${m.kind}/${m.id}`),
        onProgress,
        () => token.stopped || !native.canUpload(),
        settings.gallery,
        async () => (await get(`/meta/${m.kind}/${m.id}`)).json())),
    }, jobs, failed, only, result), token);
    report = summary(result);
    retryLater = auto && result.stopped === "network";
  } catch (e) {
    if (e instanceof Paused) result.stopped = "user";
    report = e instanceof Paused ? summary(result) : "Backup failed: " + errorText(e);
  } finally {
    if (report) {
      setStatus(report);
      store("last", { at: Date.now(), text: report });
      if (auto) native.showResult(report);
    }
    await disconnect();
    busy = null;
    run_ = null;
    message("");
    // Tomorrow's backup stays planned, however this run ended.
    applySchedule();
    native.done();
    if (retryLater) native.retryWhenConnected();
    render();
    refreshCounts();
  }
}

function stop() {
  if (!busy && !scanning) return;
  if (run_) run_.stopped = true;
  scanStop = true;
  native.cancelReads(); // also ends the reading of a large video
  setStatus("Stopping…");
  render();
}

// ---- restore ----

let remote = null; // { channel, files }
let scanning = false;

async function openRestore() {
  if (busy) return message("Stop the backup first.");
  screen = "restore";
  remote = null;
  message("");
  $("restoreFound").hidden = true;
  setStatus("");
  render();
  const box = $("restoreList");
  box.textContent = "Loading your channels…";
  try {
    const channels = await listChannels(await connect());
    box.textContent = channels.length ? "" : "No channels found.";
    for (const c of channels) {
      const b = make("button", "secondary", c.title);
      b.onclick = () => scan(c);
      box.append(b);
    }
  } catch (e) {
    box.textContent = "";
    message("Could not load channels: " + errorText(e));
  }
}

async function scan(channel) {
  if (busy || scanning) return;
  scanning = true;
  scanStop = false;
  remote = null;
  $("restoreFound").hidden = true;
  render();
  setStatus(`Looking through ${channel.title}…`);
  try {
    const files = await abortable(listRemote(await connect(), channel, () => scanStop,
      (n) => setStatus(`Looking through ${channel.title}: ${n} files…`)), () => scanStop);
    remote = { channel, files };
    const size = files.reduce((n, f) => n + f.size, 0) / (1024 * 1024);
    setStatus(files.length ? "" : "No photos or videos in this channel.");
    $("restoreFound").hidden = !files.length;
    $("restoreSummary").textContent = `${channel.title}: ${files.length} photos and videos, about ${Math.ceil(size)} MB.`;
  } catch (e) {
    setStatus(e instanceof Paused ? "Stopped." : "Could not read the channel: " + errorText(e));
  } finally {
    scanning = false;
    runQueued();
    render();
  }
}

async function restore() {
  if (busy || !remote) return;
  if (!native.canWrite()) return native.requestPermission();
  if (!native.canUpload()) return setStatus(settings.wifiOnly ? "Waiting for Wi-Fi." : "No internet connection.");
  const { channel, files } = remote;
  busy = "restore";
  const token = run_ = { stopped: false, abandoned: false };
  message("");
  render();
  const shouldStop = () => token.stopped;
  let report;
  try {
    native.setRunning(true);
    await abortable(connect(), shouldStop);
    const abort = () => token.stopped || !native.canUpload();
    const progress = throttledStatus();
    const result = await untilStopped(runRestore({
      canUpload: () => native.canUpload(),
      shouldStop,
      exists: (ref) => native.exists(ref),
      save: (state) => { if (!token.abandoned) store("restored", state); },
      status: (text, fraction) => { if (!token.stopped) progress(text, fraction); },
      download: async (file, onProgress) => {
        for (let attempt = 0; ; attempt++) {
          const token = native.restoreBegin(file.name, file.mime);
          if (token.startsWith("!")) throw new Error(token.slice(1));
          let done = false;
          try {
            await online((tg) => downloadFile(tg, channel, file, (chunk) => {
              if (!native.restoreWrite(token, chunk.toString("base64"))) throw new Error("Could not save the file. Is the phone full?");
            }, onProgress, abort));
            const saved = native.restoreEnd(token, true);
            done = true;
            if (saved.startsWith("!")) throw new Error(saved.slice(1));
            return JSON.parse(saved);
          } catch (e) {
            // Telegram asked to slow down: wait, then download this file again.
            if (!(e.seconds > 0 && e.seconds <= 1800) || attempt >= 3) throw e;
            await abortable(new Promise((r) => setTimeout(r, (e.seconds + 1) * 1000)), abort);
          } finally {
            if (!done) native.restoreEnd(token, false);
          }
        }
      },
    }, files, await listMedia(), restoredState()), token);
    report = restoreSummary(result) + " Saved in DCIM/TeleDrive.";
  } catch (e) {
    report = e instanceof Paused ? "Stopped." : "Restore failed: " + errorText(e);
  } finally {
    setStatus(report);
    await disconnect();
    busy = null;
    run_ = null;
    message("");
    if (!runQueued()) native.done();
    render();
    refreshCounts();
  }
}

// ---- backup rules ----

let editing = -1;
let channels = [];

async function openEditor(index) {
  if (busy) return message("Stop first.");
  if (!native.hasPermission()) return native.requestPermission();
  screen = "editor";
  editing = index;
  message("");
  const rule = settings.rules[index];
  $("editorTitle").textContent = rule ? "Edit rule" : "New rule";
  $("newName").value = "";
  render();

  const taken = new Map(); // folder or channel id -> title of the rule using it
  settings.rules.forEach((r, i) => {
    if (i === index) return;
    taken.set("c" + r.channel.id, r.channel.title);
    for (const f of r.folders) taken.set("f" + f, r.channel.title);
  });

  const box = $("editorFolders");
  box.textContent = "Loading folders…";
  const folders = listFolders(await listMedia());
  folderNames = new Map(folders.map((f) => [f.id, f.name]));
  box.textContent = folders.length ? "" : "No photos or videos found.";
  for (const f of folders) {
    const owner = taken.get("f" + f.id);
    const label = make("label", "row");
    const input = make("input");
    input.type = "checkbox";
    input.value = f.id;
    input.checked = !!rule && rule.folders.includes(f.id);
    input.disabled = !!owner;
    const text = make("span");
    text.append(make("b", "", f.name), make("br"),
      make("span", "muted", `${f.path ? f.path + " · " : ""}${f.photos} photos, ${f.videos} videos${owner ? " · in " + owner : ""}`));
    label.append(input, text);
    box.append(label);
  }

  const list = $("editorChannels");
  const option = (value, title, checked, disabled) => {
    const label = make("label", "row");
    const input = make("input");
    input.type = "radio";
    input.name = "channel";
    input.value = value;
    input.checked = checked;
    input.disabled = disabled;
    input.onchange = () => { $("newName").hidden = value !== "new"; };
    label.append(input, make("span", "", title));
    list.append(label);
  };
  list.textContent = "";
  option("new", "Create a new private channel", !rule, false);
  if (rule) option(rule.channel.id, rule.channel.title, true, false);
  $("newName").hidden = !!rule;
  channels = rule ? [rule.channel] : [];
  const loading = make("p", "muted", "Loading your channels…");
  list.append(loading);
  try {
    const found = await listChannels(await connect());
    if (screen !== "editor" || editing !== index) return;
    loading.remove();
    for (const c of found) {
      if (rule && c.id === rule.channel.id) continue;
      const owner = taken.get("c" + c.id);
      channels.push(c);
      option(c.id, owner ? `${c.title} (used by another rule)` : c.title, false, !!owner);
    }
  } catch (e) {
    loading.textContent = "Could not load your channels: " + errorText(e);
  }
}

function closeScreen() {
  if (scanning) return stop();
  screen = "home";
  message("");
  render();
  refreshCounts();
}

async function saveRule() {
  const chosen = document.querySelector('input[name="channel"]:checked');
  const folders = [...document.querySelectorAll("#editorFolders input:checked")].map((i) => i.value);
  const name = $("newName").value.trim();
  if (!chosen) return message("Choose a channel.");
  if (chosen.value === "new" && !name) return message("Type a name for the new channel.");
  if (!folders.length) return message("Choose at least one folder.");
  if (busy) return message("Stop first.");
  message("");
  $("saveRule").disabled = true;
  try {
    let channel = channels.find((c) => c.id === chosen.value);
    if (chosen.value === "new") channel = await createChannel(await connect(), name.slice(0, 128));
    const rule = { channel, folders };
    if (editing >= 0) settings.rules[editing] = rule;
    else settings.rules.push(rule);
    store("settings", settings);
    closeScreen();
  } catch (e) {
    message("Could not create the channel: " + errorText(e));
  } finally {
    $("saveRule").disabled = false;
  }
}

// ---- settings ----

function applySchedule() {
  const [hour, minute] = settings.time.split(":").map(Number);
  native.schedule(settings.auto, settings.wifiOnly, hour, minute);
}

function saveSettings() {
  settings.auto = $("auto").checked;
  settings.wifiOnly = $("wifi").checked;
  settings.photos = $("photos").checked;
  settings.videos = $("videos").checked;
  settings.gallery = $("asGallery").checked;
  store("settings", settings);
  applySchedule();
  render();
  refreshCounts();
}

function displayTime(time) {
  const [h, m] = time.split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

// ---- login: one input that the Telegram library asks to fill step by step ----

const prompts = {
  phone: ["Phone number with country code, e.g. +94771234567", "tel"],
  code: ["Login code (check your Telegram app)", "number"],
  password: ["Two-step verification password", "password"],
};
let answer = null;
function ask(kind) {
  const [label, type] = prompts[kind];
  $("creds").hidden = true;
  $("step").hidden = false;
  $("stepLabel").textContent = label;
  $("stepInput").type = type;
  $("stepInput").value = "";
  $("stepInput").focus();
  $("next").disabled = false;
  return new Promise((resolve) => { answer = resolve; });
}

$("begin").onclick = async () => {
  const apiId = Number($("apiId").value.trim());
  const apiHash = $("apiHash").value.trim();
  if (!Number.isInteger(apiId) || apiId <= 0 || !/^[0-9a-f]{32}$/i.test(apiHash)) {
    return message("Enter the API ID (numbers) and API hash (32 characters).");
  }
  message("");
  $("begin").disabled = true;
  try {
    client = await createClient(apiId, apiHash, "");
    const session = await login(client, ask);
    account = { apiId, apiHash, session };
    store("account", account);
    screen = "home";
    render();
    if (!native.hasPermission()) native.requestPermission();
    refreshCounts();
  } catch (e) {
    message("Login failed: " + errorText(e));
    await disconnect();
    $("creds").hidden = false;
    $("step").hidden = true;
  } finally {
    $("begin").disabled = false;
  }
};

$("next").onclick = () => {
  const value = $("stepInput").value.trim();
  if (!value || !answer) return;
  $("next").disabled = true;
  const resolve = answer;
  answer = null;
  resolve(value);
};

let logoutArmed = false;
$("logout").onclick = async () => {
  if (busy) return message("Stop first.");
  if (!logoutArmed) {
    logoutArmed = true;
    $("logout").textContent = "Tap again to log out";
    return;
  }
  try {
    const { Api } = await import("telegram");
    await (await connect()).invoke(new Api.auth.LogOut());
  } catch (e) { /* offline: the session can be ended from Telegram > Settings > Devices */ }
  await disconnect();
  account = null;
  native.write("account", "");
  native.write("failed", "");
  // Rules and upload records stay, for logging in again.
  settings.auto = false;
  store("settings", settings);
  applySchedule();
  location.reload();
};

$("start").onclick = () => run("manual");
$("retry").onclick = () => run("retry");
$("stop").onclick = $("restoreStop").onclick = () => {
  stop();
  native.cancelWaiting(); // Stop means stop for now; the daily time stays.
};
$("addRule").onclick = () => openEditor(-1);
$("saveRule").onclick = saveRule;
$("cancelRule").onclick = closeScreen;
$("openRestore").onclick = openRestore;
$("closeRestore").onclick = closeScreen;
$("download").onclick = restore;
$("allow").onclick = () => native.requestPermission();
$("allowBattery").onclick = () => native.requestBatteryExempt();
$("apiLink").onclick = () => native.openApiPage();
for (const id of ["auto", "wifi", "mobile", "photos", "videos", "asFiles", "asGallery"]) $(id).onchange = saveSettings;
$("pickTime").onclick = () => {
  const [hour, minute] = settings.time.split(":").map(Number);
  native.pickTime(hour, minute);
};

$("theme").onchange = () => {
  settings.theme = $("theme").value;
  store("settings", settings);
  applyTheme();
};

window.TD = {
  run,
  themeChanged: applyTheme,
  stop, // Android: the time limit of a waiting job was reached.
  timePicked: (time) => {
    settings.time = time;
    saveSettings();
  },
  // Called by Android after a permission or settings screen closes.
  resume: () => {
    applyTheme();
    if (account && account.session && screen === "home") { render(); refreshCounts(); }
  },
};

applyTheme();
render();
if (settings.auto) applySchedule();
refreshCounts();
native.ready();
