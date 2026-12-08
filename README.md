# Endless Flight — Combat Patrol

A small, browser-based combat flight simulator built with Three.js. It runs directly from a
static directory with no build step, package installation, or backend.

You fly a detailed gray fighter over an endless ocean, hunt three randomized NPC fighters (four on
Extreme), and manage
speed, altitude, and health while weather and daylight change around you.

## Features

- **Endless world** — procedural ocean, sky, clouds, and day/night cycle.
- **Weather-aware volumetric clouds** — a depth-aware, ray-marched Perlin–Worley cloud
  volume integrated with weather and daylight:
  - a continuous, overlapping altitude population: stratus/cumulus low, altocumulus/
    altostratus mid, cirrostratus/cirrus high, plus cumulonimbus/nimbostratus towers in rain
  - clear: scattered cumulus with blue sky between the clouds
  - rain: a denser, darker storm deck
  - fog: low stratus and reduced visibility
  - clouds around and below the 1200 m birth altitude, with reachable high cloud up to 13 km
  - natural accumulation of density/white-out when the aircraft enters a cloud
  - a continuous procedural field around the aircraft (no fixed cloud box)
  - a full-resolution scene target, with the cloud pass composited directly over it; visual
    quality is prioritized over integrated-GPU performance
- **Rain lightning (scenery only)** — random intra-cloud glow, branching cloud-to-ground
  strikes, and occasional upward strikes. The visible form depends on camera altitude:
  cloud glow when above the layer, branching bolts from below/inside, and a brief screen flash;
  lightning never damages the aircraft.
- **Flight model** — speeds in km/h with gravity-assisted dives and a stall regime:
  - start: 500 km/h at 1200 m, among the cloud deck
  - player range: 0–1000 km/h; throttle maps directly to target speed
  - hold **M** to boost to and maintain 3000 km/h; releasing M decays back toward the
    throttle target
  - NPC range: 200–300 km/h, starting at 500 km/h
  - below 250 km/h the J-20A-based lift model loses wing support: the nose drops,
    control authority falls, and the aircraft sinks under gravity until airspeed
    recovers above the stall speed
- **Target-direction steering** — move the cursor to choose a heading/pitch; the aircraft
  banks and turns toward it, then levels out and flies straight. Center the cursor for level
  flight.
- **Combat** — two internal machine guns, infinite ammunition, 1,000 m/s bullets,
  30 damage per hit. The barrel/bay hardware is not drawn as separate props; only the
  muzzle flash, tracers and fired missiles are visible.
- **Detailed fighter model** — the player and every NPC use the supplied `plane.glb`
  (a 1.4M-triangle J-20-style airframe with 4K textures). It is loaded once, then cloned
  for all aircraft, and a loading overlay stays up until the model is ready. The model is
  normalized to an 8.4 m length; the outer group is controlled by the flight model and an
  inner group keeps the nose aligned with -Z. All aircraft keep the GLB's original gray
  paint and 4K texture; NPC identity now comes from radar contacts, health bars and HUD
  labels rather than a body tint. Gun barrels,
  missile pylons and bay hardware are intentionally not rendered as separate meshes — only
  projectiles appear when fired.
- **Modular player aircraft** — the Low engine tops out at 1,000 km/h (3,000 boost); the
  High engine tops out at 1,750 km/h (5,000 boost) and accelerates harder. The internal
  missile bay set holds up to eight independently reloading rounds; every bay reloads in
  10 game minutes. The catalog offers six rounds with deliberately different
  trade-offs:
  - **AIM-Σ** — 750 damage, 1,250 km/h boost, 800 km/h/s acceleration, 1.95 rad/s turn,
    15 game-minute motor, 250 km/h/s glide, 6 m fuse. Every cumulative
    45° of guidance removes 1 game minute of motor; after motor dry it bleeds 250 km/h/s, or
    25 km/h/s while vertical speed is over 25 km/h.
  - **AIM-ΣX** — 300 damage, 5,500 km/h boost, 1,000 km/h/s acceleration, 0.6 s per 45° at
    full rate (1.309 rad/s), 250 m authored turn radius, 50 g lateral, 10 game-minute motor,
    300 km/h/s glide, 4 m fuse.
  - **AIM-ΣH "Hammer"** — 900 damage, 2,300 km/h boost, 620 km/h/s acceleration, 0.95 rad/s
    turn, 18 game-minute motor, 200 km/h/s glide, 9 m fuse,
    1.5 game-minute cost per 45° and a 540° turn budget. It hits hard but is sluggish and
    punishes a missed first pass.
  - **AIM-ΣL "Kite"** — 480 damage, 1,650 km/h boost, 380 km/h/s acceleration, 1.15 rad/s
    turn, 26 game-minute motor, 140 km/h/s glide, 8 m fuse,
    0.6 game-minute cost per 45° and a 1,950° turn budget. It can chase for a long time but
    cannot quickly finish a healthy target.
  - **AIM-ΣD "Duelist"** — 420 damage, 3,100 km/h boost, 1,400 km/h/s acceleration, 3.2 rad/s
    turn (0.25 s per 45°), only a 6 game-minute motor, 420 km/h/s glide,
    3.2 m fuse, 1.25 game-minute cost per 45° and a 216° turn budget. It is a close-range
    snap-shot round with almost no margin after a miss.
  - **AIM-ΣG "Guardian"** — a hard-kill anti-missile interceptor, not an aircraft killer.
    0 aircraft damage; 4,800 km/h boost, 2,200 km/h/s acceleration, 4.6 rad/s turn
    (0.17 s per 45°), 8 game-minute motor, 5 m fuse and a 360° turn budget. It only
    launches when an enemy missile is already locked onto its launcher, and its target is
    the nearest such incoming missile. A hit destroys that missile; it never damages an
    aircraft, so it cannot substitute for an attack round.

  All six rounds share the same **10-game-minute bay reload**.

  Keys 1–8 launch the loaded round from that bay; empty bays report EMPTY. A defensive bay
  reports `NO INCOMING` and keeps its round when no missile is locked onto the player. Settings
  chooses the engine and gives **each of the eight bays its own type selector**, so one bay can
  carry AIM-Σ while another carries AIM-ΣH or AIM-ΣG. Every loaded bay shows its own mounted
  model in Settings and in the flight HUD (for example `1 AIM-Σ READY`, `2 AIM-ΣH READY`, or
  `1 AIM-ΣG 10:00` while reloading). The catalog is a preview only: it lists all six rounds,
  renders the chosen one as a live Three.js model and shows flight time, damage, speed,
  acceleration, glide, turn, 45°-turn, radius, lateral-load, turn-cost, budget and hit-radius
  data. Selecting a catalog row does not auto-load or change any bay. Guidance, motor and bay
  reload are omitted because every round shares them; bay load also stays omitted.
  **NPC carriers:** Hard gives one NPC two bays; Extreme gives two NPCs two bays each. Each
  carrier draws two distinct types from the full six-round catalog at spawn (so a carrier can
  draw AIM-ΣG), and each bay reloads independently in 10 game minutes. NPC defensive bays fire
  at the nearest player missile locked onto that NPC; NPC attack bays fire only after their
  1.5 km radar detects the player. All other NPCs remain gun-only.
- **NPC duel fighters** — three randomly spawned fighters (four on Extreme) painted in the
  same original gray airframe paint as the player, 1,000 HP, one gun, 25 damage per hit,
  and a maximum of two shots per second (four
  per second on Extreme, where their ceiling is 700 km/h). They cycle between attack,
  break, orbit, and re-engage instead of simply chasing or fleeing. After the playability pass
  their agility was raised again: turn rates .70–1.15, bank up to .45 rad and speed response
  .60, so they are challenging without snapping direction. They fight in a 400–850 m standoff
  band, break early instead of flying through the player, and never teleport.
  Chase state also requires the NPC ahead and not perpendicular to the player's heading;
  same-direction and opposite-direction passes both count, a pure sideways cross does not.
  Inside 750 m a chased NPC uses a wide 3-D jink of roughly 45–70° (about 57° lateral plus
  10–14° vertical); beyond 750 m it is free to manoeuvre normally instead of being pinned to
  the player's heading. A soft distance floor prevents close head-on overruns. When a player
  missile locks an NPC, its evasion exceeds the Extreme profile: 4.2 rad/s turn, 1.75 bank
  factor (1.25 rad cap), a 3-D lateral/vertical jink, and a variable 64–100% of its speed
  ceiling instead of holding one speed. AIM-Σ itself is 1,250 km/h with a 1.95 rad/s turn
  rate (half speed and 25% less agile than before).
- **Health regeneration** — player and living NPCs recover health in discrete game-minute
  ticks: +5 HP each. (Extreme NPCs also use the player's +5 rate; Easy, Medium and Hard NPCs
  use +1.) Extreme raises the player's full HP to 1200.
- **Crash sequences** — a shot-down aircraft falls with an uncontrolled twist, trailing fire
  and smoke while shedding debris. Ground impact triggers a shockwave, debris burst, screen
  flash and camera shake before the restart screen appears.
- **Plane radar** — a heading-up 4 km scope in the lower-left shows enemy aircraft as red
  triangles and bullets as amber dots, with range rings, a sweep and a contact count. NPC
  fighters have a 1.5 km radar and only fire when the player is detected.
- **HUD and feedback** — speed, altitude, throttle, HP, kills, points, weather, time, hit
  markers, damage vignette, health bars, and a restart screen.
- **Local pilot record** — every credited kill adds points to the player's local record:
  Easy +1, Medium +2, Hard +3, Extreme +4. Total points and the current run score appear in
  the HUD, the game-over card shows run/total points, and the settings page has a **Pilot
  Record** card with totals, per-difficulty kills, recent runs, the data-file path, a JSON
  download and a reload control. The record lives in `data/player-data.json` (settings and
  missile loadout included); the browser keeps a localStorage cache and keeps playing if the
  local API is unavailable.
- **Flight settings** — a gear button in the top-right opens a separate settings page. The
  cloud-population slider runs from 0–100% (plus No clouds/Sparse/Light/Balanced/Full presets),
  persists in `localStorage`, and is applied on the next flight load. At 0% the volumetric
  field and rain lightning are disabled; density, coverage and active cloud-type count scale
  with the value. The same page has a neutral two-panel **Threat profile**: Easy is the
  readable duel AI; Medium is close to Hard with slower turns and gentler evasions; Hard is
  more aggressive than Medium but below Extreme (faster turns, wider evasions, no readability
  leash); Extreme adds a fourth fighter, 700 km/h ceiling, four shots per second and +5 NPC
  regen, and raises the player to 1200 HP. Only Easy uses the `chased`/close-jink state.
  Flight, radar and weather settings are unaffected.
- **Desktop and touch controls** — keyboard fallback plus touch joystick, throttle buttons,
  fire button, and one-finger canvas steering.

## Quick start

Requirements:

- A modern browser with WebGL 2 (Chrome, Edge, Firefox, or Safari).
- Node.js available on `PATH` for the included static server.
- Internet access on first load: Three.js 0.161.0 is loaded from unpkg via the import map in
  `index.html`.

```powershell
cd D:\Programing_materials\HTML\Pilot
node static-server.js
```

Open <http://127.0.0.1:8123/>.

The first load creates `data/player-data.json`. That file is the pilot record; copy it (and the
previous `player-data.json.bak`) to back it up. `data/` is gitignored because it is personal data.

Use a different port:

```powershell
node static-server.js . 8080
```

Serve another directory:

```powershell
node static-server.js "D:\path\to\folder" 8123
```

No `npm install` is required. Do not open `index.html` with `file://`; use the local server so
the ES modules and import map load correctly.

## Controls

### Desktop

| Input | Action |
| --- | --- |
| Move mouse | Choose flight direction; center = level |
| Space (hold) | Fire both machine guns |
| M (hold) | Boost to and hold 3000 km/h |
| W / S | Increase / decrease throttle |
| Arrow keys | Fallback pitch and roll |
| A / D | Fallback roll |
| Q / E | Fallback yaw |
| Shift / Ctrl | Fallback throttle up / down |
| 1 / 2 / 3 / 4 / 5 / 6 / 7 / 8 | Launch missile from that loaded bay (AIM-ΣG launches only at an incoming missile) |
| Z / X / C | Weather: clear / rain / fog |
| V | Auto weather cycle |
| R | Restart after mission failure |

The cursor stays visible; there is no click-to-capture or pointer-lock step.

### Touch

- Drag the left joystick to steer.
- Drag one finger on the sky to steer as well.
- Hold **FIRE** to shoot.
- Hold **THR ▲** / **THR ▼** to change throttle.

## Radar

The lower-left radar is player-centered and heading-up. The four rings are 1 km apart
(1/2/3/4 km). Red triangles are NPC aircraft; amber dots are bullets. Missiles use
dedicated symbols so they are readable at a glance: hostile missiles are filled red
diamonds, friendly missiles are cyan darts, and any interceptor is a ringed dot in its
owner's colour. Missiles get a short tail line for travel direction, and an incoming
hostile missile pulses. The sweep and `HDG`/`CONTACTS` readouts make it useful for finding
a fight. NPC aircraft have their own 1.5 km detection radius; a player outside that radius
is not fired on.

## Project layout

```text
Pilot/
├─ index.html          HUD, overlays, import map, settings button
├─ settings.html       cloud, threat, engine, missile catalog and bay settings page
├─ style.css           HUD, settings button, touch controls, responsive layout
├─ main.js             scene, flight model, weather, clouds, AI, combat, missiles, radar
├─ player-data.js      local JSON schema, scoring and browser store
├─ missile-data.js     shared missile catalog and envelope metrics
├─ plane.glb           detailed player/NPC airframe (loaded at start-up)
├─ static-server.js    zero-dependency local server with the player-data API
├─ data/               player-data.json created on first load (gitignored)
├─ README.md
└─ LICENSE
```

## Flight settings

Use the gear button in the top-right of the flight view (or open `/settings.html`) to choose the
cloud population. The setting is stored under `pilot.cloudAmount` in browser localStorage and is
read when the game loads.

The same page's **Threat profile** stores `pilot.difficulty` (`easy`, `medium`, `hard`, or
`extreme`; legacy `simple` migrates to easy). Easy is the current balanced duel AI. Medium is
close to Hard with slower turns and gentler evasions, and Hard is the aggressive profile between
Medium and Extreme — faster reversals and shorter states, with no forward-view/standoff
readability constraints. Extreme adds a fourth fighter, a 700 km/h ceiling, four shots per
second, two two-bay missile carriers with random distinct types (Hard has one), +5 NPC
regeneration per game minute, and 1200 player HP; only Easy uses the `chased`/close-jink state. The profile is read on the next flight load; if the flight page is
restored from the browser's back/forward cache after a settings change, it detects the mismatch
and reloads so the new HP/difficulty takes effect.

The **Aircraft Modules** card stores a versioned `pilot.loadout` object:
`{ version: 2, engine: 'low' | 'high', missileType: null | 'aim-x' | 'aim-sx' | 'aim-h' | 'aim-l' | 'aim-d' | 'aim-g', bays: [null | 'aim-x' | 'aim-sx' | 'aim-h' | 'aim-l' | 'aim-d' | 'aim-g', ...] }`.
`missileType` is only the current catalog preview; the eight `bays` entries are the authoritative
mounted types, so a mixed loadout such as `['aim-x', 'aim-sx', 'aim-h', 'aim-d', 'aim-l', 'aim-g', null, null]` is valid. Version 1
objects (`missileType` plus four booleans) are migrated automatically: every `true` bay inherits the
old mount type, the four new bays start empty, and every `false` bay becomes empty. The engine
changes top speed, boost ceiling and acceleration at the next flight load; all bays reload in 10
game minutes, each using its own missile motor/flight envelope, and the HUD shows each bay's own
type and state. Settings presents eight per-bay type selectors (EMPTY plus all six catalog rounds);
Equip all copies the current catalog preview into all eight slots, and Clear all empties them. The
**Missile Catalog** is independent of bay loadout and only previews a round as a live Three.js
model. The readout shows flight time, damage, boost speed/acceleration, glide
deceleration, turn rate, 45° turn time/radius, lateral load, turn-time cost, turn budget and hit
radius; bay load, guidance, motor and reload are deliberately omitted because they are shared
by every missile. An absent or malformed object falls back to Low, no preview, eight empty bays. The setting
never changes radar range, weather, HP or the normal flight camera.

### Pilot record

Points are awarded only for credited player kills (an NPC that crashes on its own earns
nothing): Easy +1, Medium +2, Hard +3, Extreme +4. Each flight appends a run
`{ at, difficulty, kills, points, durationSec }`; the 200 most recent runs are kept. Totals
live in `points`, `totalKills` and `killsByDifficulty`.

`node static-server.js` exposes `GET/POST /api/player-data`. Writes go to a temporary file,
the previous JSON is copied to `player-data.json.bak`, then the temporary file is renamed
over the target. A corrupt file is preserved as `player-data.json.corrupt-<timestamp>` and
a fresh record is created. The raw `/data/` path is not served; only the API returns it.
The settings card can download the current JSON or reload it from disk. If the API is not
reachable (for example the page is opened without the local server), the game uses the
localStorage cache and shows `LOCAL CACHE` on the settings page.

- **No clouds (0%)**: cloud rendering is empty and rain lightning is disabled.
- **Sparse/Light/Balanced/Full**: progressively raises cloud coverage/density and the number of
  active cloud types. The current build uses one to four types depending on the value.
- The setting never changes flight physics, radar ranges, weapons, HP or controls.

## Runtime notes

- `main.js` is an ES module and imports Three.js through the import map in `index.html`.
- `plane.glb` is fetched once with `GLTFLoader` before the first flight frame. The loading
  overlay hides when the template is ready; if the model cannot be fetched, the game falls
  back to the procedural low-poly aircraft. The asset is about 81 MB (4K textures, high
  triangle count), so the first load takes a few seconds on a local server and should be
  served with HTTP caching.
- Clouds are a depth-aware procedural raymarch: the scene is rendered to a color/depth target,
  the cloud pass reads that color/depth and writes the final sRGB image directly. Cloud types
  are data-driven descriptors with `hMin`/`hMax` and overlapping ranges (low/mid/high); weather
  blends their weights rather than switching hard layers. The birth clear pocket and exact
  empty regions are skipped. Clear, rain and fog weather drive the cloud mix; entering a dense
  cloud produces a white-out while the HUD stays readable. Lightning is a pooled line/glow
  effect in rain and has no collision or damage path.
- The flat ocean uses a diffuse Lambert surface with no repeating grid texture, so a low sun
  cannot smear grazing-angle highlights into horizontal bands. A faint emissive tint keeps the
  horizon readable after sunset.
- After dark, clouds are nearly black and occlude the star field. Their ambient/scatter terms
  fade with daylight. Aircraft exterior lighting has been removed entirely, including nav lights,
  the landing spotlight and the cloud-shader forward light cone; only scene daylight illuminates
  the cloudscape.
- The cloud march spends its 64 samples non-uniformly: 16 samples cover the first 1.3 km and
  the remaining 48 cover the rest of the slab. Low-altitude cloud bases therefore get enough
  depth samples without increasing the total step count.
- The settings page is a separate document; all values are stored locally and mirrored into
  `data/player-data.json` by the loopback API. There is no account system or remote backend.
  The Three.js live preview and the game load their modules through the CDN import map.
- Netlify (or any static host) cannot run `static-server.js`; the deployed site therefore has
  no player-data API. Use the local server for record-keeping, and keep the Netlify deployment
  as a demo or take it down.
- The game is tuned for a 16:9 desktop viewport and also supports phone-sized touch layouts.
- The static server binds to `127.0.0.1`; it is intended for local development and play.
- To use the game offline, download Three.js 0.161.0 and update the import map to your local
  copy.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

Copyright 2026 The Endless Flight Authors.
