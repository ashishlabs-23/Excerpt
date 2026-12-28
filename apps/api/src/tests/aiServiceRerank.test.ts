import { AIService } from '../services/aiService';

describe('AIService P0 research upgrades', () => {
  let savedGroqKey: string | undefined;
  let savedNvidiaKey: string | undefined;

  beforeEach(() => {
    savedGroqKey = process.env.GROQ_API_KEY;
    savedNvidiaKey = process.env.NVIDIA_API_KEY;
    delete process.env.GROQ_API_KEY;
    delete process.env.NVIDIA_API_KEY;
  });

  afterEach(() => {
    if (savedGroqKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = savedGroqKey;
    if (savedNvidiaKey === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = savedNvidiaKey;
  });

  it('injects signalSummaryText into system prompt during detectClips', async () => {
    const ai = new AIService();
    let capturedSystemPrompt = '';
    jest.spyOn(ai as any, 'generateWithGemini').mockImplementation(async (sys: unknown) => {
      capturedSystemPrompt = String(sys);
      return JSON.stringify([
        {
          start_time: 10,
          end_time: 35,
          title: 'Peak Moment',
          hook: 'Wait for this!',
          summary: 'High energy payoff',
          virality_score: 90,
        },
      ]);
    });

    const clips = await ai.detectClips(
      '0.0s: hello world and wait for this huge reveal right now',
      'https://example.com/v.mp4',
      1,
      [],
      'viral',
      undefined,
      undefined,
      'MULTIMODAL SIGNAL PEAKS (per-video normalized):\n12s [audio=1.00, silence_to_spike]'
    );

    expect(clips.length).toBe(1);
    expect(capturedSystemPrompt).toContain('MULTIMODAL SIGNAL PEAKS');
    expect(capturedSystemPrompt).toContain('silence_to_spike');
  });

  it('reorders finalists head-to-head when LLM returns valid permutation and falls back safely otherwise', async () => {
    const ai = new AIService();
    const baseClips: any[] = [
      { id: 'c0', start_time: 0, end_time: 20, title: 'A', hook: 'h0', virality_score: 82 },
      { id: 'c1', start_time: 30, end_time: 50, title: 'B', hook: 'h1', virality_score: 81 },
      { id: 'c2', start_time: 60, end_time: 80, title: 'C', hook: 'h2', virality_score: 80 },
    ];

    const spy = jest.spyOn(ai as any, 'generateWithGemini').mockResolvedValueOnce('[2, 0, 1]');
    const reranked = await ai.rerankFinalistsHeadToHead(baseClips, 'viral');
    expect(reranked.map(c => c.id)).toEqual(['c2', 'c0', 'c1']);

    // Incomplete / invalid order falls back safely to original
    spy.mockResolvedValueOnce('[0, 0]');
    const fallbackIncomplete = await ai.rerankFinalistsHeadToHead(baseClips, 'viral');
    expect(fallbackIncomplete.map(c => c.id)).toEqual(['c0', 'c1', 'c2']);

    // Provider error falls back safely to original
    spy.mockRejectedValueOnce(new Error('quota exceeded'));
    const fallbackErr = await ai.rerankFinalistsHeadToHead(baseClips, 'viral');
    expect(fallbackErr.map(c => c.id)).toEqual(['c0', 'c1', 'c2']);

    // < 3 clips skips LLM call completely
    const callsBefore = spy.mock.calls.length;
    const shortResult = await ai.rerankFinalistsHeadToHead(baseClips.slice(0, 2), 'viral');
    expect(shortResult.map(c => c.id)).toEqual(['c0', 'c1']);
    expect(spy.mock.calls.length).toBe(callsBefore);
  });
});
