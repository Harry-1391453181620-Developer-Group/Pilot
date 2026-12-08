import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MISSILE_CATALOG, DEFAULT_MISSILE_ID } from './missile-data.js';
import { readLoadout } from './loadout-data.js';
import {
    loadPlayerData,
    savePlayerData,
    scoreFor,
    readSettingsFromLocalStorage,
    applySettingsToLocalStorage,
    getPlayerDataSource,
    getPlayerDataFile
} from './player-data.js';

/* ============================================================
   0. Helpers, constants and DOM
   ============================================================ */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rand = (a, b) => a + Math.random() * (b - a);
const TAU = Math.PI * 2;
const KMH = 1 / 3.6;

function smoothstep(a, b, x) {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
}

/** Wrap v into [-R, R) — used for the endless cloud volume. */
function wrapHalf(v, R) {
    const D = R * 2;
    return ((v + R) % D + D) % D - R;
}

function segmentPointDistSq(point, a, b) {
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const abz = b.z - a.z;
    const apx = point.x - a.x;
    const apy = point.y - a.y;
    const apz = point.z - a.z;
    const denom = abx * abx + aby * aby + abz * abz;
    const t = denom > 1e-9 ? clamp((apx * abx + apy * aby + apz * abz) / denom, 0, 1) : 0;
    const cx = a.x + abx * t - point.x;
    const cy = a.y + aby * t - point.y;
    const cz = a.z + abz * t - point.z;
    return cx * cx + cy * cy + cz * cz;
}

/* Load the local JSON record before any gameplay constants are read. When the
   server file is available it is authoritative for settings; localStorage is
   only the synchronous cache/fallback. */
const playerData = await loadPlayerData();
if (getPlayerDataSource() === 'server' && playerData.settings) {
    applySettingsToLocalStorage(playerData.settings);
}

/* ------------------------------------------------------------
   Shared player/NPC airframe. The GLB is authored nose-left and
   Z-up; normalize it once, then clone the scene for every aircraft.
   ------------------------------------------------------------ */
const AIRCRAFT_TARGET_LENGTH = 8.4;
const modelLoadingEl = document.getElementById('model-loading');
const modelLoadingDetail = document.getElementById('model-loading-detail');
let planeTemplate = null;

function preparePlaneTemplate(source) {
    /* The outer group is the flight-controlled aircraft; the inner model keeps
       its own nose/-Z alignment so flight attitude never overwrites it. */
    const root = new THREE.Group();
    const model = source.clone(true);
    model.rotation.y = -Math.PI / 2;
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const scale = AIRCRAFT_TARGET_LENGTH / Math.max(size.z, 0.001);
    model.scale.setScalar(scale);
    const scaledBox = new THREE.Box3().setFromObject(model);
    const center = scaledBox.getCenter(new THREE.Vector3());
    model.position.sub(center);
    root.add(model);
    root.updateMatrixWorld(true);

    const finalBox = new THREE.Box3().setFromObject(root);
    root.userData.modelSize = finalBox.getSize(new THREE.Vector3()).toArray();

    root.traverse((child) => {
        if (child.isMesh) {
            child.castShadow = false;
            child.receiveShadow = false;
            if (child.material) {
                child.material.metalness = Math.min(child.material.metalness ?? 1, 0.30);
                child.material.roughness = Math.max(child.material.roughness ?? 0.5, 0.52);
            }
        }
    });
    return root;
}

try {
    const loader = new GLTFLoader();
    const gltf = await new Promise((resolve, reject) => {
        loader.load('./plane.glb', resolve, (event) => {
            if (modelLoadingDetail && event.loaded) {
                modelLoadingDetail.textContent = 'STREAMING · ' + (event.loaded / 1048576).toFixed(1) + ' MB';
            }
        }, reject);
    });
    planeTemplate = preparePlaneTemplate(gltf.scene);
} catch (error) {
    console.error('plane.glb failed to load; using the procedural fallback.', error);
    if (modelLoadingDetail) modelLoadingDetail.textContent = 'AIRFRAME LOAD FAILED · FALLBACK';
}

if (modelLoadingEl) {
    requestAnimationFrame(() => modelLoadingEl.classList.add('is-hidden'));
    setTimeout(() => modelLoadingEl.remove(), 700);
}

/* Easy = readable duel AI, Hard = original aggressive AI, Extreme = a
   faster/more numerous Hard variant. Legacy 'simple' is migrated to easy. */
const DIFFICULTY_KEY = 'pilot.difficulty';
function readDifficulty() {
    try {
        const saved = localStorage.getItem(DIFFICULTY_KEY);
        if (saved === 'medium' || saved === 'hard' || saved === 'extreme') return saved;
        return 'easy';
    } catch (_) {
        return 'easy';
    }
}
const difficulty = readDifficulty();
const mediumDifficulty = difficulty === 'medium';
const hardDifficulty = difficulty !== 'easy';
const extremeDifficulty = difficulty === 'extreme';

const DAY_LENGTH = 20 * 60;
const GAME_MINUTES_PER_SECOND = 24 * 60 / DAY_LENGTH;
const PLAYER_REGEN_PER_GAME_MINUTE = 5;
const NPC_REGEN_PER_GAME_MINUTE = extremeDifficulty ? 5 : 1;
const WEATHER_SWITCH = 5 * 60;
const WEATHER_NAMES = ['clear', 'rain', 'fog'];
const WEATHER_LABEL = { clear: 'CLEAR', rain: 'RAIN', fog: 'FOG' };

const G = 9.8;
const START_ALT = 1200;
const START_SPEED_KMH = 300;
const MIN_SPEED_KMH = 0;
const STALL_SPEED_KMH = 250;

/* Modular aircraft: engine and missile bays are selected on the settings
   page and applied on the next flight. */
const ENGINE_PROFILES = {
    low: {
        id: 'low',
        label: 'LOW',
        maxKmh: 1000,
        boostKmh: 3000,
        boostAccelKmhPerS: 900
    },
    high: {
        id: 'high',
        label: 'HIGH',
        maxKmh: 1750,
        boostKmh: 5000,
        boostAccelKmhPerS: 1250
    }
};

const playerLoadout = readLoadout();
const engineProfile = ENGINE_PROFILES[playerLoadout.engine] || ENGINE_PROFILES.low;
const MAX_SPEED_KMH = engineProfile.maxKmh;
const BOOST_SPEED_KMH = engineProfile.boostKmh;
const BOOST_ACCEL_KMH_PER_S = engineProfile.boostAccelKmhPerS;

const START_SPEED = START_SPEED_KMH * KMH;
const MIN_SPEED = MIN_SPEED_KMH * KMH;
const MAX_SPEED = MAX_SPEED_KMH * KMH;
const BOOST_SPEED = BOOST_SPEED_KMH * KMH;
const BOOST_ACCEL = BOOST_ACCEL_KMH_PER_S * KMH;
const STALL_SPEED = STALL_SPEED_KMH * KMH;
const MAX_DIVE_SPEED = MAX_SPEED;

/* J-20A-class stall model: lift = 0.5 rho v^2 S CLmax; below 250 km/h the
   lift deficit becomes a downward acceleration. */
const J20_MASS_KG = 32000;
const J20_WING_AREA_M2 = 78;
const J20_CL_MAX = 1.36;
const AIR_DENSITY_SEA = 1.225;
const J20_WEIGHT_N = J20_MASS_KG * G;

const PLAYER_MAX_HP = extremeDifficulty ? 1200 : 1000;
const NPC_MAX_HP = 1000;
const PLAYER_RADIUS = 4.8;
const NPC_RADIUS = 5.2;

const GUN_DAMAGE = 30;
const GUN_INTERVAL = 0.11;
const GUN_SPEED = 1000;
const GUN_CONVERGENCE = 700;

/* Modular ordnance: eight independent single-missile bays. */
const MISSILE_BAY_COUNT = 8;
const MISSILE_TYPE_ID = DEFAULT_MISSILE_ID;
const AIM_X_SPEC = MISSILE_CATALOG[MISSILE_TYPE_ID];
const MISSILE_SPEED = AIM_X_SPEC.speedKmh * KMH;
const MISSILE_ACCEL = AIM_X_SPEC.accelKmhPerS * KMH;
const MISSILE_DECEL = AIM_X_SPEC.decelKmhPerS * KMH;
const MISSILE_VERTICAL_DECEL_FACTOR = AIM_X_SPEC.verticalDecelFactor;
const MISSILE_DAMAGE = AIM_X_SPEC.damage;
const MISSILE_HIT_RADIUS = AIM_X_SPEC.hitRadius;
const MISSILE_TURN_RATE = AIM_X_SPEC.turnRate;
const MISSILE_BOOST_SECONDS = AIM_X_SPEC.flightGameMinutes / GAME_MINUTES_PER_SECOND;
const MISSILE_TURN_COST_SECONDS_PER_45 =
    AIM_X_SPEC.turnCostGameMinutesPer45 / GAME_MINUTES_PER_SECOND;
const PLAYER_BAY_LOCALS = [
    { x: -2.35, y: -0.52, z: 0.25 },
    { x: -1.18, y: -0.52, z: 0.35 },
    { x: 1.18, y: -0.52, z: 0.35 },
    { x: 2.35, y: -0.52, z: 0.25 },
    { x: -2.55, y: -0.44, z: -0.35 },
    { x: -1.35, y: -0.44, z: -0.5 },
    { x: 1.35, y: -0.44, z: -0.5 },
    { x: 2.55, y: -0.44, z: -0.35 }
];

const NPC_COUNT = extremeDifficulty ? 4 : 3;
const NPC_MIN_SPEED = 200 * KMH;
const NPC_MAX_SPEED = (extremeDifficulty ? 700 : 300) * KMH;
const NPC_START_SPEED = 500 * KMH;
const NPC_ATTACK_SPEED = 500 * KMH;
const NPC_BREAK_SPEED = 540 * KMH;
const NPC_ORBIT_SPEED = 510 * KMH;
const NPC_REENGAGE_SPEED = 520 * KMH;
const NPC_ATTACK_TURN = 1.15;
const NPC_BREAK_TURN = 0.85;
const NPC_ORBIT_TURN = 0.70;
const NPC_REENGAGE_TURN = 1.00;
const NPC_ATTACK_WEAVE = 0.03;
const NPC_BREAK_WEAVE = 0.08;
const NPC_ORBIT_WEAVE = 0.10;
const NPC_REENGAGE_WEAVE = 0.025;
const NPC_CHASE_WEAVE = 1.0;       /* near (<750 m) lateral component, ≈57° */
const NPC_CHASE_WEAVE_Y = 0.30;    /* near (<750 m) vertical component, ≈17° */
/* Combined near-field peak ≈45–70° off the player's heading, in 3D. */
const NPC_SPEED_RESPONSE = 0.60;
const NPC_BANK_FACTOR = 0.55;
const NPC_BANK_MAX = 0.45;
const NPC_FIRE_RANGE_MIN = 180;
const NPC_FIRE_RANGE_MAX = 1000;
const NPC_AIM_DOT = 0.968;
const PLAYER_RADAR_RANGE = 4000;
const NPC_RADAR_RANGE = 1500;
const NPC_GUN_SPEED = 800;
const NPC_GUN_DAMAGE = 25;
const NPC_GUN_LIFE = 2.6;
const NPC_GUN_INTERVAL = extremeDifficulty ? 0.25 : 0.5; /* one gun; 4/s in extreme */
/* Aggressive profile agility: Medium < Hard < Extreme. */
const NPC_TURN_ATTACK = extremeDifficulty ? 2.40 : (difficulty === 'hard' ? 2.05 : 1.45);
const NPC_TURN_BREAK = extremeDifficulty ? 3.20 : (difficulty === 'hard' ? 2.85 : 2.05);
const NPC_TURN_ORBIT = extremeDifficulty ? 2.00 : (difficulty === 'hard' ? 1.80 : 1.25);
const NPC_TURN_REENGAGE = extremeDifficulty ? 2.50 : (difficulty === 'hard' ? 2.15 : 1.55);
const NPC_HARD_WEAVE_ATTACK = extremeDifficulty ? 0.18 : (difficulty === 'hard' ? 0.16 : 0.10);
const NPC_HARD_WEAVE_BREAK = extremeDifficulty ? 0.68 : (difficulty === 'hard' ? 0.58 : 0.32);
const NPC_HARD_WEAVE_ORBIT = extremeDifficulty ? 0.62 : (difficulty === 'hard' ? 0.55 : 0.30);
const NPC_HARD_WEAVE_REENGAGE = extremeDifficulty ? 0.14 : (difficulty === 'hard' ? 0.12 : 0.07);
const NPC_HARD_SPEED_RESPONSE = extremeDifficulty ? 2.00 : (difficulty === 'hard' ? 1.70 : 1.05);
const NPC_HARD_BANK_FACTOR = extremeDifficulty ? 1.35 : (difficulty === 'hard' ? 1.22 : 0.85);
const NPC_HARD_BANK_MAX = extremeDifficulty ? 0.98 : (difficulty === 'hard' ? 0.96 : 0.72);
const NPC_EVADE_BANK_FACTOR = 1.75;
const NPC_EVADE_BANK_MAX = 1.25;
const NPC_BAY_COUNT = 2;
const NPC_CARRIER_INDICES = difficulty === 'hard' ? [2] : (extremeDifficulty ? [2, 3] : []);
const NPC_CARRIER_INDEX = NPC_CARRIER_INDICES[0] ?? -1; /* debug/compat */
const NPC_MISSILE_FIRE_RANGE = 3000;
const NPC_MISSILE_LAUNCH_COOLDOWN = 0.9;
const NPC_EVADE_SPEED_RESPONSE = 2.80;
const NPC_EVADE_TURN_RATE = 4.20;
const NPC_BULLET_COUNT = 240;
const PLAYER_BULLET_COUNT = 480;
const MAX_PARTICLES = 700;
const CLOUD_BOX = 9000;
const USE_VOLUMETRIC_CLOUDS = true;

/* 0–100 visual cloud population; 0 disables clouds and rain lightning. */
const CLOUD_AMOUNT_KEY = 'pilot.cloudAmount';
function readCloudAmount() {
    try {
        const raw = Number(localStorage.getItem(CLOUD_AMOUNT_KEY));
        return Number.isFinite(raw) ? clamp(raw, 0, 100) : 100;
    } catch (_) {
        return 100;
    }
}
const cloudAmount = readCloudAmount();
const cloudAmountScale = cloudAmount / 100;
const cloudCoverageScale = 0.15 + cloudAmountScale * 0.85;
const cloudDensityScale = 0.60 + cloudAmountScale * 0.40;

/* Snapshot the settings that were actually applied so the JSON record stays
   in sync with the game even when the player never opens the settings page. */
playerData.settings = readSettingsFromLocalStorage();

// Settings are read when this module is evaluated. If the browser restores this
// page from the back/forward cache after the settings page changed, re-evaluate
// so difficulty HP/NPC counts/cloud amount are not stale.
window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    const storedLoadout = readLoadout();
    const loadoutChanged =
        storedLoadout.engine !== playerLoadout.engine ||
        storedLoadout.missileType !== playerLoadout.missileType ||
        storedLoadout.bays.some((b, i) => b !== playerLoadout.bays[i]);
    if (readDifficulty() !== difficulty || readCloudAmount() !== cloudAmount || loadoutChanged) {
        location.reload();
    }
});

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const LOCAL_Z = new THREE.Vector3(0, 0, 1);

const app = document.getElementById('app');

/* ============================================================
   1. Renderer / scene / camera
   ============================================================ */
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
app.appendChild(renderer.domElement);

const HORIZON = new THREE.Color(0x9dcfee);

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(HORIZON.getHex(), 0.00018);

const camera = new THREE.PerspectiveCamera(
    68,
    window.innerWidth / window.innerHeight,
    0.4,
    32000
);
camera.position.set(0, START_ALT + 2.9, 12.8);

/* ============================================================
   2. Sky dome + star field
   ============================================================ */
const skyGroup = new THREE.Group();
scene.add(skyGroup);

const skyUniforms = {
    uTop: { value: new THREE.Color(0x123f74) },
    uBottom: { value: HORIZON.clone() }
};

const skyMesh = new THREE.Mesh(
    new THREE.SphereGeometry(18000, 48, 24),
    new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        uniforms: skyUniforms,
        vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
        fragmentShader: /* glsl */ `
      uniform vec3 uTop;
      uniform vec3 uBottom;
      varying vec3 vDir;
      void main() {
        float h = clamp(vDir.y * 0.5 + 0.5, 0.0, 1.0);
        gl_FragColor = vec4(mix(uBottom, uTop, pow(h, 1.1)), 1.0);
        #include <colorspace_fragment>
      }`
    })
);
skyMesh.frustumCulled = false;
skyGroup.add(skyMesh);

const stars = (() => {
    const N = 2200;
    const pos = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
        const u = Math.random() * 2 - 1;
        const phi = Math.random() * Math.PI * 2;
        const s = Math.sqrt(1 - u * u);
        const r = 17000;
        pos[i * 3 + 0] = Math.cos(phi) * s * r;
        pos[i * 3 + 1] = u * r;
        pos[i * 3 + 2] = Math.sin(phi) * s * r;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.PointsMaterial({
        color: 0xdff0ff,
        size: 38,
        sizeAttenuation: true,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        fog: false,
        blending: THREE.AdditiveBlending
    });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false;
    return pts;
})();
skyGroup.add(stars);

/* ============================================================
   3. Lights
   ============================================================ */
const hemi = new THREE.HemisphereLight(0xd6ecff, 0x0e2436, 1.15);
scene.add(hemi);

const sun = new THREE.DirectionalLight(0xfff4dd, 2.1);
sun.position.set(300, 500, 180);
scene.add(sun);

/* ============================================================
   4. Infinite ocean
   ============================================================ */
const GROUND_SIZE = 60000;
const TILE = 80;

function makeGridTexture() {
    const S = 256;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = S;
    const ctx = canvas.getContext('2d');

    const grad = ctx.createLinearGradient(0, 0, S, S);
    grad.addColorStop(0, '#0d2b46');
    grad.addColorStop(1, '#10395a');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, S, S);

    ctx.strokeStyle = 'rgba(110, 200, 255, 0.10)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(S / 2, 0); ctx.lineTo(S / 2, S);
    ctx.moveTo(0, S / 2); ctx.lineTo(S, S / 2);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(120, 215, 255, 0.34)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(0, 0); ctx.lineTo(S, 0);
    ctx.moveTo(0, 0); ctx.lineTo(0, S);
    ctx.stroke();

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    tex.repeat.set(GROUND_SIZE / TILE, GROUND_SIZE / TILE);
    return tex;
}

const groundTex = makeGridTexture();

const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(GROUND_SIZE, GROUND_SIZE),
    // Lambert avoids the grazing-angle sun highlight that turned the flat ocean
    // into horizontal orange/black strips at twilight. A faint emissive tint
    // keeps the horizon readable after sunset without washing out daylight.
    new THREE.MeshLambertMaterial({
        color: 0x14344e,
        emissive: 0x06111c,
        emissiveIntensity: 0.55
    })
);
ground.rotation.x = -Math.PI / 2;
scene.add(ground);

/* ============================================================
   5. Aircraft factory, player aircraft, guns and lights
   ============================================================ */
function createAirplane(livery, trim, tint = true) {
    if (planeTemplate) {
        const g = planeTemplate.clone(true);
        const materials = [];
        g.traverse((child) => {
            if (!child.isMesh) return;
            child.material = child.material.clone();
            materials.push(child.material);
        });

        const bodyMat = materials[0] || new THREE.MeshStandardMaterial({
            color: livery,
            roughness: 0.45,
            metalness: 0.35
        });
        if (tint && livery !== undefined) {
            bodyMat.color.lerp(new THREE.Color(livery), 0.78).multiplyScalar(1.45);
            for (const mat of materials) {
                if (mat !== bodyMat) mat.color.lerp(new THREE.Color(livery ?? 0xffffff), 0.28);
            }
        }

        return { group: g, bodyMat, trimMat: bodyMat, materials };
    }

    const bodyMat = new THREE.MeshStandardMaterial({ color: livery, roughness: 0.45, metalness: 0.35 });
    const trimMat = new THREE.MeshStandardMaterial({ color: trim, roughness: 0.50, metalness: 0.20 });
    const glassMat = new THREE.MeshStandardMaterial({ color: 0x14202c, roughness: 0.10, metalness: 0.90 });
    const darkMat = new THREE.MeshStandardMaterial({ color: 0x2b2f36, roughness: 0.60, metalness: 0.60 });

    const g = new THREE.Group();

    const fuselage = new THREE.Mesh(new THREE.CapsuleGeometry(0.62, 4.4, 8, 16), bodyMat);
    fuselage.rotation.x = Math.PI / 2;
    g.add(fuselage);

    const nose = new THREE.Mesh(new THREE.ConeGeometry(0.62, 1.3, 16), bodyMat);
    nose.rotation.x = -Math.PI / 2;
    nose.position.z = -3.0;
    g.add(nose);

    const prop = new THREE.Group();
    const bladeA = new THREE.Mesh(new THREE.BoxGeometry(0.16, 2.6, 0.06), darkMat);
    const bladeB = bladeA.clone();
    bladeB.rotation.z = Math.PI / 2;
    prop.add(bladeA, bladeB);

    const spinner = new THREE.Mesh(new THREE.ConeGeometry(0.22, 0.55, 12), trimMat);
    spinner.rotation.x = -Math.PI / 2;
    spinner.position.z = -0.18;
    prop.add(spinner);

    prop.position.z = -3.75;
    g.add(prop);

    const wing = new THREE.Mesh(new THREE.BoxGeometry(9.5, 0.16, 1.7), trimMat);
    wing.position.set(0, -0.05, -0.2);
    g.add(wing);

    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.14, 1.4, 1.1), bodyMat);
    fin.position.set(0, 0.85, 2.1);
    g.add(fin);

    const stab = new THREE.Mesh(new THREE.BoxGeometry(3.6, 0.14, 0.9), trimMat);
    stab.position.set(0, 0.15, 2.15);
    g.add(stab);

    const canopy = new THREE.Mesh(new THREE.SphereGeometry(0.52, 16, 12), glassMat);
    canopy.scale.set(1, 0.85, 1.8);
    canopy.position.set(0, 0.45, -0.55);
    g.add(canopy);

    g.userData.prop = prop;
    g.userData.bodyMat = bodyMat;

    return { group: g, bodyMat, trimMat, materials: [bodyMat, trimMat] };
}

const playerPlane = createAirplane(0xb9c3cc, 0xe8eef4, false);
const aircraft = playerPlane.group;
aircraft.position.set(0, START_ALT, 0);
scene.add(aircraft);

/* Aircraft exterior lighting is disabled entirely. */

/* ---------- glow texture / nav lights ---------- */
function makeGlowTexture() {
    const S = 128;
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    g.addColorStop(0.00, 'rgba(255,255,255,1)');
    g.addColorStop(0.25, 'rgba(255,255,255,0.65)');
    g.addColorStop(0.60, 'rgba(255,255,255,0.15)');
    g.addColorStop(1.00, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
}

const glowTex = makeGlowTexture();
let elapsed = 0;

/* ---------- twin gun ports + muzzle flashes (barrels are part of the GLB) ---------- */
const muzzleLocal = [
    new THREE.Vector3(-2.65, -0.12, -1.85),
    new THREE.Vector3( 2.65, -0.12, -1.85)
];
const muzzleFlashes = [];

for (const side of [-1, 1]) {
    const flash = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTex,
        color: 0xffd27a,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false
    }));
    flash.position.set(side * 2.65, -0.12, -2.0);
    flash.scale.setScalar(4.2);
    flash.visible = false;
    aircraft.add(flash);
    muzzleFlashes.push(flash);
}

/* ============================================================
   6. Clouds — three detailed weather libraries
   ============================================================ */
const puffGeo = new THREE.SphereGeometry(1, 14, 10);

const CLOUD_SPECS = {
    cumulus:      { count: [14, 22], sx: [170, 320], sy: [70, 150],  sz: [150, 290], base: [40, 72],  yScale: [0.60, 1.00], flatBase: true },
    cirrus:       { count: [8, 14],  sx: [400, 720], sy: [20, 55],   sz: [80, 170],  base: [32, 60],  yScale: [0.14, 0.24], flatBase: false },
    cumulonimbus: { count: [22, 34], sx: [250, 430], sy: [160, 330], sz: [210, 380], base: [46, 82],  yScale: [0.58, 0.98], flatBase: true },
    nimbostratus: { count: [16, 26], sx: [400, 760], sy: [60, 130],  sz: [300, 600], base: [42, 76],  yScale: [0.30, 0.50], flatBase: true },
    stratus:      { count: [14, 22], sx: [360, 700], sy: [30, 80],   sz: [280, 560], base: [38, 68],  yScale: [0.22, 0.36], flatBase: true }
};

function makePuffPart(px, py, pz, sx, sy, sz, rot) {
    const g = puffGeo.clone();
    const quat = new THREE.Quaternion().setFromEuler(
        new THREE.Euler(rand(-rot, rot), rand(0, TAU), rand(-rot, rot))
    );
    g.applyMatrix4(new THREE.Matrix4().compose(
        new THREE.Vector3(px, py, pz),
        quat,
        new THREE.Vector3(sx, sy, sz)
    ));
    return g;
}

function buildCloudGeometry(kind, supercell = false) {
    const spec = CLOUD_SPECS[kind];
    const boost = supercell ? 1.9 : 1;
    const parts = [];

    const count = Math.floor(rand(spec.count[0], spec.count[1] + 1)) + (supercell ? 7 : 0);
    const spreadX = rand(spec.sx[0], spec.sx[1]) * boost;
    const spreadY = rand(spec.sy[0], spec.sy[1]) * boost;
    const spreadZ = rand(spec.sz[0], spec.sz[1]) * boost;
    const baseMin = rand(spec.base[0], spec.base[1]) * boost;
    const baseMax = baseMin * rand(1.15, 1.55);

    for (let i = 0; i < count; i++) {
        const base = rand(baseMin, baseMax);
        let px = (Math.random() - 0.5) * spreadX;
        let py = (Math.random() - 0.48) * spreadY;
        let pz = (Math.random() - 0.5) * spreadZ;

        let sx = rand(0.82, 1.28);
        let sy = rand(spec.yScale[0], spec.yScale[1]);
        let sz = rand(0.82, 1.28);

        if (spec.flatBase && i < count * 0.32) {
            py = -spreadY * 0.43 + rand(-0.03, 0.10) * spreadY;
            sy *= 0.52;
            sx *= 1.04;
            sz *= 1.04;
        }

        if (kind === 'cirrus') {
            sx = rand(1.55, 2.7);
            sz = rand(0.70, 1.25);
            px *= 1.15;
        }

        parts.push(makePuffPart(px, py, pz, base * sx, base * sy, base * sz, 0.3));
    }

    /* Smaller billows around the crown and flanks break up the silhouette. */
    if (kind !== 'cirrus') {
        const detailCount = Math.round(count * 0.6);
        for (let i = 0; i < detailCount; i++) {
            const ang = rand(0, TAU);
            const radial = rand(0.40, 1.00);
            const base = baseMin * rand(0.22, 0.48);
            const px = Math.cos(ang) * spreadX * 0.42 * radial;
            const pz = Math.sin(ang) * spreadZ * 0.42 * radial;
            const py = (Math.random() - 0.28) * spreadY * 0.55;

            let sx = rand(0.85, 1.40);
            let sy = rand(0.55, 1.00);
            let sz = rand(0.85, 1.40);

            if (kind === 'stratus' || kind === 'nimbostratus') {
                sy *= 0.55;
            }

            parts.push(makePuffPart(px, py, pz, base * sx, base * sy, base * sz, 0.3));
        }
    }

    /* storm anvil tops: several soft lobes rather than one flat disc */
    if (kind === 'cumulonimbus' || supercell) {
        const n = supercell ? 9 : 6;
        for (let i = 0; i < n; i++) {
            const base = baseMax * rand(0.52, 1.15);
            const py = spreadY * rand(0.36, 0.55);
            const px = (Math.random() - 0.5) * spreadX * 0.62;
            const pz = (Math.random() - 0.5) * spreadZ * 0.56;
            parts.push(makePuffPart(
                px, py, pz,
                base * rand(2.0, 3.2),
                base * rand(0.14, 0.26),
                base * rand(1.3, 2.2),
                0.14
            ));
        }
    }

    const merged = mergeGeometries(parts, false);
    parts.forEach((p) => p.dispose());

    merged.computeBoundingBox();
    merged.computeBoundingSphere();
    const minY = merged.boundingBox.min.y;
    const maxY = merged.boundingBox.max.y;
    const range = Math.max(1, maxY - minY);

    const pos = merged.attributes.position;
    const nor = merged.attributes.normal;
    const colors = new Float32Array(pos.count * 3);

    for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        const y = pos.getY(i);
        const z = pos.getZ(i);
        const h = clamp((y - minY) / range, 0, 1);
        const ny = nor ? nor.getY(i) : 0;

        let shade;
        if (kind === 'cirrus') {
            shade = 0.88 + 0.12 * h;
        } else if (kind === 'stratus' || kind === 'nimbostratus') {
            shade = 0.72 + 0.15 * h + 0.10 * Math.max(0, ny);
        } else {
            shade = 0.62 + 0.24 * Math.max(0, ny) + 0.20 * Math.pow(h, 0.75);
        }

        shade *= 0.965
            + 0.030 * Math.sin(x * 0.052 + z * 0.041 + h * 7.0)
            + 0.012 * Math.sin(x * 0.19 + z * 0.17 - h * 13.0);
        const v = clamp(shade, 0.50, 1.0);
        colors[i * 3 + 0] = v;
        colors[i * 3 + 1] = v;
        colors[i * 3 + 2] = v;
    }

    merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    return merged;
}

const cloudSets = { clear: [], rain: [], fog: [] };
const cloudMats = {};

function makeCloudMaterial(opacity) {
    return new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 1.0,
        metalness: 0.0,
        flatShading: false,
        vertexColors: true,
        transparent: true,
        opacity,
        depthWrite: opacity > 0.9
    });
}

function makeCloudSet(name, entries) {
    const mat = makeCloudMaterial(name === 'clear' ? 1 : 0);
    cloudMats[name] = mat;
    let superCount = 0;

    for (const entry of entries) {
        for (let i = 0; i < entry.count; i++) {
            const canSuper = entry.superChance && superCount < entry.superMax;
            const supercell = !!canSuper && Math.random() < entry.superChance;
            if (supercell) superCount++;

            const geometry = buildCloudGeometry(entry.kind, supercell);
            const mesh = new THREE.Mesh(geometry, mat);

            const angle = rand(0, TAU);
            const dist = Math.sqrt(Math.random()) * CLOUD_BOX;
            let x = Math.cos(angle) * dist;
            let z = Math.sin(angle) * dist;
            let y = rand(entry.alt[0], entry.alt[1]);

            /* Keep the opening view out of a cloud. */
            if (Math.hypot(x, z) < 900 && Math.abs(y - START_ALT) < 270) {
                x += (x >= 0 ? 1 : -1) * 1650;
                z += (z >= 0 ? 1 : -1) * 950;
            }

            mesh.position.set(x, y, z);
            mesh.rotation.y = rand(0, TAU);
            mesh.scale.setScalar(supercell ? rand(0.95, 1.20) : rand(entry.size[0], entry.size[1]));
            mesh.visible = mat.opacity > 0.015;

            /* Shared material opacity is weather-driven only. Never mutate it
               per cloud/per frame: that made transparency depend on draw order. */
            const cloudRadius = Math.max(1, geometry.boundingSphere.radius);
            mesh.userData.cloudRadius = cloudRadius;

            cloudSets[name].push(mesh);
            scene.add(mesh);
        }
    }
}

/* clear: fair-weather cumulus + high cirrus */
makeCloudSet('clear', [
    { kind: 'cumulus', count: 150, alt: [380, 1450], size: [0.75, 1.55], superChance: 0.07, superMax: 3 },
    { kind: 'cirrus',  count: 26, alt: [1600, 2400], size: [0.80, 1.50] }
]);

/* rain: towering cumulonimbus + layered nimbostratus */
makeCloudSet('rain', [
    { kind: 'cumulonimbus', count: 40, alt: [420, 1450], size: [0.80, 1.40], superChance: 0.08, superMax: 3 },
    { kind: 'nimbostratus', count: 70, alt: [600, 1500], size: [0.85, 1.60] }
]);

/* fog: low, wide, soft stratus */
makeCloudSet('fog', [
    { kind: 'stratus', count: 90, alt: [240, 720], size: [1.00, 1.90] }
]);

/* ============================================================
   Volumetric cloud renderer v2 (inlined; approved B renderer)
   Depth-aware Perlin-Worley raymarch. No performance clamp:
   full-resolution scene + cloud render targets.
   ============================================================ */

const CLOUD_V2_STEPS = 64;

function cloudHash3(x, y, z, seed) {
    let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) +
        Math.imul(z, 1440662683) + Math.imul(seed, 2246822519);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967295;
}
const cloudFade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
const CLOUD_GRADS = [
    [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
    [1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0],
    [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1],
];
function cloudGrad(ix, iy, iz, x, y, z, seed) {
    const g = CLOUD_GRADS[Math.floor(cloudHash3(ix, iy, iz, seed) * CLOUD_GRADS.length)];
    return g[0] * x + g[1] * y + g[2] * z;
}
function cloudPerlin(x, y, z, period, seed) {
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    const xf = x - xi, yf = y - yi, zf = z - zi;
    const u = cloudFade(xf), v = cloudFade(yf), w = cloudFade(zf);
    const wrap = (a) => ((a % period) + period) % period;
    const x0 = wrap(xi), y0 = wrap(yi), z0 = wrap(zi);
    const x1 = wrap(xi + 1), y1 = wrap(yi + 1), z1 = wrap(zi + 1);
    const n000 = cloudGrad(x0, y0, z0, xf, yf, zf, seed);
    const n100 = cloudGrad(x1, y0, z0, xf - 1, yf, zf, seed);
    const n010 = cloudGrad(x0, y1, z0, xf, yf - 1, zf, seed);
    const n110 = cloudGrad(x1, y1, z0, xf - 1, yf - 1, zf, seed);
    const n001 = cloudGrad(x0, y0, z1, xf, yf, zf - 1, seed);
    const n101 = cloudGrad(x1, y0, z1, xf - 1, yf, zf - 1, seed);
    const n011 = cloudGrad(x0, y1, z1, xf, yf - 1, zf - 1, seed);
    const n111 = cloudGrad(x1, y1, z1, xf - 1, yf - 1, zf - 1, seed);
    const c00 = n000 + (n100 - n000) * u;
    const c10 = n010 + (n110 - n010) * u;
    const c01 = n001 + (n101 - n001) * u;
    const c11 = n011 + (n111 - n011) * u;
    const c0 = c00 + (c10 - c00) * v;
    const c1 = c01 + (c11 - c01) * v;
    return c0 + (c1 - c0) * w;
}
function cloudPerlinFbm(x, y, z, period, octaves, seed) {
    let sum = 0, amp = .5, norm = 0;
    for (let o = 0; o < octaves; o++) {
        sum += cloudPerlin(x * period, y * period, z * period, period, seed + o * 31) * amp;
        norm += amp; amp *= .5; period *= 2;
    }
    return sum / norm;
}
function cloudWorley(x, y, z, period, seed) {
    const px = x * period, py = y * period, pz = z * period;
    const ix = Math.floor(px), iy = Math.floor(py), iz = Math.floor(pz);
    let best = 10;
    for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const cx = ix + dx, cy = iy + dy, cz = iz + dz;
        const wx = ((cx % period) + period) % period;
        const wy = ((cy % period) + period) % period;
        const wz = ((cz % period) + period) % period;
        const fx = cx + cloudHash3(wx, wy, wz, seed);
        const fy = cy + cloudHash3(wx, wy, wz, seed + 101);
        const fz = cz + cloudHash3(wx, wy, wz, seed + 211);
        const ddx = fx - px, ddy = fy - py, ddz = fz - pz;
        best = Math.min(best, ddx * ddx + ddy * ddy + ddz * ddz);
    }
    return 1 - Math.sqrt(best) / .85;
}
function makeVolumetricNoise(size = 64) {
    const data = new Uint8Array(size * size * size * 4);
    let i = 0;
    for (let z = 0; z < size; z++) for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const u = (x + .5) / size, v = (y + .5) / size, w = (z + .5) / size;
        const p = cloudPerlinFbm(u, v, w, 4, 4, 101) * .5 + .5;
        const w4 = cloudWorley(u, v, w, 4, 211);
        const w8 = cloudWorley(u, v, w, 8, 307);
        const w16 = cloudWorley(u, v, w, 16, 401);
        const w32 = cloudWorley(u, v, w, 32, 503);
        data[i++] = Math.round(clamp(p * .58 + w4 * .42, 0, 1) * 255);
        data[i++] = Math.round(clamp(w8, 0, 1) * 255);
        data[i++] = Math.round(clamp(w16, 0, 1) * 255);
        data[i++] = Math.round(clamp(w32, 0, 1) * 255);
    }
    const tex = new THREE.Data3DTexture(data, size, size, size);
    tex.format = THREE.RGBAFormat;
    tex.type = THREE.UnsignedByteType;
    tex.minFilter = tex.magFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
    tex.unpackAlignment = 1;
    tex.needsUpdate = true;
    return tex;
}

const CLOUD_V2_VERTEX = /* glsl */`
    out vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position, 1.0); }
`;

class CloudType {
    constructor(cfg) {
        Object.assign(this, cfg);
        this.seed = new THREE.Vector3(
            (this.id.charCodeAt(0) % 17) * 1.37,
            (this.id.length % 19) * 1.71,
            (this.id.charCodeAt(this.id.length - 1) % 23) * 0.93,
        );
    }

    weightFor(rain, fog) {
        const clear = clamp(1 - rain - fog, 0, 1);
        return clear * this.weights.clear + rain * this.weights.rain + fog * this.weights.fog;
    }
}

/*
 * CloudType descriptors. Ranges deliberately overlap: these are populations, not
 * hard horizontal bands. A small amount of every adjacent family survives in the
 * weather blend so the sky never has an empty altitude shelf.
 */
const CLOUD_TYPES = [
    new CloudType({ id: 'stratus', layer: 'low', hMin: 150, hMax: 1300, coverage: .52, density: .075, freq: .00023, stretchXZ: 1.8, stretchY: 2.8, weights: { clear: 0, rain: .35, fog: 1 } }),
    new CloudType({ id: 'cumulus', layer: 'low', hMin: 450, hMax: 2700, coverage: .50, density: .100, freq: .00024, stretchXZ: 1.2, stretchY: 1.0, weights: { clear: 1, rain: .18, fog: 0 } }),
    new CloudType({ id: 'cumulonimbus', layer: 'low-mid', hMin: 500, hMax: 9500, coverage: .58, density: .110, freq: .00018, stretchXZ: 1.45, stretchY: 1.7, weights: { clear: .05, rain: .85, fog: .05 } }),
    new CloudType({ id: 'nimbostratus', layer: 'low-mid', hMin: 400, hMax: 4800, coverage: .58, density: .085, freq: .00016, stretchXZ: 2.8, stretchY: .55, weights: { clear: 0, rain: 1, fog: .15 } }),
    new CloudType({ id: 'altocumulus', layer: 'mid', hMin: 2200, hMax: 6200, coverage: .40, density: .072, freq: .00031, stretchXZ: 1.9, stretchY: .8, weights: { clear: .35, rain: .15, fog: .20 } }),
    new CloudType({ id: 'altostratus', layer: 'mid', hMin: 2600, hMax: 7200, coverage: .46, density: .062, freq: .00019, stretchXZ: 2.6, stretchY: .55, weights: { clear: .10, rain: .50, fog: .35 } }),
    new CloudType({ id: 'cirrostratus', layer: 'high', hMin: 6000, hMax: 10800, coverage: .38, density: .050, freq: .00013, stretchXZ: 3.4, stretchY: .35, weights: { clear: .18, rain: .28, fog: .08 } }),
    new CloudType({ id: 'cirrus', layer: 'high', hMin: 7000, hMax: 13000, coverage: .32, density: .058, freq: .00011, stretchXZ: 4.2, stretchY: .28, weights: { clear: .60, rain: .08, fog: 0 } }),
];

let activeCloudTypes = [];

function selectCloudTypes(rain, fog) {
    if (cloudAmount <= 0) return [];
    const typeLimit = Math.max(1, Math.min(4, Math.round(1 + cloudAmountScale * 3)));
    const ranked = CLOUD_TYPES.map((type) => ({ type, weight: type.weightFor(rain, fog) }))
        .filter((entry) => entry.weight > 0.015)
        .sort((a, b) => b.weight - a.weight)
        .slice(0, typeLimit);
    const sum = ranked.reduce((acc, entry) => acc + entry.weight, 0) || 1;
    return ranked.map((entry) => ({ ...entry, weight: entry.weight / sum }));
}

const CLOUD_V2_FRAGMENT = /* glsl */`
    precision highp float;
    precision highp sampler3D;
    in vec2 vUv;
    out vec4 fragColor;
    uniform sampler2D tDepth;
    uniform sampler2D tScene;
    uniform sampler3D tNoise;
    uniform mat4 uProjInv;
    uniform mat4 uCamWorld;
    uniform vec3 uCamPos;
    uniform vec3 uSunDir;
    uniform vec3 uSunColor;
    uniform float uSunIntensity;
    uniform vec3 uSkyTop;
    uniform vec3 uSkyBottom;
    uniform vec3 uCloudColor;
    uniform float uDayF;
    uniform int uTypeCount;
    uniform vec4 uTypeA[4]; // hMin, hMax, coverage, density
    uniform vec4 uTypeB[4]; // frequency, stretchXZ, stretchY, weight
    uniform vec4 uTypeC[4]; // seed offset xyz, softness
    uniform float uRayTop;
    uniform float uAbsorb;
    uniform vec3 uSeed;
    uniform vec3 uSpawn;
    uniform float uTime;
    float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
    float sat(float x) { return clamp(x, 0., 1.); }
    vec3 toSRGB(vec3 c) {
        c = max(c, vec3(0.));
        vec3 lo = c * 12.92;
        vec3 hi = 1.055 * pow(c, vec3(1. / 2.4)) - .055;
        return mix(hi, lo, step(c, vec3(.0031308)));
    }
    float typeProfile(float y, vec4 a) {
        float h = (y - a.x) / max(1., a.y - a.x);
        return smoothstep(0., .10, h) * smoothstep(1., .72, h);
    }
    float typeDensity(vec3 p, int i, float region) {
        vec4 a = uTypeA[i];
        vec4 b = uTypeB[i];
        vec4 c = uTypeC[i];
        if (a.w <= 0. || b.w <= 0.) return 0.;
        float pr = typeProfile(p.y, a);
        if (pr <= 0.) return 0.;
        vec3 q = p * b.x;
        q.xz /= max(b.y, .06);
        q.y /= max(b.z, .06);
        q += uSeed + c.xyz * .01;
        float base = texture(tNoise, q).r;
        float detail = texture(tNoise, q * 3.7 + uSeed * .31).b;
        float cov = clamp(a.z + (region - .5) * .55, .02, .90);
        float shape = smoothstep(1. - cov * 1.35, 1., base * .68 + region * .32);
        shape *= pr;
        float erosion = smoothstep(.20, .80, detail);
        shape = sat(shape * (.72 + .42 * erosion) - (1. - erosion) * .055);
        return shape * a.w * b.w;
    }
    float density(vec3 p) {
        float region = texture(tNoise, p * .000018 + uSeed * .19).g;
        float d = 0.;
        for (int i = 0; i < 4; i++) {
            if (i >= uTypeCount) break;
            d += typeDensity(p, i, region);
        }
        d *= smoothstep(420., 1150., distance(p, uSpawn));
        return d;
    }
    void main() {
        vec2 ndc = vUv * 2. - 1.;
        vec4 vr = uProjInv * vec4(ndc, 1., 1.);
        vr.xyz /= vr.w;
        vec3 rd = normalize(mat3(uCamWorld) * normalize(vr.xyz));
        float depth = texture(tDepth, vUv).x;
        float sceneDist = 24000.;
        if (depth < .999999) {
            vec4 sv = uProjInv * vec4(ndc, depth * 2. - 1., 1.);
            sv.xyz /= sv.w;
            vec3 sw = (uCamWorld * vec4(sv.xyz, 1.)).xyz;
            sceneDist = length(sw - uCamPos);
        }
        float t0 = 0., t1 = min(sceneDist, uRayTop * 1.8);
        if (abs(rd.y) > .00001) {
            float ta = (-120. - uCamPos.y) / rd.y;
            float tb = (uRayTop + 400. - uCamPos.y) / rd.y;
            t0 = max(t0, min(ta, tb));
            t1 = min(t1, max(ta, tb));
        } else if (uCamPos.y < -120. || uCamPos.y > uRayTop + 400.) {
            fragColor = vec4(0.); return;
        }
        if (t1 <= t0) { fragColor = vec4(0.); return; }
        /* Non-uniform march: spend 16 samples on the first 1.3 km so low
           altitude cloud bases have real vertical structure, then 48 samples
           across the rest of the slab. Total cost is unchanged. */
        float nearEnd = min(t1, t0 + 1300.0);
        float nearSpan = max(nearEnd - t0, 1e-3);
        float farSpan = max(t1 - nearEnd, 1e-3);
        float jitter = hash12(gl_FragCoord.xy + fract(uTime) * 17.0);
        float cameraVeil = smoothstep(.002, .038, density(uCamPos)) * .92;
        vec3 accum = vec3(0.);
        float trans = 1.;
        float mu = max(dot(rd, uSunDir), 0.);
        float phase = .55 + .9 * pow(mu, 8.);
        for (int i = 0; i < 64; i++) {
            float t;
            float dt;
            if (i < 16) {
                float s = (float(i) + jitter) / 16.0;
                t = t0 + nearSpan * s;
                dt = nearSpan / 16.0;
            } else {
                float s = (float(i - 16) + jitter) / 48.0;
                t = nearEnd + farSpan * s;
                dt = farSpan / 48.0;
            }
            vec3 p = uCamPos + rd * t;
            /* Exact empty-space skip: the birth clear pocket is zero density. */
            if (distance(p, uSpawn) < 420.0) continue;
            float dens = density(p);
            if (dens > .002) {
                float lightT = 1.;
                for (int j = 1; j <= 4; j++) {
                    float sd = density(p + uSunDir * (float(j) * 130.));
                    lightT *= exp(-sd * 130. * uAbsorb * 1.55);
                }
                lightT = clamp(lightT, 0., 1.);
                float h = clamp(p.y / uRayTop, 0., 1.);
                vec3 ambient = mix(uSkyBottom, uSkyTop, clamp(p.y / 10000., 0., 1.)) * .56;
                vec3 direct = uSunColor * uSunIntensity * lightT * (.26 + .62 * phase);
                vec3 col = uCloudColor * (ambient + direct);
                col += uSunColor * uSunIntensity * pow(mu, 28.) * lightT * .14;
                col *= mix(.64, 1.14, smoothstep(0., .78, h));
                vec3 scatterTint = mix(vec3(.015, .020, .028), vec3(.88, .92, .98), uDayF);
                col = mix(col, scatterTint, smoothstep(.32, .86, 1. - trans) * .42);
                float lum = dot(col, vec3(.299, .587, .114));
                col = mix(vec3(lum), col, .34);
                col = clamp(col, 0., 1.);
                float ext = exp(-dens * dt * uAbsorb);
                float a = trans * (1. - ext);
                accum += col * a;
                trans *= ext;
                if (trans < .015) break;
            }
        }
        vec3 veilTint = mix(vec3(.025, .032, .045), vec3(.93, .95, .98), uDayF);
        vec3 finalRgb = mix(accum, veilTint, cameraVeil);
        float alpha = max(1. - trans, cameraVeil);
        /* Match the former RGBA8 cloud render target exactly: the old
           composite divided the stored (quantized) premultiplied color. */
        alpha = floor(alpha * 255.0 + .5) / 255.0;
        finalRgb = floor(finalRgb * 255.0 + .5) / 255.0;
        vec3 cloudRgb = finalRgb / max(alpha, 1e-4);
        alpha = smoothstep(.004, .06, alpha) * alpha;
        vec3 scene = texture(tScene, vUv).rgb;
        fragColor = vec4(toSRGB(scene * (1. - alpha) + cloudRgb * alpha), 1.);
    }
`;

const CLOUD_V2_COMPOSITE = /* glsl */`
    precision highp float;
    in vec2 vUv;
    out vec4 fragColor;
    uniform sampler2D tScene;
    uniform sampler2D tCloud;
    vec3 sRGB(vec3 c) {
        c = max(c, vec3(0.));
        vec3 lo = c * 12.92;
        vec3 hi = 1.055 * pow(c, vec3(1. / 2.4)) - .055;
        return mix(hi, lo, step(c, vec3(.0031308)));
    }
    void main() {
        vec3 scene = texture(tScene, vUv).rgb;
        vec4 cloud = texture(tCloud, vUv);
        float a = cloud.a;
        vec3 rgb = cloud.rgb / max(a, 1e-4);
        a = smoothstep(.004, .06, a) * a;
        vec3 col = scene * (1. - a) + rgb * a;
        fragColor = vec4(sRGB(col), 1.);
    }
`;

function createVolumetricCloudSystem() {
    const noise = makeVolumetricNoise(96);
    const width = Math.max(1, renderer.domElement.width);
    const height = Math.max(1, renderer.domElement.height);
    const worldRT = new THREE.WebGLRenderTarget(width, height, {
        minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat, type: THREE.UnsignedByteType,
    });
    worldRT.depthTexture = new THREE.DepthTexture(width, height, THREE.UnsignedIntType);
    const uniforms = {
        tDepth: { value: null },
        tScene: { value: worldRT.texture },
        tNoise: { value: noise },
        uProjInv: { value: new THREE.Matrix4() },
        uCamWorld: { value: new THREE.Matrix4() },
        uCamPos: { value: new THREE.Vector3() },
        uSunDir: { value: new THREE.Vector3(-.35, .78, .52).normalize() },
        uSunColor: { value: new THREE.Color(0xfff0d4) },
        uSunIntensity: { value: 2.2 },
        uSkyTop: { value: new THREE.Color(0x123f74) },
        uSkyBottom: { value: new THREE.Color(0x9dcfee) },
        uCloudColor: { value: new THREE.Color(.92, .94, .97) },
        uDayF: { value: 1 },
        uTypeCount: { value: 0 },
        uTypeA: { value: Array.from({ length: 4 }, () => new THREE.Vector4()) },
        uTypeB: { value: Array.from({ length: 4 }, () => new THREE.Vector4()) },
        uTypeC: { value: Array.from({ length: 4 }, () => new THREE.Vector4()) },
        uRayTop: { value: 13400 },
        uAbsorb: { value: .11 },
        uSeed: { value: new THREE.Vector3(Math.random() * 40, Math.random() * 40, Math.random() * 40) },
        uSpawn: { value: new THREE.Vector3(0, START_ALT, 0) },
        uTime: { value: 0 },
    };
    const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const quad = new THREE.PlaneGeometry(2, 2);
    const cloudScene = new THREE.Scene();
    cloudScene.add(new THREE.Mesh(quad, new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3, uniforms, vertexShader: CLOUD_V2_VERTEX,
        fragmentShader: CLOUD_V2_FRAGMENT, depthTest: false, depthWrite: false,
    })));
    function resize() {
        const w = renderer.domElement.width;
        const h = renderer.domElement.height;
        worldRT.setSize(w, h);
    }

    function applyTypeMix(mix) {
        activeCloudTypes = mix;
        uniforms.uTypeCount.value = mix.length;
        for (let i = 0; i < 4; i++) {
            const entry = mix[i];
            const a = uniforms.uTypeA.value[i];
            const b = uniforms.uTypeB.value[i];
            const c = uniforms.uTypeC.value[i];
            if (!entry) {
                a.set(0, 0, 0, 0);
                b.set(0, 0, 0, 0);
                c.set(0, 0, 0, 0);
                continue;
            }
            const t = entry.type;
            a.set(t.hMin, t.hMax, t.coverage * cloudCoverageScale, t.density * cloudDensityScale);
            b.set(t.freq, t.stretchXZ, t.stretchY, entry.weight);
            c.set(t.seed.x, t.seed.y, t.seed.z, 0);
        }
    }

    applyTypeMix(selectCloudTypes(0, 0));

    function setEnvironment(env) {
        applyTypeMix(selectCloudTypes(env.rain, env.fog));
        uniforms.uRayTop.value = 13400;
        uniforms.uSunIntensity.value = env.sunIntensity;
        if (env.sunDir) uniforms.uSunDir.value.copy(env.sunDir).normalize();
        if (env.sunColor) uniforms.uSunColor.value.copy(env.sunColor);
        if (env.skyTop) uniforms.uSkyTop.value.copy(env.skyTop);
        if (env.skyBottom) uniforms.uSkyBottom.value.copy(env.skyBottom);
        if (env.cloudColor) uniforms.uCloudColor.value.copy(env.cloudColor);
        if (env.dayFactor !== undefined) uniforms.uDayF.value = env.dayFactor;
    }

    function render(dt) {
        uniforms.uTime.value += dt;
        camera.updateMatrixWorld();
        uniforms.uCamWorld.value.copy(camera.matrixWorld);
        uniforms.uProjInv.value.copy(camera.projectionMatrixInverse);
        uniforms.uCamPos.value.copy(camera.position);
        uniforms.tDepth.value = worldRT.depthTexture;
        worldRT.texture.colorSpace = THREE.LinearSRGBColorSpace;
        renderer.setRenderTarget(worldRT);
        renderer.render(scene, camera);
        renderer.setRenderTarget(null);
        renderer.clear();
        renderer.render(cloudScene, cam);
    }

    return { render, resize, setEnvironment, uniforms, worldRT, enabled: true };
}

const volumetricClouds = createVolumetricCloudSystem();

/* ============================================================
   7. Rain
   ============================================================ */
const RAIN_N = 3000;
const RAIN_R = 320;
const RAIN_H = 260;
const RAIN_FALL = 95;
const RAIN_STREAK = 3.4;

const rainPositions = new Float32Array(RAIN_N * 2 * 3);
const rainEnds = new Float32Array(RAIN_N * 2);

for (let i = 0; i < RAIN_N; i++) {
    const x = (Math.random() * 2 - 1) * RAIN_R;
    const y = Math.random() * RAIN_H;
    const z = (Math.random() * 2 - 1) * RAIN_R;

    rainPositions[i * 6 + 0] = x;
    rainPositions[i * 6 + 1] = y;
    rainPositions[i * 6 + 2] = z;
    rainPositions[i * 6 + 3] = x;
    rainPositions[i * 6 + 4] = y;
    rainPositions[i * 6 + 5] = z;

    rainEnds[i * 2 + 0] = 0;
    rainEnds[i * 2 + 1] = 1;
}

const rainGeo = new THREE.BufferGeometry();
rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPositions, 3));
rainGeo.setAttribute('aEnd', new THREE.BufferAttribute(rainEnds, 1));

const rainMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
        uTime: { value: 0 },
        uCam: { value: new THREE.Vector3() },
        uR: { value: RAIN_R },
        uH: { value: RAIN_H },
        uFall: { value: RAIN_FALL },
        uStreak: { value: RAIN_STREAK },
        uOpacity: { value: 0 },
        uColor: { value: new THREE.Color(0xbcd8ee) }
    },
    vertexShader: /* glsl */ `
    uniform float uTime;
    uniform vec3  uCam;
    uniform float uR;
    uniform float uH;
    uniform float uFall;
    uniform float uStreak;
    attribute float aEnd;
    varying float vFade;

    void main() {
      vec3 p = position;

      float D = uR * 2.0;
      p.x = mod(p.x - uCam.x + uR, D) - uR + uCam.x;
      p.z = mod(p.z - uCam.z + uR, D) - uR + uCam.z;

      float y = mod(p.y - uTime * uFall, uH);
      p.y = y + uCam.y - uH * 0.28;

      p.y -= aEnd * uStreak;
      p.x += aEnd * uStreak * 0.18;

      vec4 mv = modelViewMatrix * vec4(p, 1.0);
      float dist = length(mv.xyz);
      vFade = 1.0 - smoothstep(uR * 0.55, uR * 1.15, dist);

      gl_Position = projectionMatrix * mv;
    }`,
    fragmentShader: /* glsl */ `
    uniform float uOpacity;
    uniform vec3  uColor;
    varying float vFade;

    void main() {
      float a = uOpacity * vFade;
      if (a < 0.01) discard;
      gl_FragColor = vec4(uColor, a);
      #include <colorspace_fragment>
    }`
});

const rain = new THREE.LineSegments(rainGeo, rainMat);
rain.frustumCulled = false;
rain.visible = false;
scene.add(rain);

/* ============================================================
   7b. Rain lightning — scenery only, never damage
   ============================================================ */
const elLightningFlash = document.getElementById('lightning-flash');
const lightningBolts = [];
const lightningGlows = [];
const LIGHTNING_BOLT_SEGMENTS = 80;

for (let i = 0; i < 3; i++) {
    const positions = new Float32Array(LIGHTNING_BOLT_SEGMENTS * 6);
    const geo = new THREE.BufferGeometry();
    const attr = new THREE.BufferAttribute(positions, 3);
    attr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', attr);
    const mat = new THREE.LineBasicMaterial({
        color: 0xe7f2ff, transparent: true, opacity: 0.95,
        blending: THREE.AdditiveBlending, depthWrite: false,
    });
    const line = new THREE.LineSegments(geo, mat);
    line.frustumCulled = false;
    line.visible = false;
    scene.add(line);
    lightningBolts.push({ line, attr, life: 0, maxLife: 0.32 });
}

for (let i = 0; i < 6; i++) {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTex, color: 0xdcecff, transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false,
    }));
    sprite.visible = false;
    scene.add(sprite);
    lightningGlows.push({ sprite, life: 0, maxLife: 0.55 });
}

const lightningState = {
    timer: rand(3.5, 7.5), flash: 0, lastKind: 'none', lastVisible: false, strikes: 0,
};

function weightedCloudType() {
    if (!activeCloudTypes.length) return null;
    let r = Math.random();
    for (const entry of activeCloudTypes) {
        r -= entry.weight;
        if (r <= 0) return entry.type;
    }
    return activeCloudTypes[activeCloudTypes.length - 1].type;
}

function addBoltSegment(out, index, a, b) {
    const i = index * 6;
    out[i] = a.x; out[i + 1] = a.y; out[i + 2] = a.z;
    out[i + 3] = b.x; out[i + 4] = b.y; out[i + 5] = b.z;
}

function buildBoltGeometry(positions, start, end, forkCount) {
    let n = 0;
    const main = [];
    const segments = 11;
    for (let i = 0; i <= segments; i++) {
        const t = i / segments;
        const p = new THREE.Vector3().lerpVectors(start, end, t);
        if (i > 0 && i < segments) {
            p.x += rand(-110, 110) * (1 - t * 0.25);
            p.z += rand(-110, 110) * (1 - t * 0.25);
            p.y += rand(-70, 70);
        }
        main.push(p);
        if (i > 0) {
            addBoltSegment(positions, n++, main[i - 1], p);
        }
    }
    for (let f = 0; f < forkCount && n < LIGHTNING_BOLT_SEGMENTS - 4; f++) {
        const idx = Math.floor(rand(1, segments - 1));
        const origin = main[idx];
        const dir = new THREE.Vector3(rand(-1, 1), rand(-0.8, 0.2), rand(-1, 1)).normalize();
        const length = rand(180, 620);
        const endFork = origin.clone().addScaledVector(dir, length);
        let prev = origin;
        for (let s = 1; s <= 3; s++) {
            const p = origin.clone().lerp(endFork, s / 3);
            p.x += rand(-45, 45); p.z += rand(-45, 45);
            addBoltSegment(positions, n++, prev, p);
            prev = p;
        }
    }
    return n;
}

function spawnLightning(forcedKind = null, forcedTypeId = null) {
    if (cloudAmount <= 0) return null;
    const type = forcedTypeId
        ? CLOUD_TYPES.find((t) => t.id === forcedTypeId)
        : weightedCloudType();
    if (!type) return null;
    const roll = Math.random();
    const kind = forcedKind || (roll < 0.65 ? 'ic' : roll < 0.95 ? 'cg' : 'up');
    _forward.set(0, 0, -1).applyQuaternion(camera.quaternion);
    const baseAngle = Math.atan2(_forward.x, _forward.z);
    const angle = baseAngle + rand(-1.15, 1.15);
    const dist = rand(900, 3500);
    const x = camera.position.x + Math.sin(angle) * dist;
    const z = camera.position.z + Math.cos(angle) * dist;
    const hMin = type.hMin;
    const hMax = type.hMax;
    const baseY = hMin + (hMax - hMin) * rand(0.12, 0.42);
    const topY = hMin + (hMax - hMin) * rand(0.62, 0.94);
    const camY = camera.position.y;
    const inside = camY > hMin - 120 && camY < hMax + 120;
    const below = camY <= hMin;
    const above = camY >= hMax;
    const horizontalDist = Math.hypot(x - camera.position.x, z - camera.position.z);
    const close = horizontalDist < 2200;
    let visible = false;
    let start = new THREE.Vector3(x, baseY, z);
    let end = new THREE.Vector3(x + rand(-240, 240), 3, z + rand(-240, 240));
    if (kind === 'cg') {
        visible = below || (inside && close);
    } else if (kind === 'up') {
        start.set(x, topY, z);
        end.set(x + rand(-200, 200), Math.min(13000, topY + rand(1800, 4200)), z + rand(-200, 200));
        visible = above || (inside && close);
    } else {
        visible = false;
    }

    let bolt = null;
    if (visible) {
        bolt = lightningBolts.find((b) => b.life <= 0) || lightningBolts[0];
        bolt.life = bolt.maxLife;
        bolt.line.visible = true;
        bolt.line.material.opacity = 0.95;
        const n = buildBoltGeometry(bolt.attr.array, start, end, 3 + Math.floor(rand(0, 4)));
        bolt.attr.needsUpdate = true;
        bolt.line.geometry.setDrawRange(0, n * 2);
    }

    const glow = lightningGlows.find((g) => g.life <= 0) || lightningGlows[0];
    const glowPos = kind === 'up' ? start.clone().lerp(end, 0.3) : start.clone();
    glow.sprite.position.copy(glowPos);
    glow.sprite.material.color.setHex(kind === 'ic' ? 0xbfd9ff : 0xe3f0ff);
    glow.sprite.scale.setScalar(rand(1500, 3400));
    glow.sprite.visible = true;
    glow.life = glow.maxLife = kind === 'ic' ? 0.5 : 0.38;

    lightningState.lastKind = kind;
    lightningState.lastVisible = visible;
    lightningState.strikes++;
    if (visible || (kind === 'ic' && inside && close)) {
        lightningState.flash = Math.max(lightningState.flash, kind === 'ic' ? 0.3 : 0.78);
        if (elLightningFlash) elLightningFlash.style.opacity = String(lightningState.flash);
    }
    return { kind, visible, x, z, hMin, hMax, type: type.id };
}

function updateLightning(dt) {
    if (cloudAmount <= 0) return;
    lightningState.timer -= dt;
    if (lightningState.timer <= 0) {
        if (weatherState.current === 'rain' && weatherState.rain > 0.45) spawnLightning();
        lightningState.timer = rand(2.5, 8.0);
    }
    lightningState.flash = Math.max(0, lightningState.flash - dt * 2.2);
    if (elLightningFlash) elLightningFlash.style.opacity = String(lightningState.flash);
    for (const b of lightningBolts) {
        if (b.life <= 0) { b.line.visible = false; continue; }
        b.life -= dt;
        b.line.material.opacity = Math.max(0, b.life / b.maxLife);
        if (b.life <= 0) b.line.visible = false;
    }
    for (const g of lightningGlows) {
        if (g.life <= 0) { g.sprite.visible = false; continue; }
        g.life -= dt;
        g.sprite.material.opacity = Math.max(0, g.life / g.maxLife) * 0.9;
        if (g.life <= 0) g.sprite.visible = false;
    }
}

/* ============================================================
   8. Weather system + UI
   ============================================================ */
const weatherState = {
    current: 'clear',
    locked: false,
    timer: WEATHER_SWITCH,
    rain: 0,
    fog: 0
};

const wxButtons = Array.from(document.querySelectorAll('.wx-btn'));
const elWx = document.getElementById('wx');
const elNext = document.getElementById('wx-next');

function syncWeatherUI() {
    wxButtons.forEach((b) => {
        const w = b.dataset.wx;
        const active = w === 'auto'
            ? !weatherState.locked
            : (weatherState.locked && weatherState.current === w);
        b.classList.toggle('active', active);
    });
}

function setWeather(name, lock = true) {
    weatherState.current = name;
    weatherState.locked = lock;
    weatherState.timer = WEATHER_SWITCH;
    syncWeatherUI();
}

function setWeatherAuto() {
    weatherState.locked = false;
    weatherState.timer = WEATHER_SWITCH;
    syncWeatherUI();
}

function pickRandomWeather() {
    const opts = WEATHER_NAMES.filter((n) => n !== weatherState.current);
    return opts[Math.floor(Math.random() * opts.length)];
}

wxButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
        const w = btn.dataset.wx;
        if (w === 'auto') setWeatherAuto();
        else setWeather(w, true);
        btn.blur();
    });
});

syncWeatherUI();

function updateWeather(dt) {
    if (!weatherState.locked) {
        weatherState.timer -= dt;
        if (weatherState.timer <= 0) setWeather(pickRandomWeather(), false);
    }

    const targetRain = weatherState.current === 'rain' ? 1 : 0;
    const targetFog = weatherState.current === 'fog'
        ? 1
        : (weatherState.current === 'rain' ? 0.32 : 0);

    const k = 1 - Math.exp(-dt * 0.55);
    weatherState.rain += (targetRain - weatherState.rain) * k;
    weatherState.fog += (targetFog - weatherState.fog) * k;
}

/* ============================================================
   9. Environment: day/night cycle + weather visuals
   ============================================================ */
let timeOfDay = 0.30;

const C_SKY_NIGHT_TOP = new THREE.Color(0x03060f);
const C_SKY_NIGHT_BOT = new THREE.Color(0x081726);
const C_SKY_DAY_TOP   = new THREE.Color(0x123f74);
const C_SKY_DAY_BOT   = new THREE.Color(0x9dcfee);
const C_SKY_TW_TOP    = new THREE.Color(0x3a4a7a);
const C_SKY_TW_BOT    = new THREE.Color(0xff9552);
const C_HAZE          = new THREE.Color(0x9fb0bd);
const C_SUN_DAY       = new THREE.Color(0xfff4dd);
const C_SUN_NIGHT     = new THREE.Color(0x5c78b0);
const C_SUN_TW        = new THREE.Color(0xffa868);
const C_HEMI_DAY      = new THREE.Color(0xd6ecff);
const C_HEMI_NIGHT    = new THREE.Color(0x0a1424);

const _cTop = new THREE.Color();
const _cBot = new THREE.Color();
const _cHaze = new THREE.Color();
const _cCloud = new THREE.Color();
const _cTmp = new THREE.Color();

function updateEnvironment(dt) {
    timeOfDay = (timeOfDay + dt / DAY_LENGTH) % 1;

    const ang = (timeOfDay - 0.25) * Math.PI * 2;
    const sunElev = Math.sin(ang);
    const dayF = smoothstep(-0.12, 0.28, sunElev);
    const twilight = Math.exp(-Math.pow(sunElev / 0.25, 2));

    sun.position.set(Math.cos(ang) * 900, Math.sin(ang) * 1000, 280);
    sun.intensity = 0.12 + dayF * 2.0;
    sun.color.copy(C_SUN_NIGHT).lerp(C_SUN_DAY, dayF).lerp(C_SUN_TW, twilight * 0.7);

    hemi.intensity = 0.18 + dayF * 1.05;
    hemi.color.copy(C_HEMI_NIGHT).lerp(C_HEMI_DAY, dayF);

    const rainAmt = weatherState.rain;
    const fogAmt = weatherState.fog;

    _cTop.copy(C_SKY_NIGHT_TOP).lerp(C_SKY_DAY_TOP, dayF).lerp(C_SKY_TW_TOP, twilight * 0.5);
    _cBot.copy(C_SKY_NIGHT_BOT).lerp(C_SKY_DAY_BOT, dayF).lerp(C_SKY_TW_BOT, twilight * 0.85);

    _cHaze.copy(C_HAZE).multiplyScalar(0.22 + dayF * 0.78);
    _cBot.lerp(_cHaze, Math.min(1, fogAmt * 0.95));
    _cTop.lerp(_cHaze, Math.min(1, fogAmt * 0.80));

    const rainDark = 1 - rainAmt * 0.30;
    _cBot.multiplyScalar(rainDark);
    _cTop.multiplyScalar(rainDark);

    skyUniforms.uTop.value.copy(_cTop);
    skyUniforms.uBottom.value.copy(_cBot);

    scene.fog.color.copy(_cBot);
    scene.fog.density = 0.00018 + fogAmt * 0.0016 + rainAmt * 0.0007;

    stars.material.opacity = clamp((0.45 - dayF) * 2.4, 0, 0.9);

    /* cloud lighting + cross-fading weather libraries */
    const cloudLight = 0.015 + dayF * 0.86 + twilight * 0.03;
    _cCloud.setRGB(1, 1, 1).multiplyScalar(cloudLight);
    _cTmp.setHex(0x8995a1).multiplyScalar(cloudLight);
    _cCloud.lerp(_cTmp, Math.max(rainAmt, fogAmt) * 0.62);
    _cCloud.lerp(C_SUN_TW, twilight * 0.28 * dayF);

    /* Rain uses a little haze, but should not drag in the stratus library. */
    const fogClouds = weatherState.current === 'fog' ? fogAmt : 0;
    const cloudTargets = {
        clear: Math.max(0, 1 - Math.max(rainAmt, fogClouds) * 1.15),
        rain: rainAmt,
        fog: fogClouds
    };
    const ck = 1 - Math.exp(-dt * 1.1);

    for (const name of ['clear', 'rain', 'fog']) {
        const mat = cloudMats[name];
        mat.opacity += (cloudTargets[name] - mat.opacity) * ck;
        if (mat.opacity < 0.01) mat.opacity = 0;
        mat.color.copy(_cCloud);
        mat.depthWrite = mat.opacity > 0.90;
        mat.userData.baseOpacity = mat.opacity;

        if (USE_VOLUMETRIC_CLOUDS) {
            for (const cloud of cloudSets[name]) cloud.visible = false;
        } else {
            const visible = mat.opacity > 0.015;
            for (const cloud of cloudSets[name]) cloud.visible = visible;
        }
    }

    if (USE_VOLUMETRIC_CLOUDS) {
        volumetricClouds.setEnvironment({
            rain: rainAmt,
            fog: fogClouds,
            sunIntensity: sun.intensity,
            sunDir: sun.position,
            sunColor: sun.color,
            skyTop: _cTop,
            skyBottom: _cBot,
            cloudColor: _cCloud,
            dayFactor: dayF,
        });
    }

    rainMat.uniforms.uOpacity.value = rainAmt * 0.60;
    rain.visible = rainAmt > 0.01;
}

/* ============================================================
   10. Player state, input and flight model
   ============================================================ */
const state = {
    speed: START_SPEED,
    throttle: 0.50,
    boost: false,
    pitch: 0,
    roll: 0,
    yaw: 0,
    verticalSpeed: 0,
    stallFactor: 0
};

const player = { hp: PLAYER_MAX_HP, kills: 0, runPoints: 0 };

const gameState = {
    playing: true,
    dead: false,
    overTimer: 0,
    runRecorded: false
};

let playerWreck = null;
let cameraShake = 0;
let cameraShakeSeed = 0;
const deathCamPos = new THREE.Vector3();
const deathCamLook = new THREE.Vector3();
let deathCamTime = 0;

let runStartedAt = Date.now();
let playerSaveTimer = 0;

function updatePilotHud() {
    elPoints.textContent = playerData.points;
}

function syncPlayerSettings() {
    playerData.settings = readSettingsFromLocalStorage();
}

function schedulePlayerSave() {
    syncPlayerSettings();
    clearTimeout(playerSaveTimer);
    playerSaveTimer = setTimeout(() => {
        playerSaveTimer = 0;
        savePlayerData(playerData);
    }, 500);
}

function flushPlayerSave(keepalive = false) {
    syncPlayerSettings();
    clearTimeout(playerSaveTimer);
    playerSaveTimer = 0;
    return savePlayerData(playerData, { keepalive });
}

function creditKillPoints() {
    const points = scoreFor(difficulty);
    if (!points) return;
    playerData.points += points;
    playerData.totalKills += 1;
    playerData.killsByDifficulty[difficulty] =
        (playerData.killsByDifficulty[difficulty] || 0) + 1;
    player.runPoints += points;
    updatePilotHud();
    schedulePlayerSave();
}

const keys = new Set();

/* ---------- Mouse / touch steering ---------- */
const isTouchDevice =
    window.matchMedia('(pointer: coarse)').matches ||
    navigator.maxTouchPoints > 0 ||
    'ontouchstart' in window;

const mouseInput = {
    pitch: 0,
    roll: 0,
    lastMove: 0,
    dragging: false,
    anchorX: 0,
    anchorY: 0
};
/* Cursor target: the cursor asks for a direction, the plane turns to it. */
const targetSteer = {
    heading: 0,
    pitch: 0,
    active: true
};
const MAX_TARGET_HEADING = 2.4;   // rad, cursor at the edge
const MAX_TARGET_PITCH = 1.0;     // rad, cursor at the top/bottom edge
const MAX_TARGET_BANK = 0.95;     // rad, bank used while turning toward the target
const touchDrag = {
    pointerId: null,
    pitch: 0,
    roll: 0,
    anchorX: 0,
    anchorY: 0
};
const touchInput = {
    pitch: 0,
    roll: 0,
    fire: false,
    throttle: 0,
    throttleUp: false,
    throttleDown: false
};

const MOUSE_DEADZONE = 0.06;
const DRAG_STICK_PIXELS = Math.min(240, Math.max(120, Math.round(window.innerWidth * 0.35)));

let pointerLocked = false;
const canvasEl = renderer.domElement;
const elSteerPrompt = document.getElementById('steer-prompt');

if (isTouchDevice) document.body.classList.add('touch');

function normalizeAngle(angle) {
    while (angle > Math.PI) angle -= Math.PI * 2;
    while (angle < -Math.PI) angle += Math.PI * 2;
    return angle;
}

function headingFromForward(forward) {
    return Math.atan2(forward.x, -forward.z);
}

function resetTargetSteer() {
    _forward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
    targetSteer.heading = headingFromForward(_forward);
    targetSteer.pitch = 0;
}

function resetMouseStick() {
    mouseInput.pitch = 0;
    mouseInput.roll = 0;
    mouseInput.lastMove = 0;
    resetTargetSteer();
    targetSteer.active = !isTouchDevice;
}

function showSteerFallback() {
    if (elSteerPrompt) {
        elSteerPrompt.innerHTML = '<b>DRAG THE SKY TO STEER</b> &nbsp;·&nbsp; pointer capture unavailable';
    }
}

function requestMouseSteer() {
    if (!gameState.playing || pointerLocked) return;

    const request = canvasEl.requestPointerLock || canvasEl.webkitRequestPointerLock;
    if (typeof request !== 'function') {
        showSteerFallback();
        return;
    }

    try {
        const result = request.call(canvasEl);
        if (result && typeof result.catch === 'function') {
            result.catch(showSteerFallback);
        }
    } catch (err) {
        showSteerFallback();
    }
}

function beginMouseDrag(e) {
    mouseInput.dragging = true;
    mouseInput.anchorX = e.clientX;
    mouseInput.anchorY = e.clientY;
    mouseInput.lastMove = performance.now();
    try { canvasEl.setPointerCapture(e.pointerId); } catch (err) {}
}

function updateMouseDrag(e) {
    if (!mouseInput.dragging) return;

    const dx = clamp(e.clientX - mouseInput.anchorX, -DRAG_STICK_PIXELS, DRAG_STICK_PIXELS);
    const dy = clamp(e.clientY - mouseInput.anchorY, -DRAG_STICK_PIXELS, DRAG_STICK_PIXELS);

    mouseInput.roll = dx / DRAG_STICK_PIXELS;
    mouseInput.pitch = dy / DRAG_STICK_PIXELS;
    mouseInput.lastMove = performance.now();
}

function endMouseDrag() {
    if (!mouseInput.dragging) return;
    mouseInput.dragging = false;
    mouseInput.lastMove = performance.now();
}

function beginTouchDrag(e) {
    if (touchDrag.pointerId !== null) return;
    touchDrag.pointerId = e.pointerId;
    touchDrag.anchorX = e.clientX;
    touchDrag.anchorY = e.clientY;
    touchDrag.pitch = 0;
    touchDrag.roll = 0;
    try { canvasEl.setPointerCapture(e.pointerId); } catch (err) {}
    e.preventDefault();
}

function updateTouchDrag(e) {
    if (e.pointerId !== touchDrag.pointerId) return;

    const dx = clamp(e.clientX - touchDrag.anchorX, -DRAG_STICK_PIXELS, DRAG_STICK_PIXELS);
    const dy = clamp(e.clientY - touchDrag.anchorY, -DRAG_STICK_PIXELS, DRAG_STICK_PIXELS);

    touchDrag.roll = dx / DRAG_STICK_PIXELS;
    touchDrag.pitch = dy / DRAG_STICK_PIXELS;
    e.preventDefault();
}

function endTouchDrag(e) {
    if (e && touchDrag.pointerId !== null && e.pointerId !== touchDrag.pointerId) return;
    touchDrag.pointerId = null;
    touchDrag.pitch = 0;
    touchDrag.roll = 0;
}

canvasEl.addEventListener('pointerdown', (e) => {
    if (!gameState.playing) return;

    if (e.pointerType === 'touch') {
        if (joyPointerId === null) beginTouchDrag(e);
    }
});

canvasEl.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') updateTouchDrag(e);
});

canvasEl.addEventListener('pointerup', (e) => {
    if (e.pointerType === 'touch') endTouchDrag(e);
});

canvasEl.addEventListener('pointercancel', (e) => {
    if (e.pointerType === 'touch') endTouchDrag(e);
});

canvasEl.addEventListener('lostpointercapture', (e) => {
    if (e.pointerType === 'touch') endTouchDrag(e);
    else endMouseDrag();
});

document.addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'touch') endMouseDrag();
});

document.addEventListener('pointercancel', (e) => {
    if (e.pointerType !== 'touch') endMouseDrag();
});

function syncPointerLock() {
    pointerLocked = (document.pointerLockElement || document.webkitPointerLockElement) === canvasEl;
    document.body.classList.toggle('pointer-locked', pointerLocked);
    if (pointerLocked) {
        mouseInput.dragging = false;
        mouseInput.lastMove = performance.now();
    } else {
        resetMouseStick();
    }
}

document.addEventListener('pointerlockchange', syncPointerLock);
document.addEventListener('pointerlockerror', showSteerFallback);
if ('onwebkitpointerlockchange' in document) {
    document.addEventListener('webkitpointerlockchange', syncPointerLock);
    document.addEventListener('webkitpointerlockerror', showSteerFallback);
}

function cursorAxis(value) {
    const magnitude = Math.min(1, Math.abs(value));
    if (magnitude <= MOUSE_DEADZONE) return 0;
    return Math.sign(value) * ((magnitude - MOUSE_DEADZONE) / (1 - MOUSE_DEADZONE));
}

function isInteractiveUi(target) {
    return target instanceof Element &&
        !!target.closest('#wx-panel, #hud, #gameover, #touch-controls, #settings-button');
}

function updateMouseCursor(e) {
    if (!gameState.playing) {
        resetMouseStick();
        return;
    }

    /* Ignore synthetic mouse events generated after a touch gesture. */
    if (e.sourceCapabilities?.firesTouchEvents) return;

    if (isInteractiveUi(e.target)) {
        resetMouseStick();
        return;
    }

    const rect = canvasEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;

    /* Latch a direction relative to the current nose. The autopilot turns to it. */
    _forward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
    const heading = headingFromForward(_forward);
    targetSteer.heading = normalizeAngle(
        heading + cursorAxis(nx) * MAX_TARGET_HEADING
    );
    targetSteer.pitch = -cursorAxis(ny) * MAX_TARGET_PITCH;
    targetSteer.active = true;

    /* The mouse no longer acts as a direct roll/pitch stick. */
    mouseInput.pitch = 0;
    mouseInput.roll = 0;
    mouseInput.lastMove = performance.now();
}

document.addEventListener('mousemove', updateMouseCursor);
document.addEventListener('mouseleave', resetMouseStick);

/* Touch joystick: relative knob position maps directly to pitch/roll. */
const joyEl = document.getElementById('joystick');
const joyKnob = document.getElementById('joystick-knob');
let joyPointerId = null;

function updateJoystick(e) {
    if (!joyEl || !joyKnob) return;

    const rect = joyEl.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const maxTravel = rect.width * 0.32;

    let dx = e.clientX - cx;
    let dy = e.clientY - cy;
    const distance = Math.hypot(dx, dy);

    if (distance > maxTravel) {
        dx = (dx / distance) * maxTravel;
        dy = (dy / distance) * maxTravel;
    }

    joyKnob.style.transform =
        `translate(-50%, -50%) translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;

    let nx = dx / maxTravel;
    let ny = dy / maxTravel;
    const magnitude = Math.hypot(nx, ny);
    const deadzone = 0.12;

    if (magnitude < deadzone) {
        touchInput.pitch = 0;
        touchInput.roll = 0;
    } else {
        const scaled = (magnitude - deadzone) / (1 - deadzone);
        touchInput.roll = clamp((nx / magnitude) * scaled, -1, 1);
        touchInput.pitch = clamp((ny / magnitude) * scaled, -1, 1);
    }
}

function releaseJoystick() {
    joyPointerId = null;
    touchInput.pitch = 0;
    touchInput.roll = 0;
    if (joyEl) joyEl.classList.remove('active');
    if (joyKnob) joyKnob.style.transform = 'translate(-50%, -50%)';
}

if (joyEl) {
    joyEl.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        if (joyPointerId !== null) return;
        endTouchDrag();
        joyPointerId = e.pointerId;
        joyEl.classList.add('active');
        try { joyEl.setPointerCapture(e.pointerId); } catch (err) {}
        updateJoystick(e);
    });

    joyEl.addEventListener('pointermove', (e) => {
        if (e.pointerId !== joyPointerId) return;
        e.preventDefault();
        updateJoystick(e);
    });

    joyEl.addEventListener('pointerup', (e) => {
        if (e.pointerId === joyPointerId) releaseJoystick();
    });

    joyEl.addEventListener('pointercancel', (e) => {
        if (e.pointerId === joyPointerId) releaseJoystick();
    });

    joyEl.addEventListener('lostpointercapture', (e) => {
        if (e.pointerId === joyPointerId) releaseJoystick();
    });
}

function syncTouchThrottle() {
    touchInput.throttle = touchInput.throttleUp
        ? 1
        : touchInput.throttleDown
            ? -1
            : 0;
}

function bindHoldButton(el, onChange) {
    if (!el) return;

    const pointers = new Set();
    const update = () => {
        el.classList.toggle('active', pointers.size > 0);
        onChange(pointers.size > 0);
    };

    el.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        pointers.add(e.pointerId);
        try { el.setPointerCapture(e.pointerId); } catch (err) {}
        update();
    });

    const release = (e) => {
        if (!pointers.delete(e.pointerId)) return;
        update();
    };

    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
    el.addEventListener('lostpointercapture', release);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
}

bindHoldButton(document.getElementById('touch-fire'), (held) => {
    touchInput.fire = held;
});

bindHoldButton(document.getElementById('touch-thr-up'), (held) => {
    touchInput.throttleUp = held;
    syncTouchThrottle();
});

bindHoldButton(document.getElementById('touch-thr-down'), (held) => {
    touchInput.throttleDown = held;
    syncTouchThrottle();
});

function resetVirtualInputs() {
    endMouseDrag();
    endTouchDrag();
    resetMouseStick();
    touchInput.pitch = 0;
    touchInput.roll = 0;
    touchInput.fire = false;
    touchInput.throttleUp = false;
    touchInput.throttleDown = false;
    touchInput.throttle = 0;
    releaseJoystick();
    document.querySelectorAll?.('.touch-btn.active').forEach((el) => {
        el.classList.remove('active');
    });
}

function releasePointerLock() {
    const exit = document.exitPointerLock || document.webkitExitPointerLock;
    if ((document.pointerLockElement || document.webkitPointerLockElement) && typeof exit === 'function') {
        exit.call(document);
    }
}

window.addEventListener('keydown', (e) => {
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) {
        e.preventDefault();
    }
    keys.add(e.code);

    if (e.code === 'Escape') {
        releasePointerLock();
        resetMouseStick();
    }
    if (!e.repeat && /^Digit[1-8]$/.test(e.code)) {
        firePlayerMissile(Number(e.code.slice(5)) - 1);
    }
    if (e.code === 'KeyZ') setWeather('clear', true);
    if (e.code === 'KeyX') setWeather('rain', true);
    if (e.code === 'KeyC') setWeather('fog', true);
    if (e.code === 'KeyV') setWeatherAuto();
    if (e.code === 'KeyR' && gameState.dead) restartGame();
});

document.querySelectorAll('.missile-bay[data-bay]').forEach((button) => {
    button.addEventListener('click', () => {
        firePlayerMissile(Number(button.dataset.bay));
    });
});

window.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => {
    keys.clear();
    resetVirtualInputs();
});

const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _forward = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _stallAxis = new THREE.Vector3(1, 0, 0);
const camQuat = new THREE.Quaternion();

function updateInput(dt) {
    /* The mouse stick is absolute now: its offset stays until the cursor is moved. */
    /* Arrow keys / A-D / Q-E remain available as keyboard fallbacks. */
    const keyPitch =
        (keys.has('ArrowDown') ? 1 : 0) -
        (keys.has('ArrowUp') ? 1 : 0);

    const keyRoll =
        (keys.has('ArrowRight') || keys.has('KeyD') ? 1 : 0) -
        (keys.has('ArrowLeft') || keys.has('KeyA') ? 1 : 0);

    const keyYaw =
        (keys.has('KeyE') ? 1 : 0) -
        (keys.has('KeyQ') ? 1 : 0);

    const touchSteering =
        Math.abs(touchInput.pitch) > 0.001 ||
        Math.abs(touchInput.roll) > 0.001 ||
        touchDrag.pointerId !== null;

    /* Any direct steering input wins; the cursor autopilot resumes on the next mouse move. */
    if (keyPitch !== 0 || keyRoll !== 0 || keyYaw !== 0 || touchSteering) {
        targetSteer.active = false;
    }

    let targetPitch = 0;
    let targetRoll = 0;

    if (targetSteer.active) {
        _forward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
        _right.set(1, 0, 0).applyQuaternion(aircraft.quaternion);

        const heading = headingFromForward(_forward);
        const headingError = normalizeAngle(targetSteer.heading - heading);
        const desiredBank = clamp(headingError * 1.9, -MAX_TARGET_BANK, MAX_TARGET_BANK);
        const bank = Math.atan2(-_right.y, Math.hypot(_right.x, _right.z));
        targetRoll = clamp((desiredBank - bank) * 2.2, -1, 1);

        const pitchNow = Math.asin(clamp(_forward.y, -1, 1));
        /* Negative command pitches the nose up in this flight model. */
        targetPitch = -clamp((targetSteer.pitch - pitchNow) * 2.0, -1, 1);
    }

    const pitchIn = clamp(keyPitch + targetPitch + touchInput.pitch + touchDrag.pitch, -1, 1);
    const rollIn = clamp(keyRoll + targetRoll + touchInput.roll + touchDrag.roll, -1, 1);
    const yawIn = clamp(keyYaw, -1, 1);

    const k = 1 - Math.exp(-dt * 18);
    state.pitch += (pitchIn - state.pitch) * k;
    state.roll  += (rollIn  - state.roll)  * k;
    state.yaw   += (yawIn   - state.yaw)   * k;

    const keyThrottle =
        (keys.has('KeyW') || keys.has('ShiftLeft') || keys.has('ShiftRight') ? 1 : 0) -
        (keys.has('KeyS') || keys.has('ControlLeft') || keys.has('ControlRight') ? 1 : 0);

    state.throttle = clamp(
        state.throttle + clamp(keyThrottle + touchInput.throttle, -1, 1) * dt * 0.55,
        0,
        1
    );
}

function updateFlight(dt) {
    if (!gameState.playing) return;

    /* J-20A-class lift check. At 250 km/h the configured wing/CLmax just
       supports the operating weight; below it the deficit accelerates the
       aircraft downward. */
    const lift = 0.5 * AIR_DENSITY_SEA * state.speed * state.speed *
        J20_WING_AREA_M2 * J20_CL_MAX;
    const liftRatio = clamp(lift / J20_WEIGHT_N, 0, 1);
    state.stallFactor = clamp(1 - liftRatio, 0, 1);
    const controlAuthority = 0.12 + 0.88 * clamp(
        (state.speed / STALL_SPEED) * (state.speed / STALL_SPEED), 0, 1
    );

    const dPitch = -state.pitch * 1.35 * dt * controlAuthority;
    const dRoll  = -state.roll  * 2.45 * dt * controlAuthority;
    const dYaw   = -state.yaw   * 0.90 * dt * controlAuthority;

    _q.setFromEuler(_e.set(dPitch, dYaw, dRoll, 'XYZ'));
    aircraft.quaternion.multiply(_q);

    if (state.stallFactor > 0.001) {
        /* Insufficient lift: the nose drops toward the relative wind. */
        _q.setFromAxisAngle(_stallAxis, -state.stallFactor * 1.35 * dt);
        aircraft.quaternion.multiply(_q);
    }

    _right.set(1, 0, 0).applyQuaternion(aircraft.quaternion);
    _q.setFromAxisAngle(WORLD_UP, _right.y * 1.20 * dt);
    aircraft.quaternion.premultiply(_q);
    aircraft.quaternion.normalize();

    _forward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
    const vy = _forward.y;

    /* Holding M commands the boost target; the normal throttle range is unchanged.
       The target is held exactly at 3000 km/h while M remains down. */
    const boosting = keys.has('KeyM');
    if (boosting) {
        state.speed += clamp(BOOST_SPEED - state.speed, -BOOST_ACCEL * dt, BOOST_ACCEL * dt);
    } else {
        /* Player throttle maps directly to 0-1000 km/h; no artificial floor. */
        const target = MAX_SPEED * state.throttle;
        const trim = 1 - Math.exp(-dt * 1.25);
        state.speed += (target - state.speed) * trim;
    }

    if (vy < -0.01) {
        /* gravity accelerates the aircraft along its dive path */
        state.speed += G * (-vy) * dt;
    }

    state.speed = clamp(state.speed, MIN_SPEED, boosting ? BOOST_SPEED : MAX_DIVE_SPEED);
    state.boost = boosting;

    if (state.stallFactor > 0.001) {
        /* Weight minus lift, in m/s². */
        state.verticalSpeed -= G * state.stallFactor * dt;
    } else {
        state.verticalSpeed += (0 - state.verticalSpeed) * (1 - Math.exp(-dt * 2.5));
    }
    state.verticalSpeed = clamp(state.verticalSpeed, -90, 0);

    aircraft.position.addScaledVector(_forward, state.speed * dt);
    aircraft.position.y += state.verticalSpeed * dt;

    if (aircraft.position.y < 12) {
        aircraft.position.y = 12;
        state.verticalSpeed = 0;
        if (!gameState.dead) {
            killPlayer(true);
            return;
        }
        _e.setFromQuaternion(aircraft.quaternion, 'YXZ');
        _e.x *= Math.max(0, 1 - dt * 4);
        aircraft.quaternion.setFromEuler(_e);
    }
    if (aircraft.position.y > 13000) {
        aircraft.position.y = 13000;
        state.verticalSpeed = 0;
    }
}

/* ============================================================
   11. Hostile NPC fighters
   ============================================================ */
const NPC_STYLES = [
    { body: 0x2f7bff, trim: 0xdceaff },
    { body: 0xffc21f, trim: 0xfff2c4 },
    { body: 0x27c98b, trim: 0xd6ffee },
    { body: 0x9a5cff, trim: 0xeee2ff },
    { body: 0xff7a2f, trim: 0xffe3cd },
    { body: 0x20c9d8, trim: 0xd8fbff }
];

function shuffledNpcStyleIndices() {
    const order = NPC_STYLES.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
        const j = (Math.random() * (i + 1)) | 0;
        const tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
    }
    return order;
}

function applyNpcLivery(npc, styleIndex) {
    const style = NPC_STYLES[styleIndex];
    npc.styleIndex = styleIndex;
    /* Keep the airframe on the GLB's original paint; the style index and
       livery colour only drive radar/explosion accents now. */
    npc.livery.setHex(style.body);
}

function pickUnusedNpcStyle(npc) {
    const used = new Set();
    for (const other of npcs) {
        if (other !== npc && other.alive) used.add(other.styleIndex);
    }
    const available = NPC_STYLES
        .map((_, i) => i)
        .filter((i) => !used.has(i));
    return available.length
        ? available[(Math.random() * available.length) | 0]
        : (Math.random() * NPC_STYLES.length) | 0;
}

const npcs = [];
const _npcToPlayer = new THREE.Vector3();
const _npcAway = new THREE.Vector3();
const _npcSide = new THREE.Vector3();
const _npcScreenRight = new THREE.Vector3();
const _npcDesired = new THREE.Vector3();
const _npcLook = new THREE.Vector3();
const _npcMat4 = new THREE.Matrix4();
const _npcQuat = new THREE.Quaternion();
const _npcAim = new THREE.Vector3();
const _npcMuzzle = new THREE.Vector3();
const _npcShotDir = new THREE.Vector3();
const _npcMissileOrigin = new THREE.Vector3();
const _npcMissileDir = new THREE.Vector3();
const _playerVel = new THREE.Vector3();

function npcStateDuration(state) {
    if (extremeDifficulty) {
        if (state === 'attack') return rand(3.0, 4.5);
        if (state === 'break') return rand(1.5, 2.5);
        if (state === 'orbit') return rand(1.5, 3.0);
        return rand(1.0, 1.8);
    }
    if (difficulty === 'hard') {
        if (state === 'attack') return rand(4.0, 5.5);
        if (state === 'break') return rand(1.8, 3.0);
        if (state === 'orbit') return rand(1.8, 3.4);
        return rand(1.2, 2.0);
    }
    if (mediumDifficulty) {
        if (state === 'attack') return rand(4.5, 6.5);
        if (state === 'break') return rand(1.5, 2.5);
        if (state === 'orbit') return rand(1.8, 3.0);
        return rand(1.1, 1.8);
    }
    if (state === 'attack') return rand(5.5, 7.5);
    if (state === 'break') return rand(1.0, 1.6);
    if (state === 'orbit') return rand(1.5, 2.5);
    return rand(0.7, 1.2);
}

function setNpcState(npc, state) {
    npc.aiState = state;
    npc.stateTimer = npcStateDuration(state);
}

function nextNpcState(state) {
    if (state === 'attack') return 'break';
    if (state === 'break') return 'orbit';
    if (state === 'orbit') return 'reengage';
    return 'attack';
}

function resetNpcCombat(npc, initial) {
    npc.aiState = 'attack';
    npc.stateTimer = initial ? npcStateDuration('attack') : rand(4.0, 6.0);
    npc.fireCooldown = initial ? rand(0.8, 1.8) : rand(0.5, 1.2);
    npc.orbitDir = Math.random() < 0.5 ? -1 : 1;
    npc.evadeDir = Math.random() < 0.5 ? -1 : 1;
    npc.panicTimer = 0;
    npc.gunFlashTime = 0;
    npc.radarContacts = 0;
    npc.radarPlayer = false;
    npc.missileLaunchCooldown = 0;
    if (npc.gunFlash) npc.gunFlash.visible = false;
}

function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
}

function makeHealthBarSprite() {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 28;
    const ctx = canvas.getContext('2d');
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;

    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: tex,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        fog: false
    }));
    sprite.scale.set(22, 3.9, 1);
    sprite.visible = false;
    scene.add(sprite);

    return { canvas, ctx, tex, sprite };
}

function drawHealthBar(npc) {
    const { ctx, tex } = npc.bar;
    ctx.clearRect(0, 0, 160, 28);

    ctx.fillStyle = 'rgba(4, 10, 16, 0.72)';
    roundRect(ctx, 1, 1, 158, 26, 6);
    ctx.fill();

    ctx.strokeStyle = 'rgba(210, 240, 255, 0.34)';
    ctx.lineWidth = 1.5;
    roundRect(ctx, 1.5, 1.5, 157, 25, 6);
    ctx.stroke();

    const ratio = clamp(npc.hp / NPC_MAX_HP, 0, 1);
    const w = 150 * ratio;
    const col = ratio > 0.55 ? '#62e08c' : ratio > 0.25 ? '#ffd45e' : '#ff5749';

    if (w > 0.5) {
        ctx.fillStyle = col;
        roundRect(ctx, 5, 5, w, 18, 4);
        ctx.fill();
    }

    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = '700 12px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(Math.max(0, Math.ceil(npc.hp))), 80, 14.5);

    tex.needsUpdate = true;
}

function placeNpc(npc) {
    /* Every spawn is independent: random bearing, range, altitude and speed. */
    const ang = rand(0, TAU);
    const dist = rand(1400, 2800);
    const dy = rand(-250, 250);

    const x = aircraft.position.x + Math.sin(ang) * dist;
    const z = aircraft.position.z - Math.cos(ang) * dist;
    const y = clamp(aircraft.position.y + dy, 220, 2450);

    npc.group.position.set(x, y, z);

    /* Spawn pointed away so the fighter has to turn back into the duel. */
    npc.dir.copy(npc.group.position).sub(aircraft.position);
    if (npc.dir.lengthSq() < 1e-6) npc.dir.set(rand(-1, 1), rand(-0.1, 0.1), rand(-1, 1));
    npc.dir.y = rand(-0.06, 0.10);
    npc.dir.normalize();

    npc.speed = NPC_START_SPEED;
    npc.bank = 0;
    npc.hitTimer = 0;
    npc.falling = false;
    npc.impacted = false;
    npc.deadTimer = 0;
    npc.bodyMat.emissiveIntensity = 0;
    resetNpcCombat(npc, true);
}

function resetNpcs() {
    const styleOrder = shuffledNpcStyleIndices();
    for (let i = 0; i < npcs.length; i++) {
        const npc = npcs[i];
        npc.alive = true;
        npc.hp = NPC_MAX_HP;
        npc.deadTimer = 0;
        npc.hitTimer = 0;
        resetNpcMissileBays(npc, true);
        if (styleOrder.length) applyNpcLivery(npc, styleOrder[i % styleOrder.length]);
        npc.bodyMat.emissiveIntensity = 0;
        npc.group.visible = true;
        npc.bar.sprite.visible = true;
        placeNpc(npc);
        drawHealthBar(npc);
        npc.bar.sprite.position.set(
            npc.group.position.x,
            npc.group.position.y + 8.4,
            npc.group.position.z
        );
    }
}

function respawnNpc(npc) {
    npc.alive = true;
    npc.hp = NPC_MAX_HP;
    npc.deadTimer = 0;
    npc.hitTimer = 0;
    resetNpcMissileBays(npc, false);
    applyNpcLivery(npc, pickUnusedNpcStyle(npc));
    npc.group.visible = true;
    npc.bar.sprite.visible = true;
    placeNpc(npc);
    drawHealthBar(npc);
}

function initNpcs() {
    const styleOrder = shuffledNpcStyleIndices();
    for (let i = 0; i < NPC_COUNT; i++) {
        const styleIndex = styleOrder[i];
        const style = NPC_STYLES[styleIndex];
        const plane = createAirplane(0xb9c3cc, 0xe8eef4, false);
        const group = plane.group;
        scene.add(group);

        /* One gun port on the right wing; the barrel itself is part of the GLB. */
        const npcFlash = new THREE.Sprite(new THREE.SpriteMaterial({
            map: glowTex,
            color: 0xffa45a,
            transparent: true,
            opacity: 0,
            blending: THREE.AdditiveBlending,
            depthWrite: false
        }));
        npcFlash.position.set(2.65, -0.12, -2.0);
        npcFlash.scale.setScalar(3.6);
        npcFlash.visible = false;
        group.add(npcFlash);

        /* Carriers keep two internal bays. The mounts are invisible: only the
           missile that actually leaves the bay is rendered. */
        const carrier = NPC_CARRIER_INDICES.includes(i);
        const carrierMounts = [];
        if (carrier) {
            for (let bayIndex = 0; bayIndex < NPC_BAY_COUNT; bayIndex++) {
                const carrierMount = new THREE.Group();
                carrierMount.position.set(bayIndex === 0 ? 2.2 : -2.2, -0.38, 0.25);
                group.add(carrierMount);
                carrierMounts.push(carrierMount);
            }
        }

        const npc = {
            index: i,
            styleIndex,
            group,
            bodyMat: plane.bodyMat,
            trimMat: plane.trimMat,
            livery: new THREE.Color(style.body),
            bar: makeHealthBarSprite(),
            dir: new THREE.Vector3(),
            speed: NPC_START_SPEED,
            bank: 0,
            hp: NPC_MAX_HP,
            alive: true,
            falling: false,
            impacted: false,
            deadTimer: 0,
            hitTimer: 0,
            fallVel: new THREE.Vector3(),
            fallSpin: new THREE.Vector3(),
            smokeTimer: 0,
            aiState: 'attack',
            stateTimer: 0,
            fireCooldown: 0,
            orbitDir: 1,
            evadeDir: 1,
            panicTimer: 0,
            radarContacts: 0,
            radarPlayer: false,
            gunFlash: npcFlash,
            gunFlashTime: 0,
            gunMuzzleLocal: new THREE.Vector3(2.65, -0.12, -1.85),
            missileEvading: false,
            carrier,
            hasMissile: carrier,
            missileBays: [],
            missileMounts: carrierMounts,
            missileVisual: carrierMounts[0] || null,
            missileLaunchCooldown: 0
        };

        npcs.push(npc);
    }

    resetNpcs();
}

function aimNpcGun(npc) {
    const dist = npc.group.position.distanceTo(aircraft.position);
    const leadTime = dist / NPC_GUN_SPEED;

    _npcAim.copy(aircraft.position).addScaledVector(_playerVel, leadTime);
    _npcAim.y += 0.5 * G * leadTime * leadTime;

    const spread = dist * 0.004;
    _npcAim.x += (Math.random() - 0.5) * spread;
    _npcAim.y += (Math.random() - 0.5) * spread;
    _npcAim.z += (Math.random() - 0.5) * spread;

    _npcMuzzle.copy(npc.gunMuzzleLocal)
        .applyQuaternion(npc.group.quaternion)
        .add(npc.group.position);
    _npcShotDir.copy(_npcAim).sub(_npcMuzzle).normalize();
}

let npcShotsFired = 0;

function fireNpcBullet(npc) {
    spawnBullet(npcBulletPool, _npcMuzzle, _npcShotDir, NPC_GUN_SPEED, NPC_GUN_LIFE, npc);
    npcShotsFired++;
    npc.fireCooldown = NPC_GUN_INTERVAL;
    npc.gunFlashTime = 0.07;
}

function pickNpcMissileTypes(count) {
    const types = Object.keys(MISSILE_CATALOG);
    for (let i = types.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [types[i], types[j]] = [types[j], types[i]];
    }
    return types.slice(0, count);
}

function rollNpcMissileBays(npc) {
    const types = pickNpcMissileTypes(NPC_BAY_COUNT);
    npc.missileBays = types.map((type, index) => ({
        index,
        type,
        spec: MISSILE_CATALOG[type],
        ammo: 1,
        reload: 0,
        mount: npc.missileMounts[index] || null
    }));
}

function resetNpcMissileBays(npc, reroll) {
    if (!npc.carrier) {
        npc.hasMissile = false;
        npc.missileBays = [];
        return;
    }
    if (reroll || npc.missileBays.length !== NPC_BAY_COUNT) rollNpcMissileBays(npc);
    for (const bay of npc.missileBays) {
        bay.ammo = 1;
        bay.reload = 0;
    }
    npc.hasMissile = true;
    npc.missileLaunchCooldown = 0;
}

function npcReadyBay(npc, defensive) {
    for (const bay of npc.missileBays) {
        if (bay.ammo > 0 && bay.reload <= 0 && !!bay.spec.defensive === defensive) return bay;
    }
    return null;
}

function npcIncomingMissile(npc) {
    let best = null;
    let bestD2 = Infinity;
    for (const m of missiles) {
        if (!m.active || m.owner !== 'player' || m.target !== npc) continue;
        const d2 = m.pos.distanceToSquared(npc.group.position);
        if (d2 < bestD2) {
            bestD2 = d2;
            best = m;
        }
    }
    return best;
}

function updateNpcMissileBays(npc, dt) {
    for (const bay of npc.missileBays) {
        if (bay.ammo > 0 || bay.reload <= 0) continue;
        bay.reload = Math.max(0, bay.reload - dt);
        if (bay.reload <= 0) bay.ammo = 1;
    }
}

function fireNpcMissile(npc, bay, target = 'player') {
    if (!bay || bay.ammo <= 0 || bay.reload > 0) return false;
    if (gameState.dead || !gameState.playing) return false;
    if (bay.mount) {
        bay.mount.getWorldPosition(_npcMissileOrigin);
    } else {
        _npcMissileOrigin.copy(npc.group.position);
    }

    if (target && target.isMissile) {
        const dist = _npcMissileOrigin.distanceTo(target.pos);
        const leadTime = dist / Math.max(1, target.speed);
        _npcMissileDir.copy(target.pos)
            .addScaledVector(target.vel, leadTime)
            .sub(_npcMissileOrigin)
            .normalize();
    } else {
        const dist = npc.group.position.distanceTo(aircraft.position);
        const leadTime = dist / (bay.spec.speedKmh * KMH);
        _npcMissileDir.copy(aircraft.position)
            .addScaledVector(_playerVel, leadTime)
            .sub(_npcMissileOrigin)
            .normalize();
    }

    spawnMissile('npc', _npcMissileOrigin, _npcMissileDir, target, bay.spec);
    bay.ammo = 0;
    bay.reload = bay.spec.reloadGameMinutes / GAME_MINUTES_PER_SECOND;
    return true;
}

function updateFallingNpc(npc, dt) {
    if (npc.falling) {
        npc.fallVel.y -= G * 1.8 * dt;
        npc.group.position.addScaledVector(npc.fallVel, dt);
        npc.group.rotateX(npc.fallSpin.x * dt);
        npc.group.rotateY(npc.fallSpin.y * dt);
        npc.group.rotateZ(npc.fallSpin.z * dt);

        npc.smokeTimer -= dt;
        if (npc.smokeTimer <= 0) {
            npc.smokeTimer = 0.11;
            spawnParticleBurst(npc.group.position, 2, EXPLOSION_PALETTE, 15, 1.1);
            spawnParticleBurst(npc.group.position, 1, DEBRIS_SMOKE, 9, 1.3);
        }

        if (npc.group.position.y <= 4) impactNpc(npc);
        return;
    }

    if (npc.impacted) {
        npc.deadTimer -= dt;
        if (npc.deadTimer <= 0) respawnNpc(npc);
    }
}

function impactNpc(npc) {
    if (!npc || npc.impacted) return;

    npc.falling = false;
    npc.impacted = true;
    npc.group.position.y = 3.5;
    npc.group.visible = false;
    npc.bar.sprite.visible = false;
    npc.smokeTimer = 0;
    npc.deadTimer = rand(4.0, 7.0);

    groundExplosion(npc.group.position, 1.35);
    if (aircraft.position.distanceTo(npc.group.position) < 1600) {
        cameraShake = Math.max(cameraShake, 0.3);
    }
}

function updateNpcRadar(npc) {
    const rangeSq = NPC_RADAR_RANGE * NPC_RADAR_RANGE;
    let contacts = 0;
    let playerSeen = false;

    if (!gameState.dead && aircraft.visible &&
        aircraft.position.distanceToSquared(npc.group.position) <= rangeSq) {
        contacts++;
        playerSeen = true;
    }

    for (const other of npcs) {
        if (other === npc || !other.alive) continue;
        if (other.group.position.distanceToSquared(npc.group.position) <= rangeSq) contacts++;
    }

    for (const pool of [playerBulletPool, npcBulletPool]) {
        for (const b of pool.bullets) {
            if (!b.active || b.owner === npc) continue;
            if (b.pos.distanceToSquared(npc.group.position) <= rangeSq) contacts++;
        }
    }

    npc.radarContacts = contacts;
    npc.radarPlayer = playerSeen;
}

function updateNpcs(dt) {
    _forward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
    _playerVel.copy(_forward).multiplyScalar(state.speed);

    for (const npc of npcs) {
        if (!npc.alive) {
            updateFallingNpc(npc, dt);
            continue;
        }

        if (npc.hitTimer > 0) {
            npc.hitTimer -= dt;
            if (npc.hitTimer <= 0) npc.bodyMat.emissiveIntensity = 0;
        }

        if (npc.gunFlashTime > 0) {
            npc.gunFlashTime = Math.max(0, npc.gunFlashTime - dt);
            const a = npc.gunFlashTime / 0.07;
            npc.gunFlash.material.opacity = a * 0.95;
            npc.gunFlash.visible = a > 0.03;
        } else if (npc.gunFlash.visible) {
            npc.gunFlash.visible = false;
        }

        _npcToPlayer.copy(aircraft.position).sub(npc.group.position);
        const dist = _npcToPlayer.length();
        const missileEvading = isNpcTargetedByPlayerMissile(npc);
        npc.missileEvading = missileEvading;

        if (dist > 4300) {
            respawnNpc(npc);
            continue;
        }

        if (dist < 1e-4) _npcToPlayer.set(0, 0, -1);
        _npcToPlayer.normalize();
        _npcAway.copy(npc.group.position).sub(aircraft.position);
        if (_npcAway.lengthSq() < 1e-6) _npcAway.copy(npc.dir).multiplyScalar(-1);
        _npcAway.normalize();
        _npcSide.crossVectors(_npcToPlayer, WORLD_UP);
        if (_npcSide.lengthSq() < 1e-6) _npcSide.set(1, 0, 0);
        _npcSide.normalize();
        _npcScreenRight.crossVectors(_forward, WORLD_UP);
        if (_npcScreenRight.lengthSq() < 1e-6) _npcScreenRight.set(1, 0, 0);
        _npcScreenRight.normalize();

        /* The NPC is never teleported. Lateral offset is measured against the
           player's forward axis so the steering can keep it in the forward
           view; corrections are applied through heading, not position. */
        const lateral = _npcAway.dot(_npcScreenRight) * dist;
        const forwardDot = _forward.dot(_npcAway);
        /* Direction-aware chase test:
           - the NPC must be in front of the player;
           - player and NPC must be travelling along roughly the same line,
             either the same way or head-on (abs() treats 0° and 180° alike);
           - a pure sideways cross does not count as being chased. */
        const headingDot = _forward.dot(npc.dir);
        /* Any non-perpendicular heading qualifies. abs() makes same-direction
           (+1) and opposite-direction (-1) equivalent. */
        const parallelHeading = Math.abs(headingDot) > 1e-6;
        const chased = !hardDifficulty && forwardDot > 0.0 && dist < 3000
            && state.speed > 50 && parallelHeading;
        const closeChase = chased && dist < 750;
        npc.chased = chased;
        npc.closeChase = closeChase;

        /* The states cycle independently: attack → break → orbit → re-engage. */
        npc.stateTimer -= dt;
        npc.fireCooldown = Math.max(0, npc.fireCooldown - dt);
        if (npc.panicTimer > 0) npc.panicTimer = Math.max(0, npc.panicTimer - dt);

        if (npc.aiState !== 'break' && dist > 1400) {
            npc.aiState = 'reengage';
            npc.stateTimer = Math.max(npc.stateTimer, 0.8);
        }

        if (npc.stateTimer <= 0) {
            if (npc.aiState === 'reengage' && dist > 900) {
                npc.stateTimer = 0.8;   /* keep closing instead of cycling far away */
            } else {
                setNpcState(npc, nextNpcState(npc.aiState));
            }
        }

        const closeTrigger = difficulty === 'easy' ? 420 : (mediumDifficulty ? 300 : 210);
        if (dist < closeTrigger && npc.aiState !== 'break') {
            /* Easy escapes early; Medium is less abrupt than Hard/Extreme. */
            setNpcState(npc, 'break');
        } else if (npc.aiState === 'reengage' && dist < 900) {
            setNpcState(npc, 'attack');
        }

        let targetSpeed;
        let turnRate;
        let weave = 0;

        /* Keep a standoff band: never fly through the player and never trail far behind. */
        const radial = hardDifficulty ? 1 : clamp((dist - 550) / 350, -0.55, 0.80);

        if (npc.aiState === 'attack') {
            if (hardDifficulty) {
                _npcDesired.copy(_npcToPlayer);
                weave = Math.sin(elapsed * 1.8 + npc.index * 1.7) * NPC_HARD_WEAVE_ATTACK;
                _npcDesired.addScaledVector(_npcSide, weave);
                targetSpeed = NPC_ATTACK_SPEED;
                turnRate = NPC_TURN_ATTACK;
            } else {
                _npcDesired.copy(_npcToPlayer).multiplyScalar(radial);
                /* While being chased, bias the run along the player's flight
                   direction instead of cutting across the camera. */
                if (closeChase) _npcDesired.addScaledVector(_forward, 0.55);
                weave = Math.sin(elapsed * 1.8 + npc.index * 1.7)
                    * (closeChase ? 0.022 : NPC_ATTACK_WEAVE);
                _npcDesired.addScaledVector(_npcSide, weave);
                targetSpeed = NPC_ATTACK_SPEED;
                turnRate = NPC_ATTACK_TURN;
            }
        } else if (npc.aiState === 'break') {
            if (hardDifficulty) {
                _npcDesired.copy(_npcAway).addScaledVector(_npcSide, npc.evadeDir * NPC_HARD_WEAVE_BREAK);
                weave = npc.evadeDir * NPC_HARD_WEAVE_BREAK;
                targetSpeed = NPC_BREAK_SPEED;
                turnRate = NPC_TURN_BREAK;
            } else if (closeChase) {
                /* Fly roughly parallel to the player and let the small jink
                   do the evading; never turn broadside out of view. */
                _npcDesired.copy(_forward)
                    .addScaledVector(_npcScreenRight, npc.evadeDir * 0.06);
                targetSpeed = NPC_MAX_SPEED;
                turnRate = 0.50;
            } else {
                /* Short escape only when close; otherwise a tiny jink in place. */
                const escape = dist < 500 ? 0.85 : 0.25;
                _npcDesired.copy(_npcAway).multiplyScalar(escape)
                    .addScaledVector(_npcToPlayer, 0.15)
                    .addScaledVector(_npcSide, npc.evadeDir * NPC_BREAK_WEAVE);
                targetSpeed = NPC_BREAK_SPEED;
                turnRate = NPC_BREAK_TURN;
            }
            if (!hardDifficulty) weave = npc.evadeDir * NPC_BREAK_WEAVE;
        } else if (npc.aiState === 'orbit') {
            if (hardDifficulty) {
                _npcDesired.copy(_npcSide).multiplyScalar(npc.orbitDir);
                _npcDesired.addScaledVector(_npcToPlayer, clamp((dist - 650) / 600, -0.5, 0.5));
                _npcDesired.y += Math.sin(elapsed * 1.2 + npc.index) * 0.10;
                weave = npc.orbitDir * NPC_HARD_WEAVE_ORBIT;
                targetSpeed = NPC_ORBIT_SPEED;
                turnRate = NPC_TURN_ORBIT;
            } else if (closeChase) {
                _npcDesired.copy(_forward)
                    .addScaledVector(_npcScreenRight, npc.orbitDir * 0.08);
                targetSpeed = NPC_MAX_SPEED;
                turnRate = 0.50;
            } else {
                /* Hold the ring instead of sweeping across the screen. */
                _npcDesired.copy(_npcToPlayer).multiplyScalar(radial)
                    .addScaledVector(_npcSide, npc.orbitDir * 0.26);
                targetSpeed = NPC_ORBIT_SPEED;
                turnRate = NPC_ORBIT_TURN;
            }
            if (!hardDifficulty) _npcDesired.y += Math.sin(elapsed * 1.2 + npc.index) * 0.02;
            if (!hardDifficulty) weave = npc.orbitDir * NPC_ORBIT_WEAVE;
        } else {
            if (hardDifficulty) {
                _npcDesired.copy(_npcToPlayer);
                weave = Math.sin(elapsed * 1.4 + npc.index) * NPC_HARD_WEAVE_REENGAGE;
                _npcDesired.addScaledVector(_npcSide, weave);
                targetSpeed = NPC_REENGAGE_SPEED;
                turnRate = NPC_TURN_REENGAGE;
            } else {
                const reengageRadial = clamp((dist - 600) / 300, -0.45, 0.80);
                _npcDesired.copy(_npcToPlayer).multiplyScalar(reengageRadial);
                if (closeChase) _npcDesired.addScaledVector(_forward, 0.45);
                weave = Math.sin(elapsed * 1.4 + npc.index)
                    * (closeChase ? 0.016 : NPC_REENGAGE_WEAVE);
                _npcDesired.addScaledVector(_npcSide, weave);
                targetSpeed = NPC_REENGAGE_SPEED;
                turnRate = NPC_REENGAGE_TURN;
            }
        }

        if (!hardDifficulty) {
            /* Keep the pass near the forward axis; the AI may steer toward the
               player while still carrying a lot of sideways momentum. */
            _npcDesired.addScaledVector(_npcScreenRight, -clamp(lateral / 260, -1.2, 1.2) * 0.7);

            /* _npcAway points from the player toward the NPC, so it is the
               correct vector for a forward-camera leash. */
            if ((!chased || closeChase) && (_forward.dot(_npcAway) < 0.10 || dist > 1600)) {
                if (npc.aiState !== 'break' || dist > 1600) {
                    npc.aiState = 'reengage';
                    npc.stateTimer = Math.max(npc.stateTimer, 0.6);
                }
                _npcDesired.copy(_npcToPlayer);
                turnRate = Math.max(turnRate, 0.9);
            }

            if (_forward.dot(_npcAway) < -0.2) {
                _npcDesired.copy(_npcToPlayer);
                turnRate = 1.1;
            }

            if (dist < 320) {
                /* Close-range escape: turn away without teleporting. */
                _npcDesired.copy(_npcAway)
                    .addScaledVector(_npcSide, npc.evadeDir * 0.25);
                turnRate = 1.2;
                targetSpeed = NPC_BREAK_SPEED;
            }

            /* Close-range chase weave wins over state/leash goals. Inside 750 m
               the NPC swings 45–70° in 3D; beyond 750 m it is free to manoeuvre
               with its normal duel AI instead of being pinned to the heading. */
            if (closeChase) {
                const swing = Math.sin(elapsed * 0.9 + npc.index * 1.3);
                const swingY = Math.sin(elapsed * 0.68 + npc.index * 2.1);
                _npcDesired.copy(_forward)
                    .addScaledVector(_npcScreenRight, swing * NPC_CHASE_WEAVE)
                    .addScaledVector(WORLD_UP, swingY * NPC_CHASE_WEAVE_Y);
                targetSpeed = NPC_MAX_SPEED;
                turnRate = Math.max(turnRate, 0.85);
            }

            /* Hold the duel inside 400–850 m. This is steering only (no snaps):
               a soft correction around 625 m, with a stronger radial command and
               faster turn if the aircraft crosses a hard bound. */
            const standoffError = dist - 625;
            _npcDesired.addScaledVector(_npcAway, -clamp(standoffError / 225, -1.5, 1.5) * 0.55);
            if (dist < 400) {
                _npcDesired.addScaledVector(_npcAway, 1.25);
                targetSpeed = Math.max(targetSpeed, NPC_BREAK_SPEED);
                turnRate = Math.max(turnRate, 1.0);
            } else if (dist > 850) {
                _npcDesired.addScaledVector(_npcAway, -1.25);
                targetSpeed = Math.max(targetSpeed, NPC_REENGAGE_SPEED);
                turnRate = Math.max(turnRate, 0.9);
            }

            /* The player is much faster. If it is closing on a nearby NPC, a
               radial "fly away" command cannot maintain the standoff by itself,
               so add a hard lateral/vertical jink before the gap collapses. */
            const closingSpeed = -_npcToPlayer.dot(
                _forward.clone().multiplyScalar(state.speed)
                    .sub(npc.dir.clone().multiplyScalar(npc.speed))
            );
            if (dist < 850 && closingSpeed > 0) {
                const urgency = clamp((850 - dist) / 300, 0, 1);
                _npcDesired.addScaledVector(_npcScreenRight, npc.evadeDir * (1.4 + urgency * 1.4));
                _npcDesired.addScaledVector(WORLD_UP, 0.32 + urgency * 0.30);
                _npcDesired.addScaledVector(_npcAway, 0.9);
                targetSpeed = NPC_MAX_SPEED;
                turnRate = Math.max(turnRate, 1.15 + urgency * 0.5);
            }
        }

        /* A missile lock makes every NPC evade beyond Extreme-tier agility,
           even on Easy/Medium/Hard. This is a steering override only; no
           teleporting. */
        if (missileEvading) {
            const evadeSwing = Math.sin(elapsed * 3.4 + npc.index * 1.7);
            const evadeVertical = Math.sin(elapsed * 2.3 + npc.index * 1.9);
            const evadeSurge = .5 + .5 * Math.sin(elapsed * 1.85 + npc.index * 2.2);
            _npcDesired.copy(_forward)
                .addScaledVector(_npcScreenRight, evadeSwing * 1.60)
                .addScaledVector(WORLD_UP, evadeVertical * 1.15)
                .addScaledVector(_npcAway, 0.25);
            targetSpeed = NPC_MAX_SPEED * (0.64 + 0.36 * evadeSurge);
            turnRate = Math.max(turnRate, NPC_EVADE_TURN_RATE);
            weave = evadeSwing * 1.60;
        }

        if (npc.group.position.y < 50) _npcDesired.y = Math.max(_npcDesired.y, 0.35);
        if (npc.group.position.y > 2600) _npcDesired.y = Math.min(_npcDesired.y, -0.25);

        _npcDesired.y = clamp(_npcDesired.y, -0.92, 0.92);
        _npcDesired.normalize();

        npc.dir.lerp(_npcDesired, 1 - Math.exp(-dt * turnRate)).normalize();

        npc.speed += (targetSpeed - npc.speed) * (1 - Math.exp(-dt * (missileEvading ? NPC_EVADE_SPEED_RESPONSE : (hardDifficulty ? NPC_HARD_SPEED_RESPONSE : NPC_SPEED_RESPONSE))));
        npc.speed = clamp(npc.speed, NPC_MIN_SPEED, NPC_MAX_SPEED);
        npc.group.position.addScaledVector(npc.dir, npc.speed * dt);

        if (!hardDifficulty) {
            /* Soft minimum-distance constraint: if the faster player is about to
               overrun the NPC, ease it outward continuously. This is not a
               teleport; the correction is capped at the frame's normal travel
               distance and only applies below the 400 m floor. */
            const floorDist = npc.group.position.distanceTo(aircraft.position);
            if (floorDist < 400) {
                const push = Math.min((400 - floorDist) * 0.55, 65 * dt);
                npc.group.position.addScaledVector(_npcAway, push);
            }
        }

        if (npc.group.position.y <= 8) {
            killNpc(npc, false, true);
            continue;
        }
        if (npc.group.position.y > 2850) {
            npc.group.position.y = 2850;
            npc.dir.y = -Math.abs(npc.dir.y) - 0.22;
            npc.dir.normalize();
        }

        _npcLook.copy(npc.group.position).add(npc.dir);
        _npcMat4.lookAt(npc.group.position, _npcLook, WORLD_UP);
        npc.group.quaternion.setFromRotationMatrix(_npcMat4);

        const bankFactor = missileEvading ? NPC_EVADE_BANK_FACTOR
            : (hardDifficulty ? NPC_HARD_BANK_FACTOR : NPC_BANK_FACTOR);
        const bankMax = missileEvading ? NPC_EVADE_BANK_MAX
            : (hardDifficulty ? NPC_HARD_BANK_MAX : NPC_BANK_MAX);
        npc.bank += (clamp(-weave * bankFactor, -bankMax, bankMax) - npc.bank) *
            (1 - Math.exp(-dt * 1.8));
        _npcQuat.setFromAxisAngle(LOCAL_Z, npc.bank);
        npc.group.quaternion.multiply(_npcQuat);

        if (npc.group.userData.prop) npc.group.userData.prop.rotation.z += dt * (10 + npc.speed * 0.2);

        /* Radar gate: only a detected player may be fired on. */
        updateNpcRadar(npc);
        /* Defensive missiles fire first; offensive bays wait for a radar lock. */
        updateNpcMissileBays(npc, dt);
        if (npc.hasMissile) {
            npc.missileLaunchCooldown = Math.max(0, npc.missileLaunchCooldown - dt);
            if (npc.missileLaunchCooldown <= 0) {
                const incoming = npcIncomingMissile(npc);
                if (incoming && incoming.pos.distanceTo(npc.group.position) < NPC_MISSILE_FIRE_RANGE) {
                    const defenseBay = npcReadyBay(npc, true);
                    if (defenseBay && fireNpcMissile(npc, defenseBay, incoming)) {
                        npc.missileLaunchCooldown = NPC_MISSILE_LAUNCH_COOLDOWN;
                    }
                } else if (npc.radarPlayer && dist < NPC_MISSILE_FIRE_RANGE && npc.aiState !== 'break') {
                    const attackBay = npcReadyBay(npc, false);
                    if (attackBay && fireNpcMissile(npc, attackBay, 'player')) {
                        npc.missileLaunchCooldown = NPC_MISSILE_LAUNCH_COOLDOWN;
                    }
                }
            }
        }
        if (npc.aiState === 'attack' && npc.radarPlayer && npc.fireCooldown <= 0 &&
            dist > NPC_FIRE_RANGE_MIN && dist < NPC_FIRE_RANGE_MAX) {
            aimNpcGun(npc);
            if (npc.dir.dot(_npcShotDir) > NPC_AIM_DOT) {
                fireNpcBullet(npc);
            }
        }

        npc.bar.sprite.position.set(
            npc.group.position.x,
            npc.group.position.y + 8.4,
            npc.group.position.z
        );
        npc.bar.sprite.visible = true;
    }
}

/* ============================================================
   12. Projectiles, muzzle flashes, particles and explosions
   ============================================================ */
function createBulletPool(count, color) {
    const positions = new Float32Array(count * 2 * 3);
    const geometry = new THREE.BufferGeometry();
    const positionAttr = new THREE.BufferAttribute(positions, 3);
    positionAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position', positionAttr);
    geometry.setDrawRange(0, 0);

    const material = new THREE.LineBasicMaterial({
        color,
        transparent: true,
        opacity: 0.92,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false
    });

    const mesh = new THREE.LineSegments(geometry, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = 4;
    scene.add(mesh);

    const bullets = [];
    for (let i = 0; i < count; i++) {
        bullets.push({
            active: false,
            pos: new THREE.Vector3(),
            prev: new THREE.Vector3(),
            vel: new THREE.Vector3(),
            life: 0,
            owner: null
        });
    }

    return { bullets, positions, geometry, positionAttr, mesh, cursor: 0 };
}

const playerBulletPool = createBulletPool(PLAYER_BULLET_COUNT, 0xffdd66);
const npcBulletPool = createBulletPool(NPC_BULLET_COUNT, 0xff7b3a);

const _spawnOrigin = new THREE.Vector3();
const _spawnDir = new THREE.Vector3();
const _aimPoint = new THREE.Vector3();
const _muzzle = new THREE.Vector3();
const _gunDir = new THREE.Vector3();

function spawnBullet(pool, origin, dir, speed, life, owner) {
    const count = pool.bullets.length;
    for (let n = 0; n < count; n++) {
        const i = (pool.cursor + n) % count;
        const b = pool.bullets[i];
        if (b.active) continue;

        pool.cursor = (i + 1) % count;
        b.active = true;
        b.pos.copy(origin);
        b.prev.copy(origin);
        b.vel.copy(dir).multiplyScalar(speed);
        b.life = life;
        b.owner = owner;
        return b;
    }
    return null;
}

function clearBulletPool(pool) {
    for (const b of pool.bullets) b.active = false;
    pool.geometry.setDrawRange(0, 0);
}

function updateBulletPool(pool, dt, hitTest) {
    let vertexCount = 0;
    const positions = pool.positions;

    for (const b of pool.bullets) {
        if (!b.active) continue;

        b.life -= dt;
        if (b.life <= 0) {
            b.active = false;
            continue;
        }

        b.prev.copy(b.pos);
        b.vel.y -= G * dt;
        b.pos.addScaledVector(b.vel, dt);

        if (b.pos.y <= 0) {
            b.active = false;
            continue;
        }

        if (hitTest(b)) {
            b.active = false;
            continue;
        }

        const o = vertexCount * 6;
        positions[o + 0] = b.prev.x;
        positions[o + 1] = b.prev.y;
        positions[o + 2] = b.prev.z;
        positions[o + 3] = b.pos.x;
        positions[o + 4] = b.pos.y;
        positions[o + 5] = b.pos.z;
        vertexCount++;
    }

    pool.geometry.setDrawRange(0, vertexCount * 2);
    if (vertexCount > 0) pool.positionAttr.needsUpdate = true;
}

function hitTestPlayerBullet(b) {
    for (const npc of npcs) {
        if (!npc.alive) continue;
        if (segmentPointDistSq(npc.group.position, b.prev, b.pos) < NPC_RADIUS * NPC_RADIUS) {
            damageNpc(npc, GUN_DAMAGE, b.pos);
            return true;
        }
    }
    return false;
}

function hitTestNpcBullet(b) {
    if (!gameState.playing) return false;
    if (segmentPointDistSq(aircraft.position, b.prev, b.pos) < PLAYER_RADIUS * PLAYER_RADIUS) {
        damagePlayer(NPC_GUN_DAMAGE, b.pos);
        return true;
    }
    return false;
}

/* ---------- particles ---------- */
const particlePositions = new Float32Array(MAX_PARTICLES * 3);
const particleColors = new Float32Array(MAX_PARTICLES * 3);
let particles = [];

const particleGeometry = new THREE.BufferGeometry();
const particlePositionAttr = new THREE.BufferAttribute(particlePositions, 3);
particlePositionAttr.setUsage(THREE.DynamicDrawUsage);
particleGeometry.setAttribute('position', particlePositionAttr);
const particleColorAttr = new THREE.BufferAttribute(particleColors, 3);
particleColorAttr.setUsage(THREE.DynamicDrawUsage);
particleGeometry.setAttribute('color', particleColorAttr);
particleGeometry.setDrawRange(0, 0);

const particleMaterial = new THREE.PointsMaterial({
    size: 2.4,
    sizeAttenuation: true,
    vertexColors: true,
    transparent: true,
    opacity: 1,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false
});

const particlePoints = new THREE.Points(particleGeometry, particleMaterial);
particlePoints.frustumCulled = false;
particlePoints.renderOrder = 6;
scene.add(particlePoints);

const HIT_PALETTE = [new THREE.Color(0xfff2b0), new THREE.Color(0xffb14a)];
const EXPLOSION_PALETTE = [new THREE.Color(0xfff0b8), new THREE.Color(0xffc04a), new THREE.Color(0xff7a2f), new THREE.Color(0xff3d1f), new THREE.Color(0xffffff)];

function spawnParticleBurst(origin, count, palette, speed, life) {
    for (let i = 0; i < count; i++) {
        if (particles.length >= MAX_PARTICLES) break;

        const u = Math.random() * 2 - 1;
        const phi = Math.random() * TAU;
        const s = Math.sqrt(1 - u * u);
        const v = rand(0.25, 1.0) * speed;
        const col = palette[(Math.random() * palette.length) | 0];
        const l = life * rand(0.55, 1.25);

        particles.push({
            pos: origin.clone(),
            vel: new THREE.Vector3(Math.cos(phi) * s * v, u * v + speed * 0.18, Math.sin(phi) * s * v),
            life: l,
            maxLife: l,
            r: col.r,
            g: col.g,
            b: col.b
        });
    }
}

function updateParticles(dt) {
    let write = 0;

    for (const p of particles) {
        p.life -= dt;
        if (p.life <= 0) continue;

        p.vel.y -= 5.2 * dt;
        p.vel.multiplyScalar(Math.max(0, 1 - dt * 1.1));
        p.pos.addScaledVector(p.vel, dt);

        const alpha = clamp(p.life / p.maxLife, 0, 1);
        const fade = alpha * alpha;
        const o = write * 3;

        particlePositions[o + 0] = p.pos.x;
        particlePositions[o + 1] = p.pos.y;
        particlePositions[o + 2] = p.pos.z;
        particleColors[o + 0] = p.r * fade;
        particleColors[o + 1] = p.g * fade;
        particleColors[o + 2] = p.b * fade;
        write++;
    }

    particles = particles.filter((p) => p.life > 0);
    particleGeometry.setDrawRange(0, write);
    particlePositionAttr.needsUpdate = true;
    particleColorAttr.needsUpdate = true;
}

/* ---------- flash sprites ---------- */
const flashPool = [];

for (let i = 0; i < 8; i++) {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTex,
        color: 0xffc266,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        depthTest: true
    }));
    sprite.visible = false;
    scene.add(sprite);
    flashPool.push({ sprite, life: 0, maxLife: 1, size: 1, pos: new THREE.Vector3() });
}

function spawnFlash(position, color, size, life) {
    let f = flashPool.find((item) => item.life <= 0);
    if (!f) f = flashPool[0];

    f.pos.copy(position);
    f.sprite.position.copy(position);
    f.sprite.material.color.set(color);
    f.sprite.visible = true;
    f.life = life;
    f.maxLife = life;
    f.size = size;
}

function updateFlashes(dt) {
    for (const f of flashPool) {
        if (f.life <= 0) {
            f.sprite.visible = false;
            continue;
        }

        f.life -= dt;
        if (f.life <= 0) {
            f.sprite.visible = false;
            continue;
        }

        const t = clamp(f.life / f.maxLife, 0, 1);
        f.sprite.material.opacity = t * 0.95;
        f.sprite.scale.setScalar(f.size * (1 + (1 - t) * 1.9));
        f.sprite.position.copy(f.pos);
    }
}

function explodeAt(position, scale = 1) {
    spawnFlash(position, 0xffc266, 95 * scale, 0.9);
    spawnFlash(position, 0xfff3d0, 42 * scale, 0.45);
    spawnParticleBurst(position, Math.round(46 * scale), EXPLOSION_PALETTE, 92 * scale, 1.5);
    spawnParticleBurst(position, Math.round(16 * scale), [new THREE.Color(0x7f8b94), new THREE.Color(0x444c55)], 34, 1.8);
}

/* ---------- falling debris ---------- */
const debrisPool = [];
const debrisGeometries = [
    new THREE.BoxGeometry(1.8, 0.12, 0.72),
    new THREE.BoxGeometry(0.42, 0.42, 0.42),
    new THREE.TetrahedronGeometry(0.52),
    new THREE.BoxGeometry(0.55, 0.5, 1.35)
];

for (let i = 0; i < 56; i++) {
    const material = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 0.82,
        metalness: 0.18,
        flatShading: true
    });
    const mesh = new THREE.Mesh(debrisGeometries[i % debrisGeometries.length], material);
    mesh.visible = false;
    scene.add(mesh);
    debrisPool.push({
        mesh,
        vel: new THREE.Vector3(),
        spin: new THREE.Vector3(),
        life: 0,
        maxLife: 1
    });
}

const DEBRIS_SMOKE = [new THREE.Color(0x7d858b), new THREE.Color(0x4d555c)];

function spawnDebris(position, palette, count, speed, scale = 1, life = 5.5) {
    for (let i = 0; i < count; i++) {
        const d = debrisPool.find((item) => item.life <= 0);
        if (!d) break;

        const u = Math.random() * 2 - 1;
        const phi = Math.random() * TAU;
        const s = Math.sqrt(1 - u * u);

        d.mesh.position.copy(position);
        d.mesh.position.x += rand(-1.5, 1.5) * scale;
        d.mesh.position.y += rand(-0.8, 1.2) * scale;
        d.mesh.position.z += rand(-1.5, 1.5) * scale;
        d.mesh.rotation.set(rand(0, TAU), rand(0, TAU), rand(0, TAU));
        d.mesh.scale.setScalar(rand(0.65, 1.35) * scale);
        d.mesh.visible = true;
        d.mesh.material.color.copy(palette[(Math.random() * palette.length) | 0]);

        const v = rand(0.55, 1.15) * speed;
        d.vel.set(Math.cos(phi) * s * v, u * v + speed * 0.18, Math.sin(phi) * s * v);
        d.spin.set(rand(-7, 7), rand(-7, 7), rand(-7, 7));
        d.life = life * rand(0.75, 1.25);
        d.maxLife = d.life;
    }
}

function updateDebris(dt) {
    for (const d of debrisPool) {
        if (d.life <= 0) continue;

        d.life -= dt;
        d.vel.y -= 13.5 * dt;
        d.vel.multiplyScalar(Math.max(0, 1 - dt * 0.18));
        d.mesh.position.addScaledVector(d.vel, dt);
        d.mesh.rotation.x += d.spin.x * dt;
        d.mesh.rotation.y += d.spin.y * dt;
        d.mesh.rotation.z += d.spin.z * dt;

        if (d.mesh.position.y <= 0.3) {
            d.mesh.position.y = 0.3;
            d.mesh.visible = false;
            d.life = 0;
            spawnFlash(d.mesh.position, 0xff8a3d, 14, 0.3);
            continue;
        }

        if (d.life <= 0) d.mesh.visible = false;
    }
}

function clearDebris() {
    for (const d of debrisPool) {
        d.life = 0;
        d.mesh.visible = false;
    }
}

/* ---------- ground shockwaves ---------- */
const shockwavePool = [];
const shockwaveGeometry = new THREE.RingGeometry(0.82, 1.0, 64);

for (let i = 0; i < 8; i++) {
    const material = new THREE.MeshBasicMaterial({
        color: 0xffc46a,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide
    });
    const mesh = new THREE.Mesh(shockwaveGeometry, material);
    mesh.rotation.x = -Math.PI / 2;
    mesh.visible = false;
    scene.add(mesh);
    shockwavePool.push({ mesh, life: 0, maxLife: 1, maxScale: 1 });
}

function spawnShockwave(position, color, maxScale, life = 1.0) {
    const s = shockwavePool.find((item) => item.life <= 0) || shockwavePool[0];
    s.mesh.position.copy(position);
    s.mesh.position.y = 0.45;
    s.mesh.scale.setScalar(0.1);
    s.mesh.material.color.set(color);
    s.mesh.material.opacity = 0;
    s.mesh.visible = true;
    s.life = life;
    s.maxLife = life;
    s.maxScale = maxScale;
}

function updateShockwaves(dt) {
    for (const s of shockwavePool) {
        if (s.life <= 0) continue;
        s.life -= dt;
        if (s.life <= 0) {
            s.mesh.visible = false;
            continue;
        }
        const t = 1 - s.life / s.maxLife;
        s.mesh.scale.setScalar(0.1 + s.maxScale * t);
        s.mesh.material.opacity = Math.pow(1 - t, 1.7) * 0.9;
    }
}

function clearShockwaves() {
    for (const s of shockwavePool) {
        s.life = 0;
        s.mesh.visible = false;
    }
}

let impactFlashAlpha = 0;

function groundExplosion(position, scale = 1) {
    explodeAt(position, 1.4 * scale);
    spawnShockwave(position, 0xffc46a, 115 * scale, 0.85);
    spawnDebris(position, EXPLOSION_PALETTE, Math.round(16 * scale), 54 * scale, 1.0, 6);
    impactFlashAlpha = Math.max(impactFlashAlpha, Math.min(1, 0.28 + 0.28 * scale));
}

/* ---------- player guns ---------- */
let gunTimer = 0;
let gunFlash = 0;

function firePlayerGun(side) {
    _forward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);

    /* Aim at the camera's centre line, compensated for one bullet's drop. */
    _aimPoint.copy(camera.position).addScaledVector(_forward, GUN_CONVERGENCE);
    _aimPoint.y += 0.5 * G * Math.pow(GUN_CONVERGENCE / GUN_SPEED, 2);

    _muzzle.copy(muzzleLocal[side]).applyQuaternion(aircraft.quaternion).add(aircraft.position);
    _gunDir.copy(_aimPoint).sub(_muzzle).normalize();

    spawnBullet(playerBulletPool, _muzzle, _gunDir, GUN_SPEED, 3.4, 'player');
}

function updatePlayerGuns(dt) {
    gunTimer -= dt;

    if (gameState.playing && (keys.has('Space') || touchInput.fire)) {
        while (gunTimer <= 0) {
            firePlayerGun(0);
            firePlayerGun(1);
            gunTimer += GUN_INTERVAL;
            gunFlash = 1;
        }
    } else {
        gunTimer = Math.max(0, gunTimer);
    }

    gunFlash = Math.max(0, gunFlash - dt * 18);
    for (const f of muzzleFlashes) {
        f.material.opacity = gunFlash * 0.92;
        f.visible = gunFlash > 0.02;
        f.scale.setScalar(3.8 + (1 - gunFlash) * 1.2);
    }
}

/* ============================================================
   12b. Modular missiles
   ============================================================ */
const MISSILE_LOCAL_FORWARD = new THREE.Vector3(0, 0, -1);
const _missileForward = new THREE.Vector3(0, 0, -1);
const _missileAim = new THREE.Vector3();
const _missileTargetPos = new THREE.Vector3();
const _missileTargetVel = new THREE.Vector3();
const _missileDesired = new THREE.Vector3();
const _missileAxis = new THREE.Vector3();
const _missileQuat = new THREE.Quaternion();
const _missileOrigin = new THREE.Vector3();
const _missileBodyMat = new THREE.MeshStandardMaterial({ color: 0xdce7ee, metalness: 0.35, roughness: 0.42 });
const _missileNoseMat = new THREE.MeshStandardMaterial({ color: 0x6b7d8a, metalness: 0.4, roughness: 0.5 });
const MISSILE_SMOKE_PALETTE = [
    new THREE.Color(0xbbc4c8),
    new THREE.Color(0x7e8b91),
    new THREE.Color(0xe4e8ea)
];

function makeMissileMesh(scale = 1, spec = AIM_X_SPEC) {
    const visual = spec?.visual || {};
    const length = visual.length ?? 1.55;
    const bodyMat = new THREE.MeshStandardMaterial({
        color: visual.body ?? 0xdce7ee,
        metalness: 0.35,
        roughness: 0.42
    });
    const noseMat = new THREE.MeshStandardMaterial({
        color: visual.nose ?? 0x6b7d8a,
        metalness: 0.4,
        roughness: 0.5
    });
    const accentMat = new THREE.MeshStandardMaterial({
        color: visual.accent ?? 0x64d8ff,
        emissive: visual.accentEmissive ?? 0x0b3c4d,
        emissiveIntensity: 0.65,
        metalness: 0.45,
        roughness: 0.3
    });

    const group = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.095, length, 10), bodyMat);
    body.rotation.x = Math.PI / 2;
    group.add(body);

    const nose = new THREE.Mesh(new THREE.ConeGeometry(0.078, 0.32, 10), noseMat);
    nose.rotation.x = -Math.PI / 2;
    nose.position.z = -(length / 2 + 0.16);
    group.add(nose);

    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.096, 0.011, 6, 18), accentMat);
    ring.position.z = -length * 0.24;
    group.add(ring);

    for (let i = 0; i < 4; i++) {
        const fin = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.28, 0.26), bodyMat);
        fin.rotation.z = Math.PI / 4;
        fin.position.z = length / 2 - 0.16;
        fin.rotation.y = i * Math.PI / 2;
        fin.position.x = Math.cos(i * Math.PI / 2) * 0.10;
        fin.position.y = Math.sin(i * Math.PI / 2) * 0.10;
        group.add(fin);
    }

    const flame = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTex,
        color: visual.flame ?? 0xffad62,
        transparent: true,
        opacity: 0.95,
        blending: THREE.AdditiveBlending,
        depthWrite: false
    }));
    flame.position.z = length / 2 + 0.14;
    flame.scale.setScalar(1.15);
    group.add(flame);
    group.userData.flame = flame;
    group.userData.specId = spec?.id || null;
    group.scale.setScalar(scale);
    return group;
}

function finishMissileVisual(group) {
    if (!group) return;
    if (group.parent) group.parent.remove(group);
}

const playerMissileBays = PLAYER_BAY_LOCALS.map((local, index) => {
    const type = playerLoadout.bays[index];
    const spec = type ? MISSILE_CATALOG[type] : null;
    const equipped = !!spec;
    const mount = new THREE.Group();
    mount.position.set(local.x, local.y, local.z);
    aircraft.add(mount);

    /* The bay itself is internal to the GLB; the empty mount only carries the
       launch origin and the equipped/empty state. */
    mount.visible = equipped;

    return {
        index,
        type,
        spec,
        equipped,
        ammo: equipped ? 1 : 0,
        reload: 0,
        mount,
        pylon: null,
        visual: mount
    };
});

const missiles = [];
const playerMissiles = [];
let missileSerial = 0;

function resetPlayerMissileBays() {
    for (const bay of playerMissileBays) {
        const type = playerLoadout.bays[bay.index];
        bay.type = type;
        bay.spec = type ? MISSILE_CATALOG[type] : null;
        bay.equipped = !!bay.spec;
        bay.ammo = bay.equipped ? 1 : 0;
        bay.reload = 0;
        bay.visual.visible = bay.equipped;
    }
    syncMissileHud();
}

function bayReloadLabel(bay) {
    if (!bay || bay.reload <= 0) return '';
    /* reload is stored in real seconds; show the game-minute clock the player
       sees, e.g. 4:12, rather than a rounded-up minute count. */
    const totalSeconds = Math.max(0, Math.ceil(bay.reload * GAME_MINUTES_PER_SECOND * 60));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return minutes + ':' + String(seconds).padStart(2, '0');
}

let moduleMessageTimer = 0;
function showModuleMessage(text) {
    const el = document.getElementById('module-status');
    if (!el) return;
    el.textContent = text;
    el.classList.add('visible');
    clearTimeout(moduleMessageTimer);
    moduleMessageTimer = setTimeout(() => {
        el.classList.remove('visible');
    }, 950);
}

function syncMissileHud() {
    for (let i = 0; i < playerMissileBays.length; i++) {
        const bay = playerMissileBays[i];
        const el = document.getElementById('missile-bay-' + (i + 1));
        if (!el) continue;
        let state = 'EMPTY';
        let cls = 'empty';
        if (bay.equipped) {
            if (bay.reload > 0) {
                state = bayReloadLabel(bay);
                cls = 'reload';
            } else if (bay.ammo > 0) {
                state = 'READY';
                cls = 'ready';
            } else {
                state = 'EMPTY';
            }
        }
        const mountedName = bay.spec ? bay.spec.name : '';
        const typeLabel = mountedName ? ' ' + mountedName : '';
        el.textContent = (i + 1) + typeLabel + ' ' + state;
        el.setAttribute('aria-label', 'Bay ' + (i + 1) + (typeLabel ? ', ' + mountedName : '') + ', ' + state.toLowerCase());
        el.className = 'missile-bay ' + cls;
    }
}

function findNearestNpcTarget() {
    let best = null;
    let bestD2 = Infinity;
    for (const npc of npcs) {
        if (!npc.alive) continue;
        const d2 = npc.group.position.distanceToSquared(aircraft.position);
        if (d2 < bestD2) {
            bestD2 = d2;
            best = npc;
        }
    }
    return best;
}

function findIncomingMissile(target) {
    const owner = target === 'player' ? 'npc' : 'player';
    const selfPos = target === 'player' ? aircraft.position : target.group.position;
    let best = null;
    let bestD2 = Infinity;
    for (const m of missiles) {
        if (!m.active || m.owner !== owner || m.target !== target) continue;
        const d2 = m.pos.distanceToSquared(selfPos);
        if (d2 < bestD2) {
            bestD2 = d2;
            best = m;
        }
    }
    return best;
}

function firePlayerMissile(index) {
    if (!gameState.playing || gameState.dead) return;
    const bay = playerMissileBays[index];
    if (!bay) return;
    if (!bay.equipped) {
        showModuleMessage('BAY ' + (index + 1) + ' EMPTY');
        return;
    }
    if (bay.reload > 0) {
        showModuleMessage('BAY ' + (index + 1) + ' RELOADING');
        return;
    }
    if (bay.ammo <= 0) {
        showModuleMessage('BAY ' + (index + 1) + ' EMPTY');
        return;
    }

    const defensive = !!bay.spec.defensive;
    const target = defensive ? findIncomingMissile('player') : findNearestNpcTarget();
    if (defensive && !target) {
        showModuleMessage('BAY ' + (index + 1) + ' NO INCOMING');
        return;
    }

    _missileOrigin.set(PLAYER_BAY_LOCALS[index].x, PLAYER_BAY_LOCALS[index].y, PLAYER_BAY_LOCALS[index].z)
        .applyQuaternion(aircraft.quaternion)
        .add(aircraft.position);

    if (defensive && target && target.isMissile) {
        const dist = _missileOrigin.distanceTo(target.pos);
        const leadTime = dist / Math.max(1, target.speed);
        _missileForward.copy(target.pos)
            .addScaledVector(target.vel, leadTime)
            .sub(_missileOrigin)
            .normalize();
    } else {
        _missileForward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
    }

    spawnMissile('player', _missileOrigin, _missileForward, target, bay.spec);
    bay.ammo = 0;
    bay.reload = bay.spec.reloadGameMinutes / GAME_MINUTES_PER_SECOND;
    bay.visual.visible = false;
    syncMissileHud();
    showModuleMessage('BAY ' + (index + 1) + (defensive ? ' INTERCEPT' : ' AWAY'));
}

function updatePlayerMissileBays(dt) {
    if (!gameState.playing) return;
    let changed = false;
    for (const bay of playerMissileBays) {
        if (!bay.equipped || bay.ammo > 0 || bay.reload <= 0) continue;
        bay.reload -= dt;
        if (bay.reload <= 0) {
            bay.reload = 0;
            bay.ammo = 1;
            bay.visual.visible = true;
            changed = true;
        }
    }
    if (changed) syncMissileHud();
}

function missileTargetInfo(missile) {
    if (!missile.target) return null;
    if (missile.target.isMissile) {
        const targetMissile = missile.target;
        if (!targetMissile.active) return null;
        _missileTargetPos.copy(targetMissile.pos);
        _missileTargetVel.copy(targetMissile.vel);
        return { position: _missileTargetPos, velocity: _missileTargetVel, radius: 1.8 };
    }
    if (missile.target === 'player') {
        if (gameState.dead || !gameState.playing) return null;
        _missileTargetPos.copy(aircraft.position);
        _missileTargetVel.copy(_forward).multiplyScalar(state.speed);
        return { position: _missileTargetPos, velocity: _missileTargetVel, radius: PLAYER_RADIUS };
    }
    const npc = missile.target;
    if (!npc || !npc.alive) return null;
    _missileTargetPos.copy(npc.group.position);
    _missileTargetVel.copy(npc.dir).multiplyScalar(npc.speed);
    return { position: _missileTargetPos, velocity: _missileTargetVel, radius: NPC_RADIUS };
}

function spawnMissile(owner, origin, direction, target, spec = AIM_X_SPEC) {
    if (missiles.length > 12) return null;
    const missileSpec = spec || AIM_X_SPEC;
    const model = makeMissileMesh(1, missileSpec);
    scene.add(model);

    const missile = {
        id: ++missileSerial,
        active: true,
        isMissile: true,
        owner,
        target,
        spec: missileSpec,
        pos: origin.clone(),
        prev: origin.clone(),
        dir: direction.clone().normalize(),
        speed: 0,
        vel: new THREE.Vector3(),
        boostTime: missileSpec.flightGameMinutes / GAME_MINUTES_PER_SECOND,
        turnAccum: 0,
        turnGameMinutesSpent: 0,
        age: 0,
        trailTimer: 0,
        model,
        flame: model.userData.flame
    };
    missile.prev.copy(missile.pos);
    missiles.push(missile);
    if (owner === 'player') playerMissiles.push(missile);

    model.position.copy(missile.pos);
    model.quaternion.setFromUnitVectors(MISSILE_LOCAL_FORWARD, missile.dir);
    spawnParticleBurst(missile.pos, 5, [new THREE.Color(0xffc08a), new THREE.Color(0xffe0b0)], 18, 0.35);
    return missile;
}

function isNpcTargetedByPlayerMissile(npc) {
    for (const m of playerMissiles) {
        if (m.active && m.target === npc) return true;
    }
    return false;
}

function neutralizeMissile(target) {
    if (!target || !target.active) return;
    target.active = false;
    const pos = target.pos.clone();
    target.model.visible = false;
    finishMissileVisual(target.model);
    explodeAt(pos, 0.9);
    spawnParticleBurst(pos, 4, EXPLOSION_PALETTE, 14, 0.55);
    if (camera.position.distanceTo(pos) < 1800) {
        cameraShake = Math.max(cameraShake, 0.22);
        impactFlashAlpha = Math.max(impactFlashAlpha, 0.12);
    }
}

function detonateMissile(missile, hitTarget) {
    if (!missile.active) return;
    missile.active = false;
    const pos = missile.pos.clone();

    if (missile.spec.defensive) {
        /* A hard-kill interceptor never damages aircraft: its only valid
           target is an incoming missile. */
        if (hitTarget && missile.target && missile.target.isMissile) {
            neutralizeMissile(missile.target);
            if (missile.owner === 'player') showModuleMessage('MISSILE INTERCEPTED');
        }
    } else if (hitTarget) {
        if (missile.owner === 'player' && missile.target && missile.target !== 'player' && missile.target.alive) {
            damageNpc(missile.target, missile.spec.damage, pos);
            showHitMarker(missile.target.hp <= 0);
        } else if (missile.owner === 'npc' && !gameState.dead) {
            damagePlayer(missile.spec.damage, pos);
        }
    }

    explodeAt(pos, 1.55);
    spawnDebris(pos, EXPLOSION_PALETTE, 9, 32, 0.8, 4.2);
    spawnShockwave(pos, 0xffbf6a, 72, 0.55);
    if (camera.position.distanceTo(pos) < 2200) {
        cameraShake = Math.max(cameraShake, 0.55);
        impactFlashAlpha = Math.max(impactFlashAlpha, 0.34);
    }

    missile.model.visible = false;
    finishMissileVisual(missile.model);
}

function updateMissiles(dt) {
    for (const m of missiles) {
        if (!m.active) continue;
        const spec = m.spec || AIM_X_SPEC;
        m.age += dt;
        m.prev.copy(m.pos);

        if (m.boostTime > 0) {
            const maxSpeed = spec.speedKmh * KMH;
            const targetInfo = missileTargetInfo(m);
            if (targetInfo) {
                _missileDesired.copy(targetInfo.position)
                    .addScaledVector(targetInfo.velocity, m.pos.distanceTo(targetInfo.position) / Math.max(1, m.speed || maxSpeed))
                    .sub(m.pos);
                if (_missileDesired.lengthSq() > 1e-6) {
                    _missileDesired.normalize();
                    const dot = clamp(m.dir.dot(_missileDesired), -1, 1);
                    const angle = Math.acos(dot);
                    const step = Math.min(angle, spec.turnRate * dt);
                    if (step > 1e-5) {
                        _missileAxis.crossVectors(m.dir, _missileDesired);
                        if (_missileAxis.lengthSq() < 1e-8) _missileAxis.set(0, 1, 0);
                        _missileAxis.normalize();
                        _missileQuat.setFromAxisAngle(_missileAxis, step);
                        m.dir.applyQuaternion(_missileQuat).normalize();
                        m.turnAccum += step;
                        const turnGameMinutes = (step / (Math.PI / 4))
                            * spec.turnCostGameMinutesPer45;
                        m.turnGameMinutesSpent += turnGameMinutes;
                        m.boostTime = Math.max(0, m.boostTime - turnGameMinutes / GAME_MINUTES_PER_SECOND);
                    }
                }
                m.speed = Math.min(maxSpeed, m.speed + spec.accelKmhPerS * KMH * dt);
                m.vel.copy(m.dir).multiplyScalar(m.speed);
                m.boostTime -= dt;
            } else {
                /* Lock was lost (target died or the player went down). */
                m.target = null;
                m.boostTime = 0;
                m.vel.copy(m.dir).multiplyScalar(m.speed);
            }
        } else {
            const verticalKmh = Math.max(Math.abs(m.vel.y), Math.abs(m.dir.y) * m.speed) * 3.6;
            const decel = verticalKmh > 25
                ? spec.decelKmhPerS * KMH * spec.verticalDecelFactor
                : spec.decelKmhPerS * KMH;
            m.speed = Math.max(0, m.speed - decel * dt);
            m.vel.copy(m.dir).multiplyScalar(m.speed);
            m.vel.y -= G * dt;
        }

        m.pos.addScaledVector(m.vel, dt);

        if (m.boostTime > 0) {
            /* The exhaust sprite faces the camera; the smoke trail remains for
               the visual cue. */
            m.flame.visible = m.boostTime > 0;
            m.flame.material.opacity = 0.75 + 0.2 * Math.sin(elapsed * 24 + m.id);
            m.flame.scale.setScalar(1.0 + 0.15 * Math.sin(elapsed * 19 + m.id));
        } else {
            m.flame.visible = false;
        }

        m.trailTimer -= dt;
        if (m.trailTimer <= 0) {
            m.trailTimer = m.boostTime > 0 ? 0.045 : 0.12;
            spawnParticleBurst(m.pos, 1, MISSILE_SMOKE_PALETTE, m.boostTime > 0 ? 8 : 4, 0.7);
        }

        if (m.boostTime > 0) _missileForward.copy(m.dir);
        else _missileForward.copy(m.vel).normalize();
        m.model.position.copy(m.pos);
        m.model.quaternion.setFromUnitVectors(MISSILE_LOCAL_FORWARD, _missileForward);

        if (m.pos.y <= 4) {
            detonateMissile(m, false);
            continue;
        }

        const targetInfo = missileTargetInfo(m);
        if (targetInfo) {
            const hit = segmentPointDistSq(targetInfo.position, m.prev, m.pos) <=
                (spec.hitRadius + targetInfo.radius) * (spec.hitRadius + targetInfo.radius);
            if (hit) {
                detonateMissile(m, true);
                continue;
            }
        }

        if (m.age > 60 || m.pos.lengthSq() > 70000 * 70000) {
            finishMissileVisual(m.model);
            m.active = false;
        }
    }

    for (let i = missiles.length - 1; i >= 0; i--) {
        if (!missiles[i].active) missiles.splice(i, 1);
    }
    for (let i = playerMissiles.length - 1; i >= 0; i--) {
        if (!playerMissiles[i].active) playerMissiles.splice(i, 1);
    }
}

function clearMissiles() {
    for (const m of missiles) {
        finishMissileVisual(m.model);
        m.active = false;
    }
    missiles.length = 0;
    playerMissiles.length = 0;
}


/* ============================================================
   13. Damage, death, restart, feedback
   ============================================================ */
let damageAlpha = 0;
let hitMarkerTimer = 0;

function refreshHealthHud() {
    elHp.textContent = Math.ceil(player.hp);
    elHpBar.style.width = (clamp(player.hp / PLAYER_MAX_HP, 0, 1) * 100).toFixed(1) + '%';
    elHp.classList.toggle('low', player.hp < PLAYER_MAX_HP * 0.30);
}

let regenMinuteAccumulator = 0;

function updateRegen(dt) {
    if (!gameState.playing) {
        regenMinuteAccumulator = 0;
        return;
    }

    regenMinuteAccumulator += dt * GAME_MINUTES_PER_SECOND;
    let playerHealed = false;

    while (regenMinuteAccumulator >= 1) {
        regenMinuteAccumulator -= 1;

        if (player.hp > 0 && player.hp < PLAYER_MAX_HP) {
            player.hp = Math.min(PLAYER_MAX_HP, player.hp + PLAYER_REGEN_PER_GAME_MINUTE);
            playerHealed = true;
        }

        for (const npc of npcs) {
            if (!npc.alive || npc.hp >= NPC_MAX_HP) continue;
            npc.hp = Math.min(NPC_MAX_HP, npc.hp + NPC_REGEN_PER_GAME_MINUTE);
            drawHealthBar(npc);
        }
    }

    if (playerHealed) refreshHealthHud();
}

function damageNpc(npc, amount, hitPoint) {
    if (!npc.alive) return;

    npc.hp -= amount;
    npc.hitTimer = 0.14;
    npc.bodyMat.emissive.setHex(0xffffff);
    npc.bodyMat.emissiveIntensity = 0.9;
    drawHealthBar(npc);

    spawnParticleBurst(hitPoint || npc.group.position, 8, HIT_PALETTE, 26, 0.45);

    if (npc.hp <= 0) {
        killNpc(npc);
    } else {
        /* A hit breaks the attack; low HP extends the escape before re-engaging. */
        const low = npc.hp <= NPC_MAX_HP * 0.35;
        setNpcState(npc, 'break');
        npc.panicTimer = low ? 1.2 : 0.7;
        npc.stateTimer = Math.max(npc.stateTimer, npc.panicTimer);
        showHitMarker(false);
    }
}

function killNpc(npc, credit = true, fromGround = false) {
    if (!npc || !npc.alive) return;

    npc.hp = 0;
    npc.alive = false;
    npc.falling = true;
    npc.impacted = false;
    npc.deadTimer = 0;
    npc.group.visible = true;
    npc.bar.sprite.visible = false;
    npc.bodyMat.emissiveIntensity = 0;

    npc.fallVel.copy(npc.dir).multiplyScalar(npc.speed * 0.32);
    npc.fallVel.y = -34 - Math.random() * 16;
    npc.fallSpin.set(rand(-2.2, 2.2), rand(-2.6, 2.6), rand(-1.8, 1.8));
    npc.smokeTimer = 0;

    const pos = npc.group.position.clone();
    explodeAt(pos, 1.15);
    spawnDebris(
        pos,
        [npc.livery, new THREE.Color(0xffffff), new THREE.Color(0x4d555c), new THREE.Color(0xff8a3d)],
        12, 42, 0.9, 5.5
    );

    if (credit) {
        player.kills++;
        creditKillPoints();
        elKills.textContent = player.kills;
        showHitMarker(true);
        hudAcc = 1;
    }

    if (fromGround) impactNpc(npc);
}

function damagePlayer(amount, hitPoint) {
    if (!gameState.playing) return;

    player.hp = Math.max(0, player.hp - amount);
    damageAlpha = Math.min(1, damageAlpha + 0.28 + amount / 500);
    spawnParticleBurst(hitPoint || aircraft.position, 6, HIT_PALETTE, 24, 0.4);
    refreshHealthHud();

    if (player.hp <= 0) killPlayer();
}

function killPlayer(fromGround = false) {
    if (!gameState.playing) return;

    player.hp = 0;
    refreshHealthHud();
    gameState.playing = false;
    gameState.dead = true;
    gameState.overTimer = 0;

    document.body.classList.add('dead');
    releasePointerLock();
    resetVirtualInputs();

    clearBulletPool(playerBulletPool);
    clearBulletPool(npcBulletPool);
    clearMissiles();

    _forward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
    playerWreck = {
        falling: true,
        impacted: false,
        vy: fromGround ? -2 : -36 - Math.random() * 18,
        vx: _forward.x * state.speed * 0.35,
        vz: _forward.z * state.speed * 0.35,
        spin: new THREE.Vector3(rand(-1.4, 1.4), rand(-1.6, 1.6), rand(-1.1, 1.1)),
        smoke: 0,
        time: 0
    };

    explodeAt(aircraft.position.clone(), 1.3);
    spawnDebris(
        aircraft.position.clone(),
        [new THREE.Color(0xe3452f), new THREE.Color(0xf5f7fa), new THREE.Color(0x4a4f57), new THREE.Color(0xffb35c)],
        14, 46, 1.0, 6
    );
    cameraShake = Math.max(cameraShake, 0.8);
    damageAlpha = 1;
    gunFlash = 0;

    for (const f of muzzleFlashes) f.visible = false;

    if (fromGround) impactPlayerWreck();
}

function updatePlayerWreck(dt) {
    if (!playerWreck || !playerWreck.falling) return;

    playerWreck.time += dt;
    playerWreck.vy -= G * 2.6 * dt;
    playerWreck.vx *= Math.max(0, 1 - dt * 0.22);
    playerWreck.vz *= Math.max(0, 1 - dt * 0.22);

    aircraft.position.x += playerWreck.vx * dt;
    aircraft.position.y += playerWreck.vy * dt;
    aircraft.position.z += playerWreck.vz * dt;

    aircraft.rotateX(playerWreck.spin.x * dt);
    aircraft.rotateY(playerWreck.spin.y * dt);
    aircraft.rotateZ(playerWreck.spin.z * dt);

    playerWreck.smoke -= dt;
    if (playerWreck.smoke <= 0) {
        playerWreck.smoke = 0.095;
        spawnParticleBurst(aircraft.position, 2, EXPLOSION_PALETTE, 16, 1.1);
        spawnParticleBurst(aircraft.position, 1, DEBRIS_SMOKE, 10, 1.4);
        if (Math.random() < 0.45) {
            spawnFlash(aircraft.position, 0xff6a30, rand(10, 20), 0.28);
        }
    }

    if (aircraft.position.y <= 3.5) impactPlayerWreck();
}

function impactPlayerWreck() {
    if (!playerWreck || playerWreck.impacted) return;

    playerWreck.impacted = true;
    playerWreck.falling = false;
    aircraft.position.y = 3.5;
    groundExplosion(aircraft.position, 2.2);
    deathCamLook.copy(aircraft.position);
    deathCamPos.set(
        aircraft.position.x + 20,
        aircraft.position.y + 10,
        aircraft.position.z + 20
    );
    deathCamTime = 1.5;
    aircraft.visible = false;
    gameState.overTimer = 1.25;
    cameraShake = 1.4;
    damageAlpha = 1;
}

function showGameOver() {
    if (gameState.runRecorded) return;
    gameState.runRecorded = true;

    playerData.runs.push({
        at: new Date().toISOString(),
        difficulty,
        kills: player.kills,
        points: player.runPoints,
        durationSec: Math.max(0, Math.round((Date.now() - runStartedAt) / 1000))
    });
    playerData.runs = playerData.runs.slice(-200);
    flushPlayerSave();

    elGoKills.textContent = player.kills;
    elGoScore.textContent = '+' + player.runPoints;
    elGoPoints.textContent = playerData.points;
    elGameOver.classList.add('show');
    document.body.classList.add('game-over');
    restartBtn.blur();
}

function restartGame() {
    gameState.playing = true;
    gameState.dead = false;
    gameState.overTimer = 0;
    playerWreck = null;
    cameraShake = 0;
    deathCamTime = 0;
    impactFlashAlpha = 0;
    if (elExplosionFlash) elExplosionFlash.style.opacity = '0';
    clearDebris();
    clearShockwaves();

    document.body.classList.remove('dead', 'game-over');
    resetVirtualInputs();
    releasePointerLock();

    player.hp = PLAYER_MAX_HP;
    player.kills = 0;
    player.runPoints = 0;
    gameState.runRecorded = false;
    runStartedAt = Date.now();

    state.speed = START_SPEED;
    state.throttle = 0.50;
    state.boost = false;
    state.pitch = 0;
    state.roll = 0;
    state.yaw = 0;
    state.verticalSpeed = 0;
    state.stallFactor = 0;

    aircraft.position.set(0, START_ALT, 0);
    aircraft.quaternion.identity();
    aircraft.visible = true;
    resetTargetSteer();
    targetSteer.active = !isTouchDevice;

    clearBulletPool(playerBulletPool);
    clearBulletPool(npcBulletPool);
    clearMissiles();
    resetPlayerMissileBays();
    particles = [];
    particleGeometry.setDrawRange(0, 0);
    for (const f of flashPool) {
        f.life = 0;
        f.sprite.visible = false;
    }
    for (const f of muzzleFlashes) f.visible = false;

    gunTimer = 0;
    gunFlash = 0;
    damageAlpha = 0;
    hitMarkerTimer = 0;
    regenMinuteAccumulator = 0;

    camQuat.copy(aircraft.quaternion);
    camera.position.set(
        aircraft.position.x,
        aircraft.position.y + 2.9,
        aircraft.position.z + 12.8
    );
    camera.up.set(0, 1, 0);
    _forward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
    camera.lookAt(_tmp.copy(camera.position).addScaledVector(_forward, 1000));
    camera.fov = 66;
    camera.updateProjectionMatrix();

    elGameOver.classList.remove('show');
    resetNpcs();
    refreshHealthHud();
    elKills.textContent = '0';
    updatePilotHud();
    hudAcc = 1;
}

function showHitMarker(kill) {
    hitMarkerTimer = kill ? 0.34 : 0.17;
    elHitmarker.classList.toggle('kill', !!kill);
}

function updateFeedback(dt) {
    hitMarkerTimer = Math.max(0, hitMarkerTimer - dt);
    const t = hitMarkerTimer > 0 ? 1 : 0;
    const scale = 0.72 + (1 - hitMarkerTimer * (hitMarkerTimer > 0 ? 2.2 : 0)) * 0.1;
    elHitmarker.style.opacity = String(t);
    elHitmarker.style.transform = `translate(-50%, -50%) scale(${scale.toFixed(3)})`;

    damageAlpha = Math.max(0, damageAlpha - dt * 1.9);
    elDamageFlash.style.opacity = damageAlpha.toFixed(3);
    impactFlashAlpha = Math.max(0, impactFlashAlpha - dt * 3.4);
    elExplosionFlash.style.opacity = impactFlashAlpha.toFixed(3);

    if (gameState.dead && gameState.overTimer > 0) {
        gameState.overTimer -= dt;
        if (gameState.overTimer <= 0) showGameOver();
    }
}

/* ============================================================
   14. World wrap, camera and HUD
   ============================================================ */
function updateWorld(dt) {
    const p = aircraft.position;

    ground.position.set(p.x, 0, p.z);
    groundTex.offset.set(p.x / TILE, -p.z / TILE);

    if (!USE_VOLUMETRIC_CLOUDS) {
        for (const name of ['clear', 'rain', 'fog']) {
            for (const c of cloudSets[name]) {
                c.position.x = p.x + wrapHalf(c.position.x - p.x, CLOUD_BOX);
                c.position.z = p.z + wrapHalf(c.position.z - p.z, CLOUD_BOX);
            }
        }
    }

    if (aircraft.userData.prop) aircraft.userData.prop.rotation.z += dt * (8 + state.speed * 0.25);

    for (const npc of npcs) {
        if (!npc.alive) continue;
        if (npc.group.userData.prop) npc.group.userData.prop.rotation.z += dt * (8 + npc.speed * 0.25);
    }

    skyGroup.position.copy(camera.position);

    rainMat.uniforms.uCam.value.copy(camera.position);
    rainMat.uniforms.uTime.value = elapsed;
}

function applyCameraShake(dt) {
    if (cameraShake <= 0.001) {
        cameraShake = 0;
        return;
    }

    cameraShakeSeed += dt * 43;
    const x = Math.sin(cameraShakeSeed) * cameraShake * 0.9;
    const y = Math.cos(cameraShakeSeed * 1.31) * cameraShake * 0.7;
    camera.position.x += x;
    camera.position.y += y;
    cameraShake = Math.max(0, cameraShake - dt * 2.6);
}

function updateCamera(dt) {
    const wreckCam = gameState.dead && playerWreck && playerWreck.falling;

    if (gameState.dead && deathCamTime > 0 && !wreckCam) {
        deathCamTime -= dt;
        camera.position.lerp(deathCamPos, 1 - Math.exp(-dt * 10));
        camera.up.lerp(WORLD_UP, 0.3).normalize();
        camera.lookAt(deathCamLook);
        applyCameraShake(dt);
        return;
    }

    if (gameState.dead && !wreckCam) return;

    camQuat.slerp(aircraft.quaternion, 1 - Math.exp(-dt * (wreckCam ? 10 : 16)));

    const offset = wreckCam ? 16 : 12.8;
    _tmp.set(0, wreckCam ? 4.4 : 2.9, offset).applyQuaternion(camQuat).add(aircraft.position);
    camera.position.lerp(_tmp, 1 - Math.exp(-dt * (wreckCam ? 7 : 14)));

    _up.set(0, 1, 0).applyQuaternion(camQuat).lerp(WORLD_UP, wreckCam ? 0.25 : 0.55).normalize();
    camera.up.copy(_up);

    _forward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
    _tmp.copy(camera.position).addScaledVector(_forward, 1000);
    camera.lookAt(_tmp);

    const targetFov = wreckCam ? 70 : 66 + clamp(state.speed / MAX_SPEED, 0, 1.25) * 10;
    camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 3);
    camera.updateProjectionMatrix();
    applyCameraShake(dt);

    if (wreckCam) {
        elCloudVeil.style.opacity = '0';
        return;
    }

    if (USE_VOLUMETRIC_CLOUDS) {
        elCloudVeil.style.opacity = '0';
        return;
    }

    /* Inside a mesh cloud there is no volume, so veil the view white. */
    let veil = 0;
    for (const name of ['clear', 'rain', 'fog']) {
        for (const c of cloudSets[name]) {
            if (!c.visible) continue;
            const r = Math.max(1, c.userData.cloudRadius || 1) * c.scale.x;
            const d = camera.position.distanceTo(c.position);
            veil = Math.max(veil, 1 - smoothstep(r * 0.55, r * 1.25, d));
        }
    }
    elCloudVeil.style.opacity = (veil * 0.94).toFixed(3);
}

const elSpeed = document.getElementById('speed');
const elAlt = document.getElementById('alt');
const elThrottle = document.getElementById('throttle');
const elThrPct = document.getElementById('thr-pct');
const elTime = document.getElementById('time');
const elKills = document.getElementById('kills');
const elPoints = document.getElementById('points');
const elHp = document.getElementById('hp');
const elHpBar = document.getElementById('hpbar');

const radarCanvas = document.getElementById('radar-canvas');
const radarCtx = radarCanvas ? radarCanvas.getContext('2d') : null;
const elRadarHdg = document.getElementById('radar-hdg');
const elRadarContacts = document.getElementById('radar-contacts');

const _radarForward = new THREE.Vector3();
const _radarRight = new THREE.Vector3();
const _radarRel = new THREE.Vector3();
let radarSweep = 0;
let radarAccumulator = 0;

/* Radar missile symbology:
   - hostile attack round: filled red-orange diamond;
   - friendly attack round: cyan dart;
   - any interceptor: a ringed dot in the owner's colour.
   Every missile also gets a short tail line showing its travel direction. */
function drawRadarMissile(ctx, x, y, angle, missile) {
    const own = missile.owner === 'player';
    const defensive = !!(missile.spec && missile.spec.defensive);
    const incoming = !own && missile.target === 'player';
    const color = own ? '#7ef0ff' : '#ff8a5a';
    const glow = own ? 'rgba(100, 235, 255, 0.95)' : 'rgba(255, 96, 62, 0.95)';

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);

    ctx.strokeStyle = own ? 'rgba(126, 240, 255, 0.5)' : 'rgba(255, 118, 76, 0.55)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(0, 4);
    ctx.lineTo(0, 13);
    ctx.stroke();

    if (incoming) {
        const pulse = 8.5 + Math.sin(elapsed * 8.5) * 1.4;
        ctx.beginPath();
        ctx.arc(0, 0, pulse, 0, TAU);
        ctx.strokeStyle = 'rgba(255, 105, 70, ' + (0.34 + 0.22 * Math.sin(elapsed * 8.5)) + ')';
        ctx.lineWidth = 1.2;
        ctx.stroke();
    }

    ctx.shadowColor = glow;
    ctx.shadowBlur = 7;
    if (defensive) {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.7;
        ctx.beginPath();
        ctx.arc(0, 0, 4.6, 0, TAU);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(0, 0, 1.5, 0, TAU);
        ctx.fill();
    } else if (own) {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(0, -8);
        ctx.lineTo(5.2, -1);
        ctx.lineTo(2, -1);
        ctx.lineTo(2, 5);
        ctx.lineTo(-2, 5);
        ctx.lineTo(-2, -1);
        ctx.lineTo(-5.2, -1);
        ctx.closePath();
        ctx.fill();
    } else {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(0, -7.5);
        ctx.lineTo(5.8, 0);
        ctx.lineTo(0, 7.5);
        ctx.lineTo(-5.8, 0);
        ctx.closePath();
        ctx.fill();
    }
    ctx.restore();
}

function drawRadar(dt) {
    if (!radarCtx) return;

    radarAccumulator += dt;
    if (radarAccumulator < 0.05) return;

    const step = radarAccumulator;
    radarAccumulator = 0;
    radarSweep = (radarSweep + step * 1.9) % TAU;

    const S = radarCanvas.width;
    const cx = S * 0.5;
    const cy = S * 0.5;
    const R = S * 0.455;
    const ctx = radarCtx;
    let planeContacts = 0;
    let bulletContacts = 0;
    let missileContacts = 0;

    ctx.clearRect(0, 0, S, S);
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, TAU);
    ctx.clip();

    const bg = ctx.createRadialGradient(cx, cy, 4, cx, cy, R);
    bg.addColorStop(0, 'rgba(16, 58, 82, 0.9)');
    bg.addColorStop(1, 'rgba(2, 11, 20, 0.95)');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, S, S);

    ctx.strokeStyle = 'rgba(105, 214, 255, 0.2)';
    ctx.lineWidth = 1;
    for (let i = 1; i <= 4; i++) {
        ctx.beginPath();
        ctx.arc(cx, cy, (R * i) / 4, 0, TAU);
        ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(105, 214, 255, 0.13)';
    ctx.beginPath();
    ctx.moveTo(cx, cy - R);
    ctx.lineTo(cx, cy + R);
    ctx.moveTo(cx - R, cy);
    ctx.lineTo(cx + R, cy);
    ctx.stroke();

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(radarSweep);
    const sweep = ctx.createRadialGradient(0, 0, 0, 0, 0, R);
    sweep.addColorStop(0, 'rgba(90, 225, 255, 0.2)');
    sweep.addColorStop(1, 'rgba(90, 225, 255, 0)');
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, R, -0.4, 0);
    ctx.closePath();
    ctx.fillStyle = sweep;
    ctx.fill();
    ctx.strokeStyle = 'rgba(145, 240, 255, 0.55)';
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -R);
    ctx.stroke();
    ctx.restore();

    _radarForward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
    _radarRight.set(1, 0, 0).applyQuaternion(aircraft.quaternion);
    const heading = Math.atan2(_radarForward.x, -_radarForward.z);
    const rangeScale = R / PLAYER_RADAR_RANGE;

    for (const npc of npcs) {
        if (!npc.alive) continue;
        _radarRel.copy(npc.group.position).sub(aircraft.position);
        if (_radarRel.lengthSq() > PLAYER_RADAR_RANGE * PLAYER_RADAR_RANGE) continue;

        const lx = _radarRel.dot(_radarRight);
        const ly = _radarRel.dot(_radarForward);
        const x = cx + lx * rangeScale;
        const y = cy - ly * rangeScale;
        const npcHeading = Math.atan2(npc.dir.x, -npc.dir.z);
        const relHeading = npcHeading - heading;

        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(relHeading);
        ctx.beginPath();
        ctx.moveTo(0, -6);
        ctx.lineTo(4.6, 5.2);
        ctx.lineTo(0, 2.8);
        ctx.lineTo(-4.6, 5.2);
        ctx.closePath();
        ctx.fillStyle = 'rgba(255, 91, 72, 0.96)';
        ctx.shadowColor = 'rgba(255, 70, 50, 0.9)';
        ctx.shadowBlur = 7;
        ctx.fill();
        ctx.restore();
        planeContacts++;
    }

    for (const pool of [playerBulletPool, npcBulletPool]) {
        const own = pool === playerBulletPool;
        for (const b of pool.bullets) {
            if (!b.active) continue;
            _radarRel.copy(b.pos).sub(aircraft.position);
            if (_radarRel.lengthSq() > PLAYER_RADAR_RANGE * PLAYER_RADAR_RANGE) continue;

            const lx = _radarRel.dot(_radarRight);
            const ly = _radarRel.dot(_radarForward);
            ctx.beginPath();
            ctx.arc(cx + lx * rangeScale, cy - ly * rangeScale, own ? 1.5 : 2, 0, TAU);
            ctx.fillStyle = own ? 'rgba(255, 214, 113, 0.55)' : 'rgba(255, 150, 77, 0.95)';
            ctx.fill();
            bulletContacts++;
        }
    }

    for (const m of missiles) {
        if (!m.active) continue;
        _radarRel.copy(m.pos).sub(aircraft.position);
        if (_radarRel.lengthSq() > PLAYER_RADAR_RANGE * PLAYER_RADAR_RANGE) continue;

        const lx = _radarRel.dot(_radarRight);
        const ly = _radarRel.dot(_radarForward);
        const missileHeading = Math.atan2(m.dir.x, -m.dir.z);
        drawRadarMissile(
            ctx,
            cx + lx * rangeScale,
            cy - ly * rangeScale,
            missileHeading - heading,
            m
        );
        missileContacts++;
    }

    ctx.save();
    ctx.translate(cx, cy);
    ctx.beginPath();
    ctx.moveTo(0, -8);
    ctx.lineTo(5.5, 6.4);
    ctx.lineTo(0, 3.5);
    ctx.lineTo(-5.5, 6.4);
    ctx.closePath();
    ctx.fillStyle = '#7ef0ff';
    ctx.shadowColor = 'rgba(100, 235, 255, 0.95)';
    ctx.shadowBlur = 9;
    ctx.fill();
    ctx.restore();

    ctx.restore();

    ctx.strokeStyle = 'rgba(120, 224, 255, 0.5)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, TAU);
    ctx.stroke();

    const total = planeContacts + bulletContacts + missileContacts;
    elRadarContacts.textContent = total + (total === 1 ? ' CONTACT' : ' CONTACTS');
    const degrees = ((heading * 180) / Math.PI + 360) % 360;
    elRadarHdg.textContent = 'HDG ' + String(Math.round(degrees)).padStart(3, '0');
}

const elHitmarker = document.getElementById('hitmarker');
const elDamageFlash = document.getElementById('damage-flash');
const elExplosionFlash = document.getElementById('explosion-flash');
const elCloudVeil = document.getElementById('cloud-veil');
const elGameOver = document.getElementById('gameover');
const elGoKills = document.getElementById('go-kills');
const elGoScore = document.getElementById('go-score');
const elGoPoints = document.getElementById('go-points');
const elEngineMode = document.getElementById('engine-mode');
const elMissileAlert = document.getElementById('missile-alert');
const restartBtn = document.getElementById('restart');

let hudAcc = 1;

function updateHud(dt) {
    hudAcc += dt;
    if (hudAcc < 0.1) return;
    hudAcc = 0;

    elSpeed.textContent = Math.round(state.speed * 3.6) + ' km/h';
    elEngineMode.textContent = engineProfile.label.toUpperCase();
    elAlt.textContent = Math.round(aircraft.position.y) + ' m';
    elThrottle.style.width = (state.throttle * 100).toFixed(1) + '%';
    elThrPct.textContent = Math.round(state.throttle * 100) + '%';

    refreshHealthHud();
    syncMissileHud();
    const inbound = missiles.some((m) =>
        m.active && m.owner === 'npc' && m.target === 'player');
    if (elMissileAlert) elMissileAlert.hidden = !inbound;
    elKills.textContent = player.kills;
    elPoints.textContent = playerData.points;

    elWx.textContent = WEATHER_LABEL[weatherState.current];

    const hours = timeOfDay * 24;
    const hh = Math.floor(hours);
    const mm = Math.floor((hours - hh) * 60);
    elTime.textContent = String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0');

    if (weatherState.locked) {
        elNext.textContent = 'LOCKED';
    } else {
        const s = Math.max(0, Math.ceil(weatherState.timer));
        elNext.textContent = 'NEXT ' +
            String(Math.floor(s / 60)).padStart(2, '0') + ':' +
            String(s % 60).padStart(2, '0');
    }
}

/* ============================================================
   15. Initialise, main loop and resize
   ============================================================ */
initNpcs();
refreshHealthHud();
updatePilotHud();
runStartedAt = Date.now();
restartBtn.addEventListener('click', () => {
    restartGame();
    restartBtn.blur();
});

window.addEventListener('pagehide', () => {
    flushPlayerSave(true);
});

const clock = new THREE.Clock();

renderer.setAnimationLoop(() => {
    const dt = Math.min(clock.getDelta(), 0.05);
    elapsed += dt;

    updateWeather(dt);
    updateEnvironment(dt);
    updateLightning(dt);

    if (gameState.playing) {
        updateInput(dt);
        updateFlight(dt);
        updateNpcs(dt);
        updateRegen(dt);
        updatePlayerGuns(dt);
        updatePlayerMissileBays(dt);
        updateMissiles(dt);
        updateBulletPool(playerBulletPool, dt, hitTestPlayerBullet);
        updateBulletPool(npcBulletPool, dt, hitTestNpcBullet);
    }

    updatePlayerWreck(dt);
    updateParticles(dt);
    updateFlashes(dt);
    updateDebris(dt);
    updateShockwaves(dt);
    updateWorld(dt);
    updateCamera(dt);
    updateFeedback(dt);
    updateHud(dt);
    drawRadar(dt);

    if (USE_VOLUMETRIC_CLOUDS) {
        volumetricClouds.render(dt);
    } else {
        renderer.render(scene, camera);
    }
});

window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    if (USE_VOLUMETRIC_CLOUDS) volumetricClouds.resize();
});

/* Small hook used by automated visual tests; harmless in normal play. */
window.__flightDebug = {
    state,
    player,
    playerData,
    savePlayerData,
    flushPlayerSave,
    showGameOver,
    getPlayerDataSource,
    getPlayerDataFile,
    aircraft,
    npcs,
    camera,
    renderer,
    scene,
    clouds: cloudSets,
    volumetricClouds,
    cloudAmount,
    get activeCloudTypes() { return activeCloudTypes; },
    lightning: lightningState,
    lightningBolts,
    lightningGlows,
    spawnLightning,
    difficulty,
    mediumDifficulty,
    hardDifficulty,
    extremeDifficulty,
    keys,
    mouse: mouseInput,
    touch: touchInput,
    touchDrag,
    targetSteer,
    gameState,
    playerBulletPool,
    npcBulletPool,
    updateFlight,
    updateRegen,
    updateNpcRadar,
    updateNpcs,
    setTimeOfDay(value) {
        const v = Number(value);
        timeOfDay = Number.isFinite(v) ? ((v % 1) + 1) % 1 : 0;
    },
    get timeOfDay() { return timeOfDay; },
    get npcShotsFired() { return npcShotsFired; },
    engineProfile,
    playerLoadout,
    playerMissileBays,
    missiles,
    playerMissiles,
    missileTuning: {
        playerSpecs: playerMissileBays.map((bay) => bay.spec),
        npcCarrierIndices: NPC_CARRIER_INDICES,
        npcCarrierIndex: NPC_CARRIER_INDEX,
        npcCarrierBays: npcs.filter((npc) => npc.carrier).map((npc) => npc.missileBays.map((bay) => bay.type)),
        defenseSpec: MISSILE_CATALOG['aim-g'],
        catalog: MISSILE_CATALOG,
        speedKmh: AIM_X_SPEC.speedKmh,
        turnRate: AIM_X_SPEC.turnRate,
        npcEvadeTurnRate: NPC_EVADE_TURN_RATE,
        npcEvadeBankFactor: NPC_EVADE_BANK_FACTOR,
        npcEvadeBankMax: NPC_EVADE_BANK_MAX
    },
    firePlayerMissile,
    spawnMissile,
    updateMissiles,
    updatePlayerMissileBays,
    resetPlayerMissileBays,
    isNpcTargetedByPlayerMissile,
    get maxSpeedKmh() { return MAX_SPEED_KMH; },
    get boostSpeedKmh() { return BOOST_SPEED_KMH; },
    get pointerLocked() { return pointerLocked; },
    get touchDevice() { return isTouchDevice; },
    get playing() { return gameState.playing; },
    get playerWreck() { return playerWreck; },
    get hp() { return player.hp; },
    get regenAccumulator() { return regenMinuteAccumulator; },
    get kills() { return player.kills; },
    get speedKmh() { return state.speed * 3.6; },
    get heading() {
        _forward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
        return headingFromForward(_forward);
    },
    get bank() {
        _right.set(1, 0, 0).applyQuaternion(aircraft.quaternion);
        return Math.atan2(-_right.y, Math.hypot(_right.x, _right.z));
    },
    get pitchAngle() {
        _forward.set(0, 0, -1).applyQuaternion(aircraft.quaternion);
        return Math.asin(clamp(_forward.y, -1, 1));
    },
    get targetError() {
        return normalizeAngle(targetSteer.heading - this.heading);
    },
    damagePlayer,
    damageNpc,
    restartGame
};
