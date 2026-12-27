import {
  AutoFlipKinematicEngine,
  AutoFlipPerceptionFrame,
} from '../director/AutoFlipKinematicEngine';

describe('AutoFlipKinematicEngine (Google AutoFlip CVPR 2020)', () => {
  it('handles empty input gracefully', () => {
    const plan = AutoFlipKinematicEngine.planReframing([], 1920, 1080);
    expect(plan.keyframes).toHaveLength(0);
    expect(plan.shotCount).toBe(0);
    expect(plan.totalDurationMs).toBe(0);
  });

  it('handles single frame input with CUT mode and dynamic vertical headroom scaling', () => {
    const singleFrame: AutoFlipPerceptionFrame[] = [{
      timestampMs: 0,
      faces: [{
        bbox: { x: 500, y: 200, width: 200, height: 200 },
        confidence: 0.95,
        isSpeaking: true,
      }],
    }];

    const plan = AutoFlipKinematicEngine.planReframing(singleFrame, 1920, 1080, {
      targetWidth: 1080,
      targetHeight: 1920,
    });

    expect(plan.keyframes).toHaveLength(1);
    expect(plan.keyframes[0].cameraMode).toBe('CUT');
    // With default opticalScale = 1.20: cropH = round(1080 / 1.20) = 900 < 1080
    // cropW = round(900 * 1080 / 1920) = 506
    expect(plan.keyframes[0].cropBox.width).toBe(506);
    expect(plan.keyframes[0].cropBox.height).toBe(900);
    expect(plan.keyframes[0].cropBox.height).toBeLessThan(1080);
  });

  it('detects shot boundaries and resets kinematics on cuts', () => {
    const frames: AutoFlipPerceptionFrame[] = [
      // Shot 1
      { timestampMs: 0, faces: [{ bbox: { x: 200, y: 100, width: 100, height: 100 }, confidence: 0.9 }] },
      { timestampMs: 500, faces: [{ bbox: { x: 210, y: 100, width: 100, height: 100 }, confidence: 0.9 }] },
      // Shot 2 (explicit cut)
      { timestampMs: 1000, faces: [{ bbox: { x: 1400, y: 100, width: 100, height: 100 }, confidence: 0.9 }], isShotBoundary: true },
      { timestampMs: 1500, faces: [{ bbox: { x: 1410, y: 100, width: 100, height: 100 }, confidence: 0.9 }] },
    ];

    const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080);
    expect(plan.shotCount).toBe(2);
    expect(plan.keyframes[0].cameraMode).toBe('CUT');
    expect(plan.keyframes[2].cameraMode).toBe('CUT'); // First frame of shot 2 is CUT
  });

  it('maintains HOLD mode when subject movement is within deadzone', () => {
    const frames: AutoFlipPerceptionFrame[] = [
      { timestampMs: 0, faces: [{ bbox: { x: 500, y: 200, width: 150, height: 150 }, confidence: 0.95 }] },
      { timestampMs: 200, faces: [{ bbox: { x: 505, y: 202, width: 150, height: 150 }, confidence: 0.95 }] },
      { timestampMs: 400, faces: [{ bbox: { x: 508, y: 203, width: 150, height: 150 }, confidence: 0.95 }] },
      { timestampMs: 600, faces: [{ bbox: { x: 502, y: 201, width: 150, height: 150 }, confidence: 0.95 }] },
    ];

    const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080, {
      deadZoneRatio: 0.15,
    });

    expect(plan.keyframes).toHaveLength(4);
    // Sub-deadzone movement should remain held
    const middleModes = plan.keyframes.slice(1).map(k => k.cameraMode);
    expect(middleModes.every(m => m === 'HOLD')).toBe(true);
  });

  it('strictly bounds maximum velocity and acceleration on fast subject pans', () => {
    const frames: AutoFlipPerceptionFrame[] = [
      { timestampMs: 0, faces: [{ bbox: { x: 100, y: 200, width: 150, height: 150 }, confidence: 0.95 }] },
      { timestampMs: 250, faces: [{ bbox: { x: 400, y: 200, width: 150, height: 150 }, confidence: 0.95 }] },
      { timestampMs: 500, faces: [{ bbox: { x: 800, y: 200, width: 150, height: 150 }, confidence: 0.95 }] },
      { timestampMs: 750, faces: [{ bbox: { x: 1200, y: 200, width: 150, height: 150 }, confidence: 0.95 }] },
      { timestampMs: 1000, faces: [{ bbox: { x: 1600, y: 200, width: 150, height: 150 }, confidence: 0.95 }] },
    ];

    const maxVel = 500;
    const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080, {
      maxVelocityPxPerSec: maxVel,
      maxAccelerationPxPerSec2: 800,
    });

    for (const kf of plan.keyframes) {
      const speed = Math.hypot(kf.velocity.vx, kf.velocity.vy);
      expect(speed).toBeLessThanOrEqual(maxVel + 1.0); // Allow floating point tolerance
    }
  });

  it('applies eye-line headroom positioning without boundary violations', () => {
    const frames: AutoFlipPerceptionFrame[] = [
      { timestampMs: 0, faces: [{ bbox: { x: 960, y: 400, width: 200, height: 200 }, confidence: 0.9 }] },
    ];

    const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080, {
      headroomRatio: 0.33,
    });

    const crop = plan.keyframes[0].cropBox;
    expect(crop.x).toBeGreaterThanOrEqual(0);
    expect(crop.y).toBeGreaterThanOrEqual(0);
    expect(crop.x + crop.width).toBeLessThanOrEqual(1920);
    expect(crop.y + crop.height).toBeLessThanOrEqual(1080);
  });

  it('unlocks vertical offset mobility and tracks vertical motion', () => {
    const frames: AutoFlipPerceptionFrame[] = [
      { timestampMs: 0, faces: [{ bbox: { x: 960, y: 150, width: 150, height: 150 }, confidence: 0.95 }] },
      { timestampMs: 1000, faces: [{ bbox: { x: 960, y: 450, width: 150, height: 150 }, confidence: 0.95 }] },
    ];

    const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080, {
      opticalScale: 1.20,
    });

    expect(plan.keyframes).toHaveLength(2);
    const kf0 = plan.keyframes[0].cropBox;
    const kf1 = plan.keyframes[1].cropBox;

    // cropH is 900 < 1080, allowing up to 180px of vertical travel
    expect(kf0.height).toBe(900);
    expect(kf1.height).toBe(900);
    expect(1080 - kf0.height).toBe(180);

    // Frame 1 is lower than frame 0, so crop box y moves downwards
    expect(kf1.y).toBeGreaterThan(kf0.y);
  });

  it('clamps opticalScale within [1.15, 1.25]', () => {
    const frames: AutoFlipPerceptionFrame[] = [
      { timestampMs: 0, faces: [{ bbox: { x: 960, y: 300, width: 150, height: 150 }, confidence: 0.9 }] },
    ];

    // Under-scale clamped to 1.15
    const planLow = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080, { opticalScale: 1.0 });
    expect(planLow.keyframes[0].cropBox.height).toBe(Math.round(1080 / 1.15));

    // Over-scale clamped to 1.25
    const planHigh = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080, { opticalScale: 1.5 });
    expect(planHigh.keyframes[0].cropBox.height).toBe(Math.round(1080 / 1.25));
  });

  it('enforces Forehead Protection Rule (minimum 8% headroom above faceTop)', () => {
    // Face very close to top of source frame
    const frames: AutoFlipPerceptionFrame[] = [
      { timestampMs: 0, faces: [{ bbox: { x: 960, y: 80, width: 200, height: 200 }, confidence: 0.95 }] },
    ];

    const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080, {
      opticalScale: 1.20,
      headroomRatio: 0.33,
    });

    const kf = plan.keyframes[0].cropBox;
    const minHeadroom = Math.round(kf.height * 0.08); // 8% of 900 = 72px
    // Forehead protection ensures cropBox.y <= faceTop - minHeadroom
    expect(kf.y).toBeLessThanOrEqual(80 - minHeadroom);
  });

  it('holds active speaker for >= minSpeakerSwitchHoldMs before switching inside a shot', () => {
    const speakerA = { id: 'spkA', bbox: { x: 200, y: 200, width: 150, height: 150 }, confidence: 0.95 };
    const speakerB = { id: 'spkB', bbox: { x: 1400, y: 200, width: 150, height: 150 }, confidence: 0.95 };

    const frames: AutoFlipPerceptionFrame[] = [
      { timestampMs: 0, faces: [{ ...speakerA, mar: 0.4, isSpeaking: true }, { ...speakerB, mar: 0.05 }] },
      // Brief 500ms spike from B should NOT steal camera
      { timestampMs: 400, faces: [{ ...speakerA, mar: 0.05 }, { ...speakerB, mar: 0.5, isSpeaking: true }] },
      { timestampMs: 900, faces: [{ ...speakerA, mar: 0.05 }, { ...speakerB, mar: 0.5, isSpeaking: true }] },
      // Sustained >= 1000ms speaking by B SHOULD switch camera
      { timestampMs: 1500, faces: [{ ...speakerA, mar: 0.05 }, { ...speakerB, mar: 0.5, isSpeaking: true }] },
    ];

    const plan = AutoFlipKinematicEngine.planReframing(frames, 1920, 1080, {
      minSpeakerSwitchHoldMs: 1000,
    });

    expect(plan.keyframes[0].targetSubjectId).toBe('spkA');
    expect(plan.keyframes[1].targetSubjectId).toBe('spkA');
    expect(plan.keyframes[2].targetSubjectId).toBe('spkA');
    expect(plan.keyframes[3].targetSubjectId).toBe('spkB');
  });
});
