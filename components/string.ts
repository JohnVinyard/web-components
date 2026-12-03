interface ForceInjectionEvent {
    force: Float32Array;
    location: Float32Array;
    type: 'force-injection';
}

interface AdjustParameterEvent {
    value: number;
    name: 'tension' | 'mass' | 'damping' | 'model-type';
    type: 'adjust-parameter';
}

type ModelType = 'string' | 'plate' | 'random' | 'harp';

interface ChangeModelTypeEvent {
    value: ModelType;
    type: 'model-type';
}

interface MassInfo {
    position: Float32Array;
}

interface SpringInfo {
    m1: Float32Array;
    m2: Float32Array;
}

interface MeshInfo {
    masses: MassInfo[];
    springs: SpringInfo[];
    struck: Float32Array | null;
}

const pointsEqual = (p1: Float32Array, p2: Float32Array): boolean => {
    return p1[0] == p2[0] && p1[1] == p2[1];
};

/**
 * The chosen model is kept in the URL's query string (e.g.
 * `string.html?model=harp`), so it survives reloads and can be linked to.
 * The default model is left out of the URL.
 */
const MODEL_TYPES: readonly ModelType[] = ['string', 'plate', 'random', 'harp'];
const DEFAULT_MODEL: ModelType = 'string';
const MODEL_QUERY_PARAM = 'model';

const isModelType = (value: string | null): value is ModelType =>
    MODEL_TYPES.indexOf(value as ModelType) !== -1;

/** The model named in the current URL, or the default */
const modelFromUrl = (): ModelType => {
    const value = new URL(window.location.href).searchParams.get(
        MODEL_QUERY_PARAM
    );
    return isModelType(value) ? value : DEFAULT_MODEL;
};

/** The current URL, changed to name `model` (keeping any other parameters) */
const urlForModel = (model: ModelType): string => {
    const url = new URL(window.location.href);
    if (model === DEFAULT_MODEL) {
        url.searchParams.delete(MODEL_QUERY_PARAM);
    } else {
        url.searchParams.set(MODEL_QUERY_PARAM, model);
    }
    return url.toString();
};

const distance = (a: Float32Array, b: Float32Array): number => {
    let distance = 0;
    for (let i = 0; i < a.length; i++) {
        distance += (a[i] - b[i]) ** 2;
    }
    return Math.sqrt(distance);
};

/** Radius of a drawn mass, as a fraction of the drawing's height */
const MASS_RADIUS = 0.004;

/** Radius of the cursor's mass, as a fraction of the drawing's height */
const CURSOR_RADIUS = 0.006;

/**
 * Width of a spring's line, in screen pixels.  Lines use
 * `vector-effect="non-scaling-stroke"`, so the stretched viewBox doesn't make
 * horizontal lines thicker than vertical ones.
 */
const SPRING_STROKE_PX = 1;

/**
 * The drawing's viewBox ("0 0 1 1") is stretched non-uniformly
 * (`preserveAspectRatio="none"`) to fill its box, which would turn circles
 * into ellipses matching the box's width:height ratio.  This scales x by the
 * inverse of that ratio, pivoted on the shape's own position, to cancel the
 * stretching without moving the shape.
 */
const compensateForAspectRatio = (
    x: number,
    y: number,
    widthToHeightRatio: number
): string =>
    `translate(${x} ${y}) scale(${1 / widthToHeightRatio} 1) translate(${-x} ${-y})`;

export class PhysicalStringSimulation extends HTMLElement {
    private initialized: boolean = false;
    private widthToHeightRatio: number = 1;
    private resizeObserver: ResizeObserver | null = null;
    private onKeyDown: ((event: KeyboardEvent) => void) | null = null;
    private onPopState: (() => void) | null = null;
    private node: AudioWorkletNode | null = null;
    private mostRecentlyStruck: Float32Array | null;
    private isUsingAccelerometer: boolean = false;
    private massPosition: Float32Array = new Float32Array(2);

    private mass: number = 1;
    private meshInfo: MeshInfo | null = null;

    constructor() {
        super();

        this.massPosition = new Float32Array([0, 0]);
    }

    private render() {
        let shadow: ShadowRoot | null = this.shadowRoot;

        if (!shadow) {
            shadow = this.attachShadow({ mode: 'open' });
        }

        shadow.innerHTML = `
        <style>
            body {
                overflow: hidden;
            }

            #stage {
                position: relative;
            }

            #click-area {
                width: 100%;
                height: 50vh;
                cursor: pointer;
                background-color: #e6bfdb;
                position: relative;
                background: rgb(217,193,217);
                background: linear-gradient(0deg, rgba(217,193,217,1) 0%, rgba(233,219,233,1) 75%);
            }

            #click-area svg {
                display: block;
            }

            #fullscreen-toggle {
                position: absolute;
                top: 8px;
                right: 8px;
                z-index: 1;
                padding: 4px 10px;
                font-size: 1em;
                cursor: pointer;
                border: 1px solid #888;
                border-radius: 4px;
                background: rgba(255, 255, 255, 0.7);
                color: #222;
            }

            /* Expanded: the drawing fills the window and the controls hide */
            :host(.expanded) #stage {
                position: fixed;
                inset: 0;
                z-index: 1000;
            }

            :host(.expanded) #click-area {
                height: 100%;
            }

            :host(.expanded) #controls {
                display: none;
            }

            #intro {
                position: absolute;
                top: 50%;
                left: 50%;
                transform: translate(-50%, -50%);
            }
            
            label {
                color: #eee;
            }

            .control {
                margin-top: 15px;
                margin-left: 15vw;
                margin-right: 15vw;
                width: 60vw;
                font-size: 2em;
            }
            .control input, .control select {
                width: 100%;
            }

            select {
                font-size: 1.2em;
                padding: 5px;
            }
        </style>
        <div id="stage">
            <div id="click-area">
                <div id="intro">
                    <h5>Click to Start</h5>
                </div>
            </div>
            <button id="fullscreen-toggle" type="button">Full screen</button>
        </div>
        <div id="controls">
        <div class="control">
            <label for="model-type">Model Type</label>
            <select name="model-type" id="model-type" disabled>
                <option value="string" selected>String</option>
                <option value="plate">Plate</option>
                <option value="random">Random</option>
                <option value="harp">Harp</option>
            </select>
        </div>
        <div class="control">
            <label for="tension-slider">Tension</label>
            <input 
                type="range" 
                name="tension-slider" 
                id="tension-slider" 
                value="0.5"
                min="0.01"
                max="5"
                step="0.001"
            />
        </div>
        <div class="control">
            <label for="mass-slider">Mass</label>
            <input 
                type="range" 
                name="mass-slider" 
                id="mass-slider" 
                value="10"
                min="2"
                max="100"
                step="1"
            />
        </div>
        <div class="control">
            <label for="damping-slider">Resonance</label>
            <input 
                type="range" 
                name="damping-slider" 
                id="damping-slider" 
                value="0.9998"
                min="0.998"
                max="0.9999"
                step="0.0001"
            />
        </div>
        <div class="control">
            <label for="use-accelerometer">Use Accelerometer</label>
            <input 
                type="checkbox"
                id="use-accelerometer" 
                name="use-accelerometer"
            />
        </div>
        </div>
        `;

        const clickArea = shadow.getElementById(
            'click-area'
        ) as HTMLButtonElement;

        // Track the drawing's aspect ratio, so masses can be drawn as circles
        this.resizeObserver?.disconnect();
        this.resizeObserver = new ResizeObserver(() => {
            const rect = clickArea.getBoundingClientRect();
            if (rect.height > 0) {
                this.widthToHeightRatio = rect.width / rect.height;
            }
        });
        this.resizeObserver.observe(clickArea);

        const fullscreenToggle = shadow.getElementById(
            'fullscreen-toggle'
        ) as HTMLButtonElement;

        const setExpanded = (expanded: boolean) => {
            this.classList.toggle('expanded', expanded);
            fullscreenToggle.textContent = expanded
                ? 'Exit full screen'
                : 'Full screen';
        };

        fullscreenToggle.addEventListener('click', () => {
            setExpanded(!this.classList.contains('expanded'));
        });

        if (this.onKeyDown) {
            window.removeEventListener('keydown', this.onKeyDown);
        }
        this.onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setExpanded(false);
            }
        };
        window.addEventListener('keydown', this.onKeyDown);

        const collisionCheck = (
            xPos: number,
            yPos: number,
            frc: Float32Array | null = null
        ) => {
            if (this.meshInfo !== null) {
                const { masses } = this.meshInfo;
                let dist = Number.MAX_SAFE_INTEGER;

                for (const mass of masses) {
                    const d = distance(mass.position, this.massPosition);
                    if (d < dist) {
                        dist = d;
                    }
                }

                if (dist < 0.02) {
                    injectForce(xPos, yPos, 1, frc);
                }
            }
        };

        const initialize = async () => {
            if (this.initialized) {
                return;
            }

            modelTypeSelect.disabled = false;

            const context = new AudioContext({
                sampleRate: 22050,
                latencyHint: 'interactive',
            });

            try {
                await context.audioWorklet.addModule(
                    'build/components/physical.js'
                );
            } catch (err) {
                console.log(`Failed to add module due to ${err}`);
                alert(`Failed to load module due to ${err}`);
            }
            const physicalStringSim = new AudioWorkletNode(
                context,
                'physical-string-sim'
            );
            this.node = physicalStringSim;
            physicalStringSim.connect(context.destination);

            this.node.port.onmessage = (event: MessageEvent<MeshInfo>) => {
                const { masses, springs, struck } = event.data;

                this.meshInfo = event.data;

                this.mostRecentlyStruck = struck;

                const ratio = this.widthToHeightRatio;

                const elements = masses.map((m) => {
                    const x = m.position[1];
                    const y = m.position[0];
                    const fill =
                        struck && pointsEqual(struck, m.position)
                            ? 'black'
                            : '#55aa44';
                    return `<circle
                            cx="${x}"
                            cy="${y}"
                            r="${MASS_RADIUS}"
                            fill="${fill}"
                            transform="${compensateForAspectRatio(x, y, ratio)}"
                            ></circle>`;
                });

                const lines = springs.map(
                    (s) => `
                        <line 
                            x1="${s.m1[1]}" 
                            x2="${s.m2[1]}" 

                            y1="${s.m1[0]}"
                            y2="${s.m2[0]}" 
                            stroke="#55aa44"
                            stroke-width="${SPRING_STROKE_PX}"
                            vector-effect="non-scaling-stroke"
                            ></line>
                        `
                );

                const cursorX = this.massPosition[1];
                const cursorY = this.massPosition[0];

                clickArea.innerHTML = `
                    <svg
                        viewBox="0 0 1 1"
                        width="100%"
                        height="100%"
                        style="background-color:transparent; pointer-events: none;"
                        preserveAspectRatio="none"
                    >

                        ${elements.join('')}
                        ${lines.join('')}
                        <circle
                            id="mass"
                            cx="${cursorX}"
                            cy="${cursorY}"
                            r="${CURSOR_RADIUS}"
                            transform="${compensateForAspectRatio(cursorX, cursorY, ratio)}"
                        />
                    </svg>
                `;
            };

            // The worklet starts with the default model; switch to the one
            // chosen (e.g. via the URL) before audio started
            const model = modelTypeSelect.value as ModelType;
            if (model !== DEFAULT_MODEL) {
                sendModel(model);
            }

            collisionCheck(this.massPosition[0], this.massPosition[1]);

            this.initialized = true;
        };

        const tensionSlider = shadow.getElementById(
            'tension-slider'
        ) as HTMLInputElement;
        tensionSlider.addEventListener('input', (event: Event) => {
            const target = event.target as HTMLInputElement;
            const newValue = parseFloat(target.value);
            if (this.node?.port) {
                const message: AdjustParameterEvent = {
                    value: newValue,
                    name: 'tension',
                    type: 'adjust-parameter',
                };
                this.node.port.postMessage(message);
            }
        });

        const massSlider = shadow.getElementById(
            'mass-slider'
        ) as HTMLInputElement;
        massSlider.addEventListener('input', (event: Event) => {
            const target = event.target as HTMLInputElement;
            const newValue = parseFloat(target.value);
            if (this.node?.port) {
                const message: AdjustParameterEvent = {
                    value: newValue,
                    name: 'mass',
                    type: 'adjust-parameter',
                };
                this.node.port.postMessage(message);
            }
        });

        const dampingSlider = shadow.getElementById(
            'damping-slider'
        ) as HTMLInputElement;
        dampingSlider.addEventListener('input', (event: Event) => {
            const target = event.target as HTMLInputElement;
            const newValue = parseFloat(target.value);
            if (this.node?.port) {
                const message: AdjustParameterEvent = {
                    value: newValue,
                    name: 'damping',
                    type: 'adjust-parameter',
                };
                this.node.port.postMessage(message);
            }
        });

        const modelTypeSelect = shadow.getElementById(
            'model-type'
        ) as HTMLInputElement;

        const sendModel = (model: ModelType) => {
            if (this.node?.port) {
                const message: ChangeModelTypeEvent = {
                    type: 'model-type',
                    value: model,
                };
                // The worklet keeps the current slider values when the model
                // changes (each model sets its own pitch), so the sliders stay
                // where they are
                this.node.port.postMessage(message);
            }
        };

        modelTypeSelect.addEventListener('change', (event: Event) => {
            const target = event.target as HTMLSelectElement;
            const model = target.value as ModelType;
            sendModel(model);

            if (modelFromUrl() !== model) {
                window.history.pushState({ model }, '', urlForModel(model));
            }
        });

        // Show the model named in the URL.  The audio (and so the model
        // itself) only starts on the first click; initialize() sends it then.
        modelTypeSelect.value = modelFromUrl();
        if (window.location.href !== urlForModel(modelFromUrl())) {
            // e.g. an unrecognized model; fall back to the default's URL
            window.history.replaceState(
                { model: modelFromUrl() },
                '',
                urlForModel(modelFromUrl())
            );
        }

        // Back/forward buttons
        if (this.onPopState) {
            window.removeEventListener('popstate', this.onPopState);
        }
        this.onPopState = () => {
            const model = modelFromUrl();
            modelTypeSelect.value = model;
            sendModel(model);
        };
        window.addEventListener('popstate', this.onPopState);

        const injectForce = (
            xPos: number,
            yPos: number,
            magnitude: number = 1,
            frce: Float32Array | null = null
        ) => {
            const currentModel = (modelTypeSelect as HTMLInputElement)
                .value as ModelType;

            let f: Float32Array =
                currentModel === 'plate' ||
                currentModel === 'random' ||
                currentModel === 'harp'
                    ? new Float32Array([
                          Math.random() * 0.5 * magnitude,
                          Math.random() * 0.5 * magnitude,
                      ])
                    : new Float32Array([
                          0.1 + Math.random() * 0.5 * magnitude,
                          0 * magnitude,
                      ]);
            if (frce) {
                f = frce;
            }

            const force: ForceInjectionEvent = {
                location:
                    currentModel === 'plate' ||
                    currentModel === 'random' ||
                    currentModel === 'harp'
                        ? new Float32Array([xPos, yPos])
                        : new Float32Array([0, yPos]),
                force: f,
                type: 'force-injection',
            };

            if (this.node?.port) {
                this.node.port.postMessage(force);
            }
        };

        clickArea.addEventListener('click', async (event: MouseEvent) => {
            await initialize();
            const rect = clickArea.getBoundingClientRect();
            const yPos = (event.clientX - rect.left) / rect.width;
            const xPos = (event.clientY - rect.top) / rect.height;
            injectForce(xPos, yPos);
        });

        clickArea.addEventListener('mousemove', async (event: MouseEvent) => {
            // await initialize();
            const rect = clickArea.getBoundingClientRect();

            const yPos = (event.clientX - rect.left) / rect.width;
            const xPos = (event.clientY - rect.top) / rect.height;

            

            this.massPosition[0] = xPos;
            this.massPosition[1] = yPos;


            // TODO: This a quick/cheap proxy for calculating force, which
            // _should_ be based on acceleration
            const xDelta = (event.movementX - rect.left) / rect.width;
            const yDelta = (event.movementY - rect.top) / rect.height;
            const force: Float32Array = new Float32Array([
                yDelta * this.mass,
                xDelta * this.mass,
            ]);

            collisionCheck(xPos, yPos, force);

            // if (this.meshInfo !== null) {
            //     const { masses } = this.meshInfo;
            //     let dist = Number.MAX_SAFE_INTEGER;

            //     for (const mass of masses) {
            //         const d = distance(mass.position, this.massPosition);
            //         if (d < dist) {
            //             dist = d;
            //         }
            //     }

            //     if (dist < 0.003) {
            //         injectForce(xPos, yPos);
            //     }
            // }

            // const mass = this.shadowRoot.getElementById('mass');
            // mass.setAttribute('cx', xPos.toString());
            // mass.setAttribute('cy', yPos.toString());
        });

        const useAcc = () => {
            if (DeviceMotionEvent) {
                window.addEventListener(
                    'devicemotion',
                    (event) => {
                        if (!this.isUsingAccelerometer) {
                            return;
                        }

                        const threshold: number = 4;

                        const xAcc = Math.abs(event.acceleration.x);
                        const yAcc = Math.abs(event.acceleration.y);
                        const zAcc = Math.abs(event.acceleration.z);

                        const thresholdExceeded: boolean =
                            xAcc > threshold ||
                            yAcc > threshold ||
                            zAcc > threshold;

                        if (
                            thresholdExceeded &&
                            this.isUsingAccelerometer &&
                            this.mostRecentlyStruck
                        ) {
                            const magnitude = Math.max(xAcc, yAcc, zAcc) / 4;

                            injectForce(
                                this.mostRecentlyStruck[0],
                                this.mostRecentlyStruck[1],
                                magnitude
                            );
                        }
                    },
                    true
                );
            } else {
                console.log('Device motion not supported');
                alert('device motion not supported');
            }
        };

        const useAccelerometerCheckbox = shadow.getElementById(
            'use-accelerometer'
        ) as HTMLInputElement;
        useAccelerometerCheckbox.addEventListener('change', (event) => {
            // @ts-ignore
            this.isUsingAccelerometer = event.target.checked;
            console.log('USING', this.isUsingAccelerometer);
        });

        useAcc();
    }

    public connectedCallback() {
        this.render();
    }

    public static get observedAttributes(): (keyof PhysicalStringSimulation)[] {
        return [];
    }

    public attributeChangedCallback(
        property: string,
        oldValue: string,
        newValue: string
    ) {
        if (newValue === oldValue) {
            return;
        }
        this[property] = newValue;
        this.render();
    }
}

window.customElements.define('physical-string-sim', PhysicalStringSimulation);
