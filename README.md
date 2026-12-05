# WhatsApp Personal Assistant Bot

Bot WhatsApp personal assistant dengan arsitektur multi-fitur. Setiap grup hanya bisa menggunakan 1 fitur (exclusive binding). Dibangun dengan [Baileys](https://github.com/WhiskeySockets/Baileys) dan SQLite.

## Fitur Tersedia

### debt-tracker
Pencatat utang antar anggota grup.
- 📝 Catat utang ke anggota grup
- 💰 Bayar utang (parsial maupun lunas)
- 📊 Lihat status utang (per user atau semua)
- 🗑️ Batalkan/ubah catatan utang atau pembayaran
- 👤 Daftar dengan nama panggilan
- 🤖 AI query seputar data utang

### yt-subs-reminder
Pengingat tagihan YouTube Premium Family.
- 📅 Auto-billing setiap tgl 14 (kurangi saldo 31rb/member)
- 💰 Topup saldo member
- 📊 Lihat saldo & riwayat transaksi
- 👥 Manage member (CRUD + link WA user)
- ⚠️ Mention otomatis jika saldo minus saat billing

## Arsitektur

Bot menggunakan **feature-based architecture**:
- **1 grup = 1 fitur** — setiap grup hanya bisa menggunakan 1 fitur pada satu waktu
- **`.assist`** — satu-satunya global command (super admin only) untuk manage fitur per grup
- **Feature gate** — grup tanpa fitur aktif akan silent ignore semua command
- **Scheduler** — infrastruktur cron job per fitur (croner)

## Prasyarat

- Node.js v22.12+
- npm
- Nomor WhatsApp aktif (untuk scan QR)

## Instalasi

```bash
cd wa-bot-debt-tracker
npm install
cp .env.example .env
# Edit .env — isi SUPER_ADMIN_USER_ID
npm start
```

## Konfigurasi

| Variable | Wajib? | Default | Deskripsi |
|----------|--------|---------|-----------|
| `SUPER_ADMIN_USER_ID` | ❌ | — | `users.id` dari database. Diperlukan untuk `.assist` command. |
| `AI_ENABLED` | ❌ | `false` | Aktifkan fitur AI |
| `AI_PROVIDER` | ❌ | `ollama` | Provider AI |
| `AI_MODEL` | ❌ | `llama3.2` | Model AI |
| `AI_API_URL` | ❌ | `http://localhost:11434/v1` | Base URL API |
| `AI_API_KEY` | ❌ | — | API key (kosongkan untuk Ollama) |
| `WA_PAIRING_NUMBER` | ❌ | — | Nomor WA bot sendiri (mis. `628123456789`). Diisi → tautkan pakai kode pairing yang dikirim ke Telegram (tanpa layar kedua); kosong → QR |
| `NOTIFY_TELEGRAM_TOKEN` | ❌ | — | Token bot Telegram untuk notifikasi & kirim QR jarak jauh |
| `NOTIFY_TELEGRAM_CHAT_ID` | ❌ | — | Chat ID Telegram penerima alert |

> Catatan AI: model harus mendukung OpenAI-style function calling (contoh: `deepseek-chat`, `llama3.1`, `qwen2.5`). AI memanggil tools read-only ke database via `src/features/debt-tracker/ai-tools.js` — tidak ada dump data ke context.

## Penggunaan

### Operasional Bot

`bot.sh` adalah wrapper systemd `--user`. Pertama kali `start`, ia akan auto-install unit file di `~/.config/systemd/user/wa-bot.service`. Setelah itu bot auto-restart kalau crash, dan (dengan `enable`) auto-start saat boot.

| Command | Deskripsi |
|---------|-----------|
| `./bot.sh start` | Install unit (sekali) + start bot |
| `./bot.sh stop` | Stop bot |
| `./bot.sh restart` | Restart bot |
| `./bot.sh status` | Systemd state, linger, log app terbaru |
| `./bot.sh enable` | Aktifkan auto-start saat boot (memanggil `sudo loginctl enable-linger`) |
| `./bot.sh disable` | Matikan auto-start saat boot |
| `./bot.sh logs` | Tail `data/logs/<today>.log` + `bot-console.log` |
| `./bot.sh tail` | Follow `data/logs/bot-console.log` |
| `./bot.sh journal` | 100 baris terakhir dari `journalctl --user -u wa-bot.service` |
| `./bot.sh foreground` | Jalankan `node` langsung — dipakai untuk first-time QR scan |
| `./bot.sh uninstall` | Stop + hapus unit file |

Log penting:
- App log harian: `data/logs/YYYY-MM-DD.log`
- Output stdout/stderr (termasuk QR): `data/logs/bot-console.log`
- Unit file: `~/.config/systemd/user/wa-bot.service`

### Recovery saat WA disconnect / auth expired

Koneksi WhatsApp tersambung ulang sendiri di dalam proses (`src/core/whatsapp.js`, backoff s/d 60 detik); Telegram baru diberi tahu kalau putusnya lebih dari 2 menit. Proses hanya exit non-zero pada `uncaughtException`/`unhandledRejection`, lalu systemd respawn dalam 10 detik. Kalau perangkat tertaut dihapus dari HP (logout), sesi `data/baileys_auth/` dihapus otomatis dan QR baru dikirim — lihat Telegram notifier di bawah.

### Telegram notifier (re-scan QR jarak jauh)

Saat sesi WA mati & butuh QR baru, bot mengirim QR sebagai PNG ke chat Telegram yang dikonfigurasi. QR berlaku ±1 menit; kalau terlewat, QR berikutnya dikirim setelah 5, 15, 30, lalu 60 menit (supaya Telegram tidak kebanjiran). `./bot.sh restart` langsung memunculkan QR baru.

Setup:
1. Chat `@BotFather` → `/newbot` → catat token.
2. Chat bot baru itu dari HP-mu, kirim apapun.
3. `curl "https://api.telegram.org/bot<TOKEN>/getUpdates"` → cari `chat.id`.
4. Isi `.env`:
   ```env
   NOTIFY_TELEGRAM_TOKEN=12345:ABC...
   NOTIFY_TELEGRAM_CHAT_ID=987654321
   ```

Kalau `WA_PAIRING_NUMBER` diisi, yang dikirim bukan QR tapi **kode tautan 8 karakter**: di HP nomor bot buka WhatsApp → Perangkat tertaut → Tautkan perangkat → *Tautkan dengan nomor telepon saja*, lalu masukkan kode — tidak perlu layar kedua.

Tanpa `WA_PAIRING_NUMBER`, saat QR muncul di Telegram-mu butuh **layar kedua** (tablet, HP lain, atau laptop teman) untuk menampilkan PNG QR sambil kamu scan dari WhatsApp di HP utama (Linked Devices → Link a Device).

Notifier disable otomatis kalau dua env var tsb kosong — bot tetap jalan, alert hanya muncul di log lokal.

### Scheduled job yang gagal

Job yang melempar exception **tidak** menulis `scheduled_runs` dan tidak di-log sebagai `completed` — supaya job gagal tidak terlihat seperti sukses saat log diperiksa. Errornya di-log dan dikirim ke Telegram lewat `alertJobFailure()`.

Khusus `yt-billing`: pemotongan saldo dan pengiriman pengumuman adalah dua tahap terpisah. Kalau saldo sudah terpotong tapi pengumuman gagal terkirim, job melempar exception dengan daftar grup yang gagal — jadi jangan pakai `.billing` manual untuk "mengulang", karena guard "sudah dilakukan bulan ini" akan menolaknya dan saldo memang sudah terpotong.

Pengiriman terjadwal memakai `client.sendMessage(groupId, text, { mentions })`, yang melempar error kalau pesan tidak terkirim (mis. WhatsApp sedang terputus).

### ID user: LID

User disimpan dengan LID WhatsApp (`<angka>@lid`, kolom `users.wa_user_id` dan `yt_members.wa_user_id`), bukan nomor telepon. Kalau WhatsApp masih mengirim nomor telepon (`@s.whatsapp.net`) untuk pengirim atau mention, adapter memetakannya ke LID lewat mapping Baileys; kalau mapping belum ada, log berisi `No LID known for …` dan user itu terbaca sebagai belum terdaftar.

### Setup Awal

1. Jalankan `./bot.sh foreground`, scan QR code
2. Tambahkan bot ke grup WhatsApp
3. Daftar sebagai user: `.daftar <nama>`
4. Cek database untuk `users.id` Anda, masukkan ke `.env` sebagai `SUPER_ADMIN_USER_ID`
5. Restart bot dengan `./bot.sh restart`
6. Di grup, jalankan: `.assist set debt-tracker`

### Command Global

| Command | Akses | Deskripsi |
|---------|-------|-----------|
| `.assist status` | Super admin | Lihat fitur aktif di grup |
| `.assist set <feature>` | Super admin | Aktifkan fitur di grup |
| `.assist none` | Super admin | Hapus fitur dari grup |

### Command debt-tracker

| Command | Deskripsi |
|---------|-----------|
| `.daftar <nama>` | Daftar ke bot |
| `.rename <nama>` | Ganti nama |
| `.utang @user <jumlah> [ket]` | Catat utang |
| `.utangnya @user <jumlah> [ket]` | Catat utang dari user |
| `.bayar @user <jumlah> [ket]` | Bayar utang |
| `.bayarin @userX ke @userY <jumlah> [ket]` | Bayarkan utang user lain |
| `.lunas @user` | Lunas semua utang |
| `.lunasin @userX ke @userY [ket]` | Lunasi utang user lain |
| `.status [@user]` | Lihat status utang |
| `.batal <id>` | Batalkan catatan (D1/P1) |
| `.ubah <id> <jumlah> [ket]` | Ubah jumlah |
| `.help` | Tampilkan bantuan |
| `.ai <prompt>` | Tanya AI (jika enabled) |

### Command yt-subs-reminder

| Command | Akses | Deskripsi |
|---------|-------|-----------|
| `.saldo` | Semua | Lihat saldo semua member |
| `.tsx [n]` | Semua | Riwayat transaksi (default 3, maks 8) |
| `.help` | Semua | Tampilkan bantuan |
| `.topup @user <nominal>` | Super admin | Tambah saldo member |
| `.member new @user <nama>` | Super admin | Tambah member |
| `.member edit-name <lama> <baru>` | Super admin | Ganti nama member |
| `.member edit-user <nama> @user/me` | Super admin | Link WA user |
| `.member remove @user` | Super admin | Hapus member |

### Format Jumlah

| Format | Contoh | Hasil |
|--------|--------|-------|
| Biasa | `10000` | 10.000 |
| Titik ribuan | `10.000` | 10.000 |
| Ribuan (k/rb) | `2k`, `3rb` | 2.000, 3.000 |
| Jutaan (jt/juta/m) | `4jt`, `5m` | 4.000.000, 5.000.000 |
| Miliaran (mil/miliar) | `2mil` | 2.000.000.000 |
| Koma desimal | `1,5rb` | 1.500 |
| Slang Hokkien | `goceng`, `ceban`, `cepek` | 5.000, 10.000, 100.000 |

## Struktur Project

```
wa-bot-debt-tracker/
├── bot.sh                          # Helper start/stop/logs/QR foreground
├── package.json
├── .env.example
├── src/
│   ├── index.js                    # Entry point
│   ├── config.js                   # App configuration
│   ├── core/
│   │   ├── db.js                   # SQLite init + shared schema
│   │   ├── router.js               # Message routing + feature gate
│   │   ├── feature-loader.js       # Auto-discover features
│   │   ├── scheduler.js            # Cron job runner (croner)
│   │   ├── rate-limiter.js         # In-memory rate limiter
│   │   └── logger.js               # File + terminal logger
│   ├── commands/
│   │   └── assist.js               # Global command (super admin)
│   ├── shared/
│   │   └── parser.js               # Command & amount parsing
│   ├── utils/
│   │   └── ai.js                   # OpenAI-compatible client
│   └── features/
│       ├── debt-tracker/
│       │   ├── index.js            # Feature manifest
│       │   ├── schema.js           # debts + payments tables
│       │   ├── utils.js            # Balance calculations
│       │   └── commands/           # All debt-tracker commands
│       └── yt-subs-reminder/
│           ├── index.js            # Feature manifest + billing scheduler
│           ├── schema.js           # yt_members + yt_transactions tables
│           └── commands/           # member, topup, saldo, tsx, help
└── data/
    ├── tracker.db                  # SQLite database
    ├── logs/                       # Daily app logs + bot-console.log
    ├── bot.pid                     # PID managed mode dari bot.sh
    └── baileys_auth/               # Sesi WhatsApp (Baileys multi-file auth)
```

## Menambah Fitur Baru

Buat folder di `src/features/<nama-fitur>/` dengan `index.js` yang mengekspor:

```js
module.exports = {
  name: 'nama-fitur',
  description: 'Deskripsi fitur',
  initSchema(db) { /* CREATE TABLE IF NOT EXISTS ... */ },
  commands: {
    command_name: { handler, requiresRegistration, rateLimit, help },
  },
  schedules: [
    // { name: 'job-name', cron: '0 9 14 * *', tz: 'Asia/Jakarta', run: async (ctx) => {} }
  ],
};
```

Lalu assign ke grup via `.assist set nama-fitur`.

## Development

```bash
npm run dev    # Auto-restart via nodemon
npm test       # Unit test
```

## Teknologi

- **Baileys** — WhatsApp multi-device protocol (WebSocket, tanpa browser)
- **better-sqlite3** — SQLite synchronous driver
- **croner** — Cron scheduler (timezone-aware)
- **openai** — AI client (OpenAI-compatible)
- **qrcode / qrcode-terminal** — QR code ke Telegram (PNG) dan terminal
- **nodemon** — Auto-restart (dev)
