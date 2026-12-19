import { RawClipCandidate } from '../../types/pipeline';

export class CandidateClusterer {
  /**
   * Clusters candidates to ensure diversity and selects the best from each cluster.
   */
  public clusterCandidates(candidates: RawClipCandidate[]): RawClipCandidate[] {
    // Sort by confidence descending so the strongest candidate anchors each cluster
    const sorted = [...candidates].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0));
    const clusters: RawClipCandidate[][] = [];

    for (const candidate of sorted) {
      const candidateDuration = candidate.end_time - candidate.start_time;
      let addedToCluster = false;

      for (const cluster of clusters) {
        const representative = cluster[0];
        const repDuration = representative.end_time - representative.start_time;

        // 1. Safe symmetric temporal overlap (guard zero/negative durations)
        const startMax = Math.max(candidate.start_time, representative.start_time);
        const endMin = Math.min(candidate.end_time, representative.end_time);
        const overlapDuration = Math.max(0, endMin - startMax);
        const minDuration = Math.min(candidateDuration, repDuration);
        const temporalOverlapRatio = minDuration > 0 ? overlapDuration / minDuration : 0;

        // 2. Semantic Similarity (require non-empty matching emotion or Unicode Jaccard > 0.6)
        const emotionMatch = Boolean(
          candidate.emotion && representative.emotion && candidate.emotion === representative.emotion
        );
        const semanticMatch =
          emotionMatch ||
          this.calculateTextSimilarity(candidate.summary, representative.summary) > 0.6;

        // 3. Shared Events / Actors (if temporal overlap is high, it's the same event)
        if (temporalOverlapRatio > 0.4 || (temporalOverlapRatio > 0.2 && semanticMatch)) {
          cluster.push(candidate);
          addedToCluster = true;
          break;
        }
      }

      if (!addedToCluster) {
        clusters.push([candidate]);
      }
    }

    // Because input is sorted descending by confidence, cluster[0] is the highest-confidence representative
    return clusters.map(cluster => cluster[0]);
  }

  private calculateTextSimilarity(a: string, b: string): number {
    if (!a || !b) return 0;
    const wordsA = new Set(a.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
    const wordsB = new Set(b.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
    if (wordsA.size === 0 || wordsB.size === 0) return 0;
    let intersectionSize = 0;
    for (const word of wordsA) {
      if (wordsB.has(word)) intersectionSize++;
    }
    const unionSize = wordsA.size + wordsB.size - intersectionSize;
    return unionSize === 0 ? 0 : intersectionSize / unionSize;
  }
}
