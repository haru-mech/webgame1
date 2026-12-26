"use strict";

/*
 * Gravity Wells - core playable game (FEAT-001)
 *
 * Structure by responsibility:
 *   - Config / constants
 *   - State module (game state machine, score, timer, level, high score)
 *   - Canvas setup + resize handling
 *   - Input (pointer/mouse -> gravity well)
 *   - Entities (Orb, Goal) + spawning
 *   - Physics update (inverse-square gravity with clamps, inertia, edges, goal)
 *   - Render (background, goal, orbs with trails, gravity well indicator)
 *   - Main loop (requestAnimationFrame + delta time) and HUD / transitions
 */

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */
const CONFIG = {
  ORB_COUNT: 7,
  ORB_RADIUS: 9,
  TRAIL_LENGTH: 12,
  GAME_DURATION: 60, // seconds

  // Gravity well. G is large because distances are in screen pixels: at a few
  // hundred pixels the inverse-square term is tiny, so strength must scale up.
  G: 9_000_000, // gravitational strength
  MIN_DIST_CLAMP: 46, // near-distance clamp so acceleration cannot diverge
  MAX_ACCEL: 9000, // px/s^2 cap
  MAX_SPEED: 900, // px/s cap

  EDGE_DAMPING: 0.82, // velocity retained after a wall bounce
  DRAG: 0.05, // light velocity drag per second so orbs settle gradually

  GOAL_RADIUS: 46,

  HIGH_SCORE_KEY: "gravityWellsHighScore"
};

/* ------------------------------------------------------------------ */
/* State module                                                        */
/* ------------------------------------------------------------------ */
const State = {
  mode: "start", // 'start' | 'playing' | 'gameover'
  score: 0,
  timeLeft: CONFIG.GAME_DURATION,
  level: 1,
  highScore: 0,

  loadHighScore() {
    let stored = 0;
    try {
      stored = parseInt(localStorage.getItem(CONFIG.HIGH_SCORE_KEY) || "0", 10);
    } catch (e) {
      stored = 0;
    }
    this.highScore = Number.isFinite(stored) ? stored : 0;
  },

  saveHighScore() {
    try {
      localStorage.setItem(CONFIG.HIGH_SCORE_KEY, String(this.highScore));
    } catch (e) {
      /* localStorage may be unavailable under file:// in some browsers */
    }
  },

  reset() {
    this.score = 0;
    this.timeLeft = CONFIG.GAME_DURATION;
    this.level = 1;
  }
};

/* ------------------------------------------------------------------ */
/* Canvas setup + resize                                               */
/* ------------------------------------------------------------------ */
const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");

// Logical size in CSS pixels (physics operates in this space).
let viewW = window.innerWidth;
let viewH = window.innerHeight;

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  viewW = window.innerWidth;
  viewH = window.innerHeight;
  canvas.width = Math.floor(viewW * dpr);
  canvas.height = Math.floor(viewH * dpr);
  canvas.style.width = viewW + "px";
  canvas.style.height = viewH + "px";
  // Draw using CSS pixel coordinates regardless of device pixel ratio.
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Keep the goal inside the viewport after a resize.
  if (goal) {
    goal.x = clamp(goal.x, goal.radius, viewW - goal.radius);
    goal.y = clamp(goal.y, goal.radius, viewH - goal.radius);
  }
}

window.addEventListener("resize", resizeCanvas);

/* ------------------------------------------------------------------ */
/* Input (gravity well)                                                */
/* ------------------------------------------------------------------ */
const pointer = { x: viewW / 2, y: viewH / 2 };
const well = { active: false, x: 0, y: 0 };

function updatePointer(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  pointer.x = clientX - rect.left;
  pointer.y = clientY - rect.top;
  if (well.active) {
    well.x = pointer.x;
    well.y = pointer.y;
  }
}

function activateWell() {
  if (State.mode !== "playing") return;
  well.active = true;
  well.x = pointer.x;
  well.y = pointer.y;
}

function deactivateWell() {
  well.active = false;
}

// Pointer events cover mouse + touch + pen in modern browsers; we also wire
// mouse events as a fallback for environments without PointerEvent support.
if (window.PointerEvent) {
  canvas.addEventListener("pointermove", (e) => updatePointer(e.clientX, e.clientY));
  canvas.addEventListener("pointerdown", (e) => {
    updatePointer(e.clientX, e.clientY);
    activateWell();
  });
  window.addEventListener("pointerup", deactivateWell);
  window.addEventListener("pointercancel", deactivateWell);
} else {
  canvas.addEventListener("mousemove", (e) => updatePointer(e.clientX, e.clientY));
  canvas.addEventListener("mousedown", (e) => {
    updatePointer(e.clientX, e.clientY);
    activateWell();
  });
  window.addEventListener("mouseup", deactivateWell);
}

// Prevent the context menu / default drag from interfering with holding.
canvas.addEventListener("contextmenu", (e) => e.preventDefault());

/* ------------------------------------------------------------------ */
/* Entities                                                            */
/* ------------------------------------------------------------------ */
let orbs = [];
let goal = null;

function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function makeOrb() {
  return {
    x: randomBetween(40, viewW - 40),
    y: randomBetween(80, viewH - 40),
    vx: randomBetween(-60, 60),
    vy: randomBetween(-60, 60),
    radius: CONFIG.ORB_RADIUS,
    hue: randomBetween(170, 290),
    trail: []
  };
}

// Reposition an orb that scored: drop it at a random edge heading inward.
function resetOrb(orb) {
  const side = Math.floor(Math.random() * 4);
  const speed = randomBetween(40, 110);
  if (side === 0) {
    // left
    orb.x = -orb.radius;
    orb.y = randomBetween(60, viewH - 20);
    orb.vx = speed;
    orb.vy = randomBetween(-40, 40);
  } else if (side === 1) {
    // right
    orb.x = viewW + orb.radius;
    orb.y = randomBetween(60, viewH - 20);
    orb.vx = -speed;
    orb.vy = randomBetween(-40, 40);
  } else if (side === 2) {
    // top
    orb.x = randomBetween(20, viewW - 20);
    orb.y = 60;
    orb.vx = randomBetween(-40, 40);
    orb.vy = speed;
  } else {
    // bottom
    orb.x = randomBetween(20, viewW - 20);
    orb.y = viewH + orb.radius;
    orb.vx = randomBetween(-40, 40);
    orb.vy = -speed;
  }
  orb.hue = randomBetween(170, 290);
  orb.trail.length = 0;
}

function makeGoal() {
  return {
    x: viewW * 0.5,
    y: viewH * 0.42,
    radius: CONFIG.GOAL_RADIUS
  };
}

function spawnEntities() {
  orbs = [];
  for (let i = 0; i < CONFIG.ORB_COUNT; i++) {
    orbs.push(makeOrb());
  }
  goal = makeGoal();
}

/* ------------------------------------------------------------------ */
/* Physics update                                                      */
/* ------------------------------------------------------------------ */
function update(dt) {
  if (State.mode !== "playing") return;

  // Countdown timer.
  State.timeLeft -= dt;
  if (State.timeLeft <= 0) {
    State.timeLeft = 0;
    endGame();
    return;
  }

  for (const orb of orbs) {
    // Inverse-square gravity toward the active well.
    if (well.active) {
      const dx = well.x - orb.x;
      const dy = well.y - orb.y;
      const distSq = dx * dx + dy * dy;
      const dist = Math.sqrt(distSq) || 0.0001;

      // Clamp the squared distance so acceleration cannot diverge near 0.
      const clampSq = Math.max(distSq, CONFIG.MIN_DIST_CLAMP * CONFIG.MIN_DIST_CLAMP);
      let accel = CONFIG.G / clampSq;
      if (accel > CONFIG.MAX_ACCEL) accel = CONFIG.MAX_ACCEL;

      // Unit vector toward the well.
      orb.vx += (dx / dist) * accel * dt;
      orb.vy += (dy / dist) * accel * dt;
    }

    // Mild drag so orbs eventually settle instead of accumulating energy.
    const dragFactor = Math.max(0, 1 - CONFIG.DRAG * dt);
    orb.vx *= dragFactor;
    orb.vy *= dragFactor;

    // Clamp speed to prevent runaway velocities.
    const speedSq = orb.vx * orb.vx + orb.vy * orb.vy;
    const maxSpeedSq = CONFIG.MAX_SPEED * CONFIG.MAX_SPEED;
    if (speedSq > maxSpeedSq) {
      const scale = CONFIG.MAX_SPEED / Math.sqrt(speedSq);
      orb.vx *= scale;
      orb.vy *= scale;
    }

    // Integrate position.
    orb.x += orb.vx * dt;
    orb.y += orb.vy * dt;

    // Edge handling: bounce with damping.
    if (orb.x - orb.radius < 0) {
      orb.x = orb.radius;
      orb.vx = Math.abs(orb.vx) * CONFIG.EDGE_DAMPING;
    } else if (orb.x + orb.radius > viewW) {
      orb.x = viewW - orb.radius;
      orb.vx = -Math.abs(orb.vx) * CONFIG.EDGE_DAMPING;
    }
    if (orb.y - orb.radius < 0) {
      orb.y = orb.radius;
      orb.vy = Math.abs(orb.vy) * CONFIG.EDGE_DAMPING;
    } else if (orb.y + orb.radius > viewH) {
      orb.y = viewH - orb.radius;
      orb.vy = -Math.abs(orb.vy) * CONFIG.EDGE_DAMPING;
    }

    // Trail history for the glow effect.
    orb.trail.push({ x: orb.x, y: orb.y });
    if (orb.trail.length > CONFIG.TRAIL_LENGTH) orb.trail.shift();

    // Goal detection: orb center within the goal ring.
    const gdx = goal.x - orb.x;
    const gdy = goal.y - orb.y;
    if (gdx * gdx + gdy * gdy <= goal.radius * goal.radius) {
      State.score += 1;
      updateHud();
      resetOrb(orb);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Render                                                              */
/* ------------------------------------------------------------------ */
function render() {
  // Clear with a translucent dark fill for a subtle motion-trail feel.
  ctx.fillStyle = "rgba(5, 6, 15, 0.35)";
  ctx.fillRect(0, 0, viewW, viewH);

  drawGoal();

  // Gravity well indicator while held.
  if (well.active) {
    drawWell();
  }

  for (const orb of orbs) {
    drawOrb(orb);
  }
}

function drawGoal() {
  if (!goal) return;
  ctx.save();
  const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 500);
  const grad = ctx.createRadialGradient(goal.x, goal.y, goal.radius * 0.3, goal.x, goal.y, goal.radius);
  grad.addColorStop(0, "rgba(120, 255, 190, 0.05)");
  grad.addColorStop(0.8, "rgba(80, 230, 170, 0.18)");
  grad.addColorStop(1, "rgba(60, 220, 160, 0)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(goal.x, goal.y, goal.radius, 0, Math.PI * 2);
  ctx.fill();

  ctx.lineWidth = 3;
  ctx.strokeStyle = `rgba(120, 255, 200, ${0.6 + 0.4 * pulse})`;
  ctx.shadowColor = "rgba(100, 255, 190, 0.9)";
  ctx.shadowBlur = 18;
  ctx.beginPath();
  ctx.arc(goal.x, goal.y, goal.radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function drawWell() {
  ctx.save();
  const grad = ctx.createRadialGradient(well.x, well.y, 2, well.x, well.y, 120);
  grad.addColorStop(0, "rgba(180, 210, 255, 0.55)");
  grad.addColorStop(0.4, "rgba(110, 150, 255, 0.22)");
  grad.addColorStop(1, "rgba(60, 90, 200, 0)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(well.x, well.y, 120, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "rgba(200, 220, 255, 0.8)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(well.x, well.y, 8, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function drawOrb(orb) {
  ctx.save();

  // Trail.
  for (let i = 0; i < orb.trail.length; i++) {
    const t = orb.trail[i];
    const alpha = (i / orb.trail.length) * 0.4;
    const r = orb.radius * (0.3 + 0.6 * (i / orb.trail.length));
    ctx.fillStyle = `hsla(${orb.hue}, 90%, 65%, ${alpha})`;
    ctx.beginPath();
    ctx.arc(t.x, t.y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Glow.
  const glow = ctx.createRadialGradient(orb.x, orb.y, 1, orb.x, orb.y, orb.radius * 2.6);
  glow.addColorStop(0, `hsla(${orb.hue}, 100%, 80%, 0.95)`);
  glow.addColorStop(0.4, `hsla(${orb.hue}, 95%, 65%, 0.5)`);
  glow.addColorStop(1, `hsla(${orb.hue}, 90%, 55%, 0)`);
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(orb.x, orb.y, orb.radius * 2.6, 0, Math.PI * 2);
  ctx.fill();

  // Core.
  ctx.fillStyle = `hsl(${orb.hue}, 100%, 92%)`;
  ctx.beginPath();
  ctx.arc(orb.x, orb.y, orb.radius, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

/* ------------------------------------------------------------------ */
/* HUD + DOM transitions                                               */
/* ------------------------------------------------------------------ */
const dom = {
  screenStart: document.getElementById("screen-start"),
  screenGameover: document.getElementById("screen-gameover"),
  hud: document.getElementById("hud"),
  hudScore: document.getElementById("hud-score"),
  hudTime: document.getElementById("hud-time"),
  hudLevel: document.getElementById("hud-level"),
  finalScore: document.getElementById("final-score"),
  highScore: document.getElementById("high-score"),
  btnStart: document.getElementById("btn-start"),
  btnRestart: document.getElementById("btn-restart")
};

function updateHud() {
  dom.hudScore.textContent = String(State.score);
  dom.hudTime.textContent = String(Math.ceil(State.timeLeft));
  dom.hudLevel.textContent = String(State.level);
}

function startGame() {
  State.reset();
  State.mode = "playing";
  spawnEntities();
  deactivateWell();
  updateHud();
  dom.screenStart.classList.add("hidden");
  dom.screenGameover.classList.add("hidden");
  dom.hud.classList.remove("hidden");
}

function endGame() {
  State.mode = "gameover";
  deactivateWell();
  if (State.score > State.highScore) {
    State.highScore = State.score;
    State.saveHighScore();
  }
  dom.finalScore.textContent = String(State.score);
  dom.highScore.textContent = String(State.highScore);
  dom.hud.classList.add("hidden");
  dom.screenGameover.classList.remove("hidden");
}

dom.btnStart.addEventListener("click", startGame);
dom.btnRestart.addEventListener("click", startGame);

/* ------------------------------------------------------------------ */
/* Main loop                                                           */
/* ------------------------------------------------------------------ */
let lastTime = 0;

function loop(now) {
  if (!lastTime) lastTime = now;
  let dt = (now - lastTime) / 1000;
  lastTime = now;
  // Cap dt so a backgrounded tab does not produce a huge physics jump.
  if (dt > 0.05) dt = 0.05;

  update(dt);
  render();

  // Keep the on-screen timer fresh even between score changes.
  if (State.mode === "playing") {
    dom.hudTime.textContent = String(Math.ceil(State.timeLeft));
  }

  requestAnimationFrame(loop);
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */
function init() {
  State.loadHighScore();
  resizeCanvas();
  spawnEntities(); // so the start screen has something behind it
  requestAnimationFrame(loop);
}

init();
