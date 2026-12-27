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

  // Difficulty progression (FEAT-002).
  LEVEL_INTERVAL: 15, // seconds of play before the level rises
  SCORE_PER_LEVEL: 8, // scoring this many orbs also advances the level
  MAX_REPULSORS: 5, // cap so the board stays playable

  // Repulsor obstacle: pushes orbs AWAY (inverse-square with near clamp).
  REPULSOR_RADIUS: 40,
  REPULSOR_G: 4_200_000, // repulsion strength (a bit weaker than the well)
  REPULSOR_MIN_DIST_CLAMP: 50,
  REPULSOR_MAX_ACCEL: 7000,
  REPULSOR_RANGE: 260, // beyond this the repulsor is ignored (perf + playability)

  // Goal-pass particle burst.
  PARTICLE_PER_BURST: 16,
  PARTICLE_LIFE: 0.7, // seconds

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

  // Difficulty bookkeeping (FEAT-002).
  elapsed: 0, // seconds played this round
  levelFromScore: 0, // extra levels earned from score thresholds

  reset() {
    this.score = 0;
    this.timeLeft = CONFIG.GAME_DURATION;
    this.level = 1;
    this.elapsed = 0;
    this.levelFromScore = 0;
  }
};

/* ------------------------------------------------------------------ */
/* Audio module (Web Audio API, code-generated SFX)                    */
/* ------------------------------------------------------------------ */
/*
 * All SFX are synthesized with OscillatorNode + GainNode envelopes; no audio
 * files are used. The AudioContext is created lazily on the first user gesture
 * (Start click / pointer down) to satisfy browser autoplay policies, and every
 * call is guarded so the game keeps running when Web Audio is unavailable.
 */
const Audio = {
  ctx: null,
  master: null,
  available: false,

  // Create or resume the context. Safe to call on every gesture.
  resume() {
    if (!this.ctx) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) {
        this.available = false;
        return;
      }
      try {
        this.ctx = new Ctor();
        this.master = this.ctx.createGain();
        this.master.gain.value = 0.35;
        this.master.connect(this.ctx.destination);
        this.available = true;
      } catch (e) {
        this.ctx = null;
        this.available = false;
        return;
      }
    }
    if (this.ctx && this.ctx.state === "suspended") {
      // Returns a promise in modern browsers; ignore rejection quietly.
      try {
        const p = this.ctx.resume();
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch (e) {
        /* ignore */
      }
    }
  },

  // Play a single enveloped tone. time offsets are in seconds from "now".
  tone(freqStart, freqEnd, startAt, duration, type, peak) {
    if (!this.available || !this.ctx) return;
    try {
      const t0 = this.ctx.currentTime + startAt;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = type || "sine";
      osc.frequency.setValueAtTime(freqStart, t0);
      if (freqEnd && freqEnd !== freqStart) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(1, freqEnd), t0 + duration);
      }
      const vol = peak == null ? 0.6 : peak;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
      osc.connect(gain);
      gain.connect(this.master);
      osc.start(t0);
      osc.stop(t0 + duration + 0.02);
    } catch (e) {
      /* never let audio break the game loop */
    }
  },

  goalSound() {
    // Bright ascending blip when an orb scores.
    this.tone(660, 1320, 0, 0.18, "triangle", 0.5);
    this.tone(990, 1600, 0.04, 0.14, "sine", 0.35);
  },

  wellSound() {
    // Low hum with a short attack when a gravity well is created.
    this.tone(140, 90, 0, 0.3, "sawtooth", 0.3);
  },

  levelUpSound() {
    // Three ascending tones.
    this.tone(523, 523, 0, 0.12, "square", 0.3);
    this.tone(659, 659, 0.1, 0.12, "square", 0.3);
    this.tone(784, 784, 0.2, 0.18, "square", 0.3);
  },

  gameOverSound() {
    // Descending tone.
    this.tone(440, 110, 0, 0.7, "sawtooth", 0.4);
  }
};

/* ------------------------------------------------------------------ */
/* Canvas setup + resize                                               */
/* ------------------------------------------------------------------ */
// Resolved in init() once the DOM is ready. Acquiring the canvas (and its 2D
// context) at top level would throw if this script ran before the <canvas>
// was parsed, which stops execution before the Start-button listener is wired
// and leaves the button dead. init() assigns these after DOMContentLoaded.
let canvas = null;
let ctx = null;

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
  // Keep repulsors on-screen too.
  for (const rep of repulsors) {
    rep.x = clamp(rep.x, rep.radius, viewW - rep.radius);
    rep.y = clamp(rep.y, rep.radius, viewH - rep.radius);
  }

  regenerateStars();
}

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
  // Resume audio on a user gesture even if we are not yet playing.
  Audio.resume();
  if (State.mode !== "playing") return;
  well.active = true;
  well.x = pointer.x;
  well.y = pointer.y;
  Audio.wellSound();
}

function deactivateWell() {
  well.active = false;
}

// Wire all canvas/window input listeners. Called from init() after the canvas
// exists, so nothing here can touch a null canvas at top-level load time.
// Pointer events cover mouse + touch + pen in modern browsers; we also wire
// mouse events as a fallback for environments without PointerEvent support.
function setupInput() {
  window.addEventListener("resize", resizeCanvas);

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
}

/* ------------------------------------------------------------------ */
/* Entities                                                            */
/* ------------------------------------------------------------------ */
let orbs = [];
let goal = null;
let repulsors = [];
let particles = [];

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
  repulsors = [];
  particles = [];
}

// Pick a goal position that keeps a margin from the edges and (where possible)
// away from existing repulsors, then (re)place the goal there.
function moveGoal() {
  if (!goal) return;
  const margin = goal.radius + 30;
  let best = { x: viewW * 0.5, y: viewH * 0.5 };
  let bestDist = -1;
  for (let attempt = 0; attempt < 12; attempt++) {
    const cx = randomBetween(margin, viewW - margin);
    const cy = randomBetween(margin + 50, viewH - margin);
    let nearest = Infinity;
    for (const r of repulsors) {
      const d = Math.hypot(cx - r.x, cy - r.y);
      if (d < nearest) nearest = d;
    }
    // Also keep some distance from the current goal so the move is noticeable.
    const moveDist = Math.hypot(cx - goal.x, cy - goal.y);
    const scoreVal = Math.min(nearest, moveDist * 0.6);
    if (scoreVal > bestDist) {
      bestDist = scoreVal;
      best = { x: cx, y: cy };
    }
  }
  goal.x = best.x;
  goal.y = best.y;
}

// Spawn a repulsor away from the goal and other repulsors so the field stays
// fair. Respects the MAX_REPULSORS cap.
function spawnRepulsor() {
  if (repulsors.length >= CONFIG.MAX_REPULSORS) return;
  const margin = CONFIG.REPULSOR_RADIUS + 24;
  let best = null;
  let bestDist = -1;
  for (let attempt = 0; attempt < 16; attempt++) {
    const cx = randomBetween(margin, viewW - margin);
    const cy = randomBetween(margin + 50, viewH - margin);
    let nearest = Infinity;
    if (goal) {
      nearest = Math.hypot(cx - goal.x, cy - goal.y) - goal.radius;
    }
    for (const r of repulsors) {
      const d = Math.hypot(cx - r.x, cy - r.y);
      if (d < nearest) nearest = d;
    }
    if (nearest > bestDist) {
      bestDist = nearest;
      best = { x: cx, y: cy };
    }
  }
  if (!best) return;
  repulsors.push({
    x: best.x,
    y: best.y,
    radius: CONFIG.REPULSOR_RADIUS,
    born: performance.now()
  });
}

// Emit a short-lived particle burst at (x, y) with the given hue.
function emitBurst(x, y, hue) {
  for (let i = 0; i < CONFIG.PARTICLE_PER_BURST; i++) {
    const angle = (Math.PI * 2 * i) / CONFIG.PARTICLE_PER_BURST + randomBetween(-0.2, 0.2);
    const speed = randomBetween(60, 220);
    particles.push({
      x: x,
      y: y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      life: CONFIG.PARTICLE_LIFE,
      maxLife: CONFIG.PARTICLE_LIFE,
      radius: randomBetween(2, 4.5),
      hue: hue
    });
  }
}

function updateParticles(dt) {
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.life -= dt;
    if (p.life <= 0) {
      particles.splice(i, 1);
      continue;
    }
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    // Gentle slow-down.
    p.vx *= Math.max(0, 1 - 2.2 * dt);
    p.vy *= Math.max(0, 1 - 2.2 * dt);
  }
}

/* ------------------------------------------------------------------ */
/* Physics update                                                      */
/* ------------------------------------------------------------------ */
// Difficulty: level is driven by elapsed time and by score thresholds. Each
// level-up spawns a repulsor (up to the cap), moves the goal, and plays a sound.
function checkLevelUp() {
  const fromTime = Math.floor(State.elapsed / CONFIG.LEVEL_INTERVAL);
  const fromScore = Math.floor(State.score / CONFIG.SCORE_PER_LEVEL);
  const targetLevel = 1 + fromTime + fromScore;
  if (targetLevel > State.level) {
    const gained = targetLevel - State.level;
    State.level = targetLevel;
    for (let i = 0; i < gained; i++) {
      spawnRepulsor();
    }
    moveGoal();
    updateHud();
    Audio.levelUpSound();
  }
}

function update(dt) {
  if (State.mode !== "playing") {
    // Particles keep animating on the game-over screen until they fade.
    updateParticles(dt);
    return;
  }

  // Countdown timer + elapsed tracking.
  State.timeLeft -= dt;
  State.elapsed += dt;
  if (State.timeLeft <= 0) {
    State.timeLeft = 0;
    endGame();
    return;
  }

  checkLevelUp();
  updateParticles(dt);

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

    // Repulsor fields: inverse-square force directed AWAY from each center,
    // with a near-distance clamp so it never diverges and a range cutoff.
    for (const rep of repulsors) {
      const rdx = orb.x - rep.x; // pointing away from the repulsor
      const rdy = orb.y - rep.y;
      const rDistSq = rdx * rdx + rdy * rdy;
      const rDist = Math.sqrt(rDistSq) || 0.0001;
      if (rDist > CONFIG.REPULSOR_RANGE) continue;

      const rClampSq = Math.max(
        rDistSq,
        CONFIG.REPULSOR_MIN_DIST_CLAMP * CONFIG.REPULSOR_MIN_DIST_CLAMP
      );
      let rAccel = CONFIG.REPULSOR_G / rClampSq;
      if (rAccel > CONFIG.REPULSOR_MAX_ACCEL) rAccel = CONFIG.REPULSOR_MAX_ACCEL;

      orb.vx += (rdx / rDist) * rAccel * dt;
      orb.vy += (rdy / rDist) * rAccel * dt;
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
      Audio.goalSound();
      emitBurst(goal.x, goal.y, orb.hue);
      updateHud();
      checkLevelUp();
      resetOrb(orb);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Render                                                              */
/* ------------------------------------------------------------------ */
// Static starfield generated once; recomputed on resize. Stored in CSS-pixel
// coordinates so it stays crisp regardless of devicePixelRatio.
let stars = [];
function regenerateStars() {
  const count = Math.round((viewW * viewH) / 7000);
  stars = [];
  for (let i = 0; i < count; i++) {
    stars.push({
      x: Math.random() * viewW,
      y: Math.random() * viewH,
      r: randomBetween(0.4, 1.6),
      base: randomBetween(0.15, 0.6),
      twinkle: randomBetween(0.3, 1.2),
      phase: Math.random() * Math.PI * 2
    });
  }
}

function drawBackground(now) {
  // Base gradient fill fully clears the frame (opaque) so trails are drawn
  // explicitly by the orb/particle layers rather than via a fading canvas.
  const grad = ctx.createRadialGradient(
    viewW * 0.5,
    viewH * 0.42,
    0,
    viewW * 0.5,
    viewH * 0.42,
    Math.max(viewW, viewH) * 0.75
  );
  grad.addColorStop(0, "#131736");
  grad.addColorStop(0.6, "#0a0c1e");
  grad.addColorStop(1, "#04050d");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, viewW, viewH);

  // Subtle twinkling starfield.
  for (let i = 0; i < stars.length; i++) {
    const s = stars[i];
    const a = s.base + 0.35 * Math.sin(now / 1000 * s.twinkle + s.phase);
    const alpha = a < 0 ? 0 : a > 1 ? 1 : a;
    ctx.fillStyle = "rgba(200, 220, 255, " + alpha.toFixed(3) + ")";
    ctx.beginPath();
    ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
    ctx.fill();
  }
}

function render() {
  const now = performance.now();

  drawBackground(now);

  for (const rep of repulsors) {
    drawRepulsor(rep, now);
  }

  drawGoal();

  // Gravity well indicator with expanding ripple rings while held.
  if (well.active) {
    drawWell(now);
  }

  for (const orb of orbs) {
    drawOrb(orb);
  }

  drawParticles();
}

function drawRepulsor(rep, now) {
  ctx.save();
  const pulse = 0.5 + 0.5 * Math.sin((now - rep.born) / 320);
  const glowR = rep.radius * (1.9 + 0.25 * pulse);

  // Reddish glow field.
  const grad = ctx.createRadialGradient(rep.x, rep.y, 2, rep.x, rep.y, glowR);
  grad.addColorStop(0, "rgba(255, 150, 120, 0.55)");
  grad.addColorStop(0.4, "rgba(255, 80, 70, 0.28)");
  grad.addColorStop(1, "rgba(200, 40, 50, 0)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(rep.x, rep.y, glowR, 0, Math.PI * 2);
  ctx.fill();

  // Pulsing outer ring (expands/contracts) to read as "pushing".
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = "rgba(255, 120, 110, " + (0.5 + 0.4 * pulse).toFixed(3) + ")";
  ctx.shadowColor = "rgba(255, 90, 80, 0.9)";
  ctx.shadowBlur = 16;
  ctx.beginPath();
  ctx.arc(rep.x, rep.y, rep.radius * (1 + 0.25 * pulse), 0, Math.PI * 2);
  ctx.stroke();

  // Solid core.
  ctx.shadowBlur = 0;
  ctx.fillStyle = "rgba(255, 180, 160, 0.95)";
  ctx.beginPath();
  ctx.arc(rep.x, rep.y, rep.radius * 0.42, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawParticles() {
  ctx.save();
  for (let i = 0; i < particles.length; i++) {
    const p = particles[i];
    const alpha = Math.max(0, p.life / p.maxLife);
    ctx.fillStyle = "hsla(" + p.hue + ", 100%, 75%, " + alpha.toFixed(3) + ")";
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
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

function drawWell(now) {
  ctx.save();
  const grad = ctx.createRadialGradient(well.x, well.y, 2, well.x, well.y, 120);
  grad.addColorStop(0, "rgba(180, 210, 255, 0.55)");
  grad.addColorStop(0.4, "rgba(110, 150, 255, 0.22)");
  grad.addColorStop(1, "rgba(60, 90, 200, 0)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(well.x, well.y, 120, 0, Math.PI * 2);
  ctx.fill();

  // Expanding ripple rings: three rings cycling outward, fading as they grow.
  const period = 1100; // ms per ripple cycle
  const maxR = 110;
  ctx.lineWidth = 2;
  for (let k = 0; k < 3; k++) {
    const phase = ((now / period) + k / 3) % 1;
    const r = 10 + phase * maxR;
    const alpha = (1 - phase) * 0.55;
    ctx.strokeStyle = "rgba(170, 205, 255, " + alpha.toFixed(3) + ")";
    ctx.beginPath();
    ctx.arc(well.x, well.y, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Bright core.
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
// Populated by cacheDom() in init(), after the DOM is ready. Looking these up
// at top-level load time would silently yield null (and later throw inside
// updateHud/startGame) if the script ran before the overlays were parsed.
const dom = {};

function cacheDom() {
  dom.screenStart = document.getElementById("screen-start");
  dom.screenGameover = document.getElementById("screen-gameover");
  dom.hud = document.getElementById("hud");
  dom.hudScore = document.getElementById("hud-score");
  dom.hudTime = document.getElementById("hud-time");
  dom.hudLevel = document.getElementById("hud-level");
  dom.finalScore = document.getElementById("final-score");
  dom.highScore = document.getElementById("high-score");
  dom.btnStart = document.getElementById("btn-start");
  dom.btnRestart = document.getElementById("btn-restart");
}

function updateHud() {
  dom.hudScore.textContent = String(State.score);
  dom.hudTime.textContent = String(Math.ceil(State.timeLeft));
  dom.hudLevel.textContent = String(State.level);
}

function startGame() {
  Audio.resume(); // first user gesture: unlock/resume audio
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
  Audio.gameOverSound();
  if (State.score > State.highScore) {
    State.highScore = State.score;
    State.saveHighScore();
  }
  dom.finalScore.textContent = String(State.score);
  dom.highScore.textContent = String(State.highScore);
  dom.hud.classList.add("hidden");
  dom.screenGameover.classList.remove("hidden");
}

function setupButtons() {
  dom.btnStart.addEventListener("click", startGame);
  dom.btnRestart.addEventListener("click", startGame);
}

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
  // Acquire the canvas and 2D context now that the DOM is guaranteed parsed.
  canvas = document.getElementById("game");
  ctx = canvas.getContext("2d");

  cacheDom();
  setupInput();
  setupButtons();

  State.loadHighScore();
  resizeCanvas();
  spawnEntities(); // so the start screen has something behind it
  requestAnimationFrame(loop);
}

// Run init() only once the DOM is ready. With `defer` the document is already
// parsed by the time this runs, but guarding on readyState makes the game
// robust even if the script is loaded without defer or moved into <head>:
// without this guard a too-early run throws on canvas.getContext and the
// Start button's click listener is never registered (the reported bug).
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
