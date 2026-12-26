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
const chainEigenvalue = (nFree: number, mode: number = 1): number =>
    4 * Math.sin((mode * Math.PI) / (2 * (nFree + 1))) ** 2;

/** The k/m that makes a mode with eigenvalue `lambda` sound at `hz` */
const kOverMForFrequency = (hz: number, lambda: number): number => {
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
    constructor(
        public readonly id: string,
        public readonly position: Float32Array,
        public readonly fixed: boolean = false,
        public readonly outputGain: number = 1,
        public readonly weight: number = 1,
        public readonly bowPitch: number = 100
    ) {}
}

/**
 * Description of a single spring, used only while building a mesh.
 */
class Spring {
    /**
     * @param stiffness multiplier on the mesh's k/m for this spring alone
     */
    constructor(
        public readonly m1: Mass,
        public readonly m2: Mass,
        public readonly stiffness: number = 1
    ) {}
}

interface SimulationParameters {
    tension: number;
    mass: number;
    damping: number;
}

/**
 * How fingers excite the mesh: by pushing and plucking its springs, or by
 * bowing the nearest mass (see `SpringMesh.bow`)
 */
type Excitation = 'pluck' | 'bow';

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
 * Felt muting
 * -----------
 * An autoharp's chord bars lie across its strings; under each bar is a felt
 * pad on every string that isn't in the bar's chord (and a notch over those
 * that are).  Pressing a bar presses its felts onto their strings.
 *
 * A felt is simulated as a dashpot on the masses it rests on: while engaged,
 * it removes a share of their velocity each sample.  Damping at
 * one point treats a string's partials differently, as real felt does: those
 * with a node near the felt are barely damped, so a muted string dies with a
 * brief, thin "chunk" rather than vanishing.
 *
 * A soft felt absorbs a wave passing it; a hard one reflects it, pinning the
 * string, which then rings on either side of the felt as two shorter strings.
 * Absorption peaks in between, where the felt's damping is comparable to
 * the string's impedance (`SpringMesh.impedance`, for the string on both sides
 * of a mass).  Felts here span two or three masses, and measured over a strum,
 * muted strings die fastest with about `FELT_IMPEDANCE_MATCH` of that
 * impedance at each mass; a felt's `strength` is relative to that, so 1 is
 * the most effective, below it the felt is softer, and above it harder.
 *
 * The damping is applied implicitly (dividing each new velocity by
 * 1 + damping before it moves the mass), which is stable for any strength.
 */
interface FeltSpec {
    /** A mass the felt rests on */
    mass: Mass;
    /** Index of the chord bar the felt is under */
    bar: number;
    /**
     * This mass's share of the felt's damping, when a felt rests on more
     * than one mass
     */
    share: number;
    /**
     * Which felt pad this mass is under: masses under the same pad share a
     * number, and are drawn as one pad
     */
    pad: number;
    /** Where the pad is, horizontally: where its bar crosses the string */
    x: number;
}

/**
 * Damping, relative to the impedance of the string at each mass under a felt,
 * at which muted strings die fastest
 */
const FELT_IMPEDANCE_MATCH = 0.35;

const DEFAULT_FELT_STRENGTH = 1;

/** Time constant for a felt's pressing onto, or lifting off, its string */
const FELT_ENGAGE_SECONDS = 0.004;

/**
 * Slide (lap steel)
 * -----------------
 * A lap steel's slide is a steel bar held lightly on the strings.  It stops
 * each string where it touches, so only the stretch between the slide and
 * the bridge rings, and its pitch glides as the slide moves.
 *
 * The slide is simulated as a constraint, not a force: after each sample,
 * the string's displacement and velocity at the slide (interpolated
 * between the two masses either side of it) are projected to zero, changing
 * those two masses as little as possible (see `SpringMesh.stopAtSlide`).
 * That's stable wherever the slide is, and loses no energy; and because the
 * point needn't be a mass, the pitch glides smoothly rather than in steps.
 *
 * Players mute the strings behind the slide with a trailing finger.  Here
 * they're held still: otherwise, through the two masses either side of the
 * slide, the stretch behind it would pull the note out of tune wherever one
 * of its partials came near.
 *
 * A chain of masses isn't quite a continuous string, and stopping it between
 * masses isn't quite a shorter one, so each string is stopped where it
 * sounds the pitch a real string would with the slide where it's drawn (see
 * `SpringMesh.slidePin`).  That's within a fraction of a mass of the drawn
 * slide, and keeps the strings in tune with each other all the way up the
 * neck.
 */
interface SlideString {
    /** The string's masses, from the nut (fixed) to the bridge (fixed) */
    masses: readonly Mass[];
    /** The string's k/m multiplier */
    stiffness: number;
}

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
const slideEigenvalues = (nSprings: number): Float64Array => {
    const nPoints =
        Math.min(nSprings - 1, Math.ceil(nSprings * SLIDE_MAX) + 2) *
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
        let di: number;
        let dj: number;
        if (i === 0) {
            // i is the nut, which can't move: j alone is held (or, exactly at
            // the nut, nothing is)
            di = 0;
            dj = a > 0 ? 0 : 1;
        } else {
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
        const below = (x: number): number => {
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
            } else {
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
    /** Each segment's contact state: `ARMED`, `SLIPPED` or `COLLIDING` */
    public readonly state: Uint8Array;

    /** Segments close enough to the finger to test during the current block */
    public readonly candidates: Int32Array;
    public nCandidates = 0;

    /** The finger's press count when `state` was last reset */
    public pressCount = -1;

    /** The mass being bowed, or -1 */
    public bowed = -1;

    constructor(nSegments: number) {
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
    public active = false;

    /** Current position */
    public p0 = 0;
    public p1 = 0;

    /** Movement per sample */
    public v0 = 0;
    public v1 = 0;

    /** Radius, as a fraction of the drawing's height */
    public radius = 0.01;

    /** The drawing's width / height, for measuring distances on screen */
    public aspectRatio = 1;

    /** Incremented on each new press, so meshes can reset contact state */
    public pressCount = 0;

    /** Smoothed on-screen speed, in drawing heights per sample */
    public speed = 0;
    private readonly speedSmoothing =
        1 - Math.exp(-1 / (BOW_SPEED_SMOOTHING_SECONDS * sampleRate));

    /** Samples left until the finger reaches its latest reported position */
    private remaining = 0;

    public update({
        active,
        position,
        radius,
        aspectRatio,
    }: FingerEvent) {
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

        const steps = Math.max(
            1,
            Math.round(FINGER_SMOOTHING_SECONDS * sampleRate)
        );
        this.v0 = (position[0] - this.p0) / steps;
        this.v1 = (position[1] - this.p1) / steps;
        this.remaining = steps;
    }

    /** Advance one sample */
    public step() {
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
    public movingSamples(n: number): number {
        return Math.min(n, this.remaining);
    }

    private stop() {
        this.v0 = 0;
        this.v1 = 0;
        this.remaining = 0;
    }
}

class SpringMesh {
    /** Every mass attached to at least one spring, in display order */
    public readonly masses: Mass[];

    // Slider values
    private tension = REFERENCE_TENSION;
    private mass = REFERENCE_MASS;
    private damping = DEFAULT_DAMPING;

    /**
     * Largest k/m for which every mode of this mesh is stable (with each
     * spring's own stiffness multiplier applied on top)
     */
    public readonly maxKOverM: number;

    /** k/m actually used by the simulation */
    private kOverM: number;

    // Rest position of each mass
    private readonly restX: Float64Array;
    private readonly restY: Float64Array;

    /** 1 / each mass's weight */
    private readonly inverseWeight: Float64Array;

    // Displacement, velocity and accumulated force (per unit weight, until
    // it's scaled by `inverseWeight` when integrating) of each mass.
    // Entries for fixed masses are never written, so their displacement stays
    // at zero.
    private readonly ux: Float64Array;
    private readonly uy: Float64Array;
    private readonly vx: Float64Array;
    private readonly vy: Float64Array;
    private readonly ax: Float64Array;
    private readonly ay: Float64Array;

    /** Indices of masses that are free to move */
    private readonly freeIndices: Int32Array;

    /** Springs connecting two free masses, as pairs of mass indices */
    private readonly springA: Int32Array;
    private readonly springB: Int32Array;

    /**
     * Springs connecting a free mass to a fixed one.  A fixed mass never
     * moves, so each of these simply pulls its free mass back toward its rest
     * position; we store only the free end.  Springs between two fixed masses
     * have no effect and are dropped.
     */
    private readonly groundIndices: Int32Array;

    // Each spring's stiffness multiplier, and its resulting k/m
    private readonly springStiffness: Float64Array;
    private readonly groundStiffness: Float64Array;
    private readonly springK: Float64Array;
    private readonly groundK: Float64Array;

    /**
     * Each mass's wave impedance when k/m is 1: the force needed to move it
     * at a given speed
     */
    private readonly impedance: Float64Array;

    /** Contribution of each mass's displacement to the output */
    private readonly outputGain: Float64Array;

    /** The mass most recently struck or touched by the finger */
    private struckIndex = -1;

    /**
     * Segments the finger can touch: every spring with at least one free
     * mass, as pairs of mass indices (the second may be a fixed mass)
     */
    private readonly segmentA: Int32Array;
    private readonly segmentB: Int32Array;

    /** Each segment's share of the contact stiffness */
    private readonly segmentContactScale: Float64Array;

    /** The finger's contact state */
    private readonly contact: FingerContact;

    // Felts (see "Felt muting" above): the mass each rests on, its chord bar,
    // its damping per unit strength (the mass's impedance per unit weight,
    // at the current k/m), and how firmly it's pressed (0 to 1) now and
    // where that's heading
    private readonly feltMass: Int32Array;
    private readonly feltBar: Int32Array;
    private readonly feltShare: Float64Array;
    private readonly feltImpedance: Float64Array;
    private readonly feltEngagement: Float64Array;
    private readonly feltTarget: Float64Array;
    /** Felt pads, for drawing, and the pad each felt mass is under */
    private readonly feltInfo: FeltInfo[];
    private readonly feltPad: Int32Array;
    /** Total share of each pad's masses, for averaging their positions */
    private readonly padShares: Float64Array;
    /** Total felt damping on each mass, and the resulting velocity gain */
    private readonly feltDamping: Float64Array;
    private readonly velocityGain: Float64Array;
    private feltStrength = DEFAULT_FELT_STRENGTH;
    /** The pressed chord bar, or -1 */
    private chord = -1;
    private readonly feltSmoothing =
        1 - Math.exp(-1 / (FELT_ENGAGE_SECONDS * sampleRate));

    // The slide (see "Slide" above): each string's masses, nut to bridge, and
    // its k/m multiplier
    private readonly slideMasses: Int32Array[];
    private readonly slideStiffness: Float64Array;
    /**
     * For each string, the eigenvalue of its fundamental, per unit k/m,
     * stopped at each point from the nut to the slide's highest position, in
     * steps of 1 / SLIDE_TABLE_STEPS of a mass
     */
    private readonly slideTable: Float64Array[];
    /** Where the slide is drawn, and where it can go; null without one */
    private readonly slideInfo: SlideInfo | null = null;
    private slideOn = false;
    /** Where the slide is, and where it's heading, along the strings (0 to 1) */
    private slideAlong = 0;
    private slideTarget = 0;
    private readonly slideSmoothing =
        1 - Math.exp(-1 / (SLIDE_SMOOTHING_SECONDS * sampleRate));

    // High-pass (DC blocker) filter state and coefficient
    private dcPreviousInput = 0;
    private dcPreviousOutput = 0;
    private readonly dcCoefficient: number;

    // Preallocated structures for reporting positions to the main thread
    private readonly displayPositions: Float32Array[];
    private readonly massInfo: MassInfo[];
    private readonly springInfo: SpringInfo[];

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
    constructor(
        springs: Spring[],
        private readonly baseKOverM: number,
        private readonly outputScale: number = 1,
        private readonly lossScale: number = 1,
        highPassHz: number = DC_BLOCKER_HZ,
        felts: readonly FeltSpec[] = [],
        slideStrings: readonly SlideString[] = []
    ) {
        this.dcCoefficient = Math.exp((-2 * Math.PI * highPassHz) / sampleRate);

        const indexOf = new Map<Mass, number>();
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

        const free: number[] = [];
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

        const springA: number[] = [];
        const springB: number[] = [];
        const springStiffness: number[] = [];
        const ground: number[] = [];
        const groundStiffness: number[] = [];
        for (const { m1, m2, stiffness } of springs) {
            const i = indexOf.get(m1);
            const j = indexOf.get(m2);
            if (!m1.fixed && !m2.fixed) {
                springA.push(i);
                springB.push(j);
                springStiffness.push(stiffness);
            } else if (!m1.fixed) {
                ground.push(i);
                groundStiffness.push(stiffness);
            } else if (!m2.fixed) {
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
        const segmentA: number[] = [];
        const segmentB: number[] = [];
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
        this.segmentContactScale = Float64Array.from(
            segmentA.map((i, s) => {
                const j = segmentB[s];
                const busiest = Math.max(
                    this.masses[i].fixed ? 1 : segmentsAtMass[i],
                    this.masses[j].fixed ? 1 : segmentsAtMass[j]
                );
                // Scaled by the lighter mass's weight, so light masses aren't
                // accelerated beyond the contact stiffness budget
                const lightest = Math.min(
                    this.masses[i].fixed ? Infinity : this.masses[i].weight,
                    this.masses[j].fixed ? Infinity : this.masses[j].weight
                );
                return lightest / busiest;
            })
        );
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
            maxEigenvalue = Math.max(
                maxEigenvalue,
                (diagonal[i] + offDiagonal[i]) * this.inverseWeight[i]
            );
        }
        this.impedance = diagonal.map((k, i) =>
            Math.sqrt(2 * k * this.masses[i].weight)
        );

        // Leave room in the budget for the finger's contact stiffness
        this.maxKOverM =
            maxEigenvalue > 0
                ? (STABILITY_LIMIT - CONTACT_STIFFNESS) / maxEigenvalue
                : Number.POSITIVE_INFINITY;
        this.updateStiffness();

        this.displayPositions = this.masses.map(
            (m) => new Float32Array(m.position)
        );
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

        this.slideMasses = slideStrings.map(({ masses }) =>
            Int32Array.from(masses, (m) => indexOf.get(m))
        );
        this.slideStiffness = Float64Array.from(
            slideStrings,
            ({ stiffness }) => stiffness
        );
        this.slideTable = slideStrings.map(({ masses }) =>
            slideEigenvalues(masses.length - 1)
        );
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
    public setSlide(position: number | null) {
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
    private slidePin(s: number, along: number): number {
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
            } else {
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
    private stopAtSlide() {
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
    public pluckString(s: number) {
        const string = this.slideMasses[s];
        if (!string) {
            return;
        }
        const nSprings = string.length - 1;
        const pin = this.slideOn ? this.slidePin(s, this.slideAlong) : 0;
        const peak = Math.max(
            nSprings * (1 - KEY_PLUCK_POSITION),
            (pin + nSprings) / 2
        );
        const { ux, masses } = this;
        for (let m = Math.ceil(pin); m < nSprings; m++) {
            const i = string[m];
            if (masses[i].fixed || m <= pin) {
                continue;
            }
            const shape =
                m < peak ? (m - pin) / (peak - pin) : (nSprings - m) / (nSprings - peak);
            ux[i] += KEY_PLUCK_DEPTH * shape;
        }
        this.struckIndex = string[Math.round(peak)];
    }

    /**
     * Press chord bar `bar` (or none, if -1), pressing its felts onto their
     * strings and lifting any others
     */
    public setChord(bar: number) {
        this.chord = bar;
        for (let f = 0; f < this.feltBar.length; f++) {
            this.feltTarget[f] = this.feltBar[f] === bar ? 1 : 0;
        }
        for (const pad of this.feltInfo) {
            pad.pressed = pad.bar === bar;
        }
    }

    /** Settle every felt at its target, e.g. when the mesh is first used */
    public settleFelts() {
        this.feltEngagement.set(this.feltTarget);
    }

    /** Set felts' damping: 1 mutes fastest, below is softer and above harder */
    public setFeltStrength(strength: number) {
        this.feltStrength = strength;
        this.updateFelts();
    }

    /**
     * Each felt's damping per sample when fully pressed, from the impedance
     * of the mass under it per unit weight (2 * sqrt(k/m) for a mass between
     * two equal springs)
     */
    private updateFelts() {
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
    public toMeshInfo(): MeshInfo {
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
            struck:
                this.struckIndex >= 0
                    ? displayPositions[this.struckIndex]
                    : null,
            felts: this.feltInfo,
            chord: this.chord >= 0 ? this.chord : null,
            slide: this.slideInfo && {
                ...this.slideInfo,
                position: this.slideOn
                    ? this.slideInfo.nut +
                      this.slideAlong *
                          (this.slideInfo.bridge - this.slideInfo.nut)
                    : null,
            },
        };
    }

    public setParameters({ tension, mass, damping }: SimulationParameters) {
        this.tension = tension;
        this.mass = mass;
        this.damping = damping;
        this.updateStiffness();
    }

    /**
     * Scale the mesh's base k/m by the tension and mass sliders (relative to
     * their defaults), capped below the stability limit
     */
    private updateStiffness() {
        const requested =
            this.baseKOverM *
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
    private findCandidates(
        finger: Finger,
        contact: FingerContact,
        nSamples: number
    ) {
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

            if (
                !(
                    Math.max(a0, b0) >= min0 &&
                    Math.min(a0, b0) <= max0 &&
                    Math.max(a1, b1) >= min1 &&
                    Math.min(a1, b1) <= max1
                )
            ) {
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
    private findBowed(finger: Finger): number {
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
    private bow(finger: Finger, i: number) {
        const speed = Math.min(finger.speed, MAX_BOW_SPEED / sampleRate);
        const bowVelocity = speed * BOW_DISPLACEMENT * this.masses[i].bowPitch;
        if (bowVelocity <= 0) {
            return;
        }

        const weight = this.masses[i].weight;
        const sticking =
            BOW_PRESSURE *
            this.impedance[i] *
            Math.sqrt(this.kOverM) *
            bowVelocity;

        // The force that would make the mass move with the bow
        const slip = bowVelocity - this.vx[i] - this.ax[i] / weight;
        const needed = slip * weight;
        if (Math.abs(needed) <= sticking) {
            this.ax[i] += needed;
        } else {
            const friction =
                sticking *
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
    private touch(finger: Finger, contact: FingerContact) {
        const {
            restX,
            restY,
            ux,
            uy,
            vx,
            vy,
            ax,
            ay,
            segmentA,
            segmentB,
            segmentContactScale,
        } = this;
        const contactState = contact.state;
        const candidates = contact.candidates;
        const nCandidates = contact.nCandidates;

        const ratio = finger.aspectRatio;
        const radius = finger.radius;
        const radiusSquared = radius * radius;
        const depthSquared = PLUCK_DEPTH * PLUCK_DEPTH;
        const collisionSlipDepthSquared =
            COLLISION_SLIP_DEPTH * COLLISION_SLIP_DEPTH;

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
            if (
                ux[i] * ux[i] + si * si > slipDepthSquared ||
                ux[j] * ux[j] + sj * sj > slipDepthSquared
            ) {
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
            const approach =
                (wi * vx[i] + wj * vx[j] - fv0) * n0 +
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
    public render(
        output: Float32Array,
        finger: Finger,
        excitation: Excitation = 'pluck'
    ) {
        const {
            restX,
            restY,
            ux,
            uy,
            vx,
            vy,
            ax,
            ay,
            springA,
            springB,
            springK,
            groundIndices,
            groundK,
            freeIndices,
            inverseWeight,
            outputGain,
            outputScale,
            dcCoefficient,
            feltMass,
            feltImpedance,
            feltEngagement,
            feltTarget,
            feltSmoothing,
            feltDamping,
            velocityGain,
        } = this;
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
            } else {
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
                } else if (contact.bowed >= 0) {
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
                    const e =
                        feltEngagement[f] +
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
            const highPassed =
                sample - dcPreviousInput + dcCoefficient * dcPreviousOutput;
            dcPreviousInput = sample;
            dcPreviousOutput = highPassed;

            output[t] = Math.tanh(outputScale * highPassed);
        }

        this.dcPreviousInput = flushToZero(dcPreviousInput);
        this.dcPreviousOutput = flushToZero(dcPreviousOutput);
        this.flushDecayedState(finger);
    }

    /** Set state that has decayed to almost nothing to zero (see FLUSH_TO_ZERO) */
    private flushDecayedState(finger: Finger) {
        const { freeIndices, ux, uy, vx, vy, feltEngagement, feltTarget } =
            this;
        for (let q = 0; q < freeIndices.length; q++) {
            const i = freeIndices[q];
            ux[i] = flushToZero(ux[i]);
            uy[i] = flushToZero(uy[i]);
            vx[i] = flushToZero(vx[i]);
            vy[i] = flushToZero(vy[i]);
        }
        for (let f = 0; f < feltEngagement.length; f++) {
            if (
                Math.abs(feltTarget[f] - feltEngagement[f]) < FLUSH_TO_ZERO
            ) {
                feltEngagement[f] = feltTarget[f];
            }
        }
        finger.speed = flushToZero(finger.speed);
    }
}

const flushToZero = (x: number): number =>
    x > -FLUSH_TO_ZERO && x < FLUSH_TO_ZERO ? 0 : x;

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
const buildRandom = (nMasses: number = 512): SpringMesh => {
    const masses: Mass[] = [];
    for (let i = 0; i < nMasses; i++) {
        const position = new Float32Array([
            0.1 + Math.random() * 0.8,
            0.1 + Math.random() * 0.8,
        ]);
        masses.push(
            new Mass(i.toString(), position, Math.random() > 0.9, 1, 1, 1000)
        );
    }

    const springs: Spring[] = [];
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
const buildPlate = (
    width: number = 24,
    fundamentalHz: number = 156
): SpringMesh => {
    const isBoundary = (index: number) => index === 0 || index === width - 1;

    const masses: Mass[][] = [];
    for (let i = 0; i < width; i++) {
        const row: Mass[] = [];
        for (let j = 0; j < width; j++) {
            row.push(
                new Mass(
                    `${i}_${j}`,
                    new Float32Array([i / width, j / width]),
                    isBoundary(i) || isBoundary(j),
                    1,
                    1,
                    4 * fundamentalHz
                )
            );
        }
        masses.push(row);
    }

    // Connect each mass to its right and lower neighbors (no diagonals),
    // which creates each bi-directional connection exactly once
    const springs: Spring[] = [];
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
    return new SpringMesh(
        springs,
        kOverMForFrequency(fundamentalHz, lowestEigenvalue),
        0.18
    );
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
const buildGong = (
    nRings: number = 16,
    baseKOverM: number = 0.17
): SpringMesh => {
    const RIM_RADIUS = 0.46;
    const HUB_THICKNESS = 0.8;
    const IRREGULARITY = 0.2;
    const HIGH_PASS_HZ = 800;

    /** Repeatable noise in [-1, 1), so the gong sounds the same every time */
    let seed = 1;
    const noise = (): number => {
        seed = (seed * 16807) % 2147483647;
        return (2 * seed) / 2147483647 - 1;
    };

    // Distances are in units of the spacing between rings
    const spokesAt = (ring: number): number =>
        ring < 2 ? 8 : ring < 4 ? 16 : ring < 8 ? 32 : 64;

    const hub = new Mass('hub', new Float32Array([0.5, 0.5]), true);
    const springs: Spring[] = [];
    let inner: Mass[] = [hub];

    for (let ring = 1; ring <= nRings; ring++) {
        const nSpokes = spokesAt(ring);
        const arc = (2 * Math.PI * ring) / nSpokes;
        // The rim's masses stand for only half a ring
        const depth = ring === nRings ? 0.5 : 1;
        const thickness = 1 + HUB_THICKNESS * (1 - ring / nRings);
        const radius = (RIM_RADIUS * ring) / nRings;

        const masses: Mass[] = [];
        for (let i = 0; i < nSpokes; i++) {
            const angle = (2 * Math.PI * i) / nSpokes;
            masses.push(
                new Mass(
                    `${ring}_${i}`,
                    new Float32Array([
                        0.5 + radius * Math.sin(angle),
                        0.5 + radius * Math.cos(angle),
                    ]),
                    false,
                    // An arbitrary point on the rim, off the spokes that
                    // reach the hub
                    ring === nRings && i === 5 ? 1 : 0,
                    arc * depth * thickness * (1 + IRREGULARITY * noise()),
                    250
                )
            );
        }

        // Around the ring
        masses.forEach((m, i) => {
            springs.push(new Spring(m, masses[(i + 1) % nSpokes], depth / arc));
        });

        // Spokes, from each mass of the ring inside this one (or the hub)
        const nInward = ring === 1 ? nSpokes : inner.length;
        const width = (2 * Math.PI * (ring - 0.5)) / nInward;
        for (let i = 0; i < nInward; i++) {
            springs.push(
                new Spring(
                    inner[i % inner.length],
                    masses[(i * nSpokes) / nInward],
                    width
                )
            );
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
const stringSprings = (
    nMasses: number,
    row: number,
    start: number,
    length: number,
    idPrefix: string,
    pitch: number,
    stiffness: number = 1,
    outputGain: number = 1,
    pickupPosition: number = PICKUP_POSITION
): Spring[] => {
    // The free mass nearest the pickup position
    const pickup = Math.min(
        nMasses - 2,
        Math.max(1, Math.round(pickupPosition * (nMasses - 1)))
    );

    const masses: Mass[] = [];
    for (let i = 0; i < nMasses; i++) {
        masses.push(
            new Mass(
                `${idPrefix}${i.toString()}`,
                new Float32Array([row, start + (i / nMasses) * length]),
                i === 0 || i === nMasses - 1,
                i === pickup ? outputGain : 0,
                1,
                pitch
            )
        );
    }

    const springs: Spring[] = [];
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
const buildString = (
    nMasses: number = 128,
    fundamentalHz: number = 39
): SpringMesh => {
    return new SpringMesh(
        stringSprings(nMasses, 0.5, 0, 1, '', fundamentalHz),
        kOverMForFrequency(fundamentalHz, chainEigenvalue(nMasses - 2)),
        62
    );
};

/** Scales, as semitones above the tonic */
const SCALES = {
    major: [0, 2, 4, 5, 7, 9, 11],
    naturalMinor: [0, 2, 3, 5, 7, 8, 10],
    majorPentatonic: [0, 2, 4, 7, 9],
    minorPentatonic: [0, 3, 5, 7, 10],
} as const;

const midiToHz = (note: number): number => 440 * 2 ** ((note - 69) / 12);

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
const buildHarp = (
    nStrings: number = 36,
    lowestNote: number = 36,
    scale: readonly number[] = SCALES.major
): SpringMesh => {
    const notes: number[] = [];
    for (let i = 0; i < nStrings; i++) {
        const octave = Math.floor(i / scale.length);
        notes.push(lowestNote + 12 * octave + scale[i % scale.length]);
    }

    const top = 0.05;
    const height = 0.9;

    const springs: Spring[] = [];
    notes.forEach((note, i) => {
        const hz = midiToHz(note);
        const nFree = Math.max(1, Math.floor(HARP_PARTIAL_CEILING_HZ / hz));
        const stiffness = kOverMForFrequency(hz, chainEigenvalue(nFree));

        // 0 for the lowest string, 1 for the highest.  Evenly spaced by
        // string, not by pitch, since a scale's steps are uneven (whole and
        // half steps).
        const position = nStrings > 1 ? i / (nStrings - 1) : 0;

        springs.push(
            ...stringSprings(
                nFree + 2,
                top + height * (1 - position),
                0.05,
                0.9 - 0.7 * position,
                `string${i}_`,
                hz,
                stiffness
            )
        );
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
const AUTOHARP_CHORDS: readonly (readonly number[])[] = [
    [0, 4, 7], // C
    [5, 9, 0], // F
    [7, 11, 2], // G
    [7, 11, 2, 5], // G7
    [9, 0, 4], // Am
    [2, 5, 9], // Dm
    [4, 7, 11], // Em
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
const buildAutoharp = (
    nStrings: number = 37,
    lowestNote: number = 41
): SpringMesh => {
    const top = 0.05;
    const height = 0.9;
    const start = 0.05;

    const springs: Spring[] = [];
    const felts: FeltSpec[] = [];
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

        const string = stringSprings(
            nMasses,
            top + height * (1 - position),
            start,
            length,
            `string${i}_`,
            hz,
            stiffness,
            1,
            1 - PICKUP_POSITION
        );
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
            const toMass = (at: number) => ((at - start) / length) * nMasses;
            const clampFree = (m: number) =>
                Math.min(nMasses - 2, Math.max(1, m));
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
const buildLapSteel = (
    notes: readonly number[] = [48, 52, 55, 57, 60, 64]
): SpringMesh => {
    const top = 0.2;
    const height = 0.6;
    const start = 0.05;
    const length = 0.9;

    const springs: Spring[] = [];
    const slideStrings: SlideString[] = [];
    notes.forEach((note, i) => {
        const hz = midiToHz(note);
        const nFree = Math.max(1, Math.floor(HARP_PARTIAL_CEILING_HZ / hz));
        const stiffness = kOverMForFrequency(hz, chainEigenvalue(nFree));
        const position = notes.length > 1 ? i / (notes.length - 1) : 0;
        const string = stringSprings(
            nFree + 2,
            top + height * (1 - position),
            start,
            length,
            `string${i}_`,
            hz,
            stiffness,
            1,
            1 - PICKUP_POSITION
        );
        springs.push(...string);
        slideStrings.push({
            masses: [...string.map(({ m1 }) => m1), string[string.length - 1].m2],
            stiffness,
        });
    });

    return new SpringMesh(springs, 1, 30, 1, DC_BLOCKER_HZ, [], slideStrings);
};

interface AdjustParameterEvent {
    value: number;
    name: 'tension' | 'mass' | 'damping';
    type: 'adjust-parameter';
}

interface ChangeModelTypeEvent {
    value:
        | 'string'
        | 'plate'
        | 'random'
        | 'harp'
        | 'gong'
        | 'autoharp'
        | 'lapsteel';
    type: 'model-type';
}

/**
 * Rest a lap steel's slide on its strings, at `position` (horizontally, as a
 * fraction of the drawing's width), or lift it (null)
 */
interface SlideEvent {
    type: 'slide';
    position: number | null;
}

/** Pluck one of a lap steel's strings (0 is the lowest) */
interface PluckStringEvent {
    type: 'pluck-string';
    string: number;
}

/** Press an autoharp chord bar (an index into `AUTOHARP_CHORDS`), or none */
interface ChangeChordEvent {
    type: 'chord';
    value: number | null;
}

/** Felt damping: 1 mutes fastest, below is softer and above harder */
interface ChangeFeltStrengthEvent {
    type: 'felt-strength';
    value: number;
}

/**
 * The finger (the mouse or a touch, while pressed).  Sent on
 * press, on each move while pressed, and with `active: false` on release.
 */
interface FingerEvent {
    type: 'finger';
    active: boolean;
    /** [vertical, horizontal], as fractions of the drawing's height and width */
    position: [number, number];
    /** As a fraction of the drawing's height */
    radius: number;
    /** The drawing's width / height */
    aspectRatio: number;
}

interface ChangeExcitationEvent {
    type: 'excitation';
    value: Excitation;
}

type CommunicationEvent =
    | ChangeExcitationEvent
    | ChangeChordEvent
    | ChangeFeltStrengthEvent
    | AdjustParameterEvent
    | ChangeModelTypeEvent
    | SlideEvent
    | PluckStringEvent
    | FingerEvent;

interface MassInfo {
    position: Float32Array;
}

interface SpringInfo {
    m1: Float32Array;
    m2: Float32Array;
}

interface FeltInfo {
    /** Where the felt pad is: on its bar, at its string's current height */
    position: Float32Array;
    /** Index of its chord bar */
    bar: number;
    pressed: boolean;
}

/** A lap steel's slide and neck, for drawing */
interface SlideInfo {
    /** Where the slide is, horizontally, or null if it's lifted */
    position: number | null;
    /** Where the strings' nut and bridge are, horizontally */
    nut: number;
    bridge: number;
    /** The highest and lowest strings' heights */
    top: number;
    bottom: number;
}

interface MeshInfo {
    masses: MassInfo[];
    springs: SpringInfo[];
    struck: Float32Array | null;
    felts: FeltInfo[];
    /** The pressed chord bar, if any */
    chord: number | null;
    /** A lap steel's slide (null for other models) */
    slide: SlideInfo | null;
}

class Physical extends AudioWorkletProcessor {
    private mesh: SpringMesh = null;
    private readonly finger = new Finger();
    private samplesComputed = 0;
    private excitation: Excitation = 'pluck';

    /** Autoharp settings, kept here so they carry over to a new mesh */
    private chord = -1;
    private feltStrength = DEFAULT_FELT_STRENGTH;
    /** The lap steel's slide position, kept so it carries over too */
    private slide: number | null = null;

    /**
     * Current slider values, kept here so they carry over when the model
     * type changes
     */
    private readonly parameters: SimulationParameters = {
        tension: REFERENCE_TENSION,
        mass: REFERENCE_MASS,
        damping: DEFAULT_DAMPING,
    };

    constructor(options: AudioWorkletNodeOptions) {
        super();

        this.setMesh(buildString());

        this.port.onmessage = (event: MessageEvent<CommunicationEvent>) => {
            if (event.data.type === 'finger') {
                this.finger.update(event.data);
            } else if (event.data.type === 'slide') {
                this.slide = event.data.position;
                this.mesh.setSlide(this.slide);
            } else if (event.data.type === 'pluck-string') {
                this.mesh.pluckString(event.data.string);
            } else if (event.data.type === 'excitation') {
                this.excitation = event.data.value;
            } else if (event.data.type === 'chord') {
                this.chord = event.data.value ?? -1;
                this.mesh.setChord(this.chord);
            } else if (event.data.type === 'felt-strength') {
                this.feltStrength = event.data.value;
                this.mesh.setFeltStrength(this.feltStrength);
            } else if (event.data.type === 'adjust-parameter') {
                const { name, value } = event.data;

                if (
                    name === 'mass' ||
                    name === 'tension' ||
                    name === 'damping'
                ) {
                    this.parameters[name] = value;
                    this.mesh.setParameters(this.parameters);
                }
            } else if (event.data.type === 'model-type') {
                const { value } = event.data;
                if (value === 'plate') {
                    this.setMesh(buildPlate());
                } else if (value === 'string') {
                    this.setMesh(buildString());
                } else if (value === 'random') {
                    this.setMesh(buildRandom());
                } else if (value === 'harp') {
                    this.setMesh(buildHarp());
                } else if (value === 'gong') {
                    this.setMesh(buildGong());
                } else if (value === 'autoharp') {
                    this.setMesh(buildAutoharp());
                } else if (value === 'lapsteel') {
                    this.setMesh(buildLapSteel());
                } else {
                    throw new Error('Unsupported model type');
                }
            }
        };
    }

    private setMesh(mesh: SpringMesh) {
        mesh.setParameters(this.parameters);
        mesh.setFeltStrength(this.feltStrength);
        mesh.setChord(this.chord);
        mesh.settleFelts();
        mesh.setSlide(this.slide);
        this.mesh = mesh;
        // Draw the new mesh right away, even if audio hasn't started yet
        this.port.postMessage(this.mesh.toMeshInfo());
    }

    process(
        inputs: Float32Array[][],
        outputs: Float32Array[][],
        parameters: Record<string, Float32Array>
    ): boolean {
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
