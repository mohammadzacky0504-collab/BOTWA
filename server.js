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
  DisconnectReason,
  Browsers
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_NUMBER = '62895638691054';

const uploadDir = path.join(__dirname, 'uploads');
const authDir = path.join(__dirname, 'auth_info');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  const rootIndex = path.join(__dirname, 'index.html');
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  res.send('UNRLWEB Server Aktif');
});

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
    browser: Browsers.macOS('Desktop'),
    printQRInTerminal: true // Pakai QR langsung biar anti-405
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n[BOT] SCAN QR CODE DI ATAS PAKAI WHATSAPP LU SEKARANG!\n');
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
      pendingMedia.delete(text);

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

app.get('/api/status', (req, res) => {
  res.json({ connected: isBotConnected, botNumber: BOT_NUMBER });
});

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
