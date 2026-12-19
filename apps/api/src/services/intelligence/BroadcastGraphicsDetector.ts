import { safeSpawnPython } from '../../lib/safeSpawnPython';
import { PipelineContext } from './PipelineContext';

export interface VisualFrameData {
  second: number;
  detected: boolean;
  confidence: number;
  graphic_type: string;
  text_density: number;
  motion_score: number;
  field_visible: boolean;
  field_confidence: number;
  player_count: number;
  player_density: number;
  ocr_text: string;
  fallback_used?: boolean;
}

export class BroadcastGraphicsDetector {
  public async analyzeVideo(videoPath: string, context: PipelineContext): Promise<VisualFrameData[]> {
    const start = Date.now();
    try {
      const stdout = await safeSpawnPython('broadcast_graphics_detector.py', [videoPath]);
      const frames: VisualFrameData[] = JSON.parse(stdout || '[]');
      
      // Store in context execution time
      context.executionTimes['BroadcastGraphicsDetector'] = Date.now() - start;
      return frames;
    } catch (err) {
      console.warn(`[BroadcastGraphicsDetector]: Python CV script error; returning explicit neutral fallback (no synthetic filename cues):`, err);
      const duration = Math.max(0, Math.ceil(context.duration || 0));
      const results: VisualFrameData[] = [];
      for (let sec = 0; sec < duration; sec++) {
        results.push({
          second: sec,
          detected: false,
          confidence: 0,
          graphic_type: 'unknown',
          text_density: 0,
          motion_score: 0,
          field_visible: false,
          field_confidence: 0,
          player_count: 0,
          player_density: 0,
          ocr_text: '',
          fallback_used: true,
        });
      }
      context.executionTimes['BroadcastGraphicsDetector'] = Date.now() - start;
      return results;
    }
  }

  // Phase 2: OCR Intelligence
  public calculateGraphicKeywordScore(ocrText: string): number {
    const text = ocrText.toUpperCase();
    const keywords = [
      // Football
      'MATCHDAY', 'GROUP', 'LINEUP', 'POSSESSION', 'STATS', 'FULL TIME', 'HALF TIME',
      // Cricket
      'SCORECARD', 'RUN RATE', 'WICKETS', 'REQUIRED RATE',
      // Basketball
      'QUARTER', 'TIMEOUT', 'TEAM STATS',
      // UFC
      'ROUND', 'FIGHT CARD'
    ];

    let score = 0;
    for (const kw of keywords) {
      if (text.includes(kw)) {
        score += 30;
      }
    }
    return Math.min(100, score);
  }

  // Phase 5: Gameplay Density Engine
  public calculateGameplayDensity(frame: VisualFrameData): number {
    // GameplayDensity = Players (0-30) + Ball (0-10) + Field (0-30) + Motion (0-30)
    const playersVal = Math.min(30, frame.player_density * 30);
    const fieldVal = frame.field_visible ? 30 : 0;
    const motionVal = Math.min(30, frame.motion_score * 30);
    
    // Ball proxy score: active motion + field presence
    const ballVal = (frame.field_visible && frame.motion_score > 0.5) ? 10 : 0;

    // Action bonus: high motion + many players
    const actionBonus = (frame.motion_score > 0.7 && frame.player_count > 10) ? 10 : 0;

    return Math.min(100, Math.round(playersVal + fieldVal + motionVal + ballVal + actionBonus));
  }

  // Phase 8: Graphic Penalty Engine
  public calculateGraphicPenalty(frame: VisualFrameData, ocrScore: number): number {
    // Conditions: High Text Density + Low Motion + No Players + No Field => Massive Penalty
    if (frame.text_density > 0.30 && frame.motion_score < 0.15 && frame.player_count < 2 && !frame.field_visible) {
      return -80;
    }
    // Moderate penalty for overlay stats
    if (frame.text_density > 0.20 && ocrScore > 40 && frame.motion_score < 0.30) {
      return -40;
    }
    return 0;
  }

  // Phase 13: Visual Segment Classifier
  public classifySegment(frame: VisualFrameData, ocrScore: number, gameplayDensity: number): string {
    if (frame.text_density > 0.40 || (frame.detected && ocrScore > 50)) {
      return 'graphic';
    }
    if (frame.motion_score < 0.10 && frame.player_count === 0) {
      return 'advertisement';
    }
    if (frame.motion_score > 0.80 && gameplayDensity > 80) {
      return 'gameplay';
    }
    if (frame.motion_score > 0.50 && frame.player_count > 4 && frame.field_visible) {
      return 'celebration'; // High energy scene
    }
    return 'gameplay';
  }
}

export const broadcastGraphicsDetector = new BroadcastGraphicsDetector();
