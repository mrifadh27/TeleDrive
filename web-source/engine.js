// Backup logic. Has no Android or Telegram imports, so it can be tested on its own.
export const MAX_SIZE = 2000 * 1024 * 1024; // 4000 parts of 512 KB (free account limit)
export const HISTORY_EVERY = 100; // also save the history during long first backups

export const DEFAULTS = { theme: "system", wifiOnly: true, auto: false, time: "02:00", folders: [], photos: true, videos: true, gallery: false };

export const mediaKey = (m) => `${m.kind}${m.id}:${m.size}:${m.modified}`;
export const failKey = (channelId, key) => `${channelId}|${key}`;

export class Paused extends Error {}

/** Rejects with Paused as soon as shouldStop() is true, so Stop never waits for the network. */
export function abortable(promise, shouldStop, every = 500) {
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (shouldStop()) { clearInterval(timer); reject(new Paused()); }
    }, every);
    promise.then(
      (v) => { clearInterval(timer); resolve(v); },
      (e) => { clearInterval(timer); reject(e); });
  });
}

/**
 * Stop must always end a run. Whatever is stuck is given a few seconds (so a message that is
 * being posted can still be recorded), then abandoned; token.abandoned tells it to write nothing.
 */
export function untilStopped(work, token, grace = 6000, every = 250) {
  return new Promise((resolve, reject) => {
    let since = 0;
    const timer = setInterval(() => {
      if (!token.stopped) return;
      since = since || Date.now();
      if (Date.now() - since < grace) return;
      token.abandoned = true;
      clearInterval(timer);
      reject(new Paused());
    }, every);
    work.then(
      (v) => { clearInterval(timer); resolve(v); },
      (e) => { clearInterval(timer); reject(e); });
  });
}

export const newResult = () => ({ uploaded: 0, already: 0, failed: 0, tooBig: 0, stopped: null, lastError: "" });

/** Version 1.1 had one channel and one folder list; they become the first rule. */
export function migrate(saved, account) {
  const settings = { ...DEFAULTS, ...saved };
  if (!Array.isArray(settings.rules)) {
    settings.rules = account && account.channel
      ? [{ channel: account.channel, folders: [...(settings.folders || [])] }]
      : [];
  }
  return settings;
}

export function normalizeLedger(saved) {
  const ledger = { byMedia: {}, byHash: {}, historyIds: [], dirty: false, ...saved };
  // Uploaded with an older version: nothing has been saved to the channel yet.
  if (!ledger.historyIds.length && Object.keys(ledger.byHash).length) ledger.dirty = true;
  return ledger;
}

export function isDone(item, ledger, restored = {}) {
  const hash = ledger.byMedia[mediaKey(item)];
  return !!hash && !!(ledger.byHash[hash] || restored[hash]);
}

export function pendingItems(items, ledger, restored = {}) {
  return items.filter((m) => !isDone(m, ledger, restored));
}

/** Only the files in the given folders and of the chosen types. */
export function selectMedia(items, settings, folders) {
  const wanted = new Set(folders);
  return items.filter((m) => wanted.has(m.folder) && (m.kind === "v" ? settings.videos : settings.photos));
}

export function listFolders(items) {
  const found = new Map();
  for (const m of items) {
    const f = found.get(m.folder) || { id: m.folder, name: m.folderName, path: m.path, photos: 0, videos: 0 };
    if (m.kind === "v") f.videos++; else f.photos++;
    found.set(m.folder, f);
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function makeHistory(ledger) {
  return JSON.stringify({ app: "teledrive", version: 1, hashes: Object.keys(ledger.byHash) });
}

export function parseHistory(text) {
  const data = JSON.parse(text);
  if (!data || data.app !== "teledrive" || !Array.isArray(data.hashes)) throw new Error("Not a TeleDrive history file");
  return data.hashes.filter((h) => /^[0-9a-f]{64}$/.test(h));
}

const reason = (e) => String((e && (e.errorMessage || e.message)) || e);

/**
 * jobs: [{ channel: {id, title}, items }] - one per backup rule.
 * io: { hash(item), canUpload(), shouldStop(), upload(channel, item, onProgress),
 *       loadLedger(channelId), saveLedger(channelId, ledger), restored(),
 *       readHistory(channel, knownIds) -> {ids, hashes}, writeHistory(channel, text, oldIds) -> id,
 *       saveFailed(failed), status(text, fraction) }
 * failed: map of failKey -> details, updated in place. only: retry just these failKeys.
 */
export async function runBackup(io, jobs, failed = {}, only = null, result = newResult()) {
  const restored = io.restored();

  // Forget failures of files that were deleted or are no longer part of a rule.
  const present = new Set();
  for (const job of jobs) for (const m of job.items) present.add(failKey(job.channel.id, mediaKey(m)));
  for (const key of Object.keys(failed)) if (!present.has(key)) delete failed[key];
  io.saveFailed(failed);

  const halted = () => {
    if (io.shouldStop()) result.stopped = "user";
    else if (!io.canUpload()) result.stopped = "network";
    return !!result.stopped;
  };

  for (const job of jobs) {
    const { channel } = job;
    if (result.stopped || halted()) break;
    const inScope = (m) => !only || only.has(failKey(channel.id, mediaKey(m)));
    if (!job.items.some(inScope)) continue;

    const ledger = normalizeLedger(io.loadLedger(channel.id));
    const save = () => io.saveLedger(channel.id, ledger);
    const pushHistory = async () => {
      const id = await io.writeHistory(channel, makeHistory(ledger), ledger.historyIds);
      ledger.historyIds = id ? [id] : [];
      ledger.dirty = false;
      save();
    };

    // Without the history from the channel a new phone would upload everything again,
    // so nothing is uploaded to this channel if it cannot be read.
    try {
      io.status(`Checking history in ${channel.title}`);
      const history = await io.readHistory(channel, ledger.historyIds);
      for (const h of history.hashes) if (!ledger.byHash[h]) ledger.byHash[h] = 1;
      ledger.historyIds = [...new Set([...ledger.historyIds, ...history.ids])];
      if (ledger.historyIds.length !== 1 && Object.keys(ledger.byHash).length) ledger.dirty = true;
      save();
      // History that was not saved last time (for example after Stop) is saved first.
      if (ledger.dirty && io.canUpload()) await pushHistory().catch((e) => { if (e instanceof Paused) throw e; });
    } catch (e) {
      if (e instanceof Paused) { halted(); result.stopped = result.stopped || "network"; break; }
      result.failed++;
      result.lastError = `${channel.title}: ${reason(e)}`;
      continue;
    }

    const failedBefore = (m) => (failed[failKey(channel.id, mediaKey(m))] ? 1 : 0);
    // Oldest first; files that failed before go last so they cannot block the others.
    const todo = pendingItems(job.items, ledger, restored).filter(inScope)
      .sort((a, b) => failedBefore(a) - failedBefore(b) || a.added - b.added);
    let failsInARow = 0; // per rule, so one broken rule cannot block the others

    for (let i = 0; i < todo.length; i++) {
      const item = todo[i];
      const key = failKey(channel.id, mediaKey(item));
      const label = `${channel.title}, ${i + 1} of ${todo.length}: ${item.name}`;
      const note = (error) => {
        failed[key] = { channel: channel.title, name: item.name, error };
        io.saveFailed(failed);
      };
      if (halted()) break;
      if (item.size > MAX_SIZE) { result.tooBig++; note("Larger than 2 GB"); continue; }
      if (!(item.size > 0)) continue;
      try {
        io.status(`Checking ${label}`, i / todo.length);
        const hash = await io.hash(item);
        let sent = false;
        if (ledger.byHash[hash] || restored[hash]) {
          result.already++;
        } else {
          io.status(`Uploading ${label}`, i / todo.length);
          await io.upload(channel, item, (f) => io.status(`Uploading ${label} (${Math.floor(f * 100)}%)`, (i + f) / todo.length));
          ledger.byHash[hash] = Date.now();
          ledger.dirty = true;
          result.uploaded++;
          sent = true;
        }
        ledger.byMedia[mediaKey(item)] = hash;
        save();
        if (failed[key]) { delete failed[key]; io.saveFailed(failed); }
        failsInARow = 0;
        if (sent && result.uploaded % HISTORY_EVERY === 0) await pushHistory().catch(() => {});
      } catch (e) {
        if (e instanceof Paused) { result.stopped = io.shouldStop() ? "user" : "network"; break; }
        result.failed++;
        result.lastError = `${item.name}: ${reason(e)}`;
        note(reason(e));
        if (++failsInARow >= 3) { result.errors = true; break; }
      }
    }

    // Not after Stop, which must be quick: the next run saves it first. Failures retry the same way.
    if (io.shouldStop()) result.stopped = "user";
    if (ledger.dirty && result.stopped !== "user" && io.canUpload()) {
      try {
        await pushHistory();
      } catch (e) {
        result.lastError = `History not saved in ${channel.title}: ${reason(e)}`;
      }
    }
  }
  return result;
}

export function summary(r) {
  const parts = [`${r.uploaded} uploaded`, `${r.failed} failed`];
  if (r.already) parts.push(`${r.already} already backed up`);
  if (r.tooBig) parts.push(`${r.tooBig} over 2 GB skipped`);
  const why = { user: "Stopped. ", network: "Paused: waiting for an allowed network. " };
  const error = r.failed && r.lastError ? ` Last error: ${r.lastError}` : "";
  return (why[r.stopped] || (r.errors ? "Some files were left after repeated errors. " : "")) + parts.join(", ") + "." + error;
}

// ---- restore ----

const EXTENSIONS = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic",
  heif: "image/heif", dng: "image/x-adobe-dng", mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska",
  webm: "video/webm", "3gp": "video/3gpp", avi: "video/x-msvideo",
};

/** Image or video type of a file, or "" if it is something else. */
export function mediaType(name, mime) {
  if (/^(image|video)\//.test(mime || "")) return mime;
  return EXTENSIONS[String(name).split(".").pop().toLowerCase()] || "";
}

export function safeName(name, fallback) {
  const clean = String(name || "").replace(/[\x00-\x1f\\/:*?"<>|]/g, "_").replace(/^\.+/, "").trim();
  if (!clean) return fallback;
  if (clean.length <= 100) return clean;
  const dot = clean.lastIndexOf(".");
  const ext = dot > 0 && clean.length - dot <= 10 ? clean.slice(dot) : "";
  return clean.slice(0, 100 - ext.length) + ext;
}

/**
 * files: [{key, name, size, mime}]; local: media already on the phone.
 * io: { canUpload(), shouldStop(), exists(ref), download(file, onProgress) -> {ref, hash},
 *       save(state), status(text, fraction) }
 */
export async function runRestore(io, files, local, state) {
  const result = { restored: 0, already: 0, failed: 0, stopped: null, lastError: "" };
  const onPhone = new Set(local.map((m) => `${m.name}:${m.size}`));
  let failsInARow = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (io.shouldStop()) { result.stopped = "user"; break; }
    const ref = state.files[file.key];
    if ((ref && io.exists(ref)) || onPhone.has(`${file.name}:${file.size}`)) { result.already++; continue; }
    if (!io.canUpload()) { result.stopped = "network"; break; }
    const label = `Downloading ${i + 1} of ${files.length}: ${file.name}`;
    try {
      io.status(label, i / files.length);
      const saved = await io.download(file, (f) => io.status(`${label} (${Math.floor(f * 100)}%)`, (i + f) / files.length));
      state.files[file.key] = saved.ref;
      state.hashes[saved.hash] = 1; // never uploaded again
      io.save(state);
      result.restored++;
      failsInARow = 0;
    } catch (e) {
      if (e instanceof Paused) { result.stopped = io.shouldStop() ? "user" : "network"; break; }
      result.failed++;
      result.lastError = `${file.name}: ${reason(e)}`;
      if (++failsInARow >= 10) { result.stopped = "errors"; break; }
    }
  }
  return result;
}

export function restoreSummary(r) {
  const parts = [`${r.restored} restored`, `${r.failed} failed`];
  if (r.already) parts.push(`${r.already} already on this phone`);
  const why = { user: "Stopped. ", network: "Paused: no allowed network. ", errors: "Stopped after repeated errors. " };
  const error = r.failed && r.lastError ? ` Last error: ${r.lastError}` : "";
  return (why[r.stopped] || "") + parts.join(", ") + "." + error;
}
