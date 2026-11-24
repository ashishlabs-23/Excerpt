import React from 'react';
import ReactDOMServer from 'react-dom/server';
import {
  AudioWaveformTimeline,
  FILLER_WORDS,
  isFillerWord,
  normalizeWord,
  WordTiming,
} from '../components/AudioWaveformTimeline';

describe('AudioWaveformTimeline Component & Filler Word Stripper Tests', () => {
  const sampleWordsWithFillers: WordTiming[] = [
    { word: 'Hello', start: 0.2, end: 0.6 },
    { word: 'um,', start: 0.7, end: 1.0 },
    { word: 'welcome', start: 1.1, end: 1.5 },
    { word: 'to', start: 1.6, end: 1.8 },
    { word: 'the', start: 1.9, end: 2.1 },
    { word: 'podcast.', start: 2.2, end: 2.7 },
    { word: 'Like,', start: 3.0, end: 3.3 },
    { word: 'actually,', start: 3.4, end: 3.8 },
    { word: 'basically', start: 4.0, end: 4.4 },
    { word: 'uh', start: 4.5, end: 4.8 },
    { word: 'great!', start: 4.9, end: 5.3 },
  ];

  const sampleCleanWords: WordTiming[] = [
    { word: 'The', start: 0.2, end: 0.5 },
    { word: 'quick', start: 0.6, end: 0.9 },
    { word: 'brown', start: 1.0, end: 1.4 },
    { word: 'fox', start: 1.5, end: 1.8 },
  ];

  describe('1. Filler Word Normalization and Detection', () => {
    it('normalizes punctuation, special characters and casing', () => {
      expect(normalizeWord('Um...')).toBe('um');
      expect(normalizeWord('"LIKE"')).toBe('like');
      expect(normalizeWord('actually,')).toBe('actually');
      expect(normalizeWord('Basically!')).toBe('basically');
      expect(normalizeWord('UH???')).toBe('uh');
    });

    it('identifies exact filler words in the spec', () => {
      expect(isFillerWord('um')).toBe(true);
      expect(isFillerWord('uh')).toBe(true);
      expect(isFillerWord('like')).toBe(true);
      expect(isFillerWord('actually')).toBe(true);
      expect(isFillerWord('basically')).toBe(true);

      // With punctuation
      expect(isFillerWord('Um,')).toBe(true);
      expect(isFillerWord('Like!')).toBe(true);
      expect(isFillerWord('...uh')).toBe(true);

      // Non-filler words
      expect(isFillerWord('podcast')).toBe(false);
      expect(isFillerWord('video')).toBe(false);
      expect(isFillerWord('likely')).toBe(false);
      expect(isFillerWord('action')).toBe(false);
      expect(isFillerWord('base')).toBe(false);
    });

    it('verifies FILLER_WORDS set contains exactly the 5 target fillers', () => {
      expect(FILLER_WORDS.size).toBe(5);
      expect(Array.from(FILLER_WORDS).sort()).toEqual(
        ['actually', 'basically', 'like', 'uh', 'um'].sort()
      );
    });
  });

  describe('2. Component Rendering & 1-Click Strip State', () => {
    it('renders clean audio status badge when no filler words are present', () => {
      const html = ReactDOMServer.renderToString(
        <AudioWaveformTimeline
          words={sampleCleanWords}
          duration={5.0}
          currentTime={1.0}
          excludedWordIndices={new Set()}
          onSeek={jest.fn()}
        />
      );

      expect(html).toContain('Clean Audio');
      expect(html).toContain('Audio Waveform &amp; Speech');
      expect(html).toContain('5.0s audio');
      expect(html).toContain('role="slider"');
      expect(html).not.toContain('Strip');
    });

    it('renders Strip Filler Words button when active fillers are detected', () => {
      const html = ReactDOMServer.renderToString(
        <AudioWaveformTimeline
          words={sampleWordsWithFillers}
          duration={6.0}
          currentTime={2.0}
          excludedWordIndices={new Set()}
          onSeek={jest.fn()}
          onSetExcludedWords={jest.fn()}
        />
      );

      // There are 5 filler words in sampleWordsWithFillers: um, Like, actually, basically, uh
      expect(html).toContain('5 Fillers Active');
      expect(html).toContain('Strip 5 Filler Words');
      expect(html).not.toContain('Restore All Fillers');
    });

    it('renders Restore All Fillers button when all fillers are already excluded', () => {
      // Indices of fillers: 1 ('um,'), 6 ('Like,'), 7 ('actually,'), 8 ('basically'), 9 ('uh')
      const allExcluded = new Set([1, 6, 7, 8, 9]);

      const html = ReactDOMServer.renderToString(
        <AudioWaveformTimeline
          words={sampleWordsWithFillers}
          duration={6.0}
          currentTime={2.0}
          excludedWordIndices={allExcluded}
          onSeek={jest.fn()}
          onSetExcludedWords={jest.fn()}
        />
      );

      expect(html).toContain('5 Fillers Stripped');
      expect(html).toContain('Restore All Fillers');
    });

    it('handles partially stripped filler words cleanly', () => {
      // Exclude only 2 out of 5 fillers
      const partialExcluded = new Set([1, 6]);

      const html = ReactDOMServer.renderToString(
        <AudioWaveformTimeline
          words={sampleWordsWithFillers}
          duration={6.0}
          currentTime={2.0}
          excludedWordIndices={partialExcluded}
          onSeek={jest.fn()}
          onSetExcludedWords={jest.fn()}
        />
      );

      // 5 total - 2 stripped = 3 active
      expect(html).toContain('3 Fillers Active');
      expect(html).toContain('Strip 5 Filler Words');
    });
  });

  describe('3. Canvas Drawing & Amplitude Envelope Mechanics', () => {
    it('verifies canvas attributes and aria-slider accessibility compliance', () => {
      const html = ReactDOMServer.renderToString(
        <AudioWaveformTimeline
          words={sampleWordsWithFillers}
          duration={10.5}
          currentTime={3.2}
          excludedWordIndices={new Set()}
          onSeek={jest.fn()}
          height={40}
        />
      );

      expect(html).toContain('role="slider"');
      expect(html).toContain('aria-label="Audio waveform timeline scrubber"');
      expect(html).toContain('aria-valuenow="3"');
      expect(html).toContain('aria-valuemin="0"');
      expect(html).toContain('aria-valuemax="11"');
      expect(html).toContain('style="height:40px"');
    });
  });
});
