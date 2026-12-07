/* Shared missile catalog.
   Keep gameplay constants and the settings presentation derived from this file. */
export const GAME_MINUTES_PER_SECOND = 1.2;

export const MISSILE_CATALOG = {
    'aim-x': {
        id: 'aim-x',
        name: 'AIM-Σ',
        longName: 'AIM-Sigma short-range intercept',
        role: 'Player-only active-radar homing missile',
        guidance: 'Active radar homing',
        speedKmh: 1250,
        accelKmhPerS: 800,
        decelKmhPerS: 250,
        verticalDecelFactor: 0.1,
        damage: 750,
        turnRate: 1.95,
        flightGameMinutes: 15,
        reloadGameMinutes: 5,
        hitRadius: 6,
        turnCostGameMinutesPer45: 1,
        roundsPerBay: 1,
        motor: 'Single-stage boost'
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
        turnRadius: speedMps / spec.turnRate,
        lateralG: speedMps * spec.turnRate / 9.81
    };
}
