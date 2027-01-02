import { CandidateGenerator, buildOneSecondSignalTimeline } from '@excerpt/clipping-core';
import { CriticEngine } from '../../services/intelligence/CriticEngine';
import { PersonaRankingEngine } from '../../services/intelligence/PersonaRankingEngine';
import { fallbackClipService } from '../../services/fallbackClipService';
import { AIService } from '../../services/aiService';
import { PipelineContext } from '../../services/intelligence/PipelineContext';
import { PipelineStage, StageResult } from './types';

export interface CandidateInput {
  jobId: string;
  videoUrl: string;
  numClips: number;
  sourceDuration: number;
  transcriptionText: string;
  segments: any[];
  storyGraph?: any;
  graph?: any;
  v2Candidates?: any[];
  isV2PipelineUsed?: boolean;
  recoveryMode?: boolean;
  excludedZones?: any[];
  intent?: string;
  audioEnergy?: Array<{ second: number; energy: number }>;
  sceneCutsSec?: number[];
  motion?: Array<{ second: number; score: number }>;
  heatmap?: Array<{ startSec: number; endSec: number; value: number }>;
  aiService: AIService;
  pipelineContext: PipelineContext;
}

export interface CandidateOutput {
  candidates: any[];
  generationMode: 'ai' | 'heuristic' | 'recovery';
  criticFilteredCount: number;
  rankedCandidates: any[];
}

export class CandidateStage implements PipelineStage<CandidateInput, CandidateOutput> {
  readonly name = 'stage_3_candidate_generation';

  private candidateGenerator = new CandidateGenerator();
  private criticEngine = new CriticEngine();
  private personaRankingEngine = new PersonaRankingEngine();

  async execute(input: CandidateInput): Promise<StageResult<CandidateOutput>> {
    const startedAt = Date.now();
    const {
      videoUrl,
      numClips,
      sourceDuration,
      transcriptionText,
      segments,
      storyGraph,
      graph,
      v2Candidates = [],
      isV2PipelineUsed = false,
      recoveryMode = false,
      excludedZones = [],
      intent,
      audioEnergy,
      sceneCutsSec,
      motion,
      heatmap,
      aiService,
      pipelineContext,
    } = input;

    let candidates: any[] = [];
    let generationMode: 'ai' | 'heuristic' | 'recovery' = 'ai';
    let criticFilteredCount = 0;
    let rankedCandidates: any[] = [];

    try {
      // 1. If StoryGraph exists and V2 won't immediately overwrite candidates, generate & rank stories
      const usingV2Direct = isV2PipelineUsed && v2Candidates.length > 0;
      if (!usingV2Direct && storyGraph?.stories && Array.isArray(storyGraph.stories) && storyGraph.stories.length > 0) {
        console.log(`[CandidateStage]: 🎬 Generating Candidates from StoryGraph & Executing Critic...`);
        for (const story of storyGraph.stories) {
          this.candidateGenerator.generateCandidates(story, {
            sourceDurationSec: sourceDuration > 0 ? sourceDuration : undefined,
          });
          const initialCount = story.candidate_ranges?.length || 0;
          story.candidate_ranges = (story.candidate_ranges || []).filter((candidate: any) => {
            const criticResult = this.criticEngine.evaluateCandidate(candidate, story, graph);
            if (!criticResult.approved) {
              console.log(`[Critic]: Rejected candidate for story ${story.id} - ${criticResult.reason}`);
              return false;
            }
            return true;
          });
          criticFilteredCount += (initialCount - (story.candidate_ranges?.length || 0));
        }

        console.log(`[CandidateStage]: 🏆 Ranking Story Candidates via PersonaRankingEngine...`);
        rankedCandidates = await this.personaRankingEngine.rank(storyGraph.stories, 'TikTok');
        pipelineContext.rankedCandidates = rankedCandidates;
      }

      // 2. Select candidates based on pipeline branch
      if (isV2PipelineUsed && v2Candidates.length > 0) {
        console.log(`[CandidateStage]: Using ${v2Candidates.length} V2 multi-modal candidates.`);
        candidates = v2Candidates;
        generationMode = 'ai';
      } else if (!recoveryMode && transcriptionText && transcriptionText.trim()) {
        let heuristicCandidates: any[] = [];
        if (segments.length > 0) {
          try {
            heuristicCandidates = fallbackClipService.detectClips({
              segments,
              videoUrl,
              numClips: Math.min(Math.max(numClips * 3, 4), 8),
              totalDuration: sourceDuration,
              excludedZones,
            });
          } catch (candErr: any) {
            console.warn(`[CandidateStage]: Preselection fallback unavailable: ${candErr.message}`);
          }
        }

        const signalSummaryText =
          sourceDuration > 0 && (audioEnergy?.length || sceneCutsSec?.length || motion?.length || heatmap?.length)
            ? buildOneSecondSignalTimeline({
                durationSec: sourceDuration,
                audioEnergy,
                sceneCutsSec,
                motion,
                heatmap,
              }).summaryText
            : undefined;

        try {
          candidates = await aiService.detectClips(
            transcriptionText,
            videoUrl,
            numClips,
            heuristicCandidates,
            intent as any,
            excludedZones,
            undefined,
            signalSummaryText
          );
          if (!Array.isArray(candidates) || candidates.length === 0) {
            console.warn(`[CandidateStage]: AI detection returned 0 clips, falling back to heuristic.`);
            candidates = heuristicCandidates.length > 0
              ? heuristicCandidates.slice(0, numClips)
              : fallbackClipService.detectClips({
                  segments,
                  videoUrl,
                  numClips,
                  totalDuration: sourceDuration,
                  excludedZones,
                });
            generationMode = 'heuristic';
          } else {
            generationMode = 'ai';
            // Head-to-head relative rerank breaks narrow score clustering on >= 3 finalists
            const topGap =
              candidates.length >= 2
                ? Math.abs(Number(candidates[0]?.virality_score ?? candidates[0]?.clip_score ?? 0) - Number(candidates[1]?.virality_score ?? candidates[1]?.clip_score ?? 0))
                : 0;
            const skipRerank = numClips === 1 && topGap >= 12;
            if (!skipRerank && candidates.length >= 3 && typeof (aiService as any).rerankFinalistsHeadToHead === 'function') {
              candidates = await aiService.rerankFinalistsHeadToHead(candidates, intent || 'viral');
            }
          }
        } catch (aiErr: any) {
          console.warn(`[CandidateStage]: AI detection failed, falling back to heuristic: ${aiErr.message}`);
          candidates = heuristicCandidates.length > 0
            ? heuristicCandidates.slice(0, numClips)
            : fallbackClipService.detectClips({
                segments,
                videoUrl,
                numClips,
                totalDuration: sourceDuration,
                excludedZones,
              });
          generationMode = 'heuristic';
        }
      } else {
        generationMode = 'recovery';
        candidates = fallbackClipService.detectClips({
          segments,
          videoUrl,
          numClips,
          totalDuration: sourceDuration,
          excludedZones,
        });
      }

      return {
        success: true,
        data: {
          candidates,
          generationMode,
          criticFilteredCount,
          rankedCandidates,
        },
        durationMs: Date.now() - startedAt,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err,
        durationMs: Date.now() - startedAt,
      };
    }
  }
}
