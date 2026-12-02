import {
  buildCanonicalPerceptionSnapshot,
  runV2DetectorsConcurrently,
} from '../../services/intelligence/PerceptionMapper';

describe('PerceptionMapper & Bounded-Concurrency Detector Orchestration', () => {
  it('flows real MediaProbe dimensions, FPS, and audio channels into PerceptionSnapshot.source', () => {
    const snapshot = buildCanonicalPerceptionSnapshot({
      cacheKey: 'cache_720p_24',
      sourceHash: 'sha256_abc',
      mediaArtifact: {
        width: 1280,
        height: 720,
        fps: 24,
        audioChannels: 1,
        durationSec: 45.5,
      },
      vigGraph: {
        audio: [
          { timestamp: 0, energy: -18 },
          { timestamp: 0.5, energy: -12 },
        ],
        audioEvents: [{ type: 'loudness_peak', startSec: 10, endSec: 12, value: -8 }],
        scenes: [{ startSec: 0, endSec: 20, score: 0.8 }],
        visual: [
          {
            timestamp: 1.0,
            endTime: 3.0,
            regions: [{ trackId: 'spk_1', x: 0.5, y: 0.35, confidence: 0.94, isSpeaking: true }],
          },
        ],
      },
      transcriptionText: 'Hello world',
      segments: [{ text: 'Hello world', start: 0, end: 2, speaker: 'spk_1' }],
      words: [{ word: 'Hello', start: 0, end: 0.5, confidence: 0.99 }],
    });

    expect(snapshot.source).toEqual({
      hash: 'sha256_abc',
      durationSec: 45.5,
      width: 1280,
      height: 720,
      fps: 24,
      audioChannels: 1,
    });
    expect(snapshot.audio.sampleIntervalSec).toBe(0.5);
    expect(snapshot.scenes.events).toHaveLength(1);
    expect(snapshot.speakers.tracks).toHaveLength(1);
    expect(snapshot.speakers.tracks[0].speakerId).toBe('spk_1');
    expect(snapshot.extractors.availability?.sourceProbe.available).toBe(true);
    expect(snapshot.extractors.availability?.scenes.available).toBe(true);
    expect(snapshot.extractors.availability?.speakers.available).toBe(true);
  });

  it('marks missing scenes, speakers, and probe signals explicitly unavailable instead of fabricating defaults', () => {
    const snapshot = buildCanonicalPerceptionSnapshot({
      cacheKey: 'cache_sparse',
      sourceHash: 'sha256_sparse',
      mediaArtifact: null,
      vigGraph: null,
      transcriptionText: '',
      segments: [],
      words: [],
    });

    expect(snapshot.source.width).toBe(0);
    expect(snapshot.source.height).toBe(0);
    expect(snapshot.source.fps).toBe(0);
    expect(snapshot.speakers.faceProminenceScore).toBe(0);
    expect(snapshot.extractors.availability?.sourceProbe.available).toBe(false);
    expect(snapshot.extractors.availability?.transcript.available).toBe(false);
    expect(snapshot.extractors.availability?.audio.available).toBe(false);
    expect(snapshot.extractors.availability?.scenes.available).toBe(false);
    expect(snapshot.extractors.availability?.speakers.available).toBe(false);
  });

  it('awaits all V2 detectors under bounded concurrency and preserves partial results if one rejects', async () => {
    let activeCount = 0;
    let maxObservedConcurrency = 0;
    let commentaryFinished = false;

    const makeTask = (name: string, delayMs: number, shouldFail = false) => ({
      name,
      run: async () => {
        activeCount++;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCount);
        await new Promise((r) => setTimeout(r, delayMs));
        activeCount--;
        if (name === 'commentaryEmotion') commentaryFinished = true;
        if (shouldFail) throw new Error(`${name}_boom`);
        return { ok: true, name };
      },
    });

    const out = await runV2DetectorsConcurrently(
      [
        makeTask('crowdExcitement', 30),
        makeTask('commentaryEmotion', 50),
        makeTask('replay', 20, true),
        makeTask('celebration', 25),
      ],
      2
    );

    expect(commentaryFinished).toBe(true);
    expect(maxObservedConcurrency).toBeLessThanOrEqual(2);
    expect(out.results.crowdExcitement.status).toBe('fulfilled');
    expect(out.results.commentaryEmotion.status).toBe('fulfilled');
    expect(out.results.replay.status).toBe('rejected');
    expect(out.results.replay.error).toContain('replay_boom');
    expect(out.results.celebration.status).toBe('fulfilled');
  });
});
