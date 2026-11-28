// wa-sticker-bot — WhatsApp sticker bot (Baileys)
// Jalan di nomor WA Bisnis cadangan. Perintah: !steal, !stext, !menu
// Semua konversi media pakai ffmpeg CLI (sudah terpasang di server).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');

const AUTH_DIR = path.join(__dirname, 'auth');
const BUNDLED_FONT = path.join(__dirname, 'assets', 'DejaVuSans-Bold.ttf');
const SYSTEM_FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
const FONT_FILE = fs.existsSync(BUNDLED_FONT) ? BUNDLED_FONT : SYSTEM_FONT;
const PACK_NAME = 'calista';
const PACK_AUTHOR = 'stos';
const MAX_VIDEO_SECONDS = 10;
const MAX_STICKER_BYTES = 950 * 1024; // batas aman di bawah 1 MB WA
const YTDLP_MAX_BYTES = 100 * 1024 * 1024; // maks download 100 MB
const REMIND_FILE = path.join(__dirname, 'reminders.json');
const MAX_REMINDERS = 20;
const reminderTimers = new Map();
let activeSock = null;

const log = (...a) => console.log('[bot]', ...a);

// ---------- helpers ----------
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024, timeout: opts.timeout }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-'));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* abaikan */ }
}

// EXIF stiker WA: pack name + author, disuntik ke file WebP (chunk EXIF).
function buildExif(packName, author) {
  const json = JSON.stringify({
    'sticker-pack-id': 'wa-sticker-bot',
    'sticker-pack-name': packName,
    'sticker-pack-publisher': author,
    emojis: ['✨'],
  });
  const jsonBuf = Buffer.from(json, 'utf8');
  const header = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  header.writeUIntLE(jsonBuf.length, 14, 4);
  return Buffer.concat([header, jsonBuf]);
}

// Chunk VP8X minimal (flag EXIF) untuk file lossy polos yang belum punya VP8X.
function buildVp8xChunk(width, height) {
  const data = Buffer.alloc(10);
  data[0] = 0x08; // EXIF present
  data.writeUIntLE(width - 1, 4, 3);
  data.writeUIntLE(height - 1, 7, 3);
  const chunk = Buffer.alloc(8 + 10);
  chunk.write('VP8X', 0);
  chunk.writeUInt32LE(10, 4);
  data.copy(chunk, 8);
  return chunk;
}

function addExifToWebp(webp, packName, author) {
  const exif = buildExif(packName, author);
  const chunk = Buffer.alloc(8 + exif.length + (exif.length % 2));
  chunk.write('EXIF', 0);
  chunk.writeUInt32LE(exif.length, 4);
  exif.copy(chunk, 8);
  // Sisipkan SETELAH chunk VP8X kalau ada — VP8X wajib jadi chunk pertama
  // (parser libwebp/Pillow menolak file kalau EXIF ditaruh sebelumnya).
  // Kalau file lossy polos (tanpa VP8X), buatkan VP8X dulu dengan ukuran
  // dari header VP8, karena format extended wajib diawali VP8X.
  let insertAt = 12;
  let prefix = Buffer.alloc(0);
  if (webp.subarray(12, 16).toString() === 'VP8X') {
    const vp8xSize = webp.readUInt32LE(16);
    insertAt = 12 + 8 + vp8xSize + (vp8xSize % 2);
    webp = Buffer.from(webp); // jangan mutasi buffer asli
    webp[20] |= 0x08; // tandai flag EXIF di VP8X
  } else if (webp.subarray(12, 16).toString() === 'VP8 ') {
    const width = webp.readUInt16LE(26) & 0x3fff;
    const height = webp.readUInt16LE(28) & 0x3fff;
    prefix = buildVp8xChunk(width, height);
  }
  const out = Buffer.concat([webp.subarray(0, insertAt), prefix, chunk, webp.subarray(insertAt)]);
  out.writeUInt32LE(out.length - 8, 4); // update ukuran RIFF
  return out;
}

async function probeDuration(file) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration',
    '-of', 'csv=p=0', file,
  ]);
  const d = parseFloat(stdout.trim());
  return Number.isFinite(d) ? d : 0;
}

async function imageToSticker(input, output, quality) {
  await run('ffmpeg', [
    '-y', '-i', input,
    '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=yuva420p',
    '-frames:v', '1', '-c:v', 'libwebp', '-lossless', '0',
    '-q:v', String(quality), '-preset', 'default', output,
  ]);
}

async function videoToSticker(input, output, fps, quality) {
  await run('ffmpeg', [
    '-y', '-i', input, '-t', String(MAX_VIDEO_SECONDS),
    '-vf', `scale=512:512:force_original_aspect_ratio=decrease,fps=${fps},pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=yuva420p`,
    '-loop', '0', '-c:v', 'libwebp', '-lossless', '0',
    '-q:v', String(quality), '-preset', 'default', '-an', output,
  ]);
}

// bungkus teks jadi beberapa baris (drawtext tidak wrap otomatis)
function wrapText(text, maxChars = 14, maxLines = 5) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? cur + ' ' + w : w;
    if (next.length > maxChars && cur) {
      lines.push(cur);
      cur = w;
    } else {
      cur = next;
    }
    if (lines.length >= maxLines) break;
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines.join('\n');
}

async function textToSticker(text, output) {
  const dir = mkTmp();
  try {
    const txtFile = path.join(dir, 'text.txt');
    fs.writeFileSync(txtFile, wrapText(text.slice(0, 120)));
    await run('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=0x111111:s=512x512',
      '-vf', `drawtext=fontfile='${FONT_FILE}':textfile='${txtFile}':fontsize=60:fontcolor=white:borderw=2:bordercolor=black:box=1:boxcolor=0x00000099:boxborderw=24:x=(w-text_w)/2:y=(h-text_h)/2`,
      '-frames:v', '1', '-c:v', 'libwebp', '-q:v', '85', output,
    ]);
  } finally {
    cleanup(dir);
  }
}

async function convertToSticker(buf, kind) {
  const dir = mkTmp();
  try {
    const ext = kind === 'video' ? '.mp4' : '.bin';
    const input = path.join(dir, 'in' + ext);
    fs.writeFileSync(input, buf);

    if (kind === 'video') {
      const dur = await probeDuration(input);
      if (dur > MAX_VIDEO_SECONDS) return { error: 'kepanjangan, maks 10 detik ya' };
      const out = path.join(dir, 'out.webp');
      await videoToSticker(input, out, 15, 75);
      if (fs.statSync(out).size > MAX_STICKER_BYTES) {
        await videoToSticker(input, out, 10, 55); // coba lagi, lebih kecil
      }
      if (fs.statSync(out).size > MAX_STICKER_BYTES) {
        return { error: 'videonya kegedean buat stiker, coba yang lebih pendek' };
      }
      return { sticker: addExifToWebp(fs.readFileSync(out), PACK_NAME, PACK_AUTHOR) };
    }

    const out = path.join(dir, 'out.webp');
    await imageToSticker(input, out, 85);
    if (fs.statSync(out).size > MAX_STICKER_BYTES) {
      await imageToSticker(input, out, 60);
    }
    return { sticker: addExifToWebp(fs.readFileSync(out), PACK_NAME, PACK_AUTHOR) };
  } finally {
    cleanup(dir);
  }
}

// ---------- pesan ----------
function getText(msg) {
  const m = msg.message;
  if (!m) return '';
  return m.conversation
    || m.extendedTextMessage?.text
    || m.imageMessage?.caption
    || m.videoMessage?.caption
    || '';
}

// cari media di pesan itu sendiri atau di pesan yang di-reply
function findMedia(msg) {
  const direct = pickMedia(msg.message);
  if (direct) return { media: direct, waMsg: msg };
  const ctx = msg.message?.extendedTextMessage?.contextInfo;
  const quoted = ctx?.quotedMessage;
  if (quoted) {
    const picked = pickMedia(quoted);
    if (picked) {
      const waMsg = {
        key: {
          remoteJid: msg.key.remoteJid,
          id: ctx.stanzaId,
          fromMe: false,
          participant: ctx.participant,
        },
        message: quoted,
      };
      return { media: picked, waMsg };
    }
  }
  return null;
}

function pickMedia(message) {
  if (!message) return null;
  if (message.imageMessage) return { type: 'image', content: message.imageMessage };
  if (message.videoMessage) return { type: 'video', content: message.videoMessage };
  if (message.documentMessage) {
    const mt = message.documentMessage.mimetype || '';
    if (mt === 'image/gif' || mt.startsWith('video/')) {
      return { type: 'video', content: message.documentMessage };
    }
  }
  return null;
}

function getQuotedText(msg) {
  const q = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  if (!q) return '';
  return q.conversation
    || q.extendedTextMessage?.text
    || q.imageMessage?.caption
    || q.videoMessage?.caption
    || '';
}

// ---------- translate (Google gratis, tanpa API key) ----------
const LANG_FLAGS = {
  id: '🇮🇩', en: '🇬🇧', ar: '🇸🇦', ja: '🇯🇵', ko: '🇰🇷', zh: '🇨🇳',
  'zh-cn': '🇨🇳', 'zh-tw': '🇹🇼', es: '🇪🇸', fr: '🇫🇷', de: '🇩🇪',
  pt: '🇵🇹', 'pt-br': '🇧🇷', ru: '🇷🇺', hi: '🇮🇳', th: '🇹🇭',
  vi: '🇻🇳', ms: '🇲🇾', nl: '🇳🇱', it: '🇮🇹', tr: '🇹🇷',
  jv: '🇮🇩', su: '🇮🇩', tl: '🇵🇭', fil: '🇵🇭', bn: '🇧🇩',
  ta: '🇮🇳', te: '🇮🇳', mr: '🇮🇳', ur: '🇵🇰', fa: '🇮🇷',
  he: '🇮🇱', pl: '🇵🇱', uk: '🇺🇦', cs: '🇨🇿', sk: '🇸🇰',
  hu: '🇭🇺', ro: '🇷🇴', da: '🇩🇰', fi: '🇫🇮', no: '🇳🇴',
  sv: '🇸🇪', el: '🇬🇷',
};

function langLabel(code) {
  return LANG_FLAGS[code] || code;
}

// Google Translate gratis (endpoint tidak resmi, tanpa key).
// Balik { translated, detected } atau null kalau gagal.
async function translateText(text, target) {
  const url = 'https://translate.googleapis.com/translate_a/single'
    + '?client=gtx&sl=auto&tl=' + encodeURIComponent(target)
    + '&dt=t&q=' + encodeURIComponent(text);
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return null;
  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) return null;
  const translated = data[0].map((seg) => (Array.isArray(seg) ? seg[0] : '')).join('');
  const detected = typeof data[2] === 'string' ? data[2] : '';
  if (!translated) return null;
  return { translated, detected };
}

// ---------- yt-dlp (downloader video + mp3) ----------
async function runYtDlp(args, timeoutMs) {
  try {
    return await run('yt-dlp', args, { timeout: timeoutMs });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return await run('python3', ['-m', 'yt_dlp', ...args], { timeout: timeoutMs });
    }
    throw err;
  }
}

// Download link jadi file di dir. audioOnly=true -> mp3.
async function ytDownload(url, dir, audioOnly) {
  const outTemplate = path.join(dir, 'out.%(ext)s');
  const args = ['--no-playlist', '--no-warnings', '--socket-timeout', '20', '-o', outTemplate];
  if (audioOnly) {
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', '5');
  } else {
    args.push('-f', 'bv*[height<=720]+ba/b[height<=720]/b', '--merge-output-format', 'mp4');
  }
  args.push('--max-filesize', '100M', url);
  await runYtDlp(args, 300000);
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('out.'));
  if (!files.length) throw new Error('tidak ada file hasil download');
  const file = path.join(dir, files[0]);
  return { file, size: fs.statSync(file).size };
}

// ---------- AI chat (Pollinations, gratis tanpa key) ----------
async function askAI(question) {
  const prompt = 'Jawab singkat dalam bahasa Indonesia: ' + question;
  const url = 'https://text.pollinations.ai/' + encodeURIComponent(prompt);
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) return null;
  const text = (await res.text()).trim();
  return text || null;
}

// ---------- reminder (tersimpan di reminders.json) ----------
function loadReminders() {
  try {
    const data = JSON.parse(fs.readFileSync(REMIND_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

function saveReminders(list) {
  try { fs.writeFileSync(REMIND_FILE, JSON.stringify(list, null, 2)); }
  catch (e) { log('gagal simpan reminder:', e.message); }
}

// Dukung: 10m, 2h, 30 (menit), 1h30m. Balik milidetik, 0 kalau tidak valid.
function parseRemindTime(spec) {
  const s = (spec || '').toLowerCase().replace(/\s+/g, '');
  let m = s.match(/^(\d+)h(\d+)m$/);
  if (m) return (parseInt(m[1], 10) * 60 + parseInt(m[2], 10)) * 60000;
  m = s.match(/^(\d+)h$/);
  if (m) return parseInt(m[1], 10) * 3600000;
  m = s.match(/^(\d+)m$/);
  if (m) return parseInt(m[1], 10) * 60000;
  m = s.match(/^(\d+)$/);
  if (m) return parseInt(m[1], 10) * 60000;
  return 0;
}

function fireReminder(rem, late) {
  saveReminders(loadReminders().filter((r) => r.id !== rem.id));
  reminderTimers.delete(rem.id);
  if (!activeSock) return; // bot belum konek — akan bunyi saat start berikutnya
  const note = late ? ' (telat — bot sempat mati)' : '';
  activeSock.sendMessage(rem.jid, {
    text: `⏰ @${rem.from.split('@')[0]} ${rem.text}${note}`,
    mentions: [rem.from],
  }).catch((e) => log('gagal kirim reminder:', e.message));
}

function scheduleReminder(rem) {
  const delay = rem.dueAt - Date.now();
  if (delay <= 0) { fireReminder(rem, true); return; }
  const t = setTimeout(() => fireReminder(rem, false), Math.min(delay, 2147483647));
  reminderTimers.set(rem.id, t);
}

function scheduleAllReminders() {
  for (const t of reminderTimers.values()) clearTimeout(t);
  reminderTimers.clear();
  for (const rem of loadReminders()) scheduleReminder(rem);
}

const MENU = `Bot stiker calista 🤖
!steal — reply gambar/video, jadi stiker
!stext / !ttp <teks> — teks jadi stiker
!tr <lang> <teks> — translate, contoh: !tr en halo dunia
!tr <teks> — auto, id→en / lainnya→id
!dl <link> — download video TikTok/YouTube/IG/X
!mp3 <link> — download lagu MP3 dari YouTube
!ai <tanya> — tanya AI
!remind 10m <teks> — pengingat
!ping — cek bot online + uptime
!menu — lihat menu ini

Kirim gambar/video terus reply pakai !steal. Video/GIF maks 10 detik.`;

async function handleMessage(sock, msg) {
  if (!msg.message || msg.key.fromMe) return;
  if (msg.key.remoteJid === 'status@broadcast') return;

  const text = getText(msg).trim();
  if (!text) return;
  const prefix = text[0];
  if (prefix !== '!' && prefix !== '.') return;

  const [rawCmd, ...rest] = text.slice(1).trim().split(/\s+/);
  const cmd = (rawCmd || '').toLowerCase();
  const args = rest.join(' ');
  const jid = msg.key.remoteJid;
  const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: msg });

  try {
    if (cmd === 'menu' || cmd === 'help' || cmd === 'start') {
      await reply(MENU);
      return;
    }

    if (cmd === 'ping' || cmd === 'status') {
      const up = Math.floor(process.uptime());
      const h = Math.floor(up / 3600), m = Math.floor((up % 3600) / 60), s = up % 60;
      const mem = (process.memoryUsage().rss / 1024 / 1024).toFixed(0);
      await reply(`bot online ✅\nuptime: ${h}j ${m}m ${s}d\nmemori: ${mem} MB\nnode ${process.version}`);
      return;
    }

    if (cmd === 'steal' || cmd === 'sticker' || cmd === 's') {
      const found = findMedia(msg);
      if (!found) {
        await reply('reply gambar/video dulu, atau kirim gambar dengan caption !steal');
        return;
      }
      await reply('bentar, lagi dibikin…');
      const buf = await downloadMediaMessage(found.waMsg, 'buffer', {});
      const result = await convertToSticker(buf, found.media.type);
      if (result.error) {
        await reply(result.error);
        return;
      }
      await sock.sendMessage(jid, { sticker: result.sticker }, { quoted: msg });
      return;
    }

    if (cmd === 'stext' || cmd === 'text' || cmd === 'ttp') {
      if (!args) {
        await reply('contoh: !stext halo dunia');
        return;
      }
      const dir = mkTmp();
      try {
        const out = path.join(dir, 'out.webp');
        await textToSticker(args, out);
        const sticker = addExifToWebp(fs.readFileSync(out), PACK_NAME, PACK_AUTHOR);
        await sock.sendMessage(jid, { sticker }, { quoted: msg });
      } finally {
        cleanup(dir);
      }
      return;
    }
    if (cmd === 'tr' || cmd === 'translate') {
      // Bentuk: !tr <lang> <teks> | !tr <lang> (reply pesan) | !tr <teks> (auto)
      const parts = args.split(/\s+/).filter(Boolean);
      const first = (parts[0] || '').toLowerCase();
      let target = null;
      let textToTr = '';
      if (first && LANG_FLAGS[first] && parts.length === 1) {
        target = first; // !tr en — terjemahkan pesan yang di-reply
        textToTr = getQuotedText(msg);
      } else if (first && LANG_FLAGS[first]) {
        target = first;
        textToTr = parts.slice(1).join(' ');
      } else {
        textToTr = args; // bare: auto-detect
      }
      if (!textToTr) {
        await reply('contoh: !tr en halo dunia — atau reply pesan pakai !tr en');
        return;
      }
      if (textToTr.length > 1000) textToTr = textToTr.slice(0, 1000);
      let result = null;
      let source = '';
      if (target) {
        result = await translateText(textToTr, target);
        source = result?.detected || '';
      } else {
        // Auto: coba ke en dulu; kalau sumbernya bukan id, terjemahkan ke id.
        const firstTry = await translateText(textToTr, 'en');
        if (!firstTry) {
          await reply('gagal translate, coba lagi ya');
          return;
        }
        source = firstTry.detected || '';
        if (source === 'id') {
          result = firstTry;
          target = 'en';
        } else {
          result = await translateText(textToTr, 'id');
          target = 'id';
        }
      }
      if (!result) {
        await reply('gagal translate, coba lagi ya');
        return;
      }
      await reply(`${langLabel(source || 'auto')} → ${langLabel(target)}\n${result.translated}`);
      return;
    }

    if (cmd === 'dl' || cmd === 'download') {
      const url = (args.split(/\s+/)[0] || '').trim();
      if (!/^https?:\/\//i.test(url)) {
        await reply('contoh: !dl https://vt.tiktok.com/xxxxx');
        return;
      }
      await reply('bentar, lagi download…');
      const dir = mkTmp();
      try {
        const { file, size } = await ytDownload(url, dir, false);
        if (size > YTDLP_MAX_BYTES) {
          await reply('filenya kegedean (>100MB), nggak bisa dikirim');
          return;
        }
        try {
          await sock.sendMessage(jid, { video: fs.readFileSync(file), mimetype: 'video/mp4' }, { quoted: msg });
        } catch (e) {
          log('gagal kirim video:', e.message);
          await reply('gagal kirim, mungkin kegedean buat WhatsApp');
        }
      } catch (e) {
        log('gagal download:', e.message);
        await reply('gagal download, linknya nggak bisa diambil (mungkin diblokir)');
      } finally { cleanup(dir); }
      return;
    }

    if (cmd === 'mp3') {
      const url = (args.split(/\s+/)[0] || '').trim();
      if (!/^https?:\/\//i.test(url)) {
        await reply('contoh: !mp3 https://www.youtube.com/watch?v=xxxxx');
        return;
      }
      await reply('bentar, lagi download lagunya…');
      const dir = mkTmp();
      try {
        const { file, size } = await ytDownload(url, dir, true);
        if (size > YTDLP_MAX_BYTES) {
          await reply('filenya kegedean (>100MB), nggak bisa dikirim');
          return;
        }
        try {
          await sock.sendMessage(jid, { audio: fs.readFileSync(file), mimetype: 'audio/mpeg' }, { quoted: msg });
        } catch (e) {
          log('gagal kirim audio:', e.message);
          await reply('gagal kirim, mungkin kegedean buat WhatsApp');
        }
      } catch (e) {
        log('gagal download mp3:', e.message);
        await reply('gagal download, linknya nggak bisa diambil (mungkin diblokir)');
      } finally { cleanup(dir); }
      return;
    }

    if (cmd === 'ai') {
      if (!args) {
        await reply('contoh: !ai ibu kota Perancis apa?');
        return;
      }
      const answer = await askAI(args.slice(0, 500));
      if (!answer) {
        await reply('AI lagi nggak bisa, coba lagi nanti');
        return;
      }
      await reply(answer.slice(0, 1500));
      return;
    }

    if (cmd === 'remind' || cmd === 'ingatkan') {
      const parts = args.split(/\s+/).filter(Boolean);
      const ms = parseRemindTime(parts[0] || '');
      const text = parts.slice(1).join(' ');
      if (!ms || !text) {
        await reply('contoh: !remind 10m beli pulsa');
        return;
      }
      if (ms > 24 * 3600000) {
        await reply('maksimal 24 jam ya');
        return;
      }
      const list = loadReminders();
      if (list.length >= MAX_REMINDERS) {
        await reply('pengingat penuh (maks 20), tunggu ada yang bunyi dulu');
        return;
      }
      const from = msg.key.participant || msg.key.remoteJid;
      const rem = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        jid,
        text,
        from,
        dueAt: Date.now() + ms,
        createdAt: Date.now(),
      };
      list.push(rem);
      saveReminders(list);
      scheduleReminder(rem);
      const mins = Math.round(ms / 60000);
      const when = mins >= 60
        ? `${Math.floor(mins / 60)} jam ${mins % 60} menit`
        : `${mins} menit`;
      await reply(`oke, diingetin ${when} lagi ⏰`);
      return;
    }

    // perintah lain: diam saja
  } catch (err) {
    log('gagal proses perintah', cmd, err?.message || err);
    try { await reply('gagal, coba lagi ya'); } catch { /* abaikan */ }
  }
}

// ---------- koneksi ----------
async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: ['calista-sticker-bot', 'Chrome', '120.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);
  activeSock = sock;
  scheduleAllReminders();

  // Pairing pakai kode (tanpa scan QR): jalankan dengan PAIRING_NUMBER=62xxxx
  if (!state.creds.registered && process.env.PAIRING_NUMBER) {
    const num = process.env.PAIRING_NUMBER.replace(/\D/g, '');
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(num);
        log('KODE PAIRING WA (masukkan di WA Bisnis > Perangkat tertaut > Tautkan dengan nomor telepon):', code);
      } catch (e) {
        log('gagal minta kode pairing:', e?.message || e);
      }
    }, 3000);
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr && !process.env.PAIRING_NUMBER) {
      log('Scan QR ini pakai nomor WA Bisnis cadangan:');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      log('koneksi putus, kode:', code);
      if (code === DisconnectReason.loggedOut) {
        log('logout. hapus sesi lama, minta QR baru…');
        try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch { /* abaikan */ }
      }
      setTimeout(start, 3000);
    }
    if (connection === 'open') log('bot online ✅');
  });

  sock.ev.on('messages.upsert', async ({ type, messages }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      // jangan ditunggu — download bisa lama, pesan lain tetap jalan
      handleMessage(sock, msg).catch((e) => log('gagal handle pesan:', e?.message || e));
    }
  });
}

process.on('SIGINT', () => { log('mati…'); process.exit(0); });
process.on('SIGTERM', () => { log('mati…'); process.exit(0); });

start().catch((err) => {
  log('gagal start:', err?.message || err);
  process.exit(1);
});
