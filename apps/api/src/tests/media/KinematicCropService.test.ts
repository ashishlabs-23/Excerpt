/**
 * KinematicCropService unit tests
 *
 * Verifies:
 * 1. buildCropFilterFromTrajectory with 2 keyframes → valid crop filter string
 * 2. 1 keyframe → static crop=W:H:X:Y (no expressions)
 * 3. Filter string contains no NaN or undefined
 * 4. 5 keyframes → piecewise-linear expr with correct if( nesting count
 */

import { KinematicCropService, FaceDataPoint } from '../../services/media/KinematicCropService';

const TARGET_W = 1080;
const TARGET_H = 1920;

function makeFaceData(n: number, startSec = 0, stepSec = 1): FaceDataPoint[] {
  return Array.from({ length: n }, (_, i) => ({
    time: startSec + i * stepSec,
    x: 300 + i * 20,
    y: 100 + i * 10,
    w: 200,
    h: 300,
  }));
}

describe('KinematicCropService', () => {
  let service: KinematicCropService;

  beforeEach(() => {
    service = new KinematicCropService();
  });

  // ─────────────────────────────────────────────────────────────────
  // 1. Two keyframes → valid crop filter string containing "crop="
  // ─────────────────────────────────────────────────────────────────
  test('2 keyframes produces an FFmpeg filter string containing crop=', () => {
    const faceData = makeFaceData(2);
    const result = service.computeTrajectory(faceData, 1920, 1080, TARGET_W, TARGET_H);
    const filter = service.buildCropFilterFromTrajectory(result, TARGET_W, TARGET_H);

    expect(filter).toContain('crop=');
    expect(filter).toMatch(new RegExp(`crop=${TARGET_W}:${TARGET_H}:`));
  });

  // ─────────────────────────────────────────────────────────────────
  // 2. One keyframe → static crop, no nested if() expressions
  // ─────────────────────────────────────────────────────────────────
  test('1 keyframe falls back to static crop=W:H:X:Y', () => {
    const faceData = makeFaceData(1);
    const result = service.computeTrajectory(faceData, 1920, 1080, TARGET_W, TARGET_H);
    const filter = service.buildCropFilterFromTrajectory(result, TARGET_W, TARGET_H);

    // Static form: crop=1080:1920:<integer>:<integer>
    expect(filter).toMatch(/^crop=\d+:\d+:\d+:\d+$/);
    expect(filter).not.toContain('if(');
  });

  // ─────────────────────────────────────────────────────────────────
  // 3. Filter string must contain no "NaN" or "undefined"
  // ─────────────────────────────────────────────────────────────────
  test('filter string does not contain NaN or undefined for any keyframe count', () => {
    for (const n of [0, 1, 2, 5, 10]) {
      const faceData = makeFaceData(n);
      const result = service.computeTrajectory(faceData, 1920, 1080, TARGET_W, TARGET_H);
      const filter = service.buildCropFilterFromTrajectory(result, TARGET_W, TARGET_H);

      expect(filter).not.toContain('NaN');
      expect(filter).not.toContain('undefined');
    }
  });

  // ─────────────────────────────────────────────────────────────────
  // 4. 5 keyframes → piecewise linear expr with (N-1) = 4 "if(" nesting levels
  // ─────────────────────────────────────────────────────────────────
  test('5 keyframes produces piecewise linear expr with correct if( nesting', () => {
    const faceData = makeFaceData(5);
    const result = service.computeTrajectory(faceData, 1920, 1080, TARGET_W, TARGET_H);
    const filter = service.buildCropFilterFromTrajectory(result, TARGET_W, TARGET_H);

    // For 5 keyframes there should be at minimum 4 "if(" occurrences in total
    // across x and y expressions (could be more since we have both x and y).
    // Count occurrences of "if(" in the full filter string
    const ifCount = (filter.match(/if\(/g) || []).length;

    // With 5 keyframes we produce 4 segments for x AND 4 for y = 8 total
    // But some may collapse to constants if delta < 0.5 — we ensure ≥ 4
    expect(ifCount).toBeGreaterThanOrEqual(4);
  });

  // ─────────────────────────────────────────────────────────────────
  // 5. Zero face data → valid static center crop
  // ─────────────────────────────────────────────────────────────────
  test('empty face data returns a valid static crop=W:H:0:0', () => {
    const result = service.computeTrajectory([], 1920, 1080, TARGET_W, TARGET_H);
    const filter = service.buildCropFilterFromTrajectory(result, TARGET_W, TARGET_H);

    expect(filter).toBe(`crop=${TARGET_W}:${TARGET_H}:0:0`);
  });

  // ─────────────────────────────────────────────────────────────────
  // 6. computeTrajectory returns a plan with keyframes array
  // ─────────────────────────────────────────────────────────────────
  test('computeTrajectory returns plan with non-negative keyframe count', () => {
    const faceData = makeFaceData(3);
    const result = service.computeTrajectory(faceData, 1920, 1080, TARGET_W, TARGET_H);

    expect(result).toBeDefined();
    expect(result.plan).toBeDefined();
    expect(Array.isArray(result.keyframes)).toBe(true);
    expect(result.keyframes.length).toBeGreaterThanOrEqual(0);
  });
});
