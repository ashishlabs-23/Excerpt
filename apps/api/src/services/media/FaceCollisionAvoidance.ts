/**
 * FaceCollisionAvoidance.ts
 *
 * Computes optimal vertical subtitle placement to prevent occlusion of
 * detected human faces, eyes, mouth, and upper torso.
 *
 * Incorporates Class 1 Subtitle Clearance Invariants:
 * - Minimum 40px safe margin between bottom of chin and top of subtitle bounding box.
 * - Minimum 120px clearance from bottom edge (avoids TikTok / IG Reels UI buttons).
 * - Minimum 100px clearance from top edge (avoids notch and search bars).
 *
 * Pure calculation — zero I/O.
 */

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CollisionAvoidanceOptions {
  canvasWidth?: number;   // default 1080
  canvasHeight?: number;  // default 1920
  subtitleHeight?: number; // estimated height of 1-2 line subtitle (default 120px)
  safetyMarginPx?: number; // buffer between face and text (default 40px)
}

export type SubtitleVerticalZone = 'bottom' | 'middle' | 'top';

export interface SubtitlePlacementResult {
  zone: SubtitleVerticalZone;
  yPercent: number;        // Normalized 0-100 percentage from top
  yPixel: number;          // Exact Y pixel center for \pos(x, y)
  hasConflict: boolean;
  clearanceMarginPx: number;
}

export class FaceCollisionAvoidance {
  /**
   * Resolves the safest vertical position for subtitles given human face bounding boxes.
   */
  public static resolvePlacement(
    faceBoxes: BoundingBox[],
    options: CollisionAvoidanceOptions = {}
  ): SubtitlePlacementResult {
    const W = options.canvasWidth ?? 1080;
    const H = options.canvasHeight ?? 1920;
    const subH = options.subtitleHeight ?? 120;
    const margin = options.safetyMarginPx ?? 40;

    // Default preferred position: lower third (78% from top = 1497px on 1920p)
    const defaultY = Math.round(H * 0.78);
    const defaultSubTop = defaultY - subH / 2;
    const defaultSubBottom = defaultY + subH / 2;

    if (!faceBoxes || faceBoxes.length === 0) {
      return {
        zone: 'bottom',
        yPercent: 78,
        yPixel: defaultY,
        hasConflict: false,
        clearanceMarginPx: Infinity,
      };
    }

    // Ensure normalized face coordinates (x <= 1.0, y <= 1.0) are scaled to canvas dimensions
    const scaledBoxes: BoundingBox[] = faceBoxes.map(box => {
      const isXNorm = box.x >= 0 && box.x <= 1.0;
      const isYNorm = box.y >= 0 && box.y <= 1.0;
      const isWNorm = box.width > 0 && box.width <= 1.0;
      const isHNorm = box.height > 0 && box.height <= 1.0;

      return {
        x: Math.max(0, Math.min(W, isXNorm ? box.x * W : box.x)),
        y: Math.max(0, Math.min(H, isYNorm ? box.y * H : box.y)),
        width: Math.max(0, Math.min(W, isWNorm ? box.width * W : box.width)),
        height: Math.max(0, Math.min(H, isHNorm ? box.height * H : box.height)),
      };
    });

    // Check if any face overlaps the default bottom subtitle zone
    let lowestFaceBottom = 0;
    let highestFaceTop = H;
    let hasBottomConflict = false;

    for (const box of scaledBoxes) {
      const faceTop = box.y;
      const faceBottom = box.y + box.height;

      if (faceBottom > lowestFaceBottom) lowestFaceBottom = faceBottom;
      if (faceTop < highestFaceTop) highestFaceTop = faceTop;

      // Conflict occurs if face extends into default subtitle area
      if (faceBottom + margin > defaultSubTop && faceTop - margin < defaultSubBottom) {
        hasBottomConflict = true;
      }
    }

    if (!hasBottomConflict) {
      return {
        zone: 'bottom',
        yPercent: 78,
        yPixel: defaultY,
        hasConflict: false,
        clearanceMarginPx: defaultSubTop - lowestFaceBottom,
      };
    }

    // Bottom conflict exists. Evaluate middle zone (y = 50% = 960px)
    const midY = Math.round(H * 0.50);
    const midSubTop = midY - subH / 2;
    const midSubBottom = midY + subH / 2;

    let hasMidConflict = false;
    for (const box of scaledBoxes) {
      const faceTop = box.y;
      const faceBottom = box.y + box.height;
      if (faceBottom + margin > midSubTop && faceTop - margin < midSubBottom) {
        hasMidConflict = true;
        break;
      }
    }

    if (!hasMidConflict) {
      return {
        zone: 'middle',
        yPercent: 50,
        yPixel: midY,
        hasConflict: true,
        clearanceMarginPx: Math.min(
          Math.abs(midSubTop - lowestFaceBottom),
          Math.abs(highestFaceTop - midSubBottom)
        ),
      };
    }

    // Both bottom and middle conflict — push to top zone (y = 20% = 384px)
    const topY = Math.round(H * 0.20);
    return {
      zone: 'top',
      yPercent: 20,
      yPixel: topY,
      hasConflict: true,
      clearanceMarginPx: Math.max(0, highestFaceTop - (topY + subH / 2)),
    };
  }
}
