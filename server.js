const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_NUMBER = '62895638691054';

// Pastikan folder uploads ada
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Melayani file statis dari folder public maupun root folder proyek
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

// Konfigurasi Multer (Max 80 MB)
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const uniqueName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${path.extname(file.originalname)}`;
    cb(null, uniqueName);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 80 * 1024 * 1024 } // 80 MB
});

const tokenStore = new Map();
let sock;
let isConnected = false;

// Koneksi WhatsApp Baileys
async function connectToWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info');
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    auth: state,
    browser: Browsers.ubuntu('Chrome'),
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 0,
    keepAliveIntervalMs: 10000,
    syncFullHistory: false
  });

  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(BOT_NUMBER);
        console.log(`\n========================================`);
        console.log(`KODE PAIRING WA (${BOT_NUMBER}): ${code}`);
        console.log(`========================================\n`);
      } catch (err) {
        console.error('Gagal request pairing code:', err.message);
      }
    }, 4000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'close') {
      isConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log('Koneksi terputus, kode:', statusCode);
      if (statusCode !== DisconnectReason.loggedOut) {
        setTimeout(connectToWhatsApp, 3000);
      } else {
        console.log('Sesi logout. Hapus folder auth_info lalu jalankan ulang.');
      }
    } else if (connection === 'open') {
      isConnected = true;
      console.log('Bot UNRLWEB berhasil terhubung ke WhatsApp!');
    }
  });

  // Listener pesan masuk (deteksi one-time token)
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    const msg = messages[0];
    if (!msg.message || msg.key.fromMe) return;

    const sender = msg.key.remoteJid;
    const text = (
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      ''
    ).trim();

    if (tokenStore.has(text)) {
      const videoData = tokenStore.get(text);
      tokenStore.delete(text); // Hanguskan token (single-use)

      try {
        await sock.sendMessage(sender, { text: 'Token valid! Mengirim media HD tanpa kompresi...' });

        if (videoData.mimeType && videoData.mimeType.startsWith('image/')) {
          await sock.sendMessage(sender, {
            image: { url: videoData.filePath },
            caption: videoData.caption || ''
          });
        } else {
          await sock.sendMessage(sender, {
            video: { url: videoData.filePath },
            caption: videoData.caption || '',
            mimetype: 'video/mp4'
          });
        }
      } catch (err) {
        console.error('Gagal mengirim media:', err);
        await sock.sendMessage(sender, { text: 'Gagal mengirim media. Coba upload ulang.' });
      } finally {
        if (fs.existsSync(videoData.filePath)) {
          fs.unlinkSync(videoData.filePath);
        }
      }
    }
  });
}

// Endpoint status bot (mendukung semua variasi route & properti JSON)
app.get(['/api/status', '/status', '/bot-status'], (req, res) => {
  res.json({
    connected: isConnected,
    online: isConnected,
    ready: isConnected,
    status: isConnected ? 'online' : 'offline',
    botNumber: BOT_NUMBER
  });
});

// Endpoint upload (mendukung route /api/upload maupun /upload, dan field video/media/file)
const multiFieldUpload = upload.fields([
  { name: 'video', maxCount: 1 },
  { name: 'media', maxCount: 1 },
  { name: 'file', maxCount: 1 }
]);

app.post(['/api/upload', '/upload'], multiFieldUpload, (req, res) => {
  const uploadedFile =
    req.files?.video?.[0] ||
    req.files?.media?.[0] ||
    req.files?.file?.[0];

  if (!uploadedFile) {
    return res.status(400).json({ error: 'File tidak ditemukan atau melebihi batas 80 MB.' });
  }

  const token = `UNRL-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const caption = req.body.caption || '';

  tokenStore.set(token, {
    filePath: uploadedFile.path,
    mimeType: uploadedFile.mimetype,
    caption,
    createdAt: Date.now()
  });

  res.json({
    success: true,
    token,
    botNumber: BOT_NUMBER,
    message: 'Kirim token ini ke nomor bot WhatsApp.'
  });
});

// Auto-cleanup file sisa > 24 jam
setInterval(() => {
  const now = Date.now();
  const maxAge = 24 * 60 * 60 * 1000;
  for (const [token, data] of tokenStore.entries()) {
    if (now - data.createdAt > maxAge) {
      if (fs.existsSync(data.filePath)) {
        fs.unlinkSync(data.filePath);
      }
      tokenStore.delete(token);
    }
  }
}, 60 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`Server UNRLWEB berjalan di http://localhost:${PORT}`);
  connectToWhatsApp();
});