import { AudioPeakDetector } from '../services/intelligence/AudioPeakDetector';

describe('AudioPeakDetector (PeakCut Highlight Model)', () => {
  const detector = new AudioPeakDetector();

  it('detects high-energy audio peaks and calculates reasonable clip boundaries', () => {
    // 60-second video with background noise 0.2, and loud spikes at 20s and 45s
    const timeline = Array.from({ length: 60 }, (_, i) => ({
      second: i,
      energy: i === 20 ? 0.95 : i === 45 ? 0.88 : 0.15 + (Math.sin(i) * 0.05),
    }));

    const peaks = detector.detectPeaks(timeline, 60, {
      targetDurationSec: 25,
      minDurationSec: 15,
      maxDurationSec: 30,
      prePeakLeadSec: 5,
    });

    expect(peaks.length).toBeGreaterThanOrEqual(1);
    const topPeak = peaks[0];
    expect(topPeak.peakSec).toBe(20);
    expect(topPeak.startSec).toBeLessThanOrEqual(15);
    expect(topPeak.endSec - topPeak.startSec).toBeGreaterThanOrEqual(15);
    expect(topPeak.score).toBeGreaterThan(60);
  });

  it('gracefully handles empty timeline or flat audio', () => {
    expect(detector.detectPeaks([], 0)).toEqual([]);

    const flatTimeline = Array.from({ length: 30 }, (_, i) => ({ second: i, energy: 0.2 }));
    const peaks = detector.detectPeaks(flatTimeline, 30);
    expect(peaks.length).toBe(1); // fallback top window
  });

  it('uses robust Median+MAD statistics and supports speechOnsetsSec / adaptiveLeadIn', () => {
    const timeline = Array.from({ length: 40 }, (_, i) => ({
      second: i,
      energy: i === 20 ? 1.0 : i === 30 ? 0.65 : i === 14 ? 0.1 : 0.22,
    }));

    const onsetPeaks = detector.detectPeaks(timeline, 40, {
      targetDurationSec: 15,
      minDurationSec: 10,
      maxDurationSec: 20,
      energyThreshold: 0.5,
      speechOnsetsSec: [16.5],
    });
    expect(onsetPeaks.length).toBeGreaterThanOrEqual(1);
    expect(onsetPeaks[0].peakSec).toBe(20);
    expect(onsetPeaks[0].startSec).toBe(16.5);

    const valleyPeaks = detector.detectPeaks(timeline, 40, {
      targetDurationSec: 15,
      minDurationSec: 10,
      maxDurationSec: 20,
      energyThreshold: 0.5,
      adaptiveLeadIn: true,
    });
    expect(valleyPeaks.length).toBeGreaterThanOrEqual(1);
    expect(valleyPeaks[0].startSec).toBe(14);
  });

  it('filters non-finite points and sorts unsorted timelines before crest detection', () => {
    const messyTimeline = [
      { second: 30, energy: 0.2 },
      { second: 20, energy: 0.96 },
      { second: NaN, energy: 0.99 },
      { second: 15, energy: Infinity },
      { second: 10, energy: NaN },
      { second: 0, energy: 0.1 },
      { second: 25, energy: 0.25 },
      { second: 19, energy: 0.3 },
      { second: 21, energy: 0.35 },
    ];

    const peaks = detector.detectPeaks(messyTimeline, 40, {
      targetDurationSec: 15,
      minDurationSec: 10,
      maxDurationSec: 20,
      energyThreshold: 0.6,
    });
    expect(peaks.length).toBeGreaterThanOrEqual(1);
    expect(peaks[0].peakSec).toBe(20);
    expect(Number.isFinite(peaks[0].score)).toBe(true);

    // All non-finite input should return []
    expect(
      detector.detectPeaks(
        [
          { second: 1, energy: NaN },
          { second: 2, energy: Infinity },
        ],
        10
      )
    ).toEqual([]);
  });
});
