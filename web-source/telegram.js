// Telegram access through the user's own account (MTProto over secure WebSocket).
import bigInt from "big-integer";
import { Buffer } from "buffer";
import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions";
import { PromisedWebSockets } from "telegram/extensions/PromisedWebSockets";
import { Paused, abortable, mediaType, safeName, parseHistory } from "./engine.js";

const PART = 512 * 1024;
const BIG = 10 * 1024 * 1024;
const WORKERS = 4;

export async function createClient(apiId, apiHash, session) {
  const client = new TelegramClient(new StringSession(session || ""), apiId, apiHash, {
    // Limited, so an abandoned connection attempt ends; every request has its own timeout.
    connectionRetries: 30,
    useWSS: true,
    networkSocket: PromisedWebSockets,
    // Short waits are handled by the library, longer ones by call() below.
    floodSleepThreshold: 20,
    deviceModel: "TeleDrive (Android)",
    appVersion: "1.0",
  });
  try {
    if (!(await withTimeout(client.connect(), 90000))) throw new Error("no connection");
  } catch (e) {
    client.destroy().catch(() => {});
    throw new Error("Could not connect to Telegram. Check your internet.");
  }
  return client;
}

export async function login(client, ask) {
  let failure;
  try {
    await client.start({
      phoneNumber: () => ask("phone"),
      phoneCode: () => ask("code"),
      password: () => ask("password"),
      onError: async (e) => { failure = e; return true; },
    });
  } catch (e) {
    throw failure || e;
  }
  return client.session.save();
}

const toChannel = (c) => ({ id: c.id.toString(), accessHash: c.accessHash.toString(), title: c.title });

export async function listChannels(client) {
  // All chats: a quiet backup channel can be far down the list.
  const dialogs = await withTimeout(client.getDialogs({}), 180000);
  return dialogs
    .map((d) => d.entity)
    .filter((e) => e && e.className === "Channel" && !e.left && e.accessHash &&
      (e.creator || (e.adminRights && e.adminRights.postMessages)))
    .map(toChannel);
}

export async function createChannel(client, title) {
  const res = await call(client, new Api.channels.CreateChannel({
    title, about: "Private photo and video backup", broadcast: true,
  }));
  return toChannel(res.chats[0]);
}

const randomId = () => bigInt.randBetween("1", "9223372036854775806");

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Network timeout")), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const never = () => false;

/** Waits as long as Telegram asks to (up to 30 minutes), then lets the caller try again. */
async function floodWait(e, abort) {
  if (!e || !(e.seconds > 0) || e.seconds > 1800) throw e;
  await abortable(sleep((e.seconds + 1) * 1000), abort);
}

/** abort also interrupts a waiting request; holdOn only interrupts a flood wait. */
async function call(client, request, { abort = never, holdOn = abort, timeout = 60000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await abortable(withTimeout(client.invoke(request), timeout), abort);
    } catch (e) {
      if (attempt >= 3) throw e;
      await floodWait(e, holdOn);
    }
  }
}

export async function checkSession(client) {
  try {
    await call(client, new Api.updates.GetState());
  } catch (e) {
    if (e.code === 401 || /AUTH_KEY|SESSION_(REVOKED|EXPIRED)|USER_DEACTIVATED/.test(e.errorMessage || "")) {
      throw new Error("Telegram session ended. Log out and log in again.");
    }
    throw e;
  }
}

/** read(offset, length) -> Promise<Buffer>; abort() -> true when the upload must pause. */
export async function uploadMedia(client, channel, item, read, preview, onProgress, abort, gallery, info) {
  const parts = Math.ceil(item.size / PART);
  const big = item.size > BIG;
  const fileId = randomId();
  let next = 0, done = 0, broken = false;

  async function worker() {
    while (!broken && next < parts) {
      const i = next++;
      try {
        if (abort()) throw new Paused();
        const length = Math.min(PART, item.size - i * PART);
        const bytes = await read(i * PART, length);
        if (bytes.length !== length) throw new Error("File changed or could not be read");
        const request = big
          ? new Api.upload.SaveBigFilePart({ fileId, filePart: i, fileTotalParts: parts, bytes })
          : new Api.upload.SaveFilePart({ fileId, filePart: i, bytes });
        await call(client, request, { abort, timeout: 180000 });
        onProgress(++done / parts);
      } catch (e) {
        broken = true;
        throw e;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(WORKERS, parts) }, worker));
  if (abort()) throw new Paused();

  const file = big
    ? new Api.InputFileBig({ id: fileId, parts, name: item.name })
    : new Api.InputFile({ id: fileId, parts, name: item.name, md5Checksum: "" });
  // A missing preview must never block the backup itself.
  let thumb;
  try {
    const bytes = await preview();
    const id = randomId();
    await call(client, new Api.upload.SaveFilePart({ fileId: id, filePart: 0, bytes }), { abort });
    thumb = new Api.InputFile({ id, parts: 1, name: "thumb.jpg", md5Checksum: "" });
  } catch (e) { thumb = undefined; }

  const peer = new Api.InputPeerChannel({ channelId: bigInt(channel.id), accessHash: bigInt(channel.accessHash) });
  const name = new Api.DocumentAttributeFilename({ fileName: item.name });
  // Not interrupted while the message is being posted, or it could be posted without being recorded.
  const send = (media) => call(client, new Api.messages.SendMedia({
    peer,
    media,
    message: new Date(item.added * 1000).toISOString().slice(0, 10),
    randomId: randomId(),
    silent: true,
  }), { holdOn: abort, timeout: 180000 });
  // A document keeps the original file; Telegram does not compress it.
  const document = () => new Api.InputMediaUploadedDocument({
    file, thumb, mimeType: item.mime || "application/octet-stream", attributes: [name], forceFile: true,
  });

  // Gallery view: shown as a photo or a playable video. Telegram compresses photos.
  if (gallery && item.kind === "i" && !big && /^image\/(jpeg|png|webp)$/.test(item.mime)) {
    try {
      await send(new Api.InputMediaUploadedPhoto({ file }));
      return;
    } catch (e) {
      // Telegram refuses some pictures (very long or very large ones): send those as files.
      if (!/^(PHOTO|IMAGE)_/.test((e && e.errorMessage) || "")) throw e;
    }
  }
  if (gallery && item.kind === "v") {
    let meta;
    try { meta = await info(); } catch (e) { meta = null; }
    if (meta && meta.w > 0 && meta.h > 0) {
      await send(new Api.InputMediaUploadedDocument({
        file, thumb, mimeType: item.mime || "video/mp4",
        attributes: [new Api.DocumentAttributeVideo({ duration: meta.duration, w: meta.w, h: meta.h, supportsStreaming: true }), name],
      }));
      return;
    }
  }
  await send(document());
}

const HISTORY_TAG = "#teledrivehistory";
const HISTORY_FILE = "teledrive-history.json";

const peerOf = (channel) => new Api.InputPeerChannel({ channelId: bigInt(channel.id), accessHash: bigInt(channel.accessHash) });
const fileName = (doc) => {
  const a = (doc.attributes || []).find((x) => x.className === "DocumentAttributeFilename");
  return a ? a.fileName : "";
};
const isHistory = (m) => !!(m && m.media && m.media.document && m.message === HISTORY_TAG
  && fileName(m.media.document) === HISTORY_FILE);

/** The saved upload history of a channel. Files whose id is in knownIds were merged before. */
export async function readHistory(client, channel, knownIds) {
  const found = await withTimeout(client.getMessages(peerOf(channel), { search: "teledrivehistory", limit: 20 }), 90000);
  const ids = [], hashes = [];
  for (const m of found) {
    if (!isHistory(m)) continue;
    ids.push(m.id);
    if (knownIds.includes(m.id)) continue;
    const data = await withTimeout(client.downloadMedia(m, {}), 180000);
    hashes.push(...parseHistory(data.toString("utf8")));
  }
  return { ids, hashes };
}

/** Posts the new history file first and only then removes the older history files. */
export async function writeHistory(client, channel, text, oldIds) {
  const data = Buffer.from(text, "utf8");
  const id = randomId();
  const parts = Math.max(1, Math.ceil(data.length / PART));
  for (let i = 0; i < parts; i++) {
    await call(client, new Api.upload.SaveFilePart({
      fileId: id, filePart: i, bytes: data.subarray(i * PART, (i + 1) * PART),
    }));
  }
  const updates = await call(client, new Api.messages.SendMedia({
    peer: peerOf(channel),
    media: new Api.InputMediaUploadedDocument({
      file: new Api.InputFile({ id, parts, name: HISTORY_FILE, md5Checksum: "" }),
      mimeType: "application/json",
      attributes: [new Api.DocumentAttributeFilename({ fileName: HISTORY_FILE })],
      forceFile: true,
    }),
    message: HISTORY_TAG,
    randomId: randomId(),
    silent: true,
  }), { timeout: 120000 });
  const posted = ((updates && updates.updates) || []).find((u) => u.message && u.message.id);
  const newId = posted ? posted.message.id : null;
  const old = oldIds.filter((x) => x !== newId);
  if (newId && old.length) {
    try {
      // Delete only messages that really are history files.
      const messages = await withTimeout(client.getMessages(peerOf(channel), { ids: old }), 60000);
      const stale = messages.filter(isHistory).map((m) => m.id);
      if (stale.length) {
        await call(client, new Api.channels.DeleteMessages({
          channel: new Api.InputChannel({ channelId: bigInt(channel.id), accessHash: bigInt(channel.accessHash) }),
          id: stale,
        }));
      }
    } catch (e) { /* an extra history file is harmless */ }
  }
  return newId;
}

function describe(channel, m) {
  const media = m.media;
  if (!media || isHistory(m)) return null;
  if (media.photo && media.photo.sizes) {
    const sizes = media.photo.sizes.flatMap((s) => s.sizes || (s.size ? [s.size] : []));
    return { id: m.id, key: `${channel.id}:${m.id}`, name: `photo_${m.date}_${m.id}.jpg`,
      size: Math.max(0, ...sizes), mime: "image/jpeg", exact: false };
  }
  const doc = media.document;
  if (!doc) return null;
  const mime = mediaType(fileName(doc), doc.mimeType);
  if (!mime) return null;
  const ext = mime.startsWith("video/") ? ".mp4" : ".jpg";
  return { id: m.id, key: `${channel.id}:${m.id}`, name: safeName(fileName(doc), `file_${m.date}_${m.id}${ext}`),
    size: Number(doc.size.toString()), mime, exact: true };
}

/** All photos and videos in a channel, oldest first. */
export async function listRemote(client, channel, stop, onCount) {
  const files = [];
  let offsetId = 0, waits = 0;
  for (;;) {
    try {
      const messages = client.iterMessages(peerOf(channel), { offsetId })[Symbol.asyncIterator]();
      for (;;) {
        const { value: m, done } = await withTimeout(messages.next(), 90000);
        if (done) return files.reverse();
        if (stop()) throw new Paused();
        offsetId = m.id;
        const file = describe(channel, m);
        if (file) {
          file.message = m;
          files.push(file);
          if (files.length % 100 === 0) onCount(files.length);
        }
      }
    } catch (e) {
      if (++waits > 20) throw e;
      await floodWait(e, stop); // then continue after the last message seen
    }
  }
}

/** Streams one file to write(chunk); large videos are never held in memory. */
export async function downloadFile(client, channel, file, write, onProgress, abort, idle = 150000) {
  let received = 0;
  const attempt = () => {
    let last = Date.now();
    let dead = false;
    const download = client.downloadMedia(file.message, {
      outputFile: {
        write: async (chunk) => {
          if (dead || abort()) throw new Paused();
          last = Date.now();
          write(chunk);
          received += chunk.length;
          if (file.size) onProgress(Math.min(1, received / file.size));
        },
      },
    });
    // Give up if nothing arrives for a long time.
    return new Promise((resolve, reject) => {
      const timer = setInterval(() => {
        const stalled = Date.now() - last > idle;
        if (!stalled && !abort()) return;
        dead = true;
        clearInterval(timer);
        reject(stalled ? new Error("Network timeout") : new Paused());
      }, Math.min(500, idle));
      download.then((v) => { clearInterval(timer); resolve(v); }, (e) => { clearInterval(timer); reject(e); });
    });
  };
  try {
    await attempt();
  } catch (e) {
    // Telegram links expire during long restores: get a fresh one, if nothing was written yet.
    if (received || !/FILE_REFERENCE/.test((e && e.errorMessage) || "")) throw e;
    [file.message] = await withTimeout(client.getMessages(peerOf(channel), { ids: [file.id] }), 60000);
    await attempt();
  }
  if (!received || (file.exact && received !== file.size)) throw new Error("Download was incomplete");
}
