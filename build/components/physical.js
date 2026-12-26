/**
 * Spring-mass synthesis, computed one sample at a time in an AudioWorklet.
 *
 * Each spring pulls its two masses back toward their *original offset* from
 * one another (rather than toward a rest length), so the force on m1 is
 *
 *     k * ((p1_0 - p2_0) - (p1 - p2)) = k * (u2 - u1)
 *
 * where u = position - originalPosition is each mass's displacement.  The
 * system is therefore linear, and the x and y axes are independent.  We
 * simulate displacement directly, using flat typed arrays (struct-of-arrays)
 * rather than an object per mass/spring.
 *
 * Only the x axis contributes to the audio output; y is simulated so that the
 * visualization (which draws both axes) behaves as before.
 *
 * Stiffness, pitch and stability
 * ------------------------------
 * The tension, mass and damping sliders apply to a whole mesh, and the
 * dynamics depend only on the ratio k/m (tension / mass).  Within a mesh, each
 * spring can have its own stiffness and each mass its own weight, as
 * multipliers on those (`Spring.stiffness`, `Mass.weight`).  With one
 * simulation step per sample, each mode of the mesh has an eigenvalue λ of
 * the spring network (its graph Laplacian, with each mass's row divided by its
 * weight), and oscillates at
 *
 *     cos(ω) = 1 - (k/m)·λ/2      (ω in radians per sample)
 *
 * which is only stable while (k/m)·λ < 4 for every mode.  Adding masses
 * lowers the smallest λ (and so the pitch), so each builder chooses k/m to
 * hit a target fundamental frequency; more masses then add higher partials
 * rather than lowering the pitch.
 *
 * The tension and mass sliders scale that k/m relative to their default
 * positions, and the result is capped below the mesh's stability limit.
 *
 * Bowing
 * ------
 * Fingers can bow the mesh instead of plucking it (see `SpringMesh.bow`).  The
 * rest of this comment is about plucking.
 *
 * Finger contact
 * --------------
 * A finger (the mouse, while pressed) is a disk that follows the pointer
 * exactly; nothing in the mesh pushes back on it.  The finger touches the
 * springs, treated as line segments between their masses (masses alone are
 * often further apart on screen than the finger is wide).  Each sample, any
 * segment inside the disk is pushed outward at its closest point by a stiff
 * one-sided spring (plus some damping of its velocity into the finger), with
 * the force shared between its two masses.  Once the finger has pushed one of
 * a segment's masses `PLUCK_DEPTH` away from its rest position, the segment
 * slips off and is free until it's clear of the finger again: dragging across
 * a string plucks it.
 *
 * After a pluck, a finger left near the string becomes an obstacle it can
 * rattle against (a buzz, like a sitar's bridge or a harp's bray pins).  Each
 * segment's contact state moves through:
 *
 *   - armed: the finger pushes the segment, and plucks it at `PLUCK_DEPTH`
 *   - slipped: just plucked; ignored while the string escapes the finger
 *   - colliding: clear of the finger since its pluck.  Contact is nearly
 *     elastic (lightly damped), so the vibrating string bounces off the
 *     finger, and it only slips again if pushed past `COLLISION_SLIP_DEPTH`
 *     (dragging back through the string).  It's re-armed once the finger is
 *     beyond the reach of the string's vibration.
 *
 * A pluck leaves the finger right at the edge of the string's vibration, so
 * buzzing needs the finger eased back toward the string afterwards (inside
 * the reach of its vibration).
 *
 * Contact stiffness counts against the same stability budget as the springs,
 * so the springs are capped a little lower to leave room for it.  A mass can
 * be touched through several segments at once, so each segment's contact is
 * scaled down by the number of segments at its busiest mass, keeping any
 * mass's total contact stiffness within `CONTACT_STIFFNESS`.
 *
 * Positions arrive from the main thread only every 10-20ms, so the finger
 * glides to each new position over `FINGER_SMOOTHING_SECONDS` rather than
 * jumping there (which could skip over strings, or hit masses with a sudden
 * deep penetration).
 *
 * Collision checks are culled once per block: only masses that could come
 * within reach of the finger during the block are tested every sample.
 */
/** Slider defaults in string.ts and pluck.ts; at these, a mesh plays at its built-in pitch */
const REFERENCE_TENSION = 0.5;
const REFERENCE_MASS = 10;
const DEFAULT_DAMPING = 0.9998;
/**
 * Largest total stiffness (k/m, summed per mass as a Gershgorin bound) that
 * keeps the simulation stable, with a safety margin
 */
const STABILITY_LIMIT = 0.95 * 4;
/** Largest total stiffness (k/m) of the finger's contact with any mass */
const CONTACT_STIFFNESS = 0.8;
/**
 * Fraction of a segment's velocity into the finger removed each sample while
 * in contact, to keep contacts from chattering
 */
const CONTACT_DAMPING = 0.2;
/**
 * How far the finger can push a mass from its rest position before the mass
 * slips off, as a fraction of the drawing's height
 */
const PLUCK_DEPTH = 0.025;
/**
 * How far a colliding (just-plucked) segment can be pushed before it slips
 * off, as a fraction of the drawing's height.  Larger than `PLUCK_DEPTH`, so a
 * string vibrating after a pluck bounces off the finger rather than slipping
 * through it.
 */
const COLLISION_SLIP_DEPTH = 2 * PLUCK_DEPTH;
/**
 * Damping of colliding contacts, much lighter than `CONTACT_DAMPING` so a
 * vibrating string bounces off the finger (buzzes) rather than being muted
 */
const COLLISION_DAMPING = 0.02;
/**
 * A colliding segment is re-armed (can be plucked again) once the finger is
 * this much further than its radius from the segment's rest position, which
 * is beyond the reach of the string's vibration after a pluck
 */
const REARM_DISTANCE = 1.5 * PLUCK_DEPTH;
// Contact states of a segment
const ARMED = 0;
const SLIPPED = 1;
const COLLIDING = 2;
/** Time over which the finger moves to each newly reported position */
const FINGER_SMOOTHING_SECONDS = 0.016;
/** Cutoff of the high-pass filter that removes DC from the output */
const DC_BLOCKER_HZ = 20;
/**
 * State smaller than this is set to exactly zero after each block.  Decaying
 * motion otherwise sinks into subnormal floats (below ~2e-308), which x86
 * CPUs process many times slower: CPU use climbs as the sound dies away,
 * until the worklet can't keep up.  Felt-muted autoharp strings get there
 * within seconds.  1e-20 is ~400dB below full scale, and no state can decay
 * from here to subnormal within one block.
 */
const FLUSH_TO_ZERO = 1e-20;
/**
 * Eigenvalue of the `mode`th mode (1-based) of a chain of `nFree` free masses
 * whose two ends are attached to fixed masses
 */
const chainEigenvalue = (nFree, mode = 1) => 4 * Math.pow(Math.sin((mode * Math.PI) / (2 * (nFree + 1))), 2);
/** The k/m that makes a mode with eigenvalue `lambda` sound at `hz` */
const kOverMForFrequency = (hz, lambda) => {
    const omega = (2 * Math.PI * hz) / sampleRate;
    return (2 * (1 - Math.cos(omega))) / lambda;
};
/**
 * Description of a single mass, used only while building a mesh.  The
 * simulation state lives in `SpringMesh`'s typed arrays.
 */
class Mass {
    /**
     * @param outputGain how much this mass's displacement contributes to the
     * audio output
     * @param weight multiplier on the mesh's mass, for this mass alone
     * @param bowPitch sets how fast the bow moves at this mass (see
     * `SpringMesh.bow`): the fundamental for strings, and higher for surfaces,
     * which spread the bow's energy over many masses
     */
    constructor(id, position, fixed = false, outputGain = 1, weight = 1, bowPitch = 100) {
        this.id = id;
        this.position = position;
        this.fixed = fixed;
        this.outputGain = outputGain;
        this.weight = weight;
        this.bowPitch = bowPitch;
    }
}
/**
 * Description of a single spring, used only while building a mesh.
 */
class Spring {
    /**
     * @param stiffness multiplier on the mesh's k/m for this spring alone
     */
    constructor(m1, m2, stiffness = 1) {
        this.m1 = m1;
        this.m2 = m2;
        this.stiffness = stiffness;
    }
}
/**
 * Peak-to-peak size of the bowed motion, as a fraction of the drawing's
 * height, when the finger moves one drawing height per second
 */
const BOW_DISPLACEMENT = 0.05;
/** Finger speeds above this (drawing heights per second) bow no harder */
const MAX_BOW_SPEED = 2;
/**
 * Bow friction when sticking, relative to the force needed to move the string
 * at the bow's speed.  Too low and the string slips constantly; too high and
 * it's crushed into a rasp.
 */
const BOW_PRESSURE = 1.5;
/** Friction left when slipping fast, as a fraction of sticking friction */
const BOW_SLIDING_FRICTION = 0.1;
/** Slip speed (relative to the bow's) over which friction falls off */
const BOW_FRICTION_FALLOFF = 4;
/** Time constant for smoothing the finger's speed between its updates */
const BOW_SPEED_SMOOTHING_SECONDS = 0.05;
/**
 * Damping, relative to the impedance of the string at each mass under a felt,
 * at which muted strings die fastest
 */
const FELT_IMPEDANCE_MATCH = 0.35;
const DEFAULT_FELT_STRENGTH = 1;
/** Time constant for a felt's pressing onto, or lifting off, its string */
const FELT_ENGAGE_SECONDS = 0.004;
/** How far up the neck the slide goes, as a fraction of the string's length */
const SLIDE_MAX = 0.75;
/** Time constant for the slide following the pointer between its updates */
const SLIDE_SMOOTHING_SECONDS = 0.012;
/** Steps per mass in each string's table of stopped pitches */
const SLIDE_TABLE_STEPS = 32;
/**
 * Eigenvalues of the fundamental (per unit k/m) of a string of `nSprings`
 * equal springs, held still up to a point and constrained to zero there, as
 * `SpringMesh.stopAtSlide` does: for each point from the nut up to a little
 * beyond `SLIDE_MAX`, in steps of 1 / SLIDE_TABLE_STEPS of a mass.  They rise
 * with the stopping point.
 *
 * With the point between masses i and j = i + 1, a of the way, the two move
 * together as one coordinate t, along the direction that keeps
 * (1 - a) u_i + a u_j zero: u_i = d_i t, u_j = d_j t, with d = (a, a - 1)
 * normalized.  The masses beyond j, to the bridge, are unchanged, and the
 * mass before i is held still.  That leaves a symmetric tridiagonal
 * stiffness matrix, whose smallest eigenvalue is found by bisection,
 * counting negative pivots (Sturm sequences).
 */
const slideEigenvalues = (nSprings) => {
    const nPoints = Math.min(nSprings - 1, Math.ceil(nSprings * SLIDE_MAX) + 2) *
        SLIDE_TABLE_STEPS;
    const table = new Float64Array(nPoints + 1);
    const nMax = nSprings;
    const diagonal = new Float64Array(nMax);
    const offDiagonal = new Float64Array(nMax);
    for (let point = 0; point <= nPoints; point++) {
        const pin = point / SLIDE_TABLE_STEPS;
        const i = Math.floor(pin);
        const a = pin - i;
        const j = i + 1;
        let di;
        let dj;
        if (i === 0) {
            // i is the nut, which can't move: j alone is held (or, exactly at
            // the nut, nothing is)
            di = 0;
            dj = a > 0 ? 0 : 1;
        }
        else {
            const norm = Math.hypot(a, 1 - a);
            di = a / norm;
            dj = (a - 1) / norm;
        }
        // Coordinate 0 is t (or, from the nut, mass j), then masses j + 1 to
        // the last before the bridge (nSprings - 1), each joined to the next
        let n = 0;
        if (dj !== 0 || di !== 0) {
            diagonal[0] = di * di + (dj - di) * (dj - di) + dj * dj;
            n = 1;
        }
        for (let m = j + 1; m < nSprings; m++) {
            diagonal[n] = 2;
            offDiagonal[n] = n === 0 ? 0 : m === j + 1 ? -dj : -1;
            n += 1;
        }
        // Smallest eigenvalue, by bisection on the number of eigenvalues
        // below x
        const below = (x) => {
            let count = 0;
            let pivot = 1;
            for (let r = 0; r < n; r++) {
                const off = r > 0 ? offDiagonal[r] : 0;
                pivot = diagonal[r] - x - (r > 0 ? (off * off) / pivot : 0);
                if (pivot === 0) {
                    pivot = -1e-300;
                }
                if (pivot < 0) {
                    count += 1;
                }
            }
            return count;
        };
        let lo = 0;
        let hi = 4;
        for (let iteration = 0; iteration < 40; iteration++) {
            const mid = (lo + hi) / 2;
            if (below(mid) >= 1) {
                hi = mid;
            }
            else {
                lo = mid;
            }
        }
        table[point] = (lo + hi) / 2;
    }
    return table;
};
/**
 * Where a key pluck releases the string, as a fraction of the string's length
 * from the bridge (between the pickup and the highest slide position)
 */
const KEY_PLUCK_POSITION = 0.2;
/** Displacement at the plucked point when a string is plucked by key */
const KEY_PLUCK_DEPTH = PLUCK_DEPTH;
/** One finger's contact state with each segment of a mesh */
class FingerContact {
    constructor(nSegments) {
        this.nCandidates = 0;
        /** The finger's press count when `state` was last reset */
        this.pressCount = -1;
        /** The mass being bowed, or -1 */
        this.bowed = -1;
        this.state = new Uint8Array(nSegments);
        this.candidates = new Int32Array(nSegments);
    }
}
/**
 * A finger: a disk that follows reported pointer positions, gliding to each
 * one over `FINGER_SMOOTHING_SECONDS`.  Positions are in simulation
 * coordinates: [vertical, horizontal], as fractions of the drawing's height
 * and width.
 */
class Finger {
    constructor() {
        this.active = false;
        /** Current position */
        this.p0 = 0;
        this.p1 = 0;
        /** Movement per sample */
        this.v0 = 0;
        this.v1 = 0;
        /** Radius, as a fraction of the drawing's height */
        this.radius = 0.01;
        /** The drawing's width / height, for measuring distances on screen */
        this.aspectRatio = 1;
        /** Incremented on each new press, so meshes can reset contact state */
        this.pressCount = 0;
        /** Smoothed on-screen speed, in drawing heights per sample */
        this.speed = 0;
        this.speedSmoothing = 1 - Math.exp(-1 / (BOW_SPEED_SMOOTHING_SECONDS * sampleRate));
        /** Samples left until the finger reaches its latest reported position */
        this.remaining = 0;
    }
    update({ active, position, radius, aspectRatio, }) {
        this.radius = radius;
        this.aspectRatio = aspectRatio;
        if (!active) {
            this.active = false;
            this.stop();
            return;
        }
        if (!this.active) {
            // A new press: appear at the pointer, rather than sweeping there
            // from wherever the last press ended
            this.active = true;
            this.pressCount += 1;
            this.p0 = position[0];
            this.p1 = position[1];
            this.speed = 0;
            this.stop();
            return;
        }
        const steps = Math.max(1, Math.round(FINGER_SMOOTHING_SECONDS * sampleRate));
        this.v0 = (position[0] - this.p0) / steps;
        this.v1 = (position[1] - this.p1) / steps;
        this.remaining = steps;
    }
    /** Advance one sample */
    step() {
        const s1 = this.v1 * this.aspectRatio;
        const speed = Math.sqrt(this.v0 * this.v0 + s1 * s1);
        this.speed += this.speedSmoothing * (speed - this.speed);
        if (this.remaining > 0) {
            this.p0 += this.v0;
            this.p1 += this.v1;
            this.remaining -= 1;
            if (this.remaining === 0) {
                this.stop();
            }
        }
    }
    /** How many of the next `n` samples the finger will be moving */
    movingSamples(n) {
        return Math.min(n, this.remaining);
    }
    stop() {
        this.v0 = 0;
        this.v1 = 0;
        this.remaining = 0;
    }
}
class SpringMesh {
    /**
     * @param springs The springs (and, implicitly, masses) making up the mesh
     * @param baseKOverM k/m when the tension and mass sliders are at their
     * default positions; this sets the mesh's pitch
     * @param outputScale gain applied to the summed output before
     * soft-clipping; each builder sets it so a single pluck by the finger
     * peaks at about 0.5
     * @param lossScale multiplier on the energy lost per sample (1 - damping);
     * below 1, the mesh rings for longer at the same resonance setting
     * @param highPassHz cutoff of the output's (6dB per octave) high-pass
     * @param felts felt pads under chord bars, which damp the masses they
     * rest on while their bar is pressed
     * @param slideStrings strings a slide lies across (see "Slide" above)
     */
    constructor(springs, baseKOverM, outputScale = 1, lossScale = 1, highPassHz = DC_BLOCKER_HZ, felts = [], slideStrings = []) {
        this.baseKOverM = baseKOverM;
        this.outputScale = outputScale;
        this.lossScale = lossScale;
        // Slider values
        this.tension = REFERENCE_TENSION;
        this.mass = REFERENCE_MASS;
        this.damping = DEFAULT_DAMPING;
        /** The mass most recently struck or touched by the finger */
        this.struckIndex = -1;
        this.feltStrength = DEFAULT_FELT_STRENGTH;
        /** The pressed chord bar, or -1 */
        this.chord = -1;
        this.feltSmoothing = 1 - Math.exp(-1 / (FELT_ENGAGE_SECONDS * sampleRate));
        /** Where the slide is drawn, and where it can go; null without one */
        this.slideInfo = null;
        this.slideOn = false;
        /** Where the slide is, and where it's heading, along the strings (0 to 1) */
        this.slideAlong = 0;
        this.slideTarget = 0;
        this.slideSmoothing = 1 - Math.exp(-1 / (SLIDE_SMOOTHING_SECONDS * sampleRate));
        // High-pass (DC blocker) filter state and coefficient
        this.dcPreviousInput = 0;
        this.dcPreviousOutput = 0;
        this.dcCoefficient = Math.exp((-2 * Math.PI * highPassHz) / sampleRate);
        const indexOf = new Map();
        this.masses = [];
        for (const { m1, m2 } of springs) {
            for (const m of [m1, m2]) {
                if (!indexOf.has(m)) {
                    indexOf.set(m, this.masses.length);
                    this.masses.push(m);
                }
            }
        }
        const n = this.masses.length;
        this.restX = new Float64Array(n);
        this.restY = new Float64Array(n);
        this.ux = new Float64Array(n);
        this.uy = new Float64Array(n);
        this.vx = new Float64Array(n);
        this.vy = new Float64Array(n);
        this.ax = new Float64Array(n);
        this.ay = new Float64Array(n);
        this.outputGain = new Float64Array(n);
        this.inverseWeight = new Float64Array(n);
        const free = [];
        this.masses.forEach((m, i) => {
            this.restX[i] = m.position[0];
            this.restY[i] = m.position[1];
            this.outputGain[i] = m.outputGain;
            this.inverseWeight[i] = 1 / m.weight;
            if (!m.fixed) {
                free.push(i);
            }
        });
        this.freeIndices = Int32Array.from(free);
        const springA = [];
        const springB = [];
        const springStiffness = [];
        const ground = [];
        const groundStiffness = [];
        for (const { m1, m2, stiffness } of springs) {
            const i = indexOf.get(m1);
            const j = indexOf.get(m2);
            if (!m1.fixed && !m2.fixed) {
                springA.push(i);
                springB.push(j);
                springStiffness.push(stiffness);
            }
            else if (!m1.fixed) {
                ground.push(i);
                groundStiffness.push(stiffness);
            }
            else if (!m2.fixed) {
                ground.push(j);
                groundStiffness.push(stiffness);
            }
        }
        this.springA = Int32Array.from(springA);
        this.springB = Int32Array.from(springB);
        this.groundIndices = Int32Array.from(ground);
        this.springStiffness = Float64Array.from(springStiffness);
        this.groundStiffness = Float64Array.from(groundStiffness);
        this.springK = new Float64Array(springA.length);
        this.groundK = new Float64Array(ground.length);
        // Segments for finger contact, and how many touch each mass
        const segmentA = [];
        const segmentB = [];
        const segmentsAtMass = new Float64Array(n);
        for (const { m1, m2 } of springs) {
            const i = indexOf.get(m1);
            const j = indexOf.get(m2);
            if (i !== j && !(m1.fixed && m2.fixed)) {
                segmentA.push(i);
                segmentB.push(j);
                segmentsAtMass[i] += 1;
                segmentsAtMass[j] += 1;
            }
        }
        this.segmentA = Int32Array.from(segmentA);
        this.segmentB = Int32Array.from(segmentB);
        this.segmentContactScale = Float64Array.from(segmentA.map((i, s) => {
            const j = segmentB[s];
            const busiest = Math.max(this.masses[i].fixed ? 1 : segmentsAtMass[i], this.masses[j].fixed ? 1 : segmentsAtMass[j]);
            // Scaled by the lighter mass's weight, so light masses aren't
            // accelerated beyond the contact stiffness budget
            const lightest = Math.min(this.masses[i].fixed ? Infinity : this.masses[i].weight, this.masses[j].fixed ? Infinity : this.masses[j].weight);
            return lightest / busiest;
        }));
        this.contact = new FingerContact(segmentA.length);
        // Bound the largest eigenvalue of the (stiffness-weighted) spring
        // network (Gershgorin): for each free mass, (total stiffness of
        // springs attached to it) + (total stiffness of springs to other free
        // masses), divided by its weight.  A spring from a mass to itself
        // exerts no force.
        const diagonal = new Float64Array(n);
        const offDiagonal = new Float64Array(n);
        for (let s = 0; s < springA.length; s++) {
            const i = springA[s];
            const j = springB[s];
            const k = springStiffness[s];
            if (i !== j) {
                diagonal[i] += k;
                diagonal[j] += k;
                offDiagonal[i] += k;
                offDiagonal[j] += k;
            }
        }
        ground.forEach((i, s) => {
            diagonal[i] += groundStiffness[s];
        });
        let maxEigenvalue = 0;
        for (const i of free) {
            maxEigenvalue = Math.max(maxEigenvalue, (diagonal[i] + offDiagonal[i]) * this.inverseWeight[i]);
        }
        this.impedance = diagonal.map((k, i) => Math.sqrt(2 * k * this.masses[i].weight));
        // Leave room in the budget for the finger's contact stiffness
        this.maxKOverM =
            maxEigenvalue > 0
                ? (STABILITY_LIMIT - CONTACT_STIFFNESS) / maxEigenvalue
                : Number.POSITIVE_INFINITY;
        this.updateStiffness();
        this.displayPositions = this.masses.map((m) => new Float32Array(m.position));
        this.massInfo = this.displayPositions.map((position) => ({
            position,
        }));
        this.springInfo = springs.map(({ m1, m2 }) => ({
            m1: this.displayPositions[indexOf.get(m1)],
            m2: this.displayPositions[indexOf.get(m2)],
        }));
        this.feltMass = Int32Array.from(felts, ({ mass }) => indexOf.get(mass));
        this.feltBar = Int32Array.from(felts, ({ bar }) => bar);
        this.feltShare = Float64Array.from(felts, ({ share }) => share);
        this.feltImpedance = new Float64Array(felts.length);
        this.feltDamping = new Float64Array(n);
        this.velocityGain = new Float64Array(n).fill(1);
        this.feltEngagement = new Float64Array(felts.length);
        this.feltTarget = new Float64Array(felts.length);
        // One drawn pad per felt, however many masses it rests on
        const nPads = felts.reduce((n, { pad }) => Math.max(n, pad + 1), 0);
        this.feltPad = Int32Array.from(felts, ({ pad }) => pad);
        this.feltInfo = new Array(nPads);
        felts.forEach(({ bar, pad, x }) => {
            this.feltInfo[pad] = {
                position: new Float32Array([0, x]),
                bar,
                pressed: false,
            };
        });
        this.padShares = new Float64Array(nPads);
        felts.forEach(({ pad, share }) => {
            this.padShares[pad] += share;
        });
        this.updateFelts();
        this.slideMasses = slideStrings.map(({ masses }) => Int32Array.from(masses, (m) => indexOf.get(m)));
        this.slideStiffness = Float64Array.from(slideStrings, ({ stiffness }) => stiffness);
        this.slideTable = slideStrings.map(({ masses }) => slideEigenvalues(masses.length - 1));
        if (slideStrings.length > 0) {
            const nut = this.slideMasses[0][0];
            const lastString = this.slideMasses[0];
            const bridge = lastString[lastString.length - 1];
            let top = Infinity;
            let bottom = -Infinity;
            for (const string of this.slideMasses) {
                top = Math.min(top, this.restX[string[0]]);
                bottom = Math.max(bottom, this.restX[string[0]]);
            }
            this.slideInfo = {
                position: null,
                nut: this.restY[nut],
                bridge: this.restY[bridge],
                top,
                bottom,
            };
        }
    }
    /**
     * Rest the slide on the strings at `position` (horizontally, as a fraction
     * of the drawing's width), or lift it (if null).  It glides from where it
     * was, unless it was lifted.
     */
    setSlide(position) {
        if (this.slideInfo === null) {
            return;
        }
        if (position === null) {
            this.slideOn = false;
            return;
        }
        const { nut, bridge } = this.slideInfo;
        const along = (position - nut) / (bridge - nut);
        this.slideTarget = Math.min(SLIDE_MAX, Math.max(0, along));
        if (!this.slideOn) {
            this.slideOn = true;
            this.slideAlong = this.slideTarget;
        }
    }
    /**
     * Where string `s` is stopped, with the slide `along` its length from the
     * nut: in masses from the nut, so 2.5 is halfway between its masses 2 and
     * 3.
     *
     * A real string stopped there sounds 1 / (1 - along) times its open
     * pitch.  A mode with eigenvalue lambda (per unit k/m) sounds at angular
     * frequency w (per sample) where 2(1 - cos(w)) = k lambda, so find the
     * stopping point whose fundamental has the eigenvalue for that pitch, in
     * the string's table (see `slideEigenvalues`).
     */
    slidePin(s, along) {
        if (along <= 0) {
            return 0;
        }
        const table = this.slideTable[s];
        const k = this.kOverM * this.slideStiffness[s];
        const open = Math.acos(Math.max(-1, 1 - (k * table[0]) / 2));
        const w = Math.min(Math.PI, open / (1 - along));
        const target = (2 * (1 - Math.cos(w))) / k;
        // The table rises with the stopping point; find where it passes the
        // target, and interpolate
        let lo = 0;
        let hi = table.length - 1;
        if (target >= table[hi]) {
            return hi / SLIDE_TABLE_STEPS;
        }
        while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (table[mid] < target) {
                lo = mid;
            }
            else {
                hi = mid;
            }
        }
        const frac = (target - table[lo]) / (table[hi] - table[lo]);
        return (lo + frac) / SLIDE_TABLE_STEPS;
    }
    /**
     * After a sample's integration, stop each string at the slide (see
     * "Slide" above): project its displacement and velocity at the slide
     * (interpolated between the masses either side, i and j) to zero,
     * moving i and j as little as possible, and hold the string behind the
     * slide still.
     *
     * For a fixed constraint like this, projecting after each step of
     * symplectic Euler is symplectic Euler on the constrained system: stable,
     * and it loses no energy.
     */
    stopAtSlide() {
        const { slideMasses, ux, uy, vx, vy, inverseWeight, masses } = this;
        this.slideAlong +=
            (this.slideTarget - this.slideAlong) * this.slideSmoothing;
        for (let s = 0; s < slideMasses.length; s++) {
            const string = slideMasses[s];
            const pin = this.slidePin(s, this.slideAlong);
            const before = Math.floor(pin);
            const a = pin - before;
            const i = string[before];
            const j = string[before + 1];
            // The nut is fixed, so can't be moved to meet the constraint
            const wi = masses[i].fixed ? 0 : inverseWeight[i];
            const wj = masses[j].fixed ? 0 : inverseWeight[j];
            const gi = 1 - a;
            const gj = a;
            const norm = gi * gi * wi + gj * gj * wj;
            if (norm > 0) {
                const ci = (gi * wi) / norm;
                const cj = (gj * wj) / norm;
                let c = gi * ux[i] + gj * ux[j];
                ux[i] -= c * ci;
                ux[j] -= c * cj;
                c = gi * uy[i] + gj * uy[j];
                uy[i] -= c * ci;
                uy[j] -= c * cj;
                c = gi * vx[i] + gj * vx[j];
                vx[i] -= c * ci;
                vx[j] -= c * cj;
                c = gi * vy[i] + gj * vy[j];
                vy[i] -= c * ci;
                vy[j] -= c * cj;
            }
            // Behind the slide (the nut itself, mass 0, is fixed)
            for (let m = 1; m < before; m++) {
                const q = string[m];
                ux[q] = 0;
                uy[q] = 0;
                vx[q] = 0;
                vy[q] = 0;
            }
        }
    }
    /**
     * Pluck string `s` (see `SlideString`), as if pulled aside at
     * `KEY_PLUCK_POSITION` and released: its stretch between the slide and
     * the bridge is displaced in a triangle, peaking there
     */
    pluckString(s) {
        const string = this.slideMasses[s];
        if (!string) {
            return;
        }
        const nSprings = string.length - 1;
        const pin = this.slideOn ? this.slidePin(s, this.slideAlong) : 0;
        const peak = Math.max(nSprings * (1 - KEY_PLUCK_POSITION), (pin + nSprings) / 2);
        const { ux, masses } = this;
        for (let m = Math.ceil(pin); m < nSprings; m++) {
            const i = string[m];
            if (masses[i].fixed || m <= pin) {
                continue;
            }
            const shape = m < peak ? (m - pin) / (peak - pin) : (nSprings - m) / (nSprings - peak);
            ux[i] += KEY_PLUCK_DEPTH * shape;
        }
        this.struckIndex = string[Math.round(peak)];
    }
    /**
     * Press chord bar `bar` (or none, if -1), pressing its felts onto their
     * strings and lifting any others
     */
    setChord(bar) {
        this.chord = bar;
        for (let f = 0; f < this.feltBar.length; f++) {
            this.feltTarget[f] = this.feltBar[f] === bar ? 1 : 0;
        }
        for (const pad of this.feltInfo) {
            pad.pressed = pad.bar === bar;
        }
    }
    /** Settle every felt at its target, e.g. when the mesh is first used */
    settleFelts() {
        this.feltEngagement.set(this.feltTarget);
    }
    /** Set felts' damping: 1 mutes fastest, below is softer and above harder */
    setFeltStrength(strength) {
        this.feltStrength = strength;
        this.updateFelts();
    }
    /**
     * Each felt's damping per sample when fully pressed, from the impedance
     * of the mass under it per unit weight (2 * sqrt(k/m) for a mass between
     * two equal springs)
     */
    updateFelts() {
        for (let f = 0; f < this.feltMass.length; f++) {
            const i = this.feltMass[f];
            this.feltImpedance[f] =
                (FELT_IMPEDANCE_MATCH *
                    this.feltStrength *
                    this.feltShare[f] *
                    this.impedance[i] *
                    Math.sqrt(this.kOverM)) /
                    this.masses[i].weight;
        }
    }
    /**
     * Current positions of all masses and springs, for visualization.
     *
     * The returned structure is reused (and its arrays updated in place) on
     * each call; postMessage() copies it.
     */
    toMeshInfo() {
        const { displayPositions, restX, restY, ux, uy } = this;
        for (let i = 0; i < displayPositions.length; i++) {
            displayPositions[i][0] = restX[i] + ux[i];
            displayPositions[i][1] = restY[i] + uy[i];
        }
        // Each felt pad rides on its string: at the (share-weighted) average
        // height of the masses under it
        const { feltInfo, feltMass, feltPad, feltShare, padShares } = this;
        for (const pad of feltInfo) {
            pad.position[0] = 0;
        }
        for (let f = 0; f < feltMass.length; f++) {
            const p = feltPad[f];
            feltInfo[p].position[0] +=
                (displayPositions[feltMass[f]][0] * feltShare[f]) / padShares[p];
        }
        return {
            masses: this.massInfo,
            springs: this.springInfo,
            struck: this.struckIndex >= 0
                ? displayPositions[this.struckIndex]
                : null,
            felts: this.feltInfo,
            chord: this.chord >= 0 ? this.chord : null,
            slide: this.slideInfo && Object.assign(Object.assign({}, this.slideInfo), { position: this.slideOn
                    ? this.slideInfo.nut +
                        this.slideAlong *
                            (this.slideInfo.bridge - this.slideInfo.nut)
                    : null }),
        };
    }
    setParameters({ tension, mass, damping }) {
        this.tension = tension;
        this.mass = mass;
        this.damping = damping;
        this.updateStiffness();
    }
    /**
     * Scale the mesh's base k/m by the tension and mass sliders (relative to
     * their defaults), capped below the stability limit
     */
    updateStiffness() {
        const requested = this.baseKOverM *
            (this.tension / REFERENCE_TENSION) *
            (REFERENCE_MASS / this.mass);
        this.kOverM = Math.min(requested, this.maxKOverM);
        for (let s = 0; s < this.springK.length; s++) {
            this.springK[s] = this.kOverM * this.springStiffness[s];
        }
        for (let s = 0; s < this.groundK.length; s++) {
            this.groundK[s] = this.kOverM * this.groundStiffness[s];
        }
        // Not yet set up during construction; the constructor calls it
        if (this.feltImpedance) {
            this.updateFelts();
        }
    }
    /**
     * Find the segments that could come within reach of the finger during the
     * next `nSamples` samples, and store them in the finger's contact
     * `candidates`.  This compares bounding boxes, in drawing-height
     * units: the finger's path during the block, and each segment's current
     * extent, both grown by how far things can move in a block.
     *
     * Also re-arms segments the finger has moved away from.
     */
    findCandidates(finger, contact, nSamples) {
        const { segmentA, segmentB, restX, restY, ux, uy } = this;
        const contactState = contact.state;
        const candidates = contact.candidates;
        if (finger.pressCount !== contact.pressCount) {
            // A new press; every segment can be plucked
            contactState.fill(ARMED);
            contact.pressCount = finger.pressCount;
        }
        const ratio = finger.aspectRatio;
        const moving = finger.movingSamples(nSamples);
        const s0 = finger.p0;
        const s1 = finger.p1 * ratio;
        const e0 = s0 + finger.v0 * moving;
        const e1 = s1 + finger.v1 * moving * ratio;
        // Masses near the finger stay within about COLLISION_SLIP_DEPTH of
        // rest, so can move at most about twice that during the block
        const reach = finger.radius + 2 * COLLISION_SLIP_DEPTH + 0.01;
        const min0 = Math.min(s0, e0) - reach;
        const max0 = Math.max(s0, e0) + reach;
        const min1 = Math.min(s1, e1) - reach;
        const max1 = Math.max(s1, e1) + reach;
        const rearm = finger.radius + REARM_DISTANCE;
        const rearmSquared = rearm * rearm;
        let count = 0;
        for (let s = 0; s < segmentA.length; s++) {
            const i = segmentA[s];
            const j = segmentB[s];
            const a0 = restX[i] + ux[i];
            const b0 = restX[j] + ux[j];
            const a1 = (restY[i] + uy[i]) * ratio;
            const b1 = (restY[j] + uy[j]) * ratio;
            if (!(Math.max(a0, b0) >= min0 &&
                Math.min(a0, b0) <= max0 &&
                Math.max(a1, b1) >= min1 &&
                Math.min(a1, b1) <= max1)) {
                // Far from the finger
                contactState[s] = ARMED;
                continue;
            }
            candidates[count] = s;
            count += 1;
            if (contactState[s] === COLLIDING) {
                // Re-arm once the finger is beyond the reach of the string's
                // vibration: measured from the segment's rest position
                const r0 = restX[i];
                const r1 = restY[i] * ratio;
                const q0 = restX[j] - r0;
                const q1 = restY[j] * ratio - r1;
                const lengthSquared = q0 * q0 + q1 * q1;
                let along = 0;
                if (lengthSquared > 0) {
                    along = ((s0 - r0) * q0 + (s1 - r1) * q1) / lengthSquared;
                    along = along < 0 ? 0 : along > 1 ? 1 : along;
                }
                const d0 = r0 + along * q0 - s0;
                const d1 = r1 + along * q1 - s1;
                if (d0 * d0 + d1 * d1 > rearmSquared) {
                    contactState[s] = ARMED;
                }
            }
        }
        contact.nCandidates = count;
    }
    /** Index of the free mass whose rest position is nearest to the finger */
    findBowed(finger) {
        const { freeIndices, restX, restY } = this;
        let smallest = Infinity;
        let nearest = -1;
        for (let q = 0; q < freeIndices.length; q++) {
            const i = freeIndices[q];
            const d0 = restX[i] - finger.p0;
            const d1 = (restY[i] - finger.p1) * finger.aspectRatio;
            const distance = d0 * d0 + d1 * d1;
            if (distance < smallest) {
                smallest = distance;
                nearest = i;
            }
        }
        return nearest;
    }
    /**
     * Bow one mass for the current sample.  Call after all other forces have
     * been accumulated.
     *
     * The bow moves steadily along the audible (x) axis, at a speed set by the
     * finger's speed in any direction, so a string can be bowed by dragging
     * along it.  Friction carries the mass along with the bow (sticking) until
     * the mesh pulls back harder than friction can hold; then the mass slips
     * back, and friction drops, until the bow catches it again.  That makes a
     * sawtooth-like motion, timed by waves returning through the mesh, so it
     * locks to the mesh's own pitch.
     *
     * Bow speed is proportional to the mass's `bowPitch`, so high strings move as
     * far as low ones.  Friction is proportional to bow speed, so a faster
     * stroke is louder, and a bow at rest lets the mesh ring.
     *
     * Friction never does more than bring the mass to the bow's speed, so it
     * can't make the simulation unstable.
     */
    bow(finger, i) {
        const speed = Math.min(finger.speed, MAX_BOW_SPEED / sampleRate);
        const bowVelocity = speed * BOW_DISPLACEMENT * this.masses[i].bowPitch;
        if (bowVelocity <= 0) {
            return;
        }
        const weight = this.masses[i].weight;
        const sticking = BOW_PRESSURE *
            this.impedance[i] *
            Math.sqrt(this.kOverM) *
            bowVelocity;
        // The force that would make the mass move with the bow
        const slip = bowVelocity - this.vx[i] - this.ax[i] / weight;
        const needed = slip * weight;
        if (Math.abs(needed) <= sticking) {
            this.ax[i] += needed;
        }
        else {
            const friction = sticking *
                (BOW_SLIDING_FRICTION +
                    (1 - BOW_SLIDING_FRICTION) /
                        (1 +
                            Math.abs(slip) /
                                (BOW_FRICTION_FALLOFF * bowVelocity)));
            this.ax[i] += slip > 0 ? friction : -friction;
        }
        this.struckIndex = i;
    }
    /**
     * Push the segments that one finger touches during the current sample.
     * Distances are measured on screen (in units of the drawing's height), so
     * the finger is round as drawn.
     */
    touch(finger, contact) {
        const { restX, restY, ux, uy, vx, vy, ax, ay, segmentA, segmentB, segmentContactScale, } = this;
        const contactState = contact.state;
        const candidates = contact.candidates;
        const nCandidates = contact.nCandidates;
        const ratio = finger.aspectRatio;
        const radius = finger.radius;
        const radiusSquared = radius * radius;
        const depthSquared = PLUCK_DEPTH * PLUCK_DEPTH;
        const collisionSlipDepthSquared = COLLISION_SLIP_DEPTH * COLLISION_SLIP_DEPTH;
        const f0 = finger.p0;
        const f1 = finger.p1 * ratio;
        const fv0 = finger.v0;
        const fv1 = finger.v1 * ratio;
        for (let c = 0; c < nCandidates; c++) {
            const s = candidates[c];
            const i = segmentA[s];
            const j = segmentB[s];
            // Closest point on the segment to the finger's center
            const a0 = restX[i] + ux[i];
            const a1 = (restY[i] + uy[i]) * ratio;
            const e0 = restX[j] + ux[j] - a0;
            const e1 = (restY[j] + uy[j]) * ratio - a1;
            const lengthSquared = e0 * e0 + e1 * e1;
            let along = 0;
            if (lengthSquared > 0) {
                along =
                    ((f0 - a0) * e0 + (f1 - a1) * e1) / lengthSquared;
                along = along < 0 ? 0 : along > 1 ? 1 : along;
            }
            const d0 = a0 + along * e0 - f0;
            const d1 = a1 + along * e1 - f1;
            const distanceSquared = d0 * d0 + d1 * d1;
            const state = contactState[s];
            if (distanceSquared >= radiusSquared) {
                // Clear of the finger.  A just-plucked segment can now
                // collide with it (until it's re-armed).
                if (state === SLIPPED) {
                    contactState[s] = COLLIDING;
                }
                continue;
            }
            if (state === SLIPPED || distanceSquared === 0) {
                continue;
            }
            // Either mass pushed far enough: slip off (pluck)
            const colliding = state === COLLIDING;
            const slipDepthSquared = colliding
                ? collisionSlipDepthSquared
                : depthSquared;
            const si = uy[i] * ratio;
            const sj = uy[j] * ratio;
            if (ux[i] * ux[i] + si * si > slipDepthSquared ||
                ux[j] * ux[j] + sj * sj > slipDepthSquared) {
                contactState[s] = SLIPPED;
                continue;
            }
            // Push the closest point outward from the finger's center,
            // with damping of its velocity (relative to the finger)
            // into it, and share the push between the two masses
            const distance = Math.sqrt(distanceSquared);
            const n0 = d0 / distance;
            const n1 = d1 / distance;
            const wi = 1 - along;
            const wj = along;
            const approach = (wi * vx[i] + wj * vx[j] - fv0) * n0 +
                ((wi * vy[i] + wj * vy[j]) * ratio - fv1) * n1;
            const penetration = radius - distance;
            // Colliding contacts are only lightly damped, so the string
            // bounces off the finger rather than being muted
            let push = CONTACT_STIFFNESS * penetration;
            if (approach < 0) {
                push -=
                    (colliding ? COLLISION_DAMPING : CONTACT_DAMPING) *
                        approach;
            }
            push *= segmentContactScale[s];
            const p0 = push * n0;
            const p1 = (push * n1) / ratio;
            // Fixed masses' accelerations are never used
            ax[i] += wi * p0;
            ay[i] += wi * p1;
            ax[j] += wj * p0;
            ay[j] += wj * p1;
            this.struckIndex =
                wi >= wj || this.masses[j].fixed ? i : j;
        }
    }
    /**
     * Advance the simulation one step per sample of `output`, writing the
     * total x displacement of all masses, weighted by their output gains,
     * high-passed and soft-clipped, into it
     */
    render(output, finger, excitation = 'pluck') {
        const { restX, restY, ux, uy, vx, vy, ax, ay, springA, springB, springK, groundIndices, groundK, freeIndices, inverseWeight, outputGain, outputScale, dcCoefficient, feltMass, feltImpedance, feltEngagement, feltTarget, feltSmoothing, feltDamping, velocityGain, } = this;
        const nFelts = feltMass.length;
        const damping = 1 - (1 - this.damping) * this.lossScale;
        const nSprings = springA.length;
        const nGround = groundIndices.length;
        const nFree = freeIndices.length;
        const bowing = excitation === 'bow';
        const contact = this.contact;
        if (finger.active) {
            if (bowing) {
                contact.bowed = this.findBowed(finger);
            }
            else {
                this.findCandidates(finger, contact, output.length);
            }
        }
        let dcPreviousInput = this.dcPreviousInput;
        let dcPreviousOutput = this.dcPreviousOutput;
        for (let t = 0; t < output.length; t++) {
            // Spring forces: equal and opposite on each end
            for (let s = 0; s < nSprings; s++) {
                const i = springA[s];
                const j = springB[s];
                const k = springK[s];
                const fx = k * (ux[j] - ux[i]);
                const fy = k * (uy[j] - uy[i]);
                ax[i] += fx;
                ax[j] -= fx;
                ay[i] += fy;
                ay[j] -= fy;
            }
            for (let s = 0; s < nGround; s++) {
                const i = groundIndices[s];
                const k = groundK[s];
                ax[i] -= k * ux[i];
                ay[i] -= k * uy[i];
            }
            // Finger contact
            if (finger.active) {
                finger.step();
                if (!bowing) {
                    this.touch(finger, contact);
                }
                else if (contact.bowed >= 0) {
                    this.bow(finger, contact.bowed);
                }
            }
            // Felts: ease each toward pressed or lifted, and total the
            // damping on each mass (felts under neighbouring bars can share
            // one)
            if (nFelts > 0) {
                for (let f = 0; f < nFelts; f++) {
                    feltDamping[feltMass[f]] = 0;
                }
                for (let f = 0; f < nFelts; f++) {
                    const e = feltEngagement[f] +
                        (feltTarget[f] - feltEngagement[f]) * feltSmoothing;
                    feltEngagement[f] = e;
                    feltDamping[feltMass[f]] += e * feltImpedance[f];
                }
                for (let f = 0; f < nFelts; f++) {
                    const i = feltMass[f];
                    velocityGain[i] = 1 / (1 + feltDamping[i]);
                }
            }
            // Integrate (velocity, then position, then damping), clear
            // accumulated forces and sum the output in a single pass.  Felt
            // damping (`velocityGain`) is implicit, applied to the new
            // velocity before it moves the mass, which keeps it stable at any
            // strength.
            let sample = 0;
            for (let q = 0; q < nFree; q++) {
                const i = freeIndices[q];
                const nvx = (vx[i] + ax[i] * inverseWeight[i]) * velocityGain[i];
                const nvy = (vy[i] + ay[i] * inverseWeight[i]) * velocityGain[i];
                ux[i] += nvx;
                uy[i] += nvy;
                vx[i] = nvx * damping;
                vy[i] = nvy * damping;
                ax[i] = 0;
                ay[i] = 0;
                sample += outputGain[i] * ux[i];
            }
            if (this.slideOn) {
                this.stopAtSlide();
            }
            // Remove DC (e.g. a string held aside by the finger), then
            // soft-clip
            const highPassed = sample - dcPreviousInput + dcCoefficient * dcPreviousOutput;
            dcPreviousInput = sample;
            dcPreviousOutput = highPassed;
            output[t] = Math.tanh(outputScale * highPassed);
        }
        this.dcPreviousInput = flushToZero(dcPreviousInput);
        this.dcPreviousOutput = flushToZero(dcPreviousOutput);
        this.flushDecayedState(finger);
    }
    /** Set state that has decayed to almost nothing to zero (see FLUSH_TO_ZERO) */
    flushDecayedState(finger) {
        const { freeIndices, ux, uy, vx, vy, feltEngagement, feltTarget } = this;
        for (let q = 0; q < freeIndices.length; q++) {
            const i = freeIndices[q];
            ux[i] = flushToZero(ux[i]);
            uy[i] = flushToZero(uy[i]);
            vx[i] = flushToZero(vx[i]);
            vy[i] = flushToZero(vy[i]);
        }
        for (let f = 0; f < feltEngagement.length; f++) {
            if (Math.abs(feltTarget[f] - feltEngagement[f]) < FLUSH_TO_ZERO) {
                feltEngagement[f] = feltTarget[f];
            }
        }
        finger.speed = flushToZero(finger.speed);
    }
}
const flushToZero = (x) => x > -FLUSH_TO_ZERO && x < FLUSH_TO_ZERO ? 0 : x;
/**
 * Randomly-placed masses joined by randomly-chosen springs (two per mass,
 * on average).  This has no well-defined fundamental, so it keeps the
 * stiffness it has always had (tension 0.1, mass 20).
 *
 * Unlike the string and plate, adding masses doesn't lower the pitch: springs
 * join arbitrary pairs of masses, so there's no "distance" for a wave to
 * cross, and the modes stay in roughly the same range (~100-800Hz at the
 * default stiffness).  More masses just pack more modes into it.
 */
const buildRandom = (nMasses = 512) => {
    const masses = [];
    for (let i = 0; i < nMasses; i++) {
        const position = new Float32Array([
            0.1 + Math.random() * 0.8,
            0.1 + Math.random() * 0.8,
        ]);
        masses.push(new Mass(i.toString(), position, Math.random() > 0.9, 1, 1, 1000));
    }
    const springs = [];
    for (let i = 0; i < nMasses * 2; i++) {
        const m1 = masses[Math.floor(Math.random() * nMasses)];
        const m2 = masses[Math.floor(Math.random() * nMasses)];
        springs.push(new Spring(m1, m2));
    }
    return new SpringMesh(springs, 0.1 / 20, 0.13);
};
/**
 * A square membrane of `width` x `width` masses, with its edges fixed
 *
 * @param fundamentalHz frequency of the lowest mode
 */
const buildPlate = (width = 24, fundamentalHz = 156) => {
    const isBoundary = (index) => index === 0 || index === width - 1;
    const masses = [];
    for (let i = 0; i < width; i++) {
        const row = [];
        for (let j = 0; j < width; j++) {
            row.push(new Mass(`${i}_${j}`, new Float32Array([i / width, j / width]), isBoundary(i) || isBoundary(j), 1, 1, 4 * fundamentalHz));
        }
        masses.push(row);
    }
    // Connect each mass to its right and lower neighbors (no diagonals),
    // which creates each bi-directional connection exactly once
    const springs = [];
    for (let i = 0; i < width; i++) {
        for (let j = 0; j < width; j++) {
            if (j + 1 < width) {
                springs.push(new Spring(masses[i][j], masses[i][j + 1]));
            }
            if (i + 1 < width) {
                springs.push(new Spring(masses[i][j], masses[i + 1][j]));
            }
        }
    }
    // The lowest mode of the grid is the lowest chain mode along each axis
    const lowestEigenvalue = 2 * chainEigenvalue(width - 2);
    return new SpringMesh(springs, kOverMForFrequency(fundamentalHz, lowestEigenvalue), 0.18);
};
/**
 * A round gong: concentric rings of masses joined by spokes, held at its hub
 * and free at its rim.
 *
 * The number of spokes doubles moving outward, which keeps masses roughly
 * evenly spaced.  (Running every spoke to the hub would crowd it with closely
 * spaced masses, whose high frequencies would use up the stability budget.)
 *
 * Unlike the plate, it isn't homogeneous:
 *
 *   - masses and springs are weighted by the area they stand for, so the mesh
 *     vibrates like a continuous disc
 *   - it's thicker (heavier) toward the hub
 *   - each mass's weight is a little irregular, like hammered metal.  A
 *     perfectly round disc has pairs of modes at identical pitches;
 *     irregularity separates them slightly, so they beat and shimmer.
 *
 * The output is picked up at one point on the rim.  Summing every mass would
 * cancel all the modes that vary around the disc.  It's high-passed well above
 * the lowest mode, since a real disc radiates its lowest frequencies poorly;
 * otherwise that mode drowns out the rest.
 *
 * @param baseKOverM sets the pitch; the default puts the lowest mode near 60Hz
 */
const buildGong = (nRings = 16, baseKOverM = 0.17) => {
    const RIM_RADIUS = 0.46;
    const HUB_THICKNESS = 0.8;
    const IRREGULARITY = 0.2;
    const HIGH_PASS_HZ = 800;
    /** Repeatable noise in [-1, 1), so the gong sounds the same every time */
    let seed = 1;
    const noise = () => {
        seed = (seed * 16807) % 2147483647;
        return (2 * seed) / 2147483647 - 1;
    };
    // Distances are in units of the spacing between rings
    const spokesAt = (ring) => ring < 2 ? 8 : ring < 4 ? 16 : ring < 8 ? 32 : 64;
    const hub = new Mass('hub', new Float32Array([0.5, 0.5]), true);
    const springs = [];
    let inner = [hub];
    for (let ring = 1; ring <= nRings; ring++) {
        const nSpokes = spokesAt(ring);
        const arc = (2 * Math.PI * ring) / nSpokes;
        // The rim's masses stand for only half a ring
        const depth = ring === nRings ? 0.5 : 1;
        const thickness = 1 + HUB_THICKNESS * (1 - ring / nRings);
        const radius = (RIM_RADIUS * ring) / nRings;
        const masses = [];
        for (let i = 0; i < nSpokes; i++) {
            const angle = (2 * Math.PI * i) / nSpokes;
            masses.push(new Mass(`${ring}_${i}`, new Float32Array([
                0.5 + radius * Math.sin(angle),
                0.5 + radius * Math.cos(angle),
            ]), false, 
            // An arbitrary point on the rim, off the spokes that
            // reach the hub
            ring === nRings && i === 5 ? 1 : 0, arc * depth * thickness * (1 + IRREGULARITY * noise()), 250));
        }
        // Around the ring
        masses.forEach((m, i) => {
            springs.push(new Spring(m, masses[(i + 1) % nSpokes], depth / arc));
        });
        // Spokes, from each mass of the ring inside this one (or the hub)
        const nInward = ring === 1 ? nSpokes : inner.length;
        const width = (2 * Math.PI * (ring - 0.5)) / nInward;
        for (let i = 0; i < nInward; i++) {
            springs.push(new Spring(inner[i % inner.length], masses[(i * nSpokes) / nInward], width));
        }
        inner = masses;
    }
    return new SpringMesh(springs, baseKOverM, 145, 0.2, HIGH_PASS_HZ);
};
/**
 * Where along a string its output is picked up, as a fraction of its length
 * from one end (like a guitar's bridge pickup).
 *
 * Summing every mass's displacement favours the fundamental and averages away
 * short, local events like the string buzzing against the finger.  A single
 * point near the end hears every partial (except multiples of 1 / this, ~8),
 * and the high-frequency detail of collisions.
 */
const PICKUP_POSITION = 0.12;
/**
 * Springs for a single string with both ends fixed, laid out horizontally at
 * height `row`, starting at `start` and `length` long.  Output is taken from
 * the single mass at `pickupPosition`, as a fraction of its length.  Spring
 * `i` joins masses `i` and `i + 1`.
 *
 * @param stiffness k/m multiplier for every spring in the string
 * @param outputGain contribution of the pickup mass to the output
 * @param pitch the string's fundamental frequency
 */
const stringSprings = (nMasses, row, start, length, idPrefix, pitch, stiffness = 1, outputGain = 1, pickupPosition = PICKUP_POSITION) => {
    // The free mass nearest the pickup position
    const pickup = Math.min(nMasses - 2, Math.max(1, Math.round(pickupPosition * (nMasses - 1))));
    const masses = [];
    for (let i = 0; i < nMasses; i++) {
        masses.push(new Mass(`${idPrefix}${i.toString()}`, new Float32Array([row, start + (i / nMasses) * length]), i === 0 || i === nMasses - 1, i === pickup ? outputGain : 0, 1, pitch));
    }
    const springs = [];
    for (let i = 0; i < nMasses - 1; i++) {
        springs.push(new Spring(masses[i], masses[i + 1], stiffness));
    }
    return springs;
};
/**
 * A single string with both ends fixed
 *
 * @param fundamentalHz frequency of the lowest mode
 */
const buildString = (nMasses = 128, fundamentalHz = 39) => {
    return new SpringMesh(stringSprings(nMasses, 0.5, 0, 1, '', fundamentalHz), kOverMForFrequency(fundamentalHz, chainEigenvalue(nMasses - 2)), 62);
};
/** Scales, as semitones above the tonic */
const SCALES = {
    major: [0, 2, 4, 5, 7, 9, 11],
    naturalMinor: [0, 2, 3, 5, 7, 8, 10],
    majorPentatonic: [0, 2, 4, 7, 9],
    minorPentatonic: [0, 3, 5, 7, 10],
};
const midiToHz = (note) => 440 * Math.pow(2, ((note - 69) / 12));
/**
 * Each harp string has enough masses for partials up to roughly this
 * frequency, so low strings get many masses and high strings only a few.
 *
 * Each string's k/m is then set to tune it exactly.  Around 7800Hz at a
 * 22050Hz sample rate this gives a k/m of ~0.5 for every string, which keeps
 * the low partials of each string within a few cents of true harmonics, while
 * leaving the tension slider room to raise the pitch by a few semitones before
 * the stability limit.
 */
const HARP_PARTIAL_CEILING_HZ = 7800;
/**
 * A harp: `nStrings` strings tuned in equal temperament to successive notes of
 * `scale`, starting from `lowestNote` (a MIDI note number, which is also the
 * scale's tonic).
 *
 * The default is a large lever harp: 36 strings tuned to C major, from C2 to
 * C7.  (A concert pedal harp is 47 strings, C1 to G7.)
 *
 * Strings are laid out horizontally, lowest at the bottom, getting shorter as
 * they get higher, like a harp lying on its side.  The drawn length is only
 * visual; pitch is set by each string's mass count and stiffness.
 */
const buildHarp = (nStrings = 36, lowestNote = 36, scale = SCALES.major) => {
    const notes = [];
    for (let i = 0; i < nStrings; i++) {
        const octave = Math.floor(i / scale.length);
        notes.push(lowestNote + 12 * octave + scale[i % scale.length]);
    }
    const top = 0.05;
    const height = 0.9;
    const springs = [];
    notes.forEach((note, i) => {
        const hz = midiToHz(note);
        const nFree = Math.max(1, Math.floor(HARP_PARTIAL_CEILING_HZ / hz));
        const stiffness = kOverMForFrequency(hz, chainEigenvalue(nFree));
        // 0 for the lowest string, 1 for the highest.  Evenly spaced by
        // string, not by pitch, since a scale's steps are uneven (whole and
        // half steps).
        const position = nStrings > 1 ? i / (nStrings - 1) : 0;
        springs.push(...stringSprings(nFree + 2, top + height * (1 - position), 0.05, 0.9 - 0.7 * position, `string${i}_`, hz, stiffness));
    });
    // Each string's stiffness already holds its own k/m.  A pluck's pickup
    // output is about the same on every string, so no per-string gain.
    return new SpringMesh(springs, 1, 30);
};
/**
 * An autoharp's chord bars, in order: each mutes every string whose pitch
 * class (semitones above C) isn't in its chord.  `string.ts` lists the same
 * chords, by name, for its buttons.
 */
const AUTOHARP_CHORDS = [
    [0, 4, 7],
    [5, 9, 0],
    [7, 11, 2],
    [7, 11, 2, 5],
    [9, 0, 4],
    [2, 5, 9],
    [4, 7, 11],
    [2, 6, 9, 0], // D7
];
/**
 * Where each chord bar crosses the strings, as a horizontal position in the
 * drawing: bars are straight, so on shorter strings they're a larger
 * fraction of the way along
 */
const AUTOHARP_FIRST_BAR = 0.17;
const AUTOHARP_BAR_SPACING = 0.014;
/**
 * Width of a felt pad, in the drawing's horizontal units: a little wider than
 * a real one (about 1.7cm, on a 50cm string), so it spans at least two masses
 * on the lower strings
 */
const FELT_WIDTH = 0.03;
/**
 * An autoharp: `nStrings` strings tuned chromatically from `lowestNote` (a
 * MIDI note number), with a felt under each chord bar (see `AUTOHARP_CHORDS`)
 * on every string not in its chord.
 *
 * The default is three octaves, F2 to F5.  (A 21-chord autoharp spans F2 to
 * C6, but leaves out a few low notes.)
 *
 * Laid out like the harp, but with the strings' left ends aligned, like the
 * end of an autoharp where its strings are anchored, with the chord bars
 * crossing them a fixed distance from there (from about 1/7 of the way along
 * the longest string to 1/2 along the shortest).  Output is picked up near
 * the right ends, away from the felts.
 */
const buildAutoharp = (nStrings = 37, lowestNote = 41) => {
    const top = 0.05;
    const height = 0.9;
    const start = 0.05;
    const springs = [];
    const felts = [];
    let pad = 0;
    for (let i = 0; i < nStrings; i++) {
        const note = lowestNote + i;
        const hz = midiToHz(note);
        const nFree = Math.max(1, Math.floor(HARP_PARTIAL_CEILING_HZ / hz));
        const nMasses = nFree + 2;
        const stiffness = kOverMForFrequency(hz, chainEigenvalue(nFree));
        // 0 for the lowest string, 1 for the highest
        const position = nStrings > 1 ? i / (nStrings - 1) : 0;
        const length = 0.9 - 0.45 * position;
        const string = stringSprings(nMasses, top + height * (1 - position), start, length, `string${i}_`, hz, stiffness, 1, 1 - PICKUP_POSITION);
        springs.push(...string);
        const pitchClass = note % 12;
        AUTOHARP_CHORDS.forEach((chord, bar) => {
            if (chord.indexOf(pitchClass) !== -1) {
                return;
            }
            // The free masses under the felt, each damped fully: on the lower
            // strings, where masses are close together, a felt spans
            // several, so it also damps partials with a node at its center
            const x = AUTOHARP_FIRST_BAR + bar * AUTOHARP_BAR_SPACING;
            const toMass = (at) => ((at - start) / length) * nMasses;
            const clampFree = (m) => Math.min(nMasses - 2, Math.max(1, m));
            let first = clampFree(Math.ceil(toMass(x - FELT_WIDTH / 2)));
            let last = clampFree(Math.floor(toMass(x + FELT_WIDTH / 2)));
            if (last <= first) {
                // Fewer than two masses under the felt (on the higher
                // strings): share it between the two either side, by
                // distance, so it doesn't sit exactly on one mass (and so on
                // a node of some partial, which it then can't damp)
                const at = toMass(x);
                first = clampFree(Math.floor(at));
                last = clampFree(first + 1);
                const frac = at - Math.floor(at);
                felts.push({ mass: string[first].m1, bar, share: 1 - frac, pad, x });
                if (last !== first) {
                    felts.push({ mass: string[last].m1, bar, share: frac, pad, x });
                }
                pad += 1;
                return;
            }
            for (let m = first; m <= last; m++) {
                felts.push({ mass: string[m].m1, bar, share: 1, pad, x });
            }
            pad += 1;
        });
    }
    return new SpringMesh(springs, 1, 30, 1, DC_BLOCKER_HZ, felts);
};
/**
 * A lap steel guitar in C6 tuning (C3 E3 G3 A3 C4 E4, lowest first; see
 * `string.ts`'s `LAP_STEEL_STRINGS`), played with a slide (see "Slide"
 * above).
 *
 * Laid out like the harp, lowest string at the bottom, but with every string
 * the same length, nut at the left and bridge at the right, as on a real
 * one: the slide lies straight across them.  Each string has as many masses
 * as the harp's would at its pitch.  Output is picked up near the bridge.
 */
const buildLapSteel = (notes = [48, 52, 55, 57, 60, 64]) => {
    const top = 0.2;
    const height = 0.6;
    const start = 0.05;
    const length = 0.9;
    const springs = [];
    const slideStrings = [];
    notes.forEach((note, i) => {
        const hz = midiToHz(note);
        const nFree = Math.max(1, Math.floor(HARP_PARTIAL_CEILING_HZ / hz));
        const stiffness = kOverMForFrequency(hz, chainEigenvalue(nFree));
        const position = notes.length > 1 ? i / (notes.length - 1) : 0;
        const string = stringSprings(nFree + 2, top + height * (1 - position), start, length, `string${i}_`, hz, stiffness, 1, 1 - PICKUP_POSITION);
        springs.push(...string);
        slideStrings.push({
            masses: [...string.map(({ m1 }) => m1), string[string.length - 1].m2],
            stiffness,
        });
    });
    return new SpringMesh(springs, 1, 30, 1, DC_BLOCKER_HZ, [], slideStrings);
};
class Physical extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this.mesh = null;
        this.finger = new Finger();
        this.samplesComputed = 0;
        this.excitation = 'pluck';
        /** Autoharp settings, kept here so they carry over to a new mesh */
        this.chord = -1;
        this.feltStrength = DEFAULT_FELT_STRENGTH;
        /** The lap steel's slide position, kept so it carries over too */
        this.slide = null;
        /**
         * Current slider values, kept here so they carry over when the model
         * type changes
         */
        this.parameters = {
            tension: REFERENCE_TENSION,
            mass: REFERENCE_MASS,
            damping: DEFAULT_DAMPING,
        };
        this.setMesh(buildString());
        this.port.onmessage = (event) => {
            var _a;
            if (event.data.type === 'finger') {
                this.finger.update(event.data);
            }
            else if (event.data.type === 'slide') {
                this.slide = event.data.position;
                this.mesh.setSlide(this.slide);
            }
            else if (event.data.type === 'pluck-string') {
                this.mesh.pluckString(event.data.string);
            }
            else if (event.data.type === 'excitation') {
                this.excitation = event.data.value;
            }
            else if (event.data.type === 'chord') {
                this.chord = (_a = event.data.value) !== null && _a !== void 0 ? _a : -1;
                this.mesh.setChord(this.chord);
            }
            else if (event.data.type === 'felt-strength') {
                this.feltStrength = event.data.value;
                this.mesh.setFeltStrength(this.feltStrength);
            }
            else if (event.data.type === 'adjust-parameter') {
                const { name, value } = event.data;
                if (name === 'mass' ||
                    name === 'tension' ||
                    name === 'damping') {
                    this.parameters[name] = value;
                    this.mesh.setParameters(this.parameters);
                }
            }
            else if (event.data.type === 'model-type') {
                const { value } = event.data;
                if (value === 'plate') {
                    this.setMesh(buildPlate());
                }
                else if (value === 'string') {
                    this.setMesh(buildString());
                }
                else if (value === 'random') {
                    this.setMesh(buildRandom());
                }
                else if (value === 'harp') {
                    this.setMesh(buildHarp());
                }
                else if (value === 'gong') {
                    this.setMesh(buildGong());
                }
                else if (value === 'autoharp') {
                    this.setMesh(buildAutoharp());
                }
                else if (value === 'lapsteel') {
                    this.setMesh(buildLapSteel());
                }
                else {
                    throw new Error('Unsupported model type');
                }
            }
        };
    }
    setMesh(mesh) {
        mesh.setParameters(this.parameters);
        mesh.setFeltStrength(this.feltStrength);
        mesh.setChord(this.chord);
        mesh.settleFelts();
        mesh.setSlide(this.slide);
        this.mesh = mesh;
        // Draw the new mesh right away, even if audio hasn't started yet
        this.port.postMessage(this.mesh.toMeshInfo());
    }
    process(inputs, outputs, parameters) {
        const left = outputs[0][0];
        this.mesh.render(left, this.finger, this.excitation);
        this.samplesComputed += left.length;
        if (this.samplesComputed % 1024 === 0) {
            this.port.postMessage(this.mesh.toMeshInfo());
        }
        return true;
    }
}
registerProcessor('physical-string-sim', Physical);
//# sourceMappingURL=physical.js.map