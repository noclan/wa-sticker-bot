# WA Sticker Bot 🤖

Bot WhatsApp pembuat stiker (Baileys). Jalan di nomor **WA Bisnis cadangan**,
kamu chat dia dari nomor utama.

## Perintah

| Perintah | Fungsi |
| --- | --- |
| `!steal` / `.sticker` | Reply gambar/video/GIF → stiker (video maks 10 detik) |
| `!stext` / `!ttp <teks>` | Teks jadi stiker |
| `!tr <lang> <teks>` | Translate, contoh: `!tr en halo dunia` |
| `!tr <lang>` | Reply pesan → translate pesan itu ke `<lang>` |
| `!tr <teks>` | Auto: id→en, bahasa lain→id |
| `!dl <link>` | Download video TikTok/YouTube/IG/X (maks 100 MB) |
| `!mp3 <link>` | Download lagu MP3 dari YouTube |
| `!ai <tanya>` | Tanya AI (jawab singkat, bahasa Indonesia) |
| `!remind 10m <teks>` | Pengingat (m = menit, h = jam; maks 20, tersimpan) |
| `!ping` | Cek bot online, uptime, memori |
| `!menu` / `!help` | Lihat menu |

Kirim gambar/video terus reply pakai `!steal`, atau kirim gambar dengan
caption `!steal`. Pack name stiker: **calista**, author: **stos**.

## Pasang di server (Altare sandbox, Debian 13)

Server sudah disiapkan: Node.js, git, ffmpeg, pm2 terpasang. Tambah yt-dlp
(untuk `!dl` dan `!mp3`) dan font sistem (untuk stiker teks):

```bash
apt install -y fonts-dejavu-core
curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
chmod +x /usr/local/bin/yt-dlp
yt-dlp --version
```

Lalu pasang botnya:

```bash
git clone https://github.com/noclan/wa-sticker-bot.git wa-sticker-bot
cd wa-sticker-bot
npm ci
pm2 start ecosystem.config.js
pm2 logs wa-sticker-bot
```

## Scan QR pertama kali

1. Jalankan bot seperti di atas.
2. Di log (`pm2 logs`) muncul QR code.
3. Scan QR itu pakai **nomor WA Bisnis cadangan** (bukan nomor utama).
4. Setelah tersambung, log menampilkan `bot online ✅`.
5. Tes dari nomor utama: kirim gambar ke nomor bot, reply `!steal`.

**Kalau QR susah di-scan** (tampil di HP yang sama dengan WA-nya), pakai kode
pairing: `pm2 delete wa-sticker-bot` lalu
`PAIRING_NUMBER=62xxxxxxxxxx pm2 start ecosystem.config.js`. Bot mencetak kode
8 karakter di log; masukkan di WA Bisnis → Perangkat tertaut → Tautkan
perangkat → "Tautkan dengan nomor telepon".

Sesi login tersimpan di folder `auth/` (sudah di-`.gitignore`, jangan
di-commit). Kalau logout, bot otomatis hapus sesi lama dan menampilkan QR baru.

## Perintah berguna

```bash
pm2 logs wa-sticker-bot     # lihat log + QR
pm2 restart wa-sticker-bot  # restart bot
pm2 stop wa-sticker-bot     # stop bot
```

> Kalau sandbox di-restart, jalankan lagi `pm2 start ecosystem.config.js`
> dari dalam folder `wa-sticker-bot`.

## Catatan

- Stiker statis 512×512 WebP, video/GIF jadi stiker animasi (maks 10 detik,
  maks ~950 KB — kalau kegedean bot otomatis coba kualitas lebih rendah).
- Teks dirender dengan font DejaVu Sans Bold sistem (`fonts-dejavu-core`,
  fallback ke `assets/` kalau ada).
- Translate pakai Google Translate gratis (tanpa key) — kalau Google
  membatasi IP server, perintah `!tr` akan membalas gagal.
- AI pakai Pollinations gratis (tanpa key), batas 100 jawaban/hari per IP —
  kalau habis, `!ai` membalas gagal sampai reset tengah malam UTC.
- Download pakai yt-dlp, maks 100 MB. TikTok kadang diblokir dari IP
  server tertentu — kalau gagal, bot membalas pesan gagal, tidak crash.
- Bot membalas di chat 1:1 maupun grup, tapi mengabaikan status broadcast
  dan pesannya sendiri.
- Pengingat tersimpan di `reminders.json` (sudah di-`.gitignore`) jadi
  tetap bunyi walau bot di-restart; yang telat bunyi dengan catatan telat.
