import { AcousticBoundarySnapper, WordTimestamp } from '../candidates/AcousticBoundarySnapper';

describe('AcousticBoundarySnapper - Punctuation & Duration Clamping', () => {
  const sampleWords: WordTimestamp[] = [
    { word: 'Welcome', start: 0.0, end: 0.5 },
    { word: 'to', start: 0.55, end: 0.7 },
    { word: 'the', start: 0.75, end: 0.9 },
    { word: 'show.', start: 0.95, end: 1.4 },
    { word: 'Today', start: 1.5, end: 1.8 },
    { word: 'we', start: 1.85, end: 2.0 },
    { word: 'discuss', start: 2.05, end: 2.5 },
    { word: 'viral', start: 2.55, end: 2.9 },
    { word: 'clips!', start: 2.95, end: 3.5 },
    { word: 'Wait', start: 3.6, end: 3.9 },
    { word: 'there', start: 3.95, end: 4.2 },
    { word: 'is', start: 4.25, end: 4.4 },
    { word: 'more', start: 4.45, end: 4.8 },
    // Word at 15.0 boundary
    { word: 'spanning', start: 14.8, end: 15.4 },
    { word: 'conclusion.', start: 15.5, end: 16.2 },
  ];

  it('prefers a word ending with terminal punctuation over an unpunctuated word in search window', () => {
    // rawEnd at 3.58s (in pause between 'clips!' ending at 3.5s and 'Wait' starting at 3.6s)
    const result = AcousticBoundarySnapper.snap(0.0, 3.58, sampleWords, [], {
      minDurationSec: 2.0,
      maxDurationSec: 10.0,
      postRollMs: 200,
      searchWindowSec: 1.0,
    });

    // Should prefer 'clips!' ending at 3.5 + 0.2 = 3.7s
    expect(result.endSec).toBeCloseTo(3.7, 1);
  });

  it('prevents duration clamping from cutting inside an active word at minDuration', () => {
    // minDuration is 15.0s, starting at 0.0s. 15.0s falls right inside 'spanning' (14.8 -> 15.4s)
    const result = AcousticBoundarySnapper.snap(0.0, 10.0, sampleWords, [], {
      minDurationSec: 15.0,
      maxDurationSec: 30.0,
      postRollMs: 200,
    });

    // Clamping should not cut at 15.0s, but should extend past 'spanning' (15.4s + 0.2s = 15.6s)
    expect(result.truncatedWordAvoided).toBe(true);
    expect(result.endSec).toBeGreaterThanOrEqual(15.4);
  });

  it('prevents hardMaxDurationSec clamping from cutting inside an active word', () => {
    const extendedWords: WordTimestamp[] = [
      ...sampleWords,
      { word: 'intro', start: 25.0, end: 28.0 },
      { word: 'speaking', start: 29.7, end: 30.5 },
      { word: 'outro', start: 31.0, end: 33.0 },
    ];

    // Raw duration wants to go to 40.0s, but hard ceiling is 30.0s.
    // 30.0s falls right inside 'speaking' (29.7 -> 30.5s).
    const result = AcousticBoundarySnapper.snap(0.0, 40.0, extendedWords, [], {
      minDurationSec: 5.0,
      maxDurationSec: 50.0,
      hardMaxDurationSec: 30.0,
    });

    expect(result.truncatedWordAvoided).toBe(true);
    expect(result.endSec).toBeLessThanOrEqual(30.0);
    // Must clamp before 'speaking' starts (zero phoneme cut)
    expect(result.endSec).toBeLessThanOrEqual(29.7);
    // And must not slice into 'intro' (intro ends at 28.0)
    expect(result.endSec).toBeGreaterThanOrEqual(28.0);
  });

  it('clamps to silence midpoint between tight adjacent words without truncating predecessor', () => {
    const tightWords: WordTimestamp[] = [
      { word: 'previous', start: 29.40, end: 29.68 },
      { word: 'intersecting', start: 29.70, end: 30.20 },
    ];

    // hardMaxDurationSec is 29.9s. It lands inside 'intersecting' (29.70 -> 30.20s).
    // Silence gap between previous (29.68) and intersecting (29.70) is 20ms.
    // Midpoint is (29.68 + 29.70) / 2 = 29.69s.
    const result = AcousticBoundarySnapper.snap(0.0, 35.0, tightWords, [], {
      minDurationSec: 5.0,
      maxDurationSec: 50.0,
      hardMaxDurationSec: 29.9,
    });

    expect(result.truncatedWordAvoided).toBe(true);
    expect(result.endSec).toBe(29.69);
    // Predecessor is NOT cut
    expect(result.endSec).toBeGreaterThanOrEqual(29.68);
    // Intersecting word is NOT cut
    expect(result.endSec).toBeLessThanOrEqual(29.70);
  });

  it('calculates silence midpoint correctly under various word configurations', () => {
    const words: WordTimestamp[] = [
      { word: 'first', start: 1.0, end: 1.5 },
      { word: 'second', start: 2.0, end: 2.5 },
      { word: 'third', start: 2.5, end: 3.0 }, // touching
    ];

    // Midpoint before 'second': previous is 'first' (end: 1.5). Gap: 1.5 -> 2.0. Midpoint = 1.75
    const midpointSecond = AcousticBoundarySnapper.calculateSilenceMidpointBeforeWord(words[1], words);
    expect(midpointSecond).toBe(1.75);

    // Midpoint before 'third': previous is 'second' (end: 2.5). Gap: 0 (touching). Returns target start 2.5
    const midpointThird = AcousticBoundarySnapper.calculateSilenceMidpointBeforeWord(words[2], words);
    expect(midpointThird).toBe(2.5);

    // Midpoint before 'first': no preceding word. Returns target start - 0.05 = 0.95
    const midpointFirst = AcousticBoundarySnapper.calculateSilenceMidpointBeforeWord(words[0], words);
    expect(midpointFirst).toBe(0.95);
  });

  it('applyHardClamp directly protects intersecting active words and respects safeUpperBoundSec', () => {
    const words: WordTimestamp[] = [
      { word: 'hello', start: 10.0, end: 10.5 },
      { word: 'world', start: 10.7, end: 11.2 },
    ];

    // Clamping at 11.0 falls inside 'world' (10.7 -> 11.2)
    // Silence midpoint between hello (10.5) and world (10.7) is 10.6
    const clamp1 = AcousticBoundarySnapper.applyHardClamp(0.0, 15.0, 11.0, words);
    expect(clamp1.truncatedWordAvoided).toBe(true);
    expect(clamp1.finalEnd).toBe(10.6);

    // safeUpperBoundSec at 10.8 also falls inside 'world' -> clamps to 10.6
    const clamp2 = AcousticBoundarySnapper.applyHardClamp(0.0, 15.0, 20.0, words, 10.8);
    expect(clamp2.truncatedWordAvoided).toBe(true);
    expect(clamp2.finalEnd).toBe(10.6);

    // Clamping at 10.6 (in silence) avoids truncation
    const clamp3 = AcousticBoundarySnapper.applyHardClamp(0.0, 15.0, 10.6, words);
    expect(clamp3.truncatedWordAvoided).toBe(false);
    expect(clamp3.finalEnd).toBe(10.6);
  });
});
