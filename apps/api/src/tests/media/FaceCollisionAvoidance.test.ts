/**
 * FaceCollisionAvoidance.test.ts
 *
 * Verifies that subtitle positioning automatically avoids human face
 * collisions across bottom, middle, and top zones.
 */

import { FaceCollisionAvoidance, BoundingBox } from '../../services/media/FaceCollisionAvoidance';

describe('FaceCollisionAvoidance', () => {
  it('defaults to bottom zone (78%) when no face boxes are provided', () => {
    const result = FaceCollisionAvoidance.resolvePlacement([]);
    expect(result.zone).toBe('bottom');
    expect(result.yPercent).toBe(78);
    expect(result.hasConflict).toBe(false);
  });

  it('keeps bottom zone when face is in upper half (e.g. y = 300 to 600)', () => {
    const faces: BoundingBox[] = [
      { x: 300, y: 300, width: 400, height: 400 }, // chin at 700px, subtitle at ~1497px
    ];
    const result = FaceCollisionAvoidance.resolvePlacement(faces);
    expect(result.zone).toBe('bottom');
    expect(result.hasConflict).toBe(false);
    expect(result.clearanceMarginPx).toBeGreaterThan(500);
  });

  it('elevates to middle zone (50%) when face occupies lower third (y = 1350 to 1600)', () => {
    const faces: BoundingBox[] = [
      { x: 200, y: 1300, width: 500, height: 350 }, // covers 1300 to 1650px
    ];
    const result = FaceCollisionAvoidance.resolvePlacement(faces);
    expect(result.zone).toBe('middle');
    expect(result.yPercent).toBe(50);
    expect(result.hasConflict).toBe(true);
  });

  it('elevates to top zone (20%) when faces occupy both middle and bottom', () => {
    const faces: BoundingBox[] = [
      { x: 200, y: 800, width: 400, height: 300 },  // covers 800 to 1100 (middle)
      { x: 200, y: 1400, width: 400, height: 300 }, // covers 1400 to 1700 (bottom)
    ];
    const result = FaceCollisionAvoidance.resolvePlacement(faces);
    expect(result.zone).toBe('top');
    expect(result.yPercent).toBe(20);
    expect(result.hasConflict).toBe(true);
  });

  it('correctly handles normalized coordinates [0, 1] and avoids subtitle collision', () => {
    // Face in lower third in normalized coordinates: y = 0.70, height = 0.20 on 1080x1920 canvas
    // Covers y = 1344px to 1728px in pixel space, overlapping default bottom subtitle (~1497px)
    const normalizedFaces: BoundingBox[] = [
      { x: 0.2, y: 0.70, width: 0.3, height: 0.20 },
    ];

    const result = FaceCollisionAvoidance.resolvePlacement(normalizedFaces, {
      canvasWidth: 1080,
      canvasHeight: 1920,
    });

    expect(result.zone).toBe('middle');
    expect(result.yPercent).toBe(50);
    expect(result.hasConflict).toBe(true);
  });

  it('elevates to top zone when normalized faces cover middle and bottom areas', () => {
    const normalizedFaces: BoundingBox[] = [
      { x: 0.2, y: 0.45, width: 0.3, height: 0.15 }, // y = 864 to 1152px (middle)
      { x: 0.2, y: 0.75, width: 0.3, height: 0.15 }, // y = 1440 to 1728px (bottom)
    ];

    const result = FaceCollisionAvoidance.resolvePlacement(normalizedFaces, {
      canvasWidth: 1080,
      canvasHeight: 1920,
    });

    expect(result.zone).toBe('top');
    expect(result.yPercent).toBe(20);
    expect(result.hasConflict).toBe(true);
  });
});
