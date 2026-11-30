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

const tempDir = path.join(__dirname, 'temp');
if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir);

const tokenStore = new Map();

// Batasi ukuran upload maksimal 80 MB agar lolos kompresi server WA
const upload = multer({
    dest: tempDir,
    limits: { fileSize: 80 * 1024 * 1024 }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function cleanupToken(token) {
    const data = tokenStore.get(token);
    if (!data) return;
    clearTimeout(data.timer);
    if (fs.existsSync(data.filePath)) {
        fs.unlink(data.filePath, () => {});
    }
    tokenStore.delete(token);
}

// Endpoint Upload Tanpa Re-encode (100% Pertahankan 1080p 60fps Asli)
app.post('/upload', (req, res) => {
    upload.single('video')(req, res, (err) => {
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({ error: 'Ukuran video maksimal 80 MB agar tidak dikompres WA.' });
        }
        if (err || !req.file) {
            return res.status(400).json({ error: 'Gagal mengunggah video.' });
        }

        const token = 'UNRL-' + crypto.randomInt(1000, 9999);
        const ext = path.extname(req.file.originalname) || '.mp4';
        const finalPath = path.join(tempDir, `${token}${ext}`);

        fs.renameSync(req.file.path, finalPath);

        // Auto-delete 15 menit jika kode tidak pernah diklaim
        const timer = setTimeout(() => cleanupToken(token), 15 * 60 * 1000);
        tokenStore.set(token, { filePath: finalPath, timer });

        res.json({
            token,
            waLink: `https://wa.me/${BOT_NUMBER}?text=${encodeURIComponent(token)}`
        });
    });
});

// Inisialisasi Bot WhatsApp (Baileys v7 + Pairing Code)
async function startBot() {
    const authFolder = path.join(__dirname, 'auth_session');
    const { state, saveCreds } = await useMultiFileAuthState(authFolder);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        browser: Browsers.macOS('Chrome'),
        syncFullHistory: false
    });

    let pairingRequested = false;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
        if (connection === 'connecting' && !sock.authState.creds.registered && !pairingRequested) {
            pairingRequested = true;
            setTimeout(async () => {
                try {
                    const code = await sock.requestPairingCode(BOT_NUMBER);
                    console.log(`\n=== KODE PAIRING WA BOT: ${code} ===\n`);
                } catch (err) {
                    console.error('Gagal meminta pairing code:', err.message);
                    pairingRequested = false;
                }
            }, 2000);
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            console.log(`Koneksi terputus (kode: ${statusCode}).`);

            if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                console.log('Sesi 401 terdeteksi. Membersihkan auth_session & membuat kode baru...');
                fs.rmSync(authFolder, { recursive: true, force: true });
                pairingRequested = false;
                setTimeout(() => startBot(), 2000);
            } else {
                pairingRequested = false;
                startBot();
            }
        } else if (connection === 'open') {
            console.log('Bot WhatsApp aktif! Siap kirim 1080p 60fps tanpa kompresi.');
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message) return;

        const sender = msg.key.remoteJid;
        const text = (
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            ''
        ).trim().toUpperCase();

        if (text) console.log(`[PESAN MASUK] Dari: ${sender} | Isi: ${text}`);

        // Izinkan chat dari nomor sendiri khusus untuk token UNRL-
        if (msg.key.fromMe && !text.startsWith('UNRL-')) return;

        if (tokenStore.has(text)) {
            const { filePath } = tokenStore.get(text);
            console.log(`Token ${text} valid! Mengirim video ke ${sender}...`);

            // Balasan konfirmasi instan sebelum upload video selesai
            await sock.sendMessage(sender, {
                text: '⏳ Token valid! Sedang mengirim video 1080p 60fps, mohon tunggu sebentar...'
            }, { quoted: msg });

            try {
                await sock.sendMessage(sender, {
                    video: { url: filePath },
                    mimetype: 'video/mp4',
                    caption: '1080p 60fps Original — Tinggal Forward ke Story WA.'
                }, { quoted: msg });

                cleanupToken(text);
                console.log(`Token ${text} terkirim utuh & file dihapus.`);
            } catch (sendErr) {
                console.error('Gagal mengirim video:', sendErr);
                await sock.sendMessage(sender, {
                    text: '❌ Gagal mengirim video. Silakan unggah ulang di web.'
                }, { quoted: msg });
            }
        }
    });
}

app.listen(PORT, '0.0.0.0', () => {
    console.log(`Web server aktif di http://localhost:${PORT}`);
    startBot();
});
