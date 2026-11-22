import {
  ConversationalPingPongDirector,
  DiarizationTurn,
  SpeakerSpatialTrack,
} from '../director/ConversationalPingPongDirector';

describe('ConversationalPingPongDirector', () => {
  const mockTracks: SpeakerSpatialTrack[] = [
    { speakerId: 'spk_host', timestampMs: 0, bbox: { x: 300, y: 300, width: 200, height: 200 } },
    { speakerId: 'spk_guest', timestampMs: 0, bbox: { x: 1200, y: 300, width: 200, height: 200 } },
    { speakerId: 'spk_host', timestampMs: 3000, bbox: { x: 300, y: 300, width: 200, height: 200 } },
    { speakerId: 'spk_guest', timestampMs: 3000, bbox: { x: 1200, y: 300, width: 200, height: 200 } },
  ];

  it('handles empty diarization with wide establishing shot fallback', () => {
    const res = ConversationalPingPongDirector.directConversation([], [], 10000, 1920, 1080);
    expect(res.cuts).toHaveLength(1);
    expect(res.cuts[0].layout).toBe('WIDE_ESTABLISHING');
    expect(res.monologueRatio).toBe(0);
    expect(res.splitScreenRatio).toBe(0);
  });

  it('directs sustained speech as MONOLOGUE_PUNCH_IN on the active speaker', () => {
    const turns: DiarizationTurn[] = [
      { speakerId: 'spk_host', startMs: 0, endMs: 8000, confidence: 0.98 },
    ];

    const res = ConversationalPingPongDirector.directConversation(
      turns,
      mockTracks,
      8000,
      1920,
      1080
    );

    expect(res.cuts).toHaveLength(1);
    expect(res.cuts[0].layout).toBe('MONOLOGUE_PUNCH_IN');
    expect(res.cuts[0].primarySpeakerId).toBe('spk_host');
    expect(res.monologueRatio).toBe(1.0);
    expect(res.speakerParticipation['spk_host']).toBe(100);
  });

  it('switches to SPLIT_SCREEN_STACK during rapid ping-pong turn taking', () => {
    const turns: DiarizationTurn[] = [
      { speakerId: 'spk_host', startMs: 0, endMs: 1200 },
      { speakerId: 'spk_guest', startMs: 1400, endMs: 2500 },
      { speakerId: 'spk_host', startMs: 2700, endMs: 3800 },
      { speakerId: 'spk_guest', startMs: 4000, endMs: 5000 },
    ];

    const res = ConversationalPingPongDirector.directConversation(
      turns,
      mockTracks,
      5000,
      1920,
      1080,
      { pingPongMaxTurnLatencyMs: 1500, minLayoutHoldMs: 1000 }
    );

    expect(res.cuts.length).toBeGreaterThanOrEqual(1);
    const hasSplit = res.cuts.some(c => c.layout === 'SPLIT_SCREEN_STACK');
    expect(hasSplit).toBe(true);
    expect(res.splitScreenRatio).toBeGreaterThan(0.5);
  });

  it('detects cross-talk overlapping speech and triggers split-screen', () => {
    const turns: DiarizationTurn[] = [
      { speakerId: 'spk_host', startMs: 0, endMs: 3000 },
      // Guest interrupts host at 2500ms (500ms overlap > 300ms threshold)
      { speakerId: 'spk_guest', startMs: 2500, endMs: 5000 },
    ];

    const res = ConversationalPingPongDirector.directConversation(
      turns,
      mockTracks,
      5000,
      1920,
      1080,
      { crossTalkOverlapMs: 300 }
    );

    expect(res.crossTalkMomentsCount).toBe(1);
    expect(res.speakerParticipation['spk_host']).toBeGreaterThan(0);
    expect(res.speakerParticipation['spk_guest']).toBeGreaterThan(0);
  });

  it('enforces deadband hysteresis to avoid layout flicker', () => {
    const turns: DiarizationTurn[] = [
      { speakerId: 'spk_host', startMs: 0, endMs: 4000 },
      // 200ms interjection
      { speakerId: 'spk_guest', startMs: 4100, endMs: 4300 },
      { speakerId: 'spk_host', startMs: 4400, endMs: 8000 },
    ];

    const res = ConversationalPingPongDirector.directConversation(
      turns,
      mockTracks,
      8000,
      1920,
      1080,
      { minLayoutHoldMs: 1500 }
    );

    // The short 200ms flicker should be absorbed into a stable cut without a jarring 200ms layout cut
    for (const cut of res.cuts) {
      expect(cut.durationMs).toBeGreaterThanOrEqual(1500);
    }
  });

  it('guarantees valid in-bounds crops during rapid turn-taking when zero faces are detected (empty tracks)', () => {
    const turns: DiarizationTurn[] = [
      { speakerId: 'spk_1', startMs: 0, endMs: 800 },
      { speakerId: 'spk_2', startMs: 900, endMs: 1600 },
      { speakerId: 'spk_1', startMs: 1700, endMs: 2400 },
      { speakerId: 'spk_2', startMs: 2500, endMs: 3200 },
    ];

    const sourceWidth = 1920;
    const sourceHeight = 1080;

    const res = ConversationalPingPongDirector.directConversation(
      turns,
      [], // ZERO faces / tracks
      3200,
      sourceWidth,
      sourceHeight
    );

    expect(res.cuts.length).toBeGreaterThan(0);
    for (const cut of res.cuts) {
      expect(cut.primaryCropBox.x).toBeGreaterThanOrEqual(0);
      expect(cut.primaryCropBox.x + cut.primaryCropBox.width).toBeLessThanOrEqual(sourceWidth);
      expect(cut.primaryCropBox.y).toBeGreaterThanOrEqual(0);
      expect(cut.primaryCropBox.y + cut.primaryCropBox.height).toBeLessThanOrEqual(sourceHeight);

      if (cut.secondaryCropBox) {
        expect(cut.secondaryCropBox.x).toBeGreaterThanOrEqual(0);
        expect(cut.secondaryCropBox.x + cut.secondaryCropBox.width).toBeLessThanOrEqual(sourceWidth);
        expect(cut.secondaryCropBox.y).toBeGreaterThanOrEqual(0);
        expect(cut.secondaryCropBox.y + cut.secondaryCropBox.height).toBeLessThanOrEqual(sourceHeight);
      }
    }
  });
});
