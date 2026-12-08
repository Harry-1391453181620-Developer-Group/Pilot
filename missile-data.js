/* Shared missile catalog.
   Keep gameplay constants and the settings presentation derived from this file. */
export const GAME_MINUTES_PER_SECOND = 1.2;

export const MISSILE_CATALOG = {
    'aim-x': {
        id: 'aim-x',
        name: 'AIM-Σ',
        longName: 'AIM-Sigma short-range intercept',
        role: 'Active-radar homing missile',
        catalogRole: 'Balanced · 750 dmg',
        guidance: 'Active radar homing',
        speedKmh: 1250,
        accelKmhPerS: 800,
        decelKmhPerS: 250,
        verticalDecelFactor: 0.1,
        damage: 750,
        turnRate: 1.95,
        flightGameMinutes: 15,
        reloadGameMinutes: 10,
        hitRadius: 6,
        turnCostGameMinutesPer45: 1,
        roundsPerBay: 1,
        motor: 'Single-stage boost',
        tradeoff: 'The reference round: no single weakness, but no standout strength either.',
        visual: {
            length: 1.55,
            previewLength: 2.5,
            body: 0xdce7ee,
            nose: 0x6b7d8a,
            accent: 0x64d8ff,
            accentEmissive: 0x0b3c4d,
            flame: 0xffad62
        }
    },
    'aim-sx': {
        id: 'aim-sx',
        name: 'AIM-ΣX',
        longName: 'AIM-Sigma-X high-speed interceptor',
        role: 'Active-radar homing missile',
        catalogRole: 'High-speed · 300 dmg',
        guidance: 'Active radar homing',
        speedKmh: 5500,
        accelKmhPerS: 1000,
        decelKmhPerS: 300,
        verticalDecelFactor: 0.1,
        damage: 300,
        turnTime45Seconds: 0.6,
        turnRate: (Math.PI / 4) / 0.6, /* derived from the 45° time */
        turnRadius: 250,               /* authored catalog value */
        lateralG: 50,                  /* authored catalog value */
        flightGameMinutes: 10,
        reloadGameMinutes: 10,
        hitRadius: 4,
        turnCostGameMinutesPer45: 1,
        roundsPerBay: 1,
        motor: 'Single-stage boost',
        tradeoff: 'Extreme speed and a light warhead; misses rarely get a second pass.',
        visual: {
            length: 1.92,
            previewLength: 3.05,
            body: 0xbecbd4,
            nose: 0x111a20,
            accent: 0xffb45a,
            accentEmissive: 0x4d2608,
            flame: 0xff9b4a
        }
    },
    'aim-h': {
        id: 'aim-h',
        name: 'AIM-ΣH',
        longName: 'AIM-Sigma-H heavy strike',
        role: 'Heavy anti-bomber missile',
        catalogRole: 'Heavy strike · 900 dmg',
        guidance: 'Active radar homing',
        speedKmh: 2300,
        accelKmhPerS: 620,
        decelKmhPerS: 200,
        verticalDecelFactor: 0.1,
        damage: 900,
        turnTime45Seconds: (Math.PI / 4) / 0.95,
        turnRate: 0.95,
        flightGameMinutes: 18,
        reloadGameMinutes: 10,
        hitRadius: 9,
        turnCostGameMinutesPer45: 1.5,
        roundsPerBay: 1,
        motor: 'Single-stage boost',
        tradeoff: 'Sluggish turn; fast, close targets are hard to catch.',
        visual: {
            length: 2.05,
            previewLength: 3.35,
            body: 0xe0d2b8,
            nose: 0x2a2118,
            accent: 0xff6b4a,
            accentEmissive: 0x3a1006,
            flame: 0xff7b3a
        }
    },
    'aim-l': {
        id: 'aim-l',
        name: 'AIM-ΣL',
        longName: 'AIM-Sigma-L long-endurance pursuit',
        role: 'Long-endurance chase missile',
        catalogRole: 'Long endurance · 480 dmg',
        guidance: 'Active radar homing',
        speedKmh: 1650,
        accelKmhPerS: 380,
        decelKmhPerS: 140,
        verticalDecelFactor: 0.1,
        damage: 480,
        turnTime45Seconds: (Math.PI / 4) / 1.15,
        turnRate: 1.15,
        flightGameMinutes: 26,
        reloadGameMinutes: 10,
        hitRadius: 8,
        turnCostGameMinutesPer45: 0.6,
        roundsPerBay: 1,
        motor: 'Single-stage boost',
        tradeoff: 'Modest speed and a light warhead; it cannot quickly finish a healthy target.',
        visual: {
            length: 1.8,
            previewLength: 2.9,
            body: 0xd2dde3,
            nose: 0x2f4650,
            accent: 0x7cffc4,
            accentEmissive: 0x0a3a28,
            flame: 0x9bffcf
        }
    },
    'aim-g': {
        id: 'aim-g',
        name: 'AIM-ΣG',
        longName: 'AIM-Sigma-G hard-kill interceptor',
        role: 'Anti-missile interceptor',
        catalogRole: 'Hard kill · anti-missile',
        guidance: 'Command midcourse / terminal IR',
        speedKmh: 4800,
        accelKmhPerS: 2200,
        decelKmhPerS: 300,
        verticalDecelFactor: 0.1,
        damage: 0,
        turnRate: 4.6,
        flightGameMinutes: 8,
        reloadGameMinutes: 10,
        hitRadius: 5,
        turnCostGameMinutesPer45: 1,
        roundsPerBay: 1,
        defensive: true,
        intercept: true,
        motor: 'Single-stage boost',
        tradeoff: 'No aircraft warhead. It can only launch at a missile already locked onto its launcher, and it loses the track if that missile is destroyed or runs dry.',
        visual: {
            length: 1.62,
            previewLength: 2.65,
            body: 0x3b4a57,
            nose: 0x9fe9ff,
            accent: 0x70ffd2,
            accentEmissive: 0x0a3a33,
            flame: 0x8affdf
        }
    },
    'aim-d': {
        id: 'aim-d',
        name: 'AIM-ΣD',
        longName: 'AIM-Sigma-D dogfight round',
        role: 'Short-range dogfight missile',
        catalogRole: 'Dogfight · 420 dmg',
        guidance: 'Active radar homing',
        speedKmh: 3100,
        accelKmhPerS: 1400,
        decelKmhPerS: 420,
        verticalDecelFactor: 0.1,
        damage: 420,
        turnTime45Seconds: (Math.PI / 4) / 3.2,
        turnRate: 3.2,
        flightGameMinutes: 6,
        reloadGameMinutes: 10,
        hitRadius: 3.2,
        turnCostGameMinutesPer45: 1.25,
        roundsPerBay: 1,
        motor: 'Single-stage boost',
        tradeoff: 'A six-game-minute motor and weak warhead leave almost no margin after a miss.',
        visual: {
            length: 1.35,
            previewLength: 2.15,
            body: 0x313d47,
            nose: 0x0b1217,
            accent: 0xff5ccf,
            accentEmissive: 0x3a0a2e,
            flame: 0xff6ad5
        }
    }
};

export const DEFAULT_MISSILE_ID = 'aim-x';

export function missileMetrics(spec) {
    const speedMps = spec.speedKmh / 3.6;
    const turn45Seconds = (Math.PI / 4) / spec.turnRate;
    const flightRealSeconds = spec.flightGameMinutes / GAME_MINUTES_PER_SECOND;
    const reloadRealSeconds = spec.reloadGameMinutes / GAME_MINUTES_PER_SECOND;
    const turn45Count = spec.flightGameMinutes / spec.turnCostGameMinutesPer45;
    return {
        speedMps,
        accelMps2: spec.accelKmhPerS / 3.6,
        decelMps2: spec.decelKmhPerS / 3.6,
        turn45Seconds,
        flightRealSeconds,
        reloadRealSeconds,
        turn45Count,
        turnBudgetDegrees: turn45Count * 45,
        turnRateDegrees: spec.turnRate * 180 / Math.PI,
        turnRadius: spec.turnRadius ?? speedMps / spec.turnRate,
        lateralG: spec.lateralG ?? speedMps * spec.turnRate / 9.81
    };
}
