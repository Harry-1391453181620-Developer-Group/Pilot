/* Shared aircraft loadout schema and migration.
   Version 2 stores one missile id (or null) per bay, so each bay can mount a
   different catalog type. Version 1 saves used one missileType plus booleans. */
import { MISSILE_CATALOG } from './missile-data.js';

export const LOADOUT_KEY = 'pilot.loadout';
export const LOADOUT_VERSION = 2;
export const MISSILE_BAY_COUNT = 4;

function validType(value) {
    return typeof value === 'string' && Object.hasOwn(MISSILE_CATALOG, value);
}

export function defaultLoadout() {
    return {
        version: LOADOUT_VERSION,
        engine: 'low',
        missileType: null,
        bays: Array(MISSILE_BAY_COUNT).fill(null)
    };
}

export function normaliseLoadout(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const legacyType = validType(source.missileType) ? source.missileType : null;

    const sourceBays = Array.isArray(source.bays)
        ? source.bays.slice(0, MISSILE_BAY_COUNT)
        : [];
    while (sourceBays.length < MISSILE_BAY_COUNT) sourceBays.push(null);

    const bays = sourceBays.map((value) => {
        if (typeof value === 'string') return validType(value) ? value : null;
        if (value === true) return legacyType;
        return null;
    });

    return {
        version: LOADOUT_VERSION,
        engine: source.engine === 'high' ? 'high' : 'low',
        missileType: legacyType,
        bays
    };
}

export function readLoadout() {
    try {
        const raw = JSON.parse(localStorage.getItem(LOADOUT_KEY) || 'null');
        return normaliseLoadout(raw);
    } catch (_) {
        return defaultLoadout();
    }
}

export function writeLoadout(loadout) {
    localStorage.setItem(LOADOUT_KEY, JSON.stringify(normaliseLoadout(loadout)));
}
