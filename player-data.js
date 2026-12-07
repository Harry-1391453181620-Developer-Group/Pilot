/* Local pilot record stored in data/player-data.json by static-server.js.
   The browser keeps a localStorage mirror so the game still runs when the
   local API is unavailable; the server file is the authoritative record. */
import { normaliseLoadout, readLoadout, writeLoadout } from './loadout-data.js';

export const PLAYER_DATA_VERSION = 1;
export const PLAYER_DATA_KEY = 'pilot.playerData';
export const PLAYER_DATA_URL = '/api/player-data';
export const SCORE_POINTS = Object.freeze({ easy: 1, medium: 2, hard: 3, extreme: 4 });
export const DIFFICULTIES = Object.freeze(['easy', 'medium', 'hard', 'extreme']);

const CLOUD_KEY = 'pilot.cloudAmount';
const DIFFICULTY_KEY = 'pilot.difficulty';
const MAX_RUNS = 200;
const REQUEST_TIMEOUT_MS = 2500;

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

export function normaliseDifficulty(value) {
    return DIFFICULTIES.includes(value) ? value : 'easy';
}

function normaliseSettings(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    return {
        difficulty: normaliseDifficulty(raw.difficulty),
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
        difficulty: normaliseDifficulty(raw.difficulty),
        kills: toInt(raw.kills, 0, 50),
        points: toInt(raw.points, 0, 200),
        durationSec: toInt(raw.durationSec, 0, 86400)
    };
}

export function normalisePlayerData(raw) {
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
        version: PLAYER_DATA_VERSION,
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

export function scoreFor(difficultyName) {
    return SCORE_POINTS[normaliseDifficulty(difficultyName)] || 0;
}

export function readSettingsFromLocalStorage() {
    let difficultyName = 'easy';
    let cloudAmount = 100;
    try {
        const storedDifficulty = localStorage.getItem(DIFFICULTY_KEY);
        if (DIFFICULTIES.includes(storedDifficulty)) difficultyName = storedDifficulty;
        const storedCloud = localStorage.getItem(CLOUD_KEY);
        if (storedCloud !== null) {
            const cloud = Number(storedCloud);
            if (Number.isFinite(cloud)) cloudAmount = Math.max(0, Math.min(100, Math.round(cloud)));
        }
    } catch (_) {
        /* localStorage can be unavailable in private modes. */
    }
    return { difficulty: difficultyName, cloudAmount, loadout: readLoadout() };
}

export function applySettingsToLocalStorage(settings) {
    const normal = normaliseSettings(settings);
    if (!normal) return false;
    try {
        localStorage.setItem(DIFFICULTY_KEY, normal.difficulty);
        localStorage.setItem(CLOUD_KEY, String(normal.cloudAmount));
        writeLoadout(normal.loadout);
        return true;
    } catch (_) {
        return false;
    }
}

export function defaultPlayerData() {
    const now = new Date().toISOString();
    return {
        version: PLAYER_DATA_VERSION,
        pilot: 'Player',
        createdAt: now,
        updatedAt: now,
        points: 0,
        totalKills: 0,
        killsByDifficulty: { easy: 0, medium: 0, hard: 0, extreme: 0 },
        runs: [],
        settings: readSettingsFromLocalStorage()
    };
}

let cachedData = null;
let dataSource = 'default';
let dataFile = '';

function readCachedData() {
    try {
        const raw = localStorage.getItem(PLAYER_DATA_KEY);
        if (!raw) return null;
        return normalisePlayerData(JSON.parse(raw));
    } catch (_) {
        return null;
    }
}

export async function loadPlayerData() {
    let controller = null;
    let timer = 0;
    if (typeof AbortController !== 'undefined') {
        controller = new AbortController();
        timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    }
    try {
        const response = await fetch(PLAYER_DATA_URL, {
            cache: 'no-store',
            signal: controller ? controller.signal : undefined
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const payload = await response.json();
        cachedData = normalisePlayerData(payload && payload.data ? payload.data : payload);
        dataFile = typeof payload.file === 'string' ? payload.file : '';
        dataSource = 'server';
    } catch (_) {
        cachedData = readCachedData();
        dataSource = cachedData ? 'cache' : 'default';
        dataFile = '';
    } finally {
        if (timer) clearTimeout(timer);
    }
    if (!cachedData) cachedData = defaultPlayerData();
    try {
        localStorage.setItem(PLAYER_DATA_KEY, JSON.stringify(cachedData));
    } catch (_) {
        /* The game still works without the cache. */
    }
    return cachedData;
}

async function postPlayerData(snapshot, keepalive) {
    try {
        const response = await fetch(PLAYER_DATA_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(snapshot),
            keepalive
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const payload = await response.json().catch(() => ({}));
        if (typeof payload.file === 'string') dataFile = payload.file;
        dataSource = 'server';
        return true;
    } catch (_) {
        dataSource = 'cache';
        return false;
    }
}

let saveQueue = Promise.resolve();

export function savePlayerData(data, { keepalive = false } = {}) {
    const snapshot = normalisePlayerData(data);
    snapshot.updatedAt = new Date().toISOString();
    cachedData = snapshot;
    try {
        localStorage.setItem(PLAYER_DATA_KEY, JSON.stringify(snapshot));
    } catch (_) {
        /* Ignore private-mode storage errors. */
    }
    if (keepalive) return postPlayerData(snapshot, true);
    saveQueue = saveQueue.then(
        () => postPlayerData(snapshot, false),
        () => postPlayerData(snapshot, false)
    );
    return saveQueue;
}

export async function downloadPlayerData() {
    let documentData = cachedData || defaultPlayerData();
    try {
        const response = await fetch(PLAYER_DATA_URL, { cache: 'no-store' });
        if (response.ok) {
            const payload = await response.json();
            documentData = normalisePlayerData(payload && payload.data ? payload.data : payload);
            if (typeof payload.file === 'string') dataFile = payload.file;
        }
    } catch (_) {
        /* Download the cached copy if the local API is down. */
    }
    const blob = new Blob([JSON.stringify(documentData, null, 2) + '\n'], {
        type: 'application/json'
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'pilot-data.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function getPlayerDataSource() {
    return dataSource;
}

export function getPlayerDataFile() {
    return dataFile;
}

export function getCachedPlayerData() {
    return cachedData;
}
