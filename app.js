/* Family Room — Pure Vanilla JavaScript (Zero External Frameworks) */

/* ============================================================================
   BACKEND — Telegram Bot API (direct) + Cloudflare Worker
   Sending goes straight from this device to Telegram with the bot token from
   setup. History, approval and push registration go through the worker.
   ============================================================================ */

// The deployed worker. This is the default value shown in setup.
const DEFAULT_WORKER_URL = 'https://family-room.familyroom.workers.dev';
// The shared service that hosts new rooms. Existing rooms keep their own worker.
const ROOMS_URL = 'https://family-room-rooms.familyroom.workers.dev';
const TG_API = 'https://api.telegram.org';
// Bumped on every deploy. The worker records it per device so a phone running a
// stale build is visible from the server instead of guessed from a screenshot.
const APP_BUILD = 'v46';
let buildReported = false;

function workerBase() {
  const url = (state.config && state.config.workerUrl) || DEFAULT_WORKER_URL;
  return String(url).replace(/\/+$/, '');
}

// Rooms share one service, each under its own id. The family room on its own
// worker has no room id, so its paths stay exactly as they were.
function apiBase() {
  const room = state.prefs && state.prefs.roomId;
  return room ? `${workerBase()}/r/${encodeURIComponent(room)}` : workerBase();
}

function deviceHeaders() {
  return {
    'content-type': 'application/json',
    'x-device-id': state.prefs.deviceId || '',
    'x-device-key': state.prefs.deviceKey || ''
  };
}

function reportToWorker(path, payload) {
  try {
    fetch(apiBase() + path, {
      method: 'POST',
      headers: deviceHeaders(),
      body: JSON.stringify({ build: APP_BUILD, ...payload })
    }).catch(() => {});
  } catch {
    /* diagnostics must never break a send */
  }
}

async function workerFetch(path, options = {}) {
  const res = await fetch(apiBase() + path, {
    ...options,
    headers: { ...deviceHeaders(), ...(options.headers || {}) }
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const code = (data && (data.error || data.detail)) || `http_${res.status}`;
    const friendly = {
      not_approved: t('errNotApproved'),
      unauthorized: t('errDeviceReset'),
      bad_request: t('errBadRequest'),
      not_found: t('errWorkerOld')
    }[code] || code;
    const err = new Error(friendly);
    err.status = res.status;
    err.code = code;
    err.data = data;
    throw err;
  }
  return data;
}

function sendToken() {
  const cfg = state.config || {};
  return cfg.personalToken || cfg.botToken || '';
}

async function tgCall(method, payload, isForm = false) {
  const token = sendToken();
  if (!token) throw new Error(t('invalidToken'));
  // Relay mode: this phone cannot reach Telegram directly (blocked network), so
  // the family worker makes the call with this device's own bot token instead.
  if (state.prefs.relayMode) return await relayCall(method, payload, isForm);
  const init = { method: 'POST' };
  if (isForm) {
    init.body = payload;
  } else {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(payload);
  }
  let res;
  try {
    res = await fetch(`${TG_API}/bot${token}/${method}`, init);
  } catch {
    const err = new Error(t('uploadFailed'));
    err.code = 'network';
    throw err;
  }
  const data = await res.json().catch(() => null);
  if (!data || !data.ok) {
    const why = (data && data.description) || `HTTP ${res.status}`;
    throw new Error(`${method}: ${why}`);
  }
  return data.result;
}

function relayHeaders() {
  const h = deviceHeaders();
  delete h['content-type'];
  return h;
}

/** Send through the family worker, which calls Telegram with this device's bot. */
async function relayCall(method, payload, isForm = false) {
  const token = sendToken();
  if (!token) throw new Error(t('invalidToken'));
  if (isForm) {
    const fd = new FormData();
    for (const [k, v] of payload.entries()) fd.append(k, v);
    fd.append('token', token);
    fd.append('method', method);
    fd.append('groupId', activeGroupId());
    let res;
    try {
      res = await fetch(`${apiBase()}/relay/file`, { method: 'POST', headers: relayHeaders(), body: fd });
    } catch {
      throw new Error(t('uploadFailed'));
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok) {
      throw new Error(`${method}: ${(data && (data.detail || data.error)) || `HTTP ${res.status}`}`);
    }
    return data.result;
  }
  const data = await workerFetch('/relay', {
    method: 'POST',
    body: JSON.stringify({ token, method, params: payload, groupId: activeGroupId() })
  });
  if (!data || !data.ok) throw new Error(`${method}: ${(data && data.error) || 'relay_failed'}`);
  return data.result;
}

/** A phone that was cut off from Telegram may get it back; check once per launch. */
async function probeDirectLink() {
  if (!state.prefs.relayMode) return;
  const token = sendToken();
  if (!token) return;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    const res = await fetch(`${TG_API}/bot${token}/getMe`, { signal: ctl.signal });
    clearTimeout(timer);
    if (res && res.ok) {
      state.prefs.relayMode = false;
      await savePrefs();
    }
  } catch {
    // still blocked: stay on relay
  }
}

function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function ensureDeviceIdentity() {
  if (!state.prefs.deviceId || !state.prefs.deviceKey) {
    state.prefs.deviceId = randomHex(16);
    state.prefs.deviceKey = randomHex(32);
    await savePrefs();
  }
}

// The worker tells us which Telegram group the bot lives in.
async function ensureChatId(force = false) {
  if (!force && state.config && state.config.chatId) return state.config.chatId;
  const session = await workerFetch('/session');
  if (!session || !session.chatId) {
    const err = new Error(t('noGroupYet'));
    err.code = 'no_group';
    throw err;
  }
  state.config = { ...state.config, chatId: session.chatId };
  await saveConfig(state.config.botToken, state.config.workerUrl, session.chatId, state.config.personalToken);
  return session.chatId;
}

/**
 * Send a text message to the family Telegram group.
 */
function senderPrefix() {
  // With their own bot the name is already on the message; only the shared
  // family bot needs the text prefix to say who sent it.
  if (state.config && state.config.personalToken) return '';
  const name = (state.prefs.profileName || '').trim();
  return name ? `${name}: ` : '';
}

function prefixed(text) {
  const body = (text || '').trim();
  const prefix = senderPrefix();
  return prefix + body;
}

let diaryPubCache = null;

async function diaryPublicKeyObj() {
  const jwk = state.crypto && state.crypto.pub;
  if (!jwk) return null;
  if (diaryPubCache) return diaryPubCache;
  try {
    diaryPubCache = await crypto.subtle.importKey('jwk', jwk, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
    return diaryPubCache;
  } catch {
    return null;
  }
}

// Total encryption: seal the text on the phone, so the Telegram group itself only
// ever carries ciphertext. Without the family key a message is unreadable there.
async function sealForTelegram(plain) {
  const text = String(plain || '');
  if (!text) return text;
  if (!(state.crypto && state.crypto.e2e)) return text;
  const pub = await diaryPublicKeyObj();
  if (!pub) return text;
  try {
    const aes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, new TextEncoder().encode(text));
    const rawKey = await crypto.subtle.exportKey('raw', aes);
    const wrapped = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, pub, rawKey);
    return `E2E1.${b64uFromBuf(iv)}.${b64uFromBuf(ct)}.${b64uFromBuf(wrapped)}`;
  } catch {
    return text;
  }
}

function parseSealedText(text) {
  const s = String(text || '');
  if (!s.startsWith('E2E1.')) return null;
  const parts = s.split('.');
  if (parts.length !== 4 || !parts[1] || !parts[2] || !parts[3]) return null;
  return { v: 1, iv: parts[1], ct: parts[2], key: parts[3] };
}

async function sendMessage(payload) {
  const chatId = await ensureChatId();
  const sealed = await sealForTelegram(prefixed(payload.text));
  const result = await tgCall('sendMessage', {
    chat_id: chatId,
    text: sealed,
    link_preview_options: { is_disabled: false }
  });
  return {
    ok: true,
    remoteId: String(result.message_id),
    deliveredAt: Date.now(),
    mirrors: [{ type: 'text', text: sealed, tgId: result && result.message_id }]
  };
}

async function personalBot() {
  const token = state.config && state.config.personalToken;
  if (!token) return null;
  if (state.personalBotCache && state.personalBotCache.token === token) return state.personalBotCache.bot;
  try {
    const res = await fetch(`${TG_API}/bot${token}/getMe`);
    const data = await res.json();
    const bot = data && data.ok ? { id: data.result.id, username: data.result.username, name: data.result.first_name } : null;
    state.personalBotCache = { token, bot };
    return bot;
  } catch {
    return null;
  }
}

async function mirrorToWorker(items) {
  if (!items || !items.length) return [];
  try {
    const bot = await personalBot();
    const res = await workerFetch('/mirror', {
      method: 'POST',
      body: JSON.stringify({ items, groupId: activeGroupId(), botId: bot ? bot.id : null, botUsername: bot ? bot.username : null })
    });
    return (res && res.ids) || [];
  } catch {
    return [];
  }
}

function fileExtOf(name = '', mime = '') {
  const fromName = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  if (fromName) return fromName;
  if (mime.includes('pdf')) return 'pdf';
  if (mime.startsWith('image/')) return mime.split('/')[1];
  return 'bin';
}

async function sendAlbum(chatId, kind, items, caption, captions = null) {
  const fd = new FormData();
  fd.append('chat_id', chatId);
  const media = items.map((item, i) => {
    const key = `file${i}`;
    const ext = kind === 'photo' ? 'jpg' : fileExtOf(item.fileName || '', item.blob.type);
    fd.append(key, item.blob, item.fileName || `${kind}-${i + 1}.${ext}`);
    const entry = { type: kind, media: `attach://${key}` };
    const own = captions && captions[i];
    if (own) entry.caption = own;
    else if (i === 0 && caption) entry.caption = caption;
    if (kind === 'video') entry.supports_streaming = true;
    return entry;
  });
  fd.append('media', JSON.stringify(media));
  return await tgCall('sendMediaGroup', fd, true);
}

// Media sealing: with Total encryption on, the file itself becomes ciphertext
// and the caption carries only the envelope plus what the file was. Telegram
// ends up holding a nameless blob it cannot open, and the app rebuilds the
// picture from it on the phones that hold the family key.
async function sealMediaBlob(blob, meta) {
  try {
    if (!(state.crypto && state.crypto.e2e) || !blob) return null;
    const pub = await diaryPublicKeyObj();
    if (!pub) return null;
    const buf = await blob.arrayBuffer();
    const aes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, buf);
    const rawKey = await crypto.subtle.exportKey('raw', aes);
    const wrapped = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, pub, rawKey);
    const metaB64 = b64uFromBuf(new TextEncoder().encode(JSON.stringify(meta || {})));
    return {
      blob: new Blob([ct], { type: 'application/octet-stream' }),
      envelope: `E2EM1.${b64uFromBuf(iv)}.${b64uFromBuf(wrapped)}.${metaB64}`
    };
  } catch {
    return null;
  }
}

function parseMediaEnvelope(text) {
  const s = String(text || '');
  if (!s.startsWith('E2EM1.')) return null;
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let meta = {};
  try {
    meta = JSON.parse(new TextDecoder().decode(bufFromB64u(parts[3]))) || {};
  } catch {
    meta = {};
  }
  return { v: 1, iv: parts[1], key: parts[2], meta };
}

/**
 * Upload photos, videos, multi-part videos, voice notes, documents.
 * payload.message is the local message object (it carries the file blobs).
 */
// Telegram takes at most 50 MB per file from a bot, so a big video goes up in
// pieces that the app plays back to back. 19 MB keeps every piece well inside
// the limit after encryption adds its small overhead.
const MEDIA_CHUNK = 19 * 1024 * 1024;

function splitVideoParts(file) {
  if (!file || file.size <= MEDIA_CHUNK) {
    return [{ blob: file, fileName: file.name, duration: 0, objectUrl: URL.createObjectURL(file) }];
  }
  const count = Math.ceil(file.size / MEDIA_CHUNK);
  const out = [];
  for (let i = 0; i < count; i++) {
    const start = i * MEDIA_CHUNK;
    const slice = file.slice(start, Math.min(file.size, start + MEDIA_CHUNK));
    out.push({
      blob: slice,
      fileName: `${file.name || 'video.mp4'}.part${i + 1}`,
      duration: 0,
      partIndex: i,
      objectUrl: i === 0 ? URL.createObjectURL(file) : null
    });
  }
  return out;
}

async function sendMedia(payload, onProgress = () => {}) {
  const msg = payload.message || {};
  const chatId = await ensureChatId();
  const captionPlain = prefixed((msg.caption || '').trim());
  const caption = await sealForTelegram(captionPlain);
  let mirrors = [];

  // A sealed file goes up as a nameless document whose caption is the envelope.
  // Telegram keeps bytes it cannot open and never sees the file's name or type.
  const sealAll = async (list, metaOf) => {
    const out = [];
    for (let i = 0; i < list.length; i++) out.push(await sealMediaBlob(list[i].blob, metaOf(list[i], i)));
    return out.every(Boolean) ? out : null;
  };

  // Telegram refuses a media group whose whole request is too big, even when
  // every piece inside it is fine. So pieces always go up one request at a time.
  const sendSealedAlbum = async (sealedList, kind) => {
    const sent = [];
    for (let i = 0; i < sealedList.length; i++) {
      const fd = new FormData();
      fd.append('chat_id', chatId);
      fd.append('document', sealedList[i].blob, `${kind}-${i + 1}.bin`);
      fd.append('caption', sealedList[i].envelope);
      sent.push(await tgCall('sendDocument', fd, true));
      onProgress(20 + Math.round((70 * (i + 1)) / sealedList.length));
    }
    return sent;
  };

  const sealedMirrors = (sent, caps, kind) =>
    (sent || []).map((m, i) => ({
      type: 'document',
      fileId: m && m.document ? m.document.file_id : null,
      tgId: m && m.message_id,
      fileName: `${kind}-${i + 1}.bin`,
      mime: 'application/octet-stream',
      text: caps[i] || ''
    }));

  if (msg.type === 'photos') {
    const items = (msg.media || []).filter((p) => p.blob);
    if (!items.length) throw new Error(t('uploadFailed'));
    onProgress(12);
    const sealed = await sealAll(items, (it, i) => ({
      t: 'photo',
      m: (it.blob && it.blob.type) || 'image/jpeg',
      n: it.fileName || 'photo.jpg',
      cap: captionPlain,
      g: items.length > 1 ? msg.id || null : null,
      p: i,
      c: items.length
    }));
    if (sealed) {
      const sent = await sendSealedAlbum(sealed, 'photo');
      onProgress(100);
      return { ok: true, remoteId: `album_${Date.now()}`, deliveredAt: Date.now(), mirrors: sealedMirrors(sent, sealed.map((s) => s.envelope), 'photo') };
    }
    if (items.length === 1) {
      const fd = new FormData();
      fd.append('chat_id', chatId);
      fd.append('photo', items[0].blob, items[0].fileName || 'photo.jpg');
      if (caption) fd.append('caption', caption);
      onProgress(55);
      const sent = await tgCall('sendPhoto', fd, true);
      const ph = sent && sent.photo ? sent.photo[sent.photo.length - 1] : null;
      mirrors = [{ type: 'photo', fileId: ph && ph.file_id, tgId: sent && sent.message_id, text: caption || '' }];
    } else {
      const sent = await sendAlbum(chatId, 'photo', items, caption);
      mirrors = (sent || []).map((m, i) => ({
        type: 'photo',
        fileId: m && m.photo ? m.photo[m.photo.length - 1].file_id : null,
        tgId: m && m.message_id,
        text: i === 0 ? caption || '' : ''
      }));
    }
    onProgress(100);
    return { ok: true, remoteId: `album_${Date.now()}`, deliveredAt: Date.now(), mirrors };
  }

  if (msg.type === 'video') {
    const parts = (msg.parts || []).filter((p) => p.blob);
    if (!parts.length) throw new Error(t('uploadFailed'));
    onProgress(12);
    const sealed = await sealAll(parts, (p, i) => ({
      t: 'video',
      m: (p.blob && p.blob.type) || 'video/mp4',
      n: p.fileName || 'video.mp4',
      d: p.duration || null,
      cap: captionPlain,
      g: msg.id || null,
      p: i,
      c: parts.length
    }));
    if (sealed) {
      const sent = await sendSealedAlbum(sealed, 'video');
      onProgress(100);
      return { ok: true, remoteId: `album_${Date.now()}`, deliveredAt: Date.now(), mirrors: sealedMirrors(sent, sealed.map((s) => s.envelope), 'video') };
    }
    if (parts.length === 1) {
      const fd = new FormData();
      fd.append('chat_id', chatId);
      fd.append('video', parts[0].blob, parts[0].fileName || 'video.mp4');
      if (caption) fd.append('caption', caption);
      fd.append('supports_streaming', 'true');
      if (parts[0].duration) fd.append('duration', String(Math.round(parts[0].duration)));
      onProgress(55);
      const sent = await tgCall('sendVideo', fd, true);
      mirrors = [{
        type: 'video',
        fileId: sent && sent.video ? sent.video.file_id : null,
        thumbFileId: sent && sent.video && sent.video.thumbnail ? sent.video.thumbnail.file_id : null,
        duration: sent && sent.video ? sent.video.duration : null,
        tgId: sent && sent.message_id,
        text: caption || ''
      }];
    } else {
      const sent = [];
      for (let i = 0; i < parts.length; i++) {
        const fd = new FormData();
        fd.append('chat_id', chatId);
        fd.append('video', parts[i].blob, parts[i].fileName || `video-${i + 1}.mp4`);
        const mark = `FRP1:${msg.id || 'v'}:${i}:${parts.length}`;
        fd.append('caption', i === 0 && caption ? `${mark} ${caption}` : mark);
        fd.append('supports_streaming', 'true');
        sent.push(await tgCall('sendVideo', fd, true));
        onProgress(20 + Math.round((70 * (i + 1)) / parts.length));
      }
      mirrors = (sent || []).map((m, i) => ({
        type: 'video',
        fileId: m && m.video ? m.video.file_id : null,
        thumbFileId: m && m.video && m.video.thumbnail ? m.video.thumbnail.file_id : null,
        duration: m && m.video ? m.video.duration : null,
        tgId: m && m.message_id,
        text: i === 0 ? caption || '' : ''
      }));
    }
    onProgress(100);
    return { ok: true, remoteId: `album_${Date.now()}`, deliveredAt: Date.now(), mirrors };
  }

  if (msg.type === 'voice') {
    if (!msg.blob) throw new Error(t('uploadFailed'));
    const type = (msg.blob.type || '').toLowerCase();
    const isVoiceNative = type.includes('ogg') || type.includes('mpeg') || type.includes('mp4') || type.includes('m4a');
    const ext = type.includes('ogg') ? 'ogg' : type.includes('mp4') || type.includes('m4a') ? 'm4a' : 'webm';
    const fileName = `voice.${ext}`;

    const sealedVoice = await sealMediaBlob(msg.blob, { t: 'voice', m: msg.blob.type || 'audio/webm', n: fileName, d: msg.duration || null, cap: captionPlain });
    if (sealedVoice) {
      const fd = new FormData();
      fd.append('chat_id', chatId);
      fd.append('document', sealedVoice.blob, 'voice.bin');
      fd.append('caption', sealedVoice.envelope);
      onProgress(60);
      const sent = await tgCall('sendDocument', fd, true);
      onProgress(100);
      return {
        ok: true,
        remoteId: `voice_${Date.now()}`,
        deliveredAt: Date.now(),
        mirrors: [{
          type: 'document',
          fileId: sent && sent.document ? sent.document.file_id : null,
          tgId: sent && sent.message_id,
          fileName: 'voice.bin',
          mime: 'application/octet-stream',
          text: sealedVoice.envelope
        }]
      };
    }

    const sendAs = async (method, field) => {
      const fd = new FormData();
      fd.append('chat_id', chatId);
      fd.append(field, msg.blob, fileName);
      if (msg.duration && field === 'voice') fd.append('duration', String(Math.round(msg.duration)));
      const sent = await tgCall(method, fd, true);
      const media = sent && (sent.voice || sent.audio || sent.document);
      mirrors = [{ type: media === (sent && sent.voice) ? 'voice' : 'document', fileId: media ? media.file_id : null, tgId: sent && sent.message_id, fileName: fileName }];
      return sent;
    };

    onProgress(35);
    try {
      if (isVoiceNative) {
        await sendAs('sendVoice', 'voice');
      } else {
        await sendAs('sendAudio', 'audio');
      }
    } catch (err) {
      // Only switch format when Telegram actually rejected the file. A network
      // failure or a lost response may mean the voice note DID post, and sending
      // the fallback then would put the same recording in the room twice.
      const why = String((err && err.message) || '');
      const rejected = /Bad Request|wrong file|file must be|unsupported|MEDIA_|VOICE_MESSAGES/i.test(why);
      if (!rejected) throw err;
      // Telegram rejects some containers; keep the recording instead of losing it.
      await sendAs('sendDocument', 'document');
    }
    onProgress(100);
    return {
      ok: true,
      remoteId: `voice_${Date.now()}`,
      deliveredAt: Date.now(),
      mirrors: [{ type: 'voice', fileId: mirrors[0] && mirrors[0].fileId, tgId: mirrors[0] && mirrors[0].tgId, duration: msg.duration || null, text: '' }]
    };
  }

  if (msg.type === 'file') {
    const f = msg.file || {};
    if (!f.blob) throw new Error(t('uploadFailed'));
    const fileParts = Array.isArray(msg.parts) && msg.parts.length > 1 ? msg.parts.filter((p) => p.blob) : [];
    if (fileParts.length > 1) {
      onProgress(15);
      const sealedParts = await sealAll(fileParts, (p, i) => ({
        t: 'document',
        m: f.mime,
        n: `${f.name}.part${i + 1}`,
        cap: captionPlain,
        g: msg.id || null,
        p: i,
        c: fileParts.length
      }));
      if (sealedParts) {
        const sent = await sendSealedAlbum(sealedParts, 'file');
        onProgress(100);
        return { ok: true, remoteId: `doc_${Date.now()}`, deliveredAt: Date.now(), mirrors: sealedMirrors(sent, sealedParts.map((x) => x.envelope), 'file') };
      }
      const sentPlain = [];
      for (let i = 0; i < fileParts.length; i++) {
        const fdOne = new FormData();
        fdOne.append('chat_id', chatId);
        fdOne.append('document', fileParts[i].blob, `${f.name}.part${i + 1}`);
        const mark = `FRP1:${msg.id || 'f'}:${i}:${fileParts.length}`;
        fdOne.append('caption', i === 0 && caption ? `${mark} ${caption}` : mark);
        sentPlain.push(await tgCall('sendDocument', fdOne, true));
        onProgress(20 + Math.round((70 * (i + 1)) / fileParts.length));
      }
      onProgress(100);
      return {
        ok: true,
        remoteId: `doc_${Date.now()}`,
        deliveredAt: Date.now(),
        mirrors: (sentPlain || []).map((m, i) => ({
          type: 'document',
          fileId: m && m.document ? m.document.file_id : null,
          tgId: m && m.message_id,
          fileName: `${f.name}.part${i + 1}`,
          mime: f.mime,
          text: i === 0 ? caption || '' : ''
        }))
      };
    }
    const sealedFile = await sealMediaBlob(f.blob, { t: 'document', m: f.mime || f.blob.type || 'application/octet-stream', n: f.name || 'file', cap: captionPlain });
    if (sealedFile) {
      const fd = new FormData();
      fd.append('chat_id', chatId);
      fd.append('document', sealedFile.blob, 'file.bin');
      fd.append('caption', sealedFile.envelope);
      onProgress(60);
      const sent = await tgCall('sendDocument', fd, true);
      onProgress(100);
      return {
        ok: true,
        remoteId: `doc_${Date.now()}`,
        deliveredAt: Date.now(),
        mirrors: [{
          type: 'document',
          fileId: sent && sent.document ? sent.document.file_id : null,
          tgId: sent && sent.message_id,
          fileName: 'file.bin',
          mime: 'application/octet-stream',
          text: sealedFile.envelope
        }]
      };
    }
    const fd = new FormData();
    fd.append('chat_id', chatId);
    fd.append('document', f.blob, f.name || 'file');
    if (caption) fd.append('caption', caption);
    onProgress(50);
    const sent = await tgCall('sendDocument', fd, true);
    onProgress(100);
    return {
      ok: true,
      remoteId: `doc_${Date.now()}`,
      deliveredAt: Date.now(),
      mirrors: [{
        type: 'document',
        fileId: sent && sent.document ? sent.document.file_id : null,
        tgId: sent && sent.message_id,
        fileName: sent && sent.document ? sent.document.file_name : f.name,
        fileSize: sent && sent.document ? sent.document.file_size : f.size,
        mime: sent && sent.document ? sent.document.mime_type : f.mime,
        text: caption || ''
      }]
    };
  }

  throw new Error(t('uploadFailed'));
}

function fileUrl(fileId) {
  if (!fileId) return null;
  const d = encodeURIComponent(state.prefs.deviceId || '');
  const k = encodeURIComponent(state.prefs.deviceKey || '');
  return `${apiBase()}/file/${encodeURIComponent(fileId)}?d=${d}&k=${k}`;
}

function mediaUrlOf(e) {
  if (e && e.objectUrl) return e.objectUrl;
  if (e && e.sealed) return null; // bytes arrive on tap
  return e ? fileUrl(e.fileId) : null;
}

function diaryToMessage(e) {
  if (e && e.locked && (!String(e.text || '').trim() || String(e.text || '').startsWith('E2EM1.'))) {
    const mt = e.mediaEnv && e.mediaEnv.meta && e.mediaEnv.meta.t;
    const what = mt === 'video' ? 'video' : mt === 'voice' ? 'voice note' : e.mediaEnv ? 'file' : 'message';
    e = { ...e, type: 'text', text: `🔒 Locked ${what}. This phone does not have the family key.` };
  }
  const base = {
    id: e.id,
    senderId: e.senderId,
    senderName: e.senderName,
    timestamp: e.ts,
    status: 'sent',
    remoteId: e.id
  };
  if (e.type === 'photo') {
    return { ...base, type: 'photos', caption: e.text || '', media: [{ objectUrl: mediaUrlOf(e), fileId: e.fileId, sealed: !!e.sealed, label: '', art: 'oliveGarden', seed: 0 }] };
  }
  if (e.type === 'video') {
    return {
      ...base,
      type: 'video',
      caption: e.text || '',
      objectUrl: mediaUrlOf(e),
      sealed: !!e.sealed,
      fileId: e.fileId,
      parts: [{ title: e.text || t('videoLabel'), duration: e.duration || 0, objectUrl: mediaUrlOf(e), fileId: e.fileId, sealed: !!e.sealed }]
    };
  }
  if (e.type === 'voice') {
    return {
      ...base,
      type: 'voice',
      duration: e.duration || 0,
      waveform: makeWave((e.fileId || '').length % 100, 28),
      transcript: '',
      objectUrl: mediaUrlOf(e),
      fileId: e.fileId,
      sealed: !!e.sealed
    };
  }
  if (e.type === 'document') {
    return {
      ...base,
      type: 'file',
      file: {
        name: e.fileName || 'file',
        ext: fileExtOf(e.fileName || '', e.mime || ''),
        size: e.fileSize || 0,
        mime: e.mime || 'application/octet-stream',
        objectUrl: mediaUrlOf(e),
        fileId: e.fileId,
        sealed: !!e.sealed,
        parts: e.chunkParts || null
      }
    };
  }
  if (e.type === 'link') {
    let domain = '';
    try {
      domain = new URL(e.linkUrl).hostname.replace(/^www\./, '');
    } catch {
      domain = e.linkUrl || '';
    }
    return {
      ...base,
      type: 'link',
      link: { url: e.linkUrl, title: e.text || domain, snippet: e.text || e.linkUrl, domain, art: 'coastalBlue' }
    };
  }
  return { ...base, type: 'text', text: e.text || '' };
}

// Merge album parts (photos and multi-part videos) into single messages.
/* ---- diary encryption: the worker seals, only family phones open ---- */

function b64uFromBuf(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function bufFromB64u(str) {
  const norm = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(norm + '==='.slice((norm.length + 3) % 4));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function generateDiaryKeypair() {
  const kp = await crypto.subtle.generateKey(
    { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['encrypt', 'decrypt']
  );
  const pub = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return { pub, priv };
}

function diaryShareCode(privJwk) {
  return 'FR1.' + b64uFromBuf(new TextEncoder().encode(JSON.stringify(privJwk)));
}

function diaryKeyFromShareCode(code) {
  const clean = String(code || '').trim().replace(/\s+/g, '');
  if (!clean.startsWith('FR1.')) throw new Error('bad_code');
  const jwk = JSON.parse(new TextDecoder().decode(bufFromB64u(clean.slice(4))));
  if (!jwk || jwk.kty !== 'RSA' || !jwk.d) throw new Error('bad_code');
  return jwk;
}

let diaryKeyCache = null;

async function diaryPrivateKey() {
  if (diaryKeyCache) return diaryKeyCache;
  const jwk = state.prefs && state.prefs.diaryKey;
  if (!jwk) return null;
  try {
    diaryKeyCache = await crypto.subtle.importKey('jwk', jwk, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']);
    return diaryKeyCache;
  } catch {
    return null;
  }
}

// Unseal every encrypted entry in place. Anything we cannot open stays marked.
async function decryptDiaryEntries(entries) {
  // Messages sealed on the phone arrive as text envelopes: unwrap them the same
  // way as worker-sealed entries.
  for (const e of entries || []) {
    if (e && !e.enc && typeof e.text === 'string' && e.text.startsWith('E2E1.')) {
      const parsed = parseSealedText(e.text);
      if (parsed) {
        e.enc = parsed;
        e.text = '';
      }
    }
  }
  const sealed = (entries || []).filter((e) => e && e.enc);
  if (!sealed.length) return entries;
  const key = await diaryPrivateKey();
  if (!key) {
    sealed.forEach((e) => {
      e.locked = true;
    });
    return entries;
  }
  await Promise.all(
    sealed.map(async (e) => {
      try {
        const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, key, bufFromB64u(e.enc.key));
        const aes = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']);
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufFromB64u(e.enc.iv) }, aes, bufFromB64u(e.enc.ct));
        e.text = new TextDecoder().decode(plain);
        delete e.enc;
      } catch {
        e.locked = true;
      }
    })
  );
  return entries;
}

async function diaryToMessages(entries) {
  await decryptDiaryEntries(entries);
  await decryptSealedMedia(entries);
  return diaryToMessagesSync(entries);
}

// Media sealed on the phone arrives as a document whose caption is the envelope.
// The envelope is opened here, but the bytes are NOT pulled: a 151MB video used
// to download and decrypt on every history load, which is what made boot and
// room switching crawl. Metadata lands now; the file itself is fetched only
// when someone taps it.
const sealedByFileId = new Map();

async function decryptSealedMedia(entries) {
  const list = (entries || []).filter(
    (e) => e && !e.mediaOpen && typeof e.text === 'string' && e.text.startsWith('E2EM1.')
  );
  if (!list.length) return entries;
  const key = await diaryPrivateKey();
  if (!key) {
    list.forEach((e) => {
      e.locked = true;
      e.mediaEnv = parseMediaEnvelope(e.text);
    });
    return entries;
  }
  for (const e of list) {
    const env = parseMediaEnvelope(e.text);
    if (!env) continue;
    const m = env.meta || {};
    e.sealed = true;
    e.mediaEnv = env;
    e.mediaOpen = false;
    if (m.m) e.mime = m.m;
    if (m.n) e.fileName = m.n;
    if (m.t) e.type = m.t;
    if (m.d) e.duration = m.d;
    if (m.g) e.mediaGroup = m.g;
    if (typeof m.p === 'number') e.partIndex = m.p;
    e.text = m.cap || '';
    if (e.fileId) sealedByFileId.set(String(e.fileId), e);
  }
  return entries;
}

// Fetch and open one sealed file, on demand. Repeat taps share one download.
async function ensureSealed(fileId) {
  if (!fileId) return null;
  const e = sealedByFileId.get(String(fileId));
  if (!e) return null;
  if (e.objectUrl) return e.objectUrl;
  if (e.loading) return e.loading;
  e.loading = (async () => {
    const key = await diaryPrivateKey();
    if (!key || !e.mediaEnv) throw new Error('no key');
    const env = e.mediaEnv;
    const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, key, bufFromB64u(env.key));
    const aes = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']);
    const res = await fetch(fileUrl(e.fileId));
    if (!res.ok) throw new Error('file');
    const ct = await res.arrayBuffer();
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bufFromB64u(env.iv) }, aes, ct);
    const plainBlob = new Blob([plain], { type: (env.meta && env.meta.m) || 'application/octet-stream' });
    e.blob = plainBlob;
    e.objectUrl = URL.createObjectURL(plainBlob);
    e.mediaOpen = true;
    return e.objectUrl;
  })();
  try {
    return await e.loading;
  } catch (err) {
    reportToWorker('/client-error', {
      code: 'media_decrypt_error',
      error: `${(err && err.name) || 'Error'}: ${(err && err.message) || ''} part=${(e.mediaEnv && e.mediaEnv.meta && e.mediaEnv.meta.p) || 0} size=${e.fileSize || 0}`
    }).catch(() => {});
    throw err;
  } finally {
    e.loading = null;
  }
}

function diaryToMessagesSync(entries) {
  const ordered = [...entries].sort((a, b) => a.ts - b.ts || (a.partIndex || 0) - (b.partIndex || 0));
  const out = [];  const albums = new Map();
  for (const e of ordered) {
    // Pieces of one unsealed file carry a marker in the caption, since Telegram
    // gives each request its own message with no album to group them.
    if (e && typeof e.text === 'string') {
      const m = e.text.match(/^FRP1:([^:]+):(\d+):(\d+)\s?/);
      if (m) {
        e.mediaGroup = `frp-${m[1]}`;
        e.partIndex = Number(m[2]);
        e.text = e.text.slice(m[0].length);
      }
    }
  }
  for (const e of ordered) {
    if (e.mediaGroup && (e.type === 'photo' || e.type === 'video')) {
      let holder = albums.get(e.mediaGroup);
      if (!holder) {
        holder = { album: e.mediaGroup, type: e.type, parts: [] };
        albums.set(e.mediaGroup, holder);
        out.push(holder);
      }
      holder.parts.push(e);
      continue;
    }
    out.push(e);
  }
  // One message can reach the diary twice: once from the group webhook, once
  // from the sending app's own mirror. Same sender, same words, same minute is
  // one message; keep the group copy because it carries Telegram's file ids.
  const deduped = [];
  for (const e of out) {
    const text = String(e.text || '').trim();
    const fileId = e.fileId || null;
    const tgId = e.tgId ? String(e.tgId) : null;
    let twin = tgId
      ? deduped.find((k) => k.tgId && String(k.tgId) === tgId && k.senderId === e.senderId)
      : null;
    if (!twin && !text) {
      // Captionless media: each bot sees a different file id, so only the clock
      // can tell that the app's copy and the group copy are one message.
      twin = deduped.find(
        (k) =>
          k.senderId === e.senderId &&
          k.type === e.type &&
          !String(k.text || '').trim() &&
          Math.abs((k.ts || 0) - (e.ts || 0)) < 5000
      );
    }
    if (!twin) {
      twin =
        text || fileId
          ? deduped.find(
              (k) =>
                k.senderId === e.senderId &&
                Math.abs((k.ts || 0) - (e.ts || 0)) < 90000 &&
                ((text && String(k.text || '').trim() === text) || (fileId && k.fileId === fileId))
            )
          : null;
    }
    if (twin) {
      if (twin.viaApp && !e.viaApp) deduped[deduped.indexOf(twin)] = e;
      continue;
    }
    deduped.push(e);
  }
  // A large file arrives as several documents. Show it as one file whose single
  // download stitches the pieces back into the original.
  const fileGroups = new Map();
  for (const e of deduped) {
    if (e && e.type === 'document' && e.mediaGroup) {
      if (!fileGroups.has(e.mediaGroup)) fileGroups.set(e.mediaGroup, []);
      fileGroups.get(e.mediaGroup).push(e);
    }
  }
  const drop = new Set();
  for (const group of fileGroups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => (a.partIndex || 0) - (b.partIndex || 0));
    const first = group[0];
    first.chunkParts = group.map((g) => ({ objectUrl: mediaUrlOf(g), fileId: g.fileId, sealed: !!g.sealed, name: g.fileName || 'part' }));
    first.fileName = String(first.fileName || 'file').replace(/\.part\d+$/i, '');
    group.slice(1).forEach((g) => drop.add(g.id));
  }
  const merged = drop.size ? deduped.filter((e) => !drop.has(e.id)) : deduped;

  return merged.map((item) => {
    if (!item.parts) return diaryToMessage(item);
    const first = item.parts[0];
    const base = {
      id: first.id,
      senderId: first.senderId,
      senderName: first.senderName,
      timestamp: first.ts,
      status: 'sent',
      remoteId: first.id,
      albumId: item.album
    };
    if (item.type === 'photo') {
      return {
        ...base,
        type: 'photos',
        caption: first.text || '',
        media: item.parts.map((p, i) => ({ objectUrl: mediaUrlOf(p), fileId: p.fileId, sealed: !!p.sealed, label: '', art: 'oliveGarden', seed: i }))
      };
    }
    // A sliced video is not a playable video on its own: most phone recordings
    // keep their index at the END of the file, so a single piece has no header
    // and the player refuses it. Join the decrypted pieces back into one blob
    // and let the browser play that.
    const allDecrypted = item.parts.every((p) => p && p.blob);
    const sealedParts = item.parts.filter((p) => p && p.sealed && !p.blob);
    if (allDecrypted && item.parts.length > 1) {
      const firstMime = String(item.parts[0].mime || '');
      const mime = firstMime.startsWith('video/') ? firstMime : 'video/mp4';
      const whole = new Blob(item.parts.map((p) => p.blob), { type: mime });
      const wholeUrl = URL.createObjectURL(whole);
      return {
        ...base,
        type: 'video',
        caption: first.text || '',
        objectUrl: wholeUrl,
        chunkCount: item.parts.length,
        parts: [{ title: t('videoLabel'), duration: 0, objectUrl: wholeUrl }]
      };
    }
    const parts = item.parts.map((p, i) => ({
      title: `${t('partLabel')} ${i + 1}`,
      duration: p.duration || 0,
      objectUrl: mediaUrlOf(p),
      fileId: p.fileId,
      sealed: !!p.sealed
    }));
    return {
      ...base,
      type: 'video',
      caption: first.text || '',
      objectUrl: parts[0].objectUrl,
      parts,
      chunkCount: item.parts.length > 1 ? item.parts.length : undefined,
      sealed: sealedParts.length > 0,
      albumId: item.album
    };
  });
}

function mergeMessages(cached, remote) {
  const seen = new Set(remote.map((m) => m.id));
  const norm = (v) => String(v == null ? '' : v).trim();
  const wordsOf = (m) => norm(m.type === 'photos' || m.type === 'video' ? m.caption : m.text);
  // Keep local copies the diary does not have yet, and drop any the worker has
  // already given back to us. A message can come back under a different id (the
  // phone's own copy vs the copy recorded from the group), so the same sender
  // saying the same words within the same minute is one message, not two.
  const extra = (cached || []).filter((m) => {
    if (seen.has(m.id)) return false;
    if (m.mirrorId && seen.has(m.mirrorId)) return false;
    const twin = remote.find((r) => {
      if (norm(r.senderId) !== norm(m.senderId)) return false;
      if (Math.abs((r.timestamp || 0) - (m.timestamp || 0)) > 90000) return false;
      const a = wordsOf(r);
      const b = wordsOf(m);
      return Boolean(a) && a === b;
    });
    return !twin;
  });
  return [...remote, ...extra].sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * Load message history for the family group chat from the worker diary.
 */
// Blob URLs die when the page reloads, but the blobs themselves are still in
// IndexedDB. Rebuild the URLs on load, or a video cached from a previous visit
// points the player at a dead address and shows a broken frame.
function rehydrateBlobUrls(list) {
  for (const m of list || []) {
    try {
      if (m.type === 'photos' && Array.isArray(m.media)) {
        m.media.forEach((p) => {
          if (p && p.blob) p.objectUrl = URL.createObjectURL(p.blob);
        });
      }
      if (m.type === 'video' && Array.isArray(m.parts)) {
        m.parts.forEach((p) => {
          if (p && p.blob) p.objectUrl = URL.createObjectURL(p.blob);
        });
        if (m.parts[0] && m.parts[0].objectUrl) m.objectUrl = m.parts[0].objectUrl;
      }
      if (m.type === 'voice' && m.blob) m.objectUrl = URL.createObjectURL(m.blob);
      if (m.type === 'file' && m.file && m.file.blob) m.file.objectUrl = URL.createObjectURL(m.file.blob);
    } catch {
      // a missing blob just leaves the placeholder
    }
  }
  return list;
}

async function loadMessages(options = {}) {
  const cached = options.cachedMessages || [];
  if (!state.config || state.prefs.approvalStatus !== 'approved') return cached;
  try {
    const data = await workerFetch('/history?limit=200');
    if (activeGroupId() === 'main' && data.chatId && state.config && state.config.chatId !== data.chatId) {
      state.config = { ...state.config, chatId: data.chatId };
      await saveConfig(state.config.botToken, state.config.workerUrl, data.chatId, state.config.personalToken);
    }
    const remote = await diaryToMessages(data.messages || []);
    return mergeMessages(cached, remote);
  } catch {
    return cached;
  }
}

async function loadGallery(options = {}) {
  // BACKEND: wire to Telegram bot
  const msgs = options.messages || [];
  const items = [];
  for (const msg of msgs) {
    if (msg.type === 'photos') {
      msg.media.forEach((photo, index) => {
        items.push({
          id: `${msg.id}_p${index}`,
          messageId: msg.id,
          type: 'photo',
          senderId: msg.senderId,
          timestamp: msg.timestamp,
          caption: photo.label || msg.caption || '',
          captionAr: photo.labelAr || msg.captionAr || '',
          art: photo.art,
          objectUrl: photo.objectUrl || null,
          siblings: msg.media,
          siblingIndex: index
        });
      });
    } else if (msg.type === 'video') {
      items.push({
        id: `${msg.id}_v`,
        messageId: msg.id,
        type: 'video',
        senderId: msg.senderId,
        timestamp: msg.timestamp,
        caption: msg.caption || '',
        captionAr: msg.captionAr || '',
        parts: msg.parts || [{ title: msg.caption, titleAr: msg.captionAr, duration: msg.duration || 18, art: msg.art }],
        totalDuration: (msg.parts || [{ duration: msg.duration || 18 }]).reduce((s, p) => s + p.duration, 0),
        objectUrl: msg.objectUrl || null
      });
    } else if (msg.type === 'link') {
      items.push({
        id: `${msg.id}_l`,
        messageId: msg.id,
        type: 'link',
        senderId: msg.senderId,
        timestamp: msg.timestamp,
        link: msg.link
      });
    } else if (msg.type === 'voice') {
      items.push({
        id: `${msg.id}_a`,
        messageId: msg.id,
        type: 'voice',
        senderId: msg.senderId,
        timestamp: msg.timestamp,
        duration: msg.duration,
        waveform: msg.waveform,
        transcript: msg.transcript,
        transcriptAr: msg.transcriptAr
      });
    } else if (msg.type === 'text') {
      items.push({
        id: `${msg.id}_t`,
        messageId: msg.id,
        type: 'text',
        senderId: msg.senderId,
        timestamp: msg.timestamp,
        text: msg.text,
        textAr: msg.textAr
      });
    } else if (msg.type === 'file') {
      items.push({
        id: `${msg.id}_f`,
        messageId: msg.id,
        type: 'file',
        senderId: msg.senderId,
        timestamp: msg.timestamp,
        file: msg.file
      });
    }
  }
  return items.sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * Register this device for push notifications through the worker.
 */
async function registerPush(config = {}) {
  const fail = async (reason, extra = '') => {
    reportToWorker('/client-error', { code: 'push_error', error: `${reason} ${extra}`.trim() }).catch(() => {});
    showSnackbar(`Notifications: ${reason}`);
    return { ok: false, subscribed: false, reason };
  };
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    return fail('not supported in this browser');
  }
  try {
    // Ask for permission FIRST. Waiting on the service worker before the prompt
    // meant a slow or stuck registration swallowed the prompt entirely, which is
    // exactly what happened on Android.
    if (config.enabled) {
      if (typeof Notification === 'undefined') return fail('no Notification API');
      if (Notification.permission === 'default') {
        try {
          await Notification.requestPermission();
        } catch (e) {
          return fail('permission request threw', String(e && e.message));
        }
      }
      if (Notification.permission !== 'granted') return fail(`permission ${Notification.permission}`);
    }

    // Now the worker, but never wait forever for it.
    const withTimeout = (promise, ms) =>
      Promise.race([promise, new Promise((res) => setTimeout(() => res(null), ms))]);
    let reg = await withTimeout(navigator.serviceWorker.ready, 8000);
    if (!reg) {
      reg = (await navigator.serviceWorker.getRegistration()) || (await navigator.serviceWorker.register('./sw.js').catch(() => null));
    }
    if (!reg) return fail('service worker not ready');

    if (!config.enabled) {
      const existing = await reg.pushManager.getSubscription();
      if (existing) await existing.unsubscribe().catch(() => {});
      await workerFetch('/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({ deviceId: state.prefs.deviceId, deviceKey: state.prefs.deviceKey, subscription: null })
      }).catch(() => {});
      return { ok: true, subscribed: false };
    }

    const vapid = await workerFetch('/push/vapid').catch(() => null);
    if (!vapid || !vapid.key) return fail('server has no push key');

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      try {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapid.key)
        });
      } catch (e) {
        return fail('subscribe failed', String(e && e.message));
      }
    }
    const raw = sub.toJSON();
    const saved = await workerFetch('/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({
        deviceId: state.prefs.deviceId,
        deviceKey: state.prefs.deviceKey,
        subscription: { endpoint: raw.endpoint, keys: raw.keys }
      })
    }).catch((e) => ({ ok: false, error: String(e && e.message) }));
    if (!saved || saved.ok === false) return fail('could not save the subscription', (saved && saved.error) || '');
    showSnackbar('Notifications on');
    return { ok: true, subscribed: true };
  } catch (err) {
    return fail('unexpected', String((err && err.message) || err));
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * Submit a join request; the bot DMs the admin with Accept / Decline.
 */
async function requestJoinApproval(payload) {
  await ensureDeviceIdentity();
  return await workerFetch('/join', {
    method: 'POST',
    body: JSON.stringify({
      deviceId: state.prefs.deviceId,
      deviceKey: state.prefs.deviceKey,
      name: payload.name,
      avatar: payload.avatarDataUrl || null,
      existing: Boolean(state.setupExisting),
      botToken: sendToken()
    })
  });
}

/**
 * Poll the current join approval status from the worker.
 */
async function checkJoinApproval() {
  await ensureDeviceIdentity();
  const data = await workerFetch('/join/status');
  return { ok: true, status: data.status };
}

/* ============================================================================
   CONSTANTS, I18N & FAMILY DATA
   ============================================================================ */

const DB_NAME = 'family-room-db';
const DB_VERSION = 1;

// Real members are discovered from the family's messages; nobody is hardcoded.
const MEMBER_PALETTE = [
  { color: '#38bdf8', bg: '#0e7490' },
  { color: '#f472b6', bg: '#be185d' },
  { color: '#fbbf24', bg: '#b45309' },
  { color: '#a78bfa', bg: '#6d28d9' },
  { color: '#34d399', bg: '#047857' },
  { color: '#fb923c', bg: '#c2410c' },
  { color: '#22d3ee', bg: '#0e7490' },
  { color: '#e879f9', bg: '#a21caf' }
];

let FAMILY_MEMBERS = [];

function makeMember(id, name, index, isSelf = false) {
  const clean = (name || '').trim() || (isSelf ? 'You' : 'Family');
  const palette = MEMBER_PALETTE[index % MEMBER_PALETTE.length];
  return {
    id,
    name: clean,
    nameAr: clean,
    role: isSelf ? 'You' : '',
    roleAr: isSelf ? 'أنت' : '',
    color: palette.color,
    bg: palette.bg,
    initials: firstInitialOf(clean, 'F'),
    initialsAr: firstInitialOf(clean, 'F')
  };
}

function syncMembers() {
  const seen = new Map();
  const selfId = state.prefs.memberId;
  if (selfId) {
    seen.set(selfId, makeMember(selfId, state.prefs.profileName || 'You', 0, true));
  }
  for (const m of state.messages) {
    if (!m.senderId || seen.has(m.senderId)) continue;
    seen.set(m.senderId, makeMember(m.senderId, m.senderName || '', seen.size));
  }
  FAMILY_MEMBERS = Array.from(seen.values());
  return FAMILY_MEMBERS;
}

const COLOR_SEEDS = [
  { id: 'sage', hex: '#2d6e5e', label: 'Sage', labelAr: 'مرمية' },
  { id: 'harbor', hex: '#2c6291', label: 'Harbor', labelAr: 'بحري' },
  { id: 'terracotta', hex: '#b35638', label: 'Terracotta', labelAr: 'تيراكوتا' },
  { id: 'plum', hex: '#7d4b7a', label: 'Plum', labelAr: 'برقوقي' },
  { id: 'ochre', hex: '#9c6b19', label: 'Ochre', labelAr: 'عنبر' },
  { id: 'pine', hex: '#3f6e3d', label: 'Pine', labelAr: 'صنوبر' }
];

const I18N = {
  en: {
    appName: 'Family Room',
    membersCount: '{n} members',
    familyMembers: 'Family Members',
    tabChats: 'Chats',
    tabMemories: 'Memories',
    tabSettings: 'Settings',
    setupTitle: 'Welcome to Family Room',
    setupSubtitle: 'Paste your bot token. We find your account and put you straight into the room.',
    botTokenLabel: 'Telegram Bot Token',
    botTokenHint: 'Format: 6–15 digits, colon, then 30+ letters, numbers, _ or -',
    workerUrlLabel: 'Cloudflare Worker URL',
    workerUrlHint: 'Must start with https:// and point to your worker domain',
    whoAreYou: 'Who are you?',
    connectEnter: 'Sign in',
    invalidToken: 'Enter a valid Telegram bot token (e.g. 123456789:AAH...)',
    invalidWorker: 'Enter a valid https:// Cloudflare Worker URL',
    messagePlaceholder: 'Message Family Room...',
    viewQueue: 'View queue',
    offlineBanner: 'Offline · {n} message(s) waiting to send',
    offlineNoQueue: 'Offline mode · New messages will queue automatically',
    queuedBanner: '{n} message(s) queued to send',
    sendingBanner: 'Sending {n} queued message(s)...',
    outboxTitle: 'Outbox queue',
    outboxEmpty: 'All messages sent',
    outboxSwipeHint: 'Swipe an item toward the edge to cancel, or tap Remove.',
    connectionOnline: 'Online · Auto-sync active',
    connectionOffline: 'Offline simulation active',
    simulateOffline: 'Offline mode',
    simulateOfflineSub: 'Test IndexedDB queueing and auto-send',
    cancel: 'Cancel',
    remove: 'Remove',
    retry: 'Retry',
    waitingToSend: 'Waiting for connection',
    uploadingPct: 'Uploading {p}%',
    uploadFailed: 'Failed to send · Tap Retry',
    notRegistered: 'This bot is not registered in this room. Ask the admin to add it with /add, then sign in again.',
    relayOn: 'This phone relays through the family server (Telegram is blocked on its network). Messages still post as you.',
    attachTitle: 'Share to Family Room',
    attachPhotos: 'Photo grid',
    attachPhotosSub: 'Send a 3-photo moment',
    attachVideo: 'Short video',
    attachVideoSub: 'Single clip with duration',
    attachMultiVideo: 'Multi-part video',
    attachMultiVideoSub: '3 chained parts played as one',
    attachCamera: 'Camera',
    attachCameraSub: 'Take a photo now',
    noGroupYet: 'Add the bot to your family Telegram group first',
    joinFailed: 'Could not reach the family worker. Check the worker URL.',
    declinedToast: 'The family admin declined this device',
    micDenied: 'Microphone not available on this device',
    noMembersYet: 'Nobody else has posted yet',
    linkTitlePlaceholder: 'What is the link about?',
    partLabel: 'Part',
    emptyChat: 'No messages yet. Say hi to the family.',
    errNotApproved: 'This device is not approved yet. Ask the family admin to accept it.',
    errDeviceReset: 'This device lost its approval. Open setup again and rejoin.',
    errBadRequest: 'The worker rejected this request.',
    errWorkerOld: 'The worker is out of date. Redeploy it.',
    personalTokenLabel: 'Your bot token',
    personalTokenHint: 'Make your own bot in BotFather, add it to the family group, and paste its token here. Your messages post from your own bot.',
    legacyTokenTitle: 'Family admin token on this device',
    legacyTokenSub: 'This phone still stores the family bot token from the old setup. Remove it: your own bot token is enough.',
    legacyTokenBtn: 'Remove it',
    legacyTokenDone: 'Family admin token removed from this device',
    attachLink: 'Share link',
    attachLinkSub: 'Add a tappable card',
    attachDevice: 'From device',
    attachDeviceSub: 'Pick photos, videos, or any file',
    attachSimulateFail: 'Simulate failed upload',
    attachSimulateFailSub: 'Test Retry inside Queue sheet',
    sendLinkTitle: 'Share a link',
    linkUrlLabel: 'Link URL',
    linkTitleLabel: 'Title',
    sendBtn: 'Send',
    openPreview: 'Link preview',
    copyLink: 'Copy link',
    linkCopied: 'Link copied',
    openExternalNote: 'External links stay previewed inside the app.',
    today: 'Today',
    yesterday: 'Yesterday',
    filterAll: 'All',
    filterPhotos: 'Photos',
    filterVideos: 'Videos',
    filterLinks: 'Links',
    filterVoice: 'Voice notes',
    filterFiles: 'Files',
    filterTexts: 'Texts',
    fileLabel: 'File',
    filePreviewTitle: 'Shared file',
    downloadFile: 'Download file',
    fileReadyToast: 'Download started',
    fileMockNote: 'Sample document preview — upload a real file via Attach to download it directly.',
    memoriesSubtitle: '{n} saved moments',
    settingsSubtitle: 'Personalize & manage connection',
    emptyMemories: 'No items in this category yet.',
    partsBadge: '{n} parts',
    partProgress: 'Part {c} of {t}',
    prevPart: 'Prev',
    nextPart: 'Next',
    play: 'Play',
    pause: 'Pause',
    voiceNote: 'Voice note',
    settingsIdentity: 'Profile & Appearance',
    settingsConnection: 'Connection & Sync',
    settingsStorage: 'Storage & App',
    memberPickerTitle: 'Family member name',
    memberPickerSub: 'Messages from this member align to your side',
    themeLabel: 'Theme',
    themeDark: 'Dark',
    themeAmoled: 'AMOLED',
    themeLight: 'Light',
    themeSystem: 'System',
    colorSeedLabel: 'Dynamic color seed',
    languageLabel: 'Language',
    notificationsLabel: 'Notifications',
    notificationsSub: 'Register push alerts through your worker',
    saveCredentials: 'Save credentials',
    credentialsSaved: 'Credentials saved to IndexedDB',
    storageUsage: 'Storage usage',
    storageSub: '{msgs} messages · {q} queued',
    clearCache: 'Clear cache',
    cacheCleared: 'Cache cleared',
    installApp: 'Install Family Room',
    installSub: 'Add to your home screen for offline access',
    installBtn: 'Install',
    iosInstallBtn: 'How to install',
    iosGuideTitle: 'Install on iPhone or iPad',
    iosGuideBody: 'Tap the Share button in Safari, scroll down, then choose Add to Home Screen.',
    resetConnection: 'Reset connection',
    resetConnectionSub: 'Clear bot token & worker URL and return to setup',
    resetConfirmTitle: 'Reset connection?',
    resetConfirmBody: 'Your saved Telegram bot token and Cloudflare worker URL will be removed from IndexedDB and the first-run setup screen will appear again.',
    confirmReset: 'Reset',
    clearCacheConfirmTitle: 'Clear cached assets?',
    clearCacheConfirmBody: 'This clears cached files and temporary offline assets while keeping your messages and credentials.',
    snapshotCaption: 'Quick family snapshot',
    recordingHint: 'Recording voice note...',
    backOnlineSending: 'Back online · Sending queued messages',
    sentSuccess: 'All queued messages delivered',
    itemsCount: '{n} items',
    youSuffix: 'You',
    dbLabel: 'IndexedDB',
    cacheLabel: 'Cache',
    quotaLabel: 'Quota',
    photoLabel: 'Photo',
    videoLabel: 'Video',
    linkLabel: 'Link',
    textLabel: 'Message',
    yourProfile: 'Your profile',
    profileNameLabel: 'Your name',
    profileNamePlaceholder: 'Enter your name',
    invalidName: 'Please enter your name',
    skipPhoto: 'Skip',
    photoOptionalHint: 'Optional · Default uses your first initial',
    usingInitialHint: 'Using your dynamic-color initial avatar',
    cropPhotoTitle: 'Crop profile photo',
    cropInstruction: 'Drag to reposition and use the slider to zoom.',
    zoomLabel: 'Zoom',
    usePhotoBtn: 'Use photo',
    waitingApprovalTitle: 'Waiting for approval',
    waitingApprovalNote: 'Your request has been sent. The family admin has to accept before you can enter Family Room.',
    checkStatusBtn: 'Check approval status',
    stillPendingToast: 'Still waiting for the family admin to accept.',
    simulateApproveBtn: 'Simulate admin accept',
    approvedToast: 'Approved! Welcome to Family Room.',
    editSetupBtn: 'Edit details',
    whoAreYou: 'Already in Family Room? (optional) Pick yourself',
    connectEnter: 'Connect & Request Access'
  },
  ar: {
    appName: 'غرفة العائلة',
    membersCount: '{n} أفراد',
    familyMembers: 'أفراد العائلة',
    tabChats: 'المحادثة',
    tabMemories: 'الذكريات',
    tabSettings: 'الإعدادات',
    setupTitle: 'أهلاً بك في غرفة العائلة',
    setupSubtitle: 'اربط بوت تيليجرام ورابط Cloudflare Worker مرة واحدة فقط. تُحفظ البيانات محلياً في IndexedDB داخل جهازك.',
    botTokenLabel: 'رمز بوت تيليجرام (Token)',
    botTokenHint: 'الصيغة: 6–15 رقماً، نقطتان، ثم 30+ حرفاً أو رقماً',
    workerUrlLabel: 'رابط Cloudflare Worker',
    workerUrlHint: 'يجب أن يبدأ بـ https:// ويشير إلى نطاق Worker الخاص بك',
    whoAreYou: 'من أنت؟',
    connectEnter: 'اتصال ودخول الغرفة',
    invalidToken: 'أدخل رمز بوت تيليجرام صحيحاً (مثال: 123456789:AAH...)',
    invalidWorker: 'أدخل رابط Cloudflare Worker صحيحاً يبدأ بـ https://',
    messagePlaceholder: 'اكتب رسالة لغرفة العائلة...',
    viewQueue: 'عرض القائمة',
    offlineBanner: 'غير متصل · {n} رسائل بانتظار الإرسال',
    offlineNoQueue: 'وضع عدم الاتصال · ستُحفظ الرسائل الجديدة للإرسال التلقائي',
    queuedBanner: '{n} رسائل في قائمة الانتظار',
    sendingBanner: 'جارٍ إرسال {n} رسائل...',
    outboxTitle: 'قائمة الإرسال',
    outboxEmpty: 'تم إرسال جميع الرسائل',
    outboxSwipeHint: 'اسحب العنصر نحو الحافة للإلغاء، أو اضغط حذف.',
    connectionOnline: 'متصل · المزامنة التلقائية نشطة',
    connectionOffline: 'محاكاة عدم الاتصال نشطة',
    simulateOffline: 'وضع عدم الاتصال',
    simulateOfflineSub: 'اختبر الحفظ في IndexedDB والإرسال التلقائي',
    cancel: 'إلغاء',
    remove: 'حذف',
    retry: 'إعادة المحاولة',
    waitingToSend: 'بانتظار الاتصال',
    uploadingPct: 'جارٍ الرفع {p}%',
    uploadFailed: 'فشل الإرسال · اضغط إعادة المحاولة',
    notRegistered: 'هذا البوت غير مسجّل في هذه الغرفة. اطلب من المدير إضافته بالأمر /add ثم سجّل الدخول من جديد.',
    relayOn: 'هذا الجهاز يرسل عبر خادم العائلة لأن تيليجرام محجوب على شبكته. رسائلك تصل باسمك.',
    attachTitle: 'مشاركة في غرفة العائلة',
    attachPhotos: 'شبكة صور',
    attachPhotosSub: 'إرسال لحظة من 3 صور',
    attachVideo: 'فيديو قصير',
    attachVideoSub: 'مقطع واحد مع المدة',
    attachMultiVideo: 'فيديو متعدد الأجزاء',
    attachMultiVideoSub: '3 أجزاء متصلة تعمل كفيديو واحد',
    attachCamera: 'الكاميرا',
    attachCameraSub: 'التقط صورة الآن',
    noGroupYet: 'أضف البوت إلى مجموعة العائلة في تيليجرام أولاً',
    joinFailed: 'تعذر الوصول إلى خادم العائلة. تحقق من رابط العامل.',
    declinedToast: 'رفض مسؤول العائلة هذا الجهاز',
    micDenied: 'الميكروفون غير متاح على هذا الجهاز',
    noMembersYet: 'لا أحد نشر رسائل بعد',
    linkTitlePlaceholder: 'عن ماذا هذا الرابط؟',
    partLabel: 'الجزء',
    emptyChat: 'لا رسائل بعد. ابدأ بالسلام على العائلة.',
    attachLink: 'مشاركة رابط',
    attachLinkSub: 'إضافة بطاقة قابلة للضغط',
    attachDevice: 'من الجهاز',
    attachDeviceSub: 'اختر صوراً أو فيديو أو أي ملف',
    attachSimulateFail: 'محاكاة فشل الرفع',
    attachSimulateFailSub: 'اختبر زر إعادة المحاولة في القائمة',
    sendLinkTitle: 'مشاركة رابط',
    linkUrlLabel: 'الرابط',
    linkTitleLabel: 'العنوان',
    sendBtn: 'إرسال',
    openPreview: 'معاينة الرابط',
    copyLink: 'نسخ الرابط',
    linkCopied: 'تم نسخ الرابط',
    openExternalNote: 'تتم معاينة الروابط داخل التطبيق مباشرة.',
    today: 'اليوم',
    yesterday: 'أمس',
    filterAll: 'الكل',
    filterPhotos: 'الصور',
    filterVideos: 'الفيديو',
    filterLinks: 'الروابط',
    filterVoice: 'الصوتيات',
    filterFiles: 'الملفات',
    filterTexts: 'النصوص',
    fileLabel: 'ملف',
    filePreviewTitle: 'ملف مشترك',
    downloadFile: 'تنزيل الملف',
    fileReadyToast: 'بدأ التنزيل',
    fileMockNote: 'ملف تجريبي للمعاينة — أرسل ملفاً حقيقياً من زر الإرفاق لتنزيله مباشرة.',
    memoriesSubtitle: '{n} لحظة محفوظة',
    settingsSubtitle: 'تخصيص التطبيق وإدارة الاتصال',
    emptyMemories: 'لا توجد عناصر في هذا القسم بعد.',
    partsBadge: '{n} أجزاء',
    partProgress: 'الجزء {c} من {t}',
    prevPart: 'السابق',
    nextPart: 'التالي',
    play: 'تشغيل',
    pause: 'إيقاف',
    voiceNote: 'رسالة صوتية',
    settingsIdentity: 'الملف الشخصي والمظهر',
    settingsConnection: 'الاتصال والمزامنة',
    settingsStorage: 'التخزين والتطبيق',
    memberPickerTitle: 'اسم فرد العائلة',
    memberPickerSub: 'تظهر رسائل هذا العضو في جانبك من المحادثة',
    themeLabel: 'السمة',
    themeDark: 'داكن',
    themeAmoled: 'AMOLED',
    themeLight: 'فاتح',
    themeSystem: 'النظام',
    colorSeedLabel: 'لون السمة الديناميكي',
    languageLabel: 'اللغة',
    notificationsLabel: 'الإشعارات',
    notificationsSub: 'تفعيل تنبيهات عبر Worker الخاص بك',
    saveCredentials: 'حفظ البيانات',
    credentialsSaved: 'تم حفظ البيانات في IndexedDB',
    storageUsage: 'مساحة التخزين',
    storageSub: '{msgs} رسالة · {q} في الانتظار',
    clearCache: 'مسح الذاكرة المؤقتة',
    cacheCleared: 'تم مسح الذاكرة المؤقتة',
    installApp: 'تثبيت غرفة العائلة',
    installSub: 'أضف التطبيق إلى الشاشة الرئيسية للعمل بدون إنترنت',
    installBtn: 'تثبيت',
    iosInstallBtn: 'طريقة التثبيت',
    iosGuideTitle: 'التثبيت على iPhone أو iPad',
    iosGuideBody: 'اضغط على زر المشاركة في Safari، ثم اختر الإضافة إلى الشاشة الرئيسية.',
    resetConnection: 'إعادة ضبط الاتصال',
    resetConnectionSub: 'مسح رمز البوت ورابط Worker والعودة للإعداد الأولي',
    resetConfirmTitle: 'إعادة ضبط الاتصال؟',
    resetConfirmBody: 'سيتم مسح رمز بوت تيليجرام ورابط Cloudflare Worker من IndexedDB وإظهار شاشة الإعداد الأولي مجدداً.',
    confirmReset: 'إعادة ضبط',
    clearCacheConfirmTitle: 'مسح الملفات المؤقتة؟',
    clearCacheConfirmBody: 'سيتم مسح ذاكرة التخزين المؤقت مع الاحتفاظ بجميع رسائلك وبيانات الاتصال.',
    snapshotCaption: 'لقطة عائلية سريعة',
    recordingHint: 'جارٍ تسجيل رسالة صوتية...',
    backOnlineSending: 'عاد الاتصال · جارٍ إرسال الرسائل المؤجلة',
    sentSuccess: 'تم إرسال جميع الرسائل المؤجلة',
    itemsCount: '{n} عناصر',
    youSuffix: 'أنت',
    dbLabel: 'IndexedDB',
    cacheLabel: 'المؤقتة',
    quotaLabel: 'السعة',
    photoLabel: 'صورة',
    videoLabel: 'فيديو',
    linkLabel: 'رابط',
    textLabel: 'رسالة',
    yourProfile: 'ملفك الشخصي',
    profileNameLabel: 'اسمك',
    profileNamePlaceholder: 'أدخل اسمك',
    invalidName: 'يرجى إدخال اسمك',
    skipPhoto: 'تخطي',
    photoOptionalHint: 'اختياري · الافتراضي يستخدم أول حرف من اسمك',
    usingInitialHint: 'يتم استخدام أول حرف من اسمك بلون السمة',
    cropPhotoTitle: 'قص الصورة الشخصية',
    cropInstruction: 'اسحب لإعادة الضبط واستخدم الشريط للتكبير.',
    zoomLabel: 'تكبير',
    usePhotoBtn: 'اعتماد الصورة',
    waitingApprovalTitle: 'بانتظار الموافقة',
    waitingApprovalNote: 'تم إرسال طلبك. يجب أن يوافق مسؤول العائلة قبل أن تتمكن من دخول غرفة العائلة.',
    checkStatusBtn: 'التحقق من حالة الطلب',
    stillPendingToast: 'ما زال الطلب بانتظار موافقة مسؤول العائلة.',
    simulateApproveBtn: 'محاكاة قبول المسؤول',
    approvedToast: 'تمت الموافقة! أهلاً بك في غرفة العائلة.',
    editSetupBtn: 'تعديل البيانات',
    whoAreYou: 'ربط بأحد أفراد العائلة',
    connectEnter: 'اتصال وطلب الدخول'
  }
};

/* ============================================================================
   SVG ICON LIBRARY (Material Symbols Rounded aesthetic, 100% offline-safe)
   ============================================================================ */

const ICONS = {
  chat: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z"/></svg>',
  chatFilled: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2z"/></svg>',
  memories: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="9" cy="9" r="2"/><path d="m21 15-4.5-4.5a2 2 0 0 0-2.8 0L6 18"/></svg>',
  memoriesFilled: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M19 3H5a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3V6a3 3 0 0 0-3-3zM8.5 7.5a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM5 18l4.5-5.5 3 3.5 3.5-4.5L19 18H5z"/></svg>',
  settings: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  settingsFilled: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"/></svg>',
  eye: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>',
  attach: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
  camera: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>',
  mic: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>',
  send: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
  play: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>',
  clock: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
  checks: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m2 12 5 5L17 7"/><path d="m9 12 5 5L22 9"/></svg>',
  spinner: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>',
  alert: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  close: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  trash: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
  wifi: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>',
  wifiOff: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><path d="M5 12.85a10 10 0 0 1 5.17-2.69"/><path d="M19 12.85a10 10 0 0 0-2.007-1.523"/><path d="M1.42 9a16 16 0 0 1 4.7-2.88"/><path d="M22.58 9a16 16 0 0 0-12.58-4.5"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>',
  arrowRight: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>',
  chevronLeft: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>',
  chevronRight: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>',
  chevronDown: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
  link: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
  video: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>',
  layers: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
  download: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  upload: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
  image: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
  file: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>'
};

/* ============================================================================
   GRADIENT ARTWORKS (No external images anywhere!)
   ============================================================================ */

const ART_PRESETS = {
  sunsetSea: 'radial-gradient(circle at 72% 28%, rgba(255,214,153,0.92), transparent 36%), linear-gradient(155deg, #c2410c 0%, #9a3412 28%, #4c1d95 68%, #0f172a 100%)',
  oliveGarden: 'radial-gradient(circle at 22% 18%, rgba(217,249,157,0.5), transparent 44%), linear-gradient(135deg, #1a3a2a 0%, #2f6f4e 48%, #7ba36f 100%)',
  mintKitchen: 'radial-gradient(circle at 80% 22%, rgba(254,243,199,0.7), transparent 42%), linear-gradient(140deg, #115e59 0%, #0f766e 40%, #b45309 100%)',
  goldenHour: 'radial-gradient(circle at 50% 62%, rgba(253,224,71,0.85), transparent 42%), linear-gradient(160deg, #451a03 0%, #b45309 50%, #f59e0b 100%)',
  coastalBlue: 'radial-gradient(circle at 30% 25%, rgba(186,230,253,0.7), transparent 40%), linear-gradient(150deg, #0c4a6e 0%, #0284c7 52%, #0f766e 100%)',
  twilightPark: 'radial-gradient(circle at 70% 15%, rgba(244,114,182,0.55), transparent 45%), linear-gradient(145deg, #1e1b4b 0%, #4338ca 50%, #0f766e 100%)',
  warmBakery: 'radial-gradient(circle at 25% 75%, rgba(253,186,116,0.75), transparent 48%), linear-gradient(135deg, #7c2d12 0%, #c2410c 48%, #d97706 100%)',
  plumNight: 'radial-gradient(circle at 60% 25%, rgba(233,213,255,0.5), transparent 42%), linear-gradient(150deg, #2e1065 0%, #6b21a8 52%, #be185d 100%)',
  sageCourtyard: 'radial-gradient(circle at 78% 80%, rgba(167,243,208,0.55), transparent 48%), linear-gradient(140deg, #064e3b 0%, #047857 55%, #3f6212 100%)',
  harborLights: 'radial-gradient(circle at 20% 30%, rgba(125,211,252,0.55), transparent 42%), linear-gradient(160deg, #082f49 0%, #1d4ed8 55%, #312e81 100%)',
  roseTea: 'radial-gradient(circle at 35% 30%, rgba(254,205,211,0.7), transparent 42%), linear-gradient(145deg, #881337 0%, #be123c 48%, #ea580c 100%)',
  meadowSky: 'radial-gradient(circle at 80% 18%, rgba(254,249,195,0.65), transparent 40%), linear-gradient(155deg, #0369a1 0%, #0d9488 55%, #4d7c0f 100%)'
};

function artDecorationSvg(seed = 1) {
  const shapes = [
    '<svg viewBox="0 0 240 160" preserveAspectRatio="xMidYMid slice" style="width:100%;height:100%;opacity:0.2"><circle cx="190" cy="40" r="34" fill="#fff"/><path d="M0 130 Q70 72 140 116 T240 96 L240 160 L0 160 Z" fill="#000"/><path d="M0 144 Q90 105 170 132 T240 120 L240 160 L0 160 Z" fill="#fff"/></svg>',
    '<svg viewBox="0 0 240 160" preserveAspectRatio="xMidYMid slice" style="width:100%;height:100%;opacity:0.18"><circle cx="62" cy="52" r="28" fill="#fff"/><circle cx="178" cy="112" r="46" fill="#000"/><rect x="92" y="24" width="60" height="60" rx="18" fill="#fff" transform="rotate(14 122 54)"/></svg>',
    '<svg viewBox="0 0 240 160" preserveAspectRatio="xMidYMid slice" style="width:100%;height:100%;opacity:0.2"><path d="M0 118 C60 88 120 140 180 96 C206 78 225 84 240 92 L240 160 L0 160 Z" fill="#000"/><circle cx="120" cy="58" r="24" fill="#fff"/><circle cx="120" cy="58" r="40" fill="none" stroke="#fff" stroke-width="2"/></svg>'
  ];
  return shapes[seed % shapes.length];
}

/* ============================================================================
   APPLICATION STATE
   ============================================================================ */

const state = {
  db: null,
  config: null, // { botToken, workerUrl }
  prefs: {
    theme: 'dark', // 'dark' | 'amoled' | 'light' | 'system'
    colorSeed: 'sage',
    lang: 'en',
    memberId: '',
    profileName: '',
    profileAvatar: null, // cropped circular data URL or null for default dynamic initial
    approvalStatus: 'none', // 'none' | 'pending' | 'approved'
    notifications: true,
    offlineSim: false
  },
  setupAvatarDataUrl: null,
  cropState: null,
  messages: [],
  outbox: [],
  gallery: [],
  activeTab: 'chats',
  memoryFilter: 'all',
  online: typeof navigator !== 'undefined' ? navigator.onLine : true,
  isFlushing: false,
  isRecording: false,
  recordTimer: null,
  recordSeconds: 0,
  recordWave: [],
  activeVoice: { id: null, playing: false, progress: 0, rafId: null, startedAt: 0, duration: 0 },
  deferredInstallPrompt: null,
  isInstalled: false,
  setupSelectedMember: '',
  setupProfiles: [],
  memberPhotos: {},
  personalBotCache: null,
  setupExisting: false,
  pollTimer: null,
  approvalTimer: null,
  voiceRecorder: null,
  voiceChunks: [],
  voiceAudio: null,
  simulateNextFail: false,
  snackbarTimer: null,
  lightboxState: null,
  audioCtx: null,
  isOfflineEffective() {
    return !this.online || this.prefs.offlineSim;
  }
};

/* ============================================================================
   UTILITIES (Haptics, Ripple, Formatting, Validation, Safe DOM Helpers)
   ============================================================================ */

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function haptic(pattern = 8) {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(pattern);
    } catch {
      // Ignore vibrate restrictions
    }
  }
}

function t(key, vars = {}) {
  const dict = I18N[state.prefs.lang] || I18N.en;
  let text = dict[key] ?? I18N.en[key] ?? key;
  for (const [k, v] of Object.entries(vars)) {
    text = text.replace(`{${k}}`, String(v));
  }
  return text;
}

function getMember(id) {
  const found = FAMILY_MEMBERS.find((m) => m.id === id);
  if (found) return found;
  const msg = state.messages.find((m) => m.senderId === id);
  return makeMember(id || 'unknown', (msg && msg.senderName) || '', FAMILY_MEMBERS.length);
}

function memberPhoto(member) {
  const key = String((member && member.name) || '').trim().toLowerCase();
  if (!key || !state.memberPhotos) return null;
  return state.memberPhotos[key] || null;
}

async function loadMemberPhotos() {
  if (!state.config || state.prefs.approvalStatus !== 'approved') return;
  try {
    const res = await fetch(`${apiBase()}/profiles`, { headers: deviceHeaders() });
    const data = await res.json();
    const map = {};
    (data.profiles || []).forEach((p) => {
      if (p.photo) map[String(p.name || '').trim().toLowerCase()] = p.photo;
    });
    state.memberPhotos = map;
    renderChats(false);
    renderDesktopRail();
  } catch {
    // profiles are a nicety; ignore failures
  }
}

function memberName(member) {
  if (member.id === state.prefs.memberId && state.prefs.profileName) {
    return state.prefs.profileName;
  }
  return state.prefs.lang === 'ar' ? member.nameAr : member.name;
}

function memberRole(member) {
  return state.prefs.lang === 'ar' ? member.roleAr : member.role;
}

function firstInitialOf(nameStr, fallback = 'F') {
  const clean = (nameStr || '').trim();
  if (!clean) return fallback;
  return Array.from(clean)[0].toUpperCase();
}

function memberInitials(member) {
  if (member.id === state.prefs.memberId && state.prefs.profileName) {
    return firstInitialOf(state.prefs.profileName, member.initials);
  }
  return state.prefs.lang === 'ar' ? member.initialsAr : member.initials;
}

function applyAvatarToCircle(node, member) {
  const isMe = member.id === state.prefs.memberId;
  node.innerHTML = '';
  if (isMe && state.prefs.profileAvatar) {
    const img = document.createElement('img');
    img.src = state.prefs.profileAvatar;
    img.alt = memberName(member);
    img.className = 'member-avatar-img';
    node.style.background = 'transparent';
    node.appendChild(img);
  } else if (memberPhoto(member)) {
    const img = document.createElement('img');
    img.src = memberPhoto(member);
    img.alt = memberName(member);
    img.className = 'member-avatar-img';
    node.style.background = 'transparent';
    node.appendChild(img);
  } else if (isMe && state.prefs.profileName) {
    node.textContent = memberInitials(member);
    node.style.background = 'var(--md-primary)';
    node.style.color = 'var(--md-on-primary)';
  } else {
    node.textContent = memberInitials(member);
    node.style.background = member.bg;
    node.style.color = '#fff';
  }
}

function formatTimeOnly(ts) {
  const locale = state.prefs.lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en-US';
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(new Date(ts));
}

function formatDayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatDayLabel(ts) {
  const d = new Date(ts);
  const now = new Date();
  const todayKey = formatDayKey(now.getTime());
  const yest = new Date(now.getTime() - 86400000);
  const yestKey = formatDayKey(yest.getTime());
  const key = formatDayKey(ts);
  if (key === todayKey) return t('today');
  if (key === yestKey) return t('yesterday');
  const locale = state.prefs.lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en-US';
  return new Intl.DateTimeFormat(locale, { weekday: 'short', month: 'short', day: 'numeric' }).format(d);
}

function formatExactDateTime(ts) {
  const locale = state.prefs.lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en-US';
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  }).format(new Date(ts));
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

function validateBotToken(token) {
  return /^\d{6,15}:[A-Za-z0-9_-]{30,}$/.test((token || '').trim());
}

function validateWorkerUrl(urlStr) {
  try {
    const u = new URL((urlStr || '').trim());
    const okProtocol = u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'));
    return okProtocol && (u.hostname.includes('.') || u.hostname === 'localhost');
  } catch {
    return false;
  }
}

function safeDomain(urlStr) {
  try {
    return new URL(urlStr).hostname.replace(/^www\./, '');
  } catch {
    return urlStr || 'link';
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setIcon(node, iconName) {
  node.innerHTML = ICONS[iconName] || '';
}

function makeArtLayer(artKeyOrCss, seed = 1) {
  const layer = el('div', 'photo-art-layer');
  layer.style.background = ART_PRESETS[artKeyOrCss] || artKeyOrCss || ART_PRESETS.oliveGarden;
  layer.innerHTML = artDecorationSvg(seed);
  return layer;
}

function showSnackbar(message) {
  const bar = document.getElementById('snackbar');
  if (!bar) return;
  bar.textContent = message;
  bar.classList.remove('hidden');
  clearTimeout(state.snackbarTimer);
  state.snackbarTimer = setTimeout(() => {
    bar.classList.add('hidden');
  }, 2900);
}

/* Global Ripple Effect */
document.addEventListener('pointerdown', (e) => {
  const target = e.target.closest('.ripple');
  if (!target) return;
  const rect = target.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height);
  const wave = document.createElement('span');
  wave.className = 'ripple-wave';
  wave.style.width = `${size}px`;
  wave.style.height = `${size}px`;
  wave.style.left = `${e.clientX - rect.left - size / 2}px`;
  wave.style.top = `${e.clientY - rect.top - size / 2}px`;
  target.appendChild(wave);
  setTimeout(() => wave.remove(), 560);
});

/* Subtle optional audio pulse when playing a voice note */
function playVoiceChime(freq = 392) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!state.audioCtx) state.audioCtx = new AudioCtx();
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();
    const osc = state.audioCtx.createOscillator();
    const gain = state.audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, state.audioCtx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(freq * 1.12, state.audioCtx.currentTime + 0.14);
    gain.gain.setValueAtTime(0.0001, state.audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.04, state.audioCtx.currentTime + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, state.audioCtx.currentTime + 0.2);
    osc.connect(gain);
    gain.connect(state.audioCtx.destination);
    osc.start();
    osc.stop(state.audioCtx.currentTime + 0.22);
  } catch {
    // Ignore autoplay blocks
  }
}

/* ============================================================================
   DYNAMIC MATERIAL 3 TONAL COLOR ENGINE
   Computes harmonious dark, AMOLED, and light palettes from any hex seed.
   ============================================================================ */

function hexToHsl(hex) {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = (g - b) / d + (g < b ? 6 : 0); break;
      case g: h = (b - r) / d + 2; break;
      case b: h = (r - g) / d + 4; break;
    }
    h *= 60;
  }
  return { h: Math.round(h), s: Math.round(s * 100), l: Math.round(l * 100) };
}

function hsl(h, s, l) {
  return `hsl(${((h % 360) + 360) % 360} ${Math.max(0, Math.min(100, s))}% ${Math.max(0, Math.min(100, l))}%)`;
}

function resolveThemeMode(themePref) {
  if (themePref === 'system') {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return themePref;
}

function applyThemeAndPalette() {
  const mode = resolveThemeMode(state.prefs.theme);
  const seedObj = COLOR_SEEDS.find((s) => s.id === state.prefs.colorSeed) || COLOR_SEEDS[0];
  const { h, s } = hexToHsl(seedObj.hex);
  const root = document.documentElement;
  root.setAttribute('data-theme', mode);

  const satPrimary = Math.max(36, Math.min(62, s + 8));
  const satNeutral = Math.min(14, Math.max(6, Math.round(s * 0.25)));
  const hTert = (h + 44) % 360;

  if (mode === 'light') {
    root.style.setProperty('--md-primary', hsl(h, satPrimary, 34));
    root.style.setProperty('--md-on-primary', '#ffffff');
    root.style.setProperty('--md-primary-container', hsl(h, Math.min(68, satPrimary + 6), 88));
    root.style.setProperty('--md-on-primary-container', hsl(h, satPrimary + 10, 16));
    root.style.setProperty('--md-secondary', hsl(h, 18, 38));
    root.style.setProperty('--md-on-secondary', '#ffffff');
    root.style.setProperty('--md-secondary-container', hsl(h, 24, 90));
    root.style.setProperty('--md-on-secondary-container', hsl(h, 26, 18));
    root.style.setProperty('--md-tertiary', hsl(hTert, 38, 36));
    root.style.setProperty('--md-on-tertiary', '#ffffff');
    root.style.setProperty('--md-tertiary-container', hsl(hTert, 52, 90));
    root.style.setProperty('--md-on-tertiary-container', hsl(hTert, 42, 18));

    root.style.setProperty('--md-surface', hsl(h, satNeutral, 97));
    root.style.setProperty('--md-surface-dim', hsl(h, satNeutral, 93));
    root.style.setProperty('--md-surface-container-lowest', '#ffffff');
    root.style.setProperty('--md-surface-container-low', hsl(h, satNeutral, 95));
    root.style.setProperty('--md-surface-container', hsl(h, satNeutral, 92.5));
    root.style.setProperty('--md-surface-container-high', hsl(h, satNeutral, 89.5));
    root.style.setProperty('--md-surface-container-highest', hsl(h, satNeutral, 86));
    root.style.setProperty('--md-on-surface', hsl(h, 18, 12));
    root.style.setProperty('--md-on-surface-variant', hsl(h, 12, 34));
    root.style.setProperty('--md-outline', hsl(h, 10, 50));
    root.style.setProperty('--md-error', '#b3261e');
    root.style.setProperty('--md-error-container', '#f9dedc');
    root.style.setProperty('--md-on-error-container', '#410e0b');
    root.style.setProperty('--md-warning', '#8c5a00');
    root.style.setProperty('--md-warning-container', 'rgba(180, 120, 10, 0.14)');
    document.getElementById('meta-theme-color')?.setAttribute('content', hsl(h, satNeutral, 95));
  } else {
    // Dark & AMOLED share rich luminous tonal accents
    root.style.setProperty('--md-primary', hsl(h, Math.min(72, satPrimary + 10), 74));
    root.style.setProperty('--md-on-primary', hsl(h, satPrimary + 12, 14));
    root.style.setProperty('--md-primary-container', hsl(h, satPrimary, 26));
    root.style.setProperty('--md-on-primary-container', hsl(h, Math.min(78, satPrimary + 14), 89));
    root.style.setProperty('--md-secondary', hsl(h, 20, 76));
    root.style.setProperty('--md-on-secondary', hsl(h, 24, 18));
    root.style.setProperty('--md-secondary-container', hsl(h, 20, 26));
    root.style.setProperty('--md-on-secondary-container', hsl(h, 26, 86));
    root.style.setProperty('--md-tertiary', hsl(hTert, 42, 76));
    root.style.setProperty('--md-on-tertiary', hsl(hTert, 40, 16));
    root.style.setProperty('--md-tertiary-container', hsl(hTert, 32, 26));
    root.style.setProperty('--md-on-tertiary-container', hsl(hTert, 48, 88));
    root.style.setProperty('--md-error', '#ffb4ab');
    root.style.setProperty('--md-error-container', '#6f1d1d');
    root.style.setProperty('--md-on-error-container', '#ffdad6');
    root.style.setProperty('--md-warning', '#f5c36a');
    root.style.setProperty('--md-warning-container', 'rgba(245, 195, 106, 0.15)');

    if (mode === 'amoled') {
      root.style.setProperty('--md-surface', '#000000');
      root.style.setProperty('--md-surface-dim', '#000000');
      root.style.setProperty('--md-surface-container-lowest', '#000000');
      root.style.setProperty('--md-surface-container-low', '#090a0a');
      root.style.setProperty('--md-surface-container', '#101212');
      root.style.setProperty('--md-surface-container-high', '#181b1b');
      root.style.setProperty('--md-surface-container-highest', '#222625');
      root.style.setProperty('--md-on-surface', '#f0f3f2');
      root.style.setProperty('--md-on-surface-variant', '#a9b3af');
      root.style.setProperty('--md-outline', '#6f7c78');
      document.getElementById('meta-theme-color')?.setAttribute('content', '#000000');
    } else {
      root.style.setProperty('--md-surface', hsl(h, satNeutral, 7.5));
      root.style.setProperty('--md-surface-dim', hsl(h, satNeutral, 5.5));
      root.style.setProperty('--md-surface-container-lowest', hsl(h, satNeutral, 4.5));
      root.style.setProperty('--md-surface-container-low', hsl(h, satNeutral, 10.5));
      root.style.setProperty('--md-surface-container', hsl(h, satNeutral, 13));
      root.style.setProperty('--md-surface-container-high', hsl(h, satNeutral, 16.5));
      root.style.setProperty('--md-surface-container-highest', hsl(h, satNeutral, 21));
      root.style.setProperty('--md-on-surface', hsl(h, 12, 91));
      root.style.setProperty('--md-on-surface-variant', hsl(h, 10, 68));
      root.style.setProperty('--md-outline', hsl(h, 10, 48));
      document.getElementById('meta-theme-color')?.setAttribute('content', hsl(h, satNeutral, 8));
    }
  }
}

function applyLanguage() {
  const isAr = state.prefs.lang === 'ar';
  document.documentElement.lang = isAr ? 'ar' : 'en';
  document.documentElement.dir = isAr ? 'rtl' : 'ltr';
  document.querySelectorAll('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
    node.placeholder = t(node.dataset.i18nPlaceholder);
  });
  const setupLangBtn = document.getElementById('setup-lang-toggle');
  if (setupLangBtn) setupLangBtn.textContent = isAr ? 'English' : 'العربية';
}

/* ============================================================================
   INDEXEDDB PERSISTENCE LAYER
   ============================================================================ */

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('config')) db.createObjectStore('config', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('prefs')) db.createObjectStore('prefs', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('messages')) db.createObjectStore('messages', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function dbGet(store, key) {
  return new Promise((resolve, reject) => {
    const tx = state.db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function dbPut(store, value) {
  return new Promise((resolve, reject) => {
    const tx = state.db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).put(value);
    req.onsuccess = () => resolve(value);
    req.onerror = () => reject(req.error);
  });
}

function dbDelete(store, key) {
  return new Promise((resolve, reject) => {
    const tx = state.db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function dbGetAll(store) {
  return new Promise((resolve, reject) => {
    const tx = state.db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function dbClear(store) {
  return new Promise((resolve, reject) => {
    const tx = state.db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function savePrefs() {
  if (!state.db) return;
  await dbPut('prefs', { key: 'user', ...state.prefs });
}

async function saveConfig(botToken, workerUrl, chatId, personalToken) {
  const prevChat = state.config && state.config.chatId;
  const prevPersonal = state.config && state.config.personalToken;
  state.config = {
    botToken: String(botToken || '').trim(),
    workerUrl: String(workerUrl || '').trim(),
    chatId: chatId || prevChat || null,
    personalToken: String(personalToken === undefined ? prevPersonal || '' : personalToken || '').trim()
  };
  await dbPut('config', { key: 'credentials', ...state.config });
}

function makeWave(seed, len = 28) {
  const out = [];
  for (let i = 0; i < len; i++) {
    const v = Math.abs(Math.sin(seed * 1.7 + i * 0.58) * 0.65 + Math.cos(i * 1.13 + seed) * 0.35);
    out.push(Math.round(Math.max(18, Math.min(98, v * 100))));
  }
  return out;
}

/* ============================================================================
   BOOT & FIRST-RUN SETUP
   ============================================================================ */

/* Boot splash: the HTML paints instantly, so an installed iPhone app shows the
   logo instead of a black screen while IndexedDB and the message store load. */
function hideBootSplash() {
  const el = document.getElementById('boot-splash');
  if (!el) return;
  el.classList.add('boot-splash--done');
  setTimeout(() => {
    if (el.parentNode) el.parentNode.removeChild(el);
  }, 320);
}

function showBootProblem(message) {
  const el = document.getElementById('boot-splash');
  if (!el) return;
  el.classList.remove('boot-splash--done');
  const box = document.getElementById('boot-error');
  if (box) {
    box.style.display = 'block';
    box.textContent = message;
  }
}

window.addEventListener('error', (e) => {
  const msg = (e && e.message) || 'Startup error';
  if (!state.booted) showBootProblem(msg);
});
window.addEventListener('unhandledrejection', (e) => {
  const reason = e && e.reason;
  const msg = (reason && (reason.message || String(reason))) || 'Startup error';
  if (!state.booted) showBootProblem(msg);
});

// Something was shared into Family Room from another app. The service worker
// stashed it; pick it up here and drop it straight into the composer.
async function consumeSharedPayload() {
  let meta = null;
  try {
    const cache = await caches.open('family-room-share');
    const res = await cache.match('/__share_meta');
    if (!res) return;
    meta = await res.json();
    const files = [];
    for (let i = 0; i < (meta.count || 0); i++) {
      const hit = await cache.match(`/__share_file_${i}`);
      if (!hit) continue;
      const blob = await hit.blob();
      const name = decodeURIComponent(hit.headers.get('x-name') || `file-${i}`);
      files.push(new File([blob], name, { type: hit.headers.get('content-type') || blob.type || 'application/octet-stream' }));
    }
    const keys = await cache.keys();
    await Promise.all(keys.map((k) => cache.delete(k)));
    const text = [meta.title, meta.text, meta.url].filter(Boolean).join(' ').trim();
    if (text) {
      const input = document.getElementById('message-input') || document.getElementById('composer-input');
      if (input && !input.value) input.value = text;
    }
    if (files.length) handlePickedFiles(files);
    showSnackbar(files.length ? `Shared into Family Room` : 'Shared text ready to send');
  } catch {
    // nothing shared, or the cache is gone: nothing to do
  }
}

async function init() {
  state.db = await openDB();

  // Load saved prefs
  const savedPrefs = await dbGet('prefs', 'user');
  if (savedPrefs) {
    const { key, ...rest } = savedPrefs;
    state.prefs = { ...state.prefs, ...rest };
  }

  // Load saved credentials
  const savedConfig = await dbGet('config', 'credentials');
  if (
    savedConfig &&
    validateWorkerUrl(savedConfig.workerUrl) &&
    (validateBotToken(savedConfig.personalToken) || validateBotToken(savedConfig.botToken))
  ) {
    state.config = {
      botToken: savedConfig.botToken,
      workerUrl: savedConfig.workerUrl,
      chatId: savedConfig.chatId || null,
      personalToken: savedConfig.personalToken || ''
    };
  }

  await ensureDeviceIdentity();

  // Load messages & outbox from IndexedDB, then refresh from the worker diary
  // The cache is per room. Anything cached for another room (or before rooms
  // were recorded) is dropped instead of being shown next to this room's chat.
  const roomNow = activeGroupId();
  const cachedMessages = rehydrateBlobUrls((await dbGetAll('messages')).filter((m) => m && m.roomId === roomNow));
  if (!cachedMessages.length) await dbClear('messages');
  state.outbox = (await dbGetAll('outbox')).sort((a, b) => a.timestamp - b.timestamp);
  state.messages = await loadMessages({ cachedMessages });
  state.messages.sort((a, b) => a.timestamp - b.timestamp);
  for (const m of state.messages) await dbPut('messages', m);
  syncMembers();
  state.gallery = await loadGallery({ messages: state.messages });

  // Apply theme, dynamic palette, and language
  applyThemeAndPalette();
  applyLanguage();

  // Mount static icons & bind listeners
  mountStaticIcons();
  bindGlobalEvents();
  registerServiceWorker();
  setupPWAInstallHandlers();

  // Decide whether to show Setup Form, Waiting for Approval, or straight to Chats
  if (!state.config) {
    showSetupScreen('form');
  } else if (state.prefs.approvalStatus === 'pending') {
    showSetupScreen('approval');
    startApprovalWatch();
  } else {
    showAppShell();
    if (!state.isOfflineEffective() && state.outbox.length > 0) {
      flushOutbox();
    }
    startMessagePolling();
    loadMemberPhotos();
    if (state.prefs.notifications) {
      registerPush({ enabled: true, memberId: state.prefs.memberId });
    }
  }
  state.booted = true;
  hideBootSplash();
  if (new URLSearchParams(location.search).get('share')) {
    consumeSharedPayload();
    try {
      history.replaceState(null, '', location.pathname);
    } catch {
      // older iOS: leave the query string alone
    }
  }
}

// Keep the room fresh while the app is open (push covers the closed case).
// The rooms a bot belongs to can change in Telegram after this phone signed in
// (a new group, or the admin pinning the bot somewhere). Ask the worker again on
// every launch so a device is never stuck on a room it no longer belongs to.
let roomSyncDone = false;
async function syncRoomsWithWorker() {
  if (roomSyncDone) return;
  roomSyncDone = true;
  try {
    const res = await requestJoinApproval({ name: state.prefs.profileName || '' });
    if (res && res.status === 'approved' && Array.isArray(res.groups) && res.groups.length) {
      if (!state.prefs.activeGroup || !res.groups.includes(state.prefs.activeGroup)) {
        state.prefs.activeGroup = res.defaultGroup || res.groups[0];
        await savePrefs();
      }
    }
  } catch {
    // offline: keep what we have
  }
}

function startMessagePolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  syncRoomsWithWorker().then(() => refreshFromWorker()).catch(() => {});
  // No timer. Every read costs quota, so one session is one read: a new message
  // wakes the app through push, which asks for one refresh, and coming back to
  // the app after a minute does the same. Nothing polls in the background.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.prefs.approvalStatus === 'approved') {
      if (Date.now() - (state.lastFetchAt || 0) > 60000) refreshFromWorker();
    }
  });
}

// Signing in as someone else on this phone must not leave the last person's
// room on screen: the messages live in IndexedDB and in memory, not only on the
// server, so clearing the server answer is not enough.
async function wipeLocalSession() {
  try {
    state.messages = [];
    state.gallery = [];
    state.outbox = [];
    state.groups = [];
    state.memberPhotos = {};
    state.prefs.activeGroup = null;
    state.roomPrompted = false;
    await savePrefs();
    await dbClear('messages');
    await dbClear('outbox');
  } catch {
    // best effort: the screen is cleared below either way
  }
  renderChats(false);
  if (state.activeTab === 'memories') renderMemories();
}

async function refreshFromWorker() {
  if (!state.config || state.isFlushing) return;
  state.lastFetchAt = Date.now();
  try {
    const data = await workerFetch(`/history?limit=200&group=${encodeURIComponent(activeGroupId())}`);
    if (data.crypto) {
      state.crypto = data.crypto;
      diaryPubCache = null;
    }
    if (data.groups) {
      state.groups = data.groups;
      const ids = data.groups.map((g) => g.id);
      const preferred = data.defaultGroup || ids[0] || null;
      // The room this phone was last in may not be one it can still see (the bot
      // moved, or the admin pinned it elsewhere). Follow the worker instead of
      // staying on a stale choice forever.
      if (ids.length && (!state.prefs.activeGroup || !ids.includes(state.prefs.activeGroup))) {
        state.prefs.activeGroup = preferred;
        if (preferred) {
          const g = data.groups.find((x) => x.id === preferred);
          if (g && g.chatId) state.config = { ...state.config, chatId: String(g.chatId) };
        }
        await savePrefs();
      }
      renderGroupChrome();
      // A bot that lives in more than one room asks which room to use every time
      // the app opens, so a shared bot never silently lands in the wrong place.
      if (!state.roomPrompted && ids.length > 1) {
        state.roomPrompted = true;
        setTimeout(() => {
          const overlay = document.getElementById('sheet-overlay');
          if (overlay && !overlay.classList.contains('hidden')) return;
          openGroupsSheet(true);
        }, 500);
      }
    }
    if (data.memberId && state.prefs.memberId !== data.memberId) {
      // The worker knows which member this device belongs to. Speak as that
      // member so your own messages are yours, not a lookalike second person.
      const previous = state.prefs.memberId || '';
      state.prefs.memberId = data.memberId;
      await savePrefs();
      // A different member means a different room. Anything still on this phone
      // from the previous member (messages, gallery, queued sends) must go, or
      // the next person to sign in can read the last person's chat.
      if (previous) await wipeLocalSession();
    }
    if (!buildReported) {
      buildReported = true;
      reportToWorker('/ping', { name: state.prefs.profileName || '' });
      probeDirectLink();
    }
    if (data.chatId && state.config && state.config.chatId !== data.chatId) {
      state.config = { ...state.config, chatId: data.chatId };
      await saveConfig(state.config.botToken, state.config.workerUrl, data.chatId, state.config.personalToken);
    }
    const remote = await diaryToMessages(data.messages || []);
    if (!remote.length) return;
    const next = mergeMessages(state.messages, remote);
    if (next.length === state.messages.length && next.every((m, i) => m.id === state.messages[i].id)) return;
    state.messages = next;
    syncMembers();
    state.gallery = await loadGallery({ messages: state.messages });
    renderChats(false);
    renderDesktopRail();
    if (state.activeTab === 'memories') renderMemories();
  } catch (err) {
    if (err && (err.code === 'not_approved' || err.code === 'unauthorized')) {
      handleDeviceRevoked();
    }
    // otherwise offline: keep showing what we have
  }
}

function mountStaticIcons() {
  document.querySelectorAll('[data-toggle-visibility]').forEach((btn) => {
    setIcon(btn, 'eye');
  });
  setIcon(document.getElementById('setup-submit-arrow'), 'arrowRight');
  setIcon(document.getElementById('setup-avatar-badge'), 'camera');
  setIcon(document.getElementById('crop-close-btn'), 'close');
  setIcon(document.getElementById('btn-attach'), 'attach');
  setIcon(document.getElementById('btn-camera'), 'camera');
  setIcon(document.getElementById('btn-mic-send'), 'mic');
  setIcon(document.getElementById('record-cancel-btn'), 'trash');
  setIcon(document.getElementById('record-send-btn'), 'send');
  setIcon(document.getElementById('scroll-bottom-btn'), 'chevronDown');
  setIcon(document.getElementById('sheet-close-btn'), 'close');
  setIcon(document.getElementById('lightbox-close'), 'close');
  setIcon(document.getElementById('queue-banner-icon'), 'clock');
  setIcon(document.getElementById('rail-queue-icon'), 'upload');
  setIcon(document.getElementById('header-install-btn'), 'download');
  updateNavIcons();
  updateOfflineIndicators();
}

function updateNavIcons() {
  document.querySelectorAll('[data-nav-icon]').forEach((span) => {
    const id = span.dataset.navIcon;
    const isActive = state.activeTab === id;
    if (id === 'chats') setIcon(span, isActive ? 'chatFilled' : 'chat');
    if (id === 'memories') setIcon(span, isActive ? 'memoriesFilled' : 'memories');
    if (id === 'settings') setIcon(span, isActive ? 'settingsFilled' : 'settings');
  });
}

function stopGuideWatch() {
  if (state.guideTimer) {
    clearInterval(state.guideTimer);
    state.guideTimer = null;
  }
}

// New room: the admin bot token creates the room on the shared service, then
// this screen follows the bot's own setup steps.
async function createRoomFromAdminToken() {
  const input = document.getElementById('setup-admin-token');
  const errEl = document.getElementById('setup-admin-error');
  const btn = document.getElementById('setup-newroom-create');
  if (!input || !errEl) return;
  const token = (input.value || '').trim();
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
    errEl.textContent = t('invalidToken');
    haptic([24, 30, 24]);
    return;
  }
  errEl.textContent = '';
  if (btn) btn.disabled = true;
  try {
    const res = await fetch(`${DEFAULT_WORKER_URL}/rooms/new`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token })
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok) {
      errEl.textContent =
        data && data.error === 'bot_in_use'
          ? 'That bot is already running another room. Use a fresh bot for a new room.'
          : 'Could not create the room. Check the token and try again.';
      haptic([24, 30, 24]);
      return;
    }
    state.pendingRoom = {
      roomId: data.roomId,
      workerUrl: data.workerUrl || DEFAULT_WORKER_URL,
      bot: data.bot || null
    };
    input.value = '';
    showSetupScreen('guide');
  } catch {
    errEl.textContent = t('joinFailed');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function startGuideWatch() {
  stopGuideWatch();
  const tick = async () => {
    const room = state.pendingRoom;
    if (!room) return;
    try {
      const res = await fetch(`${room.workerUrl}/rooms/info?room=${encodeURIComponent(room.roomId)}`);
      const data = await res.json().catch(() => null);
      if (!data || !data.ok) return;
      const status = document.getElementById('setup-guide-status');
      const finish = document.getElementById('setup-guide-finish');
      if (data.ready) {
        if (status) status.textContent = `Room is live. Members: ${data.members}. Group: ${data.groupTitle || 'set'}.`;
        if (finish) finish.classList.remove('hidden');
        stopGuideWatch();
      } else if (status) {
        status.textContent = `Members registered: ${data.members || 0} - Group: ${data.groupTitle || 'not set yet'}`;
      }
    } catch {
      // offline or the service is slow: the next tick retries
    }
  };
  tick();
  state.guideTimer = setInterval(tick, 5000);
}

// The creator is done being the admin on this device: leave nothing behind.
async function wipeEverything() {
  for (const store of ['config', 'prefs', 'messages', 'outbox']) {
    try {
      await dbClear(store);
    } catch {
      // store may not exist yet
    }
  }
  try {
    if (state.db && state.db.close) state.db.close();
    indexedDB.deleteDatabase(DB_NAME);
  } catch {
    // ignore
  }
  try {
    localStorage.clear();
  } catch {
    // ignore
  }
  try {
    sessionStorage.clear();
  } catch {
    // ignore
  }
  try {
    if (window.caches) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } catch {
    // ignore
  }
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
  } catch {
    // ignore
  }
}

async function finishRoomCreation() {
  const bot = state.pendingRoom && state.pendingRoom.bot;
  await wipeEverything();
  try {
    localStorage.setItem('fr_after_room', bot || '1');
  } catch {
    // ignore
  }
  location.reload();
}

function showSetupScreen(mode = 'form') {
  state.setupSelectedMember = state.prefs.memberId || '';
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('setup-screen').classList.remove('hidden');

  const formView = document.getElementById('setup-form-view');
  const approvalView = document.getElementById('setup-approval-view');
  const newRoomView = document.getElementById('setup-newroom-view');
  const guideView = document.getElementById('setup-guide-view');
  const choice = document.getElementById('setup-choice');
  const form = document.getElementById('setup-form');
  const all = [formView, approvalView, newRoomView, guideView];
  const hideAll = () => all.forEach((v) => v && v.classList.add('hidden'));

  if (mode === 'approval') {
    hideAll();
    if (formView) formView.classList.remove('hidden');
    if (approvalView) approvalView.classList.remove('hidden');
    if (choice) choice.classList.add('hidden');
    if (form) form.classList.add('hidden');
    updateApprovalView();
    return;
  }

  stopApprovalWatch();
  stopGuideWatch();

  if (mode === 'choice') {
    hideAll();
    if (formView) formView.classList.remove('hidden');
    if (choice) choice.classList.remove('hidden');
    if (form) form.classList.add('hidden');
    const t1 = document.getElementById('setup-title');
    if (t1) t1.textContent = 'Family Room';
    const sub = document.getElementById('setup-subtitle');
    if (sub) sub.textContent = 'A private family chat that runs on your own Telegram bots. Start a new room, or join one you belong to.';
    return;
  }

  if (mode === 'newroom') {
    hideAll();
    if (newRoomView) newRoomView.classList.remove('hidden');
    const err = document.getElementById('setup-admin-error');
    if (err) err.textContent = '';
    return;
  }

  if (mode === 'guide') {
    hideAll();
    if (guideView) guideView.classList.remove('hidden');
    startGuideWatch();
    return;
  }

  // These views were removed from the markup when room creation moved to
  // Telegram. Guard them: a missing node used to throw here and leave a fresh
  // install stuck on the boot screen.
  if (approvalView) approvalView.classList.add('hidden');
  if (newRoomView) newRoomView.classList.add('hidden');
  if (guideView) guideView.classList.add('hidden');
  if (formView) formView.classList.remove('hidden');
  if (choice) choice.classList.add('hidden');
  if (form) form.classList.remove('hidden');

  // Pre-fill existing fields when editing
  const nameInput = document.getElementById('setup-name');
  document.getElementById('setup-token').value = state.config?.personalToken || '';
  document.getElementById('setup-worker').value = state.config?.workerUrl || DEFAULT_WORKER_URL;
  // identity is resolved from the bot token, so the name field is not asked for
  if (!state.prefs.profileName) state.prefs.profileName = '';
  nameInput.value = state.prefs.profileName || '';
  state.setupAvatarDataUrl = state.prefs.profileAvatar || null;

  document.getElementById('setup-token-error').textContent = '';
  document.getElementById('setup-worker-error').textContent = '';
  document.getElementById('setup-name-error').textContent = '';
  document.getElementById('setup-token').closest('.m3-input-wrap').classList.remove('invalid');
  document.getElementById('setup-worker').closest('.m3-input-wrap').classList.remove('invalid');
  nameInput.closest('.m3-input-wrap').classList.remove('invalid');

  renderSetupMemberChips();
  updateSetupAvatarPreview();
  loadSetupProfiles();
}

function updateSetupAvatarPreview() {
  const nameInput = document.getElementById('setup-name');
  const initialEl = document.getElementById('setup-avatar-initial');
  const previewImg = document.getElementById('setup-avatar-preview');
  const hintEl = document.getElementById('setup-avatar-hint');
  const skipBtn = document.getElementById('setup-avatar-skip-btn');

  const fallbackMember = getMember(state.setupSelectedMember);
  const typedName = nameInput ? nameInput.value.trim() : '';
  const initial = firstInitialOf(typedName || memberName(fallbackMember), 'F');
  if (initialEl) initialEl.textContent = initial;

  if (state.setupAvatarDataUrl) {
    previewImg.src = state.setupAvatarDataUrl;
    previewImg.classList.remove('hidden');
    initialEl.classList.add('hidden');
    if (hintEl) hintEl.textContent = t('photoOptionalHint');
    if (skipBtn) skipBtn.textContent = t('skipPhoto');
  } else {
    previewImg.classList.add('hidden');
    previewImg.removeAttribute('src');
    initialEl.classList.remove('hidden');
    if (hintEl) hintEl.textContent = t('usingInitialHint');
    if (skipBtn) skipBtn.textContent = t('skipPhoto');
  }
}

let revokeHandled = false;

async function handleDeviceRevoked() {
  if (revokeHandled || state.prefs.approvalStatus === 'pending') return;
  revokeHandled = true;
  try {
    const res = await requestJoinApproval({
      name: state.prefs.profileName || '',
      avatarDataUrl: state.prefs.profileAvatar || null
    });
    if (res && res.status === 'approved') {
      const member = res.member || null;
      if (member && member.name) state.prefs.profileName = member.name;
      if (member && member.photo) state.prefs.profileAvatar = member.photo;
      if (res.memberId) state.prefs.memberId = res.memberId;
      state.prefs.approvalStatus = 'approved';
      revokeHandled = false;
      await savePrefs();
      showAppShell();
      startMessagePolling();
      loadMemberPhotos();
      await refreshFromWorker();
      return;
    }
  } catch {
    // fall through to the waiting screen
  }
  state.prefs.approvalStatus = 'pending';
  await savePrefs();
  stopApprovalWatch();
  showSetupScreen('approval');
  startApprovalWatch();
}

function startApprovalWatch() {
  stopApprovalWatch();
  state.approvalTimer = setInterval(() => pollApprovalOnce(false), 2000);
  pollApprovalOnce(false);
}

function stopApprovalWatch() {
  if (state.approvalTimer) {
    clearInterval(state.approvalTimer);
    state.approvalTimer = null;
  }
}

async function pollApprovalOnce(manual) {
  try {
    const res = await checkJoinApproval();
    if (res.status === 'approved') {
      stopApprovalWatch();
      revokeHandled = false;
      state.prefs.approvalStatus = 'approved';
      await savePrefs();
      showSnackbar(t('approvedToast'));
      showAppShell();
      startMessagePolling();
      loadMemberPhotos();
      if (state.prefs.notifications) {
        registerPush({ enabled: true, memberId: state.prefs.memberId });
      }
      await refreshFromWorker();
      return;
    }
    if (res.status === 'declined') {
      stopApprovalWatch();
      state.prefs.approvalStatus = 'none';
      await savePrefs();
      showSnackbar(t('notRegistered'));
      showSetupScreen('form');
      return;
    }
    if (manual) showSnackbar(t('stillPendingToast'));
  } catch {
    if (manual) showSnackbar(t('joinFailed'));
  }
}

function updateApprovalView() {
  const langBtn = document.getElementById('approval-lang-toggle');
  if (langBtn) langBtn.textContent = state.prefs.lang === 'ar' ? 'English' : 'العربية';

  const displayName = state.prefs.profileName || memberName(getMember(state.prefs.memberId));
  document.getElementById('approval-user-name').textContent = displayName;

  const initialEl = document.getElementById('approval-avatar-initial');
  const imgEl = document.getElementById('approval-avatar-img');
  if (state.prefs.profileAvatar) {
    imgEl.src = state.prefs.profileAvatar;
    imgEl.classList.remove('hidden');
    initialEl.classList.add('hidden');
  } else {
    initialEl.textContent = firstInitialOf(displayName, 'F');
    initialEl.classList.remove('hidden');
    imgEl.classList.add('hidden');
  }
}

async function loadSetupProfiles() {
  const tokenEl = document.getElementById('setup-token');
  const workerEl = document.getElementById('setup-worker');
  if (!tokenEl || !workerEl) return;
  const worker = workerEl.value.trim();
  if (!validateWorkerUrl(worker)) {
    state.setupProfiles = [];
    renderSetupMemberChips();
    return;
  }
  try {
    await ensureDeviceIdentity();
    const res = await fetch(`${worker.replace(/\/+$/, '')}/profiles`, { headers: deviceHeaders() });
    const data = await res.json();
    state.setupProfiles = (data && Array.isArray(data.profiles)) ? data.profiles : [];
  } catch {
    state.setupProfiles = [];
  }
  renderSetupMemberChips();
}

function renderSetupMemberChips() {
  const host = document.getElementById('setup-member-chips');
  if (!host) return;
  host.innerHTML = '';

  const list = state.setupProfiles.map((p, i) => ({
    id: `profile:${p.name}`,
    name: p.name,
    nameAr: p.name,
    initials: firstInitialOf(p.name, 'F'),
    initialsAr: firstInitialOf(p.name, 'F'),
    bg: MEMBER_PALETTE[i % MEMBER_PALETTE.length].bg
  }));

  const block = host.closest('.setup-member-pick');
  if (block) block.classList.toggle('hidden', list.length === 0);
  if (list.length === 0) return;

  list.forEach((m) => {
    const chip = el('button', `member-chip ripple ${state.setupSelectedMember === m.id ? 'selected' : ''}`);
    chip.type = 'button';
    chip.setAttribute('role', 'radio');
    chip.setAttribute('aria-checked', String(state.setupSelectedMember === m.id));
    const dot = el('span', 'member-dot-avatar', m.initials);
    dot.style.background = m.bg;
    chip.append(dot, el('span', '', m.name));
    chip.addEventListener('click', () => {
      haptic(8);
      state.setupSelectedMember = m.id;
      state.setupExisting = true;
      const nameInput = document.getElementById('setup-name');
      if (nameInput) {
        nameInput.value = m.name;
        nameInput.closest('.m3-input-wrap').classList.remove('invalid');
        document.getElementById('setup-name-error').textContent = '';
      }
      state.setupAvatarDataUrl = null;
      updateSetupAvatarPreview();
      renderSetupMemberChips();
    });
    host.appendChild(chip);
  });
}

function showAppShell() {
  document.getElementById('setup-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
  renderDesktopRail();
  updateTopBar();
  renderChats(true);
  renderMemoriesFilters();
  renderMemories();
  renderSettings();
  updateQueueBanner();
}

/* ============================================================================
   EVENT BINDINGS
   ============================================================================ */

function bindGlobalEvents() {
  // Password eye toggles (delegated so Settings eye toggles work too)
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-toggle-visibility]');
    if (!btn) return;
    haptic(6);
    const input = document.getElementById(btn.dataset.toggleVisibility);
    if (!input) return;
    const isPassword = input.type === 'password';
    input.type = isPassword ? 'text' : 'password';
    setIcon(btn, isPassword ? 'eyeOff' : 'eye');
  });

  // Setup language toggles (form & approval views)
  const handleSetupLangToggle = async () => {
    haptic(8);
    state.prefs.lang = state.prefs.lang === 'en' ? 'ar' : 'en';
    applyLanguage();
    renderSetupMemberChips();
    updateSetupAvatarPreview();
    updateApprovalView();
    await savePrefs();
  };
  document.getElementById('setup-lang-toggle').addEventListener('click', handleSetupLangToggle);
  document.getElementById('approval-lang-toggle').addEventListener('click', handleSetupLangToggle);

  // Credentials change -> offer the approved profiles already in the room
  ['setup-token', 'setup-worker'].forEach((id) => {
    const inputEl = document.getElementById(id);
    if (inputEl) inputEl.addEventListener('change', () => loadSetupProfiles());
  });

  // Setup profile name live initial update
  document.getElementById('setup-name').addEventListener('input', () => {
    if (state.setupExisting) {
      const picked = state.setupProfiles.find((p) => `profile:${p.name}` === state.setupSelectedMember);
      if (!picked || picked.name !== document.getElementById('setup-name').value.trim()) {
        state.setupExisting = false;
        state.setupSelectedMember = '';
        renderSetupMemberChips();
      }
    }
    const err = document.getElementById('setup-name-error');
    if (err.textContent) {
      err.textContent = '';
      document.getElementById('setup-name').closest('.m3-input-wrap').classList.remove('invalid');
    }
    updateSetupAvatarPreview();
  });

  // Circular profile picture picker -> open gallery
  document.getElementById('setup-avatar-picker-btn').addEventListener('click', () => {
    haptic(8);
    document.getElementById('avatar-picker').click();
  });

  document.getElementById('avatar-picker').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) openAvatarCropper(file);
    e.target.value = '';
  });

  // Skip button -> clear photo and use default dynamic-color circle with first letter of name
  document.getElementById('setup-avatar-skip-btn').addEventListener('click', () => {
    haptic(10);
    state.setupAvatarDataUrl = null;
    updateSetupAvatarPreview();
    const circle = document.getElementById('setup-avatar-picker-btn');
    circle.classList.remove('pop');
    void circle.offsetWidth;
    circle.classList.add('pop');
    showSnackbar(t('usingInitialHint'));
  });

  // Circular crop modal bindings
  bindAvatarCropperEvents();

  // Waiting for approval buttons
  document.getElementById('approval-check-btn').addEventListener('click', async () => {
    haptic(10);
    await pollApprovalOnce(true);
  });

  document.getElementById('approval-edit-btn').addEventListener('click', () => {
    haptic(8);
    showSetupScreen('form');
  });

  // Setup form submit -> validate token, worker URL, and profile name -> show Waiting for Approval
  document.getElementById('setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const tokenInput = document.getElementById('setup-token');
    const workerInput = document.getElementById('setup-worker');
    const nameInput = document.getElementById('setup-name');
    const tokenErr = document.getElementById('setup-token-error');
    const workerErr = document.getElementById('setup-worker-error');
    const nameErr = document.getElementById('setup-name-error');
    const tokenWrap = tokenInput.closest('.m3-input-wrap');
    const workerWrap = workerInput.closest('.m3-input-wrap');
    const nameWrap = nameInput.closest('.m3-input-wrap');

    const okToken = validateBotToken(tokenInput.value); // this device's own bot
    const effectiveWorker = (workerInput.value.trim() || DEFAULT_WORKER_URL);
    const okWorker = validateWorkerUrl(effectiveWorker);
    const cleanName = nameInput.value.trim();
    const okName = true; // the name is resolved from the bot itself

    tokenErr.textContent = okToken ? '' : t('invalidToken');
    workerErr.textContent = okWorker ? '' : t('invalidWorker');
    nameErr.textContent = '';
    tokenWrap.classList.toggle('invalid', !okToken);
    workerWrap.classList.toggle('invalid', !okWorker);
    nameWrap.classList.remove('invalid');

    if (!okToken || !okWorker || !okName) {
      haptic([24, 30, 24]);
      return;
    }

    haptic([10, 20, 14]);
    state.prefs.memberId = state.setupSelectedMember || 'me';
    state.prefs.profileName = cleanName;
    state.prefs.profileAvatar = state.setupAvatarDataUrl || null;
    state.prefs.approvalStatus = 'pending';

    await saveConfig('', effectiveWorker, null, tokenInput.value);
    await savePrefs();
    await savePrefs();
    await ensureDeviceIdentity();

    let joinResult = null;
    try {
      joinResult = await requestJoinApproval({
        name: cleanName,
        avatarDataUrl: state.prefs.profileAvatar,
        memberId: state.prefs.memberId
      });
    } catch (err) {
      showSnackbar(t('joinFailed'));
      state.prefs.approvalStatus = 'none';
      await savePrefs();
      return;
    }

    // Their own bot in the family group is proof enough: straight in.
    if (joinResult && joinResult.status === 'declined') {
      // The admin bot answers by itself: not registered means not in.
      state.prefs.approvalStatus = 'none';
      await savePrefs();
      showSnackbar(t('notRegistered'));
      showSetupScreen('form');
      return;
    }
    if (joinResult && joinResult.status === 'approved') {
      const member = (joinResult && joinResult.member) || null;
      if (member && member.name) state.prefs.profileName = member.name;
      if (member && member.photo) state.prefs.profileAvatar = member.photo;
      state.prefs.memberId = joinResult.memberId || `tg${state.prefs.deviceId}`;
      state.prefs.approvalStatus = 'approved';
      await savePrefs();
      showAppShell();
      startMessagePolling();
      loadMemberPhotos();
      if (state.prefs.notifications) {
        registerPush({ enabled: true, memberId: state.prefs.memberId });
      }
      await refreshFromWorker();
      return;
    }

    showSetupScreen('approval');
    startApprovalWatch();
  });

  // Room choice, new-room creation and the guided setup screen
  const choiceNew = document.getElementById('setup-choice-new');
  if (choiceNew) {
    choiceNew.addEventListener('click', () => {
      haptic(10);
      showSetupScreen('newroom');
    });
  }
  const choiceJoin = document.getElementById('setup-choice-join');
  if (choiceJoin) {
    choiceJoin.addEventListener('click', () => {
      haptic(10);
      showSetupScreen('form');
    });
  }
  const newRoomBack = document.getElementById('setup-newroom-back');
  if (newRoomBack) {
    newRoomBack.addEventListener('click', () => {
      haptic(8);
      showSetupScreen('choice');
    });
  }
  const newRoomCreate = document.getElementById('setup-newroom-create');
  if (newRoomCreate) {
    newRoomCreate.addEventListener('click', () => {
      haptic(10);
      createRoomFromAdminToken();
    });
  }
  const guideBack = document.getElementById('setup-guide-back');
  if (guideBack) {
    guideBack.addEventListener('click', () => {
      haptic(8);
      stopGuideWatch();
      showSetupScreen('choice');
    });
  }
  const guideFinish = document.getElementById('setup-guide-finish');
  if (guideFinish) {
    guideFinish.addEventListener('click', async () => {
      haptic([10, 20, 14]);
      await finishRoomCreation();
    });
  }

  // Tap the room name to switch groups or see how to add one.
  const topTitles = document.querySelector('.top-bar-titles');
  if (topTitles) {
    topTitles.style.cursor = 'pointer';
    topTitles.addEventListener('click', () => openGroupsSheet());
  }

  // Bottom Navigation tabs
  document.querySelectorAll('.nav-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      switchTab(tab.dataset.tab);
    });
  });

  document.getElementById('rail-queue-btn').addEventListener('click', () => {
    haptic(10);
    openQueueSheet();
  });

  // Queue banner tap
  document.getElementById('queue-banner').addEventListener('click', () => {
    haptic(10);
    openQueueSheet();
  });

  // Composer input auto-grow & mic/send toggle
  const chatInput = document.getElementById('chat-input');
  chatInput.addEventListener('input', () => {
    chatInput.style.height = 'auto';
    chatInput.style.height = `${Math.min(chatInput.scrollHeight, 112)}px`;
    updateMicSendButton();
  });

  chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (chatInput.value.trim()) handleSendText();
    }
  });

  document.getElementById('btn-mic-send').addEventListener('click', () => {
    if (chatInput.value.trim()) {
      handleSendText();
    } else {
      startVoiceRecording();
    }
  });

  document.getElementById('record-cancel-btn').addEventListener('click', cancelVoiceRecording);
  document.getElementById('record-send-btn').addEventListener('click', sendRecordedVoice);

  document.getElementById('btn-attach').addEventListener('click', () => {
    haptic(8);
    openAttachSheet();
  });

  document.getElementById('btn-camera').addEventListener('click', () => {
    haptic(12);
    handleCameraAction();
  });

  // Hidden real file pickers
  document.getElementById('file-picker').addEventListener('change', (e) => {
    handlePickedFiles(e.target.files);
    e.target.value = '';
  });
  document.getElementById('camera-picker').addEventListener('change', (e) => {
    handlePickedFiles(e.target.files);
    e.target.value = '';
  });

  // Chat scroll-to-bottom button
  const chatScroll = document.getElementById('chat-scroll');
  chatScroll.addEventListener('scroll', () => {
    const dist = chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight;
    document.getElementById('scroll-bottom-btn').classList.toggle('hidden', dist < 240);
  });
  document.getElementById('scroll-bottom-btn').addEventListener('click', () => {
    haptic(6);
    scrollToBottom(true);
  });

  // Bottom sheet close
  document.getElementById('sheet-backdrop').addEventListener('click', closeSheet);
  document.getElementById('sheet-close-btn').addEventListener('click', closeSheet);

  // Lightbox close & keyboard shortcuts
  document.getElementById('lightbox-close').addEventListener('click', closeLightbox);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!document.getElementById('avatar-crop-modal').classList.contains('hidden')) closeAvatarCropper();
      else if (!document.getElementById('lightbox').classList.contains('hidden')) closeLightbox();
      else if (!document.getElementById('sheet-overlay').classList.contains('hidden')) closeSheet();
    }
    if (!document.getElementById('lightbox').classList.contains('hidden') && state.lightboxState?.mode === 'gallery') {
      if (e.key === 'ArrowRight') navigateLightbox(state.prefs.lang === 'ar' ? -1 : 1);
      if (e.key === 'ArrowLeft') navigateLightbox(state.prefs.lang === 'ar' ? 1 : -1);
    }
  });

  // Online / Offline real browser listeners
  window.addEventListener('online', () => {
    state.online = true;
    updateOfflineIndicators();
    updateQueueBanner();
    if (!state.prefs.offlineSim && state.outbox.length > 0) {
      showSnackbar(t('backOnlineSending'));
      flushOutbox();
    }
  });
  window.addEventListener('offline', () => {
    state.online = false;
    updateOfflineIndicators();
    updateQueueBanner();
  });

  // System color scheme changes
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
      if (state.prefs.theme === 'system') applyThemeAndPalette();
    });
  }
}

function updateMicSendButton() {
  const hasText = document.getElementById('chat-input').value.trim().length > 0;
  const btn = document.getElementById('btn-mic-send');
  btn.classList.toggle('send-mode', hasText);
  setIcon(btn, hasText ? 'send' : 'mic');
  btn.setAttribute('aria-label', hasText ? t('sendBtn') : t('voiceNote'));
}

/* ============================================================================
   NAVIGATION & TOP BAR
   ============================================================================ */

const TAB_ORDER = ['chats', 'memories', 'settings'];

function switchTab(nextTab) {
  if (nextTab === state.activeTab) return;
  haptic([6, 12, 6]);
  const prevIdx = TAB_ORDER.indexOf(state.activeTab);
  const nextIdx = TAB_ORDER.indexOf(nextTab);
  const goingForward = nextIdx > prevIdx;

  document.querySelectorAll('.screen').forEach((scr) => {
    const id = scr.dataset.screen;
    if (id === nextTab) {
      scr.classList.remove('slide-from-left');
      scr.classList.add('active');
    } else {
      scr.classList.remove('active');
      scr.classList.toggle('slide-from-left', goingForward ? id === state.activeTab : id !== state.activeTab);
    }
  });

  state.activeTab = nextTab;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const active = btn.dataset.tab === nextTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  updateNavIcons();
  updateTopBar();

  if (nextTab === 'memories') {
    renderMemories();
  } else if (nextTab === 'settings') {
    renderSettings();
  }
}

function updateTopBar() {
  const title = document.getElementById('top-bar-title');
  const sub = document.getElementById('top-bar-subtitle');
  const cluster = document.getElementById('header-avatar-cluster');

  if (state.activeTab === 'chats') {
    title.textContent = t('appName');
    sub.textContent = t('membersCount', { n: FAMILY_MEMBERS.length });
    cluster.classList.remove('hidden-cluster');
    cluster.innerHTML = '';
    FAMILY_MEMBERS.slice(0, 4).forEach((m) => {
      const dot = el('span', 'cluster-dot');
      applyAvatarToCircle(dot, m);
      cluster.appendChild(dot);
    });
  } else if (state.activeTab === 'memories') {
    title.textContent = t('tabMemories');
    sub.textContent = t('memoriesSubtitle', { n: state.gallery.length });
    cluster.classList.add('hidden-cluster');
  } else {
    title.textContent = t('tabSettings');
    sub.textContent = t('settingsSubtitle');
    cluster.classList.add('hidden-cluster');
  }
}

function renderDesktopRail() {
  const list = document.getElementById('rail-members-list');
  const sum = document.getElementById('rail-member-summary');
  if (!list) return;
  sum.textContent = t('membersCount', { n: FAMILY_MEMBERS.length });
  list.innerHTML = '';
  FAMILY_MEMBERS.forEach((m) => {
    const li = document.createElement('li');
    const isMe = state.prefs.memberId === m.id;
    const btn = el('button', `rail-member-btn ripple ${isMe ? 'is-me' : ''}`);
    btn.type = 'button';
    const dot = el('span', 'member-dot-avatar');
    applyAvatarToCircle(dot, m);
    const info = el('span', 'rail-member-info');
    info.append(
      el('strong', '', memberName(m)),
      el('small', '', isMe ? t('youSuffix') : memberRole(m))
    );
    btn.append(dot, info);
    btn.addEventListener('click', async () => {
      haptic(8);
      state.prefs.memberId = m.id;
      await savePrefs();
      renderDesktopRail();
      renderChats(false);
      renderMemories();
      renderSettings();
    });
    li.appendChild(btn);
    list.appendChild(li);
  });
}

function toggleOfflineSim() {
  haptic(12);
  state.prefs.offlineSim = !state.prefs.offlineSim;
  savePrefs();
  updateOfflineIndicators();
  updateQueueBanner();
  renderSettings();

  if (!state.isOfflineEffective() && state.outbox.length > 0) {
    showSnackbar(t('backOnlineSending'));
    flushOutbox();
  } else {
    showSnackbar(state.prefs.offlineSim ? t('connectionOffline') : t('connectionOnline'));
  }
}

function updateOfflineIndicators() {
  const isOff = state.isOfflineEffective();
  const hBtn = document.getElementById('header-offline-toggle');
  if (hBtn) {
    setIcon(hBtn, isOff ? 'wifiOff' : 'wifi');
    hBtn.classList.toggle('is-active', isOff);
  }
  const rIcon = document.getElementById('rail-offline-icon');
  const rSub = document.getElementById('rail-offline-sub');
  const rTitle = document.getElementById('rail-offline-title');
  if (rIcon) {
    setIcon(rIcon, isOff ? 'wifiOff' : 'wifi');
    rIcon.classList.toggle('is-warning', isOff);
  }
  if (rTitle) rTitle.textContent = isOff ? t('simulateOffline') : t('tabChats');
  if (rSub) rSub.textContent = isOff ? t('connectionOffline') : t('connectionOnline');
}

/* ============================================================================
   SCREEN 1: CHATS
   ============================================================================ */

function renderChats(autoScroll = false) {
  const container = document.getElementById('chat-messages');
  if (!container) return;
  container.innerHTML = '';

  if (state.messages.length === 0) {
    container.appendChild(el('p', 'empty-state', t('emptyChat')));
    return;
  }

  const sorted = [...state.messages].sort((a, b) => a.timestamp - b.timestamp);
  let lastDayKey = null;

  for (let i = 0; i < sorted.length; i++) {
    const msg = sorted[i];
    const dayKey = formatDayKey(msg.timestamp);
    if (dayKey !== lastDayKey) {
      const sep = el('div', 'date-separator');
      sep.appendChild(el('span', 'date-separator-pill', formatDayLabel(msg.timestamp)));
      container.appendChild(sep);
      lastDayKey = dayKey;
    }

    const prev = i > 0 && formatDayKey(sorted[i - 1].timestamp) === dayKey ? sorted[i - 1] : null;
    const next = i < sorted.length - 1 && formatDayKey(sorted[i + 1].timestamp) === dayKey ? sorted[i + 1] : null;
    const samePrev = prev && prev.senderId === msg.senderId;
    const sameNext = next && next.senderId === msg.senderId;

    let clusterClass = 'cluster-single';
    if (!samePrev && sameNext) clusterClass = 'cluster-start';
    else if (samePrev && sameNext) clusterClass = 'cluster-mid';
    else if (samePrev && !sameNext) clusterClass = 'cluster-end';

    const isMe = msg.senderId === state.prefs.memberId;
    const sender = getMember(msg.senderId);
    const row = el('div', `msg-row ${isMe ? 'is-me' : 'is-other'} ${clusterClass}`);
    row.dataset.msgId = msg.id;

    if (!isMe) {
      const avatarCol = el('div', 'msg-avatar-col');
      if (!sameNext) {
        const av = el('div', 'msg-avatar');
        const photo = memberPhoto(sender);
        if (photo) {
          const img = document.createElement('img');
          img.src = photo;
          img.alt = memberName(sender);
          img.style.cssText = 'width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block;';
          av.appendChild(img);
        } else {
          av.textContent = memberInitials(sender);
          av.style.background = sender.bg;
        }
        avatarCol.appendChild(av);
      }
      row.appendChild(avatarCol);
    }

    const isMediaType = msg.type === 'photos' || msg.type === 'video';
    const bubble = el('div', `msg-bubble ${isMediaType ? 'msg-media-bubble' : ''}`);

    if (!isMe && !samePrev) {
      const senderEl = el('span', 'msg-sender', memberName(sender));
      senderEl.style.color = sender.color;
      bubble.appendChild(senderEl);
    }

    if (msg.type === 'text') {
      const content = state.prefs.lang === 'ar' && msg.textAr ? msg.textAr : msg.text;
      bubble.appendChild(el('p', 'msg-text', content));
    } else if (msg.type === 'photos') {
      const grid = el('div', `photo-grid count-${Math.min(4, msg.media.length)}`);
      msg.media.slice(0, 4).forEach((photo, idx) => {
        const tile = el('button', 'photo-tile ripple');
        tile.type = 'button';
        if (photo.objectUrl) {
          const img = document.createElement('img');
          img.src = photo.objectUrl;
          img.alt = photo.label || t('photoLabel');
          img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;';
          tile.appendChild(img);
        } else {
          tile.appendChild(makeArtLayer(photo.art, photo.seed ?? idx));
        }
        const label = state.prefs.lang === 'ar' && photo.labelAr ? photo.labelAr : photo.label;
        if (label) {
          tile.appendChild(el('span', 'photo-tile-label', label));
        }
        tile.addEventListener('click', async () => {
          haptic(8);
          if (!photo.objectUrl && photo.fileId) {
            try {
              showSnackbar('Loading…');
              photo.objectUrl = await ensureSealed(photo.fileId);
            } catch {
              showSnackbar('Could not open this photo.');
              return;
            }
          }
          openGalleryLightboxFromMessage(msg, idx);
        });
        grid.appendChild(tile);
      });
      bubble.appendChild(grid);
      const caption = state.prefs.lang === 'ar' && msg.captionAr ? msg.captionAr : msg.caption;
      if (caption) bubble.appendChild(el('p', 'msg-media-caption', caption));
    } else if (msg.type === 'video') {
      const parts = msg.parts || [{ title: msg.caption, duration: msg.duration || 12, art: msg.art || 'sunsetSea' }];
      const totalDur = parts.reduce((s, p) => s + p.duration, 0);
      const thumb = el('button', 'video-thumb ripple');
      thumb.type = 'button';
      if (msg.objectUrl) {
        const v = document.createElement('video');
        v.src = msg.objectUrl;
        v.muted = true;
        v.playsInline = true;
        v.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;';
        thumb.appendChild(v);
      } else {
        thumb.appendChild(makeArtLayer(parts[0].art, parts[0].seed || 0));
      }
      if (parts.length > 1) {
        const badge = el('span', 'part-badge');
        badge.innerHTML = `${ICONS.layers} `;
        badge.appendChild(el('span', '', t('partsBadge', { n: parts.length })));
        thumb.appendChild(badge);
      }
      const playCircle = el('span', 'video-play-circle');
      setIcon(playCircle, 'play');
      thumb.appendChild(playCircle);

      const metaBar = el('div', 'video-meta-bar');
      const vCap = state.prefs.lang === 'ar' && msg.captionAr ? msg.captionAr : msg.caption;
      metaBar.append(
        el('span', '', vCap || t('videoLabel')),
        el('span', 'tabular', formatDuration(totalDur))
      );
      thumb.appendChild(metaBar);
      thumb.addEventListener('click', () => {
        haptic(10);
        openVideoLightbox(msg);
      });
      bubble.appendChild(thumb);
    } else if (msg.type === 'voice') {
      bubble.appendChild(buildVoicePlayer(msg));
    } else if (msg.type === 'link') {
      const card = el('button', 'link-card ripple');
      card.type = 'button';
      const banner = el('div', 'link-card-banner');
      banner.style.background = ART_PRESETS[msg.link.art] || ART_PRESETS.coastalBlue;
      banner.appendChild(el('span', '', msg.link.domain || safeDomain(msg.link.url)));
      const iconSpan = el('span', '');
      setIcon(iconSpan, 'link');
      banner.appendChild(iconSpan);

      const body = el('div', 'link-card-body');
      const title = state.prefs.lang === 'ar' && msg.link.titleAr ? msg.link.titleAr : msg.link.title;
      const snippet = state.prefs.lang === 'ar' && msg.link.snippetAr ? msg.link.snippetAr : msg.link.snippet;
      body.append(
        el('div', 'link-card-domain', msg.link.domain || safeDomain(msg.link.url)),
        el('h4', 'link-card-title', title),
        el('p', 'link-card-snippet', snippet || msg.link.url)
      );
      card.append(banner, body);
      card.addEventListener('click', () => {
        haptic(8);
        openLinkPreviewSheet(msg.link);
      });
      bubble.appendChild(card);
    } else if (msg.type === 'file') {
      const f = msg.file || {};
      const ext = (f.ext || getFileExt(f.name)).toLowerCase();
      const card = el('button', 'file-card ripple');
      card.type = 'button';
      const badge = el('span', `file-ext-badge ${fileExtClass(ext)}`, ext.slice(0, 4) || 'FILE');
      const info = el('span', 'file-card-info');
      info.append(
        el('strong', '', f.name || t('fileLabel')),
        el('span', 'file-card-meta tabular', `${ext.toUpperCase() || t('fileLabel')} · ${formatBytes(f.size || 0)}`)
      );
      const dl = el('span', 'file-dl-icon');
      setIcon(dl, 'download');
      card.append(badge, info, dl);
      card.addEventListener('click', () => {
        haptic(8);
        openFilePreviewSheet(msg);
      });
      bubble.appendChild(card);
    }

    // Bubbles show ONLY the time, NO dates!
    const footer = el('div', 'msg-footer');
    footer.appendChild(el('span', 'msg-time', formatTimeOnly(msg.timestamp)));
    if (isMe) {
      const status = el('span', 'msg-status');
      const st = msg.status || 'sent';
      if (st === 'queued') {
        status.classList.add('is-queued');
        setIcon(status, 'clock');
        status.title = t('waitingToSend');
      } else if (st === 'sending') {
        status.classList.add('is-sending');
        setIcon(status, 'spinner');
      } else if (st === 'failed') {
        status.classList.add('is-failed');
        setIcon(status, 'alert');
        status.title = t('uploadFailed');
      } else {
        setIcon(status, 'checks');
      }
      footer.appendChild(status);
    }
    bubble.appendChild(footer);

    row.appendChild(bubble);
    container.appendChild(row);
  }

  if (autoScroll) scrollToBottom(false);
}

function scrollToBottom(smooth = true) {
  const scroller = document.getElementById('chat-scroll');
  if (!scroller) return;
  requestAnimationFrame(() => {
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  });
}

/* Voice Player (shared by Chats & Memories in-place playback!) */
function buildVoicePlayer(item) {
  const wrap = el('div', 'voice-player');
  const isThis = state.activeVoice.id === item.id;
  const isPlaying = isThis && state.activeVoice.playing;
  const progress = isThis ? state.activeVoice.progress : 0;

  const btn = el('button', 'voice-play-btn ripple');
  btn.type = 'button';
  btn.setAttribute('aria-label', isPlaying ? t('pause') : t('play'));
  setIcon(btn, isPlaying ? 'pause' : 'play');

  const track = el('div', 'voice-track');
  const bars = el('div', 'voice-bars');
  const waveform = item.waveform || makeWave(3);
  const barEls = [];
  waveform.forEach((h, i) => {
    const b = el('span', 'voice-bar');
    b.style.height = `${Math.max(20, h)}%`;
    if (i / waveform.length <= progress) b.classList.add('played');
    bars.appendChild(b);
    barEls.push(b);
  });

  const infoRow = el('div', 'voice-info-row');
  const elapsed = el('span', 'tabular', isThis ? formatDuration(progress * item.duration) : formatDuration(item.duration));
  infoRow.append(el('span', '', t('voiceNote')), elapsed);

  bars.addEventListener('click', (e) => {
    const rect = bars.getBoundingClientRect();
    const isRtl = document.documentElement.dir === 'rtl';
    let ratio = (e.clientX - rect.left) / rect.width;
    if (isRtl) ratio = 1 - ratio;
    ratio = Math.max(0, Math.min(1, ratio));
    startVoicePlayback(item, ratio);
  });

  btn.addEventListener('click', () => {
    haptic(8);
    if (isPlaying) pauseVoicePlayback();
    else startVoicePlayback(item, isThis ? state.activeVoice.progress : 0);
  });

  track.append(bars, infoRow);
  wrap.append(btn, track);
  wrap.dataset.voiceId = item.id;
  return wrap;
}

async function startRealVoicePlayback(item, startProgress = 0) {
  stopRealVoiceAudio();
  if (!item.objectUrl && item.fileId) {
    try {
      item.objectUrl = await ensureSealed(item.fileId);
    } catch {
      showSnackbar('Could not open this voice note.');
      return;
    }
  }
  const audio = new Audio(item.objectUrl);
  state.voiceAudio = audio;
  const dur = Math.max(1, item.duration || 1);
  state.activeVoice = {
    id: item.id,
    playing: true,
    progress: startProgress,
    startedAt: performance.now(),
    duration: dur,
    rafId: null
  };
  audio.currentTime = startProgress * dur;
  audio.addEventListener('timeupdate', () => {
    if (!state.activeVoice || state.activeVoice.id !== item.id) return;
    const total = audio.duration && isFinite(audio.duration) ? audio.duration : dur;
    state.activeVoice.duration = total;
    state.activeVoice.progress = total ? audio.currentTime / total : 0;
    syncVoiceUI();
  });
  audio.addEventListener('ended', () => {
    state.activeVoice.playing = false;
    state.activeVoice.progress = 0;
    syncVoiceUI();
  });
  audio.play().catch(() => {
    state.activeVoice.playing = false;
    syncVoiceUI();
  });
  syncVoiceUI();
}

function stopRealVoiceAudio() {
  if (state.voiceAudio) {
    try {
      state.voiceAudio.pause();
    } catch {
      // ignore
    }
    state.voiceAudio = null;
  }
}

function startVoicePlayback(item, startProgress = 0) {
  stopVoicePlaybackLoop();
  if (item.objectUrl) {
    startRealVoicePlayback(item, startProgress);
    return;
  }
  playVoiceChime(440);
  const dur = Math.max(2, item.duration || 12);
  state.activeVoice = {
    id: item.id,
    playing: true,
    progress: startProgress >= 0.99 ? 0 : startProgress,
    startedAt: performance.now() - (startProgress >= 0.99 ? 0 : startProgress) * dur * 1000,
    duration: dur,
    rafId: null
  };

  syncVoiceUI();
  const tick = (now) => {
    if (!state.activeVoice.playing || state.activeVoice.id !== item.id) return;
    const elapsed = (now - state.activeVoice.startedAt) / 1000;
    const pct = Math.min(1, elapsed / state.activeVoice.duration);
    state.activeVoice.progress = pct;
    syncVoiceUI();
    if (pct >= 1) {
      state.activeVoice.playing = false;
      state.activeVoice.progress = 0;
      syncVoiceUI();
      return;
    }
    state.activeVoice.rafId = requestAnimationFrame(tick);
  };
  state.activeVoice.rafId = requestAnimationFrame(tick);
}

function pauseVoicePlayback() {
  state.activeVoice.playing = false;
  stopVoicePlaybackLoop();
  syncVoiceUI();
}

function stopVoicePlaybackLoop() {
  if (state.activeVoice.rafId) {
    cancelAnimationFrame(state.activeVoice.rafId);
    state.activeVoice.rafId = null;
  }
}

function syncVoiceUI() {
  document.querySelectorAll('.voice-player').forEach((wrap) => {
    const id = wrap.dataset.voiceId;
    const isThis = state.activeVoice.id === id;
    const isPlaying = isThis && state.activeVoice.playing;
    const btn = wrap.querySelector('.voice-play-btn');
    if (btn) setIcon(btn, isPlaying ? 'pause' : 'play');
    const bars = wrap.querySelectorAll('.voice-bar');
    bars.forEach((b, i) => {
      b.classList.toggle('played', isThis && (i / bars.length) <= state.activeVoice.progress);
    });
    const timer = wrap.querySelector('.voice-info-row .tabular');
    if (timer && isThis) {
      timer.textContent = formatDuration(state.activeVoice.progress * state.activeVoice.duration);
    }
  });
}

/* ============================================================================
   SENDING, RECORDING, ATTACHMENTS & OFFLINE OUTBOX QUEUE
   ============================================================================ */

async function enqueueAndSend(msg, options = {}) {
  const isOffline = state.isOfflineEffective();
  const outgoing = {
    ...msg,
    id: msg.id || `msg_${Date.now()}_${Math.floor(Math.random() * 9999)}`,
    senderId: state.prefs.memberId,
    timestamp: Date.now(),
    roomId: activeGroupId(),
    status: isOffline ? 'queued' : 'sending',
    simulateFail: Boolean(options.simulateFail || state.simulateNextFail)
  };
  state.simulateNextFail = false;

  // Persist message locally in IndexedDB
  state.messages.push(outgoing);
  await dbPut('messages', outgoing);
  state.gallery = await loadGallery({ messages: state.messages });

  // Always queue in IndexedDB outbox until backend confirms delivery
  const outboxEntry = {
    id: outgoing.id,
    type: outgoing.type,
    label: summarizeOutgoing(outgoing),
    timestamp: outgoing.timestamp,
    progress: 0,
    status: isOffline ? 'queued' : 'sending',
    error: null,
    simulateFail: outgoing.simulateFail
  };
  state.outbox.push(outboxEntry);
  await dbPut('outbox', outboxEntry);

  renderChats(true);
  updateQueueBanner();
  updateTopBar();
  if (state.activeTab === 'memories') renderMemories();

  if (!isOffline) {
    processOutboxItem(outboxEntry);
  }
}

function summarizeOutgoing(msg) {
  if (msg.type === 'text') return msg.text;
  if (msg.type === 'photos') return msg.caption || `${t('photoLabel')} (${msg.media.length})`;
  if (msg.type === 'video') return msg.caption || t('videoLabel');
  if (msg.type === 'voice') return `${t('voiceNote')} (${formatDuration(msg.duration)})`;
  if (msg.type === 'link') return msg.link.title || msg.link.domain;
  if (msg.type === 'file') return msg.file?.name || t('fileLabel');
  return t('textLabel');
}

// Anything queued before large files were split is still one giant blob. Cut it
// into the same pieces a fresh upload would use, in place, so a retry works.
async function rechunkMessageIfNeeded(msg) {
  try {
    if (!msg) return msg;
    if (msg.type === 'video') {
      const parts = Array.isArray(msg.parts) ? msg.parts : [];
      if (parts.length === 1 && parts[0] && parts[0].blob && parts[0].blob.size > MEDIA_CHUNK) {
        msg.parts = splitVideoParts(parts[0].blob);
      }
    } else if (msg.type === 'file') {
      const f = msg.file || {};
      const parts = Array.isArray(msg.parts) ? msg.parts : [];
      if (parts.length <= 1 && f.blob && f.blob.size > MEDIA_CHUNK) {
        msg.parts = splitVideoParts(f.blob);
      }
    }
  } catch {
    // if the blob is gone the send will fail with its own error
  }
  return msg;
}

async function processOutboxItem(entry) {
  if (state.isOfflineEffective()) {
    entry.status = 'queued';
    entry.progress = 0;
    await dbPut('outbox', entry);
    syncMessageStatus(entry.id, 'queued');
    updateQueueBanner();
    refreshQueueSheetIfOpen();
    return;
  }

  const msg = state.messages.find((m) => m.id === entry.id);
  if (!msg) return;

  // A queued upload can be older than the chunker: Retry used to replay the
  // whole file and Telegram refused it every time. Cut it up before sending so
  // an old item can actually go through.
  await rechunkMessageIfNeeded(msg);

  entry.status = 'sending';
  entry.error = null;
  entry.progress = 8;
  await dbPut('outbox', entry);
  syncMessageStatus(entry.id, 'sending');
  updateQueueBanner();
  refreshQueueSheetIfOpen();

  try {
    if (msg.type === 'text' || msg.type === 'link') {
      entry.progress = 42;
      refreshQueueSheetIfOpen();
      const sent = await sendMessage({
        id: msg.id,
        senderId: msg.senderId,
        text: msg.type === 'link' ? (msg.link?.url || '') : msg.text,
        timestamp: msg.timestamp,
        simulateFail: entry.simulateFail,
        ...state.config
      });
      if (sent && sent.remoteId) {
        msg.remoteId = sent.remoteId;
      }
      const mirrored = await mirrorToWorker(sent && sent.mirrors);
      if (mirrored.length) msg.mirrorId = mirrored[0];
      entry.progress = 100;
    } else {
      const mediaSent = await sendMedia(
        {
          id: msg.id,
          type: msg.type,
          message: msg,
          simulateFail: entry.simulateFail,
          ...state.config
        },
        (pct) => {
          entry.progress = pct;
          refreshQueueSheetIfOpen();
        }
      );
      const mirrored = await mirrorToWorker(mediaSent && mediaSent.mirrors);
      if (mirrored.length) msg.mirrorId = mirrored[0];
    }

    // Success — mark message sent and remove from IndexedDB outbox
    msg.status = 'sent';
    delete msg.simulateFail;
    await dbPut('messages', msg);
    state.outbox = state.outbox.filter((o) => o.id !== entry.id);
    await dbDelete('outbox', entry.id);
    syncMessageStatus(entry.id, 'sent');
    updateQueueBanner();
    refreshQueueSheetIfOpen();
  } catch (err) {
    const msgText = (err && err.message) || '';
    // Report the real reason to the worker so a failed send is diagnosable from
    // the server, not only from whatever the phone shows on screen.
    reportToWorker('/client-error', {
      error: msgText,
      code: (err && err.code) || null,
      kind: entry.type,
      chatId: state.config ? state.config.chatId : null,
      hasPersonal: Boolean(state.config && state.config.personalToken),
      hasBot: Boolean(state.config && state.config.botToken)
    });
    if (err && err.code === 'network' && !state.prefs.relayMode) {
      // Telegram is unreachable from this phone. Switch to relaying through the
      // worker and send the same message again, right away.
      state.prefs.relayMode = true;
      await savePrefs();
      showSnackbar(t('relayOn'));
      entry.chatRetry = true;
      try {
        await dbPut('outbox', entry);
        await processOutboxItem(entry);
        return;
      } catch {
        // fall through to the normal failure path
      }
    }
    if (!entry.chatRetry) {
      // Whatever Telegram said, a stale family group id is the usual culprit.
      // Pick the current one up from the worker and try exactly once more.
      entry.chatRetry = true;
      try {
        await ensureChatId(true);
        await dbPut('outbox', entry);
        await processOutboxItem(entry);
        return;
      } catch {
        // fall through to the normal failure path
      }
    }
    entry.status = 'failed';
    entry.error = err.message || t('uploadFailed');
    await dbPut('outbox', entry);
    syncMessageStatus(entry.id, 'failed');
    haptic([24, 30, 24]);
    if (err && (err.code === 'not_approved' || err.code === 'unauthorized')) {
      handleDeviceRevoked();
    } else {
      showSnackbar(entry.error);
    }
    updateQueueBanner();
    refreshQueueSheetIfOpen();
  }
}

async function updateTotalEncryptionRow(sub, btn) {
  let status = null;
  try {
    status = await workerFetch('/crypto/status');
  } catch {
    status = null;
  }
  if (!status) {
    sub.textContent = 'Could not check right now.';
    return;
  }
  state.crypto = { ...(state.crypto || {}), e2e: Boolean(status.e2e) };
  if (status.e2e) {
    sub.textContent = 'On. Telegram only sees ciphertext.';
    if (btn) btn.textContent = 'Turn off';
  } else if (!status.hasPub) {
    sub.textContent = 'Needs diary encryption on first.';
    if (btn) {
      btn.textContent = 'Turn on';
      btn.disabled = true;
    }
  } else {
    sub.textContent = 'Off. Telegram can read messages.';
    if (btn) {
      btn.textContent = 'Turn on';
      btn.disabled = false;
    }
  }
}

async function toggleTotalEncryption(sub, btn) {
  let status = null;
  try {
    status = await workerFetch('/crypto/status');
  } catch {
    showSnackbar(t('joinFailed'));
    return;
  }
  const turningOn = !status.e2e;
  openConfirmSheet(
    turningOn ? 'Total encryption?' : 'Turn total encryption off?',
    turningOn
      ? 'From now on every message is sealed on the phone before it is sent. The family group in Telegram will show scrambled text, and the chat is only readable inside this app. Every phone needs the family key.'
      : 'Messages will go back to plain text in the Telegram group.',
    turningOn ? 'Turn on' : 'Turn off',
    async () => {
      try {
        await workerFetch('/crypto/e2e', { method: 'POST', body: JSON.stringify({ on: turningOn }) });
        state.crypto = { ...(state.crypto || {}), e2e: turningOn };
        showSnackbar(turningOn ? 'Total encryption is on.' : 'Total encryption is off.');
        await updateTotalEncryptionRow(sub, btn);
      } catch {
        showSnackbar('Could not change it. Only the phone that made the key can.');
      }
    },
    false
  );
}

async function updateDiaryEncryptionRow(sub, btn) {
  const mine = await diaryPrivateKey();
  // The key lives on this phone. Say so before asking the network anything, so
  // the row is right even offline.
  if (mine) {
    sub.textContent = 'On. This phone can read the room.';
    if (btn) btn.textContent = 'Share key';
    return;
  }
  let status = null;
  try {
    status = await workerFetch('/crypto/status');
  } catch {
    status = null;
  }
  if (status && status.hasPub && !mine) {
    sub.textContent = 'Encrypted. This phone needs the family key.';
    if (btn) btn.textContent = 'Unlock';
  } else if (status && !status.hasPub) {
    sub.textContent = 'Off. Texts are stored readable on the worker.';
    if (btn) btn.textContent = 'Turn on';
  } else {
    sub.textContent = 'Could not check right now.';
  }
}

// The family key is this phone's own key printed as text, so it can always be
// shown again without the worker or the bot DM: nothing to fetch, nothing to
// remember on a server.
function showFamilyKeySheet() {
  const jwk = state.prefs && state.prefs.diaryKey;
  if (!jwk) {
    showSnackbar('This phone does not have the family key yet.');
    return;
  }
  const code = diaryShareCode(jwk);
  openSheet('Family key', (body) => {
    body.appendChild(
      el(
        'p',
        'setup-subtitle',
        'Anyone with this key can read the room, so share it privately. It is saved on this phone and this phone can show it again any time, even offline.'
      )
    );
    const box = el('div', 'mono');
    box.textContent = code;
    box.style.cssText =
      'max-height:120px;overflow:auto;padding:14px;border-radius:18px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.10);font-size:12px;line-height:1.55;word-break:break-all;user-select:all;-webkit-user-select:all;';
    body.appendChild(box);
    const row = el('div', 'settings-actions-row');
    row.style.justifyContent = 'flex-end';
    row.style.gap = '8px';
    const doneBtn = el('button', 'm3-btn m3-btn-outlined ripple', 'Done');
    doneBtn.type = 'button';
    doneBtn.addEventListener('click', () => {
      haptic(8);
      closeSheet();
    });
    const copyBtn = el('button', 'm3-btn m3-btn-filled ripple', 'Copy code');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', async () => {
      haptic(10);
      let ok = false;
      try {
        await navigator.clipboard.writeText(code);
        ok = true;
      } catch {
        ok = false;
      }
      if (!ok) {
        try {
          const range = document.createRange();
          range.selectNodeContents(box);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        } catch {
          // selection is best effort
        }
      }
      showSnackbar(ok ? 'Family key copied' : 'Selected, copy it from the box');
    });
    row.append(doneBtn, copyBtn);
    body.appendChild(row);
  }, 'family-key');
}

async function runDiaryEncryptionFlow(sub) {
  const mine = await diaryPrivateKey();

  // Already the key holder: show the share code. No worker call, no network, so
  // it still works after the bot DM that carried the code is deleted.
  if (mine) {
    showFamilyKeySheet();
    return;
  }

  let status = null;
  try {
    status = await workerFetch('/crypto/status');
  } catch {
    showSnackbar(t('joinFailed'));
    return;
  }

  // Encrypted room, this phone has no key: ask for the share code.
  if (status.hasPub && !mine) {
    const code = window.prompt('Paste the family key the admin shared with you.');
    if (!code) return;
    try {
      const jwk = diaryKeyFromShareCode(code);
      await crypto.subtle.importKey('jwk', jwk, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']);
      state.prefs.diaryKey = jwk;
      diaryKeyCache = null;
      await savePrefs();
      showSnackbar('Diary unlocked on this phone.');
      await refreshFromWorker();
    } catch {
      showSnackbar('That key did not work. Copy it again, all of it.');
    }
    return;
  }

  if (status.hasPub) {
    showSnackbar('The diary is already encrypted. Unlock it with the family key.');
    return;
  }

  // Fresh setup: this phone becomes the key holder.
  const ok = await new Promise((resolve) => {
    openConfirmSheet(
      'Encrypt the diary?',
      'This phone makes the family key and keeps it. Other phones need the key to read messages, and if it is lost the old texts cannot be recovered. You can share the key afterwards.',
      'Turn on',
      () => resolve(true),
      true
    );
    setTimeout(() => resolve(false), 60000);
  });
  if (!ok) return;
  try {
    const kp = await generateDiaryKeypair();
    await workerFetch('/crypto/pub', {
      method: 'POST',
      body: JSON.stringify({ jwk: { kty: kp.pub.kty, n: kp.pub.n, e: kp.pub.e, alg: kp.pub.alg } })
    });
    state.prefs.diaryKey = kp.priv;
    diaryKeyCache = null;
    await savePrefs();
    const code = diaryShareCode(kp.priv);
    const sent = await sendDiaryCodeToTelegram(code);
    window.prompt(
      sent
        ? 'Encryption is on. Your unlock code was also sent to your Telegram DM with the bot, pin that message.'
        : 'Encryption is on. This is the family key, keep it safe and share it privately:',
      code
    );
    await refreshFromWorker();
  } catch {
    showSnackbar('Could not turn on encryption. Try again.');
  }
}

function activeGroupId() {
  return (state.prefs && state.prefs.activeGroup) || 'main';
}

function activeGroup() {
  const list = state.groups || [];
  return list.find((g) => g.id === activeGroupId()) || list[0] || null;
}

function renderGroupChrome() {
  const title = document.getElementById('top-bar-title');
  const g = activeGroup();
  if (title && g && g.title) title.textContent = g.title;
  const chev = document.getElementById('group-chevron');
  const n = (state.groups || []).length;
  if (chev) chev.classList.toggle('hidden', n < 2);
  const srow = document.getElementById('settings-room-row');
  if (srow) {
    srow.classList.toggle('hidden', n < 2);
    const sub = srow.querySelector('small');
    if (sub && g && g.title) sub.textContent = `${g.title} · ${n} rooms`;
  }
}

// Groups are made in Telegram (a bot cannot create one), then /newgroup in it.
async function openGroupsSheet(choose = false) {
  haptic(8);
  const groups = state.groups || [];
  openSheet(choose ? 'Which room?' : 'Groups', (body) => {
    if (choose) {
      const lead = el('p', 'setup-subtitle', 'This bot is in more than one room. Pick the one you want to read and post in. Each room is separate.');
      body.appendChild(lead);
    }
    const list = el('div', 'settings-list');
    groups.forEach((g) => {
      const row = el('button', `settings-row ripple ${g.id === activeGroupId() ? 'is-selected' : ''}`);
      row.type = 'button';
      const txt = el('div', 'settings-row-text');
      txt.append(el('strong', '', g.title || 'Group'), el('small', '', g.id === activeGroupId() ? 'Current room' : 'Tap to switch'));
      row.appendChild(txt);
      row.addEventListener('click', async () => {
        haptic(10);
        state.prefs.activeGroup = g.id;
        if (g.chatId) state.config = { ...state.config, chatId: String(g.chatId) };
        await savePrefs();
        // Switching rooms drops this phone's copy of the old room entirely.
        await dbClear('messages');
        await dbClear('outbox');
        state.memberPhotos = {};
        if (state.config) await saveConfig(state.config.botToken, state.config.workerUrl, String(g.chatId || ''), state.config.personalToken);
        state.messages = [];
        closeSheet();
        renderGroupChrome();
        await refreshFromWorker();
        renderChats(false);
        showSnackbar(`${g.title || 'Group'} selected`);
      });
      list.appendChild(row);
    });
    body.appendChild(list);
    const help = el(
      'p',
      'setup-subtitle',
      'To add a group: make it in Telegram, add your bots to it, then send /newgroup inside that group. It shows up here.'
    );
    help.style.marginTop = '12px';
    body.appendChild(help);
  });
}

function syncMessageStatus(msgId, status) {
  const msg = state.messages.find((m) => m.id === msgId);
  if (msg) msg.status = status;
  const row = document.querySelector(`.msg-row[data-msg-id="${msgId}"] .msg-status`);
  if (!row) return;
  row.className = 'msg-status';
  if (status === 'queued') {
    row.classList.add('is-queued');
    setIcon(row, 'clock');
  } else if (status === 'sending') {
    row.classList.add('is-sending');
    setIcon(row, 'spinner');
  } else if (status === 'failed') {
    row.classList.add('is-failed');
    setIcon(row, 'alert');
  } else {
    setIcon(row, 'checks');
  }
}

async function flushOutbox() {
  if (state.isFlushing || state.isOfflineEffective()) return;
  state.isFlushing = true;
  const pending = [...state.outbox].filter((o) => o.status === 'queued' || o.status === 'sending');
  for (const item of pending) {
    if (state.isOfflineEffective()) break;
    await processOutboxItem(item);
  }
  state.isFlushing = false;
  if (state.outbox.length === 0 && pending.length > 0) {
    showSnackbar(t('sentSuccess'));
  }
}

async function retryOutboxItem(id) {
  const entry = state.outbox.find((o) => o.id === id);
  if (!entry) return;
  haptic(10);
  entry.simulateFail = false; // clear simulated failure flag on user retry
  await processOutboxItem(entry);
}

async function cancelOutboxItem(id) {
  haptic([14, 24, 14]);
  state.outbox = state.outbox.filter((o) => o.id !== id);
  state.messages = state.messages.filter((m) => m.id !== id);
  await dbDelete('outbox', id);
  await dbDelete('messages', id);
  state.gallery = await loadGallery({ messages: state.messages });
  renderChats(false);
  updateQueueBanner();
  updateTopBar();
  refreshQueueSheetIfOpen();
  if (state.activeTab === 'memories') renderMemories();
}

function updateQueueBanner() {
  const banner = document.getElementById('queue-banner');
  const text = document.getElementById('queue-banner-text');
  const icon = document.getElementById('queue-banner-icon');
  const badge = document.getElementById('nav-queue-badge');
  const railSub = document.getElementById('rail-queue-sub');
  const railIcon = document.getElementById('rail-queue-icon');

  const count = state.outbox.length;
  const isOff = state.isOfflineEffective();
  const isSending = state.outbox.some((o) => o.status === 'sending');

  if (count > 0) {
    badge.textContent = String(count);
    badge.classList.remove('hidden');
    if (railSub) railSub.textContent = t('queuedBanner', { n: count });
    if (railIcon) railIcon.classList.add('is-warning');
  } else {
    badge.classList.add('hidden');
    if (railSub) railSub.textContent = t('outboxEmpty');
    if (railIcon) railIcon.classList.remove('is-warning');
  }

  if (count === 0 && !isOff) {
    banner.classList.add('hidden');
    return;
  }

  banner.classList.remove('hidden');
  if (isOff && count > 0) {
    setIcon(icon, 'wifiOff');
    text.textContent = t('offlineBanner', { n: count });
  } else if (isOff) {
    setIcon(icon, 'wifiOff');
    text.textContent = t('offlineNoQueue');
  } else if (isSending) {
    setIcon(icon, 'spinner');
    text.textContent = t('sendingBanner', { n: count });
  } else {
    setIcon(icon, 'clock');
    text.textContent = t('queuedBanner', { n: count });
  }
}

async function handleSendText() {
  const input = document.getElementById('chat-input');
  const text = input.value.trim();
  if (!text) return;
  haptic(12);
  input.value = '';
  input.style.height = 'auto';
  updateMicSendButton();
  await enqueueAndSend({ type: 'text', text });
}

function handleCameraAction() {
  document.getElementById('camera-picker').click();
}

function getFileExt(name = '') {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : 'file';
}

function fileExtClass(ext = '') {
  const e = ext.toLowerCase();
  if (e === 'pdf') return 'ext-pdf';
  if (['xls', 'xlsx', 'csv'].includes(e)) return 'ext-xls';
  if (['doc', 'docx', 'txt', 'rtf', 'md'].includes(e)) return 'ext-doc';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(e)) return 'ext-zip';
  return 'ext-other';
}

function vf_caption(vf) {
  return (vf && vf.name ? vf.name.replace(/\.[^.]+$/, '') : '') || '';
}

function handlePickedFiles(fileList) {
  if (!fileList || fileList.length === 0) return;
  const files = Array.from(fileList);
  const photoFiles = files.filter((f) => f.type.startsWith('image/'));
  const videoFiles = files.filter((f) => f.type.startsWith('video/'));
  const voiceFiles = files.filter((f) => f.type.startsWith('audio/'));
  const otherFiles = files.filter(
    (f) => !f.type.startsWith('image/') && !f.type.startsWith('video/') && !f.type.startsWith('audio/')
  );

  if (videoFiles.length > 0) {
    const parts = videoFiles.slice(0, 4).flatMap((vf) => splitVideoParts(vf));
    enqueueAndSend({
      type: 'video',
      caption: videoFiles.length === 1 ? vf_caption(videoFiles[0]) : `${videoFiles.length} videos`,
      objectUrl: parts[0].objectUrl,
      parts
    });
  }

  if (photoFiles.length > 0) {
    const media = photoFiles.slice(0, 10).map((f, idx) => ({
      blob: f,
      fileName: f.name,
      objectUrl: URL.createObjectURL(f),
      label: f.name.replace(/\.[^.]+$/, ''),
      art: 'oliveGarden',
      seed: idx
    }));
    enqueueAndSend({
      type: 'photos',
      caption: media.length > 1 ? `${media.length} photos` : '',
      media
    });
  }

  voiceFiles.forEach((af) => {
    enqueueAndSend({
      type: 'voice',
      blob: af,
      duration: 0,
      waveform: makeWave(af.size % 100, 28),
      transcript: af.name
    });
  });

  // Any file that isn't a video, photo, or voice message goes under Files!
  otherFiles.forEach((df) => {
    const pieces = splitVideoParts(df);
    enqueueAndSend({
      type: 'file',
      file: {
        name: df.name,
        ext: getFileExt(df.name),
        size: df.size || 0,
        mime: df.type || 'application/octet-stream',
        blob: pieces[0].blob,
        objectUrl: URL.createObjectURL(df)
      },
      // A file bigger than the Telegram limit goes up in the same pieces a big
      // video does, instead of failing.
      parts: pieces.length > 1 ? pieces : undefined
    });
  });
}

/* Voice Note Recorder */
async function startVoiceRecording() {
  if (state.isRecording) return;
  haptic([12, 16]);
  state.isRecording = true;
  state.recordSeconds = 0;
  state.recordWave = [];
  state.voiceChunks = [];
  state.voiceRecorder = null;

  // Real microphone capture when the browser allows it
  try {
    if (navigator.mediaDevices && typeof MediaRecorder !== 'undefined') {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size) state.voiceChunks.push(e.data);
      };
      rec.start();
      state.voiceRecorder = { rec, stream };
    }
  } catch {
    state.voiceRecorder = null;
  }

  document.getElementById('chat-composer').classList.add('hidden');
  document.getElementById('recording-bar').classList.remove('hidden');

  const waveHost = document.getElementById('rec-live-wave');
  waveHost.innerHTML = '';
  for (let i = 0; i < 18; i++) {
    const bar = el('span', 'rec-wave-bar');
    bar.style.height = `${30 + Math.random() * 65}%`;
    bar.style.animationDelay = `${i * 55}ms`;
    waveHost.appendChild(bar);
  }
  document.getElementById('rec-timer').textContent = '0:00';

  state.recordTimer = setInterval(() => {
    state.recordSeconds += 1;
    state.recordWave.push(Math.round(28 + Math.random() * 70));
    document.getElementById('rec-timer').textContent = formatDuration(state.recordSeconds);
  }, 1000);
}

function stopVoiceCapture() {
  const rec = state.voiceRecorder;
  state.voiceRecorder = null;
  if (!rec) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      rec.rec.onstop = () => {
        rec.stream.getTracks().forEach((track) => track.stop());
        const blob = state.voiceChunks.length
          ? new Blob(state.voiceChunks, { type: state.voiceChunks[0].type || 'audio/webm' })
          : null;
        state.voiceChunks = [];
        resolve(blob);
      };
      rec.rec.stop();
    } catch {
      resolve(null);
    }
  });
}

function cancelVoiceRecording() {
  haptic([16, 20]);
  clearInterval(state.recordTimer);
  stopVoiceCapture();
  state.isRecording = false;
  document.getElementById('recording-bar').classList.add('hidden');
  document.getElementById('chat-composer').classList.remove('hidden');
}

async function sendRecordedVoice() {
  const dur = Math.max(1, state.recordSeconds || 1);
  clearInterval(state.recordTimer);
  state.isRecording = false;
  document.getElementById('recording-bar').classList.add('hidden');
  document.getElementById('chat-composer').classList.remove('hidden');
  haptic(14);
  const blob = await stopVoiceCapture();
  if (!blob) {
    showSnackbar(t('micDenied'));
    return;
  }
  await enqueueAndSend({
    type: 'voice',
    blob,
    duration: dur,
    waveform: makeWave(Date.now() % 100, 28),
    transcript: t('voiceNote'),
    objectUrl: URL.createObjectURL(blob)
  });
}

/* ============================================================================
   BOTTOM SHEETS (Queue with Swipe-to-Cancel, Attach, Link Preview, Confirm)
   ============================================================================ */

let currentSheetKind = null;

function openSheet(title, buildFn, kind = null) {
  currentSheetKind = kind;
  document.getElementById('sheet-title').textContent = title;
  const body = document.getElementById('sheet-body');
  body.innerHTML = '';
  buildFn(body);
  const overlay = document.getElementById('sheet-overlay');
  overlay.classList.remove('hidden');
  overlay.setAttribute('aria-hidden', 'false');
}

function closeSheet() {
  currentSheetKind = null;
  const overlay = document.getElementById('sheet-overlay');
  overlay.classList.add('hidden');
  overlay.setAttribute('aria-hidden', 'true');
}

function refreshQueueSheetIfOpen() {
  if (currentSheetKind === 'queue') {
    const body = document.getElementById('sheet-body');
    if (body) renderQueueSheetBody(body);
  }
}

function openQueueSheet() {
  openSheet(t('outboxTitle'), renderQueueSheetBody, 'queue');
}

function renderQueueSheetBody(body) {
  body.innerHTML = '';
  if (state.outbox.length === 0) {
    body.appendChild(el('p', 'empty-state', t('outboxEmpty')));
    return;
  }

  state.outbox.forEach((entry) => {
    const wrap = el('div', 'queue-item-wrap');
    const bg = el('div', 'queue-swipe-bg');
    const trash = el('span', '');
    setIcon(trash, 'trash');
    bg.append(trash, el('span', '', t('cancel')));
    wrap.appendChild(bg);

    const card = el('div', 'queue-item');
    const top = el('div', 'queue-item-top');
    const iconBox = el('span', 'queue-item-icon');
    setIcon(
      iconBox,
      entry.type === 'photos' ? 'image' : entry.type === 'video' ? 'video' : entry.type === 'voice' ? 'mic' : entry.type === 'link' ? 'link' : entry.type === 'file' ? 'file' : 'chat'
    );

    const meta = el('div', 'queue-item-meta');
    meta.appendChild(el('strong', '', entry.label));
    const statusText = el('small', '');
    if (entry.status === 'failed') {
      statusText.classList.add('is-failed');
      const why = String(entry.error || '').replace(/^sendMessage:\s*/i, '').trim();
      statusText.textContent = why ? why.slice(0, 120) : t('uploadFailed');
      if (why) statusText.title = why;
    } else if (entry.status === 'sending') {
      statusText.textContent = t('uploadingPct', { p: entry.progress });
    } else {
      statusText.textContent = t('waitingToSend');
    }
    meta.appendChild(statusText);
    top.append(iconBox, meta);
    card.appendChild(top);

    // Individual progress bar per queued item
    const track = el('div', 'queue-progress-track');
    const fill = el('div', `queue-progress-fill ${entry.status === 'failed' ? 'is-failed' : ''}`);
    fill.style.width = `${entry.status === 'queued' ? 12 : Math.max(8, entry.progress)}%`;
    track.appendChild(fill);
    card.appendChild(track);

    const actions = el('div', 'queue-actions');
    if (entry.status === 'failed') {
      const retryBtn = el('button', 'm3-btn m3-btn-filled ripple', t('retry'));
      retryBtn.type = 'button';
      retryBtn.style.minHeight = '36px';
      retryBtn.style.padding = '0 14px';
      retryBtn.addEventListener('click', () => retryOutboxItem(entry.id));
      actions.appendChild(retryBtn);
    }
    const removeBtn = el('button', 'm3-btn m3-btn-outlined ripple', t('remove'));
    removeBtn.type = 'button';
    removeBtn.style.minHeight = '36px';
    removeBtn.style.padding = '0 14px';
    removeBtn.addEventListener('click', () => cancelOutboxItem(entry.id));
    actions.appendChild(removeBtn);
    card.appendChild(actions);

    // True touch/pointer Swipe-to-Cancel gesture
    attachSwipeToCancel(card, () => cancelOutboxItem(entry.id));

    wrap.appendChild(card);
    body.appendChild(wrap);
  });

  body.appendChild(el('p', 'queue-hint', t('outboxSwipeHint')));
}

function attachSwipeToCancel(card, onCancel) {
  let startX = 0;
  let currentX = 0;
  let dragging = false;

  card.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    startX = e.clientX;
    currentX = 0;
    dragging = true;
    card.classList.add('dragging');
    card.setPointerCapture(e.pointerId);
  });

  card.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const isRtl = document.documentElement.dir === 'rtl';
    let dx = e.clientX - startX;
    if (!isRtl && dx > 0) dx = 0;
    if (isRtl && dx < 0) dx = 0;
    currentX = dx;
    card.style.transform = `translate3d(${dx}px, 0, 0)`;
  });

  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    card.classList.remove('dragging');
    if (Math.abs(currentX) > 105) {
      const dir = document.documentElement.dir === 'rtl' ? 1 : -1;
      card.style.transform = `translate3d(${dir * 115}%, 0, 0)`;
      setTimeout(onCancel, 180);
    } else {
      card.style.transform = 'translate3d(0, 0, 0)';
    }
  };

  card.addEventListener('pointerup', endDrag);
  card.addEventListener('pointercancel', endDrag);
}

function openAttachSheet() {
  openSheet(t('attachTitle'), (body) => {
    const grid = el('div', 'attach-grid');

    const pick = (accept, multiple) => {
      const input = document.getElementById('file-picker');
      input.accept = accept;
      input.multiple = Boolean(multiple);
      input.click();
    };

    const options = [
      {
        icon: 'image', title: t('attachPhotos'), sub: t('attachPhotosSub'),
        action: () => {
          closeSheet();
          pick('image/*', true);
        }
      },
      {
        icon: 'video', title: t('attachVideo'), sub: t('attachVideoSub'),
        action: () => {
          closeSheet();
          pick('video/*', true);
        }
      },
      {
        icon: 'camera', title: t('attachCamera'), sub: t('attachCameraSub'),
        action: () => {
          closeSheet();
          document.getElementById('camera-picker').click();
        }
      },
      {
        icon: 'link', title: t('attachLink'), sub: t('attachLinkSub'),
        action: () => {
          openLinkComposerSheet();
        }
      },
      {
        icon: 'file', title: t('attachDevice'), sub: t('attachDeviceSub'),
        action: () => {
          closeSheet();
          pick('*/*', true);
        }
      }
    ];

    options.forEach((opt) => {
      const tile = el('button', 'attach-tile ripple');
      tile.type = 'button';
      const iconSpan = el('span', 'attach-tile-icon');
      setIcon(iconSpan, opt.icon);
      tile.append(iconSpan, el('strong', '', opt.title), el('small', '', opt.sub));
      tile.addEventListener('click', () => {
        haptic(8);
        opt.action();
      });
      grid.appendChild(tile);
    });

    body.appendChild(grid);
  }, 'attach');
}

function openLinkComposerSheet() {
  openSheet(t('sendLinkTitle'), (body) => {
    const urlField = el('div', 'm3-field');
    urlField.appendChild(el('label', 'm3-field-label', t('linkUrlLabel')));
    const urlWrap = el('div', 'm3-input-wrap');
    const urlInput = el('input', 'm3-input mono');
    urlInput.type = 'url';
    urlInput.placeholder = 'https://';
    urlWrap.appendChild(urlInput);
    urlField.appendChild(urlWrap);

    const titleField = el('div', 'm3-field');
    titleField.appendChild(el('label', 'm3-field-label', t('linkTitleLabel')));
    const titleWrap = el('div', 'm3-input-wrap');
    const titleInput = el('input', 'm3-input');
    titleInput.style.direction = 'inherit';
    titleInput.placeholder = t('linkTitlePlaceholder');
    titleWrap.appendChild(titleInput);
    titleField.appendChild(titleWrap);

    const sendBtn = el('button', 'm3-btn m3-btn-filled ripple', t('sendBtn'));
    sendBtn.type = 'button';
    sendBtn.addEventListener('click', () => {
      const url = urlInput.value.trim();
      const title = titleInput.value.trim() || safeDomain(url);
      closeSheet();
      enqueueAndSend({
        type: 'link',
        link: {
          url,
          title,
          snippet: url,
          domain: safeDomain(url),
          art: 'coastalBlue'
        }
      });
    });
    body.append(urlField, titleField, sendBtn);
  }, 'link-compose');
}

function openLinkPreviewSheet(link) {
  openSheet(t('openPreview'), (body) => {
    const banner = el('div', 'link-card-banner');
    banner.style.height = '112px';
    banner.style.borderRadius = '18px';
    banner.style.background = ART_PRESETS[link.art] || ART_PRESETS.coastalBlue;
    banner.appendChild(el('strong', '', link.domain || safeDomain(link.url)));
    const ic = el('span', '');
    setIcon(ic, 'link');
    banner.appendChild(ic);

    const title = state.prefs.lang === 'ar' && link.titleAr ? link.titleAr : link.title;
    const snippet = state.prefs.lang === 'ar' && link.snippetAr ? link.snippetAr : link.snippet;
    body.append(
      banner,
      el('h3', 'memory-day-title', title),
      el('p', 'm3-field-hint', snippet || ''),
      el('p', 'mono m3-field-hint', link.url),
      el('p', 'm3-field-hint', t('openExternalNote'))
    );

    const copyBtn = el('button', 'm3-btn m3-btn-filled ripple', t('copyLink'));
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', async () => {
      haptic(8);
      try {
        await navigator.clipboard.writeText(link.url);
      } catch {
        // fallback ignored
      }
      showSnackbar(t('linkCopied'));
      closeSheet();
    });
    body.appendChild(copyBtn);
  }, 'link-preview');
}

function openConfirmSheet(title, bodyText, confirmLabel, onConfirm, isDanger = false) {
  openSheet(title, (body) => {
    body.appendChild(el('p', 'setup-subtitle', bodyText));
    const row = el('div', 'settings-actions-row');
    row.style.justifyContent = 'flex-end';
    const cancelBtn = el('button', 'm3-btn m3-btn-outlined ripple', t('cancel'));
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', closeSheet);
    const okBtn = el('button', `m3-btn ${isDanger ? 'm3-btn-danger' : 'm3-btn-filled'} ripple`, confirmLabel);
    okBtn.type = 'button';
    okBtn.addEventListener('click', () => {
      closeSheet();
      onConfirm();
    });
    row.append(cancelBtn, okBtn);
    body.appendChild(row);
  }, 'confirm');
}

/* ============================================================================
   SCREEN 2: MEMORIES (Grouped by Day, Filter Chips, Exact Timestamps, Chained Videos)
   ============================================================================ */

function renderMemoriesFilters() {
  const host = document.getElementById('memories-filters');
  if (!host) return;
  host.innerHTML = '';
  const filters = [
    { id: 'all', label: t('filterAll') },
    { id: 'photo', label: t('filterPhotos') },
    { id: 'video', label: t('filterVideos') },
    { id: 'link', label: t('filterLinks') },
    { id: 'voice', label: t('filterVoice') },
    { id: 'file', label: t('filterFiles') },
    { id: 'text', label: t('filterTexts') }
  ];
  filters.forEach((f) => {
    const chip = el('button', `filter-chip ripple ${state.memoryFilter === f.id ? 'active' : ''}`, f.label);
    chip.type = 'button';
    chip.setAttribute('role', 'tab');
    chip.setAttribute('aria-selected', String(state.memoryFilter === f.id));
    chip.addEventListener('click', () => {
      haptic(8);
      state.memoryFilter = f.id;
      renderMemoriesFilters();
      renderMemories();
    });
    host.appendChild(chip);
  });
}

function renderMemories() {
  const container = document.getElementById('memories-content');
  if (!container) return;
  container.innerHTML = '';

  const filtered = state.memoryFilter === 'all'
    ? state.gallery
    : state.gallery.filter((it) => it.type === state.memoryFilter);

  if (filtered.length === 0) {
    container.appendChild(el('p', 'empty-state', t('emptyMemories')));
    return;
  }

  // Group by date section
  const groups = new Map();
  filtered.forEach((item) => {
    const k = formatDayKey(item.timestamp);
    if (!groups.has(k)) groups.set(k, { ts: item.timestamp, items: [] });
    groups.get(k).items.push(item);
  });

  for (const group of groups.values()) {
    const section = el('section', 'memory-day-section');
    const header = el('div', 'memory-day-header');
    header.append(
      el('h3', 'memory-day-title', formatDayLabel(group.ts)),
      el('span', 'memory-day-count tabular', t('itemsCount', { n: group.items.length }))
    );
    section.appendChild(header);

    const mediaItems = group.items.filter((i) => i.type === 'photo' || i.type === 'video');
    const fileItems = group.items.filter((i) => i.type === 'file');
    const linkItems = group.items.filter((i) => i.type === 'link');
    const voiceItems = group.items.filter((i) => i.type === 'voice');
    const textItems = group.items.filter((i) => i.type === 'text');

    if (mediaItems.length > 0) {
      const grid = el('div', 'memory-media-grid');
      mediaItems.forEach((item) => {
        const card = el('button', 'memory-thumb-card ripple');
        card.type = 'button';
        if (item.type === 'photo') {
          if (item.objectUrl) {
            const img = document.createElement('img');
            img.src = item.objectUrl;
            img.alt = item.caption || t('photoLabel');
            img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;';
            card.appendChild(img);
          } else {
            card.appendChild(makeArtLayer(item.art, item.siblingIndex || 0));
          }
          card.addEventListener('click', () => {
            haptic(8);
            openMemoryPhotoLightbox(item);
          });
        } else {
          const firstPart = item.parts[0];
          card.appendChild(makeArtLayer(firstPart.art, firstPart.seed || 0));
          if (item.parts.length > 1) {
            const badge = el('span', 'part-badge');
            badge.innerHTML = `${ICONS.layers} `;
            badge.appendChild(el('span', '', t('partsBadge', { n: item.parts.length })));
            card.appendChild(badge);
          }
          const dur = el('span', 'memory-duration', formatDuration(item.totalDuration));
          card.appendChild(dur);
          const play = el('span', 'memory-video-play');
          setIcon(play, 'play');
          card.appendChild(play);
          card.addEventListener('click', () => {
            haptic(10);
            openVideoLightbox(item);
          });
        }

        const scrim = el('div', 'memory-thumb-scrim');
        const cap = state.prefs.lang === 'ar' && item.captionAr ? item.captionAr : item.caption;
        scrim.append(
          el('span', 'memory-thumb-caption', cap || (item.type === 'video' ? t('videoLabel') : t('photoLabel'))),
          el('span', 'memory-exact-ts', formatExactDateTime(item.timestamp))
        );
        card.appendChild(scrim);
        grid.appendChild(card);
      });
      section.appendChild(grid);
    }

    if (linkItems.length > 0) {
      const list = el('div', 'memory-list-stack links-grid');
      linkItems.forEach((item) => {
        const card = el('button', 'memory-link-card ripple');
        card.type = 'button';
        const swatch = el('div', 'memory-link-swatch');
        swatch.style.background = ART_PRESETS[item.link.art] || ART_PRESETS.coastalBlue;
        setIcon(swatch, 'link');

        const info = el('div', 'memory-link-info');
        const title = state.prefs.lang === 'ar' && item.link.titleAr ? item.link.titleAr : item.link.title;
        info.append(
          el('strong', '', title),
          el('span', 'memory-link-meta', item.link.domain || safeDomain(item.link.url)),
          el('span', 'item-timestamp', `${memberName(getMember(item.senderId))} · ${formatExactDateTime(item.timestamp)}`)
        );
        card.append(swatch, info);
        card.addEventListener('click', () => {
          haptic(8);
          openLinkPreviewSheet(item.link);
        });
        list.appendChild(card);
      });
      section.appendChild(list);
    }

    if (voiceItems.length > 0) {
      const list = el('div', 'memory-list-stack');
      voiceItems.forEach((item) => {
        const card = el('div', 'memory-voice-card');
        const sender = getMember(item.senderId);
        const top = el('div', 'memory-voice-top');
        const sName = el('strong', '', memberName(sender));
        sName.style.color = sender.color;
        top.append(sName, el('span', 'tabular', formatExactDateTime(item.timestamp)));
        card.append(top, buildVoicePlayer(item));
        list.appendChild(card);
      });
      section.appendChild(list);
    }

    if (fileItems.length > 0) {
      const list = el('div', 'memory-list-stack links-grid');
      fileItems.forEach((item) => {
        const f = item.file || {};
        const ext = (f.ext || getFileExt(f.name)).toLowerCase();
        const card = el('button', 'memory-file-card ripple');
        card.type = 'button';
        const badge = el('span', `file-ext-badge ${fileExtClass(ext)}`, ext.slice(0, 4) || 'FILE');
        const info = el('div', 'file-card-info');
        info.append(
          el('strong', '', f.name || t('fileLabel')),
          el('span', 'file-card-meta tabular', `${ext.toUpperCase() || t('fileLabel')} · ${formatBytes(f.size || 0)}`),
          el('span', 'item-timestamp', `${memberName(getMember(item.senderId))} · ${formatExactDateTime(item.timestamp)}`)
        );
        const dl = el('span', 'file-dl-icon');
        setIcon(dl, 'download');
        card.append(badge, info, dl);
        card.addEventListener('click', () => {
          haptic(8);
          openFilePreviewSheet(item);
        });
        list.appendChild(card);
      });
      section.appendChild(list);
    }

    if (textItems.length > 0) {
      const list = el('div', 'memory-list-stack');
      textItems.forEach((item) => {
        const card = el('div', 'memory-text-card');
        const sender = getMember(item.senderId);
        const top = el('div', 'memory-text-top');
        const sName = el('strong', '', memberName(sender));
        sName.style.color = sender.color;
        top.append(sName, el('span', 'tabular', formatExactDateTime(item.timestamp)));
        const txt = state.prefs.lang === 'ar' && item.textAr ? item.textAr : item.text;
        card.append(top, el('p', 'memory-text-body', txt));
        list.appendChild(card);
      });
      section.appendChild(list);
    }

    container.appendChild(section);
  }
}

// iOS standalone refuses to render a blob inside an iframe, so a document is
// opened the way the phone understands: a temporary link to the decrypted bytes
// that the browser's own viewer handles, valid only for this tap.
function openTemporaryFileLink(url, name) {
  if (!url) return false;
  try {
    const win = window.open(url, '_blank');
    if (win) return true;
  } catch {
    // fall through to the anchor
  }
  try {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.download = name || 'file';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return true;
  } catch {
    return false;
  }
}

function openFilePreviewSheet(item) {
  const f = item.file || {};
  const ext = (f.ext || getFileExt(f.name)).toLowerCase();
  const sender = getMember(item.senderId);
  openSheet(t('filePreviewTitle'), (body) => {
    const headerRow = el('div', 'memory-file-card');
    headerRow.style.cursor = 'default';
    const badge = el('span', `file-ext-badge ${fileExtClass(ext)}`, ext.slice(0, 4) || 'FILE');
    const info = el('div', 'file-card-info');
    info.append(
      el('strong', '', f.name || t('fileLabel')),
      el('span', 'file-card-meta tabular', `${ext.toUpperCase() || t('fileLabel')} · ${formatBytes(f.size || 0)}`),
      el('span', 'item-timestamp', `${memberName(sender)} · ${formatExactDateTime(item.timestamp)}`)
    );
    headerRow.append(badge, info);
    body.appendChild(headerRow);

    // Preview the document itself, not just its name. PDFs and images render in
    // the sheet; anything else falls back to the download button below. The
    // bytes load on open, never before.
    const canPreview = ext === 'pdf' || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'txt'].includes(ext) ||
      String(f.mime || '').startsWith('image/');
    if (canPreview && !(f.parts && f.parts.length > 1)) {
      const frame = el('div', 'doc-preview');
      frame.style.cssText =
        'margin:10px 0 14px;border-radius:16px;overflow:hidden;background:rgba(255,255,255,0.04);min-height:180px;display:flex;align-items:center;justify-content:center;';
      frame.appendChild(el('span', 'm3-field-hint', 'Loading preview…'));
      body.appendChild(frame);
      (async () => {
        try {
          let url = f.objectUrl;
          if (!url && f.fileId) url = await ensureSealed(f.fileId);
          if (!url) throw new Error('no decrypted copy for this file');
          f.objectUrl = url;
          frame.innerHTML = '';
          if (ext === 'pdf' || String(f.mime || '') === 'application/pdf') {
            frame.style.minHeight = '0';
            const openBtn = el('button', 'm3-btn m3-btn-filled ripple', 'Open preview');
            openBtn.type = 'button';
            openBtn.style.margin = '4px 0';
            openBtn.addEventListener('click', () => {
              haptic(8);
              if (!openTemporaryFileLink(url, f.name || 'file.pdf')) {
                showSnackbar('Could not open the preview. Try download.');
              }
            });
            frame.appendChild(openBtn);
          } else if (String(f.mime || '').startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) {
            const img = document.createElement('img');
            img.src = url;
            img.alt = f.name || 'image';
            img.style.cssText = 'max-width:100%;max-height:60vh;display:block;';
            frame.appendChild(img);
          } else {
            const pre = document.createElement('pre');
            pre.style.cssText = 'max-height:50vh;overflow:auto;white-space:pre-wrap;font-size:12px;padding:12px;margin:0;';
            pre.textContent = await (await fetch(url)).text();
            frame.appendChild(pre);
          }
        } catch (err) {
          // Report the real reason so a failed preview is diagnosable instead of
          // just "didn't work".
          reportToWorker('/client-error', {
            code: 'preview_error',
            error: `${(err && err.name) || 'Error'}: ${(err && err.message) || ''} ext=${ext} sealed=${Boolean(f.sealed)} hasId=${Boolean(f.fileId)}`
          }).catch(() => {});
          frame.innerHTML = '';
          frame.appendChild(el('span', 'm3-field-hint', 'Preview not available. Use download.'));
        }
      })();
    }

    const note = state.prefs.lang === 'ar' && f.noteAr ? f.noteAr : f.note;
    if (note) body.appendChild(el('p', 'm3-field-hint', note));
    if (!f.objectUrl) body.appendChild(el('p', 'm3-field-hint', t('fileMockNote')));

    if (f.objectUrl || (f.parts && f.parts.length)) {
      // A file that went up in pieces comes back down as one file: fetch every
      // piece in order, join them, and save under the original name.
      const dlBtn = el('a', 'm3-btn m3-btn-filled ripple', t('downloadFile'));
      dlBtn.style.textDecoration = 'none';
      if (f.parts && f.parts.length > 1) {
        dlBtn.href = '#';
        dlBtn.textContent = `${t('downloadFile')} (${f.parts.length} parts)`;
        dlBtn.addEventListener('click', async (ev) => {
          ev.preventDefault();
          haptic(10);
          dlBtn.textContent = 'Joining parts…';
          try {
            const blobs = [];
            for (const part of f.parts) {
              let partUrl = part.objectUrl;
              if (!partUrl && part.fileId) partUrl = await ensureSealed(part.fileId);
              if (!partUrl) throw new Error('part');
              const res = await fetch(partUrl);
              if (!res.ok) throw new Error('part');
              blobs.push(await res.blob());
            }
            const whole = new Blob(blobs, { type: f.mime || 'application/octet-stream' });
            const url = URL.createObjectURL(whole);
            const a = document.createElement('a');
            a.href = url;
            a.download = f.name || 'file';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            dlBtn.textContent = t('downloadFile');
            showSnackbar(t('fileReadyToast'));
          } catch {
            dlBtn.textContent = t('downloadFile');
            showSnackbar('Could not join the parts. Check the connection.');
          }
        });
      } else {
        if (f.objectUrl) {
          dlBtn.href = f.objectUrl;
        } else {
          dlBtn.href = '#';
        }
        dlBtn.download = f.name || 'file';
        dlBtn.addEventListener('click', async (ev) => {
          haptic(10);
          if (!f.objectUrl && f.fileId) {
            ev.preventDefault();
            dlBtn.textContent = 'Opening…';
            try {
              f.objectUrl = await ensureSealed(f.fileId);
              dlBtn.href = f.objectUrl || '#';
              dlBtn.textContent = t('downloadFile');
              dlBtn.click();
            } catch {
              dlBtn.textContent = t('downloadFile');
              showSnackbar('Could not open this file.');
            }
            return;
          }
          showSnackbar(t('fileReadyToast'));
        });
      }
      body.appendChild(dlBtn);
    } else {
      const closeBtn = el('button', 'm3-btn m3-btn-tonal ripple', t('cancel'));
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', closeSheet);
      body.appendChild(closeBtn);
    }
  }, 'file-preview');
}

/* ============================================================================
   FULLSCREEN LIGHTBOX & CONTINUOUS CHAINED MULTI-PART VIDEO PLAYER
   ============================================================================ */

function openGalleryLightboxFromMessage(msg, startIndex = 0) {
  const photos = msg.media.map((p, i) => ({
    id: `${msg.id}_p${i}`,
    senderId: msg.senderId,
    timestamp: msg.timestamp,
    caption: p.label || msg.caption || '',
    captionAr: p.labelAr || msg.captionAr || '',
    art: p.art,
    objectUrl: p.objectUrl || null,
    seed: p.seed ?? i
  }));
  state.lightboxState = { mode: 'gallery', items: photos, index: startIndex };
  renderLightbox();
  document.getElementById('lightbox').classList.remove('hidden');
}

function openMemoryPhotoLightbox(clickedItem) {
  const allPhotos = state.gallery.filter((i) => i.type === 'photo');
  const idx = Math.max(0, allPhotos.findIndex((p) => p.id === clickedItem.id));
  state.lightboxState = { mode: 'gallery', items: allPhotos, index: idx };
  renderLightbox();
  document.getElementById('lightbox').classList.remove('hidden');
}

function navigateLightbox(delta) {
  if (!state.lightboxState || state.lightboxState.mode !== 'gallery') return;
  const len = state.lightboxState.items.length;
  state.lightboxState.index = (state.lightboxState.index + delta + len) % len;
  haptic(6);
  renderLightbox();
}

async function openVideoLightbox(item) {
  stopChainedVideo();
  const parts = item.parts || [{ title: item.caption || t('videoLabel'), duration: 12, art: 'sunsetSea', seed: 0 }];
  // Sealed media is fetched and decrypted here, on the tap, never on load.
  if (!item.objectUrl && (item.sealed || parts.some((p) => p && p.fileId && !p.objectUrl))) {
    showSnackbar('Loading…');
    try {
      const ids = parts.map((p) => p && p.fileId).filter(Boolean);
      if (ids.length > 1) {
        const blobs = [];
        for (const id of ids) {
          const url = await ensureSealed(id);
          if (!url) throw new Error('part');
          const r = await fetch(url);
          blobs.push(await r.blob());
        }
        const whole = new Blob(blobs, { type: 'video/mp4' });
        item.objectUrl = URL.createObjectURL(whole);
        item.parts = [{ title: t('videoLabel'), duration: 0, objectUrl: item.objectUrl }];
      } else if (ids.length === 1) {
        const url = await ensureSealed(ids[0]);
        if (url) {
          item.objectUrl = url;
          item.parts = [{ ...parts[0], objectUrl: url }];
        }
      }
    } catch {
      showSnackbar('Could not open this video. Check the connection.');
      return;
    }
  }
  state.lightboxState = {
    mode: 'video',
    item,
    parts,
    partIndex: 0,
    partElapsed: 0,
    playing: true,
    rafId: null,
    lastTick: performance.now()
  };
  renderLightbox();
  document.getElementById('lightbox').classList.remove('hidden');
  if (!item.objectUrl) startChainedVideoLoop();
}

function startChainedVideoLoop() {
  const lb = state.lightboxState;
  if (!lb || lb.mode !== 'video') return;
  lb.lastTick = performance.now();

  const step = (now) => {
    if (!state.lightboxState || state.lightboxState.mode !== 'video' || !state.lightboxState.playing) return;
    const dt = (now - state.lightboxState.lastTick) / 1000;
    state.lightboxState.lastTick = now;
    state.lightboxState.partElapsed += dt;

    const currentPart = state.lightboxState.parts[state.lightboxState.partIndex];
    if (state.lightboxState.partElapsed >= currentPart.duration) {
      if (state.lightboxState.partIndex < state.lightboxState.parts.length - 1) {
        // Seamlessly chain straight into the next part!
        state.lightboxState.partIndex += 1;
        state.lightboxState.partElapsed = 0;
        renderLightbox();
      } else {
        // Finished final part
        state.lightboxState.partElapsed = currentPart.duration;
        state.lightboxState.playing = false;
        syncVideoProgressUI();
        return;
      }
    } else {
      syncVideoProgressUI();
    }
    state.lightboxState.rafId = requestAnimationFrame(step);
  };
  lb.rafId = requestAnimationFrame(step);
}

function stopChainedVideo() {
  if (state.lightboxState && state.lightboxState.rafId) {
    cancelAnimationFrame(state.lightboxState.rafId);
    state.lightboxState.rafId = null;
  }
}

function syncVideoProgressUI() {
  const lb = state.lightboxState;
  if (!lb || lb.mode !== 'video') return;
  const fills = document.querySelectorAll('.chain-seg-fill');
  fills.forEach((fill, idx) => {
    if (idx < lb.partIndex) fill.style.width = '100%';
    else if (idx === lb.partIndex) {
      const pct = Math.min(100, (lb.partElapsed / Math.max(1, lb.parts[idx].duration)) * 100);
      fill.style.width = `${pct}%`;
    } else {
      fill.style.width = '0%';
    }
  });
  const timer = document.getElementById('chain-time-readout');
  if (timer) {
    const curDur = lb.parts[lb.partIndex].duration;
    timer.textContent = `${formatDuration(lb.partElapsed)} / ${formatDuration(curDur)}`;
  }
  const toggleBtn = document.getElementById('chain-play-toggle');
  if (toggleBtn) setIcon(toggleBtn, lb.playing ? 'pause' : 'play');
}

function renderLightbox() {
  const lb = state.lightboxState;
  if (!lb) return;
  const stage = document.getElementById('lightbox-stage');
  const bottom = document.getElementById('lightbox-bottom');
  stage.innerHTML = '';
  bottom.innerHTML = '';

  if (lb.mode === 'gallery') {
    const item = lb.items[lb.index];
    const sender = getMember(item.senderId);
    document.getElementById('lightbox-sender').textContent = memberName(sender);
    document.getElementById('lightbox-timestamp').textContent = formatExactDateTime(item.timestamp);

    if (item.objectUrl) {
      const img = document.createElement('img');
      img.className = 'lightbox-real-media';
      img.src = item.objectUrl;
      img.alt = item.caption || t('photoLabel');
      stage.appendChild(img);
    } else {
      const art = el('div', 'lightbox-art');
      art.appendChild(makeArtLayer(item.art, item.seed ?? item.siblingIndex ?? 0));
      stage.appendChild(art);
    }

    if (lb.items.length > 1) {
      const prev = el('button', 'lightbox-nav-btn prev ripple');
      setIcon(prev, state.prefs.lang === 'ar' ? 'chevronRight' : 'chevronLeft');
      prev.addEventListener('click', () => navigateLightbox(-1));

      const next = el('button', 'lightbox-nav-btn next ripple');
      setIcon(next, state.prefs.lang === 'ar' ? 'chevronLeft' : 'chevronRight');
      next.addEventListener('click', () => navigateLightbox(1));

      stage.append(prev, next);
    }

    const cap = state.prefs.lang === 'ar' && item.captionAr ? item.captionAr : item.caption;
    bottom.appendChild(el('p', 'lightbox-caption', cap || ''));
  } else {
    const item = lb.item;
    const part = lb.parts[lb.partIndex];
    const sender = getMember(item.senderId);
    document.getElementById('lightbox-sender').textContent = memberName(sender);
    document.getElementById('lightbox-timestamp').textContent = formatExactDateTime(item.timestamp);

    // A chunked video is a list of pieces: play the current one and move to the
    // next when it ends, instead of pointing the player at a single URL.
    const partUrl = (part && part.objectUrl) || item.objectUrl || null;
    if (partUrl) {
      const v = document.createElement('video');
      v.className = 'lightbox-real-media';
      v.src = partUrl;
      v.controls = true;
      v.autoplay = true;
      v.playsInline = true;
      v.addEventListener('ended', () => {
        const lb2 = state.lightboxState;
        if (!lb2 || lb2.mode !== 'video') return;
        if (lb2.partIndex < lb2.parts.length - 1) {
          lb2.partIndex += 1;
          lb2.partElapsed = 0;
          renderLightbox();
        } else {
          lb2.playing = false;
        }
      });
      v.addEventListener('error', () => {
        const code = v.error ? v.error.code : 'unknown';
        reportToWorker('/client-error', {
          code: 'video_play_error',
          error: 'video element error ' + code + ' parts=' + lb.parts.length + ' index=' + lb.partIndex + ' src=' + String(partUrl).slice(0, 12)
        }).catch(() => {});
      });
      stage.appendChild(v);
      if (lb.parts.length > 1) {
        bottom.appendChild(el('p', 'lightbox-caption', `${t('partLabel')} ${lb.partIndex + 1}/${lb.parts.length}${item.caption ? ' · ' + item.caption : ''}`));
      } else {
        bottom.appendChild(el('p', 'lightbox-caption', item.caption || ''));
      }
      return;
    }

    const art = el('div', 'lightbox-art is-video');
    art.appendChild(makeArtLayer(part.art, part.seed || lb.partIndex));

    const overlay = el('div', '');
    overlay.style.cssText = 'position:relative;z-index:2;text-align:center;padding:24px;text-shadow:0 2px 12px rgba(0,0,0,0.65);';
    const partTitle = state.prefs.lang === 'ar' && part.titleAr ? part.titleAr : part.title;
    overlay.append(
      el('div', 'chain-pill', t('partProgress', { c: lb.partIndex + 1, t: lb.parts.length })),
      el('h3', 'setup-title', partTitle || item.caption || t('videoLabel'))
    );
    overlay.querySelector('h3').style.marginTop = '12px';
    overlay.querySelector('h3').style.color = '#fff';
    art.appendChild(overlay);
    stage.appendChild(art);

    // Segmented progress track showing every chained part seamlessly
    const segs = el('div', 'chain-segments');
    lb.parts.forEach((p, idx) => {
      const track = el('div', 'chain-seg-track');
      const fill = el('div', 'chain-seg-fill');
      fill.style.width = idx < lb.partIndex ? '100%' : '0%';
      track.appendChild(fill);
      track.addEventListener('click', () => {
        haptic(8);
        lb.partIndex = idx;
        lb.partElapsed = 0;
        lb.playing = true;
        stopChainedVideo();
        renderLightbox();
        startChainedVideoLoop();
      });
      segs.appendChild(track);
    });
    bottom.appendChild(segs);

    const ctrl = el('div', 'chain-controls');
    const grp = el('div', 'chain-btn-group');
    const playToggle = el('button', 'icon-btn lightbox-icon-btn ripple');
    playToggle.id = 'chain-play-toggle';
    setIcon(playToggle, lb.playing ? 'pause' : 'play');
    playToggle.addEventListener('click', () => {
      haptic(8);
      if (lb.playing) {
        lb.playing = false;
        stopChainedVideo();
      } else {
        if (lb.partIndex === lb.parts.length - 1 && lb.partElapsed >= part.duration) {
          lb.partIndex = 0;
          lb.partElapsed = 0;
          renderLightbox();
        }
        lb.playing = true;
        startChainedVideoLoop();
      }
      syncVideoProgressUI();
    });
    grp.appendChild(playToggle);

    if (lb.parts.length > 1) {
      const prevBtn = el('button', 'text-chip ripple', t('prevPart'));
      prevBtn.style.background = 'rgba(255,255,255,0.16)';
      prevBtn.style.color = '#fff';
      prevBtn.addEventListener('click', () => {
        if (lb.partIndex > 0) {
          lb.partIndex -= 1;
          lb.partElapsed = 0;
          lb.lastTick = performance.now();
          renderLightbox();
        }
      });
      const nextBtn = el('button', 'text-chip ripple', t('nextPart'));
      nextBtn.style.background = 'rgba(255,255,255,0.16)';
      nextBtn.style.color = '#fff';
      nextBtn.addEventListener('click', () => {
        if (lb.partIndex < lb.parts.length - 1) {
          lb.partIndex += 1;
          lb.partElapsed = 0;
          lb.lastTick = performance.now();
          renderLightbox();
        }
      });
      grp.append(prevBtn, nextBtn);
    }

    const readout = el('span', 'tabular');
    readout.id = 'chain-time-readout';
    readout.style.fontSize = '0.82rem';
    readout.textContent = `${formatDuration(lb.partElapsed)} / ${formatDuration(part.duration)}`;
    ctrl.append(grp, readout);
    bottom.appendChild(ctrl);
  }
}

function closeLightbox() {
  stopChainedVideo();
  state.lightboxState = null;
  document.getElementById('lightbox').classList.add('hidden');
  document.getElementById('lightbox-stage').innerHTML = '';
}

/* ============================================================================
   SCREEN 3: SETTINGS
   ============================================================================ */

async function renderSettings() {
  const host = document.getElementById('settings-content');
  if (!host) return;
  host.innerHTML = '';

  /* Group 1: Profile & Appearance */
  const g1 = el('div', 'settings-group');
  g1.appendChild(el('h3', 'settings-group-title', t('settingsIdentity')));


  g1.appendChild(el('div', 'settings-divider'));

  // Theme Picker
  const themeField = el('div', 'm3-field');
  themeField.appendChild(el('strong', 'm3-field-label', t('themeLabel')));
  const themeSeg = el('div', 'segmented-row');
  [
    { id: 'dark', label: t('themeDark') },
    { id: 'amoled', label: t('themeAmoled') },
    { id: 'light', label: t('themeLight') },
    { id: 'system', label: t('themeSystem') }
  ].forEach((th) => {
    const btn = el('button', `seg-btn ripple ${state.prefs.theme === th.id ? 'active' : ''}`, th.label);
    btn.type = 'button';
    btn.addEventListener('click', async () => {
      haptic(8);
      state.prefs.theme = th.id;
      applyThemeAndPalette();
      await savePrefs();
      renderSettings();
    });
    themeSeg.appendChild(btn);
  });
  themeField.appendChild(themeSeg);
  g1.appendChild(themeField);

  // Dynamic Color Seed Picker
  const seedField = el('div', 'm3-field');
  seedField.appendChild(el('strong', 'm3-field-label', t('colorSeedLabel')));
  const seedRow = el('div', 'seed-picker');
  COLOR_SEEDS.forEach((seed) => {
    const btn = el('button', `seed-btn ripple ${state.prefs.colorSeed === seed.id ? 'active' : ''}`);
    btn.type = 'button';
    const sw = el('span', 'seed-swatch');
    sw.style.background = seed.hex;
    btn.append(sw, el('span', '', state.prefs.lang === 'ar' ? seed.labelAr : seed.label));
    btn.addEventListener('click', async () => {
      haptic(10);
      state.prefs.colorSeed = seed.id;
      applyThemeAndPalette();
      await savePrefs();
      renderSettings();
    });
    seedRow.appendChild(btn);
  });
  seedField.appendChild(seedRow);
  g1.appendChild(seedField);

  // Language Toggle
  const langField = el('div', 'm3-field');
  langField.appendChild(el('strong', 'm3-field-label', t('languageLabel')));
  const langSeg = el('div', 'segmented-row');
  [
    { id: 'en', label: 'English' },
    { id: 'ar', label: 'العربية' }
  ].forEach((lg) => {
    const btn = el('button', `seg-btn ripple ${state.prefs.lang === lg.id ? 'active' : ''}`, lg.label);
    btn.type = 'button';
    btn.addEventListener('click', async () => {
      haptic(10);
      state.prefs.lang = lg.id;
      applyLanguage();
      mountStaticIcons();
      renderDesktopRail();
      updateTopBar();
      renderChats(false);
      renderMemoriesFilters();
      renderMemories();
      updateQueueBanner();
      await savePrefs();
      renderSettings();
    });
    langSeg.appendChild(btn);
  });
  langField.appendChild(langSeg);
  g1.appendChild(langField);

  host.appendChild(g1);

  /* Group 2: Connection & Sync */
  const g2 = el('div', 'settings-group');
  g2.appendChild(el('h3', 'settings-group-title', t('settingsConnection')));

  // Bot Token field (password + eye)
  const tokField = el('div', 'm3-field');
  tokField.appendChild(el('label', 'm3-field-label', t('personalTokenLabel')));
  const tokWrap = el('div', 'm3-input-wrap');
  const tokInput = el('input', 'm3-input mono');
  tokInput.type = 'password';
  tokInput.id = 'settings-token';
  tokInput.value = state.config?.personalToken || '';
  const tokEye = el('button', 'icon-btn eye-btn ripple');
  tokEye.type = 'button';
  tokEye.dataset.toggleVisibility = 'settings-token';
  setIcon(tokEye, 'eye');
  tokWrap.append(tokInput, tokEye);
  tokField.appendChild(tokWrap);
  g2.appendChild(tokField);

  // Worker URL field (password + eye)
  const wrkField = el('div', 'm3-field');
  wrkField.appendChild(el('label', 'm3-field-label', t('workerUrlLabel')));
  const wrkWrap = el('div', 'm3-input-wrap');
  const wrkInput = el('input', 'm3-input mono');
  wrkInput.type = 'password';
  wrkInput.id = 'settings-worker';
  wrkInput.value = state.config?.workerUrl || '';
  const wrkEye = el('button', 'icon-btn eye-btn ripple');
  wrkEye.type = 'button';
  wrkEye.dataset.toggleVisibility = 'settings-worker';
  setIcon(wrkEye, 'eye');
  wrkWrap.append(wrkInput, wrkEye);
  wrkField.appendChild(wrkWrap);
  g2.appendChild(wrkField);

  if (state.config && state.config.botToken && state.config.personalToken) {
    const legacyRow = el('div', 'settings-row');
    const legacyText = el('div', 'settings-row-text');
    legacyText.append(
      el('strong', '', t('legacyTokenTitle')),
      el('small', '', t('legacyTokenSub'))
    );
    const legacyBtn = el('button', 'm3-btn m3-btn-outlined ripple', t('legacyTokenBtn'));
    legacyBtn.type = 'button';
    legacyBtn.addEventListener('click', async () => {
      haptic(10);
      await saveConfig('', state.config.workerUrl, null, state.config.personalToken);
      showSnackbar(t('legacyTokenDone'));
      renderSettings();
    });
    legacyRow.append(legacyText, legacyBtn);
    g2.appendChild(legacyRow);
  }

  const credErr = el('p', 'm3-field-error');
  g2.appendChild(credErr);

  const saveCredBtn = el('button', 'm3-btn m3-btn-tonal ripple', t('saveCredentials'));
  saveCredBtn.type = 'button';
  saveCredBtn.addEventListener('click', async () => {
    const okT = validateBotToken(tokInput.value);
    const okW = validateWorkerUrl(wrkInput.value);
    tokWrap.classList.toggle('invalid', !okT);
    wrkWrap.classList.toggle('invalid', !okW);
    if (!okT || !okW) {
      credErr.textContent = !okT ? t('invalidToken') : t('invalidWorker');
      haptic([24, 30, 24]);
      return;
    }
    credErr.textContent = '';
    haptic(12);
    await saveConfig('', wrkInput.value, null, tokInput.value);
    showSnackbar(t('credentialsSaved'));
  });
  g2.appendChild(saveCredBtn);

  // Room switcher: always reachable here, not only from the launch prompt, so a
  // member whose bot lives in two rooms can move between them whenever.
  const roomRow = el('div', 'settings-row');
  roomRow.id = 'settings-room-row';
  const roomText = el('div', 'settings-row-text');
  const roomSub = el('small', '', '');
  roomText.append(el('strong', '', 'Room'), roomSub);
  const roomBtn = el('button', 'm3-btn m3-btn-outlined ripple', 'Switch');
  roomBtn.type = 'button';
  const paintRoomRow = () => {
    const g = activeGroup();
    const n = (state.groups || []).length;
    // Only a bot that lives in two or more rooms ever sees this row.
    roomRow.classList.toggle('hidden', n < 2);
    roomSub.textContent = g && g.title ? `${g.title} · ${n} rooms` : '';
    roomBtn.textContent = 'Switch';
  };
  paintRoomRow();
  roomBtn.addEventListener('click', () => {
    haptic(10);
    paintRoomRow();
    openGroupsSheet((state.groups || []).length > 1);
  });
  roomRow.append(roomText, roomBtn);
  g2.appendChild(roomRow);

  // Diary encryption: the worker can seal, only phones with the key can open.
  const cryptRow = el('div', 'settings-row');
  const cryptText = el('div', 'settings-row-text');
  const cryptTitle = el('strong', '', 'Diary encryption');
  const cryptSub = el('small', '', 'Checking…');
  cryptText.append(cryptTitle, cryptSub);
  const cryptBtn = el('button', 'm3-btn m3-btn-outlined ripple', 'Set up');
  cryptBtn.type = 'button';
  cryptBtn.addEventListener('click', async () => {
    haptic(10);
    await runDiaryEncryptionFlow(cryptSub);
  });
  cryptRow.append(cryptText, cryptBtn);
  g2.appendChild(cryptRow);
  updateDiaryEncryptionRow(cryptSub, cryptBtn).catch(() => {});

  // Total encryption: the phone seals before sending, so Telegram carries only
  // ciphertext and the group reads as gibberish there.
  const e2eRow = el('div', 'settings-row');
  const e2eText = el('div', 'settings-row-text');
  const e2eSub = el('small', '', 'Checking…');
  e2eText.append(el('strong', '', 'Total encryption'), e2eSub);
  const e2eBtn = el('button', 'm3-btn m3-btn-outlined ripple', 'Turn on');
  e2eBtn.type = 'button';
  e2eBtn.addEventListener('click', async () => {
    haptic(10);
    await toggleTotalEncryption(e2eSub, e2eBtn);
  });
  e2eRow.append(e2eText, e2eBtn);
  g2.appendChild(e2eRow);
  updateTotalEncryptionRow(e2eSub, e2eBtn).catch(() => {});

  g2.appendChild(el('div', 'settings-divider'));

  // Notification toggle
  const notifRow = el('div', 'settings-row');
  const notifText = el('div', 'settings-row-text');
  notifText.append(el('strong', '', t('notificationsLabel')), el('small', '', t('notificationsSub')));
  const notifSw = el('button', 'm3-switch');
  notifSw.type = 'button';
  notifSw.setAttribute('role', 'switch');
  notifSw.setAttribute('aria-checked', String(state.prefs.notifications));
  notifSw.addEventListener('click', async () => {
    haptic(10);
    state.prefs.notifications = !state.prefs.notifications;
    notifSw.setAttribute('aria-checked', String(state.prefs.notifications));
    await savePrefs();
    await registerPush({ enabled: state.prefs.notifications, memberId: state.prefs.memberId, config: state.config });
  });
  notifRow.append(notifText, notifSw);
  g2.appendChild(notifRow);

  host.appendChild(g2);

  /* Group 3: Storage, PWA Install & Reset Connection */
  const g3 = el('div', 'settings-group');
  g3.appendChild(el('h3', 'settings-group-title', t('settingsStorage')));

  // Storage usage display
  const storageText = el('div', 'settings-row-text');
  storageText.append(
    el('strong', '', t('storageUsage')),
    el('small', '', t('storageSub', { msgs: state.messages.length, q: state.outbox.length }))
  );
  const bar = el('div', 'storage-bar');
  const segDb = el('div', 'storage-seg-db');
  const segCache = el('div', 'storage-seg-cache');
  bar.append(segDb, segCache);
  const statsRow = el('div', 'storage-stats-row mono tabular');
  g3.append(storageText, bar, statsRow);

  // Calculate real storage usage asynchronously
  estimateStorage().then((est) => {
    const quota = Math.max(est.quota, est.usage * 1.2, 5 * 1024 * 1024);
    const dbPct = Math.max(8, Math.min(72, (est.dbBytes / quota) * 100));
    const cachePct = Math.max(4, Math.min(60, (est.cacheBytes / quota) * 100));
    segDb.style.width = `${dbPct}%`;
    segCache.style.width = `${cachePct}%`;
    statsRow.textContent = `${t('dbLabel')}: ${formatBytes(est.dbBytes)} · ${t('cacheLabel')}: ${formatBytes(est.cacheBytes)} · ${t('quotaLabel')}: ${formatBytes(est.quota)}`;
  });

  // PWA Install Row (when not running standalone)
  const installSlot = el('div', '');
  renderInstallControl(installSlot, false);
  if (installSlot.childNodes.length > 0) {
    g3.appendChild(installSlot);
  }

  const actionsRow = el('div', 'settings-actions-row');
  const clearBtn = el('button', 'm3-btn m3-btn-outlined ripple', t('clearCache'));
  clearBtn.type = 'button';
  clearBtn.addEventListener('click', () => {
    haptic(8);
    openConfirmSheet(t('clearCacheConfirmTitle'), t('clearCacheConfirmBody'), t('clearCache'), async () => {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      showSnackbar(t('cacheCleared'));
      renderSettings();
    });
  });

  const resetBtn = el('button', 'm3-btn m3-btn-danger ripple', t('resetConnection'));
  resetBtn.type = 'button';
  resetBtn.addEventListener('click', () => {
    haptic([14, 24]);
    openConfirmSheet(t('resetConfirmTitle'), t('resetConfirmBody'), t('confirmReset'), async () => {
      state.config = null;
      state.prefs.approvalStatus = 'none';
      state.setupAvatarDataUrl = null;
      await dbClear('config');
      await savePrefs();
      showSetupScreen('form');
    }, true);
  });

  actionsRow.append(clearBtn, resetBtn);
  g3.appendChild(actionsRow);
  host.appendChild(g3);
}

async function estimateStorage() {
  const approxDbBytes = new Blob([JSON.stringify(state.messages), JSON.stringify(state.outbox)]).size + 24576;
  let usage = approxDbBytes;
  let quota = 50 * 1024 * 1024;
  if (navigator.storage && typeof navigator.storage.estimate === 'function') {
    try {
      const est = await navigator.storage.estimate();
      if (est.usage) usage = est.usage;
      if (est.quota) quota = est.quota;
    } catch {
      // Fallback to approx size
    }
  }
  let cacheBytes = Math.max(0, usage - approxDbBytes);
  if (cacheBytes === 0 && 'caches' in window) {
    try {
      const keys = await caches.keys();
      cacheBytes = keys.length * 42000;
    } catch {
      // ignore
    }
  }
  return { dbBytes: approxDbBytes, cacheBytes, usage, quota };
}

/* ============================================================================
   SERVICE WORKER & PWA INSTALL PROMPT
   ============================================================================ */

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').then((reg) => {
        // Ask for the newest sw.js right away instead of on the next launch.
        if (reg && reg.update) reg.update().catch(() => {});
      }).catch(() => {
        // Ignore registration errors in restricted sandboxes
      });
    });
    // When a freshly deployed build takes over, reload once so the app runs the
    // new code instead of the copy it was launched with. Without this, an
    // installed phone can sit on an old build until it is force-closed twice.
    let reloadedForNewBuild = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloadedForNewBuild) return;
      reloadedForNewBuild = true;
      location.reload();
    });
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'FLUSH_OUTBOX' && !state.isOfflineEffective()) {
        flushOutbox();
      }
      if (e.data && e.data.type === 'NEW_MESSAGE') {
        refreshFromWorker();
      }
    });
  }
}

function setupPWAInstallHandlers() {
  state.isInstalled =
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;

  const isIOS = /iphone|ipad|ipod/.test(window.navigator.userAgent.toLowerCase());
  const headerBtn = document.getElementById('header-install-btn');

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    if (headerBtn && !state.isInstalled) {
      headerBtn.hidden = false;
      headerBtn.onclick = triggerInstall;
    }
    renderInstallControl(document.getElementById('rail-install-slot'), true);
    if (state.activeTab === 'settings') renderSettings();
  });

  window.addEventListener('appinstalled', () => {
    state.isInstalled = true;
    state.deferredInstallPrompt = null;
    if (headerBtn) headerBtn.hidden = true;
    renderInstallControl(document.getElementById('rail-install-slot'), true);
    if (state.activeTab === 'settings') renderSettings();
  });

  if (isIOS && !state.isInstalled && headerBtn) {
    headerBtn.hidden = false;
    headerBtn.onclick = () => openConfirmSheet(t('iosGuideTitle'), t('iosGuideBody'), t('cancel'), () => {});
  }
  renderInstallControl(document.getElementById('rail-install-slot'), true);
}

async function triggerInstall() {
  if (!state.deferredInstallPrompt) return;
  haptic(10);
  await state.deferredInstallPrompt.prompt();
  const { outcome } = await state.deferredInstallPrompt.userChoice;
  if (outcome === 'accepted') {
    state.isInstalled = true;
    state.deferredInstallPrompt = null;
  }
}

function renderInstallControl(slot, compact = false) {
  if (!slot) return;
  slot.innerHTML = '';
  if (state.isInstalled) return;
  const isIOS = /iphone|ipad|ipod/.test(window.navigator.userAgent.toLowerCase());
  if (!state.deferredInstallPrompt && !isIOS) return;

  if (compact) {
    const btn = el('button', 'm3-btn m3-btn-tonal ripple', state.deferredInstallPrompt ? t('installBtn') : t('iosInstallBtn'));
    btn.type = 'button';
    btn.style.width = '100%';
    btn.addEventListener('click', () => {
      if (state.deferredInstallPrompt) triggerInstall();
      else openSheet(t('iosGuideTitle'), (b) => b.appendChild(el('p', 'setup-subtitle', t('iosGuideBody'))));
    });
    slot.appendChild(btn);
    return;
  }

  const row = el('div', 'settings-row');
  const txt = el('div', 'settings-row-text');
  txt.append(el('strong', '', t('installApp')), el('small', '', t('installSub')));
  const btn = el('button', 'm3-btn m3-btn-filled ripple', state.deferredInstallPrompt ? t('installBtn') : t('iosInstallBtn'));
  btn.type = 'button';
  btn.style.minHeight = '40px';
  btn.style.padding = '0 16px';
  btn.addEventListener('click', () => {
    if (state.deferredInstallPrompt) triggerInstall();
    else openSheet(t('iosGuideTitle'), (b) => b.appendChild(el('p', 'setup-subtitle', t('iosGuideBody'))));
  });
  row.append(txt, btn);
  slot.appendChild(row);
}

/* ============================================================================
   CIRCULAR PROFILE PHOTO CROPPER
   ============================================================================ */

function openAvatarCropper(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const stage = document.getElementById('crop-stage');
      const cropImg = document.getElementById('crop-image');
      const modal = document.getElementById('avatar-crop-modal');
      const zoomInput = document.getElementById('crop-zoom');

      modal.classList.remove('hidden');
      const stageSize = stage.clientWidth || 280;
      const circleDiameter = Math.max(120, stageSize - 28); // matches inset: 14px mask
      const minScale = circleDiameter / Math.min(img.naturalWidth, img.naturalHeight);

      state.cropState = {
        img,
        stageSize,
        circleDiameter,
        baseScale: minScale,
        zoom: 1,
        offsetX: 0,
        offsetY: 0
      };

      cropImg.src = reader.result;
      cropImg.style.width = `${img.naturalWidth * minScale}px`;
      cropImg.style.height = `${img.naturalHeight * minScale}px`;
      zoomInput.value = '1';
      applyCropTransform();
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

function clampCropOffset() {
  const c = state.cropState;
  if (!c) return;
  const drawW = c.img.naturalWidth * c.baseScale * c.zoom;
  const drawH = c.img.naturalHeight * c.baseScale * c.zoom;
  const maxX = Math.max(0, (drawW - c.circleDiameter) / 2);
  const maxY = Math.max(0, (drawH - c.circleDiameter) / 2);
  c.offsetX = Math.max(-maxX, Math.min(maxX, c.offsetX));
  c.offsetY = Math.max(-maxY, Math.min(maxY, c.offsetY));
}

function applyCropTransform() {
  const c = state.cropState;
  const cropImg = document.getElementById('crop-image');
  if (!c || !cropImg) return;
  clampCropOffset();
  cropImg.style.transform = `translate(calc(-50% + ${c.offsetX}px), calc(-50% + ${c.offsetY}px)) scale(${c.zoom})`;
}

function closeAvatarCropper() {
  state.cropState = null;
  const modal = document.getElementById('avatar-crop-modal');
  if (modal) modal.classList.add('hidden');
}

function saveCroppedAvatar() {
  const c = state.cropState;
  if (!c) return;
  haptic([10, 14]);
  const outSize = 256;
  const canvas = document.createElement('canvas');
  canvas.width = outSize;
  canvas.height = outSize;
  const ctx = canvas.getContext('2d');

  // Clip strictly to a circle
  ctx.save();
  ctx.beginPath();
  ctx.arc(outSize / 2, outSize / 2, outSize / 2, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();

  const ratio = outSize / c.circleDiameter;
  const drawW = c.img.naturalWidth * c.baseScale * c.zoom * ratio;
  const drawH = c.img.naturalHeight * c.baseScale * c.zoom * ratio;
  const dx = outSize / 2 + c.offsetX * ratio - drawW / 2;
  const dy = outSize / 2 + c.offsetY * ratio - drawH / 2;
  ctx.drawImage(c.img, dx, dy, drawW, drawH);
  ctx.restore();

  state.setupAvatarDataUrl = canvas.toDataURL('image/png');
  closeAvatarCropper();
  updateSetupAvatarPreview();

  const circle = document.getElementById('setup-avatar-picker-btn');
  if (circle) {
    circle.classList.remove('pop');
    void circle.offsetWidth;
    circle.classList.add('pop');
  }
}

function bindAvatarCropperEvents() {
  const stage = document.getElementById('crop-stage');
  const zoomInput = document.getElementById('crop-zoom');
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let startOffsetX = 0;
  let startOffsetY = 0;

  stage.addEventListener('pointerdown', (e) => {
    if (!state.cropState) return;
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    startOffsetX = state.cropState.offsetX;
    startOffsetY = state.cropState.offsetY;
    stage.setPointerCapture(e.pointerId);
  });

  stage.addEventListener('pointermove', (e) => {
    if (!dragging || !state.cropState) return;
    state.cropState.offsetX = startOffsetX + (e.clientX - startX);
    state.cropState.offsetY = startOffsetY + (e.clientY - startY);
    applyCropTransform();
  });

  const endDrag = () => { dragging = false; };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  stage.addEventListener('wheel', (e) => {
    if (!state.cropState) return;
    e.preventDefault();
    const next = Math.max(1, Math.min(3, state.cropState.zoom - e.deltaY * 0.0018));
    state.cropState.zoom = next;
    zoomInput.value = String(next.toFixed(2));
    applyCropTransform();
  }, { passive: false });

  zoomInput.addEventListener('input', () => {
    if (!state.cropState) return;
    state.cropState.zoom = parseFloat(zoomInput.value) || 1;
    applyCropTransform();
  });

  document.getElementById('crop-backdrop').addEventListener('click', closeAvatarCropper);
  document.getElementById('crop-close-btn').addEventListener('click', closeAvatarCropper);
  document.getElementById('crop-cancel-btn').addEventListener('click', closeAvatarCropper);
  document.getElementById('crop-save-btn').addEventListener('click', saveCroppedAvatar);
}

// Kick off Family Room
init().catch((e) => {
  showBootProblem((e && e.message) || 'Startup failed');
});
