const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_PHONE_NUMBER = '62895638691054';
const MAX_FILE_SIZE = 80 * 1024 * 1024; // 80 MB
const TOKEN_TTL_MS = 15 * 60 * 1000; // Kedaluwarsa otomatis 15 menit

const TEMP_DIR = path.join(__dirname, 'temp');
const PUBLIC_DIR = path.join(__dirname, 'public');
const AUTH_DIR = path.join(__dirname, 'auth_session');

if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });
if (!fs.existsSync(PUBLIC_DIR)) fs.mkdirSync(PUBLIC_DIR, { recursive: true });

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(PUBLIC_DIR));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, TEMP_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || '.bin';
    cb(null, `unrl_${Date.now()}_${Math.floor(Math.random() * 1000)}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/')) {
      cb(null, true);
    } else {
      cb(new Error('Format tidak didukung. Gunakan foto (JPG/PNG/WebP) atau video (MP4/MOV).'));
    }
  }
});

// Penyimpanan token aktif: token -> { filePath, originalName, mimetype, isImage, caption, createdAt }
const pendingMedia = new Map();

let sock = null;
let isBotConnected = false;
let isPairingRequested = false;

function generateToken() {
  let token;
  do {
    token = 'UNRL-' + Math.floor(1000 + Math.random() * 9000);
  } while (pendingMedia.has(token));
  return token;
}

function cleanupFile(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch (err) {
    console.error('Gagal menghapus file sementara:', err.message);
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [token, data] of pendingMedia.entries()) {
    if (now - data.createdAt > TOKEN_TTL_MS) {
      cleanupFile(data.filePath);
      pendingMedia.delete(token);
      console.log(`[CLEANUP] Token kedaluwarsa dihapus: ${token}`);
    }
  }
}, 5 * 60 * 1000);

// Endpoint Status Bot Real-Time untuk Web
app.get('/status', (_req, res) => {
  res.json({
    online: isBotConnected,
    botNumber: BOT_PHONE_NUMBER
  });
});

// Endpoint Upload Foto atau Video + Caption Kustom
app.post('/upload', (req, res) => {
  upload.single('media')(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Ukuran file melebihi batas 80 MB.' });
      }
      return res.status(400).json({ error: err.message });
    }
    if (err) {
      return res.status(400).json({ error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'File foto atau video tidak ditemukan.' });
    }

    const customCaption = (req.body.caption || '').trim();
    const isImage = req.file.mimetype.startsWith('image/');
    const token = generateToken();

    pendingMedia.set(token, {
      filePath: req.file.path,
      originalName: req.file.originalname || `UNRL_${token}`,
      mimetype: req.file.mimetype,
      isImage,
      caption: customCaption,
      createdAt: Date.now()
    });

    console.log(`[UPLOAD] Token ${token} (${isImage ? 'FOTO' : 'VIDEO'}) | File: ${req.file.originalname} | Caption: "${customCaption}"`);
    return res.json({ token, type: isImage ? 'image' : 'video' });
  });
});

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    browser: Browsers.macOS('Chrome'),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false
  });

  sock.ev.on('creds.update', saveCreds);

  if (!sock.authState.creds.registered && !isPairingRequested) {
    isPairingRequested = true;
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(BOT_PHONE_NUMBER);
        const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
        console.log(`\n========================================`);
        console.log(`=== KODE PAIRING WA BOT: ${formatted} ===`);
        console.log(`========================================\n`);
      } catch (err) {
        isPairingRequested = false;
        console.error('Gagal meminta Pairing Code:', err.message);
      }
    }, 3000);
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      isBotConnected = true;
      isPairingRequested = false;
      console.log('Bot WhatsApp aktif! Siap kirim Foto & Video HD tanpa kompresi.');
    }

    if (connection === 'close') {
      isBotConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log(`Koneksi terputus kode ${statusCode || 'unknown'}`);

      if (statusCode === DisconnectReason.loggedOut) {
        console.log('Sesi WhatsApp logout. Hapus folder auth_session lalu jalankan ulang.');
      } else if (statusCode === 440) {
        console.log('Terdeteksi konflik sesi ganda (440). Hentikan proses node lain sebelum restart.');
      } else {
        setTimeout(() => startBot(), 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message) continue;

      const senderJid = msg.key.remoteJid;
      if (!senderJid || senderJid === 'status@broadcast') continue;

      const text = (
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        ''
      ).trim();

      const match = text.toUpperCase().match(/\bUNRL-\d{4}\b/);
      if (!match) continue;

      const token = match[0];
      const mediaData = pendingMedia.get(token);

      if (!mediaData) {
        await sock.sendMessage(senderJid, {
          text: `❌ Token *${token}* tidak ditemukan atau sudah kedaluwarsa (batas 15 menit). Silakan unggah ulang di web.`
        });
        continue;
      }

      pendingMedia.delete(token);

      try {
        const label = mediaData.isImage ? 'foto HD' : 'video 1080p 60fps';
        await sock.sendMessage(senderJid, {
          text: `⏳ Token valid! Mengirim ${label} tanpa kompresi...`
        });

        if (mediaData.isImage) {
          await sock.sendMessage(senderJid, {
            image: { url: mediaData.filePath },
            mimetype: mediaData.mimetype || 'image/jpeg',
            caption: mediaData.caption || ''
          });
        } else {
          await sock.sendMessage(senderJid, {
            video: { url: mediaData.filePath },
            mimetype: 'video/mp4',
            caption: mediaData.caption || ''
          });
        }

        console.log(`[SENT] Token ${token} (${mediaData.isImage ? 'FOTO' : 'VIDEO'}) terkirim ke ${senderJid}`);
      } catch (err) {
        console.error(`[ERROR] Gagal mengirim media ${token}:`, err.message);
        await sock.sendMessage(senderJid, {
          text: '⚠️ Terjadi gangguan saat mengirim media. Silakan unggah ulang dan coba kembali.'
        });
      } finally {
        cleanupFile(mediaData.filePath);
      }
    }
  });
}

app.listen(PORT, () => {
  console.log(`Server UNRL STORY berjalan di http://localhost:${PORT}`);
  startBot();
});
