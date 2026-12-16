"use strict";
/* =====================================================================
 * POWDERWORKS — a density-based falling-sand simulation
 * Inspired by Sandspiel and Powder Game 2.
 *
 * Core model:
 *  - Every cell has an element id, a temperature (°C), a life counter
 *    and an aux byte (per-element scratch data).
 *  - Movement is density-driven: anything can displace anything less
 *    dense beneath it (or above it, for buoyant gases/liquids).
 *  - Heat: conduction between neighbours (weighted by conductivity),
 *    radiative loss toward ambient, and per-element phase transitions
 *    (melt / freeze / boil / condense) plus ignition temperatures.
 * ===================================================================== */

/* ---------------------------------------------------------------------
 * Grid + state
 *
 * Two independently-sized worlds live side by side: a small "Testing"
 * grid (the original sandbox) and a much larger "World" grid loaded from
 * a preset. Only one is ever active — W/H/N and the six per-cell arrays
 * below are `let` bindings that get reassigned wholesale by activate()
 * when switching modes. Both worlds' data stay allocated in memory the
 * whole time, so flipping back and forth doesn't lose anything.
 * ------------------------------------------------------------------- */
const TESTING_W = 220, TESTING_H = 150;
const WORLD_W = 440, WORLD_H = 300;
const DEFAULT_AMBIENT = 10;    // background temperature everything drifts toward, °C — cool, not cold

// How fast air alone drifts back toward AMBIENT each frame (only air does
// this — see conductHeat()). Expressed as a multiplier on the base rate so
// it can be tuned later without touching the formula that uses it.
const AMBIENT_DRIFT_MULTIPLIER = 1;
const AMBIENT_DRIFT_RATE = 0.02 * AMBIENT_DRIFT_MULTIPLIER;

const MAX_SLOTS = 4; // 4 species per cell, fractions stored as 0..255 (sum = 255 for matter, 0 for VACUUM)

let W, H, N, AMBIENT;
let cells;                 // dominant element ID per cell (fast lookup for physics/heat/elec)
let compId, compFrac;      // Uint8Array(N * 4) — species IDs and parts-per-255
let baseR, baseG, baseB;   // Uint8Array(N) — cached weighted RGB, updated only when composition changes
let temp, life, aux, stamp, noise, volt, curr;

function makeWorldState(w, h, ambient) {
  const n = w * h;
  const state = {
    W: w, H: h, N: n, ambient,
    cells: new Uint8Array(n),
    compId: new Uint8Array(n * MAX_SLOTS),
    compFrac: new Uint8Array(n * MAX_SLOTS),
    baseR: new Uint8Array(n),
    baseG: new Uint8Array(n),
    baseB: new Uint8Array(n),
    temp: new Float32Array(n).fill(ambient),
    life: new Int16Array(n),
    aux: new Uint8Array(n),
    stamp: new Uint32Array(n),
    noise: new Uint8Array(n),
    volt: new Float32Array(n),
    curr: new Float32Array(n),
  };
  for (let i = 0; i < n; i++) state.noise[i] = (Math.random() * 256) | 0;
  return state;
}

function activate(state) {
  cells = state.cells;
  compId = state.compId; compFrac = state.compFrac;
  baseR = state.baseR; baseG = state.baseG; baseB = state.baseB;
  temp = state.temp; life = state.life;
  aux = state.aux; stamp = state.stamp; noise = state.noise;
  volt = state.volt; curr = state.curr;
  W = state.W; H = state.H; N = state.N; AMBIENT = state.ambient;
  reallocRenderBuffers();
  fitCanvas();
}


let testingState = makeWorldState(TESTING_W, TESTING_H, DEFAULT_AMBIENT);
let worldState = null;   // allocated on first entry to World mode
let currentMode = "testing";

let frame = 0;
let paused = false;
let heatView = false;
let elecView = false;

const rand = Math.random;
const idx = (x, y) => y * W + x;

/* ---------------------------------------------------------------------
 * Element registry
 * ------------------------------------------------------------------- */
/* States:
 *  powder    – granular solid, falls and piles
 *  liquid    – falls, spreads, sorted by density
 *  gas       – rises through air/liquids, sorted by density
 *  solid     – rigid chunk, falls straight down (no piling slide)
 *  structure – ignores gravity entirely (wood, wall, ice, metal...)
 *  energy    – fire, embers
 */
const ELEMENTS = [];
const E = {};   // name -> id

function def(name, props) {
  const id = ELEMENTS.length;
  E[name] = id;
  ELEMENTS.push(Object.assign({
    id, name,
    label: name[0] + name.slice(1).toLowerCase().replace(/_/g, " "),
    state: "structure",
    density: 1000,      // kg/m³-ish; air is 1.2
    cond: 0.10,         // 0..1 thermal conductivity
    heatLoss: 0,        // drift toward ambient — only air has this; matter
                        // cools solely through conduction/convection at its surface
    colors: ["#ff00ff"],
    shimmer: false,     // re-roll shade every frame (fluids, fire)
    cat: null,          // palette tab
    hidden: false,      // must be discovered via the inspect tool
    desc: "",
    // thermal behaviour (all optional):
    // melt:{t,to} freeze:{t,to} boil:{t,to} condense:{t,to}
    // ign: ignition °C   fuel: burn duration   burnAsh: leaves ash
    // explosive: blast radius
  }, props));
}

def("EMPTY", {
  state: "gas", density: 1.2, cond: 0.006, heatLoss: 0.01,
  colors: ["#000000"], desc: "Air. Not as empty as it looks — it carries heat.",
});
def("WALL", {
  cat: "Solids", density: 1e9, cond: 0.0, heatLoss: 0,
  colors: ["#5a5a63", "#54545d", "#60606a"],
  desc: "Indestructible barrier. Perfectly insulating, immune to acid and heat.",
});

/* ---- powders ---- */
def("SAND", {
  cat: "Powders", state: "powder", density: 1600, cond: 0.15,
  colors: ["#e3c078", "#d4b26c", "#c9a55f", "#eccb85"],
  melt: { t: 1500, to: "MOLTEN_GLASS" },
  pyro: [{ t: 700, tMax: 1300, to: "SANDSTONE", p: 0.0008 }],
  react: [
    { with: ["WATER"], p: 0.0004, to: "MUD", otherTo: null },
    { with: ["COAL", "CHARCOAL", "GRAPHITE"], tMin: 650, p: 0.5, to: "SILICON", otherTo: null },
  ],
  desc: "Classic granular quartz. Melts into glass at extreme heat.",
  hint: "old furnace-masters claimed quartz hides more than glass when pressed against burnt black carbon and pushed with enough fury",
});
def("SALT", {
  cat: "Powders", state: "powder", density: 1200, cond: 0.12,
  colors: ["#f2f2f0", "#e8e8e4", "#dcdcd8"],
  desc: "Dissolves in water to make salt water, which freezes far below 0 °C.",
  hint: "folklore says it keeps more than flavour locked away — fierce heat holds one key, and a corrosive liquid holds the other",
});
def("GUNPOWDER", {
  cat: "Powders", state: "powder", density: 900, cond: 0.10,
  colors: ["#3a3a3a", "#464646", "#2e2e2e"],
  ign: 220, autoIgn: 220, fuel: 8, explosive: 15,
  desc: "Detonates violently when heated past 220 °C. Keep away from fire. Or don't.",
});
def("COAL", {
  cat: "Powders", state: "powder", density: 1350, cond: 0.08,
  colors: ["#1e1e22", "#26262b", "#17171a"],
  ign: 450, autoIgn: 700, fuel: 260, burnAsh: true,
  desc: "Dense fuel. Hard to light, but burns long and hot.",
  hint: "under enough sudden fury, carbon has been known to dream of finer arrangements",
});
def("SULFUR", {
  cat: "Powders", state: "powder", density: 2070, cond: 0.04, hidden: true,
  colors: ["#e8d23a", "#d9c02f", "#f0dd52"],
  ign: 232, autoIgn: 250, fuel: 20, emitOnBurn: "SULFUR_DIOXIDE",
  flame: ["#4a7bf0", "#3a66e0", "#6b93f7", "#2d54c8"],
  desc: "Real melting point 115 °C, density 2070 kg/m³. A poor conductor. Burns readily with a blue flame around 232 °C, just like the real thing.",
  obtain: "Dissolve stone with acid — every so often the residue left behind is sulfur instead of nothing.",
});
def("SEED", {
  cat: "Life", state: "powder", density: 600, cond: 0.08,
  colors: ["#a8c256", "#96b048", "#b7cf6a"],
  ign: 200, autoIgn: 480, fuel: 12,
  desc: "Floats on water. Sprouts into a plant when it finds moisture.",
});
def("SNOW", {
  cat: "Powders", state: "powder", density: 250, cond: 0.06,
  colors: ["#f4f8ff", "#e9f0fb", "#ffffff"],
  melt: { t: 0, to: "WATER" },
  react: [{ with: ["WATER"], p: 0.01, to: "SLUSH" }],
  desc: "Fluffy frozen water. Melts at 0 °C.",
});
def("ASH", {
  cat: "Powders", state: "powder", density: 500, cond: 0.06, hidden: true,
  colors: ["#8f8b85", "#9c9892", "#827e78"],
  react: [{ with: ["WATER"], p: 0.0015, to: null, otherTo: "LYE" }],
  desc: "What's left after a fire. Light enough to float on water.",
  hint: "washerwomen soaked it and smelters roasted it — both came away with more than ash",
  obtain: "Burn wood, plant or coal to completion — a fraction of the burnt fuel turns to ash.",
});
def("SUGAR", {
  cat: "Powders", state: "powder", density: 1587, cond: 0.09, hidden: true,
  ign: 210, autoIgn: 460, fuel: 15, burnAsh: true,
  colors: ["#f5f0e0", "#eae4d0", "#fffaf0"],
  react: [
    { with: ["WATER"], p: 0.01, to: null, otherTo: "NECTAR" },
    { with: ["FUNGUS"], p: 0.02, to: "ETHANOL" },
  ],
  desc: "Sucrose crystal, real density 1587 kg/m³. Caramelises and chars rather than melting cleanly. Redissolves readily in water, and ferments just as readily as the syrup it came from.",
  obtain: "Let nectar stand exposed to open air — slow evaporation leaves the sugar behind, the way syrup crystallises in an open jar.",
});
def("RUST", {
  cat: "Powders", state: "powder", density: 2500, cond: 0.10, hidden: true,
  colors: ["#a35a32", "#8f4c28", "#b3663c"],
  desc: "Oxidised metal. Water and metal together, given time.",
  hint: "old miners swore a colour hides in spent iron, waiting on enough heat",
  obtain: "Leave iron touching water (slow) or salt water (faster). Copper and tungsten don't rust.",
});
def("PHOSPHORUS", {
  cat: "Powders", state: "solid", density: 1823, cond: 0.05, hidden: true,
  colors: ["#e8e4c8", "#dcd7b5", "#f2eed6"],
  ign: 30, autoIgn: 30, fuel: 8,
  flame: ["#fffbe0", "#fff3b0", "#ffffff", "#ffeea0"],
  desc: "Real melting point is 44.1 °C, but you'll never see it — this catches fire around 30 °C, barely above room temperature, which is why real white phosphorus is stored underwater. Density 1823 kg/m³.",
  obtain: "Roast ash past ~700 °C — every so often it yields phosphorus instead of lead or potassium.",
});

/* ---- liquids ---- */
def("WATER", {
  cat: "Liquids", state: "liquid", density: 1000, cond: 0.25, flow: 0.95, shimmer: true,
  colors: ["#2f6fd0", "#3878da", "#2a66c4"],
  freeze: { t: 0, to: "ICE" }, boil: { t: 100, to: "STEAM" },
  desc: "Freezes at 0 °C, boils at 100 °C, quenches lava into obsidian, dissolves salt.",
});
def("SALTWATER", {
  cat: "Liquids", state: "liquid", density: 1025, cond: 0.25, flow: 0.95, shimmer: true, hidden: true,
  colors: ["#2f86b8", "#3a92c2", "#2a7aab"],
  freeze: { t: -21, to: "ICE" }, boil: { t: 102, to: "STEAM" },
  react: [
    { with: ["EMPTY"], p: 0.000006, to: "SALT", otherTo: null },
    { with: ["EMPTY"], p: 0.0000005, to: "MAGNESIUM", otherTo: null },
    { with: ["EMPTY"], p: 0.0000005, to: "BORON", otherTo: null },
    { with: ["EMPTY"], p: 0.0000005, to: "LITHIUM", otherTo: null },
  ],
  desc: "Brine. Freezes at −21 °C. Boiling it leaves the salt behind. Rusts metal quickly.",
  hint: "brine hides more than salt if you wait long enough — something lighter than sodium, something that quiets what's radioactive, and something so common the whole ocean is full of it",
  obtain: "Bring salt and water into contact — either dissolves into the other.",
});
def("LIQUID_NITROGEN", {
  cat: "Liquids", state: "liquid", density: 807, cond: 0.025, flow: 0.75, shimmer: true,
  defaultTemp: -196, label: "Liquid nitrogen",
  colors: ["#dff6ff", "#c8ecfa", "#eafcff", "#b9e4f5"],
  boil: { t: -180, to: "NITROGEN_GAS" },
  react: [
    { with: ["EMPTY"], p: 0.0004, otherTo: "ARGON" },
    { with: ["EMPTY"], p: 0.00001, otherTo: "NEON" },
  ],
  desc: "Cryogenic coolant at −196 °C. Lighter than water, so it floats and freezes whatever's beneath it. A poor conductor of its own cold — a sealed pool only boils at its exposed boundary, keeping a liquid core for a while. Flash-boils on contact with anything warmer; snuffs out fire cold.",
  hint: "cold enough, they say, to make other airs run liquid",
});
def("OIL", {
  cat: "Liquids", state: "liquid", density: 870, cond: 0.14, flow: 0.55, shimmer: true,
  colors: ["#6b5a1e", "#7a6825", "#5c4d18"],
  ign: 320, autoIgn: 520, fuel: 60,
  pyro: [
    { t: 150, tMax: 290, to: "GASOLINE", p: 0.004 },
    { t: 350, to: "TAR", p: 0.008 },
  ],
  desc: "Floats on water. Very flammable — a single spark sets a whole slick alight.",
  hint: "refiners mutter that it is really several liquids pretending to be one, teased apart by flameless warmth — and that something corrosive can shock it into a far more volatile mood",
});
def("ACID", {
  cat: "Liquids", state: "liquid", density: 1210, cond: 0.30, flow: 0.8, shimmer: true, hidden: true,
  colors: ["#8fe83a", "#7ed42f", "#a0f24b"],
  react: [{ with: ["LYE"], p: 0.02, to: "SALTWATER", otherTo: "SALTWATER", heat: 60 }],
  desc: "Corrodes almost everything it touches. Glass and walls resist it — and a strong enough base neutralises it outright, the two cancelling into warm salt water.",
  obtain: "Dissolve sulfur dioxide into water — acid rain, bottled. Lava pools outgas the SO₂ if you have no sulfur to burn.",
});
def("LAVA", {
  cat: "Molten", state: "liquid", density: 2700, cond: 0.20, flow: 0.2, shimmer: true, hidden: true,
  defaultTemp: 1600,
  colors: ["#f2622a", "#e8501f", "#ff8a2a", "#d94415"],
  melt: { t: 7000, to: "DENSE_LAVA" },
  freeze: { t: 1000, to: "BASALT" },
  react: [
    { with: ["STEAM"], p: 0.008, to: "PUMICE", otherTo: null },
    { with: ["EMPTY"], p: 0.00012, otherTo: "SULFUR_DIOXIDE" },   // volcanic outgassing
  ],
  desc: "Molten rock at ~1600 °C. Ignites, melts and boils whatever it meets — and like every real volcano, its surface slowly outgasses sulfur dioxide.",
  obtain: "Melt stone past ~950 °C — or visit the Volcanic World and inspect what is already flowing there.",
});
def("DENSE_LAVA", {
  cat: "Molten", state: "liquid", density: 3600, cond: 0.22, flow: 0.15, shimmer: true, hidden: true,
  defaultTemp: 6000,
  colors: ["#661503", "#3D0B01", "#94230A"],
  freeze: { t: 2000, to: "BEDROCK" },
  react: [
    { with: ["EMPTY"], p: 0.00032, otherTo: "SULFUR_DIOXIDE" },   // volcanic outgassing
  ],
});
def("MOLTEN_GLASS", {
  cat: "Molten", state: "liquid", density: 2400, cond: 0.30, flow: 0.15, shimmer: true, hidden: true,
  defaultTemp: 1650, label: "Molten glass",
  colors: ["#ffb45e", "#ffc477", "#f9a548"],
  freeze: { t: 1400, to: "GLASS" },
  desc: "Sand, pushed past 1700 °C. Cools into solid glass.",
  obtain: "Heat sand past 1500 °C — pour lava directly onto a sand bed and look for the glow.",
});
def("MOLTEN_METAL", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 6900, cond: 0.85, flow: 0.4, shimmer: true, hidden: true,
  defaultTemp: 1300, label: "Molten iron",
  colors: ["#ffcf6e", "#ffd98a", "#f7c057"],
  freeze: { t: 1100, to: "METAL" },
  react: [{ with: ["COAL", "CHARCOAL"], p: 0.008, to: "MOLTEN_STEEL", otherTo: null }],
  desc: "Liquid iron. Denser than every other fluid — it sinks through anything.",
  obtain: "Fully submerge iron in a deep lava bath until it passes 1200 °C.",
});
def("MOLTEN_COPPER", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 8000, cond: 0.90, flow: 0.45, shimmer: true, hidden: true,
  defaultTemp: 1200, label: "Molten copper",
  colors: ["#ff9e5e", "#ff8d48", "#ffb075"],
  freeze: { t: 1000, to: "COPPER" },
  react: [{ with: ["MOLTEN_ZINC"], p: 0.015, to: "MOLTEN_BRASS", otherTo: null }],
  desc: "Glowing liquid copper. Freezes back into solid copper below 1000 °C.",
  obtain: "Submerge copper in lava — it melts more easily than iron, at 1085 °C.",
});
def("MOLTEN_TUNGSTEN", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 17600, cond: 0.75, flow: 0.3, shimmer: true, hidden: true,
  defaultTemp: 3600, label: "Molten tungsten",
  colors: ["#e8f0ff", "#d4e4ff", "#ffffff"],
  freeze: { t: 3300, to: "TUNGSTEN" },
  desc: "It takes apocalyptic heat to make this. Blue-white, absurdly dense, and quick to freeze back solid.",
  obtain: "Push tungsten past 3422 °C. Lava alone won't do it — try detonating Nova next to it.",
});
def("MOLTEN_GOLD", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 17310, cond: 0.88, flow: 0.45, shimmer: true, hidden: true,
  defaultTemp: 1150, label: "Molten gold",
  colors: ["#ffd85e", "#ffe285", "#f7c73f"],
  freeze: { t: 950, to: "GOLD" },
  react: [
    { with: ["MOLTEN_SILVER"], p: 0.02, to: "MOLTEN_ELECTRUM", otherTo: "MOLTEN_ELECTRUM" },
    { with: ["MOLTEN_COPPER"], p: 0.02, to: "MOLTEN_ROSE_GOLD", otherTo: null },
  ],
  desc: "Liquid gold, glowing molten yellow. Freezes back solid below 950 °C.",
  obtain: "Submerge gold in lava — it melts at 1064 °C.",
});
def("MOLTEN_SILVER", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 9320, cond: 0.92, flow: 0.45, shimmer: true, hidden: true,
  defaultTemp: 1050, label: "Molten silver",
  colors: ["#eef1f5", "#e0e4ea", "#f8fafc"],
  freeze: { t: 870, to: "SILVER" },
  react: [{ with: ["MOLTEN_COPPER"], p: 0.02, to: "MOLTEN_STERLING_SILVER", otherTo: null }],
  desc: "Liquid silver, brilliant white-hot. Freezes back solid below 870 °C.",
  obtain: "Submerge silver in lava — it melts at 962 °C.",
});
def("MOLTEN_LEAD", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 10660, cond: 0.30, flow: 0.5, shimmer: true, hidden: true,
  defaultTemp: 380, label: "Molten lead",
  colors: ["#8a8c96", "#7d7f89", "#989aa4"],
  freeze: { t: 280, to: "LEAD" },
  desc: "Liquid lead — it takes hardly any heat at all to get here, just 327 °C. Freezes back solid below 280 °C.",
  obtain: "Submerge lead in lava — nothing here melts more easily.",
});
def("MOLTEN_TITANIUM", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 4110, cond: 0.35, flow: 0.35, shimmer: true, hidden: true,
  defaultTemp: 1750, label: "Molten titanium",
  colors: ["#d8dce2", "#cbcfd6", "#e5e9ee"],
  freeze: { t: 1550, to: "TITANIUM" },
  react: [{ with: ["MOLTEN_ALUMINUM"], p: 0.015, to: "MOLTEN_TITANIUM_ALLOY", otherTo: null }],
  desc: "Liquid titanium. Freezes back solid below 1550 °C.",
  obtain: "Submerge titanium in lava — it melts at 1668 °C.",
});
def("MOLTEN_PLATINUM", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 19770, cond: 0.48, flow: 0.35, shimmer: true, hidden: true,
  defaultTemp: 1850, label: "Molten platinum",
  colors: ["#f2f4f7", "#e6e8ec", "#fbfcfe"],
  freeze: { t: 1650, to: "PLATINUM" },
  desc: "Liquid platinum, denser than any other fluid here. Freezes back solid below 1650 °C.",
  obtain: "Submerge platinum in lava — it melts at 1768 °C.",
});
def("MOLTEN_SODIUM", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 927, cond: 0.70, flow: 0.8, shimmer: true, hidden: true,
  defaultTemp: 105, label: "Molten sodium",
  colors: ["#d8dce6", "#cbd0dc", "#e4e8f0"],
  freeze: { t: 90, to: "SODIUM" },
  ign: 130, autoIgn: 130, fuel: 10,
  flame: ["#ffd84a", "#ffc72e", "#ffe873", "#ffb914"],
  desc: "Liquid sodium — such a good heat conductor that real fast-breeder reactors pump it around as coolant. Still detests water, and catches fire just a few degrees hotter.",
  obtain: "Warm sodium past 98 °C — gently. It catches fire not far above that.",
});
def("MOLTEN_POTASSIUM", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 828, cond: 0.65, flow: 0.8, shimmer: true, hidden: true,
  defaultTemp: 70, label: "Molten potassium",
  colors: ["#dcd8e8", "#cfcade", "#e8e4f0"],
  freeze: { t: 55, to: "POTASSIUM" },
  ign: 90, autoIgn: 90, fuel: 10, explosive: 1,
  flame: ["#c48ef0", "#b57ae8", "#d4a6f7", "#9d64d8"],
  desc: "Liquid potassium. Its melting and ignition points are so close together that catching it in this state at all is an achievement.",
  obtain: "Warm potassium past 63.5 °C without hitting 64 °C — good luck; it ignites at almost exactly its melting point.",
});
def("MOLTEN_URANIUM", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 17300, cond: 0.40, flow: 0.35, shimmer: true, hidden: true,
  defaultTemp: 1250, label: "Molten uranium",
  selfHeat: 0.01, radioactive: true,
  colors: ["#a8c46e", "#98b45e", "#b8d47e"],
  freeze: { t: 1050, to: "URANIUM" },
  desc: "Liquid uranium — still radioactive, still critical when massed, now also flowing downhill toward everything you care about. A meltdown, in the most literal sense.",
  obtain: "Heat uranium past 1132 °C.",
});
def("MERCURY", {
  cat: "Metals", state: "liquid", density: 13534, cond: 0.30, flow: 0.9, shimmer: true, hidden: true,
  defaultTemp: 20,
  colors: ["#c6cad2", "#b8bcc5", "#d4d8df"],
  freeze: { t: -39, to: "SOLID_MERCURY" }, boil: { t: 357, to: "MERCURY_VAPOR" },
  react: [{ with: ["GOLD", "SILVER"], p: 0.004, to: null, otherTo: "AMALGAM" }],
  desc: "The only metal that's liquid at room temperature — real melting point −38.83 °C, boiling point 356.7 °C, density 13,534 kg/m³. A conductor, but a poor one for a metal.",
  hint: "prospectors prized how readily it drinks the noble metals",
  obtain: "Dissolve iron or copper with acid — every so often a bead of liquid mercury separates out instead of nothing.",
});

/* ---- gases ---- */
def("STEAM", {
  cat: "Gases", state: "gas", density: 0.6, cond: 0.08, shimmer: true, hidden: true,
  defaultTemp: 140,
  colors: ["#b9c6d6", "#c8d3e0", "#aab8ca"],
  condense: { t: 95, to: "WATER" },
  desc: "Water vapour. Condenses back to water as it cools below ~95 °C.",
  obtain: "Boil water — heat it past 100 °C with fire, lava, or hot metal.",
});
def("SMOKE", {
  cat: "Gases", state: "gas", density: 0.5, cond: 0.05, shimmer: true, hidden: true,
  defaultLife: [80, 220],
  colors: ["#4a4a4e", "#55555a", "#3e3e42"],
  react: [{ with: ["WOOD", "STONE", "BRICK", "GLASS", "WALL"], p: 0.0015, to: "SOOT" }],
  desc: "Combustion leftovers. Rises, drifts, and slowly fades away.",
  hint: "it leaves a mark on whatever it lingers against",
  obtain: "Let any fire burn out on its own — a dying flame often turns to smoke.",
});
def("SOUL", {
  cat: "Gases", state: "gas", density: 1.15, cond: 0.01, shimmer: true, hidden: true,
  colors: ["#c6cad2", "#d4d8df"],
  desc: "Just think of the bad things you could do with this.",
  obtain: "Everything has a soul.",
});
def("NITROGEN_GAS", {
  cat: "Gases", state: "gas", density: 1.6, cond: 0.03, shimmer: true, hidden: true,
  bubbleRate: 0.03,   // barely stirs through liquid — a sealed pool stays layered, not convectively mixed
  defaultLife: [150, 350], label: "Nitrogen",
  colors: ["#eafcff", "#d7f3fb", "#c3ebf7"],
  desc: "Cold vapour boiled off liquid nitrogen. Denser than warm air, so it rolls along the ground chilling everything it crosses before it thins out.",
  obtain: "Let liquid nitrogen boil — it flash-vaporises the instant it touches anything warmer than −196 °C.",
});
def("MERCURY_VAPOR", {
  cat: "Gases", state: "gas", density: 8.3, cond: 0.02, shimmer: true, hidden: true,
  defaultTemp: 380, label: "Mercury vapour",
  colors: ["#dfe2e8", "#d2d5db", "#eceef2"],
  condense: { t: 340, to: "MERCURY" },
  desc: "Roughly seven times denser than air — real mercury vapour is among the heaviest common gases. Condenses back to liquid mercury as it cools.",
  obtain: "Boil mercury — heat it past 356.7 °C.",
});
def("CHLORINE_GAS", {
  cat: "Gases", state: "gas", density: 3.2, cond: 0.01, shimmer: true, hidden: true,
  defaultLife: [220, 420], label: "Chlorine gas",
  colors: ["#c8e896", "#b8dd7e", "#d6f0ab"],
  react: [{ with: ["WATER"], p: 0.006, to: null, otherTo: "BLEACH" }],
  desc: "Real density 3.2 kg/m³ — noticeably heavier than air, so it pools in low ground. Toxic, and just as lethal to plants as acid fumes.",
  obtain: "Heat salt past ~800 °C — around its real melting point it splits into sodium and chlorine gas.",
});
def("CO2_GAS", {
  cat: "Gases", state: "gas", density: 1.98, cond: 0.02, shimmer: true, hidden: true,
  defaultLife: [200, 400], label: "Carbon dioxide",
  colors: ["#8a8f98", "#7d828b", "#979ba4"],
  condense: { t: -78, to: "DRY_ICE" },
  desc: "Real density 1.98 kg/m³, denser than air. An ordinary combustion byproduct — every fire breathes some out. Smothers flame the way a real CO₂ extinguisher does.",
  obtain: "Watch any fire burn — it's a normal, if easy to miss, combustion byproduct.",
});
def("HYDROGEN", {
  cat: "Gases", state: "gas", density: 0.09, cond: 0.12, shimmer: true, hidden: true,
  ign: 550, autoIgn: 620, fuel: 4, explosive: 2, burnSteam: true,
  flame: ["#aac6ff", "#c3d7ff", "#93b4f7", "#d8e5ff"],
  colors: ["#c7b8e8", "#d4c8f0", "#baa9dd"],
  desc: "Lightest gas of all. Burns explosively — and the flame leaves water behind.",
  obtain: "Irradiate water — radiolysis splits it, bubbling hydrogen off. Dropping sodium or potassium into water frees it too.",
});
def("AMMONIA", {
  cat: "Gases", state: "gas", density: 0.73, cond: 0.02, shimmer: true, hidden: true,
  defaultLife: [200, 400],
  colors: ["#dce8d0", "#cfdec1", "#e8f0de"],
  desc: "Real density 0.73 kg/m³ — lighter than air, unlike most gases discoverable here, so it rises rather than pools. This is the same reaction (nitrogen plus hydrogen) that industry uses to manufacture it at scale.",
  obtain: "Bring nitrogen gas and hydrogen gas into contact with each other.",
});
def("METHANE", {
  cat: "Gases", state: "gas", density: 0.7, cond: 0.08, shimmer: true, hidden: true,
  ign: 540, autoIgn: 640, fuel: 6, explosive: 2,
  flame: ["#5a8af0", "#4a76e0", "#7fa3f7", "#8899ff"],
  colors: ["#7fa88e", "#8fb59c", "#719a80"],
  desc: "Natural gas. Invisible in real life; here, faintly green so you can regret placing it.",
  obtain: "Irradiate oil — radiolysis cracks the hydrocarbons down into methane.",
});
def("ACID_GAS", {
  cat: "Gases", state: "gas", density: 3.2, cond: 0.06, shimmer: true, hidden: true,
  defaultLife: [200, 500], label: "Acid gas",
  colors: ["#a4c93e", "#95ba33", "#b3d54e"],
  desc: "Fumes from dissolving matter in acid. Heavier than air; pools in low places. Kills plants.",
  obtain: "Let acid dissolve something — the reaction occasionally fumes instead of just consuming it.",
});

/* ---- solids & structures ---- */
def("STONE", {
  cat: "Solids", state: "solid", density: 2600, cond: 0.07, hidden: true,
  colors: ["#7d7d85", "#74747c", "#86868e", "#6d6d74"],
  melt: { t: 950, to: "LAVA" },
  react: [{ with: ["WATER"], p: 0.0000004, to: null, otherTo: null }],
  desc: "Falls as rigid chunks and stacks. A real insulator — a stone shell traps heat inside far better than it conducts it away. Melts back into lava at ~950 °C.",
  hint: "veined with minerals that only something truly corrosive or explosive can leach out",
  obtain: "Bake sandstone past ~900 °C — metamorphism, sand's final promotion. Cooling lava below 700 °C works too.",
});
def("BASALT", {
  cat: "Solids", state: "solid", density: 3000, cond: 0.15, hidden: true,
  colors: ["#4C4A4A", "#4B4B4B", "#5F6668", "#585D5E"],
  melt: { t: 1100, to: "LAVA" },
  desc: "Falls as rigid chunks and stacks. A real insulator — a basalt shell traps heat inside far better than it conducts it away. Melts back into lava at ~1100 °C.",
  hint: "veined with minerals that only something truly corrosive or explosive can leach out",
  obtain: "Cool lava",
});
def("BEDROCK", {
  cat: "Solids", state: "structure", density: 4000, cond: 0.10, hidden: true,
  colors: ["#2E3136", "#1C1E22", "#42464Ds", "#1F2124"],
  melt: { t: 8750, to: "DENSE_LAVA" },
});
def("ICE", {
  cat: "Solids", density: 917, cond: 0.09, hidden: true,
  defaultTemp: -18,
  colors: ["#aee0f2", "#9dd6ec", "#c0e9f7"],
  melt: { t: 0, to: "WATER" },
  desc: "Frozen solid in place. Chills its surroundings; melts above 0 °C.",
  obtain: "Freeze water below 0 °C — liquid nitrogen makes short work of it, or visit somewhere cold.",
});
def("WOOD", {
  cat: "Solids", density: 700, cond: 0.06,
  colors: ["#8a5a2b", "#7d5126", "#956331", "#734a22"],
  ign: 300, autoIgn: 600, fuel: 140, burnAsh: true,
  pyro: [
    { t: 150, tMax: 340, to: "SAP", p: 0.0006 },
    { t: 350, to: "CHARCOAL", p: 0.01 },
  ],
  react: [{ with: ["WATER", "SALTWATER"], p: 0.00012, to: "FUNGUS" }],
  desc: "A structure — ignores gravity. Build with it, then watch it burn.",
  hint: "warm it kindly and it weeps; harshly and sealed, it blackens without ever burning",
});
def("METAL", {
  cat: "Metals", label: "Iron", density: 7800, cond: 0.92,
  colors: ["#9aa2ad", "#8d95a0", "#a7afba"],
  melt: { t: 1200, to: "MOLTEN_METAL" },
  desc: "Superb heat conductor — pipes warmth across the world. Rusts in water; a deep lava bath will melt it.",
  hint: "acid rarely leaves it clean — now and again something silver and liquid beads out instead",
});
def("COPPER", {
  cat: "Metals", density: 8960, cond: 0.98,
  colors: ["#c77a4a", "#b96f40", "#d48755"],
  conduct: 1,
  melt: { t: 1085, to: "MOLTEN_COPPER" },
  desc: "Conducts heat even better than iron and melts more easily — lava makes short work of it. Doesn't rust like iron, but given long enough exposure it does patina.",
  hint: "acid eating into it doesn't always leave emptiness behind — sometimes a bead of something else",
});
def("VERDIGRIS", {
  cat: "Powders", state: "powder", density: 3900, cond: 0.12, hidden: true,
  colors: ["#5a9b7a", "#4f8a6b", "#67ab88", "#458063"],
  react: [{ with: ["ACID"], p: 0.03, to: "COPPER", otherTo: null }],
  desc: "Basic copper carbonate — the same blue-green patina that dulls copper roofs and turned the Statue of Liberty from penny-bright to sea-green over decades.",
  obtain: "Leave copper touching water long enough — much slower than iron rusting, but it gets there.",
});
def("TUNGSTEN", {
  cat: "Metals", density: 19300, cond: 0.80,
  colors: ["#6e7080", "#63656f", "#7a7c8e"],
  conduct: 0.9,
  melt: { t: 3422, to: "MOLTEN_TUNGSTEN" },
  desc: "Melting point 3422 °C — no flame or lava comes close. Only truly obscene heat will liquefy it, which makes it the metal to line a crucible with: it conducts heat into whatever it's holding almost as well as copper does, without ever melting into the mix itself. Shrugs off almost all acid.",
});
def("GOLD", {
  cat: "Metals", density: 19300, cond: 0.95, hidden: true,
  colors: ["#e8c547", "#d9b53a", "#f2d466"],
  melt: { t: 1064, to: "MOLTEN_GOLD" },
  desc: "Real density 19,300 kg/m³ — identical to tungsten's, just far softer. Melts at 1064 °C. A noble metal: acid barely touches it, dissolving it only in vanishingly rare traces.",
  hint: "acid almost never touches it, but rumour holds that something rarer still sometimes sits hidden just beneath",
  obtain: "Heat rust past ~800 °C — lava works, but so does any surface hot enough. The gold survives; it melts far hotter than that.",
});
def("SILVER", {
  cat: "Metals", density: 10490, cond: 0.99, hidden: true,
  colors: ["#d8dbe0", "#c9ccd2", "#e6e9ee"],
  melt: { t: 962, to: "MOLTEN_SILVER" },
  desc: "The best thermal (and electrical) conductor of any metal that exists — even fractionally ahead of copper. Melts at 962 °C. Untouched by water, but sulfur fumes darken it fast.",
  hint: "sulfurous air doesn't dissolve it the way acid would — it just steals the shine",
  obtain: "Acid reacting with salt occasionally precipitates a grain of silver.",
});
def("TARNISHED_SILVER", {
  cat: "Metals", density: 7234, cond: 0.55, hidden: true,
  colors: ["#4a484a", "#403e40", "#565458"],
  react: [{ with: ["ACID"], p: 0.04, to: "SILVER", otherTo: null }],
  desc: "Silver sulfide — the black film that dulls old silverware, formed by exactly the trace sulfur compounds that leak from rotten eggs and coal smoke. A splash of acid polishes it back to bright metal.",
  obtain: "Let silver sit in sulfur dioxide fumes — no water needed, unlike rust.",
});
def("LEAD", {
  cat: "Metals", density: 11340, cond: 0.35, hidden: true,
  colors: ["#5b5d66", "#53555d", "#65676f"],
  melt: { t: 327, to: "MOLTEN_LEAD" },
  desc: "Dense but a surprisingly poor conductor for a metal — real lead trails iron, copper and gold badly. The easiest metal here to melt, at just 327 °C — and, exactly as in real life, the dedicated radiation shield: nothing else here blocks a stray particle as reliably, and unlike the other dense metals that merely happen to absorb some too, lead does it without soaking up the heat.",
  hint: "alchemists spent lifetimes trying to make it into something greater; perhaps they simply lacked the energy",
  obtain: "Roast ash past ~700 °C — sometimes it smelts into lead instead of burning away.",
});
def("TIN", {
  cat: "Metals", density: 7310, cond: 0.42, hidden: true,
  colors: ["#d8dae0", "#ccced4", "#e4e6ec"],
  melt: { t: 232, to: "MOLTEN_TIN" },
  desc: "Real density 7310 kg/m³ — and, at just 232 °C, easily the softest true metal to melt after lead. That low melting point is exactly why Bronze Age smiths could work it at all with nothing but a wood fire, centuries before iron was tameable.",
  obtain: "Acid dissolving stone occasionally frees a fleck of tin — real cassiterite ore sits in exactly these mineral veins.",
});
def("MOLTEN_TIN", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 6990, cond: 0.38, flow: 0.6, shimmer: true, hidden: true,
  defaultTemp: 280, label: "Molten tin",
  colors: ["#eceef2", "#e0e2e8", "#f6f8fc"],
  freeze: { t: 200, to: "TIN" },
  react: [
    { with: ["MOLTEN_COPPER"], p: 0.015, to: "MOLTEN_BRONZE", otherTo: null },
    { with: ["MOLTEN_LEAD"], p: 0.02, to: "MOLTEN_PEWTER", otherTo: null },
  ],
  desc: "Liquid tin — glowing only faintly, it melts so cool. Blended into molten copper it makes bronze; blended into molten lead instead, it makes pewter. Freezes back below 200 °C.",
  obtain: "Melt tin past 232 °C — a modest fire is enough.",
});
def("PEWTER", {
  cat: "Alloys", density: 7280, cond: 0.40, hidden: true,
  colors: ["#a8aab2", "#9c9ea6", "#b4b6be"],
  melt: { t: 230, to: "MOLTEN_PEWTER" },
  desc: "Mostly tin with a little lead worked in — real density ~7280 kg/m³. Softer and duller than tin alone, and easily the oldest tableware alloy: cups, plates and spoons were cast from it for thousands of years before cheaper materials replaced it.",
  obtain: "Blend molten lead into molten tin.",
});
def("MOLTEN_PEWTER", {
  cat: "Molten", group: "Molten alloy", state: "liquid", density: 6900, cond: 0.35, flow: 0.55, shimmer: true, hidden: true,
  defaultTemp: 260, label: "Molten pewter",
  colors: ["#c4c6ce", "#b8bac2", "#d0d2da"],
  freeze: { t: 210, to: "PEWTER" },
  desc: "Liquid pewter. Freezes back solid below 210 °C.",
  obtain: "Melt pewter past 230 °C, or blend molten tin and lead directly.",
});
def("SODIUM", {
  cat: "Metals", state: "solid", density: 971, cond: 0.60, hidden: true,
  colors: ["#c8ccd6", "#bcc1cc", "#d6dae2"],
  melt: { t: 98, to: "MOLTEN_SODIUM" },
  ign: 115, autoIgn: 115, fuel: 10,
  flame: ["#ffd84a", "#ffc72e", "#ffe873", "#ffb914"],
  desc: "Lighter than water (971 kg/m³) and so soft it melts at just 98 °C — barely below the 115 °C it needs to catch fire, so it rarely stays liquid for long. Never found free in nature, and for good reason: it reacts violently, often explosively, on contact with water.",
  obtain: "Heat salt past ~800 °C — around its real melting point it splits into sodium and chlorine gas. Lava works, but so does any sufficiently hot surface.",
});
def("POTASSIUM", {
  cat: "Metals", state: "solid", density: 862, cond: 0.55, hidden: true,
  colors: ["#d4d0e0", "#c7c2d6", "#e0dcec"],
  melt: { t: 63.5, to: "MOLTEN_POTASSIUM" },
  ign: 64, autoIgn: 64, fuel: 10, explosive: 1,
  flame: ["#c48ef0", "#b57ae8", "#d4a6f7", "#9d64d8"],
  desc: "Even lighter and softer than sodium (862 kg/m³, melts at 63.5 °C) — and reacts even more violently with water, often exploding outright with a telltale lilac flame.",
  obtain: "Roast ash past ~700 °C — every so often it yields potassium instead of lead or phosphorus.",
});
def("LITHIUM", {
  cat: "Metals", state: "solid", density: 534, cond: 0.45, hidden: true,
  colors: ["#d0ccc0", "#c4c0b4", "#dcd8cc"],
  melt: { t: 180.5, to: "MOLTEN_LITHIUM" },
  ign: 180, autoIgn: 180, fuel: 10, waterReact: 0.0006,
  flame: ["#ff3b30", "#e82e24", "#ff5c48", "#d41f18"],
  desc: "The lightest metal that exists — real density just 534 kg/m³, so it floats on water and even on oil. Reacts with water like its heavier cousins sodium and potassium, just gentler, fizzing rather than exploding. Burns crimson red, its flame-test signature.",
  obtain: "Let saltwater evaporate for a very long time — a trace of lithium sometimes crystallises out alongside the salt, exactly like real brine-lake mining.",
});
def("MOLTEN_LITHIUM", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 505, cond: 0.40, flow: 0.8, shimmer: true, hidden: true,
  defaultTemp: 200, label: "Molten lithium",
  colors: ["#dcd8cc", "#d0ccc0", "#e8e4d8"],
  freeze: { t: 170, to: "LITHIUM" },
  ign: 200, autoIgn: 200, fuel: 10, waterReact: 0.0006,
  flame: ["#ff3b30", "#e82e24", "#ff5c48", "#d41f18"],
  desc: "Liquid lithium, lightest of all the molten metals here. Freezes back below 170 °C.",
  obtain: "Warm lithium past 180.5 °C.",
});
def("MAGNESIUM", {
  cat: "Metals", density: 1738, cond: 0.65, hidden: true,
  colors: ["#d4d6da", "#c8cace", "#e0e2e6"],
  melt: { t: 650, to: "MOLTEN_MAGNESIUM" },
  ign: 480, autoIgn: 480, fuel: 25,
  flame: ["#ffffff", "#f4f8ff", "#e8f0ff", "#ffffff"],
  desc: "Real density 1738 kg/m³ — light enough to rival aluminium — and famous for burning in a blinding white flame hot enough to keep going even underwater, which is why real magnesium fires are fought with dry sand, never water.",
  obtain: "Let saltwater evaporate for long enough — magnesium is the most common trace mineral seawater leaves behind.",
});
def("MOLTEN_MAGNESIUM", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 1585, cond: 0.55, flow: 0.5, shimmer: true, hidden: true,
  defaultTemp: 700, label: "Molten magnesium",
  colors: ["#e8eaee", "#dcdee2", "#f4f6fa"],
  freeze: { t: 600, to: "MAGNESIUM" },
  desc: "Liquid magnesium. Freezes back below 600 °C.",
  obtain: "Melt magnesium past 650 °C.",
});
def("CALCIUM", {
  cat: "Metals", state: "solid", density: 1550, cond: 0.50, hidden: true,
  colors: ["#e4e0d8", "#d8d4cc", "#f0ece4"],
  melt: { t: 842, to: "MOLTEN_CALCIUM" },
  waterReact: 0.05,
  desc: "Real density 1550 kg/m³, melting at 842 °C. Reacts with water like its lighter cousins sodium and lithium, just milder still — a steady fizz of hydrogen rather than a fight. One of the most common metals on Earth, locked up almost everywhere in limestone and bone.",
  obtain: "Burn quicklime under genuinely extreme heat — nothing short of it splits calcium free from the oxygen holding it.",
});
def("MOLTEN_CALCIUM", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 1370, cond: 0.42, flow: 0.6, shimmer: true, hidden: true,
  defaultTemp: 900, label: "Molten calcium",
  colors: ["#f0ece0", "#e4e0d4", "#faf6ec"],
  freeze: { t: 780, to: "CALCIUM" },
  desc: "Liquid calcium. Freezes back below 780 °C.",
  obtain: "Melt calcium past 842 °C.",
});
def("BORON", {
  cat: "Solids", density: 2340, cond: 0.15, hidden: true,
  colors: ["#3a322a", "#2e2822", "#463c32", "#342c24"],
  melt: { t: 2076, to: "MOLTEN_BORON" },
  desc: "Hard, brittle metalloid — real density 2340 kg/m³, melting point an extreme 2076 °C, and a genuinely poor heat conductor for how tough it is. The same element real nuclear reactors use in control rods: sat next to something radioactive, it soaks up stray neutrons and calms the reaction down instead of letting it multiply. That same high-melt, low-conduction combination makes it the material of choice for a reactor's walls too — line an enclosure with it and heat struggles to cross either direction, in or out.",
  obtain: "Let saltwater evaporate for a very long time — a fraction of what's left behind is boron, exactly like the borax ponds of Death Valley.",
});
def("MOLTEN_BORON", {
  cat: "Molten", state: "liquid", density: 2080, cond: 0.20, flow: 0.2, shimmer: true, hidden: true,
  defaultTemp: 2100, label: "Molten boron",
  colors: ["#4a4038", "#3e342c", "#544a40"],
  freeze: { t: 1900, to: "BORON" },
  desc: "Liquid boron — reaching this state at all means the surface it's sitting on is glowing white-hot. Freezes back below 1900 °C.",
  obtain: "Melt boron past 2076 °C — only lava or a genuinely furious fire gets there.",
});
def("BERYLLIUM", {
  cat: "Metals", density: 1850, cond: 0.70, hidden: true,
  colors: ["#b8bcc0", "#acb0b4", "#c4c8cc"],
  melt: { t: 1287, to: "MOLTEN_BERYLLIUM" },
  desc: "Real density 1850 kg/m³ and a startlingly good conductor for how light it is. Real nuclear weapons and reactors use it as a neutron reflector — bounce enough neutrons back into a radioactive core and it goes critical far sooner than it otherwise would.",
  obtain: "Crush stone under genuinely extreme heat — beryl, its real ore, only ever forms under conditions this violent.",
});
def("MOLTEN_BERYLLIUM", {
  cat: "Molten", state: "liquid", density: 1690, cond: 0.75, flow: 0.2, shimmer: true, hidden: true,
  defaultTemp: 1300, label: "Molten beryllium",
  colors: ["#4a4038", "#3e342c", "#544a40"],
  freeze: { t: 1100, to: "BERYLLIUM" },
  desc: "Liquid beryllium — formed in a nuclear bomb for a brief duration, before getting blasted to smithereens",
  obtain: "Melt beryllium past 2076 °C — explosives are the easiest way to get there.",
});
def("URANIUM", {
  cat: "Metals", density: 19050, cond: 0.45, hidden: true,
  selfHeat: 0.01, radioactive: true,
  colors: ["#8fae5a", "#7fa04c", "#9fbd6c"],
  melt: { t: 1132, to: "MOLTEN_URANIUM" },
  desc: "Real density 19,050 kg/m³ — almost as dense as gold. Radioactive: it constantly streams radiation and warms itself, forever. A speck is merely warm, but pack enough together and the mass goes critical — runaway heating all the way to meltdown, just like the real physics. Over aeons it decays, as real U-238 does, into lead. Melts at 1132 °C.",
  obtain: "Expose lead to a Singularity blast. Real alchemy can't turn lead into uranium — this game's physics apparently can.",
});
def("TITANIUM", {
  cat: "Metals", density: 4506, cond: 0.40, hidden: true,
  colors: ["#b8bcc2", "#acb0b6", "#c4c8ce"],
  melt: { t: 1668, to: "MOLTEN_TITANIUM" },
  desc: "Real density 4506 kg/m³ — light for how strong it is — but a surprisingly mediocre conductor, on par with lead. Melts at 1668 °C. Its real superpower is chemical: a self-healing oxide skin makes it the one metal here acid genuinely cannot touch at all, not even gold's or platinum's rare traces.",
  hint: "even the acid that eats through gold, given enough time, seems to give up on this one entirely",
  obtain: "Expose rust to a Singularity blast — only truly absurd energy smelts titanium out of it.",
});
def("TITANIUM_ALLOY", {
  cat: "Alloys", density: 4430, cond: 0.35, hidden: true,
  colors: ["#a4a8b0", "#989ca4", "#b0b4bc"],
  melt: { t: 1620, to: "MOLTEN_TITANIUM_ALLOY" },
  label: "Titanium alloy",
  desc: "Titanium alloyed with aluminium — real density ~4430 kg/m³. The real aerospace workhorse alloy: adding aluminium actually lowers titanium's already-extreme melting point a little, while making it easier to shape without losing much strength — and it keeps titanium's acid-proof oxide skin completely intact.",
  obtain: "Blend molten aluminium into molten titanium.",
});
def("MOLTEN_TITANIUM_ALLOY", {
  cat: "Molten", group: "Molten alloy", state: "liquid", density: 4050, cond: 0.30, flow: 0.35, shimmer: true, hidden: true,
  defaultTemp: 1700, label: "Molten titanium alloy",
  colors: ["#dde1e6", "#d0d4da", "#e9edf2"],
  freeze: { t: 1500, to: "TITANIUM_ALLOY" },
  desc: "Liquid titanium alloy. Freezes back solid below 1500 °C.",
  obtain: "Melt titanium alloy past ~1620 °C, or blend molten aluminium into molten titanium directly.",
});
def("PLATINUM", {
  cat: "Metals", density: 21450, cond: 0.55, hidden: true,
  colors: ["#dfe1e6", "#d2d4da", "#ecedf1"],
  melt: { t: 1768, to: "MOLTEN_PLATINUM" },
  desc: "The densest element here at 21,450 kg/m³ — denser even than tungsten, and even more chemically inert than gold; acid dissolves it only in the most infinitesimal traces. A real catalyst, too: hydrogen gas bursts into flame on contact with it, no spark or heat required — the same effect behind real platinum-sponge hydrogen lighters.",
  hint: "hydrogen doesn't need a spark near this — it just catches, on contact, cold",
  obtain: "Try to dissolve gold with acid — every so often, instead of nothing happening, a fleck of platinum is revealed underneath.",
});
def("TOPAZ", {
  cat: "Gemstones", density: 3530, cond: 0.22, hidden: true,
  colors: ["#FFC87C", "#EB975E", "#FFC067"],
  pyro: [{ t: 1200, to: "FLUORINE_GAS", p: 0.01 }],
  desc: "Aluminium fluorosilicate, real density 3530 kg/m³. Too hard for ordinary acid to touch, though baking it past 1200 °C drives off its fluorine.",
  obtain: "Stone hides MANY different gems, not just this one.",
});
def("IMPERIAL_TOPAZ", {
  cat: "Gemstones", density: 3530, cond: 0.22, hidden: true, label: "Imperial topaz",
  colors: ["#ff944d", "#e87a35", "#ffb070"],
  pyro: [{ t: 1200, to: "FLUORINE_GAS", p: 0.01 }],
  desc: "The rarest natural topaz, tinted warm golden-pink by trace chromium. Real density 3530 kg/m³; calcines above 1200 °C.",
  obtain: "Erode stone with water for long enough — the rarest topaz occasionally washes free.",
});
def("EMERALD", {
  cat: "Gemstones", density: 2760, cond: 0.15, hidden: true,
  colors: ["#2ecc71", "#27ae60", "#52be80"],
  melt: { t: 1450, to: "LAVA" },
  desc: "Beryl coloured deep green by trace chromium and vanadium — real density 2760 kg/m³, melting near 1450 °C.",
  obtain: "Erode stone or basalt with water — green crystals occasionally wash out of the rock.",
});
def("SAPHIRE", {
  cat: "Gemstones", density: 4000, cond: 0.38, hidden: true, label: "Sapphire",
  colors: ["#2b579a", "#1e3f73", "#3b6eb8"],
  melt: { t: 2044, to: "LAVA" },
  desc: "Gem-grade corundum (aluminium oxide), real density 4000 kg/m³ and melting at 2044 °C. Nearly as hard as diamond, untouched by acid, and a surprisingly good conductor for a crystal.",
  obtain: "Erode stone or basalt with water until blue corundum washes free.",
});
def("RUBY", {
  cat: "Gemstones", density: 4000, cond: 0.38, hidden: true,
  colors: ["#c0392b", "#a93226", "#e74c3c"],
  melt: { t: 2044, to: "LAVA" },
  desc: "Red corundum — chemically identical to sapphire (4000 kg/m³, melts at 2044 °C), tinted crimson by trace chromium.",
  obtain: "Erode stone or basalt with water until crimson corundum washes free.",
});
def("GARNET", {
  cat: "Gemstones", density: 4050, cond: 0.14, hidden: true,
  colors: ["#7b241c", "#641e16", "#922b21"],
  melt: { t: 1280, to: "LAVA" },
  desc: "Almandine-pyrope silicate crystal, real density ~4050 kg/m³, commonly weathered out of volcanic basalt. Melts around 1280 °C.",
  obtain: "Erode basalt with water — dark red garnets slowly weather out of the rock.",
});
def("PLANT", {
  cat: "Life", density: 400, cond: 0.08, hidden: true,
  colors: ["#3f9b3c", "#48ab44", "#358434", "#52b94e"],
  ign: 250, autoIgn: 550, fuel: 30, burnAsh: true,
  react: [
    { with: ["WATER"], p: 0.0004, to: "ALGAE" },
    { with: ["STONE"], p: 0.0008, otherTo: "MOSS" },
  ],
  desc: "Alive. Drinks any water it touches and grows through it. Hates fire and acid gas.",
  hint: "a plant shaped by hardship rarely stays the same — brine, drought, bitter frost and worse all leave their mark on the patient, and even in comfort by water it may simply bloom",
  obtain: "Sprout a seed — it only needs to touch water.",
});
def("GLASS", {
  cat: "Solids", density: 2500, cond: 0.18, hidden: true,
  colors: ["#b8d4d8", "#c4dde1", "#aecacf"],
  melt: { t: 1600, to: "MOLTEN_GLASS" },
  desc: "Cooled molten sand. Acid-proof and transparent-ish. Melts again at 1600 °C.",
  obtain: "Let molten glass cool below 1400 °C — it freezes solid on its own once away from heat.",
});
def("OBSIDIAN", {
  cat: "Solids", density: 2550, cond: 0.20, hidden: true,
  colors: ["#242030", "#2c2739", "#1c1926"],
  melt: { t: 1000, to: "LAVA" },
  desc: "Volcanic glass, born when water quenches lava on contact.",
  obtain: "Touch water to lava — the quench is instant and leaves obsidian behind.",
});
def("SOLID_MERCURY", {
  cat: "Metals", state: "solid", density: 14200, cond: 0.40, hidden: true,
  defaultTemp: -50, label: "Frozen mercury",
  colors: ["#b4b8c0", "#a7abb3", "#c1c5cc"],
  melt: { t: -39, to: "MERCURY" },
  desc: "Frozen mercury is actually denser than the liquid — real solid mercury runs about 14,200 kg/m³ versus 13,534 liquid, the opposite of water and ice. Melts back to liquid at −38.83 °C.",
  obtain: "Chill liquid mercury below −38.83 °C — liquid nitrogen is more than cold enough.",
});
def("DIAMOND", {
  cat: "Solids", density: 3510, cond: 1.0, hidden: true,
  colors: ["#eafcff", "#ffffff", "#d8f4fa"],
  melt: { t: 3550, to: "CO2_GAS" },
  desc: "Real density 3510 kg/m³. Astonishingly, pure carbon in this arrangement is the single best thermal conductor of any natural material — better than silver, copper, even molten metal. Practically fireproof; only ~3550 °C burns it away to CO₂.",
  obtain: "Crush coal under apocalyptic heat — a Nova blast is reliably enough.",
});
def("GRAPHITE", {
  cat: "Solids", density: 2260, cond: 0.65, hidden: true,
  colors: ["#3a3d42", "#2e3136", "#454850"],
  melt: { t: 3600, to: "CO2_GAS" },
  desc: "Real density 2260 kg/m³ — the same element as diamond, pure carbon, just arranged completely differently. Ordinary graphite is a solid, everyday conductor; no apocalyptic pressure required, just apocalyptic heat.",
  obtain: "Crush coal under apocalyptic heat — the same reaction that makes diamond sometimes makes this instead.",
});
def("DRY_ICE", {
  cat: "Solids", density: 1562, cond: 0.02, hidden: true,
  defaultTemp: -78,
  colors: ["#e4f6f8", "#d6eef2", "#f0fafc"],
  melt: { t: -78, to: "CO2_GAS" },
  desc: "Real density 1562 kg/m³. Frozen CO₂ — it has no liquid phase at ordinary pressure, so it doesn't melt so much as sublimate straight to gas at −78.5 °C, exactly like the real thing.",
  obtain: "Let liquid nitrogen chill a pocket of CO₂ gas below −78.5 °C.",
});

/* ---- special ---- */
def("FIRE", {
  cat: "Special", state: "energy", density: 0.15, cond: 0.30,
  shimmer: true, defaultTemp: 850, defaultLife: [24, 60],
  colors: ["#ff9b2a", "#ff7a1a", "#ffc23d", "#ff5a0f", "#ffe08a"],
  desc: "Not a substance — a process. Spreads to fuel, boils liquids, and dies without either.",
});
def("EMBER", {
  cat: "Special", state: "energy", density: 800, cond: 0.20, hidden: true,
  defaultTemp: 750, defaultLife: [60, 160],
  colors: ["#ff6a2a", "#e8531c", "#ff8f45"],
  desc: "A glowing fragment of burning fuel. Falls, ignites what it lands on, cools to ash.",
  obtain: "Watch a wood, coal or plant fire burn — it occasionally throws off a glowing ember.",
});
def("NOVA", {
  cat: "Special", state: "powder", density: 1800, cond: 0.20,
  ign: 250, autoIgn: 250, fuel: 6, explosive: 5, blastHeat: 1000000,
  colors: ["#e84a9b", "#f25fae", "#d63a8a", "#ff7ec4"],
  desc: "Unstable test compound. Detonates at 250 °C releasing a million degrees — melts tungsten, vaporises lakes, ruins neighbourhoods.",
});
def("SINGULARITY", {
  cat: "Special", state: "powder", density: 2200, cond: 0.20,
  ign: 200, autoIgn: 200, fuel: 0, explosive: 1, blastHeat: 1e25,
  colors: ["#f5f7ff", "#dfe6ff", "#ffffff", "#c9d6ff"],
  desc: "Whatever Nova was trying to be, this is the real thing. Detonates at 200 °C releasing a quadrillion degrees — the conduction cap keeps it from breaking the universe, but everything within reach still doesn't stand a chance.",
});
def("HEAT DEATH", {
  cat: "Special", state: "powder", density: 2200, cond: 0.20,
  ign: 200, autoIgn: -100, fuel: 6, explosive: 7, blastHeat: -1e25,
  colors: ["#a8c8ff", "#6f9df5", "#dceaff", "#8fb5ff"],
  desc: "Detonates with enough cold to cause the heat death of the universe",
});
def("VIRUS", {
  cat: "Special", state: "powder", density: 1, cond: 0.01,
  ign: 1000000, autoIgn: 1000000, fuel: 6, explosive: 1, blastHeat: 1e1000,
  colors: ["#e01818", "#8f0d0d", "#ff3a2e", "#b01414"],
  desc: "So powerful that upon detonation it corrupts the temperature of everything, spreading and preventing normal temperature based physics happening",
});
def("NEUTRON", {
  cat: "Special", state: "energy", density: 0.75, cond: 0, hidden: true,
  shimmer: true, defaultLife: [60, 120],
  colors: ["#E6F2FF", "#B3D1FF", "#80A3D1"],
  desc: "Ionising particles streaming off radioactive material in straight lines, attenuated by matter in proportion to its density — lead stops almost everything, water takes several cells, air none at all. Its chemistry is real: it splits water into hydrogen (radiolysis), cracks oil into methane, grows sodium colloids in salt, dumps stored Wigner heat into graphite, induces extra fission in uranium, withers plants — and very occasionally mutates a seed into sprouting instead of killing it.",
  obtain: "It streams off uranium constantly. Pause the simulation near a uranium lump and inspect one of the green flecks.",
});
def("ALPHA", {
  cat: "Special", state: "energy", density: 0.3, cond: 0, hidden: true,
  shimmer: true, defaultLife: [90, 180],
  colors: ["#39FF14", "#26D012", "#1A8C0B"],
  desc: "Ionising particles streaming off radioactive material in straight lines, attenuated by matter in proportion to its density — lead stops almost everything, water takes several cells, air none at all. Its chemistry is real: it splits water into hydrogen (radiolysis), cracks oil into methane, grows sodium colloids in salt, dumps stored Wigner heat into graphite, induces extra fission in uranium, withers plants — and very occasionally mutates a seed into sprouting instead of killing it.",
  obtain: "It streams off uranium constantly. Pause the simulation near a uranium lump and inspect one of the green flecks.",
});
def("BETA", {
  cat: "Special", state: "energy", density: 0.00055, cond: 0, hidden: true,
  shimmer: true, defaultLife: [70, 130],
  colors: ["#00E5FF", "#00A2FF", "#0059B3"],
  desc: "Ionising particles streaming off radioactive material in straight lines, attenuated by matter in proportion to its density — lead stops almost everything, water takes several cells, air none at all. Its chemistry is real: it splits water into hydrogen (radiolysis), cracks oil into methane, grows sodium colloids in salt, dumps stored Wigner heat into graphite, induces extra fission in uranium, withers plants — and very occasionally mutates a seed into sprouting instead of killing it.",
  obtain: "It streams off uranium constantly. Pause the simulation near a uranium lump and inspect one of the green flecks.",
});
def("CLONE", {
  cat: "Special", density: 1e9, cond: 0.05,
  colors: ["#c9a23a", "#b9922f", "#d9b24a"],
  desc: "Remembers the first element that touches it, then produces it forever.",
});
def("HOLE", {
  cat: "Special", density: 1e9, cond: 0.05,
  colors: ["#1a0d24", "#241338", "#120818"],
  desc: "Consumes everything that touches it. Handy as a drain.",
});
def("VOID", {
  cat: "Special", density: 1e9, cond: 0.1, state: "liquid",
  colors: ["#000000", "#0A0A0A"],
  desc: "The liquid darkness.",
});
def("CHARACTER", {
  cat: "Special", density: 985, cond: 0.20,
  colors: ["#f2d3a7", "#e8e8f0", "#d8b88a"],
  desc: "A little explorer you can walk around the world. Arrow keys or WASD to move and jump; swims in liquids; heals when safe. Strongly dislikes lava, acid, fire, radiation and toxic gas — and hole is instantly fatal. Press F to pick up whatever tile is directly ahead and carry it, then F again to set it down somewhere else. Place again to teleport. Only one exists at a time.",
});

/* =====================================================================
 * EXPANSION SET — 50 discoverable elements, arranged in progression
 * chains: earth & ceramics, forestry & pyrolysis, metallurgy & alloys,
 * petrochemistry, soap-making, biology, and exotic physics. Every stat
 * that can be real is real (densities, melting points, autoignition).
 * ===================================================================== */

/* ---- earth & ceramics chain: sand→mud→dirt/clay→brick ---- */
def("MUD", {
  cat: "Powders", state: "powder", density: 1700, cond: 0.30, hidden: true,
  colors: ["#5e4a32", "#54422c", "#6a5439"],
  pyro: [{ t: 60, to: "DIRT", p: 0.004 }],
  react: [{ with: ["STONE"], p: 0.0004, to: "CLAY" }],
  desc: "Wet earth. Dry it out above ~60 °C for dirt, or let it rest against stone to slowly mineralise into clay.",
  obtain: "Let sand soak up water — the shoreline does it on its own.",
});
def("DIRT", {
  cat: "Powders", state: "powder", density: 1220, cond: 0.10, hidden: true,
  colors: ["#6f5638", "#634c31", "#7b6040"],
  react: [{ with: ["WATER"], p: 0.002, to: "MUD", otherTo: null }],
  desc: "Dried-out mud (real bulk density ~1220 kg/m³). Add water and it's mud again.",
  obtain: "Dry mud out — anything above ~60 °C works.",
});
def("CLAY", {
  cat: "Powders", state: "powder", density: 1750, cond: 0.15, hidden: true,
  colors: ["#a5765a", "#997054", "#b08064"],
  pyro: [{ t: 400, to: "BRICK", p: 0.04 }],
  desc: "Fine mineral sediment. Fire it past ~400 °C and it hardens permanently into brick — the oldest ceramic process there is.",
  hint: "chemists insist there is more metal in it than mud — for anyone with something corrosive enough to leach it out",
  obtain: "Let mud rest against stone; it slowly mineralises.",
});
def("BRICK", {
  cat: "Solids", density: 1900, cond: 0.10, hidden: true,
  colors: ["#9c4a38", "#8f4433", "#a8523e", "#883f30"],
  desc: "Fired clay — real density ~1900 kg/m³ and a genuinely poor heat conductor, which is why kilns are lined with it. Doesn't burn, doesn't melt at any temperature you'll reach in a furnace.",
  obtain: "Fire clay past ~400 °C.",
});
def("GRAVEL", {
  cat: "Powders", state: "powder", density: 1800, cond: 0.20, hidden: true,
  colors: ["#8a8a92", "#7e7e86", "#96969e", "#74747c"],
  desc: "Shattered stone. Pours and piles like coarse sand.",
  obtain: "Shatter stone with an explosion — the shockwave crushes it.",
});
def("SANDSTONE", {
  cat: "Solids", density: 2300, cond: 0.15, hidden: true,
  colors: ["#c9a878", "#bd9c6e", "#d5b482"],
  melt: { t: 1500, to: "MOLTEN_GLASS" },
  pyro: [{ t: 900, tMax: 1400, to: "STONE", p: 0.004 }],   // metamorphism: sandstone → quartzite
  desc: "Sand fused by sustained moderate heat (real density ~2300 kg/m³). Push it far hotter and it melts to glass like the loose sand it came from.",
  obtain: "Bake sand between roughly 700 and 1300 °C — hot, but well short of glassmaking heat.",
});
def("LIMESTONE", {
  cat: "Solids", density: 2710, cond: 0.13, hidden: true,
  colors: ["#d8d2c0", "#ccc6b4", "#e4decc"],
  pyro: [{ t: 825, tMax: 1500, to: "QUICKLIME", p: 0.004 }],   // real lime-kiln decomposition
  desc: "Calcium carbonate — real density 2710 kg/m³, the same rock the Pyramids and the Colosseum were built from. Bake it past 825 °C the way a lime kiln does and it drives off carbon dioxide, leaving quicklime behind.",
  obtain: "Let a coral reef sit long enough to compact into rock — the same slow process behind most real limestone.",
});
def("QUICKLIME", {
  cat: "Powders", state: "powder", density: 3340, cond: 0.18, hidden: true,
  colors: ["#f0ece2", "#e4e0d6", "#faf6ec"],
  react: [{ with: ["WATER", "SALTWATER"], p: 0.02, to: "LYE", otherTo: null }],
  desc: "Calcium oxide — burnt lime. One of the oldest manufactured chemicals: slake it in water and the reaction runs hot enough to boil, turning it caustic, exactly the mortar and plaster recipe used since before the Pyramids.",
  hint: "push it far past any real kiln's heat and something metallic tries to break free of the oxygen still holding it",
  obtain: "Bake limestone past 825 °C in a lime kiln.",
});

/* ---- forestry & pyrolysis chain: wood→sap/charcoal, sap→amber/rubber ---- */
def("SAP", {
  cat: "Liquids", state: "liquid", density: 1100, cond: 0.15, flow: 0.15, shimmer: true, hidden: true,
  defaultLife: [1800, 3600], lifeTo: "AMBER",
  ign: 300, autoIgn: 480, fuel: 40,
  colors: ["#c9903a", "#bd8534", "#d59c42"],
  react: [{ with: ["SULFUR"], p: 0.01, to: "RUBBER", otherTo: null }],
  desc: "Thick tree resin, bled from warm wood. Left alone it slowly hardens into amber; cured with sulfur it vulcanises into rubber, exactly as Goodyear discovered.",
  obtain: "Warm wood gently — around 150 °C it bleeds resin before it chars.",
});
def("AMBER", {
  cat: "Solids", density: 1080, cond: 0.10, hidden: true,
  ign: 300, autoIgn: 450, fuel: 60,
  colors: ["#e0a030", "#d4952a", "#ecac3a", "#c88a26"],
  desc: "Fossilised resin, real density ~1080 kg/m³ — light enough to float in brine. It burns: the German word for it, Bernstein, literally means 'burn-stone'.",
  obtain: "Leave sap alone. Patience — it hardens on its own.",
});
def("CHARCOAL", {
  cat: "Powders", state: "powder", density: 400, cond: 0.06, hidden: true,
  ign: 350, autoIgn: 500, fuel: 220, burnAsh: true,
  colors: ["#2e2a28", "#26221f", "#38322e"],
  desc: "Wood pyrolysed without flame — real charcoal burning cleaner and hotter than the wood it came from. Also the carbon source a smelter wants.",
  obtain: "Bake wood past ~350 °C without letting flame touch it — sealed heat, not fire.",
});
def("SOOT", {
  cat: "Powders", state: "powder", density: 250, cond: 0.04, hidden: true,
  ign: 500, autoIgn: 600, fuel: 25,
  colors: ["#1c1a1a", "#141212", "#242020"],
  desc: "Fine carbon dust deposited by smoke onto whatever it touches. Light enough to float on anything.",
  obtain: "Let smoke drift against wood, stone or glass — it stains.",
});
def("RUBBER", {
  cat: "Solids", density: 1100, cond: 0.05, hidden: true,
  ign: 300, autoIgn: 450, fuel: 120,
  colors: ["#3a3438", "#322c30", "#443c40"],
  desc: "Vulcanised sap. A superb insulator, and it burns with the filthy enthusiasm of every real tyre fire.",
  obtain: "Cure sap with sulfur — vulcanisation, the real recipe.",
});
def("FUNGUS", {
  cat: "Life", density: 300, cond: 0.06, hidden: true,
  ign: 220, autoIgn: 400, fuel: 20,
  colors: ["#b8a890", "#ac9c84", "#c4b49c", "#8f8068"],
  react: [
    { with: ["ALGAE"], p: 0.01, to: "LICHEN", otherTo: null },
    { with: ["WOOD"], p: 0.0015, otherTo: "FUNGUS" },
    { with: ["PLANT"], p: 0.0015, otherTo: "ETHANOL" },
  ],
  matureTo: { to: "MUSHROOM", p: 0.00025 },
  desc: "Rot. Creeps across damp wood, and ferments any plant matter it touches into ethanol — yeast has been doing exactly this for humanity for ten thousand years. Left undisturbed, it fruits.",
  hint: "left undisturbed, the rot beneath eventually fruits — and pressed against algae, it forgets to rot at all",
  obtain: "Keep wood wet long enough and it starts to rot.",
});
def("VINE", {
  cat: "Life", density: 350, cond: 0.08, hidden: true,
  ign: 250, autoIgn: 550, fuel: 25,
  colors: ["#4a7a2e", "#548a34", "#3f6a28"],
  desc: "A mutant creeper that grows downward from wherever it starts, hanging toward the ground.",
  obtain: "Irradiate a plant — most wither, but some mutate.",
});
def("ALGAE", {
  cat: "Life", state: "powder", density: 970, cond: 0.15, hidden: true,
  ign: 250, autoIgn: 450, fuel: 15,
  colors: ["#2e6b3a", "#28602f", "#357a42"],
  react: [
    { with: ["SALTWATER"], p: 0.003, to: "KELP" },
    { with: ["WATER"], p: 0.0012, otherTo: "ALGAE" },
    { with: ["SALTWATER"], p: 0.002, to: "CORAL" },
  ],
  desc: "Floating green bloom (just shy of water's density, so it rides the surface). Spreads through fresh water; in salt water it calcifies into coral.",
  hint: "given real depth, algae reaches upward, aspiring to something more solid than water",
  obtain: "Leave plant matter submerged in water — some of it goes green and breaks loose.",
});
def("CORAL", {
  cat: "Life", density: 1800, cond: 0.20, hidden: true,
  colors: ["#e08a8a", "#d47e7e", "#ec9696", "#c87272"],
  react: [{ with: ["SALTWATER"], p: 0.0006, otherTo: "CORAL" }],
  matureTo: { to: "LIMESTONE", p: 0.00004 },
  desc: "Calcified algae. Grows — slowly, reef-slowly — through salt water. Left long enough, entire reefs compact into limestone — exactly how most of the world's real limestone got here.",
  hint: "given long enough, a reef stops being alive and starts being bedrock",
  obtain: "Let algae reach salt water.",
});
def("MOSS", {
  cat: "Life", density: 350, cond: 0.08, hidden: true,
  ign: 250, autoIgn: 500, fuel: 20,
  colors: ["#3f6b2e", "#476f2f", "#365e28"],
  react: [{ with: ["STONE"], p: 0.0006, otherTo: "MOSS" }],
  desc: "Creeps across bare stone, greening it one cell at a time.",
  hint: "moss that endures the deep cold long enough seems to stop minding it",
  obtain: "Grow a plant against stone — the stone side mosses over.",
});

/* ---- metallurgy & alloys: needs earlier metals + carbon + heat ---- */
def("STEEL", {
  cat: "Alloys", density: 7850, cond: 0.82, hidden: true,
  colors: ["#b8bfc9", "#adb4be", "#c3cad4"],
  melt: { t: 1370, to: "MOLTEN_STEEL" },
  desc: "Iron alloyed with carbon — harder, and unlike iron it shrugs off water without rusting. Real density 7850 kg/m³, melts at ~1370 °C.",
  obtain: "Feed coal or charcoal into molten iron, exactly like a real bloomery.",
});
def("MOLTEN_STEEL", {
  cat: "Molten", group: "Molten alloy", state: "liquid", density: 7000, cond: 0.75, flow: 0.4, shimmer: true, hidden: true,
  defaultTemp: 1450, label: "Molten steel",
  colors: ["#ffd98a", "#ffcf6e", "#ffe4a4"],
  freeze: { t: 1250, to: "STEEL" },
  desc: "Liquid steel. Freezes back solid below 1250 °C.",
  obtain: "Melt steel past 1370 °C, or carburise molten iron directly.",
});
def("ZINC", {
  cat: "Metals", density: 7140, cond: 0.75, hidden: true,
  colors: ["#c2c8d4", "#b6bcc8", "#ced4e0"],
  melt: { t: 420, to: "MOLTEN_ZINC" },
  desc: "Real density 7140 kg/m³, and one of the easiest true metals to melt at just 419.5 °C — a candle flame territory. The other half of brass.",
  hint: "acid gnawing at it sometimes leaves a paler, softer metal in its place, more often than you'd expect",
  obtain: "Acid dissolving stone occasionally frees a fleck of zinc.",
});
def("MOLTEN_ZINC", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 6570, cond: 0.70, flow: 0.5, shimmer: true, hidden: true,
  defaultTemp: 480, label: "Molten zinc",
  colors: ["#dfe4ee", "#d3d8e2", "#ebf0fa"],
  freeze: { t: 380, to: "ZINC" },
  desc: "Liquid zinc — barely glowing, it melts so cool. Freezes back below 380 °C.",
  obtain: "Melt zinc past 419.5 °C — a modest fire is enough.",
});
def("BRASS", {
  cat: "Alloys", density: 8500, cond: 0.70, hidden: true,
  colors: ["#d4aa4a", "#c89e42", "#e0b656"],
  melt: { t: 930, to: "MOLTEN_BRASS" },
  desc: "Copper alloyed with zinc — real density ~8500 kg/m³, melting near 930 °C. Goldish, but no gold in it.",
  obtain: "Blend molten zinc into molten copper.",
});
def("BRONZE", {
  cat: "Alloys", density: 8800, cond: 0.55, hidden: true,
  colors: ["#a9773a", "#9d6c32", "#b58444"],
  melt: { t: 950, to: "MOLTEN_BRONZE" },
  desc: "Copper alloyed with tin — real density ~8800 kg/m³, melting near 950 °C. Harder than either metal alone, and the alloy an entire age of human history took its name from.",
  obtain: "Blend molten tin into molten copper.",
});
def("MOLTEN_BRONZE", {
  cat: "Molten", group: "Molten alloy", state: "liquid", density: 8300, cond: 0.50, flow: 0.4, shimmer: true, hidden: true,
  defaultTemp: 1020, label: "Molten bronze",
  colors: ["#ffb870", "#ffab5c", "#ffc584"],
  freeze: { t: 870, to: "BRONZE" },
  react: [{ with: ["MOLTEN_ZINC"], p: 0.015, to: "MOLTEN_GUNMETAL", otherTo: null }],
  desc: "Liquid bronze. Freezes back solid below 870 °C.",
  obtain: "Melt bronze past ~950 °C.",
});
def("MOLTEN_BRASS", {
  cat: "Molten", group: "Molten alloy", state: "liquid", density: 8000, cond: 0.65, flow: 0.45, shimmer: true, hidden: true,
  defaultTemp: 1000, label: "Molten brass",
  colors: ["#ffce70", "#ffc45c", "#ffd884"],
  freeze: { t: 850, to: "BRASS" },
  desc: "Liquid brass. Freezes back solid below 850 °C.",
  obtain: "Melt brass past ~930 °C.",
});
def("GUNMETAL", {
  cat: "Alloys", density: 8750, cond: 0.48, hidden: true,
  colors: ["#8a7854", "#7d6c4a", "#978460"],
  melt: { t: 1000, to: "MOLTEN_GUNMETAL" },
  desc: "Bronze with a little zinc worked in — real density ~8750 kg/m³. Tougher and more pressure-resistant than plain bronze, which is exactly why cannons, ship fittings and valves were cast from it for centuries.",
  obtain: "Blend molten zinc into molten bronze.",
});
def("MOLTEN_GUNMETAL", {
  cat: "Molten", group: "Molten alloy", state: "liquid", density: 8250, cond: 0.45, flow: 0.4, shimmer: true, hidden: true,
  defaultTemp: 1080, label: "Molten gunmetal",
  colors: ["#e0b878", "#d4ac68", "#ecc488"],
  freeze: { t: 920, to: "GUNMETAL" },
  desc: "Liquid gunmetal. Freezes back solid below 920 °C.",
  obtain: "Melt gunmetal past ~1000 °C, or blend molten zinc into molten bronze directly.",
});
def("ELECTRUM", {
  cat: "Alloys", density: 15500, cond: 0.95, hidden: true,
  colors: ["#e8d484", "#dcc878", "#f4e090"],
  melt: { t: 1010, to: "MOLTEN_ELECTRUM" },
  desc: "The natural gold-silver alloy the first coins were struck from, millennia before anyone could refine either metal pure.",
  obtain: "Blend molten gold into molten silver.",
});
def("MOLTEN_ELECTRUM", {
  cat: "Molten", group: "Molten alloy", state: "liquid", density: 14000, cond: 0.88, flow: 0.45, shimmer: true, hidden: true,
  defaultTemp: 1100, label: "Molten electrum",
  colors: ["#ffe491", "#ffda7d", "#ffeea5"],
  freeze: { t: 900, to: "ELECTRUM" },
  desc: "Liquid electrum. Freezes back solid below 900 °C.",
  obtain: "Melt electrum, or blend molten gold and silver directly.",
});
def("STERLING_SILVER", {
  cat: "Alloys", density: 10360, cond: 0.90, hidden: true,
  colors: ["#e2e4ea", "#d6d8de", "#eef0f6"],
  melt: { t: 893, to: "MOLTEN_STERLING_SILVER" },
  desc: "Silver alloyed with a touch of copper — real density ~10,360 kg/m³. Pure silver is too soft to hold an edge or a shape; this is the standard practically every real piece of silverware and jewellery actually uses.",
  obtain: "Blend molten copper into molten silver.",
});
def("MOLTEN_STERLING_SILVER", {
  cat: "Molten", group: "Molten alloy", state: "liquid", density: 9800, cond: 0.85, flow: 0.45, shimmer: true, hidden: true,
  defaultTemp: 950, label: "Molten sterling silver",
  colors: ["#f2f4f8", "#e6e8ee", "#fafcff"],
  freeze: { t: 820, to: "STERLING_SILVER" },
  desc: "Liquid sterling silver. Freezes back solid below 820 °C.",
  obtain: "Melt sterling silver past ~893 °C, or blend molten copper into molten silver directly.",
});
def("ROSE_GOLD", {
  cat: "Alloys", density: 15200, cond: 0.85, hidden: true,
  colors: ["#e8b8a0", "#dcaa90", "#f2c6b0"],
  melt: { t: 900, to: "MOLTEN_ROSE_GOLD" },
  desc: "Gold alloyed with copper — real density ~15,200 kg/m³. The copper is what gives it that warm pink cast, and lets it hold a shape gold alone is too soft for.",
  obtain: "Blend molten copper into molten gold.",
});
def("MOLTEN_ROSE_GOLD", {
  cat: "Molten", group: "Molten alloy", state: "liquid", density: 14600, cond: 0.80, flow: 0.45, shimmer: true, hidden: true,
  defaultTemp: 1000, label: "Molten rose gold",
  colors: ["#ffcfae", "#ffc39c", "#ffdbc0"],
  freeze: { t: 850, to: "ROSE_GOLD" },
  desc: "Liquid rose gold. Freezes back solid below 850 °C.",
  obtain: "Melt rose gold past ~900 °C, or blend molten copper into molten gold directly.",
});
def("AMALGAM", {
  cat: "Alloys", density: 13000, cond: 0.40, hidden: true,
  colors: ["#c9cdd6", "#bdc1ca", "#d5d9e2"],
  pyro: [{ t: 357, to: "GOLD", p: 0.02 }],
  desc: "Mercury dissolves gold and silver on contact into this soft paste — the ancient miner's trick. Roast it past mercury's 357 °C boiling point and the mercury steams away, leaving the precious metal behind.",
  obtain: "Touch liquid mercury to gold or silver.",
});
def("ALUMINUM", {
  cat: "Metals", density: 2700, cond: 0.88, hidden: true,
  colors: ["#d6dae2", "#cacfd8", "#e2e6ee"],
  melt: { t: 660, to: "MOLTEN_ALUMINUM" },
  react: [{ with: ["RUST"], p: 0.01, to: "THERMITE", otherTo: null }],
  desc: "Featherweight for a metal (real density 2700 kg/m³, melting at 660 °C) and an excellent conductor. Mixed intimately with rust it forms thermite — handle that thought with care.",
  obtain: "Acid leaches it out of clay — clay is aluminium silicate, this is real chemistry.",
});
def("MOLTEN_ALUMINUM", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 2375, cond: 0.80, flow: 0.5, shimmer: true, hidden: true,
  defaultTemp: 750, label: "Molten aluminium",
  colors: ["#e8ecf4", "#dce0e8", "#f4f8ff"],
  freeze: { t: 600, to: "ALUMINUM" },
  react: [
    { with: ["MOLTEN_COPPER"], p: 0.015, to: "MOLTEN_DURALUMIN", otherTo: null },
    { with: ["MOLTEN_MAGNESIUM"], p: 0.015, to: "MOLTEN_MAGNALIUM", otherTo: null },
  ],
  desc: "Liquid aluminium — light enough to float on molten iron. Freezes back below 600 °C.",
  obtain: "Melt aluminium past 660 °C.",
});
def("DURALUMIN", {
  cat: "Alloys", density: 2800, cond: 0.75, hidden: true,
  colors: ["#c8ccd4", "#bcc0c8", "#d4d8e0"],
  melt: { t: 630, to: "MOLTEN_DURALUMIN" },
  desc: "Aluminium hardened with a little copper — real density ~2800 kg/m³. Still featherlight, but far stronger than aluminium alone, which is exactly why real aircraft skins are built from it rather than pure aluminium.",
  obtain: "Blend molten copper into molten aluminium.",
});
def("MOLTEN_DURALUMIN", {
  cat: "Molten", group: "Molten alloy", state: "liquid", density: 2450, cond: 0.68, flow: 0.5, shimmer: true, hidden: true,
  defaultTemp: 700, label: "Molten duralumin",
  colors: ["#f0d8b0", "#e4cca0", "#fce4bc"],
  freeze: { t: 570, to: "DURALUMIN" },
  desc: "Liquid duralumin. Freezes back solid below 570 °C.",
  obtain: "Melt duralumin past ~630 °C, or blend molten copper into molten aluminium directly.",
});
def("MAGNALIUM", {
  cat: "Alloys", density: 2350, cond: 0.60, hidden: true,
  colors: ["#e0e2e6", "#d4d6da", "#eceef2"],
  melt: { t: 450, to: "MOLTEN_MAGNALIUM" },
  ign: 550, autoIgn: 550, fuel: 30,
  flame: ["#ffffff", "#f0f4ff", "#e0e8ff", "#ffffff"],
  desc: "Aluminium alloyed with magnesium — real density ~2350 kg/m³, and a real chemistry surprise: eutectic alloys often melt well below either parent metal, and this is a textbook case, melting hundreds of degrees under aluminium's own 660 °C. Burns fiercely white, the same reason real fireworks and flares are loaded with it.",
  obtain: "Melt magnesium fully submerged inside molten aluminium, completely sealed away from open air — expose it to air first and, exactly like real magnesium, it burns before it ever gets the chance to alloy.",
});
def("MOLTEN_MAGNALIUM", {
  cat: "Molten", group: "Molten alloy", state: "liquid", density: 2150, cond: 0.55, flow: 0.6, shimmer: true, hidden: true,
  defaultTemp: 500, label: "Molten magnalium",
  colors: ["#f0f2f6", "#e4e6ea", "#fafcff"],
  freeze: { t: 420, to: "MAGNALIUM" },
  ign: 550, autoIgn: 550, fuel: 30,
  flame: ["#ffffff", "#f0f4ff", "#e0e8ff", "#ffffff"],
  desc: "Liquid magnalium — still burns just as fiercely white as the solid. Freezes back below 420 °C.",
  obtain: "Melt magnalium past ~450 °C, or blend magnesium into molten aluminium directly.",
});
def("GALLIUM", {
  cat: "Metals", density: 5910, cond: 0.50, hidden: true,
  colors: ["#c4d2e0", "#b8c6d4", "#d0deec"],
  melt: { t: 30, to: "MOLTEN_GALLIUM" },
  desc: "The famous trick metal: real melting point 29.76 °C, so it melts in your hand — or on a warm afternoon. Solid gallium even floats on its own liquid, like ice on water.",
  obtain: "Acid working on zinc sometimes frees gallium — real gallium is a byproduct of zinc refining.",
});
def("MOLTEN_GALLIUM", {
  cat: "Molten", group: "Molten metal", state: "liquid", density: 6095, cond: 0.45, flow: 0.7, shimmer: true, hidden: true,
  defaultTemp: 35, label: "Molten gallium",
  colors: ["#d0dcec", "#c4d0e0", "#dce8f8"],
  freeze: { t: 25, to: "GALLIUM" },
  desc: "Liquid gallium — denser than its own solid (6095 vs 5910 kg/m³), one of the few substances besides water with that inversion.",
  obtain: "Warm gallium past 29.76 °C. A hot day suffices.",
});
def("SILICON", {
  cat: "Solids", density: 2330, cond: 0.60, hidden: true,
  colors: ["#4a4e5c", "#3f4350", "#555968", "#606476"],
  desc: "Real density 2330 kg/m³. Smelted from sand with carbon — the carbothermic reduction every real silicon plant runs, in a furnace hot enough to react them but too starved of air for the carbon to simply burn. The substrate of the information age.",
  obtain: "Press sand against coal or charcoal and heat them together past ~650 °C — hot, but below the point coal would simply catch fire.",
});
def("THERMITE", {
  cat: "Powders", state: "powder", density: 2900, cond: 0.25, hidden: true,
  ign: 550, autoIgn: 550, fuel: 60, burnTemp: 2800,
  flame: ["#ffffff", "#fff6d8", "#ffecb0", "#fffef0"],
  colors: ["#8a5a48", "#7e5040", "#966450"],
  desc: "Aluminium powder and iron oxide. Stubbornly hard to light — real thermite ignores matches and even burning paper — but once going it hits ~2800 °C, hot enough to weld railway track or cut a safe.",
  obtain: "Mix aluminium into rust.",
});

/* ---- petrochemistry: oil→gasoline/tar→plastic; acid side-chains ---- */
def("GASOLINE", {
  cat: "Liquids", state: "liquid", density: 750, cond: 0.12, flow: 0.95, shimmer: true, hidden: true,
  ign: 40, autoIgn: 280, fuel: 25,
  colors: ["#c9b45e", "#bda852", "#d5c06a"],
  desc: "The light fraction cracked off hot oil. Real autoignition 280 °C, but its flash point is far below freezing — any spark anywhere near it is enough.",
  obtain: "Heat oil gently, 150–290 °C, without flame — the light fractions distil off first.",
});
def("TAR", {
  cat: "Liquids", state: "liquid", density: 1150, cond: 0.12, flow: 0.08, shimmer: true, hidden: true,
  ign: 400, autoIgn: 500, fuel: 350,
  colors: ["#1e1a18", "#16120f", "#282220"],
  react: [{ with: ["CHLORINE_GAS"], p: 0.01, to: "PLASTIC", otherTo: null }],
  desc: "The heavy residue of overcooked oil — barely flows, burns forever once lit. React it with chlorine and you've essentially invented PVC.",
  obtain: "Cook oil past ~350 °C without igniting it — what won't distil, thickens.",
});
def("PLASTIC", {
  cat: "Solids", density: 950, cond: 0.04, hidden: true,
  melt: { t: 180, to: "TAR" },
  ign: 350, autoIgn: 450, fuel: 80,
  colors: ["#e8e8e2", "#dcdcd6", "#f4f4ee"],
  desc: "Polymer sheet. Light, insulating, floats on water, melts back to goo at fry-pan temperatures, and burns with evil smoke — all authentic.",
  obtain: "React tar with chlorine gas — the poor chemist's PVC synthesis.",
});
def("NITROGLYCERIN", {
  cat: "Liquids", state: "liquid", density: 1600, cond: 0.20, flow: 0.6, shimmer: true, hidden: true,
  ign: 50, autoIgn: 50, fuel: 5, explosive: 4,
  colors: ["#e8e0c8", "#dcd4bc", "#f4ecd4"],
  desc: "Real density 1600 kg/m³, and every bit as touchy as its reputation: 50 °C — a hot pavement — sets it off. Nobel tamed it into dynamite; you get the raw article.",
  obtain: "Let acid attack oil — nitration, approximately as Sobrero regretted discovering.",
});

/* ---- soap-making chain: ash→lye→soap→foam (real saponification) ---- */
def("LYE", {
  cat: "Liquids", state: "liquid", density: 1300, cond: 0.35, flow: 0.8, shimmer: true, hidden: true,
  colors: ["#d8dcc8", "#ccd0bc", "#e4e8d4"],
  react: [
    { with: ["OIL"], p: 0.01, to: null, otherTo: "SOAP" },
    { with: ["PLANT", "WOOD", "FUNGUS", "ALGAE"], p: 0.004, otherTo: null },
  ],
  desc: "Caustic potash water, leached from ashes the way every pre-industrial household did it. Dissolves organic matter — and turns fat into soap.",
  obtain: "Soak ash in water.",
});
def("SOAP", {
  cat: "Powders", state: "powder", density: 850, cond: 0.10, hidden: true,
  colors: ["#f0ead8", "#e4decc", "#fcf6e4"],
  react: [{ with: ["WATER"], p: 0.008, otherTo: "FOAM" }],
  desc: "Saponified fat. Floats (early soap ads made much of this), and works water into drifting foam.",
  obtain: "React lye with oil — saponification, the full three-step chain from ash.",
});
def("FOAM", {
  cat: "Gases", state: "gas", density: 1.0, cond: 0.02, shimmer: true, hidden: true,
  defaultLife: [200, 420], lifeTo: "EMPTY",
  colors: ["#f4f4f0", "#e8e8e4", "#fcfcf8"],
  desc: "Soap bubbles — almost exactly air-density, so they drift rather than rise, and pop away to nothing.",
  obtain: "Work soap into water.",
});
def("BLEACH", {
  cat: "Liquids", state: "liquid", density: 1110, cond: 0.30, flow: 0.9, shimmer: true, hidden: true,
  colors: ["#e2ecdc", "#d6e0d0", "#eef8e8"],
  react: [{ with: ["PLANT", "ALGAE", "FUNGUS", "MOSS", "VINE"], p: 0.008, otherTo: null }],
  desc: "Chlorine dissolved in water — real household bleach, real density 1110 kg/m³. Ruthless against every living thing on this list.",
  obtain: "Bubble chlorine gas through water.",
});
def("ETHANOL", {
  cat: "Liquids", state: "liquid", density: 789, cond: 0.15, flow: 0.95, shimmer: true, hidden: true,
  ign: 20, autoIgn: 363, fuel: 30,
  flame: ["#9fc0ff", "#b8d2ff", "#8aa8f0", "#cfe0ff"],
  colors: ["#e6e2d6", "#dad6ca", "#f2eee2"],
  react: [{ with: ["EMPTY"], p: 0.0008, to: "VINEGAR", otherTo: null }],
  desc: "Real density 789 kg/m³, real autoignition 363 °C, and the famous nearly-invisible pale blue flame. Floats on water; mixes in reality, but allow us this one. Left open to the air, it sours.",
  hint: "left breathing open air rather than sealed away, it turns sour rather than staying itself",
  obtain: "Let fungus work on plant matter — fermentation, ten millennia old.",
});
def("VINEGAR", {
  cat: "Liquids", state: "liquid", density: 1010, cond: 0.20, flow: 0.9, shimmer: true, hidden: true,
  colors: ["#d8cf9a", "#cdc38c", "#e3daa8"],
  desc: "Dilute acetic acid — real density ~1010 kg/m³. The same acetous fermentation that turns an open bottle of wine to vinegar: airborne bacteria oxidising ethanol a second time.",
  obtain: "Leave ethanol open to the air — given oxygen, it ferments a second time, wine into vinegar.",
});

/* ---- atmosphere & combustion science ---- */
def("OXYGEN", {
  cat: "Gases", state: "gas", density: 1.43, cond: 0.02, shimmer: true, hidden: true,
  colors: ["#c8e0f0", "#bcd4e4", "#d4ecfc"],
  react: [{ with: ["LIQUID_NITROGEN"], p: 0.02, to: "LIQUID_OXYGEN" }],
  desc: "Real density 1.43 kg/m³ — heavier than air, which surprises people. Any fire that finds it burns hotter and longer; liquefies against something cryogenic.",
  obtain: "Radiolysis again: irradiated water splits into hydrogen AND oxygen — collect both.",
});
def("OZONE", {
  cat: "Gases", state: "gas", density: 2.14, cond: 0.02, shimmer: true, hidden: true,
  defaultLife: [400, 900], lifeTo: "OXYGEN",
  colors: ["#a8c8e8", "#9cbcdc", "#b4d4f4"],
  desc: "Three-atom oxygen, real density 2.14 kg/m³. Unstable — it relaxes back to ordinary oxygen on its own — and as toxic to plants as the smog warnings say.",
  obtain: "Irradiate oxygen. The sharp smell after a thunderstorm is this exact reaction.",
});
def("HELIUM", {
  cat: "Gases", state: "gas", density: 0.18, cond: 0.05, shimmer: true, hidden: true,
  colors: ["#f0e8d8", "#e4dccc", "#fcf4e4"],
  desc: "Real density 0.18 kg/m³ — nothing but hydrogen is lighter, and unlike hydrogen it cannot burn, ever. Utterly inert.",
  obtain: "Uranium's alpha particles ARE helium nuclei — park near a lump and wait. Every helium balloon on Earth was filled by radioactive decay.",
});
def("ARGON", {
  cat: "Gases", state: "gas", density: 1.784, cond: 0.018, shimmer: true, hidden: true,
  colors: ["#e8ecec", "#dce0e0", "#f2f6f6"],
  desc: "Real density 1.784 kg/m³ — heavier than air, so it pools low. Almost a full percent of the atmosphere, and so inert it's what real incandescent bulbs are filled with, precisely because it won't react with the white-hot filament.",
  obtain: "Chill ordinary air against liquid nitrogen — cold enough, for long enough, and argon condenses out of it first.",
});
def("NEON", {
  cat: "Gases", state: "gas", density: 0.9, cond: 0.02, shimmer: true, hidden: true,
  colors: ["#ffcdb8", "#ffb89c", "#ffe0d0"],
  desc: "Colourless and totally inert in reality — tinted here as a nod to the famous reddish-orange glow it gives off under electrical discharge, the original neon sign. Just eighteen parts per million of the air, far scarcer than argon.",
  obtain: "Chill ordinary air against liquid nitrogen for a long time — neon condenses out too, just far more rarely than argon.",
});
def("FLUORINE_GAS", {
  cat: "Gases", state: "gas", density: 1.7, cond: 0.02, shimmer: true, hidden: true,
  defaultLife: [200, 380], label: "Fluorine gas",
  colors: ["#e8f0a0", "#dce894", "#f0f8ac"],
  react: [{ with: ["GLASS", "MOLTEN_GLASS"], p: 0.03, to: null, otherTo: null }],
  desc: "Pale yellow and the most reactive element that exists — real fluorine was the last halogen anyone managed to isolate, because it attacks almost any container trying to hold it. The one gas here that eats straight through glass, the same way hydrofluoric acid does in reality.",
  obtain: "Crush stone under genuinely extreme heat — fluorite, its real ore, breaks down and the fluorine escapes as gas.",
});
def("CARBON_MONOXIDE", {
  cat: "Gases", state: "gas", density: 1.15, cond: 0.02, shimmer: true, hidden: true,
  ign: 610, autoIgn: 610, fuel: 5,
  flame: ["#6a8af0", "#5a7ae0", "#7a9aff"],
  label: "Carbon monoxide",
  colors: ["#b0aca8", "#a4a09c", "#bcb8b4"],
  desc: "Incomplete combustion's invisible killer, real density 1.15 kg/m³. Itself flammable — it burns blue (real autoignition 609 °C) and finishes the job, becoming CO₂.",
  obtain: "Starve a fire — a smothering, dying flame sometimes exhales this instead of CO₂.",
});
def("SULFUR_DIOXIDE", {
  cat: "Gases", state: "gas", density: 2.6, cond: 0.02, shimmer: true, hidden: true,
  label: "Sulfur dioxide",
  colors: ["#d8d0a8", "#ccc49c", "#e4dcb4"],
  react: [{ with: ["WATER", "SALTWATER"], p: 0.008, to: null, otherTo: "ACID" }],
  desc: "Burnt sulfur's choking exhaust, real density 2.6 kg/m³. Meets water and turns it acidic — this is, quite literally, how acid rain works.",
  obtain: "Catch a lava pool outgassing — real volcanoes are Earth's biggest SO₂ source — or burn sulfur once you have it.",
});
def("LIQUID_OXYGEN", {
  cat: "Liquids", state: "liquid", density: 1141, cond: 0.30, flow: 0.75, shimmer: true, hidden: true,
  defaultTemp: -190, label: "Liquid oxygen",
  boil: { t: -183, to: "OXYGEN" },
  colors: ["#b8d8f4", "#acccE8".toLowerCase(), "#c4e4ff"],
  desc: "Pale blue cryogenic liquid, real density 1141 kg/m³ — denser than water. Every rocket's favourite oxidiser, and around open flame it behaves like one.",
  obtain: "Chill oxygen gas against liquid nitrogen — nitrogen boils 13 degrees colder, so it can.",
});

/* ---- water states & volcanism ---- */
def("SLUSH", {
  cat: "Powders", state: "powder", density: 800, cond: 0.20, hidden: true,
  defaultTemp: 0,
  melt: { t: 2, to: "WATER" }, freeze: { t: -2, to: "ICE" },
  colors: ["#cfe4ee", "#c3d8e2", "#dbf0fa"],
  desc: "Half-melted snow — the miserable in-between state. Two degrees either way decides what it becomes.",
  obtain: "Let snow meet liquid water.",
});
def("PUMICE", {
  cat: "Solids", state: "solid", density: 900, cond: 0.08, hidden: true,
  melt: { t: 1000, to: "LAVA" },
  colors: ["#b0a8a0", "#a49c94", "#bcb4ac"],
  desc: "Lava foamed by escaping gas — real pumice is the only rock that floats on water, and so does this.",
  obtain: "Blast lava with steam as it cools — the vapour froths it.",
});

/* ---- gems & exotics ---- */
def("AMETHYST", {
  cat: "Solids", density: 2650, cond: 0.15, hidden: true,
  melt: { t: 1600, to: "MOLTEN_GLASS" },
  colors: ["#9a6ac8", "#8e5ebc", "#a676d4", "#7a4aa8"],
  desc: "Irradiated quartz — real amethyst's purple genuinely comes from natural radiation working on iron traces in the crystal. Yours just formed a few million times faster.",
  obtain: "Irradiate glass and be patient.",
});
def("PLASMA", {
  cat: "Special", state: "energy", density: 0.05, cond: 0.05, hidden: true,
  shimmer: true, defaultTemp: 12000,
  colors: ["#c8b8ff", "#e8e0ff", "#a890ff", "#ffffff"],
  desc: "The fourth state of matter — gas so hot its atoms tear apart. Any gas past roughly 8000 °C converts; below ~3000 °C it recombines into nothing at all.",
  obtain: "Superheat any gas past ~8000 °C. Nova-grade explosions in open air do it incidentally.",
});

/* =====================================================================
 * LIFE EXPANSION — an evolutionary tree. Organisms are data-driven via
 * a `bio` block (spread / toxic / adapt / emit / radiotroph) so one
 * generic updater drives them all. Adaptation is the theme: plants that
 * survive salt, fire, cold or radiation mutate into specialists that
 * thrive on the very thing that would have killed them — all grounded in
 * real biology (halophytes, serotiny, lichen symbiosis, and the genuine
 * radiotrophic fungi that colonised Chernobyl's reactor).
 * ===================================================================== */

/* ---- fungal branch: fungus → mushroom → spore → fungus ---- */
def("MUSHROOM", {
  cat: "Life", density: 350, cond: 0.06, hidden: true,
  ign: 220, autoIgn: 400, fuel: 15,
  colors: ["#c88a6a", "#bc7e60", "#d49678", "#a86a50"],
  bio: { emit: [{ to: "SPORE", p: 0.01, dir: -1 }] },
  desc: "A fruiting body pushed up by a fungal mat. Casts spores on the wind to seed new colonies.",
  obtain: "Let fungus sit and mature undisturbed.",
});
def("SPORE", {
  cat: "Life", state: "gas", density: 1.5, cond: 0.02, shimmer: true, hidden: true,
  defaultLife: [200, 500], lifeTo: "EMPTY",
  colors: ["#d8c8b0", "#ccbca4", "#e4d4bc"],
  bio: { sprout: { to: "FUNGUS", on: ["WOOD", "PLANT", "DIRT", "MUD"], p: 0.08 } },
  desc: "Airborne fungal seed, drifting almost weightless. Where it settles on something dead or damp, rot begins.",
  obtain: "A mature mushroom throws them off.",
});
def("LICHEN", {
  cat: "Life", density: 300, cond: 0.06, hidden: true,
  ign: 260, autoIgn: 480, fuel: 12,
  colors: ["#9aa87a", "#8e9c70", "#a6b486", "#7e8c64"],
  bio: { spread: [{ into: "LICHEN", on: ["STONE", "BRICK", "GRAVEL", "SANDSTONE"], p: 0.0008 }] },
  desc: "Not one organism but two — a fungus farming an alga inside itself, the textbook symbiosis. Together they colonise bare rock nothing else can, and barely notice the cold.",
  obtain: "Bring fungus and algae into contact — neither survives such places alone.",
});

/* ---- aquatic branch: algae → kelp / plankton, coral already exists ---- */
def("KELP", {
  cat: "Life", density: 950, cond: 0.10, hidden: true,
  ign: 260, autoIgn: 480, fuel: 15,
  colors: ["#3a6b4a", "#346040", "#427a54", "#2e5638"],
  bio: { spread: [{ into: "KELP", on: ["SALTWATER"], p: 0.006, up: true }] },
  desc: "Algae that learned to build. It climbs upward through salt water in long fronds, reaching for the light.",
  obtain: "Let algae settle into deep salt water.",
});
def("PLANKTON", {
  cat: "Life", state: "powder", density: 1005, cond: 0.10, hidden: true,
  ign: 250, autoIgn: 450, fuel: 8,
  colors: ["#4a8a6a", "#448060", "#529674", "#3e7658"],
  bio: { spread: [{ into: "PLANKTON", on: ["WATER", "SALTWATER"], p: 0.004 }] },
  desc: "A green haze of drifting microbes, just denser than the water it clouds. The base of every food web there is.",
  obtain: "Irradiate algae — most dies, but some scatters into free-drifting cells.",
});

/* ---- flowering branch: plant → flower → pollen / nectar → seed ---- */
def("FLOWER", {
  cat: "Life", density: 380, cond: 0.08, hidden: true,
  ign: 240, autoIgn: 500, fuel: 18,
  colors: ["#e86a9a", "#f07ba8", "#dc5c8c", "#ffd24a"],
  bio: { emit: [{ to: "POLLEN", p: 0.008, dir: -1 }, { to: "NECTAR", p: 0.003, dir: 1 }] },
  desc: "A plant come into bloom. Casts pollen to the wind and beads nectar at its base.",
  hint: "a mutant bloom with an appetite for its own kind is rumoured to lurk in the rays",
  obtain: "Let a well-watered plant mature.",
});
def("POLLEN", {
  cat: "Life", state: "gas", density: 1.6, cond: 0.02, shimmer: true, hidden: true,
  defaultLife: [150, 400], lifeTo: "EMPTY",
  colors: ["#f0d860", "#e8cc54", "#f8e46c"],
  bio: { sprout: { to: "SEED", on: ["DIRT", "MUD", "WATER"], p: 0.05 } },
  desc: "Golden dust adrift on the air. Where it settles on damp earth, a new seed takes.",
  obtain: "A flower in bloom releases it.",
});
def("NECTAR", {
  cat: "Life", state: "liquid", density: 1200, cond: 0.15, flow: 0.5, shimmer: true, hidden: true,
  ign: 260, autoIgn: 460, fuel: 20,
  colors: ["#f0b83a", "#e8ae32", "#f8c242"],
  desc: "Sweet, syrupy and slow-flowing — real nectar is denser than water. Ferments readily into something stronger.",
  hint: "sweetness left to the rot ferments into something stronger; left instead to open air, it remembers it was once a crystal",
  react: [
    { with: ["FUNGUS"], p: 0.02, to: "ETHANOL" },
    { with: ["EMPTY"], p: 0.00004, to: "SUGAR", otherTo: null },
  ],
  obtain: "A blooming flower beads it at the base.",
});

/* ---- adaptation branch: survive a stressor, become a specialist ---- */
def("MANGROVE", {
  cat: "Life", density: 550, cond: 0.07, hidden: true,
  ign: 280, autoIgn: 560, fuel: 40, burnAsh: true,
  colors: ["#5a7a3a", "#547034", "#648442", "#4a6830"],
  bio: { spread: [{ into: "MANGROVE", on: ["SALTWATER"], p: 0.004 }] },
  desc: "A plant that made its peace with the sea — a halophyte, thriving in the salt water that poisons its ancestors.",
  obtain: "Keep a plant against salt water long enough and, rarely, it adapts.",
});
def("CACTUS", {
  cat: "Life", density: 700, cond: 0.08, hidden: true,
  ign: 320, autoIgn: 600, fuel: 25,
  colors: ["#4a8850", "#447c4a", "#529458", "#3e7042"],
  bio: { stores: "WATER" },
  desc: "A plant that learned to hoard. Toughened against heat and drought, it holds water inside — cut it open and the water spills out.",
  obtain: "Bake a plant in dry heat — the survivors adapt.",
});
def("EMBERWOOD", {
  cat: "Life", density: 720, cond: 0.06, hidden: true,
  ign: 300, autoIgn: 600, fuel: 120, burnAsh: true,
  colors: ["#7a4a2a", "#6e4224", "#864e30", "#5e3a20"],
  bio: { serotiny: "EMBERSEED" },
  desc: "A tree that turned fire to its own ends — a serotinous species, exactly like the lodgepole pines that only reseed in a wildfire. Burning it doesn't end it; it scatters the next generation.",
  obtain: "A plant that survives a brush with fire's heat, without quite catching, hardens into it.",
});
def("EMBERSEED", {
  cat: "Life", state: "powder", density: 640, cond: 0.08, hidden: true,
  colors: ["#8a5a30", "#7e522a", "#966238"],
  bio: { sprout: { to: "EMBERWOOD", on: ["DIRT", "MUD", "ASH", "SAND"], p: 0.06, primeHeat: 50 } },
  desc: "A fire-locked seed. It will not germinate until heat cracks it open — so it waits, sometimes for years, for the flames that clear its rivals away.",
  hint: "this seed sleeps until fire wakes it",
  obtain: "Emberwood scatters them when it burns.",
});
def("FROSTMOSS", {
  cat: "Life", density: 320, cond: 0.06, hidden: true,
  defaultTemp: -5,
  ign: 280, autoIgn: 520, fuel: 10,
  colors: ["#8aa8a0", "#7e9c94", "#96b4ac", "#a8c4bc"],
  bio: { spread: [{ into: "FROSTMOSS", on: ["ICE", "SNOW", "SLUSH", "STONE"], p: 0.0016, coldOnly: -2 }] },
  desc: "A moss that thrives where others freeze — real Arctic mosses photosynthesise below zero. Creeps across ice and cold stone alike.",
  obtain: "Leave moss in the freezing cold until it hardens to the life.",
});
def("BLIGHTBLOOM", {
  cat: "Life", density: 420, cond: 0.08, hidden: true,
  radioFeed: true,
  colors: ["#7ac83a", "#6eb832", "#88d84a", "#a0e85c"],
  bio: { spread: [{ into: "BLIGHTBLOOM", on: ["EMPTY"], p: 0.002, nearRadioactive: true }] },
  desc: "The strangest survivor of all: a plant that stopped merely enduring radiation and started eating it. A real radiotrophic organism — the exact trick the black fungi of Chernobyl pulled — it drinks the rays that wither everything else and glows greener for it.",
  obtain: "Irradiate a plant relentlessly — almost all wither, but one in a great many mutates to feed on the rays instead.",
});
def("CARNIFLORA", {
  cat: "Life", density: 500, cond: 0.08, hidden: true,
  ign: 250, autoIgn: 520, fuel: 25,
  colors: ["#7a2a4a", "#702444", "#843052", "#a03a2a"],
  bio: { devour: ["PLANT", "ALGAE", "FUNGUS", "SEED", "MOSS", "MUSHROOM", "PLANKTON", "SPORE"] },
  desc: "A carnivore turned predator on its own kingdom. It reaches for any lesser green thing nearby and consumes it, spreading into the space left behind.",
  obtain: "Irradiate a flower — the mutation is rare, and hungry.",
});
def("BATTERY", {
  cat: "Technology", group: "Batteries", label: "24V Battery",
  density: 1e9, cond: 0.2, conduct: 1.0, voltage: 24,
  colors: ["#d94e4e", "#c43b3b"],
  desc: "Constant +24 V DC power source. Connect to Ground through a load to drive current.",
});
def("LOW_VOLT_BATTERY", {
  cat: "Technology", group: "Batteries", label: "1.5V Cell",
  density: 1e9, cond: 0.2, conduct: 1.0, voltage: 1.5,
  colors: ["#4ea8d9", "#3b8ec4"],
  desc: "Low-voltage 1.5 V alkaline cell. Safe for delicate circuits without overheating thin wires.",
});
def("HIGH_VOLT_BATTERY", {
  cat: "Technology", group: "Batteries", label: "120V HV Battery",
  density: 1e9, cond: 0.2, conduct: 1.0, voltage: 1e9,
  colors: ["#e8a838", "#d4942a"],
  desc: "High-voltage 120 V DC bank. Drives heavy current through resistive loads, water, and electromagnets.",
});
def("GROUND", {
  cat: "Technology", density: 1e9, cond: 0.5, conduct: 1.0,
  colors: ["#3a6b4c", "#2d573d"],
  desc: "0 V earth sink. Completes electrical circuits so current flows.",
});
def("TRANSISTOR", {
  cat: "Technology", density: 1e9, cond: 0.3, conduct: 0.95,
  colors: ["#4a6fa5", "#3b5984"],
  desc: "Semiconductor switch: conducts between opposite sides only when energized above 25 V by a control line.",
});
def("VALVE", {
  cat: "Technology", density: 1e9, cond: 0.2, conduct: 0.8,
  colors: ["#7a6248", "#66513b"],
  desc: "Electromechanical gate: solid barrier when unpowered; opens to let fluids and powders pass when energized (> 25 V).",
});
def("ELECTROMAGNET", {
  cat: "Technology", density: 1e9, cond: 0.4, conduct: 0.9,
  colors: ["#b86b35", "#9e5929"],
  desc: "Draws nearby iron, steel, and molten metal toward itself whenever current flows through it.",
});
def("THERMOCOUPLE", {
  cat: "Technology", density: 1e9, cond: 0.3, conduct: 0.9,
  colors: ["#8e6bbf", "#7856a6"],
  desc: "Seebeck generator: produces voltage directly from the temperature difference across its sides.",
});

const EMPTY = E.EMPTY, WALL = E.WALL;
const NELEM = ELEMENTS.length;
// conductHeat() reads every cell's conductivity twice a frame, over the
// full grid (independent of how much is actually happening) — a flat
// typed-array lookup by id is dramatically cheaper there than the
// ELEMENTS[cells[i]].cond property access it replaces, since V8 has to
// re-check the object's shape on every single property read.
const COND_BY_ID = new Float32Array(NELEM);
for (const el of ELEMENTS) COND_BY_ID[el.id] = el.cond;

// pre-parse colors to RGB triples
const hexToRgb = c => [
  parseInt(c.slice(1, 3), 16),
  parseInt(c.slice(3, 5), 16),
  parseInt(c.slice(5, 7), 16),
];
for (const el of ELEMENTS) {
  el.rgb = el.colors.map(hexToRgb);
}

// Flame-test colours: fuels with a `flame` palette burn in their own
// colour, like a real flame test. The palette index rides along in the
// fire cell's aux bits 3-7 (bits 0-2 hold the existing burn flags).
const FLAME_PALETTES = [null];
for (const el of ELEMENTS) {
  if (el.flame) {
    el.flameIdx = FLAME_PALETTES.length;
    FLAME_PALETTES.push(el.flame.map(hexToRgb));
  } else {
    el.flameIdx = 0;
  }
}

// pre-resolve data-driven contact reactions: name lists -> id Sets.
// p4 = per-frame probability compensated for sampling one random
// neighbour instead of checking all four (see processReact).
for (const el of ELEMENTS) {
  if (el.react) {
    for (const r of el.react) {
      r.withIds = new Set(r.with.map(n => E[n]));
      r.p4 = Math.min(1, r.p * 4);
    }
  }
  if (el.pyro) el.pyroMin = Math.min(...el.pyro.map(p => p.t));
  if (el.bio) {
    const b = el.bio;
    if (b.spread) for (const s of b.spread) s.onIds = new Set(s.on.map(n => E[n]));
    if (b.sprout) b.sprout.onIds = new Set(b.sprout.on.map(n => E[n]));
    if (b.devour) b.devourIds = new Set(b.devour.map(n => E[n]));
  }
  if (el.sprout) el.sprout.onIds = new Set(el.sprout.on.map(n => E[n]));
}
const idOf = name => E[name];


const getStoneAcidByproducts = () => [
  { element: E.SULFUR, weight: 100 },  
  { element: E.ZINC,   weight: 40 },
  { element: E.TIN,    weight: 40 },
  { element: E.TOPAZ,  weight: 2 },
];

const getStoneWaterByproducts = () => [  
  { element: E.SAND,           weight: 300 },
  { element: E.TIN,            weight: 6   },
  { element: E.TOPAZ,          weight: 5   },
  { element: E.IMPERIAL_TOPAZ, weight: 1   },
  { element: E.EMERALD,        weight: 4   },
  { element: E.SAPHIRE,        weight: 3   },
  { element: E.RUBY,           weight: 3   },
  { element: E.DIAMOND,        weight: 1   },
];

const getBasaltWaterByproducts = () => [  
  { element: E.SAND,    weight: 200 },
  { element: E.TOPAZ,   weight: 9   },
  { element: E.EMERALD, weight: 10  },
  { element: E.SAPHIRE, weight: 10  },
  { element: E.RUBY,    weight: 10  },
  { element: E.GARNET,  weight: 6   },
  { element: E.DIAMOND, weight: 3   },
];

const TOTAL_STONE_ACID_WEIGHT   = getStoneAcidByproducts().reduce((s, x) => s + x.weight, 0);   // 182
const TOTAL_STONE_WATER_WEIGHT  = getStoneWaterByproducts().reduce((s, x) => s + x.weight, 0);  // 323
const TOTAL_BASALT_WATER_WEIGHT = getBasaltWaterByproducts().reduce((s, x) => s + x.weight, 0); // 258


// Realistic relative electrical conductivities (0 = insulator, 1 = silver)
const REAL_CONDUCTIVITY = {
  SILVER: 0.99, MOLTEN_SILVER: 0.92,
  COPPER: 0.98, MOLTEN_COPPER: 0.90,
  GOLD: 0.94,   MOLTEN_GOLD: 0.86,
  ELECTRUM: 0.90, ROSE_GOLD: 0.91, STERLING_SILVER: 0.95,
  ALUMINUM: 0.88, MOLTEN_ALUMINUM: 0.80, DURALUMIN: 0.84, MAGNALIUM: 0.82,
  MAGNESIUM: 0.83, CALCIUM: 0.85, SODIUM: 0.84, POTASSIUM: 0.80, LITHIUM: 0.78,
  TUNGSTEN: 0.72, MOLTEN_TUNGSTEN: 0.65,
  ZINC: 0.74, BRASS: 0.76, BRONZE: 0.70, GUNMETAL: 0.68,
  METAL: 0.62, MOLTEN_METAL: 0.55, // Iron
  PLATINUM: 0.61, MOLTEN_PLATINUM: 0.54,
  TIN: 0.58, PEWTER: 0.54,
  STEEL: 0.56, MOLTEN_STEEL: 0.50,
  LEAD: 0.42, MOLTEN_LEAD: 0.36,
  TITANIUM: 0.35, TITANIUM_ALLOY: 0.32,
  MERCURY: 0.45, SOLID_MERCURY: 0.52,
  GRAPHITE: 0.25,
  SILICON: 0.12, // Semiconductor
  COAL: 0.05, CHARCOAL: 0.04,
  ACID: 0.14, LYE: 0.12, SALTWATER: 0.08,
  WATER: 0.002, // Pure water is nearly an insulator; requires high V to electrolyze
  PLASMA: 0.10,

};

for (const [name, c] of Object.entries(REAL_CONDUCTIVITY)) {
  if (E[name] !== undefined) ELEMENTS[E[name]].conduct = c;
}

// Dielectric breakdown strength (Volts per cell) & thermal resistance coefficient (/ °C)
const DIELECTRIC_BREAKDOWN = {
  NEON: 35,          // Low breakdown voltage — glows & ionizes easily (neon lamps!)
  ARGON: 55,         // Inert filler gas, lower breakdown than air
  HELIUM: 65,
  EMPTY: 110,        // Air (~3 kV/mm scaled to gameplay cells; 120V HV Battery arcs 1–2 px!)
  STEAM: 90,         // Humid air breaks down easier than dry air
  WATER: 180,
  SALTWATER: 95,
  OIL: 450,          // Transformer oil — high dielectric strength!
  GLASS: 800,
  RUBBER: 1200,
  PLASTIC: 1000,
  DIAMOND: 2500,
};

for (const [name, v] of Object.entries(DIELECTRIC_BREAKDOWN)) {
  if (E[name] !== undefined) ELEMENTS[E[name]].breakdown = v;
}

// Default thermal resistance coefficients by material class
for (const el of ELEMENTS) {
  if (!el.conduct) continue;
  if (el.id === E.SILICON || el.id === E.COAL || el.id === E.CHARCOAL ||
      el.id === E.WATER || el.id === E.SALTWATER || el.id === E.ACID || el.id === E.LYE) {
    el.tempCoeff = -0.003; // NTC: conducts better when hot
  } else if (el.id !== E.PLASMA && el.id !== E.GRAPHITE) {
    el.tempCoeff = 0.0035; // PTC: metals increase resistance as they heat up
  }
}


/* ---------------------------------------------------------------------
 * Discovery system (infinite-craft style)
 * ------------------------------------------------------------------- */
const SAVE_KEY = "powderworks_discovered_v1";
const discovered = new Set();
for (const el of ELEMENTS) if (!el.hidden) discovered.add(el.id);
try {
  const saved = JSON.parse(localStorage.getItem(SAVE_KEY) || "[]");
  for (const name of saved) if (E[name] !== undefined) discovered.add(E[name]);
} catch (e) { /* fresh start */ }

function saveDiscoveries() {
  const names = [...discovered].map(id => ELEMENTS[id].name)
    .filter(n => ELEMENTS[E[n]].hidden);
  try { localStorage.setItem(SAVE_KEY, JSON.stringify(names)); } catch (e) {}
}

function discover(id) {
  if (discovered.has(id)) return false;
  discovered.add(id);
  saveDiscoveries();
  const cat = ELEMENTS[id].cat;
  if (cat) {
    activeCat = cat;
    for (const t of tabsEl.children) t.classList.toggle("active", t.textContent === cat);
  }
  buildPalette(id);
  updateDiscoveryCount();
  if (!document.getElementById("codex-panel").classList.contains("hidden")) buildCodex();
  toast(`New element discovered: <b>${ELEMENTS[id].label}</b> — added to your palette!`);
  return true;
}

/* ---------------------------------------------------------------------
 * Cell helpers
 * ------------------------------------------------------------------- */
// Standard atmospheric composition in parts-per-255 (199 + 53 + 2 + 1 = 255)
let AIR_RECIPE = null;
function getAirRecipe() {
  if (!AIR_RECIPE) {
    AIR_RECIPE = [
      [E.NITROGEN_GAS, 199], // ~78.0%
      [E.OXYGEN, 53],        // ~20.8%
      [E.ARGON, 2],          // ~0.8%
      [E.CO2_GAS, 1],        // ~0.4%
    ];
  }
  return AIR_RECIPE;
}

// Recomputes dominant element ID (`cells[i]`) and weighted base RGB (`baseR/G/B[i]`)
function syncCellCache(i) {
  const base = i * MAX_SLOTS;
  let maxF = 0, dom = 0;
  let rSum = 0, gSum = 0, bSum = 0, totalF = 0;
  const nVal = noise[i];

  for (let s = 0; s < MAX_SLOTS; s++) {
    const f = compFrac[base + s];
    if (f === 0) continue;
    const id = compId[base + s];
    if (f > maxF) { maxF = f; dom = id; }
    const el = ELEMENTS[id];
    const rgb = el.rgb[nVal % el.rgb.length];
    rSum += rgb[0] * f;
    gSum += rgb[1] * f;
    bSum += rgb[2] * f;
    totalF += f;
  }

  cells[i] = dom;
  if (totalF === 0) {
    baseR[i] = 0; baseG[i] = 0; baseB[i] = 0;
  } else {
    // Low-density clear gases blend subtly against vacuum so air isn't an opaque wall
    const domEl = ELEMENTS[dom];
    const alpha = (domEl.gasOpacity !== undefined) ? domEl.gasOpacity : 1.0;
    baseR[i] = ((rSum / totalF) * alpha) | 0;
    baseG[i] = ((gSum / totalF) * alpha) | 0;
    baseB[i] = ((bSum / totalF) * alpha) | 0;
  }
}

// Sets a cell to a 100% pure element (or VACUUM if id === 0)
function setCell(i, id, t) {
  const el = ELEMENTS[id];
  const base = i * MAX_SLOTS;

  if (id === E.AIR_BRUSH) {
    setMixture(i, getAirRecipe(), t);
    return;
  }

  compId[base] = id;
  compFrac[base] = id === EMPTY ? 0 : 255;
  for (let s = 1; s < MAX_SLOTS; s++) {
    compId[base + s] = EMPTY;
    compFrac[base + s] = 0;
  }

  temp[i] = (t !== undefined) ? t : (el.defaultTemp !== undefined ? el.defaultTemp : AMBIENT);
  aux[i] = 0;
  life[i] = el.defaultLife
    ? el.defaultLife[0] + (rand() * (el.defaultLife[1] - el.defaultLife[0])) | 0
    : 0;
  syncCellCache(i);
}

// Sets a cell to an explicit list of [id, partsOutOf255] pairs
function setMixture(i, pairs, t) {
  const base = i * MAX_SLOTS;
  let slot = 0;
  for (const [id, frac] of pairs) {
    if (slot >= MAX_SLOTS || frac <= 0) continue;
    compId[base + slot] = id;
    compFrac[base + slot] = frac;
    slot++;
  }
  for (; slot < MAX_SLOTS; slot++) {
    compId[base + slot] = EMPTY;
    compFrac[base + slot] = 0;
  }
  if (t !== undefined) temp[i] = t;
  aux[i] = 0;
  life[i] = 0;
  syncCellCache(i);
}

function clearCell(i) {
  const base = i * MAX_SLOTS;
  for (let s = 0; s < MAX_SLOTS; s++) {
    compId[base + s] = EMPTY;
    compFrac[base + s] = 0;
  }
  cells[i] = EMPTY;
  baseR[i] = 0; baseG[i] = 0; baseB[i] = 0;
  life[i] = 0;
  aux[i] = 0;
}

// Returns fraction (0..255) of `targetId` inside cell `i`
function getSpeciesFrac(i, targetId) {
  const base = i * MAX_SLOTS;
  for (let s = 0; s < MAX_SLOTS; s++) {
    if (compFrac[base + s] > 0 && compId[base + s] === targetId) return compFrac[base + s];
  }
  return 0;
}

// Transfers `amount` (0..255) of `speciesId` from cell `src` into cell `dst` (merges slots)
function transferSpecies(src, dst, speciesId, amount) {
  if (amount <= 0) return 0;
  const sBase = src * MAX_SLOTS;
  const dBase = dst * MAX_SLOTS;

  let srcSlot = -1;
  for (let s = 0; s < MAX_SLOTS; s++) {
    if (compFrac[sBase + s] > 0 && compId[sBase + s] === speciesId) { srcSlot = s; break; }
  }
  if (srcSlot === -1) return 0;

  const actual = Math.min(amount, compFrac[sBase + srcSlot]);
  let dstSlot = -1, emptySlot = -1;
  for (let s = 0; s < MAX_SLOTS; s++) {
    if (compFrac[dBase + s] > 0 && compId[dBase + s] === speciesId) { dstSlot = s; break; }
    if (compFrac[dBase + s] === 0 && emptySlot === -1) emptySlot = s;
  }
  if (dstSlot === -1) dstSlot = emptySlot;
  if (dstSlot === -1) return 0; // destination all 4 slots full

  compFrac[sBase + srcSlot] -= actual;
  if (compFrac[sBase + srcSlot] === 0) compId[sBase + srcSlot] = EMPTY;

  compId[dBase + dstSlot] = speciesId;
  compFrac[dBase + dstSlot] = Math.min(255, compFrac[dBase + dstSlot] + actual);

  syncCellCache(src);
  syncCellCache(dst);
  return actual;
}

function swap(i, j) {
  if (stamp[j] === frame && cells[j] !== EMPTY) return;
  const bi = i * MAX_SLOTS, bj = j * MAX_SLOTS;
  let t;
  for (let s = 0; s < MAX_SLOTS; s++) {
    t = compId[bi + s]; compId[bi + s] = compId[bj + s]; compId[bj + s] = t;
    t = compFrac[bi + s]; compFrac[bi + s] = compFrac[bj + s]; compFrac[bj + s] = t;
  }
  t = cells[i]; cells[i] = cells[j]; cells[j] = t;
  t = baseR[i]; baseR[i] = baseR[j]; baseR[j] = t;
  t = baseG[i]; baseG[i] = baseG[j]; baseG[j] = t;
  t = baseB[i]; baseB[i] = baseB[j]; baseB[j] = t;
  const f = temp[i]; temp[i] = temp[j]; temp[j] = f;
  t = life[i]; life[i] = life[j]; life[j] = t;
  t = aux[i]; aux[i] = aux[j]; aux[j] = t;
  stamp[i] = frame; stamp[j] = frame;
}

/* ---------------------------------------------------------------------
 * Simulation step
 * ------------------------------------------------------------------- */
function step() {
  frame++;
  conductHeat();
  updateElectricity();
  const ltr = (frame & 1) === 0;
  for (let y = H - 1; y >= 0; y--) {
    const row = y * W;
    for (let k = 0; k < W; k++) {
      const x = ltr ? k : W - 1 - k;
      const i = row + x;
      const id = cells[i];

      // Cheap air convection: warmer air rises through cooler air
      if (id === EMPTY) {
        if (y > 0 && stamp[i] !== frame) {
          // Pick straight up (50%) or up-left / up-right (25% each) for organic plumes
          const dx = rand() < 0.5 ? 0 : (rand() < 0.5 ? -1 : 1);
          const nx = x + dx;
          if (nx >= 0 && nx < W) {
            const above = i - W + dx;
            if (cells[above] === EMPTY && stamp[above] !== frame) {
              const diff = temp[i] - temp[above];
              // Swap if air below is meaningfully warmer (scales smoothly with ΔT)
              if (diff > 5 && rand() < Math.min(0.85, diff * 0.015)) {
                const t = temp[i];
                temp[i] = temp[above];
                temp[above] = t;
                stamp[i] = frame;
                stamp[above] = frame;
              }
            }
          }
        }
        continue;
      }

      if (id === WALL) continue;
      if (stamp[i] === frame) continue;
      updateCell(i, x, y, id);
    }
  }
}

/* ---- heat: conduction + radiation ---- */
let heatDelta = new Float32Array(N);   // scratch buffer, reused every frame; resized in reallocRenderBuffers()

function conductHeat() {
  heatDelta.fill(0);
  const AIR_TO_AIR_COND = 0.2;   // High conductivity between air cells (capped at 0.2 for stability)
  const EDGE_DRIFT_RATE = 0.1;   // How strongly the outer screen edges pull toward AMBIENT

  for (let y = 0; y < H; y++) {
    const row = y * W;
    const isEdgeY = y === 0 || y === H - 1;

    for (let x = 0; x < W; x++) {
      const i = row + x;
      const idA = cells[i];
      const ca = COND_BY_ID[idA];
      const ta = temp[i];
      const aEmpty = idA === EMPTY;

      if (x < W - 1) {
        const j = i + 1;
        const idB = cells[j];
        const bEmpty = idB === EMPTY;
        let k;

        if (aEmpty && bEmpty) {
          k = AIR_TO_AIR_COND;
        } else {
          k = Math.min(ca, COND_BY_ID[idB]) * 0.5;
          // Convection/radiation at exposed surfaces (air-to-matter)
          if (aEmpty !== bEmpty) k = Math.max(k, 0.008);
        }

        if (k > 0.2) k = 0.2;
        if (k > 0) {
          const d = (temp[j] - ta) * k;
          heatDelta[i] += d;
          heatDelta[j] -= d;
        }
      }

      if (y < H - 1) {
        const j = i + W;
        const idB = cells[j];
        const bEmpty = idB === EMPTY;
        let k;

        if (aEmpty && bEmpty) {
          k = AIR_TO_AIR_COND;
        } else {
          k = Math.min(ca, COND_BY_ID[idB]) * 0.5;
          // Convection/radiation at exposed surfaces (air-to-matter)
          if (aEmpty !== bEmpty) k = Math.max(k, 0.008);
        }

        if (k > 0.2) k = 0.2;
        if (k > 0) {
          const d = (temp[j] - ta) * k;
          heatDelta[i] += d;
          heatDelta[j] -= d;
        }
      }

      // 1. World edges act as an infinite ambient boundary (open atmosphere)
      // Only apply to air/gases/liquids (or exclude WALL so insulated border walls still work)
      if ((isEdgeY || x === 0 || x === W - 1) && idA !== WALL) {
        heatDelta[i] += (AMBIENT - ta) * EDGE_DRIFT_RATE;
      }

      // 2. HOLE / VOID act as active ambient heat sinks anywhere in the world
      if (idA === E.HOLE || idA === E.VOID) {
        heatDelta[i] += (AMBIENT - ta) * AMBIENT_DRIFT_RATE;
      }
    }
  }

  for (let i = 0; i < N; i++) temp[i] += heatDelta[i];
}

let elecDist = null;
let elecBreakV = null;
let elecParent = null;
let elecHeapNode = null;
let elecHeapDist = null;
let elecVisited = null;
let elecOrder = null;
let elecFlow = null;

function updateElectricity() {
  if (!elecDist || elecDist.length !== N) {
    elecDist = new Float32Array(N);
    elecBreakV = new Float32Array(N);
    elecParent = new Int32Array(N);
    elecHeapNode = new Int32Array(N * 2);
    elecHeapDist = new Float32Array(N * 2);
    elecVisited = new Uint8Array(N);
    elecOrder = new Int32Array(N);
    elecFlow = new Float32Array(N);
  }

  volt.fill(0);
  curr.fill(0);
  elecDist.fill(1e9);
  elecBreakV.fill(1e9);
  elecParent.fill(-1);
  elecVisited.fill(0);
  elecFlow.fill(0);

  // Find the highest voltage source currently on the grid (default 120V for thermocouples/static)
  let maxSourceV = 120;
  for (let i = 0; i < N; i++) {
    const v = ELEMENTS[cells[i]].voltage;
    if (v !== undefined && v > maxSourceV) maxSourceV = v;
  }

  let heapSize = 0;
  const pushHeap = (node, dist) => {
    let idx = heapSize++;
    if (idx >= elecHeapNode.length) return;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (elecHeapDist[parent] <= dist) break;
      elecHeapNode[idx] = elecHeapNode[parent];
      elecHeapDist[idx] = elecHeapDist[parent];
      idx = parent;
    }
    elecHeapNode[idx] = node;
    elecHeapDist[idx] = dist;
  };

  const popHeap = () => {
    const top = elecHeapNode[0];
    const lastNode = elecHeapNode[--heapSize];
    const lastDist = elecHeapDist[heapSize];
    if (heapSize > 0) {
      let idx = 0;
      while (true) {
        let left = (idx << 1) + 1;
        if (left >= heapSize) break;
        let smallest = left;
        const right = left + 1;
        if (right < heapSize && elecHeapDist[right] < elecHeapDist[left]) smallest = right;
        if (lastDist <= elecHeapDist[smallest]) break;
        elecHeapNode[idx] = elecHeapNode[smallest];
        elecHeapDist[idx] = elecHeapDist[smallest];
        idx = smallest;
      }
      elecHeapNode[idx] = lastNode;
      elecHeapDist[idx] = lastDist;
    }
    return top;
  };

  const cellR = (i) => {
    const el = ELEMENTS[cells[i]];
    if (!el.conduct && el.breakdown) {
      // High virtual resistance so wires always beat un-ionized air,
      // but lower than open-circuit (1e9) so arcs form when no wire exists
      return 50.0 + el.breakdown * 0.5;
    }
    const rBase = Math.max(0, 1.0 - el.conduct);
    let r = Math.max(0.002, rBase * rBase * 3.5);
    if (el.tempCoeff) {
      const dT = temp[i] - 20;
      r *= Math.max(0.2, 1.0 + el.tempCoeff * dT);
    }
    return r;
  };

  // 1. Seed Dijkstra from every GROUND cell
  for (let i = 0; i < N; i++) {
    if (cells[i] === E.GROUND) {
      elecDist[i] = 0;
      elecBreakV[i] = 0;
      pushHeap(i, 0);
    }
  }

  let orderCount = 0;

  // 2. Propagate least-resistance routes (including dielectric breakdown channels)
  while (heapSize > 0) {
    const u = popHeap();
    if (elecVisited[u]) continue;
    elecVisited[u] = 1;
    elecOrder[orderCount++] = u;

    const uid = cells[u];
    if (ELEMENTS[uid].voltage !== undefined || uid === E.THERMOCOUPLE) continue;

    const ux = u % W;
    const uy = (u / W) | 0;
    const baseDist = elecDist[u];
    const baseBreak = elecBreakV[u];

    for (const [dx, dy] of NB4) {
      const nx = ux + dx;
      const ny = uy + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const v = ny * W + nx;
      if (elecVisited[v]) continue;

      const vid = cells[v];
      const vel = ELEMENTS[vid];
      if ((!vel.conduct && !vel.breakdown) || vid === E.GROUND) continue;

      if (vid === E.TRANSISTOR) {
        let gateOpen = false;
        for (const [gdx, gdy] of NB4) {
          const gx = nx + gdx, gy = ny + gdy;
          if (gx >= 0 && gx < W && gy >= 0 && gy < H) {
            const gi = gy * W + gx;
            if (gi !== u && (ELEMENTS[cells[gi]].voltage > 25 || volt[gi] > 25)) {
              gateOpen = true;
              break;
            }
          }
        }
        if (!gateOpen) continue;
      }

      // Accumulate breakdown voltage across any un-ionized dielectric cells
      const nextBreak = baseBreak + (!vel.conduct && vel.breakdown ? vel.breakdown : 0);
      // Max possible voltage in the sim is 120V (or ~60V thermocouple); prune impossible gaps early
      if (nextBreak > maxSourceV) continue;

      const newDist = baseDist + cellR(v);
      if (newDist < elecDist[v]) {
        elecDist[v] = newDist;
        elecBreakV[v] = nextBreak;
        elecParent[v] = u;
        pushHeap(v, newDist);
      }
    }
  }

  // 3. Inject current from voltage sources if total resistance is finite AND sourceV >= cumulative breakdown
  for (let i = 0; i < N; i++) {
    const id = cells[i];
    const el = ELEMENTS[id];
    let sourceV = 0;

    if (el.voltage !== undefined) {
      sourceV = el.voltage;
      volt[i] = sourceV;
    } else if (id === E.THERMOCOUPLE) {
      const x = i % W, y = (i / W) | 0;
      const dTx = (x > 0 && x < W - 1) ? Math.abs(temp[i - 1] - temp[i + 1]) : 0;
      const dTy = (y > 0 && y < H - 1) ? Math.abs(temp[i - W] - temp[i + W]) : 0;
      const dT = Math.max(dTx, dTy);
      if (dT > 5) {
        sourceV = Math.min(60, dT * 0.045);
        volt[i] = sourceV;
      }
    }

    if (sourceV <= 0) continue;

    const totalR = elecDist[i];
    if (totalR >= 1e8) continue;
    // Dielectric check: voltage must exceed the cumulative breakdown of any air/gas gap on the chosen path
    if (sourceV < elecBreakV[i]) continue;

    const amps = Math.min(15.0, sourceV / Math.max(0.25, totalR));
    elecFlow[i] += amps;
  }

  // 4. Push current downstream from highest-distance cells to GROUND
  for (let idx = orderCount - 1; idx >= 0; idx--) {
    const u = elecOrder[idx];
    const id = cells[u];
    if (id === E.GROUND) continue;

    const flowIn = elecFlow[u];
    const du = elecDist[u];
    if (flowIn <= 0.0001 || du >= 1e8) continue;

    const el = ELEMENTS[id];
    // Ionize un-ionized dielectric cells ONLY when current actually routes through them!
    if (!el.conduct && el.breakdown) {
      setCell(u, E.PLASMA, 2200);
      stamp[u] = frame;
    }

    if (el.voltage === undefined && id !== E.THERMOCOUPLE) {
      curr[u] += flowIn;
    }

    const ux = u % W;
    const uy = (u / W) | 0;

    let minNextDist = du;
    for (const [dx, dy] of NB4) {
      const nx = ux + dx;
      const ny = uy + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const v = ny * W + nx;
      if (elecDist[v] < minNextDist) minNextDist = elecDist[v];
    }

    const threshold = minNextDist * 1.15 + 0.05;
    let totalWeight = 0;

    for (const [dx, dy] of NB4) {
      const nx = ux + dx;
      const ny = uy + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const v = ny * W + nx;
      const dv = elecDist[v];
      if (dv < du && dv <= threshold && volt[u] >= elecBreakV[v]) {
        const w = 1.0 / Math.max(0.002, dv + 0.01);
        totalWeight += w;
      }
    }

    if (totalWeight > 0) {
      const vHere = volt[u];
      for (const [dx, dy] of NB4) {
        const nx = ux + dx;
        const ny = uy + dy;
        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
        const v = ny * W + nx;
        const dv = elecDist[v];
        if (dv < du && dv <= threshold && vHere >= elecBreakV[v]) {
          const w = 1.0 / Math.max(0.002, dv + 0.01);
          const share = flowIn * (w / totalWeight);
          elecFlow[v] += share;
          if (cells[v] !== E.GROUND && du > 0) {
            volt[v] = Math.max(volt[v], vHere * (dv / du));
          }
        }
      }
    }
  }

  // 5. Static potential propagation into open-ended wires (0 A, 0 heat)
  for (let pass = 0; pass < 16; pass++) {
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const i = row + x;
        if (!ELEMENTS[cells[i]].conduct || cells[i] === E.GROUND) continue;
        if (x + 1 < W && ELEMENTS[cells[i + 1]].conduct) {
          const mv = Math.max(volt[i], volt[i + 1]) * 0.999;
          if (cells[i] !== E.GROUND && volt[i] < mv) volt[i] = mv;
          if (cells[i + 1] !== E.GROUND && volt[i + 1] < mv) volt[i + 1] = mv;
        }
        if (y + 1 < H && ELEMENTS[cells[i + W]].conduct) {
          const mv = Math.max(volt[i], volt[i + W]) * 0.999;
          if (cells[i] !== E.GROUND && volt[i] < mv) volt[i] = mv;
          if (cells[i + W] !== E.GROUND && volt[i + W] < mv) volt[i + W] = mv;
        }
      }
    }
  }

  // 6. Joule Heating (P = I^2 * R) & Electrochemical Effects
  for (let i = 0; i < N; i++) {
    const amps = curr[i];
    if (amps <= 0.01) continue;

    const id = cells[i];
    const el = ELEMENTS[id];
    if (el.voltage !== undefined || id === E.GROUND || id === E.THERMOCOUPLE) continue;

    // Keep active arc plasma sustained at ~3200°C without runaway heating
    if (id === E.PLASMA) {
      temp[i] = Math.max(temp[i], AMBIENT);
      continue;
    }

    const R = cellR(i);
    const power = amps * amps * R;
    temp[i] += power * 0.14;

    if ((id === E.SALTWATER || id === E.WATER) && rand() < Math.min(0.15, amps * 0.008)) {
      transform(i, rand() < 0.66 ? E.HYDROGEN : E.OXYGEN);
    }

    if (id === E.ELECTROMAGNET && amps > 1.0 && rand() < Math.min(0.6, amps * 0.08)) {
      const x = i % W, y = (i / W) | 0;
      const rx = x + (((rand() * 13) | 0) - 6);
      const ry = y + (((rand() * 13) | 0) - 6);
      if (rx >= 0 && rx < W && ry >= 0 && ry < H) {
        const ti = ry * W + rx;
        const tid = cells[ti];
        if (tid === E.METAL || tid === E.STEEL || tid === E.MOLTEN_METAL || tid === E.RUST) {
          const sx = rx - Math.sign(rx - x);
          const sy = ry - Math.sign(ry - y);
          const si = sy * W + sx;
          if (cells[si] === EMPTY) swap(ti, si);
        }
      }
    }
  }
}

/* ---- per-cell behaviour ---- */
function updateCell(i, x, y, id) {
  const el = ELEMENTS[id];
  const t = temp[i];

  // slow self-maturation (fungus → mushroom, and similar)
  if (el.matureTo && rand() < el.matureTo.p) { transform(i, idOf(el.matureTo.to)); return; }

  // moss/plant left in the cold hardens into frost-moss
  if ((id === E.MOSS || id === E.PLANT) && temp[i] < -2 && rand() < 0.004) { transform(i, E.FROSTMOSS); return; }

  // coal crushed under apocalyptic heat becomes diamond or graphite —
  // checked ahead of coal's own (much lower) ignition point, or a
  // Nova-level blast would just burn it to ash before it ever got the
  // chance to compress
  if (id === E.COAL && t >= 3000 && rand() < 0.9) {
    transform(i, rand() < 0.5 ? E.DIAMOND : E.GRAPHITE);
    return;
  }

  // stone crushed under extreme heat sometimes reveals rarer minerals
  // baked deep inside it — beryl (beryllium), or fluorite, which breaks
  // down and escapes as fluorine gas rather than leaving a solid behind
  if (id === E.STONE && t >= 6000 && rand() < 0.15) {
    if (rand() < 0.5) { transform(i, E.BERYLLIUM); return; }
    // fluorite breaks down and the fluorine escapes as gas — ejected clear
    // of the heat that made it and started at a safe ambient temperature,
    // exactly like the reactive smelt byproducts get; inheriting the
    // blazing local heat directly would re-ionise it to plasma (gases go
    // to plasma above 8000 °C) the instant it's born
    if (ejectSmeltProduct(x, y, E.FLUORINE_GAS)) { transform(i, EMPTY); return; }
    setCell(i, E.FLUORINE_GAS, AMBIENT);
    return;
  }

  // quicklime under extreme heat splits its calcium free of the oxygen
  // holding it — ejected clear of the heat the way sodium/potassium are,
  // since calcium reacts with any water it lands near
  if (id === E.QUICKLIME && t >= 4000 && rand() < 0.1) {
    if (ejectSmeltProduct(x, y, E.CALCIUM)) { transform(i, EMPTY); return; }
    setCell(i, E.CALCIUM, AMBIENT);
    return;
  }

  // only a Singularity-scale blast reaches these — real alchemy this is
  // not, but the game's numbers don't know that
  if (id === E.RUST && t >= 50000 && rand() < 0.5) { transform(i, E.TITANIUM); return; }
  if (id === E.LEAD && t >= 50000 && rand() < 0.5) { transform(i, E.URANIUM); return; }

  // radioactive materials warm themselves, forever, no fuel required
  if (el.selfHeat) temp[i] += el.selfHeat;

  /* --- smelt grace ---
   * A flammable element carrying a life countdown is a freshly-ejected
   * smelting product (see ejectSmeltProduct). Until the countdown runs
   * out it neither melts nor ignites — without this, potassium (melts at
   * 63.5 °C, ignites at 64) converts and combusts within frames of
   * landing and the player only ever sees the flash. */
  const smeltGrace = el.ign !== undefined && life[i] > 0;
  if (smeltGrace) life[i]--;

  /* --- phase transitions ---
   * Probability scales with how far past the threshold the cell is:
   * a barely-warm interior changes slowly, a blasted surface flashes.
   * This is a cheap stand-in for latent heat, and makes blocks melt
   * from their exposed faces inward. */
  if (!smeltGrace && el.melt && t >= el.melt.t) {
    if (rand() < phaseP(t - el.melt.t)) { transform(i, idOf(el.melt.to)); return; }
  }
  if (el.boil && t >= el.boil.t) {
    if (rand() < phaseP(t - el.boil.t)) {
      // boiling salt water leaves its salt behind
      if (id === E.SALTWATER && rand() < 0.25) transform(i, E.SALT);
      else transform(i, idOf(el.boil.to));
      return;
    }
  }
  if (el.freeze && t <= el.freeze.t) {
    if (rand() < phaseP(el.freeze.t - t)) { transform(i, idOf(el.freeze.to)); return; }
  }
  if (el.condense && t <= el.condense.t) {
    if (rand() < 0.008) { transform(i, idOf(el.condense.to)); return; }
  }

  /* --- ignition ---
   * Two thresholds, like real combustion: at `ign` a fuel lights only
   * from direct flame contact (piloted ignition); at `autoIgn` heat
   * alone is enough — but only if there's actually an oxidiser touching
   * it (open air, oxygen, or liquid oxygen). Real autoignition is
   * combustion without a spark, not combustion without oxygen: a fuel
   * sealed away from any oxidiser can sit past its autoignition point
   * forever and never catch on its own, the same way packed gunpowder in
   * a truly airtight tin won't self-ignite no matter how hot it gets.
   * Piloted ignition from direct flame contact still works regardless,
   * since the fire itself is already an active combustion front.
   * A fuel sealed in a hot metal box below its autoignition point just
   * sits there, pyrolysing in peace. A bead inside its smelt-grace
   * window (see above) can't catch fire until the countdown runs out. */
  if (!smeltGrace && el.ign !== undefined && t >= el.ign) {
    if ((t >= (el.autoIgn !== undefined ? el.autoIgn : el.ign + 300) && oxidizerAdjacent(x, y)) || flameAdjacent(x, y)) {
      ignite(i, x, y, el);
      return;
    }
  }

  /* --- plasma: any gas hot enough ionises --- */
  if (el.state === "gas"       && id !== E.PLASMA     && rand() < 0.08  && t > 8000)                    { transform(i, E.PLASMA); return; };
  if (el.state === "liquid"    && id !== E.DENSE_LAVA && rand() < 0.06  && t > 15000)                   { transform(i, E.PLASMA); return; };
  if (el.state === "liquid"    && id ==  E.DENSE_LAVA && rand() < 0.03  && t > 25000)                   { transform(i, E.PLASMA); return; }
  if (el.state === "powder"    && id !== E.PLASMA     && rand() < 0.05  && t > 27000)                   { transform(i, E.PLASMA); return; }
  if (el.state === "solid"     && id !== E.PLASMA     && rand() < 0.04  && t > 35000)                   { transform(i, E.PLASMA); return; }
  if (el.state === "structure" && id !== E.BEDROCK    && rand() < 0.03  && t > 40000)                   { transform(i, E.PLASMA); return; }
  if (el.state === "structure" && id ==  E.BEDROCK    && rand() < 0.01  && t > 43000)                   { transform(i, E.PLASMA); return; }

  /* --- pyrolysis-style heat transforms (no flame involved) --- */
  if (el.pyro && t >= el.pyroMin) {
    for (const py of el.pyro) {
      if (t >= py.t && (py.tMax === undefined || t <= py.tMax) && rand() < py.p) {
        transform(i, idOf(py.to));
        return;
      }
    }
  }

  /* --- timed transformations (sap→amber, ozone→oxygen, foam→pop) --- */
  if (el.lifeTo) {
    if (--life[i] <= 0) {
      if (el.lifeTo === "EMPTY") clearCell(i);
      else transform(i, idOf(el.lifeTo));
      return;
    }
  }

  /* --- data-driven contact chemistry --- */
  if (el.react && processReact(i, x, y, el)) return;

  /* --- germination: seeds/spores/pollen sprouting on contact --- */
  const spr = el.sprout || (el.bio && el.bio.sprout);
  if (spr && trySprout(i, x, y, spr)) return;

  /* --- living organisms (spread, feed, adapt, devour, seed) --- */
  if (el.bio && updateOrganism(i, x, y, el)) return;

  /* --- element-specific chemistry --- */
  switch (id) {
    case E.FIRE:      updateFire(i, x, y); return;
    case E.EMBER:     updateEmber(i, x, y); return;
    case E.ACID:      if (updateAcid(i, x, y)) return; break;
    case E.LAVA:      lavaContact(i, x, y); break;
    case E.WATER:     if (updateErosion(i, x, y)) return; break;
    case E.SALTWATER: if (waterContact(i, x, y, id)) return; break;
    case E.SALT:      if (saltContact(i, x, y)) return; break;
    case E.SEED:      if (seedContact(i, x, y)) return; break;
    case E.PLANT:     updatePlant(i, x, y); return;
    case E.METAL:     metalRust(i, x, y); return;
    case E.COPPER:    copperPatina(i, x, y); return;
    case E.SILVER:    silverTarnish(i, x, y); return;
    case E.PLATINUM:
    case E.MOLTEN_PLATINUM: platinumCatalyze(i, x, y); break;
    case E.RUST:      if (rustContact(i, x, y)) return; break;
    case E.ASH:       if (ashContact(i, x, y)) return; break;
    case E.CLONE:     updateClone(i, x, y); return;
    case E.HOLE:      updateHole(i, x, y); return;
    case E.VOID:      updateVoid(i, x, y); break;
    case E.URANIUM:
    case E.MOLTEN_URANIUM: updateUranium(i, x, y); break;
    case E.VINE:      updateVine(i, x, y); return;
    case E.PLASMA:
      if (t < 2000) { clearCell(i); return; }
      moveGas(i, x, y, el);
      return;
    case E.NEUTRON: updateNeutron(i, x, y); return;
    case E.ALPHA: updateAlpha(i, x, y); return;
    case E.BETA: updateBeta(i, x, y); return;
    case E.SODIUM:
    case E.POTASSIUM:
    case E.LITHIUM:
    case E.CALCIUM:
    case E.MOLTEN_SODIUM:
    case E.MOLTEN_POTASSIUM:
    case E.MOLTEN_LITHIUM:
    case E.MOLTEN_CALCIUM: if (updateReactiveMetal(i, x, y)) return; break;
    case E.HYDROGEN:  if (updateAmmoniaForming(i, x, y, id)) return; break;
    case E.NITROGEN_GAS:
      if (updateAmmoniaForming(i, x, y, id)) return;
      if (--life[i] <= 0) { clearCell(i); return; }
      break;
    case E.SMOKE:
    case E.ACID_GAS:
    case E.CHLORINE_GAS:
    case E.CO2_GAS:
      if (--life[i] <= 0) { clearCell(i); return; }
      break;
  }

  /* --- movement by state --- */
  switch (el.state) {
    case "powder": movePowder(i, x, y, el); break;
    case "liquid": moveLiquid(i, x, y, el); break;
    case "gas":    moveGas(i, x, y, el); break;
    case "solid":  moveSolid(i, x, y, el); break;
    // structure: no gravity
  }
}

function phaseP(overshoot) {
  const base = Math.min(0.35, 0.0015 + overshoot / 450);
  // the 35% cap keeps ordinary melting/boiling gradual instead of a jarring
  // instant flip — but it also applies at ANY overshoot, so a cell sitting
  // hundreds of thousands of degrees past its threshold (a Nova/Singularity
  // blast) still only had a 65% chance of surviving each frame, letting
  // some cells linger un-transformed right next to already-vaporised ones
  // purely by bad luck. Past a genuinely extreme overshoot, let the odds
  // keep climbing toward certainty instead of staying capped forever.
  if (overshoot <= 2000) return base;
  return Math.min(1, base + (overshoot - 2000) / 5000);
}

function transform(i, newId) {
  const keepT = temp[i];
  const el = ELEMENTS[newId];
  setCell(i, newId, el.defaultTemp !== undefined ? Math.max(keepT, el.defaultTemp) : keepT);
  stamp[i] = frame;
  // freezing keeps the cold, boiling keeps the heat:
  if (el.defaultTemp === undefined) temp[i] = keepT;
}

/* ---------------------------------------------------------------------
 * Movement
 * ------------------------------------------------------------------- */
function movePowder(i, x, y, el) {
  if (y >= H - 1) return;
  const below = i + W;
  const b = ELEMENTS[cells[below]];
  if (b.id === EMPTY || b.state === "gas" || b.state === "energy" && b.density < 2) {
    swap(i, below); return;
  }
  if (b.state === "liquid") {
    if (el.density > b.density) {
      if (rand() < 0.45) swap(i, below);       // sink slowly through liquid
      return;
    }
    return; // floats
  }
  // slide diagonally
  const dir = rand() < 0.5 ? 1 : -1;
  for (const d of [dir, -dir]) {
    const nx = x + d;
    if (nx < 0 || nx >= W) continue;
    const j = below + d;
    const side = i + d;
    const o = ELEMENTS[cells[j]];
    const s = ELEMENTS[cells[side]];
    if ((o.id === EMPTY || o.state === "gas") &&
        (s.id === EMPTY || s.state === "gas" || s.state === "liquid")) {
      swap(i, j); return;
    }
  }
}

function moveSolid(i, x, y, el) {
  if (y >= H - 1) return;
  const below = i + W;
  const b = ELEMENTS[cells[below]];
  if (b.id === EMPTY || b.state === "gas" ||
      (b.state === "liquid" && el.density > b.density) ||
      (b.state === "energy" && b.density < 2)) {
    swap(i, below); return;
  }
  // very rare topple so columns don't look absurd
  if (rand() < 0.02) {
    const d = rand() < 0.5 ? 1 : -1;
    const nx = x + d;
    if (nx >= 0 && nx < W && cells[below + d] === EMPTY && cells[i + d] === EMPTY) {
      swap(i, below + d);
    }
  }
}

function moveLiquid(i, x, y, el) {
  if (y < H - 1) {
    const below = i + W;
    const b = ELEMENTS[cells[below]];
    if (b.id === EMPTY || b.state === "gas" || (b.state === "energy" && b.density < 2)) {
      swap(i, below); return;
    }
    if (b.state === "liquid" && el.density > b.density) {
      if (rand() < 0.5) { swap(i, below); return; }  // density sorting
    }
    // diagonal
    const dir = rand() < 0.5 ? 1 : -1;
    for (const d of [dir, -dir]) {
      const nx = x + d;
      if (nx < 0 || nx >= W) continue;
      const j = below + d;
      const o = ELEMENTS[cells[j]];
      if (o.id === EMPTY || o.state === "gas" ||
          (o.state === "liquid" && el.density > o.density && rand() < 0.5)) {
        swap(i, j); return;
      }
    }
  }
  // horizontal flow: one cell per frame, persistent direction, viscosity-limited
  if (rand() >= (el.flow || 0.5)) return;
  let d = aux[i] === 1 ? -1 : aux[i] === 2 ? 1 : (rand() < 0.5 ? -1 : 1);
  if (rand() < 0.02) d = -d;   // occasional meander
  for (let attempt = 0; attempt < 2; attempt++, d = -d) {
    const nx = x + d;
    if (nx < 0 || nx >= W) continue;
    const j = i + d;
    const o = ELEMENTS[cells[j]];
    if (o.id === EMPTY || o.state === "gas") {
      // don't poach a SEALED pocket that liquid sitting directly above it
      // would rather fall straight down into. That liquid's own row is
      // always processed AFTER this one in the same frame's bottom-up
      // sweep, so without this check, lateral flow reliably claims the
      // pocket first every single frame, permanently blocking the
      // vertical fall-in that would otherwise collapse it — an enclosed
      // bubble ends up jittering sideways forever instead of ever
      // popping upward. Only suppress this for genuine dead-end pockets
      // (nothing empty beneath the target either) — ordinary open water,
      // where the target has empty/gas below it too and is just part of
      // a larger falling or spreading mass, must flow sideways freely or
      // it ends up falling in stiff, uniform blocks instead of a fluid.
      if (j >= W) {
        const av = ELEMENTS[cells[j - W]];
        const belowJ = j + W;
        const bv = belowJ < N ? ELEMENTS[cells[belowJ]] : null;
        const targetIsDeadEnd = !bv || (bv.id !== EMPTY && bv.state !== "gas");
        if (av.state === "liquid" && av.density >= el.density && targetIsDeadEnd) continue;
      }
      aux[i] = d < 0 ? 1 : 2;
      swap(i, j);
      return;
    }
  }
  aux[i] = 0;
}

function moveGas(i, x, y, el) {
  // buoyancy: rise while lighter than what's above. Bubbling through a
  // liquid gets its own (usually slower) rate — a bubble stirs the whole
  // body of liquid it passes through, so a gas that's meant to sit still
  // and insulate (nitrogen fog trapped in its own sealed pool) needs a
  // much lower bubbleRate or it convectively boils the entire container.
  const bubbleRate = el.bubbleRate !== undefined ? el.bubbleRate : 0.8;
  if (y > 0) {
    const above = i - W;
    const a = ELEMENTS[cells[above]];
    if (a.id === EMPTY && el.density < 1.2 && rand() < 0.8) { swap(i, above); return; }
    if (a.state === "gas" && el.density < a.density && rand() < 0.8) { swap(i, above); return; }
    if (a.state === "liquid" && rand() < bubbleRate) { swap(i, above); return; }
    const dir = rand() < 0.5 ? 1 : -1;
    for (const d of [dir, -dir]) {
      const nx = x + d;
      if (nx < 0 || nx >= W) continue;
      const j = above + d;
      const o = ELEMENTS[cells[j]];
      if (o.id === EMPTY && el.density < 1.2 && rand() < 0.8) { swap(i, j); return; }
      if (o.state === "liquid" && rand() < bubbleRate) { swap(i, j); return; }
    }
  }
  // heavy gas sinks through air
  if (el.density > 1.2 && y < H - 1) {
    const below = i + W;
    if (cells[below] === EMPTY && rand() < 0.4) { swap(i, below); return; }
  }
  // lateral drift
  const d = rand() < 0.5 ? 1 : -1;
  const nx = x + d;
  if (nx >= 0 && nx < W && cells[i + d] === EMPTY && rand() < 0.5) swap(i, i + d);
}

/* ---------------------------------------------------------------------
 * Data-driven contact reactions — lets element definitions declare their
 * own chemistry ({with, p, to, otherTo, tMin}) instead of each needing a
 * bespoke update function. `to` transforms this cell (null = consumed);
 * `otherTo` transforms the touched neighbour (null = consumed); either
 * may be omitted to leave that side unchanged.
 * ------------------------------------------------------------------- */
function processReact(i, x, y, el) {
  for (const r of el.react) {
    if (r.tMin !== undefined && temp[i] < r.tMin) continue;
    // roll the dice BEFORE touching memory, then sample one random
    // neighbour — statistically identical to a per-neighbour roll over
    // all four, but skips the neighbour reads on ~99% of frames
    if (rand() >= r.p4) continue;
    const d = NB4[(rand() * 4) | 0];
    const nx = x + d[0], ny = y + d[1];
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    if (!r.withIds.has(cells[j])) continue;
    if (r.otherTo !== undefined) {
      if (r.otherTo === null) { clearCell(j); }
      else transform(j, idOf(r.otherTo));
    }
    if (r.heat) temp[j] += r.heat;   // exothermic reactions warm the pair
    if (r.to !== undefined) {
      if (r.to === null) clearCell(i);
      else transform(i, idOf(r.to));
      if (r.heat) temp[i] += r.heat;
      return true;
    }
    if (r.heat) temp[i] += r.heat;
    return false;
  }
  return false;
}

/* ---------------------------------------------------------------------
 * Fire & combustion
 * ------------------------------------------------------------------- */
const NB4 = [[-1, 0], [1, 0], [0, -1], [0, 1]];
let FLAME_SOURCES = null;   // filled after all elements are defined

function flameAdjacent(x, y) {
  if (!FLAME_SOURCES) FLAME_SOURCES = new Set(
    [E.FIRE, E.EMBER, E.LAVA, E.MOLTEN_GLASS, E.MOLTEN_METAL, E.MOLTEN_COPPER, E.MOLTEN_TUNGSTEN,
     E.MOLTEN_GOLD, E.MOLTEN_SILVER, E.MOLTEN_LEAD]);
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    if (FLAME_SOURCES.has(cells[idx(nx, ny)])) return true;
  }
  return false;
}
let OXIDIZER_SOURCES = null;
// real autoignition needs an oxidiser to actually combine with — a fuel
// sealed away from air, pure oxygen, or liquid oxygen can be heated past
// its autoignition point all day and it still won't spontaneously catch,
// exactly like packing gunpowder in an airtight, oxygen-free container
function oxidizerAdjacent(x, y) {
  if (!OXIDIZER_SOURCES) OXIDIZER_SOURCES = new Set([EMPTY, E.OXYGEN, E.LIQUID_OXYGEN]);
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    if (OXIDIZER_SOURCES.has(cells[idx(nx, ny)])) return true;
  }
  return false;
}
const NB8 = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];

function ignite(i, x, y, el) {
  if (el.explosive) {
    explode(x, y, el.explosive, el);
    setCell(i, E.FIRE, el.blastHeat || 1200);
    life[i] = 12 + (rand() * 18) | 0;
    aux[i] = (el.burnSteam ? 2 : 0) | (el.flameIdx << 4);
    stamp[i] = frame;
    return;
  }
  const f = E.FIRE;
  const wasStructure = el.state === "structure" || el.state === "solid" ||
    (el.state === "powder" && el.fuel > 40);
  setCell(i, f, Math.max(temp[i], el.burnTemp || (700 + rand() * 300)));
  // some fuels exhale a signature gas as they light (sulfur → SO2)
  if (el.emitOnBurn) {
    for (const [dx, dy] of NB4) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const j2 = idx(nx, ny);
      if (cells[j2] === EMPTY) { setCell(j2, idOf(el.emitOnBurn)); stamp[j2] = frame; break; }
    }
  }
  life[i] = el.fuel + (rand() * el.fuel * 0.5) | 0;
  // aux flags what the flame leaves behind / whether it stays put;
  // bit 3 marks serotinous fuel (scatters seed on burnout); bits 4-7
  // carry the fuel's flame-test colour palette
  const serotinous = el.bio && el.bio.serotiny;
  aux[i] = (el.burnAsh ? 1 : 0) | (el.burnSteam ? 2 : 0) | (wasStructure ? 4 : 0) |
    (serotinous ? 8 : 0) | (el.flameIdx << 4);
  stamp[i] = frame;
}

// real platinum catalyses hydrogen combustion at room temperature — no
// spark or heat threshold needed, just contact (the same effect behind
// platinum-sponge hydrogen lighters). Distinguishes platinum from every
// other inert, merely-decorative noble metal.
function platinumCatalyze(i, x, y) {
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    if (cells[j] === E.HYDROGEN && rand() < 0.02) {
      ignite(j, nx, ny, ELEMENTS[E.HYDROGEN]);
      return;
    }
  }
}

function explode(x, y, r, el) {
  const heat = (el && el.blastHeat) || (900 + r * 250);
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      if (dx * dx + dy * dy > r * r + 1) continue;
      const j = idx(nx, ny);
      const o = cells[j];
      if (o === WALL || o === E.CLONE || o === E.HOLE) continue;
      if (o === EMPTY || ELEMENTS[o].state === "gas") {
        setCell(j, E.FIRE, heat);
        life[j] = 10 + (rand() * 20) | 0;
        if (el) aux[j] = (el.burnSteam ? 2 : 0) | (el.flameIdx << 4);
        stamp[j] = frame;
      } else {
        if (o === E.STONE && rand() < 0.25) transform(j, E.GRAVEL);   // shattered by the shock
        temp[j] += heat * 0.6;   // shockwave heat — chains explosions
      }
    }
  }
}

function updateFire(i, x, y) {
  // fire sustains its own temperature while it has fuel
  temp[i] = Math.max(temp[i], 550 + rand() * 400);

  // interact with neighbours: heat them, get killed by water
  let sawFuel = false;
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    const o = cells[j];
    if (o === E.WATER || o === E.SALTWATER || o === E.LIQUID_NITROGEN) {
      // extinguish: flash a bit of the coolant to vapour
      const nitro = o === E.LIQUID_NITROGEN;
      if (rand() < (nitro ? 0.9 : 0.6)) {
        transform(i, EMPTY);
        if (rand() < 0.5) transform(j, nitro ? E.NITROGEN_GAS : E.STEAM);
        return;
      }
    }
    if (o === E.OXYGEN && rand() < 0.3) {
      // pure oxygen feeds the flame: hotter and longer-lived
      clearCell(j);
      temp[i] += 250;
      life[i] += 8;
    }
    if (o === E.LIQUID_OXYGEN && rand() < 0.5) {
      // flame plus cryogenic oxidiser: instant conflagration
      transform(j, E.OXYGEN);
      explode(x, y, 2, null);
      return;
    }
    if (o === E.CO2_GAS && rand() < 0.5) {
      // smothers the flame by displacing its oxygen, same as a real CO2
      // extinguisher — the gas itself isn't consumed by this
      transform(i, EMPTY);
      return;
    }
    if (o === E.ARGON && rand() < 0.5) {
      // inert filler gas smothers a flame exactly like CO2 — displaces
      // the oxygen without reacting itself, same as a real fire blanket
      transform(i, EMPTY);
      return;
    }
    // direct radiant heating: flammables catch quickly
    const oe = ELEMENTS[o];
    if (oe.ign !== undefined) { temp[j] += 35; sawFuel = true; }
    else if (o !== EMPTY && o !== WALL) temp[j] += 4;
  }

  if (--life[i] <= 0) {
    const flags = aux[i];
    if (flags & 8) {
      // serotiny: the heat that kills it also cracks its seed pods open
      for (const [dx, dy] of NB8) {
        if (rand() >= 0.35) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
        const j = idx(nx, ny);
        if (cells[j] === EMPTY) { setCell(j, E.EMBERSEED); stamp[j] = frame; }
      }
    }
    if (flags & 2)        transform(i, E.STEAM);        // hydrogen flame → water vapour
    else if (flags & 1 && rand() < 0.15) transform(i, E.ASH);
    else {
      const r = rand();
      if (r < 0.25) transform(i, E.SMOKE);
      else if (r < 0.45) transform(i, E.CO2_GAS);       // ordinary combustion byproduct
      else if (r < 0.51) transform(i, E.CARBON_MONOXIDE); // starved flame: incomplete combustion
      else clearCell(i);
    }
    return;
  }

  // burning solid fuel occasionally spits a glowing ember upward
  if ((aux[i] & 1) && y > 0 && rand() < 0.008) {
    const above = i - W;
    if (cells[above] === EMPTY) {
      setCell(above, E.EMBER, 700);
      stamp[above] = frame;
    }
  }

  // anchored flames (burning wood/plant) stay put; fire also clings to fuel
  if (aux[i] & 4) return;
  if (sawFuel && rand() < 0.9) return;
  if (y > 0 && rand() < 0.7) {
    const above = i - W;
    const a = ELEMENTS[cells[above]];
    if (a.id === EMPTY || a.state === "gas") { swap(i, above); return; }
  }
  const d = rand() < 0.5 ? 1 : -1;
  if (x + d >= 0 && x + d < W && cells[i + d] === EMPTY && rand() < 0.4) swap(i, i + d);
}

function updateEmber(i, x, y) {
  temp[i] = Math.max(temp[i], 600);
  if (--life[i] <= 0) {
    transform(i, rand() < 0.6 ? E.ASH : E.SMOKE);
    return;
  }
  movePowder(i, x, y, ELEMENTS[E.EMBER]);
}

/* ---------------------------------------------------------------------
 * Chemistry
 * ------------------------------------------------------------------- */
const ACID_PROOF = new Set();
function markAcidProof() {
  for (const n of [
    "EMPTY", "WALL", "ACID", "ACID_GAS", "LYE", "VERDIGRIS", "TARNISHED_SILVER",
    "GLASS", "MOLTEN_GLASS", "CLONE", "HOLE", "DIAMOND", "GALLIUM",
    "TITANIUM", "TITANIUM_ALLOY", "TOPAZ", "IMPERIAL_TOPAZ", "SAPHIRE", "RUBY"
  ])
    ACID_PROOF.add(E[n]);
}
markAcidProof();

function updateAcid(i, x, y) {
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    const o = cells[j];
    // gold resists acid — but every so often, something even more noble
    // than gold is hiding underneath
    if (o === E.GOLD && rand() < 0.003) { transform(j, E.PLATINUM); return false; }
    if (ACID_PROOF.has(o)) continue;
    const p = o === E.TUNGSTEN ? 0.0006
      : o === E.PLATINUM ? 0.00006    // the noblest metal here — barely, barely touched
      : o === E.GOLD ? 0.00016        // near-immune, but not quite titanium's league
      : o === E.TOPAZ ? 0.0001
      : (o === E.METAL || o === E.COPPER || o === E.STONE) ? 0.02 : 0.05;
    if (rand() < p) {
      // rare special byproducts, layered on top of the usual outcome
      let byproduct = rand() < 0.12 ? E.ACID_GAS : EMPTY;
        if (o === E.STONE) {
        // Roll a random integer up to your total scale (e.g., 0 to 99)
        let roll = Math.floor(rand() * TOTAL_STONE_ACID_WEIGHT); 
        for (const item of getStoneAcidByproducts()) {
          if (roll < item.weight) {
            byproduct = item.element;
            break;
          }
          roll -= item.weight; // Subtract weight and move to the next slice
        }
      }
      else if ((o === E.METAL || o === E.COPPER) && rand() < 0.05) byproduct = E.MERCURY;
      else if (o === E.SALT && rand() < 0.05) byproduct = E.SILVER;
      else if (o === E.CLAY && rand() < 0.08) byproduct = E.ALUMINUM;   // clay IS aluminium silicate
      else if (o === E.ZINC && rand() < 0.1) byproduct = E.GALLIUM;    // real gallium source
      else if (o === E.OIL && rand() < 0.05) byproduct = E.NITROGLYCERIN;   // nitration
      transform(j, byproduct);
      if (rand() < 0.34) { transform(i, rand() < 0.3 ? E.ACID_GAS : EMPTY); return true; }
      return false;
    }
  }
  return false;
}

function updateErosion(i, x, y) {
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    const o = cells[j];
    // water occasionally erodes stone to form sand or uncover rare gemstones
    const p = o === E.STONE ? 0.000004
    : o === E.BASALT ? 0.000002 : 0;
    if (rand() < p) {
      // rare special byproducts, layered on top of the usual outcome
      if (o === E.STONE) {
        // Roll a random integer up to your total scale (e.g., 0 to 99)
        let roll = Math.floor(rand() * TOTAL_STONE_WATER_WEIGHT); 
        for (const item of getStoneWaterByproducts()) {
          if (roll < item.weight) {
            transform(j, item.element);
            break;
          }
          roll -= item.weight; // Subtract weight and move to the next slice
        }
      }
      if (o === E.BASALT) {
        // Roll a random integer up to your total scale (e.g., 0 to 99)
        let roll = Math.floor(rand() * TOTAL_BASALT_WATER_WEIGHT); 
        for (const item of getBasaltWaterByproducts()) {
          if (roll < item.weight) {
            transform(j, item.element);
            break;
          }
          roll -= item.weight; // Subtract weight and move to the next slice
        }
      }
    }
  }
  return false;
}

function lavaContact(i, x, y) {
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    const o = cells[j];
    if (o === E.WATER || o === E.SALTWATER) {
      // quench: lava → obsidian, water flashes to steam
      transform(j, E.STEAM);
      if (rand() < 0.8) { transform(i, E.OBSIDIAN); temp[i] = 300; }
      return;
    }
  }
}

function waterContact(i, x, y, id) {
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    const o = cells[j];
    if (id === E.WATER && o === E.SALT && rand() < 0.06) {
      transform(i, E.SALTWATER);
      transform(j, EMPTY);
      return true;
    }
  }
  return false;
}

function saltContact(i, x, y) {
  // past salt's real ~801 °C melting point it splits into its two
  // elements: sodium (ejected up out of the melt so it survives its own
  // birth) and chlorine gas (vented into any open neighbouring cell).
  if (temp[i] >= 801 && rand() < 0.02) {
    if (ejectSmeltProduct(x, y, E.SODIUM)) transform(i, EMPTY);
    else transform(i, E.SODIUM);   // sealed in — forms in place
    for (const [dx, dy] of NB4) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const j = idx(nx, ny);
      if (cells[j] === EMPTY) { setCell(j, E.CHLORINE_GAS); break; }
    }
    return true;
  }
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    if (cells[j] === E.WATER && rand() < 0.06) {
      transform(j, E.SALTWATER);
      transform(i, EMPTY);
      return true;
    }
  }
  return false;
}

function seedContact(i, x, y) {
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    const o = cells[j];
    if ((o === E.WATER || o === E.SALTWATER) && rand() < 0.05) {
      transform(i, E.PLANT);
      return true;
    }
  }
  return false;
}

function updatePlant(i, x, y) {
  const hot = temp[i] > 120;
  let watered = false;
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    const o = cells[j];
    if (o === E.WATER) {
      if (rand() < 0.03) transform(j, E.PLANT);                    // grows through water
      watered = true;
    }
    else if (o === E.SALTWATER && rand() < 0.0006) { transform(i, E.MANGROVE); return; }  // adapts to brine
    else if ((o === E.ACID_GAS || o === E.CHLORINE_GAS || o === E.OZONE) && rand() < 0.02) { transform(i, EMPTY); return; }
  }
  // aux accumulates "well-watered" time so a plant can bloom even after
  // it has drunk the puddle that raised it — otherwise it consumes every
  // water neighbour long before it ever gets the chance to flower
  if (watered && aux[i] < 200) aux[i] += 2;
  if (aux[i] > 30 && rand() < 0.004) { transform(i, E.FLOWER); return; }
  // dry heat, survived rather than burnt: harden into cactus / emberwood
  if (hot && rand() < 0.0015) { transform(i, rand() < 0.5 ? E.CACTUS : E.EMBERWOOD); return; }
}

function metalRust(i, x, y) {
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const o = cells[idx(nx, ny)];
    if (o === E.WATER && rand() < 0.0004) { transform(i, E.RUST); return; }
    if (o === E.SALTWATER && rand() < 0.002) { transform(i, E.RUST); return; }
  }
}

// copper patinas far slower than iron rusts — real verdigris takes years,
// not months, so its water-contact odds sit well below rust's
function copperPatina(i, x, y) {
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const o = cells[idx(nx, ny)];
    if (o === E.WATER && rand() < 0.00005) { transform(i, E.VERDIGRIS); return; }
    if (o === E.SALTWATER && rand() < 0.00025) { transform(i, E.VERDIGRIS); return; }
  }
}

// silver doesn't rust from water at all — real tarnish comes from trace
// sulfur compounds in the air, not moisture
function silverTarnish(i, x, y) {
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const o = cells[idx(nx, ny)];
    if ((o === E.SULFUR_DIOXIDE || o === E.SULFUR) && rand() < 0.004) {
      transform(i, E.TARNISHED_SILVER);
      return;
    }
  }
}

// Smelting reactions key off temperature, not lava contact — heat is heat,
// whether it arrives from magma, a torched metal plate, or an explosion.
// This also means the products can form at a survivable distance from the
// heat source instead of only ever inside a lava flow that destroys them.

// Reactive products (sodium, potassium, phosphorus) ignite far below the
// temperature that creates them, so forming in place means combusting the
// same frame — the player only ever saw the flash. Instead the violent
// reaction kicks the newborn bead up out of the melt (real sodium beads
// famously dance across the surface), landing it cool with a short
// ignition-grace period: a real window to see it, inspect it, unlock it.
function ejectSmeltProduct(x, y, id) {
  for (let dy = 1; dy <= 10; dy++) {
    for (const dx of [0, -1, 1]) {
      const nx = x + dx, ny = y - dy;
      if (nx < 0 || nx >= W || ny < 0) continue;
      const j = idx(nx, ny);
      if (cells[j] === EMPTY) {
        setCell(j, id, AMBIENT);
        life[j] = 360;   // smelt grace, ~6 s — see the smelt-grace check in updateCell
        stamp[j] = frame;
        return true;
      }
    }
  }
  return false;
}

function rustContact(i, x, y) {
  if (temp[i] >= 800 && rand() < 0.01) {
    transform(i, E.GOLD);
    return true;
  }
  return false;
}

function ashContact(i, x, y) {
  if (temp[i] >= 700 && rand() < 0.0006) {
    const r = rand();
    // lead is stable at these temperatures — it just forms in place
    if (r < 0.4) { transform(i, E.LEAD); return true; }
    const product = r < 0.7 ? E.POTASSIUM : E.PHOSPHORUS;
    if (ejectSmeltProduct(x, y, product)) { transform(i, EMPTY); return true; }
    transform(i, product);   // sealed in — forms in place and takes its chances
    return true;
  }
  return false;
}

/* ---- radioactivity ----
 * Uranium does three real things:
 *  1. Streams radiation particles off its surface, constantly.
 *  2. Goes critical when massed: each cell's heating scales with how many
 *     radioactive neighbours surround it, so a speck stays merely warm
 *     while a big lump runs away to meltdown — a genuine critical-mass
 *     threshold emerges from the surface-loss-vs-volume-heating balance.
 *  3. Decays, over a very long time, into lead — the true endpoint of
 *     the real U-238 decay chain.
 */
const DIR8 = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

function updateUranium(i, x, y) {
  let n = 0, reflect = 0, absorb = 0;
  for (const [dx, dy] of NB8) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const o = cells[idx(nx, ny)];
    if (ELEMENTS[o].radioactive) n++;
    else if (o === E.BERYLLIUM) reflect++;    // real neutron reflector — bounces neutrons back in
    else if (o === E.BORON) absorb++;         // real control-rod material — soaks neutrons up
  }
  // criticality: quadratic in effective neighbour count, on top of base
  // selfHeat — beryllium inflates it, boron suppresses it
  const eff = Math.max(0, n + reflect * 0.5 - absorb * 1.5);
  temp[i] += eff * eff * 0.045;
  // radiation streams from exposed surfaces
  if (rand() < 0.004 + n * 0.0004) {
    const start = (rand() * 8) | 0;
    for (let k = 0; k < 8; k++) {
      const [dx, dy] = NB8[(start + k) % 8];
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const j = idx(nx, ny);
      if (cells[j] === EMPTY) {
        if (rand() < 0.5) {
        setCell(j, E.NEUTRON);
        }
        else if (rand() < 0.8) {
        setCell(j, E.ALPHA);
        }
        else if (rand() < 1) {
        setCell(j, E.BETA);
        }
        aux[j] = ((rand() * 8) | 0) | 8;   // bits 0-2 direction, bit 3 = assigned
        stamp[j] = frame;
        break;
      }
    }
  }
  // the slow march down the decay chain
  if (rand() < 0.000004) transform(i, E.LEAD);
  // alpha particles ARE helium nuclei — captured, they become the gas
  if (rand() < 0.00002) {
    for (const [dx, dy] of NB4) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const j = idx(nx, ny);
      if (cells[j] === EMPTY) { setCell(j, E.HELIUM); stamp[j] = frame; break; }
    }
  }
}

function updateNeutron(i, x, y) {
  if (--life[i] <= 0) { clearCell(i); return; }
  // hand-painted radiation has no direction yet — assign one
  if (!(aux[i] & 8)) aux[i] = ((rand() * 8) | 0) | 8;
  const d = DIR8[aux[i] & 7];
  let cx = x, cy = y;
  // travel in a straight line, attenuating through matter by density —
  // up to a few cells of penetration per frame
  for (let s = 0; s < 4; s++) {
    const nx = cx + d[0], ny = cy + d[1];
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) { clearCell(i); return; }
    const j = idx(nx, ny);
    const o = cells[j];
    if (o === EMPTY) { swap(i, j); return; }
    if (o === E.NEUTRON) { clearCell(i); return; }
    const oe = ELEMENTS[o];
    if (o === WALL || oe.density >= 1e9) { clearCell(i); return; }
    // gases barely absorb radiation, but chemistry still happens as the ray
    // transits — catalyse these on pass-through, independent of absorption
    if (o === E.OXYGEN) {
      if (rand() < 0.6) { transform(j, E.OZONE); clearCell(i); return; }
      cx = nx; cy = ny; continue;
    }
    // beryllium and boron get a real neutron cross-section instead of the
    // generic density-based absorption below: a reflector bounces the ray
    // straight back the way it came, an absorber captures it outright
    if (o === E.BERYLLIUM && rand() < 0.65) {
      aux[i] = ((aux[i] & 7) + 4) % 8 | 8;
      return;
    }
    if (o === E.BORON && rand() < 0.85) {
      temp[j] += 10;
      clearCell(i);
      return;
    }
    // lead is the real, dedicated radiation shield — denser metals (gold,
    // platinum, tungsten, uranium itself) tie it on the generic density
    // formula below, but lead blocks harder AND, being pure shielding
    // rather than an absorber, doesn't pick up the generic heat deposit
    if ((o === E.LEAD || o === E.MOLTEN_LEAD) && rand() < 0.92) {
      clearCell(i);
      return;
    }
    const absorb = Math.min(0.95, oe.density / 4000);
    if (rand() < absorb) {
      // --- element-specific radiation chemistry, all real effects ---
      if (o === E.WATER || o === E.SALTWATER) {
        // radiolysis: radiation splits water into hydrogen AND oxygen —
        // the actual mechanism behind reactor-accident hydrogen explosions
        const rr = rand();
        if (rr < 0.5) transform(j, E.HYDROGEN);
        else if (rr < 0.7) transform(j, E.OXYGEN);
      } else if (o === E.GLASS) {
        // real amethyst: quartz coloured by natural irradiation
        if (rand() < 0.02) transform(j, E.AMETHYST);
      } else if (ELEMENTS[o].radioactive) {
        // induced fission: an absorbed particle triggers extra decays,
        // letting chain reactions jump across air gaps between masses
        temp[j] += 20;
      } else if (o === E.GRAPHITE) {
        // Wigner energy: graphite stores radiation damage and dumps it
        // back out as heat — the cause of the real Windscale fire
        temp[j] += 15;
      } else if (o === E.PLANT) {
        const rr = rand();
        if (rr < 0.01) transform(j, E.BLIGHTBLOOM); // the great adaptation: feeds on the rays
        else if (rr < 0.05) transform(j, E.VINE);   // mutation: a hanging creeper
        else if (rr < 0.3) transform(j, EMPTY);     // withers
      } else if (o === E.BLIGHTBLOOM) {
        // radiotrophic: the radiation nourishes it — it heals and grows
        if (rand() < 0.3) {
          for (const [ex, ey] of NB4) {
            const bx = nx + ex, by = ny + ey;
            if (bx < 0 || bx >= W || by < 0 || by >= H) continue;
            const bj = idx(bx, by);
            if (cells[bj] === EMPTY) { setCell(bj, E.BLIGHTBLOOM); stamp[bj] = frame; break; }
          }
        }
        cx = nx; cy = ny; continue;   // passes through, spending nothing
      } else if (o === E.FLOWER) {
        if (rand() < 0.05) transform(j, E.CARNIFLORA);   // mutant carnivore
        else if (rand() < 0.05) transform(j, EMPTY);
      } else if (o === E.ALGAE) {
        if (rand() < 0.06) transform(j, E.PLANKTON);    // scatters into drifting cells
        else if (rand() < 0.25) transform(j, EMPTY);
      } else if (o === E.SEED) {
        // mutation breeding — real agriculture irradiates seeds on
        // purpose: most die, the odd one sprouts strangely vigorous
        if (rand() < 0.125) transform(j, E.PLANT);
        else if (rand() < 0.03) transform(j, EMPTY);
      } else if (o === E.OIL) {
        // radiolysis of hydrocarbons cracks them into lighter gases
        if (rand() < 0.05) transform(j, E.METHANE);
      } else if (o === E.SALT) {
        // irradiated rock salt really does grow metallic sodium
        // colloids (the famous blue F-centre discolouration)
        if (rand() < 0.015) transform(j, E.SODIUM);
      }
      temp[j] += 7.5;   // generic deposited energy, on top of any special effect
      clearCell(i);
      return;
    }
    cx = nx; cy = ny;   // passed through — keep boring onward
  }
  clearCell(i);   // spent after tunnelling that far
}

function updateAlpha(i, x, y) {
  if (--life[i] <= 0) { clearCell(i); return; }
  // hand-painted radiation has no direction yet — assign one
  if (!(aux[i] & 8)) aux[i] = ((rand() * 8) | 0) | 8;
  const d = DIR8[aux[i] & 7];
  let cx = x, cy = y;
  // travel in a straight line, attenuating through matter by density —
  // up to a few cells of penetration per frame
  for (let s = 0; s < 4; s++) {
    const nx = cx + d[0], ny = cy + d[1];
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) { clearCell(i); return; }
    const j = idx(nx, ny);
    const o = cells[j];
    if (o === EMPTY) { swap(i, j); return; }
    if (o === E.ALPHA) { clearCell(i); return; }
    const oe = ELEMENTS[o];
    if (o === WALL || oe.density >= 1e9) { clearCell(i); return; }
    // gases barely absorb radiation, but chemistry still happens as the ray
    // transits — catalyse these on pass-through, independent of absorption
    if (o === E.OXYGEN) {
      if (rand() < 0.12) { transform(j, E.OZONE); clearCell(i); return; }
      cx = nx; cy = ny; continue;
    }
    // beryllium and boron get a real neutron cross-section instead of the
    // generic density-based absorption below: a reflector bounces the ray
    // straight back the way it came, an absorber captures it outright
    if (o === E.BERYLLIUM && rand() < 0.97) {
      aux[i] = ((aux[i] & 7) + 4) % 8 | 8;
      return;
    }
    if (o === E.BORON && rand() < 0.95) {
      temp[j] += 10;
      clearCell(i);
      return;
    }
    // lead is the real, dedicated radiation shield — denser metals (gold,
    // platinum, tungsten, uranium itself) tie it on the generic density
    // formula below, but lead blocks harder AND, being pure shielding
    // rather than an absorber, doesn't pick up the generic heat deposit
    if ((o === E.LEAD || o === E.MOLTEN_LEAD) && rand() < 0.95) {
      clearCell(i);
      return;
    }
    const absorb = Math.min(0.95, oe.density / 4000);
    if (rand() < absorb) {
      // --- element-specific radiation chemistry, all real effects ---
      if (o === E.WATER || o === E.SALTWATER) {
        // radiolysis: radiation splits water into hydrogen AND oxygen —
        // the actual mechanism behind reactor-accident hydrogen explosions
        const rr = rand();
        if (rr < 0.10) transform(j, E.HYDROGEN);
        else if (rr < 0.14) transform(j, E.OXYGEN);
      } else if (o === E.GLASS) {
        // real amethyst: quartz coloured by natural irradiation
        if (rand() < 0.04) transform(j, E.AMETHYST);
      } else if (ELEMENTS[o].radioactive) {
        // induced fission: an absorbed particle triggers extra decays,
        // letting chain reactions jump across air gaps between masses
        temp[j] += 40;
      } else if (o === E.GRAPHITE) {
        // Wigner energy: graphite stores radiation damage and dumps it
        // back out as heat — the cause of the real Windscale fire
        temp[j] += 30;
      } else if (o === E.PLANT) {
        const rr = rand();
        if (rr < 0.02) transform(j, E.BLIGHTBLOOM); // the great adaptation: feeds on the rays
        else if (rr < 0.10) transform(j, E.VINE);   // mutation: a hanging creeper
        else if (rr < 0.6) transform(j, EMPTY);     // withers
      } else if (o === E.BLIGHTBLOOM) {
        // radiotrophic: the radiation nourishes it — it heals and grows
        if (rand() < 0.4) {
          for (const [ex, ey] of NB4) {
            const bx = nx + ex, by = ny + ey;
            if (bx < 0 || bx >= W || by < 0 || by >= H) continue;
            const bj = idx(bx, by);
            if (cells[bj] === EMPTY) { setCell(bj, E.BLIGHTBLOOM); stamp[bj] = frame; break; }
          }
        }
        cx = nx; cy = ny; continue;   // passes through, spending nothing
      } else if (o === E.FLOWER) {
        if (rand() < 0.1) transform(j, E.CARNIFLORA);   // mutant carnivore
        else if (rand() < 0.5) transform(j, EMPTY);
      } else if (o === E.ALGAE) {
        if (rand() < 0.12) transform(j, E.PLANKTON);    // scatters into drifting cells
        else if (rand() < 0.5) transform(j, EMPTY);
      } else if (o === E.SEED) {
        // mutation breeding — real agriculture irradiates seeds on
        // purpose: most die, the odd one sprouts strangely vigorous
        if (rand() < 0.25) transform(j, E.PLANT);
        else if (rand() < 0.6) transform(j, EMPTY);
      } else if (o === E.OIL) {
        // radiolysis of hydrocarbons cracks them into lighter gases
        if (rand() < 0.10) transform(j, E.METHANE);
      } else if (o === E.SALT) {
        // irradiated rock salt really does grow metallic sodium
        // colloids (the famous blue F-centre discolouration)
        if (rand() < 0.03) transform(j, E.SODIUM);
      }
      temp[j] += 15;   // generic deposited energy, on top of any special effect
      clearCell(i);
      return;
    }
    cx = nx; cy = ny;   // passed through — keep boring onward
  }
  clearCell(i);   // spent after tunnelling that far
}

function updateBeta(i, x, y) {
  if (--life[i] <= 0) { clearCell(i); return; }
  // hand-painted radiation has no direction yet — assign one
  if (!(aux[i] & 8)) aux[i] = ((rand() * 8) | 0) | 8;
  const d = DIR8[aux[i] & 7];
  let cx = x, cy = y;
  // travel in a straight line, attenuating through matter by density —
  // up to a few cells of penetration per frame
  for (let s = 0; s < 4; s++) {
    const nx = cx + d[0], ny = cy + d[1];
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) { clearCell(i); return; }
    const j = idx(nx, ny);
    const o = cells[j];
    if (o === EMPTY) { swap(i, j); return; }
    if (o === E.RADIATION) { clearCell(i); return; }
    const oe = ELEMENTS[o];
    if (o === WALL || oe.density >= 1e9) { clearCell(i); return; }
    // beryllium and boron get a real neutron cross-section instead of the
    // generic density-based absorption below: a reflector bounces the ray
    // straight back the way it came, an absorber captures it outright
    if (o === E.BERYLLIUM && rand() < 0.4) {
      aux[i] = ((aux[i] & 7) + 4) % 8 | 8;
      return;
    }
    if (o === E.BORON && rand() < 0.35) {
      temp[j] += 10;
      clearCell(i);
      return;
    }
    // lead is the real, dedicated radiation shield — denser metals (gold,
    // platinum, tungsten, uranium itself) tie it on the generic density
    // formula below, but lead blocks harder AND, being pure shielding
    // rather than an absorber, doesn't pick up the generic heat deposit
    if ((o === E.LEAD || o === E.MOLTEN_LEAD) && rand() < 0.6) {
      clearCell(i);
      return;
    }
    const absorb = Math.min(0.95, oe.density / 4000);
    if (rand() < absorb) {
      temp[j] += 7;   // generic deposited energy, on top of any special effect
      clearCell(i);
      return;
    }
    cx = nx; cy = ny;   // passed through — keep boring onward
  }
  clearCell(i);   // spent after tunnelling that far
}


function trySprout(i, x, y, spr) {
  // primed seeds (serotiny) only germinate once heated
  if (spr.primeHeat !== undefined && temp[i] < spr.primeHeat) return false;
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    if (spr.onIds.has(cells[idx(nx, ny)]) && rand() < spr.p) {
      transform(i, idOf(spr.to));
      return true;
    }
  }
  return false;
}

function organismCount(x, y, id) {
  let n = 0;
  for (const [dx, dy] of NB8) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    if (cells[idx(nx, ny)] === id) n++;
  }
  return n;
}

// Generic organism driver: reads el.bio and does spreading growth,
// devouring, seed/spore emission and death from toxins. Returns true if
// the cell was consumed/transformed and needs no further processing.
function updateOrganism(i, x, y, el) {
  const b = el.bio;
  const id = cells[i];

  // devour: carnivorous spread into adjacent prey
  if (b.devourIds) {
    for (const [dx, dy] of NB4) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const j = idx(nx, ny);
      if (b.devourIds.has(cells[j]) && rand() < 0.05) { transform(j, id); }
    }
  }

  // spreading growth into neighbouring medium
  if (b.spread) {
    for (const s of b.spread) {
      if (rand() >= s.p) continue;
      // "up: true" grows only upward (kelp); otherwise any of the 4
      const dirs = s.up ? [[0, -1], [-1, 0], [1, 0]] : NB4;
      const d = dirs[(rand() * dirs.length) | 0];
      const nx = x + d[0], ny = y + d[1];
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const j = idx(nx, ny);
      if (!s.onIds.has(cells[j])) continue;
      if (s.coldOnly !== undefined && temp[j] > s.coldOnly) continue;
      if (s.nearRadioactive) {
        // only grow into empty space that borders radiation/radioactive
        let near = false;
        for (const [ex, ey] of NB8) {
          const bx = nx + ex, by = ny + ey;
          if (bx < 0 || bx >= W || by < 0 || by >= H) continue;
          const bo = cells[idx(bx, by)];
          if (bo === E.ALPHA || ELEMENTS[bo].radioactive) { near = true; break; }
        }
        if (!near) continue;
      }
      transform(j, idOf(s.into));
    }
  }

  // emit airborne seeds/pollen/spores or drip nectar into empty neighbours
  if (b.emit) {
    for (const em of b.emit) {
      if (rand() >= em.p) continue;
      const nx = x, ny = y + (em.dir || -1);
      if (ny < 0 || ny >= H) continue;
      const j = idx(nx, ny);
      if (cells[j] === EMPTY) { setCell(j, idOf(em.to)); stamp[j] = frame; }
    }
  }

  return false;
}

function updateVine(i, x, y) {
  // hangs and grows downward; aux tracks depth so strands stay finite
  if (aux[i] < 12 && y < H - 1 && rand() < 0.01) {
    const below = idx(x, y + 1);
    if (cells[below] === EMPTY) {
      setCell(below, E.VINE);
      aux[below] = aux[i] + 1;
      stamp[below] = frame;
    }
  }
}

function updateReactiveMetal(i, x, y) {
  const el = ELEMENTS[cells[i]];
  const waterReact = el.waterReact !== undefined ? el.waterReact : 0.5;
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    const o = cells[j];
    if ((o === E.WATER || o === E.SALTWATER) && rand() < waterReact) {
      if (el.explosive) {
        // potassium: even more violent than sodium — a real explosion
        explode(x, y, el.explosive, el);
        clearCell(i);
      } else {
        // sodium: bursts into flame, releasing hydrogen — in sodium's
        // signature yellow, naturally
        setCell(i, E.FIRE, 900);
        life[i] = 20 + ((rand() * 20) | 0);
        aux[i] = el.flameIdx << 4;
      }
      setCell(j, E.HYDROGEN, 200);
      return true;
    }
  }
  return false;
}

function updateAmmoniaForming(i, x, y, id) {
  const partner = id === E.HYDROGEN ? E.NITROGEN_GAS : E.HYDROGEN;
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    if (cells[idx(nx, ny)] === partner && rand() < 0.01) {
      transform(i, E.AMMONIA);
      return true;
    }
  }
  return false;
}

function updateClone(i, x, y) {
  if (aux[i] === 0) {
    for (const [dx, dy] of NB4) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const o = cells[idx(nx, ny)];
      if (o !== EMPTY && o !== WALL && o !== E.CLONE && o !== E.HOLE) {
        aux[i] = o;
        break;
      }
    }
    return;
  }
  if (rand() < 0.08) {
    const order = NB4.slice().sort(() => rand() - 0.5);
    for (const [dx, dy] of order) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
      const j = idx(nx, ny);
      if (cells[j] === EMPTY) {
        setCell(j, aux[i]);
        stamp[j] = frame;
        return;
      }
    }
  }
}

function updateHole(i, x, y) {
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    const o = cells[j];
    if (o !== EMPTY && o !== WALL && o !== E.HOLE && o !== E.CLONE) {
      clearCell(j);
    }
  }
}

function updateVoid(i, x, y) {
  for (const [dx, dy] of NB4) {
    const nx = x + dx, ny = y + dy;
    if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
    const j = idx(nx, ny);
    const o = cells[j];
    if (o !== EMPTY && o !== WALL && o !== E.VOID && o !== E.HOLE && o !== E.CLONE) {
      if (rand() < 0.08) clearCell(j);
    }
  }
}


/* ---------------------------------------------------------------------
 * Rendering
 * ------------------------------------------------------------------- */
const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d");
const off = document.createElement("canvas");
const offCtx = off.getContext("2d");
let img, px;

// (Re)allocates every render-side buffer that's sized to the active
// world's W×H. Called from activate() whenever the active world changes,
// never on a plain window resize (that only changes the display scale).
function reallocRenderBuffers() {
  off.width = W; off.height = H;
  img = offCtx.createImageData(W, H);
  px = img.data;
  heatDelta = new Float32Array(N);
}

let scale = 4;
function fitCanvas() {
  const stage = document.getElementById("stage");
  const sw = stage.clientWidth, sh = stage.clientHeight;
  scale = Math.max(1, Math.floor(Math.min(sw / W, sh / H)));
  canvas.width = W * scale;
  canvas.height = H * scale;
  ctx.imageSmoothingEnabled = false;
}
window.addEventListener("resize", fitCanvas);

function heatColor(t) {
  // blue (cold) → dark → red → orange → yellow → white
  const v = Math.max(-50, Math.min(2000, t));
  if (v < AMBIENT) {
    // ramp must start from the same dark base as the warm side, or
    // near-ambient cells flash bright blue the instant they dip below it
    const f = Math.min(1, (AMBIENT - v) / 72);
    return [35 - f * 10, 30 + f * 70, 45 + f * 205];
  }
  const f = (v - AMBIENT) / 1978;
  if (f < 0.25) { const g = f / 0.25; return [40 + g * 140, 30, 40]; }
  if (f < 0.5)  { const g = (f - 0.25) / 0.25; return [180 + g * 75, 30 + g * 110, 20]; }
  if (f < 0.75) { const g = (f - 0.5) / 0.25; return [255, 140 + g * 90, 20 + g * 90]; }
  const g = (f - 0.75) / 0.25;
  return [255, 230 + g * 25, 110 + g * 145];
}

function elecColor(v, c) {
  // v: voltage (0..100 V), c: current magnitude
  const vf = Math.max(0, Math.min(1, Math.abs(v) / 100));
  const cf = Math.min(1, c * 1.5); // boost current visibility
  // Dark slate (0 V) -> electric blue (50 V) -> bright cyan/white (100 V) + yellow current pulse
  const r = Math.min(255, vf * 90 + cf * 220);
  const g = Math.min(255, vf * 180 + cf * 200);
  const b = Math.min(255, 35 + vf * 220 + cf * 80);
  return [r, g, b];
}

function render() {
  let p = 0;
  for (let i = 0; i < N; i++, p += 4) {
    const id = cells[i];
    const el = ELEMENTS[id];
    if (heatView) {
      // heat tint blended over the element so tiles stay recognisable
      const c = heatColor(temp[i]);
      const base = el.rgb[noise[i] % el.rgb.length];
      px[p]     = c[0] * 0.62 + base[0] * 0.38;
      px[p + 1] = c[1] * 0.62 + base[1] * 0.38;
      px[p + 2] = c[2] * 0.62 + base[2] * 0.38;
      px[p + 3] = 255;
      continue;
    }
    if (elecView) {
      const c = elecColor(volt[i], curr[i]);
      const base = el.rgb[noise[i] % el.rgb.length];
      px[p]     = c[0] * 0.72 + base[0] * 0.28;
      px[p + 1] = c[1] * 0.72 + base[1] * 0.28;
      px[p + 2] = c[2] * 0.72 + base[2] * 0.28;
      px[p + 3] = 255;
      continue;
    }
    // fire burning a flame-test fuel renders in that fuel's colour
    let variants = el.rgb;
    let tintedFlame = false;
    if (id === E.FIRE) {
      const fp = aux[i] >> 4;
      if (fp) { variants = FLAME_PALETTES[fp]; tintedFlame = true; }
    }
    const n = el.shimmer
      ? (noise[i] + ((frame * 7 + i) >> 3)) % variants.length
      : noise[i] % variants.length;
    let r = variants[n][0], g = variants[n][1], b = variants[n][2];
    // incandescence: hot things glow — but not over a flame-test tint,
    // which the orange-shifting glow would wash straight back to normal
    const t = temp[i];
    if (t > 400 && id !== EMPTY && !tintedFlame) {
      const glow = Math.min(1, (t - 400) / 1100);
      r = Math.min(255, r + glow * 200);
      g = Math.min(255, g + glow * 90);
      b = Math.max(0, b - glow * 20 + (t > 1300 ? (t - 1300) / 6 : 0));
    }
     // Live electrical current shimmer (only when current is actively flowing)
    const cMag = curr[i];
    if (cMag > 0.05 && id !== EMPTY) {
      const pulse = ((noise[i] + frame * 11) & 15) < 5 ? 1.0 : 0.35;
      const boost = Math.min(1, cMag * 0.9) * pulse;
      r = Math.min(255, r + boost * 140);
      g = Math.min(255, g + boost * 130);
      b = Math.min(255, b + boost * 60);
    }
    px[p] = r; px[p + 1] = g; px[p + 2] = b; px[p + 3] = 255;
  }
  offCtx.putImageData(img, 0, 0);
  ctx.drawImage(off, 0, 0, canvas.width, canvas.height);

  drawCharacter();

  // brush preview ring
  if (mouse.over && !inspectMode) {
    ctx.strokeStyle = "rgba(255,255,255,0.45)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc((mouse.gx + 0.5) * scale, (mouse.gy + 0.5) * scale, Math.max(0.5, brushSize - 1) * scale, 0, Math.PI * 2);
    ctx.stroke();
  }
}

/* ---------------------------------------------------------------------
 * Character — a Powder-Game-style controllable explorer.
 * Lives as an entity overlaid on the grid rather than as cells, so it
 * moves smoothly and the simulation flows around it; it samples the
 * cells it overlaps for collision, buoyancy and damage.
 * ------------------------------------------------------------------- */
let character = null;   // { x, y (feet, cell coords), vx, vy, hp, facing, walkFrame }
let inventory = [null, null, null, null]; // 4 slots: { id, temp, life, aux } or null
let activeSlot = 0;                       // index (0..3) of the slot last interacted with   // { id, temp, life, aux } held out in front, or null
const heldKeys = new Set();

// bounding box: 3 cells wide, 5 tall, feet-centred on (x, y)
function charSolidAt(cx, cy) {
  if (cx < 0 || cx >= W || cy >= H) return true;    // walls at world edges/floor
  if (cy < 0) return false;                          // open sky above
  const el = ELEMENTS[cells[idx(cx | 0, cy | 0)]];
  const s = el.state;
  return s === "powder" || s === "solid" || s === "structure";
}

function charBoxFree(fx, fy) {
  for (let dy = -4; dy <= 0; dy++)
    for (let dx = -1; dx <= 1; dx++)
      if (charSolidAt((fx + dx) | 0, (fy + dy) | 0)) return false;
  return true;
}

let charToastShown = false;

function spawnCharacter(cx, cy) {
  let fy = cy;
  for (let tries = 0; tries < 40 && !charBoxFree(cx, fy); tries++) fy--;
  const hp = character ? character.hp : 150;
  const facing = character ? character.facing : 1;
  character = { x: cx, y: fy, vx: 0, vy: 0, hp, facing, walkFrame: 0 };
  if (!charToastShown) {
    charToastShown = true;
    toast("Character placed — <b>arrows / WASD</b> to walk, jump and swim. <b>1–4</b> to pick up or place tiles.");
  }
}

function updateCharacter() {
  const c = character;
  if (!c) return;

  const torsoLiquid = (() => {
    const i = idx(c.x | 0, Math.max(0, (c.y - 2) | 0));
    return ELEMENTS[cells[i]].state === "liquid";
  })();

  // input
  let ax = 0;
  if (heldKeys.has("ArrowLeft") || heldKeys.has("a")) ax = -1;
  if (heldKeys.has("ArrowRight") || heldKeys.has("d")) ax = 1;
  c.vx = ax * (torsoLiquid ? 0.5 : 0.9);
  if (ax) { c.facing = ax; c.walkFrame++; }

  const grounded = charSolidAt((c.x - 1) | 0, (c.y + 1) | 0) ||
                   charSolidAt(c.x | 0, (c.y + 1) | 0) ||
                   charSolidAt((c.x + 1) | 0, (c.y + 1) | 0);
  if (heldKeys.has("ArrowUp") || heldKeys.has("w")) {
    if (torsoLiquid) c.vy = -0.9;          // swim
    else if (grounded) c.vy = -2.6;        // jump
  }

  // gravity & buoyancy
  c.vy += torsoLiquid ? 0.06 : 0.22;
  c.vy = torsoLiquid ? Math.max(-1.2, Math.min(1.0, c.vy)) : Math.min(3, c.vy);
  if (grounded && c.vy > 0) { c.vy = 0; c.y = Math.floor(c.y); }

  // horizontal move with 1-cell step-up
  if (c.vx !== 0) {
    const nx = c.x + c.vx;
    if (charBoxFree(nx, c.y)) c.x = nx;
    else if (charBoxFree(nx, c.y - 1)) { c.x = nx; c.y -= 1; }
  }
  // vertical move
  let remaining = c.vy;
  while (Math.abs(remaining) > 0.001) {
    const stepY = Math.max(-1, Math.min(1, remaining));
    if (charBoxFree(c.x, c.y + stepY)) { c.y += stepY; remaining -= stepY; }
    else {
      if (c.vy > 0) c.y = Math.floor(c.y);
      c.vy = 0;
      break;
    }
  }
  c.x = Math.max(1, Math.min(W - 2, c.x));
  if (c.y > H + 6) {
    character = null;
    clearInventory();
    toast("Your character fell out of the world.");
    return;
  }

  // --- environmental damage, sampled over the body ---
  let dmg = 0;
  for (let dy = -4; dy <= 0; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const cx2 = (c.x + dx) | 0, cy2 = (c.y + dy) | 0;
      if (cx2 < 0 || cx2 >= W || cy2 < 0 || cy2 >= H) continue;
      const i = idx(cx2, cy2);
      const o = cells[i];
      if (o === E.HOLE) { dmg = 1e9; break; }
      if (o === E.FIRE || o === E.EMBER) dmg += 2;
      else if (o === E.ACID) dmg += 2;
      else if (o === E.NEUTRON) dmg += 7;
      else if (o === E.ALPHA) dmg += 2.5;
      else if (o === E.BETA) dmg += 5;
      else if (o === E.GAMMA) dmg += 8.5;
      else if (o === E.ACID_GAS || o === E.CHLORINE_GAS) dmg += 0.3;
      const t = temp[i];
      if (t > 60) dmg += Math.min(4, (t - 60) * 0.004);
      else if (t < -40) dmg += Math.min(2, (-40 - t) * 0.01);
    }
  }
  if (dmg === 0 && c.hp < 100) c.hp = Math.min(100, c.hp + 0.05);
  c.hp -= dmg;
  if (c.hp <= 0) {
    for (let dy = -4; dy <= 0; dy++) {
      const i2 = idx(c.x | 0, Math.max(0, (c.y + dy) | 0));
      if (cells[i2] === EMPTY) { setCell(i2, E.SOUL); }
    }
    dropCarriedNear(c.x | 0, c.y | 0);
    character = null;
    toast("Your character perished. Place another when ready.");
  }
}

// pick up / place: reach two cells out in front, torso-height, and either
// grab the first solid tile there or, if already carrying one, set it
// down in the first open cell along that same reach
const PICKUP_PROOF = new Set([EMPTY, E.WALL, E.HOLE, E.CLONE]);
function reachIndices(c) {
  const fx = (c.x + c.facing * 2) | 0;
  const out = [];
  for (let dy = -3; dy <= -1; dy++) {
    const fy = (c.y + dy) | 0;
    if (fx < 0 || fx >= W || fy < 0 || fy >= H) continue;
    out.push(idx(fx, fy));
  }
  return out;
}

function clearInventory() {
  inventory = [null, null, null, null];
  activeSlot = 0;
}

function dropCarriedNear(cx, cy) {
  for (let slot = 0; slot < 4; slot++) {
    const item = inventory[slot];
    if (!item) continue;
    for (let dy = -4; dy <= 0; dy++) {
      const i = idx(Math.max(0, Math.min(W - 1, cx)), Math.max(0, Math.min(H - 1, cy + dy)));
      if (cells[i] === EMPTY) {
        setCell(i, item.id, item.temp);
        life[i] = item.life;
        aux[i] = item.aux;
        break;
      }
    }
    inventory[slot] = null;
  }
  activeSlot = 0;
}

function interactSlot(slot) {
  const c = character;
  if (!c || slot < 0 || slot >= 4) return;
  activeSlot = slot;
  const item = inventory[slot];

  if (item) {
    for (const i of reachIndices(c)) {
      if (cells[i] === EMPTY) {
        setCell(i, item.id, item.temp);
        life[i] = item.life;
        aux[i] = item.aux;
        toast(`[Slot ${slot + 1}] Placed ${ELEMENTS[item.id].label}.`);
        inventory[slot] = null;
        if (!inventory[activeSlot]) {
          const next = inventory.findIndex(x => x !== null);
          if (next !== -1) activeSlot = next;
        }
        return;
      }
    }
    toast(`[Slot ${slot + 1}] No room to put down ${ELEMENTS[item.id].label}.`);
  } else {
    for (const i of reachIndices(c)) {
      const id = cells[i];
      if (id !== EMPTY && !PICKUP_PROOF.has(id)) {
        inventory[slot] = { id, temp: temp[i], life: life[i], aux: aux[i] };
        clearCell(i);
        toast(`[Slot ${slot + 1}] Picked up ${ELEMENTS[id].label}.`);
        return;
      }
    }
  }
}

function drawCharacter() {
  // Dan-Ball-style pixel runner: built entirely from square blocks at
  // half-cell resolution — square head with an eye, stubby body, two
  // scurrying pixel legs, and a lean into the direction of travel.
  const c = character;
  if (!c) return;
  const s = scale, u = s / 2, f = c.facing;
  const fx = (c.x + 0.5) * s, fy = (c.y + 1) * s;   // feet baseline
  const running = c.vx !== 0;
  const airborne = Math.abs(c.vy) > 0.4;
  const phase = ((c.walkFrame / 3) | 0) % 2;

  // shear: when running, upper blocks shift toward the movement direction
  const headShift = running ? f * 2 : 0;   // in u
  const bodyShift = running ? f * 1 : 0;

  const block = (xu, yu, wu, hu, color) => {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(fx + xu * u), Math.round(fy + yu * u),
                 Math.ceil(wu * u), Math.ceil(hu * u));
  };
  const body = "#e8e8f0", dark = "#26262e";

  // head: 4u × 4u square
  block(-2 + headShift, -10, 4, 4, body);
  // eye: 1u square inset one block from the facing edge, so the head
  // stays a solid square with a dot rather than getting a notch cut out
  block(headShift + (f > 0 ? 0 : -1), -9, 1, 1, dark);
  // body: 2u wide, 3u tall, down to the hip
  block(-1 + bodyShift, -6, 2, 3, body);

  // carried tile: held out at arm's length in the facing direction
  const held = inventory[activeSlot];
  if (held) {
    const heldColor = ELEMENTS[held.id].colors[0];
    block(f > 0 ? 2 : -3, -8, 1.5, 1.5, heldColor);
  }


  // legs hang from the hip (y = -3), each one a hip block plus an
  // angled lower block so they stay visibly attached to the body
  if (airborne) {
    // tucked up while jumping/falling
    block(-1, -3, 1, 2, body);
    block(0, -3, 1, 2, body);
  } else if (running) {
    // scissor scurry: front leg kicks ahead, back leg trails, alternating
    const frontFoot = phase ? 1 : 2, backFoot = phase ? -2 : -1;
    block(f > 0 ? 0 : -1, -3, 1, 1, body);                          // front hip
    block(f > 0 ? frontFoot : -frontFoot - 1, -2, 1, 2, body);      // front foot
    block(f > 0 ? -1 : 0, -3, 1, 1, body);                          // back hip
    block(f > 0 ? backFoot : -backFoot - 1, -2, 1, 2, body);        // back foot
  } else {
    // standing: two straight columns under the body
    block(-1, -3, 1, 3, body);
    block(0, -3, 1, 3, body);
  }

  // health bar when hurt
  if (c.hp < 100) {
    const bw = 6 * s;
    ctx.fillStyle = "#5a1a1a";
    ctx.fillRect(fx - bw / 2, fy - 5.6 * s, bw, Math.max(2, s * 0.4));
    ctx.fillStyle = "#4fc45a";
    ctx.fillRect(fx - bw / 2, fy - 5.6 * s, bw * Math.max(0, c.hp) / 100, Math.max(2, s * 0.4));
  }
}

window.addEventListener("keydown", e => {
  if (e.target.tagName === "INPUT") return;
  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
    heldKeys.add(e.key);
    if (character) e.preventDefault();   // don't scroll the page while playing
  }
  if (["a", "d", "w", "s"].includes(e.key)) heldKeys.add(e.key);
});
window.addEventListener("keyup", e => {
  heldKeys.delete(e.key);
});

/* ---------------------------------------------------------------------
 * Painting
 * ------------------------------------------------------------------- */
let brushSize = 4;
let selected = E.SAND;
let inspectMode = false;
let eraserMode = false;

const mouse = { down: false, gx: 0, gy: 0, lastGx: 0, lastGy: 0, over: false };

function paintAt(cx, cy) {
  // the character isn't cells — placing it spawns/teleports the entity
  if (!eraserMode && selected === E.CHARACTER) { spawnCharacter(cx, cy); return; }
  const id = eraserMode ? EMPTY : selected;
  const el = ELEMENTS[id];
  const r = brushSize - 1;   // brush=1 → single particle at the cursor
  const solidPaint = el.state === "structure" || id === WALL ||
    ["WOOD", "METAL", "ICE", "GLASS", "OBSIDIAN", "PLANT", "CLONE", "HOLE", "WALL"].includes(el.name);
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy > r * r) continue;
      const x = cx + dx, y = cy + dy;
      if (x < 0 || x >= W || y < 0 || y >= H) continue;
      const i = idx(x, y);
      if (eraserMode) {
        if (cells[i] !== EMPTY) { clearCell(i); temp[i] = AMBIENT; }
        continue;
      }
      if (cells[i] !== EMPTY) continue;
      // powders/liquids/gases spray in loosely; structures paint dense
      if (!solidPaint && rand() > 0.55 && r > 1) continue;
      setCell(i, id);
    }
  }
}

function paintLine(x0, y0, x1, y1) {
  const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
  const steps = Math.max(dx, dy, 1);
  for (let s = 0; s <= steps; s++) {
    paintAt(Math.round(x0 + (x1 - x0) * s / steps), Math.round(y0 + (y1 - y0) * s / steps));
  }
}

function canvasPos(e) {
  const rect = canvas.getBoundingClientRect();
  return [
    Math.floor((e.clientX - rect.left) / scale),
    Math.floor((e.clientY - rect.top) / scale),
  ];
}

canvas.addEventListener("pointerdown", e => {
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  const [gx, gy] = canvasPos(e);
  mouse.gx = mouse.lastGx = gx;
  mouse.gy = mouse.lastGy = gy;
  if (inspectMode) { inspectCell(gx, gy); return; }
  mouse.down = true;
  paintAt(gx, gy);
});
canvas.addEventListener("pointermove", e => {
  const [gx, gy] = canvasPos(e);
  mouse.gx = gx; mouse.gy = gy; mouse.over = true;
  if (!mouse.down) { mouse.lastGx = gx; mouse.lastGy = gy; return; }
  paintLine(mouse.lastGx, mouse.lastGy, gx, gy);
  mouse.lastGx = gx; mouse.lastGy = gy;
});
window.addEventListener("pointerup", () => { mouse.down = false; });
canvas.addEventListener("pointerleave", () => { mouse.over = false; });

/* ---------------------------------------------------------------------
 * Inspect tool
 * ------------------------------------------------------------------- */
const ipPanel = document.getElementById("inspect-panel");

function inspectCell(x, y) {
  if (x < 0 || x >= W || y < 0 || y >= H) return;
  const i = idx(x, y);
  const id = cells[i];
  const el = ELEMENTS[id];

  document.getElementById("ip-name").textContent = el.label;
  const ipDesc = document.getElementById("ip-desc");
  ipDesc.textContent = el.desc;
  if (el.hint) {
    const hintLine = document.createElement("div");
    hintLine.className = "ip-hint";
    hintLine.textContent = `… ${el.hint} …`;
    ipDesc.appendChild(hintLine);
  }
  document.getElementById("ip-state").textContent =
    el.state === "energy" ? "energy / plasma" : el.state;
  document.getElementById("ip-temp").textContent = `${temp[i].toFixed(1)} °C`;
  document.getElementById("ip-density").textContent =
    el.density >= 1e9 ? "immovable" : `${el.density} kg/m³`;

  const props = [];
  if (el.melt) props.push(`melts at ${el.melt.t} °C → ${ELEMENTS[idOf(el.melt.to)].label}`);
  if (el.boil) props.push(`boils at ${el.boil.t} °C → ${ELEMENTS[idOf(el.boil.to)].label}`);
  if (el.freeze) props.push(`freezes at ${el.freeze.t} °C → ${ELEMENTS[idOf(el.freeze.to)].label}`);
  if (el.condense) props.push(`condenses at ${el.condense.t} °C → ${ELEMENTS[idOf(el.condense.to)].label}`);
  if (el.ign !== undefined) {
    const auto = el.autoIgn !== undefined ? el.autoIgn : el.ign + 300;
    props.push(auto <= el.ign
      ? `ignites at ${el.ign} °C from heat alone${el.explosive ? " (explosive!)" : ""}`
      : `ignites at ${el.ign} °C near flame, self-ignites at ${auto} °C${el.explosive ? " (explosive!)" : ""}`);
  }
  props.push(`conductivity: ${condLabel(el.cond)}`);
  document.getElementById("ip-props").textContent = props.length ? props.join("; ") : "—";

  ipPanel.classList.remove("hidden");

  if (id !== EMPTY) discover(id);
}
document.getElementById("inspect-close").addEventListener("click", () =>
  ipPanel.classList.add("hidden"));

/* ---------------------------------------------------------------------
 * UI: tabs, palette, controls
 * ------------------------------------------------------------------- */
const CATS = ["Powders", "Liquids", "Molten", "Gases", "Metals", "Alloys", "Gemstones", "Solids", "Life", "Technology", "Special"];
let activeCat = "Powders";

const tabsEl = document.getElementById("tabs");
for (const cat of CATS) {
  const b = document.createElement("button");
  b.className = "tab" + (cat === activeCat ? " active" : "");
  b.textContent = cat;
  b.addEventListener("click", () => {
    activeCat = cat;
    for (const t of tabsEl.children) t.classList.toggle("active", t === b);
    buildPalette();
  });
  tabsEl.appendChild(b);
}

const paletteEl = document.getElementById("palette");
const groupChoice = {};   // group name -> currently shown variant id

function makeElemButton(el, isSelected, isNew, extraLabel, onClick, title) {
  const b = document.createElement("button");
  b.className = "elem-btn" + (isSelected && !eraserMode && !inspectMode ? " selected" : "");
  if (isNew) b.classList.add("new-elem");
  const sw = document.createElement("span");
  sw.className = "swatch";
  sw.style.background = el.colors[0];
  b.appendChild(sw);
  b.appendChild(document.createTextNode(el.label + (extraLabel || "")));
  b.title = title || el.desc;
  b.addEventListener("click", onClick);
  paletteEl.appendChild(b);
}

function buildPalette(newId) {
  paletteEl.innerHTML = "";
  const doneGroups = new Set();
  // alphabetical within the tab, so a crowded palette stays scannable
  const tabEls = ELEMENTS
    .filter(el => el.cat === activeCat && discovered.has(el.id))
    .sort((a, b) => a.label.localeCompare(b.label));
  for (const el of tabEls) {
    if (el.group) {
      // variant family (e.g. metals) shares one palette slot; clicking the
      // already-selected button cycles to the next variant
      if (doneGroups.has(el.group)) continue;
      doneGroups.add(el.group);
      const members = ELEMENTS.filter(m =>
        m.group === el.group && m.cat === activeCat && discovered.has(m.id));
      let cur = groupChoice[el.group] !== undefined ? groupChoice[el.group] : members[0].id;
      if (!members.some(m => m.id === cur)) cur = members[0].id;
      groupChoice[el.group] = cur;
      const curEl = ELEMENTS[cur];
      const multi = members.length > 1;
      makeElemButton(
        curEl,
        members.some(m => m.id === selected),
        members.some(m => m.id === newId),
        multi ? " ▸" : "",
        () => {
          let next = cur;
          if (selected === cur && multi && !eraserMode && !inspectMode) {
            const k = members.findIndex(m => m.id === cur);
            next = members[(k + 1) % members.length].id;
          }
          groupChoice[el.group] = next;
          selectElement(next);
        },
        curEl.desc + (multi
          ? `\n\nClick again to switch: ${members.map(m => m.label).join(" → ")}`
          : ""),
      );
      continue;
    }

    makeElemButton(el, el.id === selected, el.id === newId, "",
      () => selectElement(el.id));
  }

  // a tab whose every element is still undiscovered shouldn't look broken
  if (paletteEl.children.length === 0) {
    const hint = document.createElement("span");
    hint.className = "palette-empty-hint";
    hint.textContent = "Nothing discovered here yet — everything in this tab must be created through reactions, then identified with Inspect.";
    paletteEl.appendChild(hint);
  }
}

function selectElement(id) {
  selected = id;
  eraserMode = false;
  setInspect(false);
  document.getElementById("sel-name").textContent = ELEMENTS[id].label;
  document.getElementById("btn-eraser").classList.remove("active");
  buildPalette();
}

function setInspect(on) {
  inspectMode = on;
  document.getElementById("btn-inspect").classList.toggle("active", on);
  canvas.style.cursor = on ? "help" : "crosshair";
  if (!on) ipPanel.classList.add("hidden");
}

document.getElementById("btn-inspect").addEventListener("click", () => {
  setInspect(!inspectMode);
  if (inspectMode) { eraserMode = false; document.getElementById("btn-eraser").classList.remove("active"); }
  buildPalette();
});
document.getElementById("btn-eraser").addEventListener("click", function () {
  eraserMode = !eraserMode;
  this.classList.toggle("active", eraserMode);
  if (eraserMode) setInspect(false);
  document.getElementById("sel-name").textContent = eraserMode ? "Eraser" : ELEMENTS[selected].label;
  buildPalette();
});
document.getElementById("btn-heatview").addEventListener("click", function () {
  heatView = !heatView;
  this.classList.toggle("active", heatView);
});
document.getElementById("btn-elecview").addEventListener("click", function () {
  elecView = !elecView;
  if (elecView) {
    heatView = false;
    document.getElementById("btn-heatview").classList.remove("active");
  }
  this.classList.toggle("active", elecView);
});
document.getElementById("btn-pause").addEventListener("click", function () {
  paused = !paused;
  this.textContent = paused ? "▶ Play" : "‖ Pause";
  this.classList.toggle("active", paused);
});
document.getElementById("btn-clear").addEventListener("click", () => {
  cells.fill(EMPTY);
  temp.fill(AMBIENT);
  life.fill(0);
  aux.fill(0);
  volt.fill(0);
  curr.fill(0);
  character = null;
  clearInventory();
});

const brushInput = document.getElementById("brush");
brushInput.addEventListener("input", () => {
  brushSize = +brushInput.value;
  document.getElementById("brush-size").textContent = brushSize;
});

window.addEventListener("keydown", e => {
  if (e.target.tagName === "INPUT") return;
  switch (e.key) {
    case " ": e.preventDefault(); document.getElementById("btn-pause").click(); break;
    case "i": case "I": document.getElementById("btn-inspect").click(); break;
    case "e": case "E": document.getElementById("btn-eraser").click(); break;
    case "h": case "H": document.getElementById("btn-heatview").click(); break;
    case "v": case "V": document.getElementById("btn-elecview").click(); break;
    case "c": case "C": document.getElementById("btn-clear").click(); break;
    case "x": case "X": document.getElementById("btn-codex").click(); break;
    case "1": case "2": case "3": case "4":
      if (character && !e.repeat) interactSlot(Number(e.key) - 1);
      break;
    case "Escape": closeCodex(); closeExportPanel(); break;
    case "[": brushInput.value = Math.max(1, brushSize - 1); brushInput.dispatchEvent(new Event("input")); break;
    case "]": brushInput.value = Math.min(24, brushSize + 1); brushInput.dispatchEvent(new Event("input")); break;
  }
});

function updateHoverInfo(x, y) {
  const el = document.getElementById("hover-info");
  if (x < 0 || x >= W || y < 0 || y >= H) { el.textContent = ""; return; }
  const i = idx(x, y);
  const e = ELEMENTS[cells[i]];
  const name = discovered.has(cells[i]) || cells[i] === EMPTY ? e.label : "???";
  const v = volt[i], a = curr[i];
  const eStr = (elecView || Math.abs(v) > 0.2 || a > 0.05)
    ? ` · ${v.toFixed(1)} V · ${a.toFixed(2)} A`
    : "";
  el.textContent = `${name} · ${temp[i].toFixed(0)} °C${eStr}`;
}

function updateDiscoveryCount() {
  const total = ELEMENTS.filter(e => e.cat).length;
  const found = ELEMENTS.filter(e => e.cat && discovered.has(e.id)).length;
  document.getElementById("discovery-count").textContent = `Elements: ${found} / ${total}`;
}

/* ---------------------------------------------------------------------
 * Element codex — a full catalogue, discovered or not
 * ------------------------------------------------------------------- */
// Stable catalogue numbers: every real, placeable element gets one
// (EMPTY is the void between them and isn't listed).
const CATALOGUE = ELEMENTS.filter(e => e.cat);
CATALOGUE.forEach((e, i) => { e.catalogueNum = i + 1; });

const STATE_LABELS = {
  powder: "Powder", liquid: "Liquid", gas: "Gas",
  solid: "Solid", structure: "Structure", energy: "Energy / plasma",
};

function fmtTemp(t) { return `${t} °C`; }

// The simulation's own 0..1 conductivity value — how fast heat actually
// moves through this element in-game (see conductHeat()).
function condLabel(c) {
  const tier =
    c >= 0.7 ? "excellent conductor" :
    c >= 0.3 ? "moderate conductor" :
    c >= 0.1 ? "poor conductor" : "insulator";
  return `${c.toFixed(2)} — ${tier}`;
}

function drawCodexSwatch(canvas, el, known) {
  const ctx2 = canvas.getContext("2d");
  const s = canvas.width;
  ctx2.imageSmoothingEnabled = false;
  if (!known) {
    ctx2.fillStyle = "#232329";
    ctx2.fillRect(0, 0, s, s);
    ctx2.fillStyle = "#55555f";
    ctx2.font = "bold 20px sans-serif";
    ctx2.textAlign = "center";
    ctx2.textBaseline = "middle";
    ctx2.fillText("?", s / 2, s / 2 + 1);
    return;
  }
  const cell = 4;
  for (let y = 0; y < s; y += cell) {
    for (let x = 0; x < s; x += cell) {
      const c = el.rgb[(Math.random() * el.rgb.length) | 0];
      ctx2.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`;
      ctx2.fillRect(x, y, cell, cell);
    }
  }
}

function buildCodex() {
  const list = document.getElementById("codex-list");
  list.innerHTML = "";
  for (const cat of CATS) {
    const section = CATALOGUE
      .filter(el => el.cat === cat)
      .sort((a, b) =>
        (a.hidden === b.hidden)
          ? a.label.localeCompare(b.label)
          : (a.hidden ? 1 : -1));   // starters first, then discoverables
    const found = section.filter(el => discovered.has(el.id)).length;
    const header = document.createElement("div");
    header.className = "codex-section";
    header.textContent = `${cat} — ${found} / ${section.length}`;
    list.appendChild(header);
    buildCodexSection(list, section);
  }

  const foundAll = CATALOGUE.filter(e => discovered.has(e.id)).length;
  document.getElementById("codex-progress").textContent = `${foundAll} / ${CATALOGUE.length} discovered`;
}

function buildCodexSection(list, sectionEls) {
  for (const el of sectionEls) {
    const known = discovered.has(el.id);
    const entry = document.createElement("div");
    entry.className = "codex-entry" + (known ? "" : " unknown");

    const num = document.createElement("div");
    num.className = "codex-num";
    num.textContent = "#" + String(el.catalogueNum).padStart(2, "0");
    entry.appendChild(num);

    const canvas = document.createElement("canvas");
    canvas.className = "codex-swatch";
    canvas.width = 40; canvas.height = 40;
    drawCodexSwatch(canvas, el, known);
    entry.appendChild(canvas);

    const body = document.createElement("div");
    body.className = "codex-body";

    const titleRow = document.createElement("div");
    titleRow.className = "codex-title-row";
    const h4 = document.createElement("h4");
    h4.textContent = known ? el.label : "??????";
    titleRow.appendChild(h4);
    const catSpan = document.createElement("span");
    catSpan.className = "codex-cat";
    catSpan.textContent = el.cat;
    titleRow.appendChild(catSpan);
    body.appendChild(titleRow);

    if (known) {
      const desc = document.createElement("div");
      desc.className = "codex-desc";
      desc.textContent = el.desc;
      body.appendChild(desc);
      if (el.hint) {
        const hint = document.createElement("div");
        hint.className = "codex-hint";
        hint.textContent = `… ${el.hint} …`;
        body.appendChild(hint);
      }

      const stats = document.createElement("dl");
      stats.className = "codex-stats";
      const addStat = (k, v) => {
        const dt = document.createElement("dt"); dt.textContent = k;
        const dd = document.createElement("dd"); dd.textContent = v;
        stats.appendChild(dt); stats.appendChild(dd);
      };
      addStat("State", STATE_LABELS[el.state] || el.state);
      addStat("Density", el.density >= 1e9 ? "immovable" : `${el.density} kg/m³`);
      addStat("Conductivity", condLabel(el.cond));
      if (el.melt) addStat("Melting point", `${fmtTemp(el.melt.t)} → ${ELEMENTS[idOf(el.melt.to)].label}`);
      if (el.freeze) addStat("Freezing point", `${fmtTemp(el.freeze.t)} → ${ELEMENTS[idOf(el.freeze.to)].label}`);
      if (el.boil) addStat("Boiling point", `${fmtTemp(el.boil.t)} → ${ELEMENTS[idOf(el.boil.to)].label}`);
      if (el.condense) addStat("Condensation point", `${fmtTemp(el.condense.t)} → ${ELEMENTS[idOf(el.condense.to)].label}`);
      if (el.ign !== undefined) {
        const auto = el.autoIgn !== undefined ? el.autoIgn : el.ign + 300;
        if (auto <= el.ign) {
          // ignition == autoignition: heat alone sets it off, no flame
          // required — say so, or "near flame" reads as a false promise
          // that it's safe to heat in a sealed box
          addStat("Ignites", `${fmtTemp(el.ign)} — heat alone, no flame needed`);
        } else {
          addStat("Ignites (near flame)", fmtTemp(el.ign));
          addStat("Self-ignites", fmtTemp(auto));
        }
        if (el.explosive) addStat("Blast radius", `${el.explosive} cells${el.blastHeat ? ` @ ${el.blastHeat.toLocaleString()} °C` : ""}`);
      }
      body.appendChild(stats);

      const obtain = document.createElement("div");
      obtain.className = "codex-obtain";
      const b = document.createElement("b");
      b.textContent = el.hidden ? "How to obtain: " : "Available from the start.";
      obtain.appendChild(b);
      if (el.hidden) obtain.appendChild(document.createTextNode(el.obtain || ""));
      body.appendChild(obtain);
    } else {
      const desc = document.createElement("div");
      desc.className = "codex-desc";
      desc.textContent = "Undiscovered. Find it in the world and inspect it to unlock this entry.";
      body.appendChild(desc);
    }

    entry.appendChild(body);
    list.appendChild(entry);
  }

  const found = CATALOGUE.filter(e => discovered.has(e.id)).length;
  document.getElementById("codex-progress").textContent = `${found} / ${CATALOGUE.length} discovered`;
}

function openCodex() {
  buildCodex();
  document.getElementById("codex-panel").classList.remove("hidden");
  document.getElementById("codex-overlay").classList.remove("hidden");
}
function closeCodex() {
  document.getElementById("codex-panel").classList.add("hidden");
  document.getElementById("codex-overlay").classList.add("hidden");
}
document.getElementById("btn-codex").addEventListener("click", openCodex);
document.getElementById("codex-close").addEventListener("click", closeCodex);
document.getElementById("codex-overlay").addEventListener("click", closeCodex);
document.getElementById("codex-reset").addEventListener("click", () => {
  if (!confirm("Forget every discovered element and start the hunt over? Starters stay.")) return;
  try { localStorage.removeItem(SAVE_KEY); } catch (e) {}
  discovered.clear();
  for (const el of ELEMENTS) if (!el.hidden) discovered.add(el.id);
  // fall back to a starter if the current selection just vanished
  if (!discovered.has(selected)) selectElement(E.SAND);
  buildPalette();
  updateDiscoveryCount();
  buildCodex();
  toast("Discoveries reset — the codex is a mystery again.");
});

function toast(html) {
  const t = document.createElement("div");
  t.className = "toast";
  t.innerHTML = html;
  document.getElementById("toasts").appendChild(t);
  setTimeout(() => t.remove(), 3800);
}

/* ---------------------------------------------------------------------
 * Main loop
 * ------------------------------------------------------------------- */
let lastFpsTime = performance.now(), fpsFrames = 0;

function loop() {
  // keep painting while the button is held, even if the pointer is still
  if (mouse.down && !inspectMode) paintAt(mouse.gx, mouse.gy);
  if (!paused) updateCharacter();
  if (!paused) step();
  render();
  // refresh every frame, not just on pointermove — the cell under a
  // stationary cursor keeps changing (falls away, cools, burns out)
  if (mouse.over) updateHoverInfo(mouse.gx, mouse.gy);

  fpsFrames++;
  const now = performance.now();
  if (now - lastFpsTime > 1000) {
    document.getElementById("fps").textContent = `${fpsFrames} fps`;
    fpsFrames = 0;
    lastFpsTime = now;
  }
  requestAnimationFrame(loop);
}

/* ---- a small starter scene so the testing sandbox isn't empty ---- */
function starterScene() {
  // ground of sand with a stone shelf
  for (let x = 0; x < W; x++) {
    const gh = H - 8 - ((Math.sin(x * 0.05) * 3) | 0);
    for (let y = gh; y < H; y++) setCell(idx(x, y), E.SAND);
  }
}

/* ---------------------------------------------------------------------
 * World mode + presets
 *
 * The World grid is much bigger than Testing and reaches from the ground
 * up to open sky — "the top of the atmosphere" is just empty air at the
 * top of a tall map. Each preset picks its own ambient temperature, so
 * e.g. Ice World's whole atmosphere is far below freezing and anything
 * exposed to open air on that map will drift toward it over time (see
 * AMBIENT_DRIFT_RATE / conductHeat()).
 * ------------------------------------------------------------------- */
function groundY(x, baseFrac, amp, freq) {
  return H - Math.floor(H * baseFrac) + ((Math.sin(x * freq) * amp) | 0);
}

// smoothstep, 0..1
function smooth01(t) { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); }

function buildEarthPreset() {
  // coastline as a smooth ramp, not a cliff: land height blends into a
  // deeper seabed over `beachWidth` columns so the shoreline tapers into
  // real shallows instead of pinning a slab of water against a wall.
  // Crucially, dry land must sit well *above* sea level (a smaller y —
  // higher elevation), or the ocean has nothing to stop it flowing
  // sideways across the "land" at the sea's own surface height.
  const oceanCenter = W * 0.64;
  const beachWidth = Math.max(18, Math.floor(W * 0.12));
  const seaLevel = H - Math.floor(H * 0.16) - 10;
  const landBase = seaLevel - 40;   // dry land: a solid 40 rows above the waterline
  const seabedBase = seaLevel + 40; // seabed: 40 rows below the waterline
  for (let x = 0; x < W; x++) {
    const wobble = (Math.sin(x * 0.04) * 4) | 0;
    const s = smooth01((x - (oceanCenter - beachWidth)) / (beachWidth * 2));
    const gy = Math.round(landBase + wobble + s * (seabedBase - landBase));
    for (let y = gy; y < H; y++) setCell(idx(x, y), y > gy + 8 ? E.STONE : E.SAND);
    if (gy > seaLevel) for (let y = seaLevel; y < gy; y++) setCell(idx(x, y), E.WATER);
  }
  // PLANT has no death/decay — it only ever spreads into water it touches
  // and never stops, so a forest needs a wide safety margin from the
  // shoreline or it will eventually consume the entire ocean one cell at
  // a time. Keep trees well clear of the whole beach transition zone.
  const forestZone = Math.max(30, oceanCenter - beachWidth * 2 - 20);
  for (let t = 0; t < 8; t++) {
    const tx = 8 + ((rand() * forestZone) | 0);
    const gy = groundY(tx, 0.16, 4, 0.04);
    const th = 10 + ((rand() * 8) | 0);
    for (let y = gy - th; y < gy; y++) setCell(idx(tx, y), E.WOOD);
    for (let dx = -2; dx <= 2; dx++)
      for (let dy = -2; dy <= 2; dy++)
        if (dx * dx + dy * dy <= 5) setCell(idx(tx + dx, gy - th + dy), E.PLANT);
  }
}

function buildIceWorldPreset() {
  for (let x = 0; x < W; x++) {
    const gy = groundY(x, 0.16, 3, 0.05);
    for (let y = gy; y < H; y++) setCell(idx(x, y), y > gy + 5 ? E.STONE : E.SNOW);
  }
  // a lens-shaped lake basin, deep in the middle and tapering to nothing
  // at the banks — left as liquid water on purpose: with the ambient this
  // cold, watching it freeze over on its own is the point of this preset
  const lakeCenter = W * 0.5, lakeRadius = W * 0.17, maxDepth = 15;
  for (let x = 0; x < W; x++) {
    const dist = Math.abs(x - lakeCenter);
    if (dist >= lakeRadius) continue;
    const depth = Math.round(maxDepth * Math.cos((dist / lakeRadius) * (Math.PI / 2)));
    if (depth < 1) continue;
    const gy = groundY(x, 0.16, 3, 0.05);
    for (let y = gy - depth; y < gy; y++) setCell(idx(x, y), E.WATER);
  }
  // real icicles: wide base planted in the ground, tapering to a point —
  // not the inverted "cone on a pole" you'd get tapering the other way
  for (let t = 0; t < 10; t++) {
    const tx = 5 + ((rand() * (W - 10)) | 0);
    const gy = groundY(tx, 0.16, 3, 0.05);
    const h = 6 + ((rand() * 10) | 0);
    for (let yy = 0; yy < h; yy++) {
      const width = Math.max(0, 2 - ((h - 1 - yy) / 3 | 0));
      for (let dx = -width; dx <= width; dx++) setCell(idx(tx + dx, gy - h + yy), E.ICE);
    }
  }
}

// Exact layout captured via the in-game Export Map tool (a hand-tuned
// Volcanic World session) and baked in as the preset's fixed starting
// state, replacing the procedural generator this preset used before.
const VOLCANIC_MAP_RUNS = "EMPTY*59263,STONE*3,EMPTY*436,STONE*4,EMPTY*436,STONE*4,EMPTY*435,STONE*6,EMPTY*77,STONE*1,EMPTY*356,STONE*6,EMPTY*76,STONE*2,EMPTY*356,STONE*6,EMPTY*75,STONE*4,EMPTY*354,STONE*7,EMPTY*74,STONE*5,EMPTY*354,STONE*8,EMPTY*73,STONE*6,EMPTY*353,STONE*8,EMPTY*73,STONE*7,EMPTY*352,STONE*9,EMPTY*71,STONE*8,EMPTY*351,STONE*10,EMPTY*71,STONE*8,EMPTY*351,STONE*10,EMPTY*71,STONE*9,EMPTY*350,STONE*10,EMPTY*71,STONE*9,EMPTY*349,STONE*11,EMPTY*70,STONE*10,EMPTY*349,STONE*12,EMPTY*68,STONE*11,EMPTY*349,STONE*12,EMPTY*68,STONE*12,EMPTY*348,STONE*13,EMPTY*67,STONE*12,EMPTY*347,STONE*14,EMPTY*67,STONE*13,EMPTY*345,STONE*15,EMPTY*16,LAVA*1,EMPTY*1,LAVA*1,EMPTY*6,LAVA*1,EMPTY*2,LAVA*2,EMPTY*1,LAVA*2,EMPTY*1,LAVA*2,EMPTY*1,LAVA*5,EMPTY*3,LAVA*1,EMPTY*21,STONE*14,EMPTY*344,STONE*15,EMPTY*2,LAVA*1,EMPTY*1,LAVA*2,EMPTY*1,LAVA*1,EMPTY*1,LAVA*38,EMPTY*2,LAVA*1,EMPTY*15,STONE*16,EMPTY*344,STONE*15,LAVA*53,EMPTY*12,STONE*16,EMPTY*344,STONE*15,LAVA*57,EMPTY*8,STONE*16,EMPTY*344,STONE*15,LAVA*60,EMPTY*1,LAVA*2,EMPTY*1,LAVA*1,STONE*17,EMPTY*342,STONE*16,LAVA*65,STONE*17,EMPTY*342,STONE*17,LAVA*63,STONE*19,EMPTY*340,STONE*18,LAVA*63,STONE*19,EMPTY*340,STONE*19,LAVA*62,STONE*20,EMPTY*339,STONE*19,LAVA*62,STONE*20,EMPTY*338,STONE*20,LAVA*61,STONE*21,EMPTY*338,STONE*21,LAVA*60,STONE*21,EMPTY*337,STONE*22,LAVA*60,STONE*23,EMPTY*335,STONE*22,LAVA*60,STONE*23,EMPTY*334,STONE*23,LAVA*60,STONE*23,EMPTY*334,STONE*23,LAVA*60,STONE*24,EMPTY*333,STONE*24,LAVA*59,STONE*24,EMPTY*332,STONE*25,LAVA*58,STONE*26,EMPTY*330,STONE*27,LAVA*57,STONE*27,EMPTY*329,STONE*27,LAVA*57,STONE*28,EMPTY*328,STONE*28,LAVA*56,STONE*29,EMPTY*327,STONE*28,LAVA*55,STONE*30,EMPTY*326,STONE*29,LAVA*55,STONE*31,EMPTY*325,STONE*29,LAVA*54,STONE*32,EMPTY*325,STONE*29,LAVA*54,STONE*34,EMPTY*321,STONE*31,LAVA*54,STONE*34,EMPTY*321,STONE*32,LAVA*52,STONE*37,EMPTY*319,STONE*32,LAVA*52,STONE*38,EMPTY*317,STONE*33,LAVA*52,STONE*38,EMPTY*317,STONE*33,LAVA*52,STONE*39,EMPTY*315,STONE*34,LAVA*52,STONE*40,EMPTY*313,STONE*35,LAVA*51,STONE*42,EMPTY*312,STONE*35,LAVA*51,STONE*43,EMPTY*310,STONE*36,LAVA*50,STONE*45,EMPTY*308,STONE*37,LAVA*50,STONE*46,EMPTY*306,STONE*38,LAVA*50,STONE*47,EMPTY*304,STONE*40,LAVA*49,STONE*47,EMPTY*303,STONE*41,LAVA*48,STONE*49,EMPTY*302,STONE*41,LAVA*48,STONE*50,EMPTY*299,STONE*43,LAVA*48,STONE*50,EMPTY*299,STONE*44,LAVA*47,STONE*52,EMPTY*296,STONE*45,LAVA*46,STONE*54,EMPTY*295,STONE*45,LAVA*46,STONE*54,EMPTY*294,STONE*47,LAVA*45,STONE*55,EMPTY*292,STONE*48,LAVA*45,STONE*58,EMPTY*288,STONE*49,LAVA*44,STONE*60,EMPTY*287,STONE*49,LAVA*44,STONE*61,EMPTY*285,STONE*50,LAVA*44,STONE*62,EMPTY*283,STONE*51,LAVA*44,STONE*63,EMPTY*282,STONE*51,LAVA*44,STONE*64,EMPTY*281,STONE*51,LAVA*44,STONE*65,EMPTY*279,STONE*53,LAVA*43,STONE*66,EMPTY*277,STONE*54,LAVA*43,STONE*67,EMPTY*275,STONE*55,LAVA*44,STONE*67,EMPTY*273,STONE*57,LAVA*43,STONE*69,EMPTY*270,STONE*58,LAVA*43,STONE*70,EMPTY*268,STONE*59,LAVA*43,STONE*71,EMPTY*264,STONE*62,LAVA*43,STONE*72,EMPTY*258,STONE*2,EMPTY*1,STONE*65,LAVA*42,STONE*74,EMPTY*254,STONE*70,LAVA*41,STONE*75,EMPTY*246,STONE*1,EMPTY*1,STONE*4,EMPTY*1,STONE*72,LAVA*40,STONE*75,EMPTY*244,STONE*81,LAVA*39,STONE*76,EMPTY*241,STONE*85,LAVA*38,STONE*76,EMPTY*241,STONE*85,LAVA*38,STONE*76,EMPTY*239,STONE*87,LAVA*38,STONE*76,EMPTY*238,STONE*88,LAVA*38,STONE*76,EMPTY*237,STONE*89,LAVA*38,STONE*76,EMPTY*236,STONE*90,LAVA*38,STONE*76,EMPTY*235,STONE*91,LAVA*38,STONE*76,EMPTY*233,STONE*93,LAVA*38,STONE*76,EMPTY*230,STONE*96,LAVA*37,STONE*77,EMPTY*228,STONE*98,LAVA*37,STONE*77,EMPTY*227,STONE*99,LAVA*36,STONE*78,EMPTY*223,STONE*103,LAVA*36,STONE*78,EMPTY*218,STONE*2,EMPTY*2,STONE*105,LAVA*34,STONE*79,EMPTY*216,STONE*111,LAVA*33,STONE*80,EMPTY*215,STONE*112,LAVA*33,STONE*80,EMPTY*214,STONE*113,LAVA*32,STONE*81,EMPTY*212,STONE*115,LAVA*32,STONE*81,EMPTY*208,STONE*1,EMPTY*1,STONE*117,LAVA*32,STONE*81,EMPTY*200,STONE*128,LAVA*31,STONE*81,EMPTY*195,STONE*1,EMPTY*3,STONE*129,LAVA*30,STONE*82,EMPTY*193,STONE*4,EMPTY*1,STONE*130,LAVA*30,STONE*82,EMPTY*191,STONE*137,LAVA*30,STONE*82,EMPTY*189,STONE*139,LAVA*30,STONE*82,EMPTY*189,STONE*139,LAVA*29,STONE*83,EMPTY*187,STONE*141,LAVA*29,STONE*83,EMPTY*187,STONE*141,LAVA*29,STONE*83,EMPTY*187,STONE*141,LAVA*29,STONE*83,EMPTY*186,STONE*142,LAVA*29,STONE*83,EMPTY*186,STONE*142,LAVA*29,STONE*83,EMPTY*185,STONE*143,LAVA*29,STONE*83,EMPTY*184,STONE*144,LAVA*29,STONE*83,EMPTY*184,STONE*144,LAVA*29,STONE*83,EMPTY*183,STONE*145,LAVA*28,STONE*84,EMPTY*183,STONE*146,LAVA*27,STONE*84,EMPTY*182,STONE*147,LAVA*27,STONE*84,EMPTY*157,LAVA*1,EMPTY*6,LAVA*1,EMPTY*1,LAVA*10,EMPTY*1,LAVA*4,STONE*148,LAVA*27,STONE*84,EMPTY*59,STONE*2,EMPTY*1,STONE*1,EMPTY*1,STONE*1,EMPTY*86,LAVA*2,EMPTY*1,LAVA*26,STONE*149,LAVA*27,STONE*84,EMPTY*51,STONE*1,EMPTY*2,STONE*12,EMPTY*64,LAVA*1,EMPTY*7,LAVA*1,EMPTY*1,LAVA*1,EMPTY*1,LAVA*1,EMPTY*2,LAVA*1,EMPTY*1,LAVA*1,EMPTY*1,LAVA*31,STONE*150,LAVA*26,STONE*91,EMPTY*43,STONE*16,EMPTY*1,LAVA*1,EMPTY*1,LAVA*1,EMPTY*4,LAVA*3,EMPTY*3,LAVA*1,EMPTY*5,LAVA*1,EMPTY*10,LAVA*1,EMPTY*3,LAVA*2,EMPTY*2,LAVA*1,EMPTY*2,LAVA*6,EMPTY*1,LAVA*64,STONE*151,LAVA*26,STONE*98,EMPTY*35,STONE*17,LAVA*28,EMPTY*1,LAVA*83,STONE*152,LAVA*26,STONE*106,EMPTY*25,STONE*19,LAVA*111,STONE*153,LAVA*26,STONE*151,LAVA*108,STONE*155,LAVA*26,STONE*151,LAVA*107,STONE*156,LAVA*26,STONE*151,LAVA*106,STONE*157,LAVA*26,STONE*152,LAVA*104,STONE*158,LAVA*26,STONE*152,LAVA*103,STONE*159,LAVA*26,STONE*153,LAVA*101,STONE*160,LAVA*26,STONE*153,LAVA*99,STONE*162,LAVA*26,STONE*154,LAVA*97,STONE*164,LAVA*25,STONE*155,LAVA*95,STONE*165,LAVA*24,STONE*157,LAVA*93,STONE*166,LAVA*24,STONE*158,LAVA*91,STONE*167,LAVA*24,STONE*160,LAVA*88,STONE*168,LAVA*23,STONE*162,LAVA*86,STONE*169,LAVA*23,STONE*163,LAVA*83,STONE*172,LAVA*22,STONE*164,LAVA*80,STONE*174,LAVA*22,STONE*165,LAVA*78,STONE*175,LAVA*21,STONE*168,LAVA*74,STONE*178,LAVA*20,STONE*169,LAVA*71,STONE*180,LAVA*20,STONE*170,LAVA*68,STONE*182,LAVA*20,STONE*172,LAVA*63,STONE*186,LAVA*18,STONE*175,LAVA*60,STONE*187,LAVA*18,STONE*177,LAVA*56,STONE*190,LAVA*17,STONE*181,LAVA*50,STONE*192,LAVA*16,STONE*184,LAVA*46,STONE*195,LAVA*15,STONE*190,LAVA*37,STONE*199,LAVA*13,STONE*195,LAVA*30,STONE*203,LAVA*12,STONE*429,LAVA*10,STONE*431,LAVA*8,STONE*434,LAVA*4,STONE*7134";

function applyRLEMap(runsString) {
  const runs = runsString.split(",");
  let i = 0;
  for (const r of runs) {
    const sep = r.lastIndexOf("*");
    const name = r.slice(0, sep);
    const n = parseInt(r.slice(sep + 1), 10);
    const id = E[name];
    if (id !== EMPTY) {
      for (let k = 0; k < n; k++) setCell(i + k, id);
    }
    i += n;
  }
}

function buildVolcanicWorldPreset() {
  applyRLEMap(VOLCANIC_MAP_RUNS);
}

const PRESETS = {
  earth:    { label: "Earth",           ambient: 12,  build: buildEarthPreset },
  ice:      { label: "Ice World",       ambient: -55, build: buildIceWorldPreset },
  // ambient sits just above wood's piloted-ignition point (300 °C) but
  // well under its autoignition point (600 °C): wood dropped anywhere on
  // this map won't catch fire on its own, but the instant a flame touches
  // it, it's already hot enough to go up immediately — a tinderbox world
  volcanic: { label: "Volcanic World",  ambient: 320, build: buildVolcanicWorldPreset },
};
const DEFAULT_PRESET = "earth";
let currentPresetKey = null;

function loadPreset(key) {
  const preset = PRESETS[key];
  if (!preset) return;
  character = null;
  clearInventory();
  worldState = makeWorldState(WORLD_W, WORLD_H, preset.ambient);
  activate(worldState);
  preset.build();
  currentPresetKey = key;
  updateModeUI();
}

function switchMode(mode) {
  if (mode === currentMode) return;
  currentMode = mode;
  character = null;
  clearInventory();
  if (mode === "world") {
    if (worldState) activate(worldState);
    else loadPreset(DEFAULT_PRESET);
  } else {
    activate(testingState);
  }
  updateModeUI();
}

const modeBtn = document.getElementById("btn-mode");
const presetSelect = document.getElementById("world-preset");
const exportBtn = document.getElementById("btn-export-map");
for (const key in PRESETS) {
  const opt = document.createElement("option");
  opt.value = key;
  opt.textContent = PRESETS[key].label;
  presetSelect.appendChild(opt);
}
function updateModeUI() {
  if (currentMode === "world") {
    modeBtn.textContent = "← Testing";
    modeBtn.title = "Back to the small testing sandbox";
    presetSelect.classList.remove("hidden");
    exportBtn.classList.remove("hidden");
    if (currentPresetKey) presetSelect.value = currentPresetKey;
  } else {
    modeBtn.textContent = "World →";
    modeBtn.title = "Switch to the large World map";
    presetSelect.classList.add("hidden");
    exportBtn.classList.add("hidden");
  }
}
modeBtn.addEventListener("click", () => switchMode(currentMode === "world" ? "testing" : "world"));
presetSelect.addEventListener("change", e => loadPreset(e.target.value));

/* ---------------------------------------------------------------------
 * Export Map — TEMPORARY dev tool.
 *
 * RLE-encodes the active world's cells (element name × run length, in
 * row-major scan order — the same order `cells` is already stored in) so
 * a hand-painted map can be pasted back into the conversation and turned
 * into a real preset's build() function. Only placement is captured, not
 * per-cell temperature — every existing preset only ever calls setCell()
 * with default temperatures too, so this matches how presets are authored.
 * ------------------------------------------------------------------- */
function exportWorldMap() {
  const runs = [];
  let runId = cells[0], runLen = 0;
  for (let i = 0; i < N; i++) {
    if (cells[i] === runId) { runLen++; continue; }
    runs.push(`${ELEMENTS[runId].name}*${runLen}`);
    runId = cells[i]; runLen = 1;
  }
  runs.push(`${ELEMENTS[runId].name}*${runLen}`);
  const label = currentPresetKey ? PRESETS[currentPresetKey].label : "Custom";
  return [
    "POWDERWORKS MAP EXPORT v1",
    `LABEL=${label}`,
    `W=${W}`,
    `H=${H}`,
    `AMBIENT=${AMBIENT}`,
    `RUNS=${runs.join(",")}`,
  ].join("\n");
}

const exportOverlay = document.getElementById("export-overlay");
const exportPanel = document.getElementById("export-panel");
const exportText = document.getElementById("export-text");
function openExportPanel() {
  exportText.value = exportWorldMap();
  document.getElementById("export-copy-status").textContent = "";
  exportOverlay.classList.remove("hidden");
  exportPanel.classList.remove("hidden");
}
function closeExportPanel() {
  exportOverlay.classList.add("hidden");
  exportPanel.classList.add("hidden");
}
exportBtn.addEventListener("click", openExportPanel);
document.getElementById("export-close").addEventListener("click", closeExportPanel);
exportOverlay.addEventListener("click", closeExportPanel);
document.getElementById("export-copy").addEventListener("click", async () => {
  const status = document.getElementById("export-copy-status");
  try {
    await navigator.clipboard.writeText(exportText.value);
    status.textContent = "Copied!";
  } catch (e) {
    exportText.select();
    status.textContent = "Press Ctrl/Cmd+C to copy (auto-copy unavailable)";
  }
});

activate(testingState);
buildPalette();
updateDiscoveryCount();
selectElement(E.SAND);
starterScene();
updateModeUI();
if (location.hash.includes("heat")) heatView = true;
if (location.hash.includes("codex")) openCodex();
for (const testCat of CATS) {
  if (location.hash.includes(testCat.toLowerCase())) {
    activeCat = testCat;
    for (const t of tabsEl.children) t.classList.toggle("active", t.textContent === testCat);
    buildPalette();
  }
}
if (location.hash.includes("demo")) {
  // test scene: burning wood, lava on sand, steam
  for (let x = 100; x < 140; x++) for (let y = H - 30; y < H - 10; y++) setCell(idx(x, y), E.WOOD);
  for (let x = 110; x < 130; x++) setCell(idx(x, H - 31), E.FIRE);
  for (let x = 150; x < 180; x++) for (let y = H - 60; y < H - 50; y++) setCell(idx(x, y), E.LAVA);
}
if (location.hash.includes("chartest")) {
  spawnCharacter(140, H - 30);
  if (location.hash.includes("chartestrun")) heldKeys.add("ArrowRight");
}
if (location.hash.includes("radtest")) {
  // uranium slab, lead wall shielding plants on the right; unshielded
  // plants on the left take the full dose
  for (let x = 80; x < 95; x++) for (let y = H - 40; y < H - 10; y++) setCell(idx(x, y), E.URANIUM);
  for (let x = 100; x < 102; x++) for (let y = H - 50; y < H - 4; y++) setCell(idx(x, y), E.LEAD);
  for (let x = 106; x < 112; x++) for (let y = H - 30; y < H - 10; y++) setCell(idx(x, y), E.PLANT);
  for (let x = 63; x < 69; x++) for (let y = H - 30; y < H - 10; y++) setCell(idx(x, y), E.PLANT);
}
if (location.hash.includes("flametest")) {
  // side-by-side burning piles: wood (orange), sodium (yellow),
  // potassium (lilac), sulfur (blue), phosphorus (white)
  const fuels = [E.WOOD, E.SODIUM, E.POTASSIUM, E.SULFUR, E.PHOSPHORUS];
  fuels.forEach((f, k) => {
    const x0 = 20 + k * 40;
    for (let x = x0; x < x0 + 14; x++)
      for (let y = H - 20; y < H - 4; y++) setCell(idx(x, y), f, 500);
  });
  // plus the water-ignition path: sodium dropped into a pool
  for (let x = 175; x < 215; x++) for (let y = H - 16; y < H - 2; y++) setCell(idx(x, y), E.WATER);
  for (let x = 190; x < 198; x++) for (let y = H - 30; y < H - 24; y++) setCell(idx(x, y), E.SODIUM);
}
if (location.hash.includes("world")) {
  switchMode("world");
  const m = location.hash.match(/world-(\w+)/);
  if (m && PRESETS[m[1]]) loadPreset(m[1]);
}
toast("Welcome! Pick an element and draw. Use <b>Inspect</b> to identify — and unlock — unknown elements.");
loop();
