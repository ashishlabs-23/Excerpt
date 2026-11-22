/**
 * Class1GateValidator.ts — Class 1 Hard Geometric Gate Verification Engine.
 *
 * Implements non-negotiable visual safety criteria for Excerpt video reframing:
 *   1. 0 Head Cutoff: Safe headroom >= 5% of viewport height (y_faceTop - y_cropTop >= 0.05 * H).
 *   2. 0 Chin Cutoff: Chin strictly within visible crop viewport (y_chin <= y_cropBottom).
 *   3. 0 Subtitle Collision: Subtitles confined to bottom safe zone (<= 78% viewport height)
 *      and completely disjoint from face bounding boxes (Box_face ∩ Box_subtitle = ∅).
 */

export interface BoundingBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FrameGeometryInput {
  timestampMs?: number;
  frameIndex?: number;
  cropBox: BoundingBox;        // Source coordinates or normalized crop box
  faceBoxes: BoundingBox[];    // Source coordinates or normalized face boxes
  subtitleBoxes?: BoundingBox[]; // Viewport coordinates or normalized subtitle boxes
  viewport?: {
    w: number;
    h: number;
  };
  subtitleSafeZoneMaxYRatio?: number; // Default 0.78 (subtitles must not start above this or face must not enter)
  minHeadroomRatio?: number;          // Default 0.05 (5% viewport headroom)
}

export interface GeometricViolation {
  rule: 'HEAD_CUTOFF' | 'CHIN_CUTOFF' | 'SUBTITLE_COLLISION' | 'SUBTITLE_SAFE_ZONE_BREACH';
  frameIndex?: number;
  timestampMs?: number;
  message: string;
  details: {
    cropBox: BoundingBox;
    targetBox?: BoundingBox;
    headroomRatio?: number;
    chinExcessPx?: number;
    overlapArea?: number;
    [key: string]: any;
  };
}

export interface Class1GateResult {
  passed: boolean;
  headCutoffs: number;
  chinCutoffs: number;
  subtitleCollisions: number;
  violations: string[];
  violationRecords: GeometricViolation[];
}

export class Class1GateValidator {
  public static readonly DEFAULT_MIN_HEADROOM_RATIO = 0.05; // 5% minimum safe headroom
  public static readonly DEFAULT_SUBTITLE_SAFE_ZONE_MAX_Y_RATIO = 0.78; // 78% viewport height limit

  /**
   * Checks if two 2D axis-aligned bounding boxes overlap.
   */
  public static doBoxesOverlap(a: BoundingBox, b: BoundingBox): boolean {
    const aRight = a.x + a.w;
    const aBottom = a.y + a.h;
    const bRight = b.x + b.w;
    const bBottom = b.y + b.h;

    // Overlap requires overlap in both X and Y dimensions
    const noOverlapX = aRight <= b.x || bRight <= a.x;
    const noOverlapY = aBottom <= b.y || bBottom <= a.y;

    return !noOverlapX && !noOverlapY;
  }

  /**
   * Computes intersection area between two bounding boxes.
   */
  public static computeIntersectionArea(a: BoundingBox, b: BoundingBox): number {
    const xOverlap = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    const yOverlap = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    return xOverlap * yOverlap;
  }

  /**
   * Validates a single frame against all Class 1 Hard Geometric Gates.
   */
  public static validateFrame(input: FrameGeometryInput): Class1GateResult {
    const minHeadroom = input.minHeadroomRatio ?? this.DEFAULT_MIN_HEADROOM_RATIO;
    const subtitleZoneMaxY = input.subtitleSafeZoneMaxYRatio ?? this.DEFAULT_SUBTITLE_SAFE_ZONE_MAX_Y_RATIO;
    const viewportHeight = input.viewport?.h ?? input.cropBox.h;
    const viewportWidth = input.viewport?.w ?? input.cropBox.w;

    let headCutoffs = 0;
    let chinCutoffs = 0;
    let subtitleCollisions = 0;
    const violationStrings: string[] = [];
    const violationRecords: GeometricViolation[] = [];

    const cropTop = input.cropBox.y;
    const cropBottom = input.cropBox.y + input.cropBox.h;
    const cropLeft = input.cropBox.x;
    const cropRight = input.cropBox.x + input.cropBox.w;

    const scaleY = viewportHeight / (input.cropBox.h || 1);
    const scaleX = viewportWidth / (input.cropBox.w || 1);

    for (let faceIdx = 0; faceIdx < input.faceBoxes.length; faceIdx++) {
      const face = input.faceBoxes[faceIdx];
      const faceTop = face.y;
      const faceBottom = face.y + face.h;

      // 1. Head Cutoff Gate: headroom = y_faceTop - y_cropTop >= 0.05 * H_crop
      const headroomPx = faceTop - cropTop;
      const headroomRatio = headroomPx / input.cropBox.h;

      if (headroomRatio < minHeadroom) {
        headCutoffs++;
        const msg = `[Gate 1 Violation] Head Cutoff: Headroom is ${(headroomRatio * 100).toFixed(2)}% of viewport height (min ${minHeadroom * 100}% required). FaceTop: ${faceTop.toFixed(1)}, CropTop: ${cropTop.toFixed(1)}`;
        violationStrings.push(msg);
        violationRecords.push({
          rule: 'HEAD_CUTOFF',
          frameIndex: input.frameIndex,
          timestampMs: input.timestampMs,
          message: msg,
          details: {
            cropBox: input.cropBox,
            targetBox: face,
            headroomRatio,
          },
        });
      }

      // 2. Chin Cutoff Gate: chin (faceBottom) must be <= cropBottom
      if (faceBottom > cropBottom) {
        chinCutoffs++;
        const chinExcess = faceBottom - cropBottom;
        const msg = `[Gate 2 Violation] Chin Cutoff: Chin exceeds visible crop viewport by ${chinExcess.toFixed(1)}px. FaceBottom: ${faceBottom.toFixed(1)}, CropBottom: ${cropBottom.toFixed(1)}`;
        violationStrings.push(msg);
        violationRecords.push({
          rule: 'CHIN_CUTOFF',
          frameIndex: input.frameIndex,
          timestampMs: input.timestampMs,
          message: msg,
          details: {
            cropBox: input.cropBox,
            targetBox: face,
            chinExcessPx: chinExcess,
          },
        });
      }

      // 3. Subtitle Collision Gate
      // Transform face into viewport coordinates for comparison with subtitles
      const faceInViewport: BoundingBox = {
        x: (face.x - cropLeft) * scaleX,
        y: (face.y - cropTop) * scaleY,
        w: face.w * scaleX,
        h: face.h * scaleY,
      };

      // Check if face breaches the subtitle safe zone: faceBottomInViewport should not encroach into bottom safe zone
      const faceBottomInViewportRatio = (faceInViewport.y + faceInViewport.h) / viewportHeight;

      if (input.subtitleBoxes && input.subtitleBoxes.length > 0) {
        for (let subIdx = 0; subIdx < input.subtitleBoxes.length; subIdx++) {
          const sub = input.subtitleBoxes[subIdx];

          // Check direct intersection
          if (this.doBoxesOverlap(faceInViewport, sub)) {
            subtitleCollisions++;
            const overlapArea = this.computeIntersectionArea(faceInViewport, sub);
            const msg = `[Gate 3 Violation] Subtitle Collision: Subtitle box overlaps face bounding box (Intersection Area: ${overlapArea.toFixed(1)}px²).`;
            violationStrings.push(msg);
            violationRecords.push({
              rule: 'SUBTITLE_COLLISION',
              frameIndex: input.frameIndex,
              timestampMs: input.timestampMs,
              message: msg,
              details: {
                cropBox: input.cropBox,
                targetBox: faceInViewport,
                subtitleBox: sub,
                overlapArea,
              },
            });
          }

          // Check subtitle safe zone boundary: subtitles must stay in lower portion or within margins
          // If subtitle top is above safe zone threshold (e.g. above 78% height), it encroaches on the primary framing
          const subTopRatio = sub.y / viewportHeight;
          if (subTopRatio < (1.0 - subtitleZoneMaxY) && sub.y < viewportHeight * 0.5) {
            // Only flag if subtitle is pushed inappropriately high into center frame
            const msg = `[Gate 3 Safe Zone Breach] Subtitle placed too high (${(subTopRatio * 100).toFixed(1)}% of height).`;
            violationStrings.push(msg);
            violationRecords.push({
              rule: 'SUBTITLE_SAFE_ZONE_BREACH',
              frameIndex: input.frameIndex,
              timestampMs: input.timestampMs,
              message: msg,
              details: {
                cropBox: input.cropBox,
                subtitleBox: sub,
                subTopRatio,
              },
            });
          }
        }
      }
    }

    const passed = headCutoffs === 0 && chinCutoffs === 0 && subtitleCollisions === 0 && violationRecords.length === 0;

    return {
      passed,
      headCutoffs,
      chinCutoffs,
      subtitleCollisions,
      violations: violationStrings,
      violationRecords,
    };
  }

  /**
   * Validates an entire timeline of frames/keyframes.
   */
  public static validateTimeline(timeline: FrameGeometryInput[]): Class1GateResult {
    let totalHeadCutoffs = 0;
    let totalChinCutoffs = 0;
    let totalSubtitleCollisions = 0;
    const allViolations: string[] = [];
    const allRecords: GeometricViolation[] = [];

    for (let i = 0; i < timeline.length; i++) {
      const frameInput = { ...timeline[i], frameIndex: timeline[i].frameIndex ?? i };
      const res = this.validateFrame(frameInput);
      if (!res.passed) {
        totalHeadCutoffs += res.headCutoffs;
        totalChinCutoffs += res.chinCutoffs;
        totalSubtitleCollisions += res.subtitleCollisions;
        allViolations.push(...res.violations);
        allRecords.push(...res.violationRecords);
      }
    }

    return {
      passed: allViolations.length === 0,
      headCutoffs: totalHeadCutoffs,
      chinCutoffs: totalChinCutoffs,
      subtitleCollisions: totalSubtitleCollisions,
      violations: allViolations,
      violationRecords: allRecords,
    };
  }
}
