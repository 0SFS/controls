/**
 * Standalone conventional earth-relative vertical-acceleration pitch controller for the F-35B.
 *
 * Pure functional fixed-step law: returns `{ state, useExternalCommand, elevatorCmdNorm,
 * ownsPitchTrim, telemetry }` without mutating prior state so a host can commit state only
 * on accepted physics steps.
 *
 * Sign conventions (verified in JSBSim WASM):
 * - Effective pitch axis `elevatorAxis` in [-1, +1]:
 *   - In default `"vertical-accel"` mode: negative = pull (positive upward net vertical
 *     acceleration), 0 = exact 0 g net vertical acceleration, positive = push (negative
 *     downward net vertical acceleration).
 *   - In `"g-command"` prototype mode: negative = pull (> +1 g body-normal), 0 = exact +1 g,
 *     positive = push (< +1 g).
 * - Measured CG normal load factor `nzCg` (`accelerations/Nz`): positive up (+1 g level).
 * - Pilot-seat load factor `pilotG` (`-accelerations/n-pilot-z-norm`): positive up, display only.
 * - Angle of attack `alphaRad` (`aero/alpha-rad`): positive nose above relative wind.
 * - Body pitch rate `pitchRateRadS` (`velocities/q-rad_sec`): positive nose up.
 * - Elevator command/position `elevatorCmdNorm`/`elevatorPosNorm` in [-1, +1]:
 *   negative = trailing edge up (nose-up pitching moment), positive = trailing edge down.
 *
 * Flight-handling semantics:
 * - Default conventional mode (`"vertical-accel"`): center requests exact `0 g` earth-relative
 *   net vertical acceleration (matching `~+1 g` normal in level wings and `~+2 g` normal in a
 *   coordinated 60° level turn). Pitch alone does not capture vertical speed, flight path,
 *   altitude, or bank.
 * - Inner controller enforces measured body-normal G and AoA envelopes (`[minNegativeG,
 *   maxPositiveG]` intersected with `[alphaMinRad, alphaMaxRad]`).
 * - Banking/attitude compensation is explicitly bounded; near-zero or reversed vertical
 *   authority (`cos(phi) * cos(theta)` approaching 0 or <= 0, e.g. knife-edge near 90° bank,
 *   vertical pitch, or inverted) blends smoothly into an explicit body-normal fallback with
 *   anti-windup so division near zero, elevator reversal, or trim windup never occur.
 * - This controller is the sole owner of longitudinal trim while active (`ownsPitchTrim: true`);
 *   generic `stepPitchAutoTrim` must stand down during active ownership.
 * - Bypasses cleanly for Legacy mode, Manual mode, STOVL conversion, autopilot ownership,
 *   weight-on-wheels ground contact, or non-finite inputs, with bumpless handoff on entry.
 */

export type F35BPitchMode = "vertical-accel" | "g-command" | "legacy";

export type F35BVerticalAuthorityMode =
  | "earth-vertical"
  | "blended-fallback"
  | "body-normal-fallback";

export type F35BPitchOwner = "pilot" | "our-ap" | "ardupilot";

export type F35BPitchInactiveReason =
  | "none"
  | "legacy-mode"
  | "manual-mode"
  | "stovl"
  | "autopilot"
  | "on-ground"
  | "invalid-input";

export interface F35BPitchControllerConfig {
  /** Structural positive normal load-factor limit at full pull (-1 axis), g. */
  maxPositiveG: number;
  /** Structural negative normal load-factor limit at full push (+1 axis), g. */
  minNegativeG: number;
  /** Full-pull (-1 axis) earth-relative upward net vertical acceleration request, g. */
  maxPositiveVerticalG: number;
  /** Full-push (+1 axis) earth-relative downward net vertical acceleration request, g (< 0). */
  minNegativeVerticalG: number;
  /**
   * Minimum vertical authority `cos(phi) * cos(theta)` for full unattenuated earth-relative
   * vertical command and maximum bank-compensation divisor floor (0.35 -> ~69.5° level bank).
   */
  minFullVerticalAuthority: number;
  /**
   * Vertical authority `cos(phi) * cos(theta)` at or below which the controller uses full
   * bounded body-normal fallback with zero trim integration (0.15 -> ~81.4° level bank).
   */
  minFallbackVerticalAuthority: number;
  /** Explicit upper bound on neutral-stick bank/attitude compensation normal load, g. */
  maxNeutralBankCompG: number;
  /** Upper conventional angle-of-attack limit, rad. */
  alphaMaxRad: number;
  /** Lower conventional angle-of-attack limit, rad. */
  alphaMinRad: number;
  /** Reference wing area, ft² (F-35B metrics/Sw-sqft). */
  wingAreaFt2: number;
  /** Reference mean aerodynamic chord, ft (F-35B metrics/cbarw-ft). */
  chordFt: number;
  /** Nominal clean reference weight fallback when weightLbs is omitted, lbs. */
  nominalWeightLbs: number;
  /** Trailing-edge flap lift slope dCL/d(tef_rad). */
  flapLiftSlope: number;
  /** Maximum elevator surface deflection magnitude, rad (F-35B actuator ±0.79 rad). */
  elevatorMaxRad: number;
  /** Dynamic pressure below which G-loop authority is 0, psf. */
  qbarMinAuthorityPsf: number;
  /** Dynamic pressure at which G-loop authority reaches 1, psf. */
  qbarFullAuthorityPsf: number;
  /** Dynamic pressure floor for inverse-qbar gain scheduling and CL inversion, psf. */
  qbarScheduleFloorPsf: number;
  /** Maximum gain-schedule boost multiplier at low dynamic pressure. */
  maxLowQbarGainBoost: number;
  /** Reference dynamic pressure for inner-loop tuning, psf. */
  qbarRefPsf: number;
  /** Commanded-G first-order prefilter time constant, s (0 disables). */
  commandFilterSec: number;
  /** Measured CG Nz and non-normal vertical acceleration filter time constant, s (0 disables). */
  nzFilterSec: number;
  /** Outer Nz proportional correction gain (dimensionless multiple of dAlpha/dG). */
  kNzP: number;
  /** Outer Nz integral trim rate gain (1/s multiple of dAlpha/dG). */
  kNzI: number;
  /** Inner-loop AoA tracking error scale for cascaded anti-windup attenuation, rad. */
  trimTransientAlphaScaleRad: number;
  /** Clamp on internal AoA trim correction, rad. */
  maxTrimAlphaRad: number;
  /** Bleed rate of internal AoA trim when low-qbar authority is zero, 1/s. */
  lowQbarTrimBleedPerSec: number;
  /** Inner proportional AoA feedback gain at qbarRefPsf and subsonic reference Cmde, norm/rad. */
  kAlphaRef: number;
  /** Inner pitch-rate damping gain at qbarRefPsf and subsonic reference Cmde, norm/(rad/s). */
  kQRef: number;
  /** Elevator command-vs-position lag threshold to detect actuator rate saturation, norm. */
  rateSatThresholdNorm: number;
  /** Elevator command clamp magnitude, norm (<= 1). */
  outputLimitNorm: number;
  /** Maximum direct stick share mixed in at zero qbar authority for low-speed nose authority. */
  lowQbarDirectStickScale: number;
}

export const DEFAULT_F35B_PITCH_CONFIG: Readonly<F35BPitchControllerConfig> = Object.freeze({
  maxPositiveG: 7.0,
  minNegativeG: -3.0,
  maxPositiveVerticalG: 6.0,
  minNegativeVerticalG: -4.0,
  minFullVerticalAuthority: 0.35,
  minFallbackVerticalAuthority: 0.15,
  maxNeutralBankCompG: 3.5,
  alphaMaxRad: 24 * (Math.PI / 180),
  alphaMinRad: -10 * (Math.PI / 180),
  wingAreaFt2: 459.67,
  chordFt: 13.09,
  nominalWeightLbs: 37_000,
  flapLiftSlope: 0.66,
  elevatorMaxRad: 0.79,
  qbarMinAuthorityPsf: 15,
  qbarFullAuthorityPsf: 45,
  qbarScheduleFloorPsf: 65,
  maxLowQbarGainBoost: 3.5,
  qbarRefPsf: 305,
  commandFilterSec: 0.1,
  nzFilterSec: 0.045,
  kNzP: 0.28,
  kNzI: 1.45,
  trimTransientAlphaScaleRad: 3.0 * (Math.PI / 180),
  maxTrimAlphaRad: 10 * (Math.PI / 180),
  lowQbarTrimBleedPerSec: 1.0,
  kAlphaRef: 1.35,
  kQRef: 0.36,
  rateSatThresholdNorm: 0.06,
  outputLimitNorm: 1.0,
  lowQbarDirectStickScale: 0.55,
});

/**
 * Piecewise-linear monotonic core of F-35B `aero/coefficient/CLalpha`
 * (from F-35B-jsbsim.xml / F-35B-jsbsim-empirical.xml).
 */
const CL_ALPHA_BREAKPOINTS: readonly (readonly [alphaRad: number, cl: number])[] = [
  [-0.20, -1.280],
  [0.00, 0.078],
  [0.09, 0.581],
  [0.17, 1.013],
  [0.26, 1.279],
  [0.52, 1.800],
];

const CM_ALPHA = -0.3;
const CM_DE_REF = -0.665; // Mach ~0.45 reference
const GRAVITY_FPS2 = 9.80665 / 0.3048;

/**
 * Structural contract matching `@0sfs/g-forces/localAcceleration`'s
 * `LocalAccelerationReading` without coupling `@0sfs/controls` to `@0sfs/g-forces`.
 */
export interface F35BLocalAccelerationReading {
  readonly available: boolean;
  readonly sample: {
    readonly verticalG: number;
    readonly horizontalG: number;
    readonly specificForceFrdG?: readonly [forward: number, right: number, down: number];
    readonly localGravityG?: number;
    readonly attitudeRad?: readonly [roll: number, pitch: number, yaw: number];
  } | null;
}

export interface F35BPitchControllerState {
  /** Whether the controller was actively commanding the elevator on the previous accepted step. */
  active: boolean;
  /** Internal AoA trim state owned solely by this controller, rad. */
  trimAlphaRad: number;
  /** Filtered CG normal load factor, g (null until initialized). */
  filteredNz: number | null;
  /** Prefiltered target body-normal G, g (null until initialized). */
  filteredLimitedG: number | null;
  /** Filtered non-normal vertical acceleration contribution `b_z`, g (null until initialized). */
  filteredNonNormalVerticalG: number | null;
  /** Last normalized elevator command emitted, [-1, +1]. */
  lastElevatorCmdNorm: number;
  /** Monotonic accepted-step counter while active (0 after reset). */
  stepCount: number;
}

export interface F35BPitchStepInput {
  /** Fixed physics step size, s (> 0). */
  dtSec: number;
  /** Selected conventional pitch law mode (`"vertical-accel"` default, `"g-command"`, or `"legacy"`). */
  pitchMode: F35BPitchMode;
  /** Whether F-35B native FBW is enabled (`fcs/fbw-enabled > 0.5`). */
  fbwEnabled: boolean;
  /** Active pitch axis owner from control arbiter. */
  owner: F35BPitchOwner;
  /** Weight-on-wheels ground contact flag. */
  onGround: boolean;
  /** STOVL physical conversion position (`fcs/stovl-pos-norm`), [0, 1]. */
  stovlPosNorm: number;
  /** STOVL commanded conversion (`fcs/stovl-cmd-norm`), [0, 1]. */
  stovlCmdNorm: number;
  /**
   * Effective pitch axis after input shaping / deadzone, [-1, +1].
   * Negative = pull (nose up, positive vertical accel / > +1 g), 0 = neutral,
   * positive = push (nose down, negative vertical accel / < +1 g).
   */
  elevatorAxis: number;
  /** Optional axis deadzone applied if raw spring-centered axis is passed directly (default 0). */
  axisDeadzone?: number;
  /** Deadzone rescaling mode when `axisDeadzone > 0` (default `"scaled"`). */
  axisDeadzoneMode?: "scaled" | "cutoff";
  /** Measured CG normal load factor (`accelerations/Nz`, positive up), g. */
  nzCg: number;
  /** Optional measured pilot-seat normal load factor (`-accelerations/n-pilot-z-norm`, positive up), g. */
  pilotG?: number | null;
  /**
   * Accepted-step CG local-acceleration snapshot shared with the G-forces tab
   * display. Supplies measured vertical/horizontal acceleration plus synchronized
   * `[Nx, Ny, -Nz]`, `[rollRad, pitchRad, yawRad]`, and `localGravityG`.
   * Unavailable readings yield `null` measured vertical/horizontal telemetry and
   * trigger explicit body-normal fallback rather than pretending zero.
   */
  localAcceleration?: F35BLocalAccelerationReading | null;
  /** Optional explicit roll angle (rad, positive right wing down) when `localAcceleration` is omitted. */
  rollRad?: number | null;
  /** Optional explicit pitch angle (rad, positive nose up) when `localAcceleration` is omitted. */
  pitchRad?: number | null;
  /** Optional explicit CG forward specific force (`accelerations/Nx`, g) when `localAcceleration` is omitted. */
  nxG?: number | null;
  /** Optional explicit CG lateral specific force (`accelerations/Ny`, g) when `localAcceleration` is omitted. */
  nyG?: number | null;
  /** Optional explicit local gravity magnitude (g, >= 0) when `localAcceleration` is omitted. */
  localGravityG?: number | null;
  /** Optional external override for requested vertical acceleration telemetry (used only in non-vertical modes). */
  requestedVerticalG?: number | null;
  /** Optional external override for feasible vertical acceleration telemetry (used only in non-vertical modes). */
  feasibleVerticalG?: number | null;
  /** Optional fallback measured CG net vertical acceleration (positive up), g, when `localAcceleration` is omitted. */
  measuredVerticalG?: number | null;
  /** Optional fallback measured CG net horizontal acceleration magnitude, g, when `localAcceleration` is omitted. */
  measuredHorizontalG?: number | null;
  /** Measured angle of attack (`aero/alpha-rad`), rad. */
  alphaRad: number;
  /** Measured body pitch rate (`velocities/q-rad_sec`, positive nose up), rad/s. */
  pitchRateRadS: number;
  /** Dynamic pressure (`aero/qbar-psf`), psf. */
  qbarPsf: number;
  /** True airspeed (`velocities/vt-fps`), ft/s. */
  vtFps: number;
  /** Mach number (`velocities/mach`). */
  mach: number;
  /** Current aircraft total weight (`inertia/weight-lbs`), lbs. */
  weightLbs: number;
  /** Current trailing-edge flap position (`fcs/tef-pos-rad`), rad (optional, default 0). */
  flapRad?: number;
  /** Current physical elevator position (`fcs/elevator-pos-norm`), [-1, +1]. */
  elevatorPosNorm: number;
  /** Explicit reset request (scenario restart, relocation, discontinuity). */
  reset?: boolean;
}

export interface F35BPitchSaturationFlags {
  gLimited: boolean;
  alphaMinLimited: boolean;
  alphaMaxLimited: boolean;
  outputLimited: boolean;
  rateLimited: boolean;
  trimLimited: boolean;
  lowQbar: boolean;
  /** True when banking/attitude compensation was capped or vertical authority dropped below full. */
  bankCompLimited: boolean;
  /** True when vertical authority `cos(phi)*cos(theta)` is below full threshold or unavailable. */
  verticalAuthorityLimited: boolean;
  /** True when full body-normal fallback is active (near-zero/reversed authority or unavailable attitude). */
  verticalAuthorityFallback: boolean;
  /** True when `cos(phi)*cos(theta) <= 0` (inverted or past vertical). */
  verticalAuthorityReversed: boolean;
}

export interface F35BPitchTelemetry {
  pitchMode: F35BPitchMode;
  effectiveAxis: number;
  requestedG: number;
  limitedG: number;
  measuredG: number;
  pilotG: number | null;
  /** Requested earth-relative net vertical acceleration (positive up), g, or null when not applicable. */
  requestedVerticalG: number | null;
  /** Feasible earth-relative net vertical acceleration (positive up), g, or null when unavailable/not applicable. */
  feasibleVerticalG: number | null;
  /** Lower bound of feasible earth-relative vertical acceleration at current attitude/envelope, g, or null. */
  minFeasibleVerticalG: number | null;
  /** Upper bound of feasible earth-relative vertical acceleration at current attitude/envelope, g, or null. */
  maxFeasibleVerticalG: number | null;
  /** Measured CG earth-relative net vertical acceleration (positive up), g, or null when unavailable. */
  measuredVerticalG: number | null;
  /** Measured CG earth-relative net horizontal acceleration magnitude, g, or null when unavailable. */
  measuredHorizontalG: number | null;
  /** Vertical authority `cos(phi) * cos(theta)` of body-normal load, or null when attitude unavailable. */
  verticalAuthority: number | null;
  /** Smooth authority blend weight in `[0, 1]` (`1` = full earth-relative, `0` = body-normal fallback). */
  verticalAuthorityWeight: number;
  /** Active earth-relative vs fallback regime. */
  verticalAuthorityMode: F35BVerticalAuthorityMode;
  minFeasibleG: number;
  maxFeasibleG: number;
  feedforwardAlphaRad: number;
  targetAlphaRad: number;
  actualAlphaRad: number;
  trimAlphaRad: number;
  unclampedElevatorCmdNorm: number;
  elevatorCmdNorm: number;
  actualElevatorNorm: number;
  qbarAuthority: number;
  saturation: F35BPitchSaturationFlags;
  active: boolean;
  inactiveReason: F35BPitchInactiveReason;
  handoffOccurred: boolean;
}

export interface F35BPitchStepOutput {
  state: F35BPitchControllerState;
  /** True when the narrow XML adapter should route `fcs/pitch-external-cmd-norm` (`fcs/pitch-law-mode = 1`). */
  useExternalCommand: boolean;
  /** Bounded normalized elevator command for `fcs/pitch-external-cmd-norm`, [-1, +1]. */
  elevatorCmdNorm: number;
  /** True when this controller exclusively owns longitudinal trim (generic `stepPitchAutoTrim` must stand down). */
  ownsPitchTrim: boolean;
  telemetry: F35BPitchTelemetry;
}

export interface F35BVerticalToNormalInput {
  readonly effectiveAxis: number;
  readonly rollRad: number | null;
  readonly pitchRad: number | null;
  readonly nxG?: number | null;
  readonly nyG?: number | null;
  readonly localGravityG?: number | null;
  /** Optional pre-filtered non-normal vertical acceleration term `b_z` (g). */
  readonly nonNormalVerticalGOverride?: number | null;
}

export interface F35BVerticalToNormalConversion {
  readonly requestedVerticalG: number;
  readonly requestedNormalG: number;
  readonly earthNormalG: number | null;
  readonly fallbackNormalG: number;
  readonly verticalAuthority: number | null;
  readonly verticalAuthorityWeight: number;
  readonly verticalAuthorityMode: F35BVerticalAuthorityMode;
  readonly nonNormalVerticalG: number | null;
  readonly bankCompLimited: boolean;
  readonly verticalAuthorityLimited: boolean;
  readonly verticalAuthorityFallback: boolean;
  readonly verticalAuthorityReversed: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function cleanZero(value: number): number {
  return Object.is(value, -0) || value === 0 ? 0 : value;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

interface ResolvedLocalKinematics {
  readonly measuredVerticalG: number | null;
  readonly measuredHorizontalG: number | null;
  readonly rollRad: number | null;
  readonly pitchRad: number | null;
  readonly nxG: number;
  readonly nyG: number;
  readonly localGravityG: number;
  readonly nonNormalVerticalG: number | null;
  readonly verticalAuthority: number | null;
  readonly attitudeAvailable: boolean;
}

function resolveLocalKinematics(input: F35BPitchStepInput): ResolvedLocalKinematics {
  let measuredVerticalG: number | null = null;
  let measuredHorizontalG: number | null = null;
  let rollRad: number | null = null;
  let pitchRad: number | null = null;
  let nxG = 0;
  let nyG = 0;
  let localGravityG = 1;

  if (input.localAcceleration !== undefined) {
    const sample = input.localAcceleration?.available ? input.localAcceleration.sample : null;
    if (sample) {
      measuredVerticalG = isFiniteNumber(sample.verticalG) ? cleanZero(sample.verticalG) : null;
      measuredHorizontalG =
        isFiniteNumber(sample.horizontalG) && sample.horizontalG >= 0 ? cleanZero(sample.horizontalG) : null;
      const att = sample.attitudeRad;
      if (att && isFiniteNumber(att[0]) && isFiniteNumber(att[1])) {
        rollRad = att[0];
        pitchRad = att[1];
      } else if (isFiniteNumber(input.rollRad) && isFiniteNumber(input.pitchRad)) {
        rollRad = input.rollRad;
        pitchRad = input.pitchRad;
      }
      const frd = sample.specificForceFrdG;
      nxG = frd && isFiniteNumber(frd[0]) ? frd[0] : (isFiniteNumber(input.nxG) ? input.nxG : 0);
      nyG = frd && isFiniteNumber(frd[1]) ? frd[1] : (isFiniteNumber(input.nyG) ? input.nyG : 0);
      localGravityG =
        isFiniteNumber(sample.localGravityG) && sample.localGravityG >= 0
          ? sample.localGravityG
          : (isFiniteNumber(input.localGravityG) && input.localGravityG >= 0 ? input.localGravityG : 1);
    }
    // When localAcceleration was explicitly supplied as unavailable/null, do NOT
    // fabricate attitude or acceleration; let the controller enter explicit fallback.
  } else {
    measuredVerticalG = isFiniteNumber(input.measuredVerticalG) ? cleanZero(input.measuredVerticalG) : null;
    measuredHorizontalG =
      isFiniteNumber(input.measuredHorizontalG) && input.measuredHorizontalG >= 0
        ? cleanZero(input.measuredHorizontalG)
        : null;
    if (isFiniteNumber(input.rollRad) && isFiniteNumber(input.pitchRad)) {
      rollRad = input.rollRad;
      pitchRad = input.pitchRad;
      nxG = isFiniteNumber(input.nxG) ? input.nxG : 0;
      nyG = isFiniteNumber(input.nyG) ? input.nyG : 0;
      localGravityG =
        isFiniteNumber(input.localGravityG) && input.localGravityG >= 0 ? input.localGravityG : 1;
    }
  }

  const attitudeAvailable = rollRad !== null && pitchRad !== null;
  if (!attitudeAvailable) {
    return {
      measuredVerticalG,
      measuredHorizontalG,
      rollRad: null,
      pitchRad: null,
      nxG: 0,
      nyG: 0,
      localGravityG: 1,
      nonNormalVerticalG: null,
      verticalAuthority: null,
      attitudeAvailable: false,
    };
  }

  const cPhi = Math.cos(rollRad!);
  const sPhi = Math.sin(rollRad!);
  const cTheta = Math.cos(pitchRad!);
  const sTheta = Math.sin(pitchRad!);
  const rawAuth = cPhi * cTheta;
  const verticalAuthority = Math.abs(rawAuth) < 1e-12 ? 0 : cleanZero(rawAuth);
  // Exact local-Up projection of non-normal terms matching @0sfs/g-forces/localAcceleration:
  // verticalG = (cos(phi)*cos(theta)) * Nz + (sin(theta)*Nx - sin(phi)*cos(theta)*Ny - localGravityG).
  const nonNormalVerticalG = cleanZero(sTheta * nxG - sPhi * cTheta * nyG - localGravityG);

  return {
    measuredVerticalG,
    measuredHorizontalG,
    rollRad,
    pitchRad,
    nxG,
    nyG,
    localGravityG,
    nonNormalVerticalG,
    verticalAuthority,
    attitudeAvailable: true,
  };
}

/**
 * Applies a symmetric center deadzone to a normalized axis in [-1, +1],
 * guaranteeing exact `+0` inside the deadzone.
 */
export function applyAxisDeadzone(
  rawAxis: number,
  deadzone = 0,
  mode: "scaled" | "cutoff" = "scaled",
): number {
  if (!Number.isFinite(rawAxis)) return 0;
  const x = clamp(rawAxis, -1, 1);
  const dz = clamp(Number.isFinite(deadzone) ? deadzone : 0, 0, 0.95);
  const absX = Math.abs(x);
  if (absX <= dz || absX === 0) return 0;
  if (mode === "cutoff") return x;
  return Math.sign(x) * clamp((absX - dz) / (1 - dz), 0, 1);
}

/**
 * Maps an effective pitch axis in [-1, +1] to a signed body-normal load-factor request in g:
 * - `0` -> exact `+1` g
 * - `-1` (full pull) -> `maxPositiveG`
 * - `+1` (full push) -> `minNegativeG`
 */
export function mapPitchAxisToRequestedG(
  effectiveAxis: number,
  limits: Pick<F35BPitchControllerConfig, "maxPositiveG" | "minNegativeG"> = DEFAULT_F35B_PITCH_CONFIG,
): number {
  const axis = clamp(Number.isFinite(effectiveAxis) ? effectiveAxis : 0, -1, 1);
  if (axis === 0) return 1;
  if (axis < 0) {
    return 1 + (-axis) * (limits.maxPositiveG - 1);
  }
  return 1 - axis * (1 - limits.minNegativeG);
}

/**
 * Maps an effective pitch axis in [-1, +1] to a signed earth-relative net vertical
 * acceleration request in g (positive UP):
 * - `0` -> exact `+0` g (zero net vertical acceleration)
 * - `-1` (full pull) -> `+maxPositiveVerticalG` (default `+6.0 g`)
 * - `+1` (full push) -> `minNegativeVerticalG` (default `-4.0 g`)
 */
export function mapPitchAxisToRequestedVerticalG(
  effectiveAxis: number,
  limits: Pick<F35BPitchControllerConfig, "maxPositiveVerticalG" | "minNegativeVerticalG"> = DEFAULT_F35B_PITCH_CONFIG,
): number {
  const axis = clamp(Number.isFinite(effectiveAxis) ? effectiveAxis : 0, -1, 1);
  if (axis === 0) return 0;
  if (axis < 0) {
    return cleanZero((-axis) * limits.maxPositiveVerticalG);
  }
  return cleanZero(axis * limits.minNegativeVerticalG);
}

/**
 * Converts an earth-relative net vertical acceleration request (from `effectiveAxis`) into a
 * bounded body-normal load-factor target using attitude, local gravity, and longitudinal/lateral
 * specific force contributions, with bounded banking compensation and explicit C¹ smooth
 * fallback when vertical authority `cos(phi) * cos(theta)` is near zero, reversed, or unavailable.
 */
export function convertVerticalAccelToNormalTarget(
  input: F35BVerticalToNormalInput,
  config: F35BPitchControllerConfig = DEFAULT_F35B_PITCH_CONFIG,
): F35BVerticalToNormalConversion {
  const requestedVerticalG = mapPitchAxisToRequestedVerticalG(input.effectiveAxis, config);
  const fallbackNormalG = mapPitchAxisToRequestedG(input.effectiveAxis, config);

  if (!isFiniteNumber(input.rollRad) || !isFiniteNumber(input.pitchRad)) {
    return {
      requestedVerticalG,
      requestedNormalG: fallbackNormalG,
      earthNormalG: null,
      fallbackNormalG,
      verticalAuthority: null,
      verticalAuthorityWeight: 0,
      verticalAuthorityMode: "body-normal-fallback",
      nonNormalVerticalG: null,
      bankCompLimited: true,
      verticalAuthorityLimited: true,
      verticalAuthorityFallback: true,
      verticalAuthorityReversed: false,
    };
  }

  const cPhi = Math.cos(input.rollRad);
  const sPhi = Math.sin(input.rollRad);
  const cTheta = Math.cos(input.pitchRad);
  const sTheta = Math.sin(input.pitchRad);
  const rawAuth = cPhi * cTheta;
  const verticalAuthority = Math.abs(rawAuth) < 1e-12 ? 0 : cleanZero(rawAuth);

  const nxG = isFiniteNumber(input.nxG) ? input.nxG : 0;
  const nyG = isFiniteNumber(input.nyG) ? input.nyG : 0;
  const localGravityG = isFiniteNumber(input.localGravityG) && input.localGravityG >= 0 ? input.localGravityG : 1;
  const computedNonNormal = cleanZero(sTheta * nxG - sPhi * cTheta * nyG - localGravityG);
  const effectiveBz = isFiniteNumber(input.nonNormalVerticalGOverride)
    ? input.nonNormalVerticalGOverride
    : computedNonNormal;

  const fullThreshold = clamp(config.minFullVerticalAuthority, 0.1, 0.95);
  const fallbackThreshold = clamp(config.minFallbackVerticalAuthority, 0.0, fullThreshold - 1e-3);

  let verticalAuthorityWeight: number;
  let verticalAuthorityMode: F35BVerticalAuthorityMode;
  if (verticalAuthority >= fullThreshold) {
    verticalAuthorityWeight = 1;
    verticalAuthorityMode = "earth-vertical";
  } else if (verticalAuthority <= fallbackThreshold) {
    verticalAuthorityWeight = 0;
    verticalAuthorityMode = "body-normal-fallback";
  } else {
    const u = (verticalAuthority - fallbackThreshold) / (fullThreshold - fallbackThreshold);
    // C¹ smoothstep transition so crossing 70°–82° bank never introduces a step or jerk.
    verticalAuthorityWeight = u * u * (3 - 2 * u);
    verticalAuthorityMode = "blended-fallback";
  }

  const verticalAuthorityReversed = verticalAuthority <= 0;
  const verticalAuthorityFallback = verticalAuthorityWeight === 0;
  const verticalAuthorityLimited = verticalAuthorityWeight < 1;

  // Safe strictly-positive divisor guarantees zero division near 90° and bounds bank compensation.
  const safeDivisor = Math.max(verticalAuthority, fullThreshold);
  const neutralCompRaw = -effectiveBz / safeDivisor;
  const neutralCompClamped = clamp(neutralCompRaw, config.minNegativeG, config.maxNeutralBankCompG);
  const stickIncrement = requestedVerticalG / safeDivisor;
  const earthNormalG = cleanZero(neutralCompClamped + stickIncrement);

  const bankCompLimited =
    verticalAuthority < fullThreshold || Math.abs(neutralCompClamped - neutralCompRaw) > 1e-4;

  const requestedNormalG = cleanZero(
    verticalAuthorityWeight * earthNormalG + (1 - verticalAuthorityWeight) * fallbackNormalG,
  );

  return {
    requestedVerticalG,
    requestedNormalG,
    earthNormalG,
    fallbackNormalG,
    verticalAuthority,
    verticalAuthorityWeight,
    verticalAuthorityMode,
    nonNormalVerticalG: computedNonNormal,
    bankCompLimited,
    verticalAuthorityLimited,
    verticalAuthorityFallback,
    verticalAuthorityReversed,
  };
}

/** Evaluates the F-35B `CL(alpha)` curve on its conventional operating domain. */
export function computeF35BLiftCoefficient(alphaRad: number): number {
  const pts = CL_ALPHA_BREAKPOINTS;
  if (alphaRad <= pts[0]![0]) {
    const [a0, c0] = pts[0]!;
    const [a1, c1] = pts[1]!;
    const slope = (c1 - c0) / (a1 - a0);
    return c0 + (alphaRad - a0) * slope;
  }
  for (let i = 0; i < pts.length - 1; i++) {
    const [a0, c0] = pts[i]!;
    const [a1, c1] = pts[i + 1]!;
    if (alphaRad <= a1) {
      const t = (alphaRad - a0) / (a1 - a0);
      return c0 + t * (c1 - c0);
    }
  }
  return pts[pts.length - 1]![1];
}

/** Local lift-curve slope dCL/d(alpha) in rad⁻¹, bounded away from zero. */
export function computeF35BLiftSlope(alphaRad: number): number {
  const pts = CL_ALPHA_BREAKPOINTS;
  for (let i = 0; i < pts.length - 1; i++) {
    const [a0, c0] = pts[i]!;
    const [a1, c1] = pts[i + 1]!;
    if (alphaRad <= a1 || i === pts.length - 2) {
      return Math.max(1.5, (c1 - c0) / (a1 - a0));
    }
  }
  return 5.4;
}

/** Monotonic inverse of `computeF35BLiftCoefficient`, clamped to `[alphaMinRad, alphaMaxRad]`. */
export function invertF35BLiftCoefficient(
  targetCl: number,
  alphaMinRad = DEFAULT_F35B_PITCH_CONFIG.alphaMinRad,
  alphaMaxRad = DEFAULT_F35B_PITCH_CONFIG.alphaMaxRad,
): number {
  const pts = CL_ALPHA_BREAKPOINTS;
  if (targetCl <= pts[0]![1]) {
    const [a0, c0] = pts[0]!;
    const [a1, c1] = pts[1]!;
    const slope = (c1 - c0) / (a1 - a0);
    return clamp(a0 + (targetCl - c0) / slope, alphaMinRad, alphaMaxRad);
  }
  for (let i = 0; i < pts.length - 1; i++) {
    const [a0, c0] = pts[i]!;
    const [a1, c1] = pts[i + 1]!;
    if (targetCl <= c1) {
      const t = (targetCl - c0) / (c1 - c0);
      return clamp(a0 + t * (a1 - a0), alphaMinRad, alphaMaxRad);
    }
  }
  return alphaMaxRad;
}

/** F-35B elevator pitching moment derivative Cm_de(Mach) from F-35B-jsbsim.xml. */
export function computeF35BCmde(mach: number): number {
  const m = clamp(Number.isFinite(mach) ? mach : 0, 0, 2.0);
  return -0.8 + 0.3 * m;
}

/**
 * Computes the aerodynamically feasible normal load-factor bounds intersected with the
 * structural G envelope at the current dynamic pressure, weight, and flap angle.
 */
export function computeFeasibleGEnvelope(
  qbarPsf: number,
  weightLbs: number,
  flapRad = 0,
  config: F35BPitchControllerConfig = DEFAULT_F35B_PITCH_CONFIG,
): { minFeasibleG: number; maxFeasibleG: number } {
  const qbar = Math.max(0, Number.isFinite(qbarPsf) ? qbarPsf : 0);
  const weight = Math.max(10_000, Number.isFinite(weightLbs) && weightLbs > 0 ? weightLbs : config.nominalWeightLbs);
  const flapCl = config.flapLiftSlope * (Number.isFinite(flapRad) ? flapRad : 0);
  const clMax = computeF35BLiftCoefficient(config.alphaMaxRad) + flapCl;
  const clMin = computeF35BLiftCoefficient(config.alphaMinRad) + flapCl;
  const liftScale = (qbar * config.wingAreaFt2) / weight;
  // Slightly conservative factor (0.97) reserves a small trim margin at the AoA boundary.
  const aeroMaxG = liftScale * clMax * 0.97;
  const aeroMinG = liftScale * clMin * 0.97;
  const maxFeasibleG = clamp(aeroMaxG, 0, config.maxPositiveG);
  const minFeasibleG = clamp(aeroMinG, config.minNegativeG, maxFeasibleG);
  return { minFeasibleG, maxFeasibleG };
}

export function createF35BPitchControllerState(): F35BPitchControllerState {
  return {
    active: false,
    trimAlphaRad: 0,
    filteredNz: null,
    filteredLimitedG: null,
    filteredNonNormalVerticalG: null,
    lastElevatorCmdNorm: 0,
    stepCount: 0,
  };
}

export function resetF35BPitchControllerState(): F35BPitchControllerState {
  return createF35BPitchControllerState();
}

function inactiveReasonFor(input: F35BPitchStepInput): F35BPitchInactiveReason {
  if (
    !isFiniteNumber(input.dtSec) || input.dtSec <= 0
    || !isFiniteNumber(input.elevatorAxis)
    || !isFiniteNumber(input.nzCg)
    || !isFiniteNumber(input.alphaRad)
    || !isFiniteNumber(input.pitchRateRadS)
    || !isFiniteNumber(input.qbarPsf) || input.qbarPsf < 0
    || !isFiniteNumber(input.vtFps) || input.vtFps < 0
    || !isFiniteNumber(input.mach) || input.mach < 0
    || !isFiniteNumber(input.weightLbs) || input.weightLbs <= 0
    || !isFiniteNumber(input.elevatorPosNorm)
    || !isFiniteNumber(input.stovlPosNorm)
    || !isFiniteNumber(input.stovlCmdNorm)
  ) {
    return "invalid-input";
  }
  if (input.pitchMode !== "vertical-accel" && input.pitchMode !== "g-command") return "legacy-mode";
  if (!input.fbwEnabled) return "manual-mode";
  if (input.stovlPosNorm > 0 || input.stovlCmdNorm > 0) return "stovl";
  if (input.owner !== "pilot") return "autopilot";
  if (input.onGround) return "on-ground";
  return "none";
}

function emptySaturation(lowQbar = false): F35BPitchSaturationFlags {
  return {
    gLimited: false,
    alphaMinLimited: false,
    alphaMaxLimited: false,
    outputLimited: false,
    rateLimited: false,
    trimLimited: false,
    lowQbar,
    bankCompLimited: false,
    verticalAuthorityLimited: false,
    verticalAuthorityFallback: false,
    verticalAuthorityReversed: false,
  };
}

function computeFeasibleVerticalBounds(
  verticalAuthority: number | null,
  nonNormalVerticalG: number | null,
  minFeasibleG: number,
  maxFeasibleG: number,
  limitedG: number,
): {
  feasibleVerticalG: number | null;
  minFeasibleVerticalG: number | null;
  maxFeasibleVerticalG: number | null;
} {
  if (verticalAuthority === null || nonNormalVerticalG === null) {
    return {
      feasibleVerticalG: null,
      minFeasibleVerticalG: null,
      maxFeasibleVerticalG: null,
    };
  }
  const vAtMin = cleanZero(verticalAuthority * minFeasibleG + nonNormalVerticalG);
  const vAtMax = cleanZero(verticalAuthority * maxFeasibleG + nonNormalVerticalG);
  return {
    feasibleVerticalG: cleanZero(verticalAuthority * limitedG + nonNormalVerticalG),
    minFeasibleVerticalG: Math.min(vAtMin, vAtMax),
    maxFeasibleVerticalG: Math.max(vAtMin, vAtMax),
  };
}

/**
 * Advances the F-35B conventional pitch controller by one fixed physics step.
 * Pure function: returns a new state object and never mutates `prevState`.
 */
export function stepF35BPitchController(
  prevState: F35BPitchControllerState,
  input: F35BPitchStepInput,
  configOverrides: Partial<F35BPitchControllerConfig> = {},
): F35BPitchStepOutput {
  const config: F35BPitchControllerConfig =
    Object.keys(configOverrides).length === 0
      ? DEFAULT_F35B_PITCH_CONFIG
      : { ...DEFAULT_F35B_PITCH_CONFIG, ...configOverrides };

  const effectiveAxis = isFiniteNumber(input.elevatorAxis)
    ? applyAxisDeadzone(input.elevatorAxis, input.axisDeadzone ?? 0, input.axisDeadzoneMode ?? "scaled")
    : 0;
  const pilotG = isFiniteNumber(input.pilotG) ? input.pilotG : null;
  const kinematics = resolveLocalKinematics(input);
  const isVerticalMode = input.pitchMode === "vertical-accel";

  const reason = inactiveReasonFor(input);
  if (reason !== "none") {
    const safeMeasuredG = isFiniteNumber(input.nzCg) ? input.nzCg : 0;
    const safeAlpha = isFiniteNumber(input.alphaRad) ? input.alphaRad : 0;
    const safeElev = isFiniteNumber(input.elevatorPosNorm) ? clamp(input.elevatorPosNorm, -1, 1) : 0;
    const safeQbar = isFiniteNumber(input.qbarPsf) ? Math.max(0, input.qbarPsf) : 0;
    const safeWeight = isFiniteNumber(input.weightLbs) && input.weightLbs > 0 ? input.weightLbs : config.nominalWeightLbs;
    const safeFlap = isFiniteNumber(input.flapRad) ? input.flapRad : 0;
    const { minFeasibleG, maxFeasibleG } = computeFeasibleGEnvelope(safeQbar, safeWeight, safeFlap, config);

    const previewConv = isVerticalMode
      ? convertVerticalAccelToNormalTarget(
          {
            effectiveAxis,
            rollRad: kinematics.rollRad,
            pitchRad: kinematics.pitchRad,
            nxG: kinematics.nxG,
            nyG: kinematics.nyG,
            localGravityG: kinematics.localGravityG,
          },
          config,
        )
      : null;
    const requestedG = previewConv ? previewConv.requestedNormalG : mapPitchAxisToRequestedG(effectiveAxis, config);
    const limitedG = clamp(requestedG, minFeasibleG, maxFeasibleG);
    const vertBounds = isVerticalMode
      ? computeFeasibleVerticalBounds(
          kinematics.verticalAuthority,
          kinematics.nonNormalVerticalG,
          minFeasibleG,
          maxFeasibleG,
          limitedG,
        )
      : {
          feasibleVerticalG: isFiniteNumber(input.feasibleVerticalG) ? input.feasibleVerticalG : null,
          minFeasibleVerticalG: null,
          maxFeasibleVerticalG: null,
        };
    const requestedVerticalG = isVerticalMode
      ? previewConv!.requestedVerticalG
      : (isFiniteNumber(input.requestedVerticalG) ? input.requestedVerticalG : null);

    const nextState = createF35BPitchControllerState();
    return {
      state: nextState,
      useExternalCommand: false,
      elevatorCmdNorm: safeElev,
      ownsPitchTrim: false,
      telemetry: {
        pitchMode: input.pitchMode,
        effectiveAxis,
        requestedG,
        limitedG,
        measuredG: safeMeasuredG,
        pilotG,
        requestedVerticalG,
        feasibleVerticalG: vertBounds.feasibleVerticalG,
        minFeasibleVerticalG: vertBounds.minFeasibleVerticalG,
        maxFeasibleVerticalG: vertBounds.maxFeasibleVerticalG,
        measuredVerticalG: kinematics.measuredVerticalG,
        measuredHorizontalG: kinematics.measuredHorizontalG,
        verticalAuthority: kinematics.verticalAuthority,
        verticalAuthorityWeight: previewConv ? previewConv.verticalAuthorityWeight : 0,
        verticalAuthorityMode: previewConv ? previewConv.verticalAuthorityMode : "body-normal-fallback",
        minFeasibleG,
        maxFeasibleG,
        feedforwardAlphaRad: safeAlpha,
        targetAlphaRad: safeAlpha,
        actualAlphaRad: safeAlpha,
        trimAlphaRad: 0,
        unclampedElevatorCmdNorm: safeElev,
        elevatorCmdNorm: safeElev,
        actualElevatorNorm: safeElev,
        qbarAuthority: 0,
        saturation: emptySaturation(safeQbar < config.qbarFullAuthorityPsf),
        active: false,
        inactiveReason: reason,
        handoffOccurred: prevState.active,
      },
    };
  }

  const dt = input.dtSec;
  const flapRad = isFiniteNumber(input.flapRad) ? input.flapRad : 0;
  const actualElevatorNorm = clamp(input.elevatorPosNorm, -1, 1);
  const qbar = Math.max(0, input.qbarPsf);
  const weight = input.weightLbs;

  // Detect entry / handoff (fresh start, explicit reset, or returning from Legacy/Manual/AP/STOVL/Ground).
  const isHandoff = Boolean(input.reset) || !prevState.active;

  // Low-qbar authority ramp: 0 below qbarMinAuthorityPsf, 1 above qbarFullAuthorityPsf.
  const qbarSpan = Math.max(1e-3, config.qbarFullAuthorityPsf - config.qbarMinAuthorityPsf);
  const qbarAuthority = clamp((qbar - config.qbarMinAuthorityPsf) / qbarSpan, 0, 1);
  const lowQbar = qbarAuthority < 1;

  // Measured CG Nz and non-normal vertical contribution filter.
  const nzBlend = config.nzFilterSec > 0 ? 1 - Math.exp(-dt / config.nzFilterSec) : 1;
  const prevFilteredNz = isHandoff || prevState.filteredNz === null
    ? input.nzCg
    : prevState.filteredNz;
  const filteredNz = prevFilteredNz + (input.nzCg - prevFilteredNz) * nzBlend;

  let filteredNonNormalVerticalG: number | null = null;
  if (kinematics.nonNormalVerticalG !== null) {
    const prevBz = isHandoff || prevState.filteredNonNormalVerticalG === null
      ? kinematics.nonNormalVerticalG
      : prevState.filteredNonNormalVerticalG;
    filteredNonNormalVerticalG = prevBz + (kinematics.nonNormalVerticalG - prevBz) * nzBlend;
  }

  // Convert pilot command to body-normal target (earth-relative default vs legacy body-normal prototype).
  let requestedG: number;
  let requestedVerticalG: number | null;
  let verticalAuthority: number | null = kinematics.verticalAuthority;
  let verticalAuthorityWeight = 0;
  let verticalAuthorityMode: F35BVerticalAuthorityMode = "body-normal-fallback";
  let bankCompLimited = false;
  let verticalAuthorityLimited = false;
  let verticalAuthorityFallback = false;
  let verticalAuthorityReversed = false;

  if (isVerticalMode) {
    const conv = convertVerticalAccelToNormalTarget(
      {
        effectiveAxis,
        rollRad: kinematics.rollRad,
        pitchRad: kinematics.pitchRad,
        nxG: kinematics.nxG,
        nyG: kinematics.nyG,
        localGravityG: kinematics.localGravityG,
        nonNormalVerticalGOverride: filteredNonNormalVerticalG,
      },
      config,
    );
    requestedG = conv.requestedNormalG;
    requestedVerticalG = conv.requestedVerticalG;
    verticalAuthority = conv.verticalAuthority;
    verticalAuthorityWeight = conv.verticalAuthorityWeight;
    verticalAuthorityMode = conv.verticalAuthorityMode;
    bankCompLimited = conv.bankCompLimited;
    verticalAuthorityLimited = conv.verticalAuthorityLimited;
    verticalAuthorityFallback = conv.verticalAuthorityFallback;
    verticalAuthorityReversed = conv.verticalAuthorityReversed;
  } else {
    requestedG = mapPitchAxisToRequestedG(effectiveAxis, config);
    requestedVerticalG = isFiniteNumber(input.requestedVerticalG) ? input.requestedVerticalG : null;
  }

  // Compute aerodynamically feasible G bounds intersected with structural G limits.
  const { minFeasibleG, maxFeasibleG } = computeFeasibleGEnvelope(qbar, weight, flapRad, config);
  const limitedG = clamp(requestedG, minFeasibleG, maxFeasibleG);
  const gLimited = Math.abs(limitedG - requestedG) > 1e-4;

  const vertBounds = isVerticalMode
    ? computeFeasibleVerticalBounds(
        kinematics.verticalAuthority,
        kinematics.nonNormalVerticalG,
        minFeasibleG,
        maxFeasibleG,
        limitedG,
      )
    : {
        feasibleVerticalG: isFiniteNumber(input.feasibleVerticalG) ? input.feasibleVerticalG : null,
        minFeasibleVerticalG: null,
        maxFeasibleVerticalG: null,
      };

  // Inner-loop gain scheduling with dynamic pressure and Mach-dependent Cmde.
  const cmde = computeF35BCmde(input.mach);
  const qbarSched = Math.max(qbar, config.qbarScheduleFloorPsf);
  const rawGainScale = (config.qbarRefPsf * Math.abs(CM_DE_REF)) / (qbarSched * Math.abs(cmde));
  const gainScale = clamp(rawGainScale, 0.15, config.maxLowQbarGainBoost);
  const kAlpha = config.kAlphaRef * gainScale;
  const kQ = config.kQRef * gainScale;
  // Feedforward elevator-per-alpha slope: Cm_alpha * alpha + Cm_de * de_rad = 0
  // => de_rad = -(Cm_alpha / Cm_de) * alpha (< 0 for alpha > 0 since both Cm_alpha and Cm_de are negative).
  const kFfNormPerRad = -(CM_ALPHA / cmde) / config.elevatorMaxRad;

  // Command prefilter.
  // On handoff, seed filteredLimitedG at the live feasible CG load factor so feedforward AoA
  // matches current flight state and slews smoothly to limitedG without a step jump.
  const cmdBlend = config.commandFilterSec > 0 ? 1 - Math.exp(-dt / config.commandFilterSec) : 1;
  const filteredLimitedG = isHandoff || prevState.filteredLimitedG === null
    ? clamp(input.nzCg, minFeasibleG, maxFeasibleG)
    : prevState.filteredLimitedG + (limitedG - prevState.filteredLimitedG) * cmdBlend;

  // Feedforward AoA target from air data + F-35B lift curve.
  const qbarForCl = Math.max(qbar, config.qbarFullAuthorityPsf);
  const targetCl = (filteredLimitedG * weight) / (qbarForCl * config.wingAreaFt2) - config.flapLiftSlope * flapRad;
  const feedforwardAlphaRad = invertF35BLiftCoefficient(targetCl, config.alphaMinRad, config.alphaMaxRad);

  // Outer Nz error -> AoA correction scaling (exact local dAlpha/dG).
  const gError = filteredLimitedG - filteredNz;
  const clAlphaLocal = computeF35BLiftSlope(input.alphaRad);
  const dAlphaPerG = clamp(weight / (qbarForCl * config.wingAreaFt2 * clAlphaLocal), 0.005, 0.25);
  const alphaNzP = qbarAuthority * config.kNzP * dAlphaPerG * gError;

  // Steady pull-up / push-over / coordinated-turn pitch rate reference:
  // q_ss = g * (Nz - cos(phi)*cos(theta)) / V.
  // At 60° bank with Nz = 2 g, cos(phi) = 0.5 -> q_ss = 1.5*g/V, matching exact turn kinematics
  // so pitch-rate damping suppresses short-period transients without fighting the turn.
  const gravityNormalProjection = kinematics.verticalAuthority ?? 1;
  const qSteadyRadS =
    qbarAuthority * clamp(
      (GRAVITY_FPS2 / Math.max(input.vtFps, 180)) * (filteredLimitedG - gravityNormalProjection),
      -0.45,
      0.45,
    );
  const dampedPitchRateRadS = input.pitchRateRadS - qSteadyRadS;

  // Low-qbar fallback: gentle direct stick + pure pitch-rate damping so low-speed nose authority stays safe.
  const lowQbarCmd = config.lowQbarDirectStickScale * effectiveAxis + kQ * input.pitchRateRadS;

  // Bumpless handoff initialization of the sole trim integrator `trimAlphaRad`:
  // choose initial trimAlphaRad so initial elevator command matches actualElevatorNorm.
  let trimAlphaRad = prevState.trimAlphaRad;
  if (isHandoff) {
    if (qbarAuthority > 0.05) {
      const fbwCmdTarget = (actualElevatorNorm - (1 - qbarAuthority) * lowQbarCmd) / qbarAuthority;
      const denom = kFfNormPerRad - kAlpha; // strictly negative
      const alphaTargetBumpless = clamp(
        (fbwCmdTarget - kAlpha * input.alphaRad - kQ * dampedPitchRateRadS) / denom,
        config.alphaMinRad,
        config.alphaMaxRad,
      );
      trimAlphaRad = clamp(
        alphaTargetBumpless - feedforwardAlphaRad - alphaNzP,
        -config.maxTrimAlphaRad,
        config.maxTrimAlphaRad,
      );
    } else {
      trimAlphaRad = 0;
    }
  }

  // Evaluate candidate AoA target and inner-loop elevator command before integrating trim,
  // so anti-windup sees exact alpha, output, and actuator-rate saturation.
  const computeCommand = (candidateTrimAlpha: number) => {
    const rawTargetAlpha = feedforwardAlphaRad + alphaNzP + candidateTrimAlpha;
    const targetAlphaRad = clamp(rawTargetAlpha, config.alphaMinRad, config.alphaMaxRad);
    const alphaMinLimited = rawTargetAlpha < config.alphaMinRad - 1e-6;
    const alphaMaxLimited = rawTargetAlpha > config.alphaMaxRad + 1e-6;

    const alphaError = targetAlphaRad - input.alphaRad;
    // Inner-loop elevator: feedforward + AoA feedback + pitch-rate damping.
    const fbwCmd = kFfNormPerRad * targetAlphaRad - kAlpha * alphaError + kQ * dampedPitchRateRadS;
    const unclampedCmd = qbarAuthority * fbwCmd + (1 - qbarAuthority) * lowQbarCmd;
    const elevatorCmdNorm = clamp(unclampedCmd, -config.outputLimitNorm, config.outputLimitNorm);
    const outputLimited = Math.abs(unclampedCmd - elevatorCmdNorm) > 1e-6;

    return {
      targetAlphaRad,
      alphaMinLimited,
      alphaMaxLimited,
      unclampedCmd,
      elevatorCmdNorm,
      outputLimited,
    };
  };

  const pre = computeCommand(trimAlphaRad);

  // Actuator rate-saturation detection: physical surface lagging command in the error's direction.
  // Pulling (+gError) demands negative elevator; pushing (-gError) demands positive elevator.
  const actuatorLag = pre.elevatorCmdNorm - actualElevatorNorm;
  const rateLimitedPull = actuatorLag < -config.rateSatThresholdNorm;
  const rateLimitedPush = actuatorLag > config.rateSatThresholdNorm;
  const rateLimited = rateLimitedPull || rateLimitedPush;

  // Update the sole longitudinal trim integrator with full anti-windup:
  // - directional clamping on AoA, output, and actuator-rate saturation
  // - cascaded inner-loop tracking attenuation so rapid reversals do not wind up trim
  // - vertical-authority gating in earth-relative mode so near-90° bank, vertical pitch,
  //   inverted flight, or missing attitude NEVER wind up trim.
  if (!isHandoff) {
    if (qbarAuthority <= 0) {
      const bleed = Math.exp(-config.lowQbarTrimBleedPerSec * dt);
      trimAlphaRad *= bleed;
    } else {
      const blockedPositive =
        gError > 0 && (
          pre.alphaMaxLimited
          || (pre.outputLimited && pre.unclampedCmd < -config.outputLimitNorm)
          || rateLimitedPull
        );
      const blockedNegative =
        gError < 0 && (
          pre.alphaMinLimited
          || (pre.outputLimited && pre.unclampedCmd > config.outputLimitNorm)
          || rateLimitedPush
        );
      const trimAuthorityScale = isVerticalMode ? verticalAuthorityWeight : 1;
      if (trimAuthorityScale > 0 && !blockedPositive && !blockedNegative) {
        const preAlphaError = pre.targetAlphaRad - input.alphaRad;
        const trackScale = Math.max(1e-3, config.trimTransientAlphaScaleRad);
        const innerTrackFactor = 1 / (1 + (preAlphaError / trackScale) ** 2);
        const trimDelta =
          qbarAuthority * trimAuthorityScale * innerTrackFactor * config.kNzI * dAlphaPerG * gError * dt;
        trimAlphaRad = clamp(trimAlphaRad + trimDelta, -config.maxTrimAlphaRad, config.maxTrimAlphaRad);
      }
    }
  }
  const trimLimited = Math.abs(trimAlphaRad) >= config.maxTrimAlphaRad - 1e-6;

  const finalCmd = computeCommand(trimAlphaRad);

  const nextState: F35BPitchControllerState = {
    active: true,
    trimAlphaRad,
    filteredNz,
    filteredLimitedG,
    filteredNonNormalVerticalG,
    lastElevatorCmdNorm: finalCmd.elevatorCmdNorm,
    stepCount: isHandoff ? 1 : prevState.stepCount + 1,
  };

  return {
    state: nextState,
    useExternalCommand: true,
    elevatorCmdNorm: finalCmd.elevatorCmdNorm,
    ownsPitchTrim: true,
    telemetry: {
      pitchMode: input.pitchMode,
      effectiveAxis,
      requestedG,
      limitedG,
      measuredG: input.nzCg,
      pilotG,
      requestedVerticalG,
      feasibleVerticalG: vertBounds.feasibleVerticalG,
      minFeasibleVerticalG: vertBounds.minFeasibleVerticalG,
      maxFeasibleVerticalG: vertBounds.maxFeasibleVerticalG,
      measuredVerticalG: kinematics.measuredVerticalG,
      measuredHorizontalG: kinematics.measuredHorizontalG,
      verticalAuthority,
      verticalAuthorityWeight,
      verticalAuthorityMode,
      minFeasibleG,
      maxFeasibleG,
      feedforwardAlphaRad,
      targetAlphaRad: finalCmd.targetAlphaRad,
      actualAlphaRad: input.alphaRad,
      trimAlphaRad,
      unclampedElevatorCmdNorm: finalCmd.unclampedCmd,
      elevatorCmdNorm: finalCmd.elevatorCmdNorm,
      actualElevatorNorm,
      qbarAuthority,
      saturation: {
        gLimited,
        alphaMinLimited: finalCmd.alphaMinLimited,
        alphaMaxLimited: finalCmd.alphaMaxLimited,
        outputLimited: finalCmd.outputLimited,
        rateLimited,
        trimLimited,
        lowQbar,
        bankCompLimited,
        verticalAuthorityLimited,
        verticalAuthorityFallback,
        verticalAuthorityReversed,
      },
      active: true,
      inactiveReason: "none",
      handoffOccurred: isHandoff,
    },
  };
}
