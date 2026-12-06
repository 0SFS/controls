import { describe, expect, it } from "vitest";
import {
  DEFAULT_F35B_PITCH_CONFIG,
  applyAxisDeadzone,
  computeF35BCmde,
  computeF35BLiftCoefficient,
  computeF35BLiftSlope,
  computeFeasibleGEnvelope,
  convertVerticalAccelToNormalTarget,
  createF35BPitchControllerState,
  invertF35BLiftCoefficient,
  mapPitchAxisToRequestedG,
  mapPitchAxisToRequestedVerticalG,
  resetF35BPitchControllerState,
  stepF35BPitchController,
  type F35BPitchMode,
  type F35BPitchStepInput,
} from "../src/f35bPitchController";
import {
  applyStickExpo,
  createKeyboardAxisState,
  stepKeyboardAxis,
} from "../src/keyboardStickResponse";
import type { KeyboardStickSettings } from "../src/keyboardStickSettings";

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const DT = 1 / 120;

const CRUISE_INPUT: F35BPitchStepInput = {
  dtSec: DT,
  pitchMode: "g-command",
  fbwEnabled: true,
  owner: "pilot",
  onGround: false,
  stovlPosNorm: 0,
  stovlCmdNorm: 0,
  elevatorAxis: 0,
  nzCg: 1.0,
  pilotG: 1.0,
  alphaRad: 0.036,
  pitchRateRadS: 0,
  qbarPsf: 260,
  vtFps: 500,
  mach: 0.45,
  weightLbs: 37_000,
  flapRad: 0,
  elevatorPosNorm: -0.02,
};

function makeInput(overrides: Partial<F35BPitchStepInput> = {}): F35BPitchStepInput {
  return { ...CRUISE_INPUT, ...overrides };
}

function makeLocalAccelSample(
  nzCg: number,
  rollRad: number,
  pitchRad = 0,
  nxG = 0,
  nyG = 0,
  localGravityG = 1,
) {
  const cPhi = Math.cos(rollRad);
  const sPhi = Math.sin(rollRad);
  const cTheta = Math.cos(pitchRad);
  const sTheta = Math.sin(pitchRad);
  const verticalG = cPhi * cTheta * nzCg + sTheta * nxG - sPhi * cTheta * nyG - localGravityG;
  // Local NED N/E components for horizontal magnitude (yaw = 0)
  const northG = cTheta * nxG + sPhi * sTheta * nyG - cPhi * sTheta * nzCg;
  const eastG = cPhi * nyG + sPhi * nzCg;
  const horizontalG = Math.hypot(northG, eastG);
  return {
    available: true as const,
    sample: {
      verticalG,
      horizontalG,
      specificForceFrdG: [nxG, nyG, -nzCg] as const,
      localGravityG,
      attitudeRad: [rollRad, pitchRad, 0] as const,
    },
  };
}

/**
 * Lightweight 2-state short-period + actuator F-35B synthetic plant matching
 * F-35B-jsbsim.xml metrics/derivatives (Sw=459.67, cbar=13.09, Iyy=89003,
 * Cm_alpha=-0.3, Cm_q=-18, Cm_adot=-9, Cm_de=-0.8+0.3M, 60 deg/s actuator).
 */
function runSyntheticPlant(options: {
  durationSec: number;
  dtSec?: number;
  pitchMode?: F35BPitchMode;
  qbarPsf?: number;
  vtFps?: number;
  mach?: number;
  weightLbs?: number;
  bankRad?: number;
  pitchRad?: number;
  elevatorAt: (t: number) => number;
  axisDeadzone?: number;
  useKeyboardSmooth?: boolean;
}) {
  const dt = options.dtSec ?? DT;
  const pitchMode = options.pitchMode ?? "g-command";
  const qbar = options.qbarPsf ?? 260;
  const vt = options.vtFps ?? 500;
  const mach = options.mach ?? 0.45;
  const weight = options.weightLbs ?? 37_000;
  const bankRad = options.bankRad ?? 0;
  const pitchRad = options.pitchRad ?? 0;

  const sw = 459.67;
  const cbar = 13.09;
  const iyy = 89_003;
  const elevMaxRad = 0.79;
  const elevRateLimitNormPerSec = (60 * DEG_TO_RAD) / elevMaxRad;
  const g0 = 32.174;
  const cmde = computeF35BCmde(mach);

  // Trim initial alpha and elevator at 1 g.
  const clTrim = weight / (qbar * sw);
  let alpha = invertF35BLiftCoefficient(clTrim);
  let q = 0;
  let elevPosNorm = -(-0.3 / cmde) * alpha / elevMaxRad;
  let alphaDot = 0;
  let state = createF35BPitchControllerState();
  let kbState = createKeyboardAxisState(0);
  const kbSettings: KeyboardStickSettings = {
    mode: "smooth",
    expo: 0,
    smoothResponseSec: 0.375,
    smoothReturnSec: 0.375,
    rateTimeToFull: 0.6,
    rateTimeToCenter: 0.25,
    rateAccelAfterSec: 0.35,
    rateAccelMultiplier: 2.5,
    rateMaxDeflection: 1,
    assistRollRateDeg: 45,
    assistPitchRateDeg: 20,
    assistYawRateDeg: 20,
    assistKp: 0.8,
    assistKi: 0.15,
    assistKd: 0.02,
    assistMaxDeflection: 1,
  };

  const samples: Array<{
    t: number;
    requestedG: number;
    limitedG: number;
    measuredG: number;
    requestedVerticalG: number | null;
    feasibleVerticalG: number | null;
    measuredVerticalG: number | null;
    measuredHorizontalG: number | null;
    targetAlphaDeg: number;
    actualAlphaDeg: number;
    elevatorCmdNorm: number;
    actualElevatorNorm: number;
    gLimited: boolean;
  }> = [];

  const steps = Math.round(options.durationSec / dt);
  for (let i = 0; i <= steps; i++) {
    const t = i * dt;
    const cl = computeF35BLiftCoefficient(alpha) + 0.2 * (elevPosNorm * elevMaxRad);
    const nzCg = (qbar * sw * cl) / weight;

    let axis = options.elevatorAt(t);
    if (options.useKeyboardSmooth) {
      kbState = stepKeyboardAxis("elevator", kbState, axis, dt, kbSettings, {
        rollRateRad: 0,
        pitchRateRad: q,
        yawRateRad: 0,
      });
      axis = applyStickExpo(kbState.position, kbSettings.expo);
    }

    const localAcceleration =
      pitchMode === "vertical-accel"
        ? makeLocalAccelSample(nzCg, bankRad, pitchRad)
        : undefined;

    const out = stepF35BPitchController(state, {
      dtSec: dt,
      pitchMode,
      fbwEnabled: true,
      owner: "pilot",
      onGround: false,
      stovlPosNorm: 0,
      stovlCmdNorm: 0,
      elevatorAxis: axis,
      axisDeadzone: options.axisDeadzone ?? 0,
      nzCg,
      pilotG: nzCg + 0.05 * q,
      localAcceleration,
      alphaRad: alpha,
      pitchRateRadS: q,
      qbarPsf: qbar,
      vtFps: vt,
      mach,
      weightLbs: weight,
      flapRad: 0,
      elevatorPosNorm: elevPosNorm,
    });
    state = out.state;

    samples.push({
      t,
      requestedG: out.telemetry.requestedG,
      limitedG: out.telemetry.limitedG,
      measuredG: nzCg,
      requestedVerticalG: out.telemetry.requestedVerticalG,
      feasibleVerticalG: out.telemetry.feasibleVerticalG,
      measuredVerticalG: out.telemetry.measuredVerticalG,
      measuredHorizontalG: out.telemetry.measuredHorizontalG,
      targetAlphaDeg: out.telemetry.targetAlphaRad * RAD_TO_DEG,
      actualAlphaDeg: alpha * RAD_TO_DEG,
      elevatorCmdNorm: out.elevatorCmdNorm,
      actualElevatorNorm: elevPosNorm,
      gLimited: out.telemetry.saturation.gLimited,
    });

    // Advance actuator (60 deg/s rate limit, ±1 norm)
    const maxDelta = elevRateLimitNormPerSec * dt;
    const delta = Math.max(-maxDelta, Math.min(maxDelta, out.elevatorCmdNorm - elevPosNorm));
    elevPosNorm = Math.max(-1, Math.min(1, elevPosNorm + delta));

    // Advance short-period pitch + AoA dynamics
    const deRad = elevPosNorm * elevMaxRad;
    const cm =
      -0.3 * alpha
      + cmde * deRad
      + (-18 * q - 9 * alphaDot) * (cbar / (2 * vt));
    const qDot = (qbar * sw * cbar * cm) / iyy;
    alphaDot = q - (g0 / vt) * (nzCg - Math.cos(bankRad) * Math.cos(pitchRad));
    q += qDot * dt;
    alpha += alphaDot * dt;
  }

  return samples;
}

describe("F-35B axis deadzone and load-factor mapping", () => {
  it("returns exact +0 inside deadzone and handles scaled/cutoff modes", () => {
    expect(Object.is(applyAxisDeadzone(0, 0.08), 0)).toBe(true);
    expect(Object.is(applyAxisDeadzone(-0, 0.08), 0)).toBe(true);
    expect(Object.is(applyAxisDeadzone(0.05, 0.08), 0)).toBe(true);
    expect(Object.is(applyAxisDeadzone(-0.08, 0.08), 0)).toBe(true);
    expect(Object.is(applyAxisDeadzone(Number.NaN, 0.08), 0)).toBe(true);

    expect(applyAxisDeadzone(-1, 0.1, "scaled")).toBeCloseTo(-1, 6);
    expect(applyAxisDeadzone(1, 0.1, "scaled")).toBeCloseTo(1, 6);
    expect(applyAxisDeadzone(0.55, 0.1, "scaled")).toBeCloseTo(0.5, 6);
    expect(applyAxisDeadzone(0.55, 0.1, "cutoff")).toBeCloseTo(0.55, 6);
    expect(applyAxisDeadzone(-2.5, 0.1, "scaled")).toBe(-1);
  });

  it("maps effective stick center to exact +1 g and endpoints to asymmetric G limits", () => {
    expect(mapPitchAxisToRequestedG(0)).toBe(1);
    expect(mapPitchAxisToRequestedG(-0)).toBe(1);
    expect(mapPitchAxisToRequestedG(Number.NaN)).toBe(1);
    expect(mapPitchAxisToRequestedG(-1)).toBe(DEFAULT_F35B_PITCH_CONFIG.maxPositiveG);
    expect(mapPitchAxisToRequestedG(1)).toBe(DEFAULT_F35B_PITCH_CONFIG.minNegativeG);
    expect(mapPitchAxisToRequestedG(-0.5)).toBeCloseTo(4.0, 6);
    expect(mapPitchAxisToRequestedG(0.5)).toBeCloseTo(-1.0, 6);

    // Strictly monotonic decreasing from full pull (-1) to full push (+1)
    let prev = Infinity;
    for (let x = -1; x <= 1.0001; x += 0.1) {
      const g = mapPitchAxisToRequestedG(x);
      expect(g).toBeLessThan(prev);
      prev = g;
    }
  });

  it("maps effective stick center to exact +0 g vertical, pull positive, push negative", () => {
    expect(Object.is(mapPitchAxisToRequestedVerticalG(0), 0)).toBe(true);
    expect(Object.is(mapPitchAxisToRequestedVerticalG(-0), 0)).toBe(true);
    expect(Object.is(mapPitchAxisToRequestedVerticalG(Number.NaN), 0)).toBe(true);
    expect(mapPitchAxisToRequestedVerticalG(-1)).toBe(DEFAULT_F35B_PITCH_CONFIG.maxPositiveVerticalG);
    expect(mapPitchAxisToRequestedVerticalG(1)).toBe(DEFAULT_F35B_PITCH_CONFIG.minNegativeVerticalG);
    expect(mapPitchAxisToRequestedVerticalG(-0.5)).toBeCloseTo(3.0, 6);
    expect(mapPitchAxisToRequestedVerticalG(0.5)).toBeCloseTo(-2.0, 6);

    let prev = Infinity;
    for (let x = -1; x <= 1.0001; x += 0.1) {
      const vg = mapPitchAxisToRequestedVerticalG(x);
      expect(vg).toBeLessThan(prev);
      prev = vg;
    }
  });
});

describe("F-35B earth-relative vertical-to-normal conversion and bounded authority fallback", () => {
  it("converts level, 60° bank, and climbing/accelerating attitudes accurately", () => {
    const level = convertVerticalAccelToNormalTarget({ effectiveAxis: 0, rollRad: 0, pitchRad: 0 });
    expect(level.requestedVerticalG).toBe(0);
    expect(level.requestedNormalG).toBeCloseTo(1.0, 6);
    expect(level.verticalAuthority).toBeCloseTo(1.0, 6);
    expect(level.verticalAuthorityWeight).toBe(1);
    expect(level.verticalAuthorityMode).toBe("earth-vertical");
    expect(level.bankCompLimited).toBe(false);
    expect(level.verticalAuthorityLimited).toBe(false);

    // Coordinated 60° bank: cos(60°) = 0.5 -> 0 g vertical requires exact 2.0 g normal.
    const bank60 = convertVerticalAccelToNormalTarget({
      effectiveAxis: 0,
      rollRad: 60 * DEG_TO_RAD,
      pitchRad: 0,
    });
    expect(bank60.requestedVerticalG).toBe(0);
    expect(bank60.requestedNormalG).toBeCloseTo(2.0, 6);
    expect(bank60.verticalAuthority).toBeCloseTo(0.5, 6);
    expect(bank60.verticalAuthorityWeight).toBe(1);
    expect(bank60.verticalAuthorityMode).toBe("earth-vertical");
    expect(bank60.bankCompLimited).toBe(false);

    // 20° pitch climb with +0.4 g longitudinal acceleration and non-unit local gravity.
    const pitchRad = 20 * DEG_TO_RAD;
    const rollRad = 30 * DEG_TO_RAD;
    const nxG = 0.4;
    const nyG = -0.1;
    const localGravityG = 0.995;
    const climb = convertVerticalAccelToNormalTarget({
      effectiveAxis: -0.25, // +1.5 g vertical request
      rollRad,
      pitchRad,
      nxG,
      nyG,
      localGravityG,
    });
    expect(climb.verticalAuthorityMode).toBe("earth-vertical");
    const realizedVertical =
      Math.cos(rollRad) * Math.cos(pitchRad) * climb.requestedNormalG
      + Math.sin(pitchRad) * nxG
      - Math.sin(rollRad) * Math.cos(pitchRad) * nyG
      - localGravityG;
    expect(realizedVertical).toBeCloseTo(1.5, 6);
  });

  it("bounds banking compensation and blends smoothly into fallback near 90° bank and inverted", () => {
    // 75° bank -> cos(75°) = 0.2588 in (0.15, 0.35): blended fallback, bounded bank comp.
    const bank75 = convertVerticalAccelToNormalTarget({
      effectiveAxis: 0,
      rollRad: 75 * DEG_TO_RAD,
      pitchRad: 0,
    });
    expect(bank75.verticalAuthorityMode).toBe("blended-fallback");
    expect(bank75.verticalAuthorityWeight).toBeGreaterThan(0);
    expect(bank75.verticalAuthorityWeight).toBeLessThan(1);
    expect(bank75.bankCompLimited).toBe(true);
    expect(bank75.verticalAuthorityLimited).toBe(true);
    expect(bank75.verticalAuthorityFallback).toBe(false);
    expect(bank75.requestedNormalG).toBeLessThanOrEqual(DEFAULT_F35B_PITCH_CONFIG.maxNeutralBankCompG);

    // 85°, 89.9°, 90°, 90.1°, 180° -> full body-normal fallback, finite, never divides by zero or reverses sign.
    for (const deg of [85, 89.9, 90, 90.1, 135, 180]) {
      const neutral = convertVerticalAccelToNormalTarget({
        effectiveAxis: 0,
        rollRad: deg * DEG_TO_RAD,
        pitchRad: 0,
      });
      const pull = convertVerticalAccelToNormalTarget({
        effectiveAxis: -0.5,
        rollRad: deg * DEG_TO_RAD,
        pitchRad: 0,
      });
      const push = convertVerticalAccelToNormalTarget({
        effectiveAxis: 0.5,
        rollRad: deg * DEG_TO_RAD,
        pitchRad: 0,
      });
      expect(neutral.verticalAuthorityMode).toBe("body-normal-fallback");
      expect(neutral.verticalAuthorityWeight).toBe(0);
      expect(neutral.verticalAuthorityFallback).toBe(true);
      expect(neutral.verticalAuthorityReversed).toBe(deg >= 90);
      expect(Number.isFinite(neutral.requestedNormalG)).toBe(true);
      expect(neutral.requestedNormalG).toBe(1);
      // Pull always requests higher body-normal G than neutral; push always lower (no reversal).
      expect(pull.requestedNormalG).toBeGreaterThan(neutral.requestedNormalG);
      expect(push.requestedNormalG).toBeLessThan(neutral.requestedNormalG);
    }

    // Missing attitude falls back cleanly.
    const missing = convertVerticalAccelToNormalTarget({
      effectiveAxis: 0,
      rollRad: null,
      pitchRad: null,
    });
    expect(missing.verticalAuthority).toBeNull();
    expect(missing.verticalAuthorityMode).toBe("body-normal-fallback");
    expect(missing.verticalAuthorityFallback).toBe(true);
    expect(missing.requestedNormalG).toBe(1);
  });
});

describe("F-35B aerodynamic helpers and feasible G envelope", () => {
  it("inverts CL(alpha) monotonically on the conventional operating domain", () => {
    for (const alphaDeg of [-9, -4, 0, 3, 8, 14, 20, 23]) {
      const a = alphaDeg * DEG_TO_RAD;
      const cl = computeF35BLiftCoefficient(a);
      const recovered = invertF35BLiftCoefficient(cl);
      expect(recovered).toBeCloseTo(a, 5);
      expect(computeF35BLiftSlope(a)).toBeGreaterThanOrEqual(1.5);
    }
    expect(invertF35BLiftCoefficient(10)).toBe(DEFAULT_F35B_PITCH_CONFIG.alphaMaxRad);
    expect(invertF35BLiftCoefficient(-10)).toBe(DEFAULT_F35B_PITCH_CONFIG.alphaMinRad);
  });

  it("computes Mach-dependent Cm_de and qbar/weight/flap feasible G bounds", () => {
    expect(computeF35BCmde(0)).toBeCloseTo(-0.8, 6);
    expect(computeF35BCmde(1)).toBeCloseTo(-0.5, 6);
    expect(computeF35BCmde(2.5)).toBeCloseTo(-0.2, 6);

    const lowSpeed = computeFeasibleGEnvelope(80, 37_000, 0);
    const highSpeed = computeFeasibleGEnvelope(500, 37_000, 0);
    const heavy = computeFeasibleGEnvelope(80, 50_000, 0);
    const withFlaps = computeFeasibleGEnvelope(80, 37_000, 0.35);

    expect(lowSpeed.maxFeasibleG).toBeLessThan(DEFAULT_F35B_PITCH_CONFIG.maxPositiveG);
    expect(highSpeed.maxFeasibleG).toBe(DEFAULT_F35B_PITCH_CONFIG.maxPositiveG);
    expect(highSpeed.minFeasibleG).toBe(DEFAULT_F35B_PITCH_CONFIG.minNegativeG);
    expect(heavy.maxFeasibleG).toBeLessThan(lowSpeed.maxFeasibleG);
    expect(withFlaps.maxFeasibleG).toBeGreaterThan(lowSpeed.maxFeasibleG);
  });
});

describe("F-35B pitch controller contract, signs, ownership, and safety", () => {
  it("is pure and never mutates caller state", () => {
    const initial = createF35BPitchControllerState();
    const frozenInitial = Object.freeze({ ...initial });
    const step1 = stepF35BPitchController(frozenInitial, makeInput());
    expect(step1.state.active).toBe(true);
    expect(step1.state.stepCount).toBe(1);

    const frozenStep1 = Object.freeze({ ...step1.state });
    const step2 = stepF35BPitchController(frozenStep1, makeInput({ elevatorAxis: -0.5 }));
    expect(step2.state.stepCount).toBe(2);
    expect(frozenStep1.stepCount).toBe(1);
  });

  it("uses positive-up CG Nz, negative-pull elevator, positive nose-up pitch-rate damping, and display-only pilotG", () => {
    // Engage at level 1 g first, then step with pull/push/q perturbations.
    const engaged = stepF35BPitchController(createF35BPitchControllerState(), makeInput()).state;
    const neutral = stepF35BPitchController(engaged, makeInput());
    const pull = stepF35BPitchController(engaged, makeInput({ elevatorAxis: -0.5 }));
    const push = stepF35BPitchController(engaged, makeInput({ elevatorAxis: 0.5 }));
    const noseUpRate = stepF35BPitchController(engaged, makeInput({ pitchRateRadS: 0.3 }));
    const diffPilotG = stepF35BPitchController(engaged, makeInput({ pilotG: 9.5 }));

    expect(pull.elevatorCmdNorm).toBeLessThan(neutral.elevatorCmdNorm);
    expect(push.elevatorCmdNorm).toBeGreaterThan(neutral.elevatorCmdNorm);
    expect(noseUpRate.elevatorCmdNorm).toBeGreaterThan(neutral.elevatorCmdNorm);

    // Pilot-location G is telemetry-only and never alters CG control output.
    expect(diffPilotG.elevatorCmdNorm).toBe(neutral.elevatorCmdNorm);
    expect(diffPilotG.state).toEqual(neutral.state);
    expect(diffPilotG.telemetry.pilotG).toBe(9.5);
  });

  it("prevents trim windup and sign reversal in vertical-accel near 90° bank, inverted, and unavailable attitude", () => {
    const levelSample = makeLocalAccelSample(1.0, 0, 0);
    const engaged = stepF35BPitchController(
      createF35BPitchControllerState(),
      makeInput({ pitchMode: "vertical-accel", localAcceleration: levelSample }),
    ).state;

    // Seed non-zero trim and confirm near-90° and inverted freeze trim instead of winding up.
    const seeded = { ...engaged, trimAlphaRad: 0.04 };
    for (const deg of [88, 90, 95, 180]) {
      const sample = makeLocalAccelSample(0.2, deg * DEG_TO_RAD, 0);
      const neutral = stepF35BPitchController(
        seeded,
        makeInput({
          pitchMode: "vertical-accel",
          nzCg: 0.2,
          localAcceleration: sample,
          elevatorAxis: 0,
        }),
      );
      const pull = stepF35BPitchController(
        seeded,
        makeInput({
          pitchMode: "vertical-accel",
          nzCg: 0.2,
          localAcceleration: sample,
          elevatorAxis: -0.5,
        }),
      );
      const push = stepF35BPitchController(
        seeded,
        makeInput({
          pitchMode: "vertical-accel",
          nzCg: 0.2,
          localAcceleration: sample,
          elevatorAxis: 0.5,
        }),
      );
      expect(neutral.telemetry.verticalAuthorityMode).toBe("body-normal-fallback");
      expect(neutral.telemetry.saturation.verticalAuthorityFallback).toBe(true);
      expect(neutral.telemetry.saturation.verticalAuthorityReversed).toBe(deg >= 90);
      expect(neutral.state.trimAlphaRad).toBe(seeded.trimAlphaRad);
      expect(pull.elevatorCmdNorm).toBeLessThan(neutral.elevatorCmdNorm);
      expect(push.elevatorCmdNorm).toBeGreaterThan(neutral.elevatorCmdNorm);
      expect(Number.isFinite(pull.elevatorCmdNorm)).toBe(true);
      expect(Number.isFinite(push.elevatorCmdNorm)).toBe(true);
    }

    // Unavailable localAcceleration -> null vertical telemetry + fallback + no trim windup.
    const unavailable = stepF35BPitchController(
      seeded,
      makeInput({
        pitchMode: "vertical-accel",
        nzCg: 0.5,
        localAcceleration: { available: false, sample: null },
      }),
    );
    expect(unavailable.telemetry.measuredVerticalG).toBeNull();
    expect(unavailable.telemetry.measuredHorizontalG).toBeNull();
    expect(unavailable.telemetry.verticalAuthority).toBeNull();
    expect(unavailable.telemetry.verticalAuthorityMode).toBe("body-normal-fallback");
    expect(unavailable.telemetry.saturation.verticalAuthorityFallback).toBe(true);
    expect(unavailable.state.trimAlphaRad).toBe(seeded.trimAlphaRad);
  });

  it("enforces single trim ownership and stands down cleanly for every inactive condition", () => {
    const activeStep = stepF35BPitchController(createF35BPitchControllerState(), makeInput());
    expect(activeStep.useExternalCommand).toBe(true);
    expect(activeStep.ownsPitchTrim).toBe(true);
    expect(activeStep.telemetry.inactiveReason).toBe("none");

    const cases: Array<[string, Partial<F35BPitchStepInput>, string]> = [
      ["legacy mode", { pitchMode: "legacy" }, "legacy-mode"],
      ["manual mode", { fbwEnabled: false }, "manual-mode"],
      ["STOVL pos > 0", { stovlPosNorm: 0.01 }, "stovl"],
      ["STOVL cmd > 0", { stovlCmdNorm: 0.1 }, "stovl"],
      ["our-ap owner", { owner: "our-ap" }, "autopilot"],
      ["ardupilot owner", { owner: "ardupilot" }, "autopilot"],
      ["on-ground WOW", { onGround: true }, "on-ground"],
      ["NaN nzCg", { nzCg: Number.NaN }, "invalid-input"],
      ["zero dt", { dtSec: 0 }, "invalid-input"],
      ["negative qbar", { qbarPsf: -1 }, "invalid-input"],
      ["zero weight", { weightLbs: 0 }, "invalid-input"],
    ];

    for (const [, overrides, expectedReason] of cases) {
      const out = stepF35BPitchController(activeStep.state, makeInput(overrides));
      expect(out.useExternalCommand).toBe(false);
      expect(out.ownsPitchTrim).toBe(false);
      expect(out.telemetry.active).toBe(false);
      expect(out.telemetry.inactiveReason).toBe(expectedReason);
      expect(out.telemetry.handoffOccurred).toBe(true);
      expect(out.state).toEqual(resetF35BPitchControllerState());
    }
  });

  it("performs exact bumpless handoff from active surfaces and on explicit reset", () => {
    // Coming from a 4.5 g Manual pull with surface at -0.42
    const handoffInput = makeInput({
      elevatorAxis: 0,
      nzCg: 4.5,
      alphaRad: 16 * DEG_TO_RAD,
      pitchRateRadS: 0.15,
      elevatorPosNorm: -0.42,
    });
    const entry = stepF35BPitchController(createF35BPitchControllerState(), handoffInput);
    expect(entry.telemetry.handoffOccurred).toBe(true);
    expect(entry.elevatorCmdNorm).toBeCloseTo(-0.42, 5);

    // Partial low-qbar handoff (qbar = 30 psf -> qbarAuthority = 0.5) is also bumpless
    const lowQEntry = stepF35BPitchController(
      createF35BPitchControllerState(),
      makeInput({ qbarPsf: 30, nzCg: 0.7, alphaRad: 12 * DEG_TO_RAD, elevatorPosNorm: -0.25 }),
    );
    expect(lowQEntry.telemetry.qbarAuthority).toBeCloseTo(0.5, 6);
    expect(lowQEntry.elevatorCmdNorm).toBeCloseTo(-0.25, 5);

    // Explicit reset mid-flight re-triggers bumpless handoff and resets stepCount to 1
    const steady = stepF35BPitchController(entry.state, makeInput({ elevatorPosNorm: -0.15 }));
    const resetStep = stepF35BPitchController(
      steady.state,
      makeInput({ reset: true, elevatorPosNorm: -0.15 }),
    );
    expect(resetStep.telemetry.handoffOccurred).toBe(true);
    expect(resetStep.state.stepCount).toBe(1);
    expect(resetStep.elevatorCmdNorm).toBeCloseTo(-0.15, 5);
  });

  it("handles saturation anti-windup and low dynamic pressure authority fade", () => {
    // 1. Alpha-max saturation anti-windup: hold large +gError at alphaMax -> trim must not wind up further
    let state = stepF35BPitchController(
      createF35BPitchControllerState(),
      makeInput({ qbarPsf: 70, nzCg: 1.5, alphaRad: 23.5 * DEG_TO_RAD, elevatorPosNorm: -0.4 }),
    ).state;
    // Push targetAlphaRad past alphaMaxRad using high trimAlphaRad
    state = { ...state, trimAlphaRad: 8 * DEG_TO_RAD };
    const beforeTrim = state.trimAlphaRad;
    const satPull = stepF35BPitchController(
      state,
      makeInput({
        elevatorAxis: -1,
        qbarPsf: 70,
        nzCg: 1.5,
        alphaRad: 23.5 * DEG_TO_RAD,
        elevatorPosNorm: -0.4,
      }),
    );
    expect(satPull.telemetry.saturation.alphaMaxLimited).toBe(true);
    expect(satPull.telemetry.targetAlphaRad).toBeLessThanOrEqual(DEFAULT_F35B_PITCH_CONFIG.alphaMaxRad);
    expect(satPull.state.trimAlphaRad).toBeLessThanOrEqual(beforeTrim);

    // 2. Actuator rate-saturation anti-windup: command lags physical surface by > rateSatThresholdNorm
    const rateSatBase = stepF35BPitchController(createF35BPitchControllerState(), makeInput()).state;
    const rateSatStep = stepF35BPitchController(
      rateSatBase,
      makeInput({
        elevatorAxis: -0.8,
        nzCg: 1.0,
        alphaRad: 0.05,
        elevatorPosNorm: 0.5, // surface lagging far behind negative pull command
      }),
    );
    expect(rateSatStep.telemetry.saturation.rateLimited).toBe(true);
    expect(rateSatStep.state.trimAlphaRad).toBe(rateSatBase.trimAlphaRad);

    // 3. Output limit clamp at ±outputLimitNorm
    const extreme = stepF35BPitchController(
      rateSatBase,
      makeInput({ elevatorAxis: -1, nzCg: -2, alphaRad: -0.15, pitchRateRadS: -2.0 }),
    );
    expect(extreme.telemetry.saturation.outputLimited).toBe(true);
    expect(Math.abs(extreme.elevatorCmdNorm)).toBeLessThanOrEqual(DEFAULT_F35B_PITCH_CONFIG.outputLimitNorm);

    // 4. Low dynamic pressure fade & trim bleed at zero authority
    const lowQState = {
      ...rateSatBase,
      trimAlphaRad: 0.1,
    };
    const zeroQ = stepF35BPitchController(lowQState, makeInput({ qbarPsf: 5, vtFps: 40, elevatorAxis: -0.5 }));
    expect(zeroQ.telemetry.qbarAuthority).toBe(0);
    expect(zeroQ.telemetry.saturation.lowQbar).toBe(true);
    expect(Math.abs(zeroQ.state.trimAlphaRad)).toBeLessThan(0.1);
    expect(Math.abs(zeroQ.elevatorCmdNorm)).toBeLessThanOrEqual(1);
  });
});

describe("F-35B pitch controller closed-loop synthetic plant behavior", () => {
  it("tracks earth-relative vertical-accel in level flight, 60° coordinated bank, and across 30/60/120 Hz", () => {
    // 1. Coordinated 60° bank with centered stick -> holds ~2.0 g normal, ~0 g vertical, ~1.732 g horizontal.
    const bank60 = runSyntheticPlant({
      durationSec: 5.0,
      dtSec: 1 / 60,
      pitchMode: "vertical-accel",
      bankRad: 60 * DEG_TO_RAD,
      elevatorAt: () => 0,
    });
    const steady60 = bank60.filter((s) => s.t >= 3.0);
    for (const s of steady60) {
      expect(s.requestedVerticalG).toBe(0);
      expect(Math.abs(s.measuredG - 2.0)).toBeLessThan(0.12);
      expect(Math.abs(s.measuredVerticalG!)).toBeLessThan(0.08);
      expect(Math.abs(s.measuredHorizontalG! - Math.sqrt(3))).toBeLessThan(0.12);
    }

    // 2. Pull -> push -> release across all supported profile physics rates (30, 60, 120 Hz).
    for (const hz of [30, 60, 120]) {
      const sim = runSyntheticPlant({
        durationSec: 7.5,
        dtSec: 1 / hz,
        pitchMode: "vertical-accel",
        elevatorAt: (t) => (t >= 0.8 && t < 2.2 ? -0.5 : t >= 2.2 && t < 3.6 ? 0.5 : 0),
      });
      const pullPeak = Math.max(...sim.filter((s) => s.t >= 1.2 && s.t <= 2.2).map((s) => s.measuredVerticalG!));
      const pushMin = Math.min(...sim.filter((s) => s.t >= 2.6 && s.t <= 3.6).map((s) => s.measuredVerticalG!));
      expect(pullPeak).toBeGreaterThan(2.5);
      expect(pushMin).toBeLessThan(-1.5);
      for (const s of sim.filter((p) => p.t >= 6.0)) {
        expect(Math.abs(s.measuredVerticalG!)).toBeLessThanOrEqual(0.1);
      }
    }
  });

  it("tracks pull, push, hold, and settles within ±0.1 g of +1 g within 3 s on release", () => {
    const pullSim = runSyntheticPlant({
      durationSec: 7.5,
      elevatorAt: (t) => (t >= 1.0 && t < 3.0 ? -0.5 : 0), // +4 g pull
    });
    const holdSlice = pullSim.filter((s) => s.t >= 2.2 && s.t <= 2.95);
    const holdMean = holdSlice.reduce((a, s) => a + s.measuredG, 0) / holdSlice.length;
    expect(Math.abs(holdMean - 4.0)).toBeLessThan(0.2);

    const postRelease = pullSim.filter((s) => s.t >= 6.0);
    for (const s of postRelease) {
      expect(Math.abs(s.measuredG - 1.0)).toBeLessThanOrEqual(0.1);
    }

    const pushSim = runSyntheticPlant({
      durationSec: 7.0,
      elevatorAt: (t) => (t >= 1.0 && t < 2.5 ? 0.5 : 0), // -1 g push
    });
    const pushHold = pushSim.filter((s) => s.t >= 2.0 && s.t <= 2.45);
    const pushMean = pushHold.reduce((a, s) => a + s.measuredG, 0) / pushHold.length;
    expect(pushMean).toBeLessThan(-0.7);
    for (const s of pushSim.filter((p) => p.t >= 5.5)) {
      expect(Math.abs(s.measuredG - 1.0)).toBeLessThanOrEqual(0.1);
    }
  });

  it("clamps unreachable G target at low dynamic pressure and recovers cleanly on release", () => {
    const sim = runSyntheticPlant({
      durationSec: 7.5,
      qbarPsf: 85,
      vtFps: 300,
      mach: 0.28,
      elevatorAt: (t) => (t >= 1.0 && t < 3.0 ? -1.0 : 0), // requests +7 g, aerodynamically capped
    });
    expect(sim.some((s) => s.gLimited)).toBe(true);
    const maxAlpha = Math.max(...sim.map((s) => s.actualAlphaDeg));
    expect(maxAlpha).toBeLessThan(26);
    for (const s of sim.filter((p) => p.t >= 6.0)) {
      expect(Math.abs(s.measuredG - 1.0)).toBeLessThanOrEqual(0.1);
    }
  });

  it("handles keyboard smooth shaping, spring deadzone, varied speeds/weights, and 60° banked 1 g release", () => {
    const kbSim = runSyntheticPlant({
      durationSec: 7.5,
      useKeyboardSmooth: true,
      elevatorAt: (t) => (t >= 1.0 && t < 2.5 ? -1 : 0),
    });
    expect(Math.max(...kbSim.map((s) => s.measuredG))).toBeGreaterThan(3.5);
    for (const s of kbSim.filter((p) => p.t >= 5.5)) {
      expect(Math.abs(s.measuredG - 1.0)).toBeLessThanOrEqual(0.1);
    }

    const springSim = runSyntheticPlant({
      durationSec: 7.0,
      axisDeadzone: 0.08,
      elevatorAt: (t) => (t < 1.0 ? 0.05 : t < 2.5 ? -0.54 : -0.04),
    });
    for (const s of springSim.filter((p) => p.t < 1.0 || p.t >= 2.5)) {
      expect(s.requestedG).toBe(1);
    }
    for (const s of springSim.filter((p) => p.t >= 5.5)) {
      expect(Math.abs(s.measuredG - 1.0)).toBeLessThanOrEqual(0.1);
    }

    const heavyHighSpeed = runSyntheticPlant({
      durationSec: 7.0,
      qbarPsf: 700,
      vtFps: 850,
      mach: 0.8,
      weightLbs: 50_000,
      elevatorAt: (t) => (t >= 1.0 && t < 2.5 ? -0.333 : 0),
    });
    for (const s of heavyHighSpeed.filter((p) => p.t >= 5.5)) {
      expect(Math.abs(s.measuredG - 1.0)).toBeLessThanOrEqual(0.1);
    }

    const bankedSim = runSyntheticPlant({
      durationSec: 7.0,
      bankRad: 60 * DEG_TO_RAD,
      elevatorAt: (t) => (t >= 0.5 && t < 2.0 ? -(1 / 6) : 0),
    });
    for (const s of bankedSim.filter((p) => p.t >= 5.0)) {
      expect(Math.abs(s.measuredG - 1.0)).toBeLessThanOrEqual(0.1);
    }
  });

  it("carries requested, feasible, and measured vertical acceleration telemetry without turning missing data into zero", () => {
    const initial = createF35BPitchControllerState();

    // Missing / unavailable localAcceleration snapshot -> null (distinct from 0).
    const omitted = stepF35BPitchController(initial, makeInput());
    expect(omitted.telemetry.requestedVerticalG).toBeNull();
    expect(omitted.telemetry.feasibleVerticalG).toBeNull();
    expect(omitted.telemetry.measuredVerticalG).toBeNull();
    expect(omitted.telemetry.measuredHorizontalG).toBeNull();

    const unavailable = stepF35BPitchController(initial, makeInput({
      localAcceleration: { available: false, sample: null },
      measuredVerticalG: 0.5, // ignored when explicit localAcceleration reading is unavailable
    }));
    expect(unavailable.telemetry.measuredVerticalG).toBeNull();
    expect(unavailable.telemetry.measuredHorizontalG).toBeNull();

    // Available snapshot shared with G-forces display -> preserves exact values, including 0.
    const available = stepF35BPitchController(initial, makeInput({
      requestedVerticalG: 1.5,
      feasibleVerticalG: 1.25,
      localAcceleration: { available: true, sample: { verticalG: 0, horizontalG: 1.732 } },
    }));
    expect(available.telemetry.requestedVerticalG).toBe(1.5);
    expect(available.telemetry.feasibleVerticalG).toBe(1.25);
    expect(available.telemetry.measuredVerticalG).toBe(0);
    expect(available.telemetry.measuredHorizontalG).toBeCloseTo(1.732, 6);

    // Inactive (Legacy) bypass still forwards telemetry from the same accepted-step snapshot.
    const legacy = stepF35BPitchController(available.state, makeInput({
      pitchMode: "legacy",
      requestedVerticalG: 0,
      feasibleVerticalG: 0,
      localAcceleration: { available: true, sample: { verticalG: -0.4, horizontalG: 0.1 } },
    }));
    expect(legacy.telemetry.active).toBe(false);
    expect(legacy.telemetry.requestedVerticalG).toBe(0);
    expect(legacy.telemetry.feasibleVerticalG).toBe(0);
    expect(legacy.telemetry.measuredVerticalG).toBe(-0.4);
    expect(legacy.telemetry.measuredHorizontalG).toBe(0.1);
  });
});
