// ─── LIVE Studio — Server tổng ─────────────────────────────────────────────
// Chạy: node studio-server.js
// Gộp toàn bộ API của auction (giữ nguyên logic cũ) + quản lý Script (file .txt thật)
// Cần (để kết nối TikTok thật): npm install tiktok-live-connector

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 3000;
const ROOT = __dirname;
const SCRIPTS_DIR = path.join(ROOT, 'scripts');
if (!fs.existsSync(SCRIPTS_DIR)) fs.mkdirSync(SCRIPTS_DIR);

// ─── AUCTION STATE (giống hệt auction-server.js) ───────────────────────────
const state = {
    connection: { status: 'disconnected', username: '', roomId: null, error: null },
    config: { initialTime: 60, delaySec: 30, minimum: 0, adjustStep: 10 },
    timer: { remaining: 60, running: false, endAt: null },
    participants: [],
    winners: [],
    vouches: 0,
    selectedId: null,
    tieBanner: null,
    inOvertime: false,
    winnerReveal: null,  // { winner } khi hết giờ có người thắng rõ ràng (không hòa)
    log: [],

    // Top Interactions: đếm dồn cả buổi live (không reset theo ván Auction)
    interactions: { totalLikes: 0, likers: {}, gifters: {} },

    // Last One Standing: người donate cuối cùng trước khi hết giờ (không cần nhiều xu nhất)
    los: { timeoutSec: 10, running: false, remaining: 10, endAt: null, lastGifter: null, winner: null },

    // Quotes: câu nói/thông báo nổi trên overlay
    quote: null // { text, until }
};

function pushLog(msg) {
    state.log.unshift({ t: Date.now(), msg });
    state.log = state.log.slice(0, 30);
}

function findParticipant(uniqueId) { return state.participants.find(p => p.uniqueId === uniqueId); }
function sortedParticipants() { return [...state.participants].sort((a, b) => b.coins - a.coins); }

function checkTie() {
    const sorted = sortedParticipants();
    if (sorted.length >= 2 && sorted[0].coins === sorted[1].coins && sorted[0].coins > 0) {
        state.tieBanner = { a: sorted[0], b: sorted[1] };
    } else {
        state.tieBanner = null;
    }
}

function addCoins(uniqueId, nickname, avatar, coins) {
    if (coins <= 0) return;
    if (coins < state.config.minimum) {
        pushLog(`Bỏ qua quà của ${nickname}: ${coins} xu < mức tối thiểu ${state.config.minimum}`);
        return;
    }
    let p = findParticipant(uniqueId);
    if (!p) {
        p = { id: uniqueId, uniqueId, nickname: nickname || uniqueId, avatar: avatar || '', coins: 0 };
        state.participants.push(p);
    }
    p.coins += coins;
    if (nickname) p.nickname = nickname;
    if (avatar) p.avatar = avatar;
    state.vouches++;
    pushLog(`${p.nickname} +${coins} xu (tổng ${p.coins})`);

    if (state.timer.running) {
        const remain = Math.max(0, Math.round((state.timer.endAt - Date.now()) / 1000));
        if (remain <= state.config.delaySec) {
            state.timer.endAt = Date.now() + state.config.delaySec * 1000;
            state.timer.remaining = state.config.delaySec;
            pushLog(`⏱️ Gia hạn thêm ${state.config.delaySec}s (anti-snipe)`);
        }
    }
    checkTie();

    if (state.inOvertime && !state.tieBanner) {
        state.timer.running = false;
        state.inOvertime = false;
        pushLog('✅ Đã phá hòa, dừng đếm giờ');
    }
}

// ─── TOP INTERACTIONS ───────────────────────────────────────────────────
function bumpLiker(uniqueId, nickname, avatar, count) {
    if (count <= 0) return;
    if (!state.interactions.likers[uniqueId]) {
        state.interactions.likers[uniqueId] = { uniqueId, nickname: nickname || uniqueId, avatar: avatar || '', likes: 0 };
    }
    const l = state.interactions.likers[uniqueId];
    l.likes += count;
    if (nickname) l.nickname = nickname;
    if (avatar) l.avatar = avatar;
    state.interactions.totalLikes += count;
}

function bumpGifter(uniqueId, nickname, avatar, coins) {
    if (!state.interactions.gifters[uniqueId]) {
        state.interactions.gifters[uniqueId] = { uniqueId, nickname: nickname || uniqueId, avatar: avatar || '', coins: 0 };
    }
    const g = state.interactions.gifters[uniqueId];
    g.coins += coins;
    if (nickname) g.nickname = nickname;
    if (avatar) g.avatar = avatar;
}

function topLikers() { return Object.values(state.interactions.likers).sort((a, b) => b.likes - a.likes).slice(0, 10); }
function topGifters() { return Object.values(state.interactions.gifters).sort((a, b) => b.coins - a.coins).slice(0, 10); }

function resetInteractions() {
    state.interactions = { totalLikes: 0, likers: {}, gifters: {} };
    pushLog('🔄 Reset Top Interactions');
}

// ─── LAST ONE STANDING ──────────────────────────────────────────────────
function updateLastOneStanding(uniqueId, nickname, avatar, coins) {
    if (!state.los.running) return;
    state.los.lastGifter = { uniqueId, nickname: nickname || uniqueId, avatar: avatar || '', coins };
    state.los.endAt = Date.now() + state.los.timeoutSec * 1000;
    state.los.remaining = state.los.timeoutSec;
}

function losStart() {
    state.los.running = true;
    state.los.lastGifter = null;
    state.los.winner = null;
    state.los.remaining = state.los.timeoutSec;
    state.los.endAt = Date.now() + state.los.timeoutSec * 1000;
    pushLog('▶️ Last One Standing: Start');
}

function losReset() {
    state.los.running = false;
    state.los.lastGifter = null;
    state.los.winner = null;
    state.los.remaining = state.los.timeoutSec;
    state.los.endAt = null;
    pushLog('🔄 Last One Standing: Reset');
}

// ─── GIFT DISPATCHER: 1 quà thật/test sẽ nạp vào cả 3 hệ thống cùng lúc ──
function handleGift(uniqueId, nickname, avatar, coins) {
    if (coins <= 0) return;
    addCoins(uniqueId, nickname, avatar, coins);       // Auction (tự lọc theo mức tối thiểu)
    bumpGifter(uniqueId, nickname, avatar, coins);      // Top Interactions
    updateLastOneStanding(uniqueId, nickname, avatar, coins); // Last One Standing
}

// ─── QUOTES ─────────────────────────────────────────────────────────────
function setQuote(text, durationSec) {
    state.quote = { text: String(text).slice(0, 300), until: Date.now() + Math.max(1, Number(durationSec) || 6) * 1000 };
    pushLog(`💬 Quote: "${state.quote.text}"`);
}
function clearQuote() { state.quote = null; }

setInterval(() => {
    if (state.timer.running) {
        const remain = Math.max(0, Math.round((state.timer.endAt - Date.now()) / 1000));
        state.timer.remaining = remain;
        if (remain <= 0) {
            checkTie();
            if (state.tieBanner && state.config.delaySec > 0) {
                state.inOvertime = true;
                state.timer.endAt = Date.now() + state.config.delaySec * 1000;
                state.timer.remaining = state.config.delaySec;
                pushLog(`⚖️ Hòa! Cộng thêm ${state.config.delaySec}s để phân định`);
            } else {
                state.timer.running = false;
                state.inOvertime = false;
                if (state.tieBanner) {
                    pushLog('⏰ Hết giờ — vẫn hòa (Delay = 0, cần xử lý thủ công)');
                } else if (state.participants.length > 0) {
                    const top = sortedParticipants()[0];
                    state.winnerReveal = { winner: top };
                    pushLog(`🎉 Hết giờ — người thắng: ${top.nickname} (${top.coins} xu)`);
                } else {
                    pushLog('⏰ Hết giờ');
                }
            }
        }
    }

    // Last One Standing tick
    if (state.los.running) {
        const remain = Math.max(0, Math.round((state.los.endAt - Date.now()) / 1000));
        state.los.remaining = remain;
        if (remain <= 0) {
            state.los.running = false;
            state.los.winner = state.los.lastGifter;
            pushLog(state.los.winner
                ? `🏆 Last One Standing — thắng: ${state.los.winner.nickname}`
                : '🏁 Last One Standing — hết giờ, không ai donate');
        }
    }

    // Quote tự ẩn khi hết hạn
    if (state.quote && Date.now() > state.quote.until) state.quote = null;
}, 500);

function start() {
    if (state.timer.remaining <= 0) state.timer.remaining = state.config.initialTime;
    state.timer.endAt = Date.now() + state.timer.remaining * 1000;
    state.timer.running = true;
    state.winnerReveal = null;
    pushLog('▶️ Start');
}
function togglePause() {
    if (state.timer.running) {
        state.timer.remaining = Math.max(0, Math.round((state.timer.endAt - Date.now()) / 1000));
        state.timer.running = false;
        pushLog('⏸️ Tạm dừng');
    } else if (state.timer.remaining > 0) {
        state.timer.endAt = Date.now() + state.timer.remaining * 1000;
        state.timer.running = true;
        pushLog('▶️ Tiếp tục');
    }
}
function resetRound() {
    state.participants = [];
    state.timer.remaining = state.config.initialTime;
    state.timer.running = false;
    state.timer.endAt = null;
    state.tieBanner = null;
    state.inOvertime = false;
    state.winnerReveal = null;
    state.selectedId = null;
    pushLog('🔄 Làm lại ván');
}
function endRound() {
    const sorted = sortedParticipants();
    if (sorted.length > 0) {
        const topCoins = sorted[0].coins;
        const roundWinners = sorted.filter(p => p.coins === topCoins);
        roundWinners.forEach(w => state.winners.push({ ...w, wonAt: Date.now() }));
        pushLog(`🏆 Kết thúc — thắng: ${roundWinners.map(w => w.nickname).join(', ')}`);
    } else {
        pushLog('🏁 Kết thúc — không có người tham gia');
    }
    state.participants = [];
    state.timer.running = false;
    state.timer.remaining = state.config.initialTime;
    state.timer.endAt = null;
    state.tieBanner = null;
    state.inOvertime = false;
    state.winnerReveal = null;
    state.selectedId = null;
}
function adjustTime(delta) {
    state.timer.remaining = Math.max(0, state.timer.remaining + delta);
    if (state.timer.running) state.timer.endAt = Date.now() + state.timer.remaining * 1000;
    pushLog(`⏱️ Chỉnh thời gian ${delta > 0 ? '+' : ''}${delta}s`);
}
function balanceTie() {
    const sorted = sortedParticipants();
    if (sorted.length >= 2) {
        const p2 = state.participants.find(p => p.uniqueId === sorted[1].uniqueId);
        p2.coins = sorted[0].coins;
        pushLog(`⚖️ Cân bằng #2 (${p2.nickname}) = #1`);
        checkTie();
    }
}
function flash() {
    const sorted = sortedParticipants();
    if (!state.selectedId || sorted.length === 0) return;
    const target = state.participants.find(p => p.uniqueId === state.selectedId);
    if (!target) return;
    const top = sorted[0];
    target.coins = top.coins + 10;
    pushLog(`⚡ Flash: ${target.nickname} vượt lên +10`);
    checkTie();
}

// ─── TIKTOK LIVE THẬT ───────────────────────────────────────────────────
let liveConnection = null;
let TikTokLiveConnection, WebcastEvent, ControlEvent;
let tkModuleReady = false;

async function ensureModule() {
    if (tkModuleReady) return true;
    try {
        const mod = await import('tiktok-live-connector');
        TikTokLiveConnection = mod.TikTokLiveConnection;
        WebcastEvent = mod.WebcastEvent;
        ControlEvent = mod.ControlEvent;
        tkModuleReady = true;
        return true;
    } catch (e) { return false; }
}

async function connectTikTok(username) {
    const ok = await ensureModule();
    if (!ok) {
        state.connection.status = 'disconnected';
        state.connection.error = 'Chưa cài thư viện. Chạy: npm install tiktok-live-connector — rồi restart server và kết nối lại.';
        pushLog('❌ Thiếu tiktok-live-connector');
        return;
    }
    if (liveConnection) { try { liveConnection.disconnect(); } catch (e) {} liveConnection = null; }

    state.connection.username = username;
    state.connection.status = 'connecting';
    state.connection.error = null;
    pushLog(`🔌 Đang kết nối tới @${username}...`);

    liveConnection = new TikTokLiveConnection(username, {});

    liveConnection.on(ControlEvent.CONNECTED, (info) => {
        state.connection.status = 'connected';
        state.connection.roomId = (info && info.roomId) ? String(info.roomId) : null;
        pushLog(`✅ Đã kết nối phòng live @${username}`);
    });
    liveConnection.on(ControlEvent.DISCONNECTED, () => {
        state.connection.status = 'disconnected';
        pushLog('🔌 Mất kết nối TikTok live');
    });
    liveConnection.on(ControlEvent.ERROR, (err) => {
        state.connection.error = (err && err.message) ? err.message : String(err);
        pushLog(`❌ Lỗi: ${state.connection.error}`);
    });
    liveConnection.on(WebcastEvent.GIFT, (data) => {
        const gd = data.giftDetails || {};
        if (gd.giftType === 1 && !data.repeatEnd) return;
        const totalCoins = (gd.diamondCount || 0) * (data.repeatCount || 1);
        const user = data.user || {};
        handleGift(user.uniqueId || 'unknown', user.nickname || user.uniqueId || 'Unknown', user.profilePictureUrl || '', totalCoins);
    });
    liveConnection.on(WebcastEvent.LIKE, (data) => {
        const user = data.user || {};
        const count = data.likeCount || 1;
        bumpLiker(user.uniqueId || 'unknown', user.nickname || user.uniqueId || 'Unknown', user.profilePictureUrl || '', count);
    });

    try { await liveConnection.connect(); }
    catch (err) {
        state.connection.status = 'disconnected';
        state.connection.error = (err && err.message) ? err.message : String(err);
        pushLog(`❌ Kết nối thất bại: ${state.connection.error}`);
    }
}

function disconnectTikTok() {
    if (liveConnection) { try { liveConnection.disconnect(); } catch (e) {} liveConnection = null; }
    state.connection.status = 'disconnected';
    state.connection.username = '';
    pushLog('🔌 Đã ngắt kết nối');
}

// ─── PET/SEED SHOWCASE (đồng bộ live cho petshow-menu.html / petshow-overlay.html) ──
let petShowcaseState = []; // [{id, qty, variant}, ...]

// ─── SCRIPT MANAGER (file .txt thật trong thư mục /scripts) ──────────────
function safeFileName(name) {
    return String(name).replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 100) || 'untitled';
}

function listScripts() {
    return fs.readdirSync(SCRIPTS_DIR)
        .filter(f => f.endsWith('.txt'))
        .map(f => {
            const stat = fs.statSync(path.join(SCRIPTS_DIR, f));
            return { name: f.replace(/\.txt$/, ''), updatedAt: stat.mtimeMs, size: stat.size };
        })
        .sort((a, b) => b.updatedAt - a.updatedAt);
}

// ─── HTTP SERVER ────────────────────────────────────────────────────────
const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.png': 'image/png', '.svg': 'image/svg+xml'
};

function sendJSON(res, status, obj) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(obj));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
    });
}

function publicState() {
    return {
        connection: state.connection, config: state.config, timer: state.timer,
        participants: sortedParticipants(), winners: state.winners, vouches: state.vouches,
        selectedId: state.selectedId, tieBanner: state.tieBanner, inOvertime: state.inOvertime,
        winnerReveal: state.winnerReveal,
        log: state.log, tkModuleReady,
        interactions: {
            totalLikes: state.interactions.totalLikes,
            topLikers: topLikers(),
            topGifters: topGifters()
        },
        los: state.los,
        quote: state.quote
    };
}

function serveStatic(req, res, urlPath) {
    let filePath = urlPath === '/' ? '/studio.html' : urlPath;
    filePath = path.join(ROOT, decodeURIComponent(filePath.split('?')[0]));
    if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('Forbidden'); return; }
    fs.readFile(filePath, (err, data) => {
        if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Khong tim thay file: ' + filePath); return; }
        const ext = path.extname(filePath);
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        res.end(data);
    });
}

const server = http.createServer(async (req, res) => {
    const url = req.url.split('?')[0];

    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        res.end();
        return;
    }

    try {
        // ── Auction API ──
        if (url === '/api/state' && req.method === 'GET') return sendJSON(res, 200, publicState());

        if (url === '/api/connect' && req.method === 'POST') {
            const { username } = await readBody(req);
            if (!username || !username.trim()) return sendJSON(res, 400, { ok: false, error: 'Thiếu tên TikTok' });
            connectTikTok(username.trim().replace(/^@/, ''));
            return sendJSON(res, 200, { ok: true });
        }
        if (url === '/api/disconnect' && req.method === 'POST') { disconnectTikTok(); return sendJSON(res, 200, { ok: true }); }

        if (url === '/api/control' && req.method === 'POST') {
            const { action, value } = await readBody(req);
            if (action === 'start') start();
            else if (action === 'pause') togglePause();
            else if (action === 'reset') resetRound();
            else if (action === 'end') endRound();
            else if (action === 'adjustTime') adjustTime(Number(value) || 0);
            else if (action === 'tie') balanceTie();
            else if (action === 'flash') flash();
            else return sendJSON(res, 400, { ok: false, error: 'Hành động không hợp lệ' });
            return sendJSON(res, 200, { ok: true });
        }

        if (url === '/api/config' && req.method === 'POST') {
            const { field, value } = await readBody(req);
            if (['initialTime', 'delaySec', 'minimum', 'adjustStep'].includes(field)) {
                state.config[field] = Math.max(0, Number(value) || 0);
                if (field === 'initialTime' && !state.timer.running && state.participants.length === 0) {
                    state.timer.remaining = state.config.initialTime;
                }
                return sendJSON(res, 200, { ok: true });
            }
            return sendJSON(res, 400, { ok: false, error: 'Field không hợp lệ' });
        }

        if (url === '/api/select' && req.method === 'POST') {
            const { uniqueId } = await readBody(req);
            state.selectedId = uniqueId || null;
            return sendJSON(res, 200, { ok: true });
        }
        if (url === '/api/participant/edit' && req.method === 'POST') {
            const { uniqueId, coins } = await readBody(req);
            const p = findParticipant(uniqueId);
            if (p) { p.coins = Math.max(0, Number(coins) || 0); checkTie(); }
            return sendJSON(res, 200, { ok: true });
        }
        if (url === '/api/participant/delete' && req.method === 'POST') {
            const { uniqueId } = await readBody(req);
            state.participants = state.participants.filter(p => p.uniqueId !== uniqueId);
            if (state.selectedId === uniqueId) state.selectedId = null;
            checkTie();
            return sendJSON(res, 200, { ok: true });
        }
        if (url === '/api/winners/clear' && req.method === 'POST') { state.winners = []; return sendJSON(res, 200, { ok: true }); }
        if (url === '/api/fakegift' && req.method === 'POST') {
            const { nickname, coins } = await readBody(req);
            const name = (nickname || 'test_user').trim();
            const uid = 'fake_' + name.toLowerCase().replace(/\s+/g, '_');
            handleGift(uid, name, '', Math.max(1, Number(coins) || 1));
            return sendJSON(res, 200, { ok: true });
        }

        // ── Top Interactions API ──
        if (url === '/api/fake-like' && req.method === 'POST') {
            const { nickname, count } = await readBody(req);
            const name = (nickname || 'test_user').trim();
            const uid = 'fake_' + name.toLowerCase().replace(/\s+/g, '_');
            bumpLiker(uid, name, '', Math.max(1, Number(count) || 1));
            return sendJSON(res, 200, { ok: true });
        }
        if (url === '/api/interactions/reset' && req.method === 'POST') {
            resetInteractions();
            return sendJSON(res, 200, { ok: true });
        }

        // ── Last One Standing API ──
        if (url === '/api/los/control' && req.method === 'POST') {
            const { action } = await readBody(req);
            if (action === 'start') losStart();
            else if (action === 'reset') losReset();
            else return sendJSON(res, 400, { ok: false, error: 'Hành động không hợp lệ' });
            return sendJSON(res, 200, { ok: true });
        }
        if (url === '/api/los/config' && req.method === 'POST') {
            const { timeoutSec } = await readBody(req);
            state.los.timeoutSec = Math.max(1, Number(timeoutSec) || 10);
            if (!state.los.running) state.los.remaining = state.los.timeoutSec;
            return sendJSON(res, 200, { ok: true });
        }

        // ── Quotes API ──
        if (url === '/api/quote' && req.method === 'POST') {
            const { text, duration } = await readBody(req);
            if (!text || !text.trim()) return sendJSON(res, 400, { ok: false, error: 'Thiếu nội dung' });
            setQuote(text.trim(), duration);
            return sendJSON(res, 200, { ok: true });
        }
        if (url === '/api/quote/clear' && req.method === 'POST') {
            clearQuote();
            return sendJSON(res, 200, { ok: true });
        }

        // ── Pet/Seed showcase sync ──
        if (url === '/api/pet-state' && req.method === 'GET') {
            return sendJSON(res, 200, { state: petShowcaseState, updatedAt: Date.now() });
        }
        if (url === '/api/pet-state' && req.method === 'POST') {
            const body = await readBody(req);
            petShowcaseState = Array.isArray(body.state) ? body.state : [];
            return sendJSON(res, 200, { ok: true });
        }

        // ── Script manager API ──
        if (url === '/api/scripts' && req.method === 'GET') {
            return sendJSON(res, 200, { scripts: listScripts() });
        }
        if (url === '/api/scripts' && req.method === 'POST') {
            const { name, content } = await readBody(req);
            const fname = safeFileName(name || `script-${Date.now()}`);
            const filePath = path.join(SCRIPTS_DIR, fname + '.txt');
            if (fs.existsSync(filePath)) return sendJSON(res, 409, { ok: false, error: 'Tên này đã tồn tại' });
            fs.writeFileSync(filePath, content || '', 'utf8');
            return sendJSON(res, 200, { ok: true, name: fname });
        }
        if (url === '/api/scripts/get' && req.method === 'POST') {
            const { name } = await readBody(req);
            const filePath = path.join(SCRIPTS_DIR, safeFileName(name) + '.txt');
            if (!fs.existsSync(filePath)) return sendJSON(res, 404, { ok: false, error: 'Không tìm thấy' });
            return sendJSON(res, 200, { ok: true, content: fs.readFileSync(filePath, 'utf8') });
        }
        if (url === '/api/scripts/save' && req.method === 'POST') {
            const { name, content } = await readBody(req);
            const filePath = path.join(SCRIPTS_DIR, safeFileName(name) + '.txt');
            fs.writeFileSync(filePath, content || '', 'utf8');
            return sendJSON(res, 200, { ok: true });
        }
        if (url === '/api/scripts/delete' && req.method === 'POST') {
            const { name } = await readBody(req);
            const filePath = path.join(SCRIPTS_DIR, safeFileName(name) + '.txt');
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
            return sendJSON(res, 200, { ok: true });
        }

        // ── Static files ──
        serveStatic(req, res, url);
    } catch (e) {
        sendJSON(res, 500, { ok: false, error: e.message });
    }
});

server.listen(PORT, () => {
    console.log(`\n✅ LIVE Studio server dang chay: http://localhost:${PORT}`);
    console.log(`   - Trang tong: http://localhost:${PORT}/studio.html`);
    console.log(`   - Overlay auction: http://localhost:${PORT}/auction-overlay.html`);
    console.log(`\nCu de cua so nay mo, dung tat khi con dang livestream.\n`);
    ensureModule().then(ok => {
        if (!ok) console.log('⚠️  Chua cai tiktok-live-connector — chi dung duoc nut "Tang test".\n   npm install tiktok-live-connector\n');
    });
});
