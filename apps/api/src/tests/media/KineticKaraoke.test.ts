/**
 * KineticKaraoke.test.ts
 *
 * Verifies kinetic subtitle generation:
 * - Word-by-word karaoke active tagging
 * - Power word sentiment color coding
 * - Face collision avoidance elevation
 * - Correct ASS format header & event lines
 */

import { KineticCaptionGenerator } from '../../services/kineticCaptionGenerator';
import fs from 'fs';
import path from 'path';

describe('KineticCaptionGenerator — Opus-Grade Karaoke Typography', () => {
  const generator = new KineticCaptionGenerator();
  const testOutputPath = path.join(__dirname, 'test_output_karaoke.ass');

  afterEach(() => {
    if (fs.existsSync(testOutputPath)) {
      try { fs.unlinkSync(testOutputPath); } catch {}
    }
  });

  it('generates valid ASS script with active word scale pop and color tags', () => {
    const words = [
      { start: 0.5, end: 1.0, word: 'This' },
      { start: 1.0, end: 1.5, word: 'is' },
      { start: 1.5, end: 2.2, word: 'insane' }, // Power word emphasis
    ];

    generator.generateASS(words, testOutputPath, 'hormozi', 5.0);

    expect(fs.existsSync(testOutputPath)).toBe(true);
    const content = fs.readFileSync(testOutputPath, 'utf8');

    expect(content).toContain('[Script Info]');
    expect(content).toContain('[V4+ Styles]');
    expect(content).toContain('Dialogue:');
    // Active scale pop tags
    expect(content).toContain('\\fscx');
    expect(content).toContain('\\fscy');
    // Financial/emphasis/warning color tags
    expect(content).toContain('\\1c');
  });

  it('highlights financial power words with emerald green (&H005EC522&)', () => {
    const words = [
      { start: 0.2, end: 0.8, word: 'Make' },
      { start: 0.8, end: 1.4, word: 'money' },
    ];

    generator.generateASS(words, testOutputPath, 'submagic', 3.0);
    const content = fs.readFileSync(testOutputPath, 'utf8');

    // &H005EC522& is Neon Emerald Green (#22c55e in BGR)
    expect(content).toContain('&H005EC522&');
  });

  it('dynamically elevates caption margin when lower-third face box is passed', () => {
    const words = [
      { start: 0.1, end: 1.0, word: 'Hello' },
      { start: 1.0, end: 1.8, word: 'world' },
    ];

    // Face in lower third (y = 1400)
    generator.generateASS(words, testOutputPath, 'submagic', 3.0, {
      aspectRatio: '9:16',
      speakerFaces: [{ x: 300, y: 1400, width: 400, height: 350 }],
    });

    const content = fs.readFileSync(testOutputPath, 'utf8');
    // Default marginV on 1920p without face is 380 (y ~ 80%).
    // Elevated to middle zone (y=50%) MarginV becomes ~960.
    const styleLine = content.split('\n').find(l => l.startsWith('Style: Default'));
    expect(styleLine).toBeDefined();
    // Elevated to middle zone (y=50%) MarginV becomes 960 (1920 * 0.5)
    expect(styleLine).toContain(',960,1');
  });
});
