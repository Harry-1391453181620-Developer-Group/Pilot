const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(process.argv[2] || '.');
const port = Number(process.argv[3] || 8123);

const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.glb': 'model/gltf-binary',
    '.webmanifest': 'application/manifest+json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};

/* ---------- Local pilot record ----------
   The browser cannot write a file directly. This small API is the bridge:
   GET /api/player-data returns data/player-data.json, POST replaces it
   atomically and keeps the previous copy as player-data.json.bak. */
const DATA_DIR = path.join(root, 'data');
const DATA_FILE = path.join(DATA_DIR, 'player-data.json');
const DATA_BAK = DATA_FILE + '.bak';
const DATA_TMP = DATA_FILE + '.tmp';
const MAX_BODY = 256 * 1024;
const MAX_RUNS = 200;
const DIFFICULTIES = ['easy', 'medium', 'hard', 'extreme'];
/* Keep this set aligned with MISSILE_CATALOG in missile-data.js. */
const MISSILE_IDS = new Set(['aim-x', 'aim-sx', 'aim-h', 'aim-l', 'aim-d', 'aim-g']);

function toInt(value, min, max, fallback = 0) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(number)));
}

function toIso(value) {
    if (value === null || value === undefined || value === '') return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normaliseLoadout(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const bays = Array.isArray(source.bays)
        ? source.bays.slice(0, 8).map((value) => (MISSILE_IDS.has(value) ? value : null))
        : [null, null, null, null, null, null, null, null];
    while (bays.length < 8) bays.push(null);
    return {
        version: 2,
        engine: source.engine === 'high' ? 'high' : 'low',
        missileType: MISSILE_IDS.has(source.missileType) ? source.missileType : null,
        bays
    };
}

function normaliseSettings(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    return {
        difficulty: DIFFICULTIES.includes(raw.difficulty) ? raw.difficulty : 'easy',
        cloudAmount: toInt(raw.cloudAmount, 0, 100, 100),
        loadout: normaliseLoadout(raw.loadout)
    };
}

function normaliseRun(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const at = toIso(raw.at);
    if (!at) return null;
    return {
        at,
        difficulty: DIFFICULTIES.includes(raw.difficulty) ? raw.difficulty : 'easy',
        kills: toInt(raw.kills, 0, 50),
        points: toInt(raw.points, 0, 200),
        durationSec: toInt(raw.durationSec, 0, 86400)
    };
}

function normalisePlayerData(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const now = new Date().toISOString();
    const killsSource = source.killsByDifficulty && typeof source.killsByDifficulty === 'object'
        ? source.killsByDifficulty
        : {};
    const killsByDifficulty = {};
    for (const name of DIFFICULTIES) {
        killsByDifficulty[name] = toInt(killsSource[name], 0, 10000000);
    }
    const runs = Array.isArray(source.runs)
        ? source.runs.map(normaliseRun).filter(Boolean).slice(-MAX_RUNS)
        : [];
    const data = {
        version: 1,
        pilot: typeof source.pilot === 'string' && source.pilot.trim()
            ? source.pilot.trim().slice(0, 40)
            : 'Player',
        createdAt: toIso(source.createdAt) || now,
        updatedAt: toIso(source.updatedAt) || now,
        points: toInt(source.points, 0, 1000000000),
        totalKills: toInt(source.totalKills, 0, 10000000),
        killsByDifficulty,
        runs
    };
    const settings = normaliseSettings(source.settings);
    if (settings) data.settings = settings;
    return data;
}

function defaultPlayerData() {
    const now = new Date().toISOString();
    return {
        version: 1,
        pilot: 'Player',
        createdAt: now,
        updatedAt: now,
        points: 0,
        totalKills: 0,
        killsByDifficulty: { easy: 0, medium: 0, hard: 0, extreme: 0 },
        runs: [],
        settings: {
            difficulty: 'easy',
            cloudAmount: 100,
            loadout: { version: 2, engine: 'low', missileType: null, bays: [null, null, null, null, null, null, null, null] }
        }
    };
}

function ensureDataDir() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

function writeDataFile(data) {
    ensureDataDir();
    const json = JSON.stringify(data, null, 2) + '\n';
    fs.writeFileSync(DATA_TMP, json, 'utf8');
    try {
        if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, DATA_BAK);
    } catch (error) {
        console.warn('could not back up player data:', error.message);
    }
    try {
        fs.renameSync(DATA_TMP, DATA_FILE);
    } catch (error) {
        /* Windows can refuse a rename over an open destination; copy instead. */
        fs.copyFileSync(DATA_TMP, DATA_FILE);
        try {
            fs.unlinkSync(DATA_TMP);
        } catch (_) {
            /* The next write will replace the temporary file. */
        }
    }
}

function readDataFile() {
    ensureDataDir();
    try {
        const raw = fs.readFileSync(DATA_FILE, 'utf8');
        return { data: normalisePlayerData(JSON.parse(raw)), created: false, corrupt: false };
    } catch (error) {
        if (error.code === 'ENOENT') {
            const data = defaultPlayerData();
            writeDataFile(data);
            return { data, created: true, corrupt: false };
        }
        try {
            fs.renameSync(DATA_FILE, DATA_FILE + '.corrupt-' + Date.now());
        } catch (_) {
            /* If the bad file cannot be moved, overwrite it below. */
        }
        const data = defaultPlayerData();
        writeDataFile(data);
        return { data, created: true, corrupt: true };
    }
}

function sendJson(res, status, payload) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
    });
    res.end(JSON.stringify(payload));
}

/* The API is intentionally same-origin only: a page from another site must
   not be able to overwrite the local pilot record through a simple request. */
function originAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    const host = req.headers.host;
    return Boolean(host) && (origin === `http://${host}` || origin === `https://${host}`);
}

function readBody(req, limit) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > limit) {
                reject(Object.assign(new Error('Payload too large'), { status: 413 }));
                req.removeAllListeners('data');
                req.resume();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

http.createServer(async (req, res) => {
    let urlPath;
    try {
        urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    } catch {
        res.writeHead(400);
        res.end('Bad request');
        return;
    }

    if (urlPath === '/api/player-data') {
        if (!originAllowed(req)) {
            sendJson(res, 403, { error: 'Forbidden origin' });
            return;
        }

        if (req.method === 'GET') {
            try {
                const record = readDataFile();
                sendJson(res, 200, {
                    data: record.data,
                    file: DATA_FILE,
                    exists: true,
                    created: record.created,
                    corrupt: record.corrupt
                });
            } catch (error) {
                console.error('player-data read failed:', error);
                sendJson(res, 500, { error: 'Could not read player data' });
            }
            return;
        }

        if (req.method === 'POST') {
            const contentType = req.headers['content-type'] || '';
            if (!/^application\/json\b/i.test(contentType)) {
                sendJson(res, 415, { error: 'Content-Type must be application/json' });
                return;
            }
            try {
                const body = await readBody(req, MAX_BODY);
                let parsed;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    sendJson(res, 400, { error: 'Invalid JSON' });
                    return;
                }
                const data = normalisePlayerData(
                    parsed && typeof parsed === 'object' && parsed.data ? parsed.data : parsed
                );
                data.updatedAt = new Date().toISOString();
                writeDataFile(data);
                sendJson(res, 200, { ok: true, file: DATA_FILE, updatedAt: data.updatedAt });
            } catch (error) {
                if (error.status === 413) {
                    sendJson(res, 413, { error: 'Payload too large' });
                    return;
                }
                console.error('player-data write failed:', error);
                sendJson(res, 500, { error: 'Could not save player data' });
            }
            return;
        }

        sendJson(res, 405, { error: 'Method not allowed' });
        return;
    }

    if (urlPath.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Not found' });
        return;
    }

    /* The raw record is personal data; only the API exposes it. */
    if (urlPath === '/data' || urlPath.startsWith('/data/')) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found: ' + urlPath);
        return;
    }

    let filePath = path.resolve(root, '.' + (urlPath === '/' ? '/index.html' : urlPath));
    if (!filePath.startsWith(root + path.sep) && filePath !== root) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
    }

    fs.readFile(filePath, (err, data) => {
        if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not found: ' + urlPath);
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
            'Content-Type': types[ext] || 'application/octet-stream',
            'Cache-Control': ext === '.glb' ? 'public, max-age=86400' : 'no-store'
        });
        res.end(data);
    });
}).listen(port, '127.0.0.1', () => {
    console.log(`static server root=${root} http://127.0.0.1:${port}`);
    console.log(`player data ${DATA_FILE}`);
});
