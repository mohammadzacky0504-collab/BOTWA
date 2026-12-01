const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_NUMBER = '62895638691054';

// Folder penyimpanan sementara & sesi login WA
const uploadDir = path.join(__dirname, 'uploads');
const authDir = path.join(__dirname, 'auth_info');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Fallback jika index.html sejajar dengan server.js di folder root
app.get('/', (req, res) => {
  const rootIndex = path.join(__dirname, 'index.html');
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  res.send('UNRLWEB Server Aktif');
});

// Konfigurasi upload file (maksimal 80 MB)
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const unique = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, unique + path.extname(file.originalname));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 80 * 1024 * 1024 }
});

// Antrean media sementara (token sekali pakai + non-retention 24 jam)
const pendingMedia = new Map();
let sock;
let isBotConnected = false;

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  console.log(`[BOT] Menggunakan WA v${version.join('.')} (Latest: ${isLatest})`);

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    printQRInTerminal: false,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 30000
  });

  let pairingRequested = false;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // Minta pairing code setelah socket siap agar tidak kena error 428
    if ((connection === 'connecting' || qr) && !sock.authState.creds.registered && !pairingRequested) {
      pairingRequested = true;
      console.log('[BOT] Menyiapkan pairing code, tunggu 5 detik...');
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(BOT_NUMBER);
          console.log(`\n========================================`);
          console.log(`KODE PAIRING WA LU: ${code}`);
          console.log(`========================================\n`);
        } catch (err) {
          pairingRequested = false;
          console.error('[BOT] Gagal minta pairing code:', err.message);
        }
      }, 5000);
    }

    if (connection === 'open') {
      isBotConnected = true;
      console.log('[BOT] Terhubung ke WhatsApp! Siap kirim Story HD.');
    } else if (connection === 'close') {
      isBotConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log(`[BOT] Koneksi terputus (Kode: ${statusCode})`);

      if (statusCode !== DisconnectReason.loggedOut) {
        console.log('[BOT] Mencoba menyambung ulang dalam 5 detik...');
        setTimeout(startBot, 5000);
      } else {
        console.log('[BOT] Sesi logout (401). Jalankan: rm -rf auth_info lalu node server.js');
      }
    }
  });

  // Terima pesan token dari user dan kirim media tanpa kompresi
  sock.ev.on('messages.upsert', async ({ messages }) => {
    const msg = messages[0];
    if (!msg.message || msg.key.fromMe) return;

    const sender = msg.key.remoteJid;
    const text = (
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      ''
    ).trim().toUpperCase();

    if (pendingMedia.has(text)) {
      const videoData = pendingMedia.get(text);
      pendingMedia.delete(text); // Token sekali pakai langsung hangus

      try {
        await sock.sendMessage(sender, { text: '⏳ Lagi ngirim file HD lu tanpa kompresi...' });

        if (videoData.mimetype.startsWith('image/')) {
          await sock.sendMessage(sender, {
            image: { url: videoData.filePath },
            caption: videoData.caption || ''
          });
        } else {
          await sock.sendMessage(sender, {
            video: { url: videoData.filePath },
            caption: videoData.caption || ''
          });
        }

        // Hapus file fisik setelah terkirim
        setTimeout(() => {
          if (fs.existsSync(videoData.filePath)) fs.unlinkSync(videoData.filePath);
        }, 10000);
      } catch (err) {
        console.error('[BOT] Gagal kirim media:', err);
        await sock.sendMessage(sender, { text: '❌ Gagal ngirim file, coba upload ulang di web.' });
      }
    }
  });
}

// Endpoint status bot (online/offline)
app.get('/api/status', (req, res) => {
  res.json({ connected: isBotConnected, botNumber: BOT_NUMBER });
});

// Endpoint upload media dari UNRL STORY
app.post('/upload', upload.single('media'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, message: 'File tidak ditemukan!' });
  }

  const token = 'UNRL-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const caption = req.body.caption || '';

  pendingMedia.set(token, {
    filePath: req.file.path,
    mimetype: req.file.mimetype,
    caption,
    createdAt: Date.now()
  });

  res.json({
    success: true,
    token,
    botNumber: BOT_NUMBER,
    message: `Kirim kode ${token} ke WA Bot`
  });
});

// Pembersih otomatis file & token kadaluarsa (24 jam)
setInterval(() => {
  const now = Date.now();
  const maxAge = 24 * 60 * 60 * 1000;
  for (const [token, data] of pendingMedia.entries()) {
    if (now - data.createdAt > maxAge) {
      if (fs.existsSync(data.filePath)) fs.unlinkSync(data.filePath);
      pendingMedia.delete(token);
    }
  }
}, 60 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`[WEB] Server UNRLWEB jalan di http://localhost:${PORT}`);
  startBot();
});
