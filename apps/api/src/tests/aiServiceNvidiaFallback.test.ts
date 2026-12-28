import { AIService } from '../services/aiService';

describe('M2 AIService NVIDIA Nemotron 3.5 Fallback', () => {
  const originalEnv: Record<string, string | undefined> = {};
  const originalFetch = global.fetch;

  const sampleClipsPayload = [
    {
      start_time: 12,
      end_time: 38,
      title: 'Nemotron Highlight',
      hook: 'Nobody expected this turn!',
      summary: 'A sharp insight with a complete payoff.',
      reason: 'High curiosity and clean conclusion.',
      clip_score: 91,
      face_focus_score: 85,
    },
  ];

  function mockFetchJson(status: number, body: unknown) {
    const fn = jest.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    } as any);
    global.fetch = fn as any;
    return fn;
  }

  beforeEach(() => {
    for (const key of [
      'NVIDIA_API_KEY',
      'NVIDIA_CLIP_MODEL',
      'GOOGLE_AI_API_KEY',
      'GROQ_API_KEY',
    ]) {
      originalEnv[key] = process.env[key];
    }
    delete process.env.GOOGLE_AI_API_KEY;
    delete process.env.GROQ_API_KEY;
    delete process.env.NVIDIA_CLIP_MODEL;
    process.env.NVIDIA_API_KEY = 'nvapi-test-key-000';

    (AIService as any)._isHealthCheckExhausted = false;
    (AIService as any)._exhaustedAt = 0;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    global.fetch = originalFetch;
    for (const [key, val] of Object.entries(originalEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  });

  describe('detectClips NVIDIA fallback', () => {
    it('falls back to NVIDIA Nemotron on Gemini/Groq errors, strips <think> tags, sets telemetry, and honors NVIDIA_CLIP_MODEL', async () => {
      const ai = new AIService();
      jest
        .spyOn(ai as any, 'generateWithGemini')
        .mockRejectedValue(new Error('429 quota exceeded'));
      jest
        .spyOn(ai as any, 'generateWithGroq')
        .mockRejectedValue(new Error('429 rate limit exceeded'));
      const ollamaSpy = jest
        .spyOn(ai as any, 'generateWithOllama')
        .mockRejectedValue(new Error('Ollama should not be called'));

      const fetchMock = mockFetchJson(200, {
        choices: [
          {
            message: {
              content: `<think>Considering candidate timestamps 12-38...</think>\n${JSON.stringify(
                sampleClipsPayload
              )}`,
            },
          },
        ],
      });

      const clips = await ai.detectClips(
        '0.0s: Nobody expected this turn! Wait for the complete payoff at thirty seconds.',
        'https://example.com/video.mp4',
        1
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://integrate.api.nvidia.com/v1/chat/completions');
      expect(init.method).toBe('POST');
      expect(init.headers.Authorization).toBe('Bearer nvapi-test-key-000');

      const parsedBody = JSON.parse(init.body);
      expect(parsedBody.model).toBe('nvidia/nemotron-3.5-lightning-30b-a3b');

      expect(ollamaSpy).not.toHaveBeenCalled();
      expect(ai.lastTelemetry?.provider_used).toBe('NVIDIA');
      expect(clips).toHaveLength(1);
      expect(clips[0]).toMatchObject({
        start_time: 12,
        end_time: 38,
        title: 'Nemotron Highlight',
        video_url: 'https://example.com/video.mp4',
        virality_score: 91,
      });

      // Respects NVIDIA_CLIP_MODEL override
      process.env.NVIDIA_CLIP_MODEL = 'nvidia/nemotron-custom-model';
      const customFetch = mockFetchJson(200, {
        choices: [
          {
            message: {
              content: JSON.stringify(sampleClipsPayload),
            },
          },
        ],
      });

      await ai.detectClips(
        '0.0s: Another transcript segment with enough length to detect clips.',
        'https://example.com/video2.mp4',
        1
      );
      expect(JSON.parse(customFetch.mock.calls[0][1].body).model).toBe(
        'nvidia/nemotron-custom-model'
      );
    });

    it('fails fast without retrying when NVIDIA_API_KEY is missing and falls through to Ollama', async () => {
      delete process.env.NVIDIA_API_KEY;
      const ai = new AIService();
      jest
        .spyOn(ai as any, 'generateWithGemini')
        .mockRejectedValue(new Error('Gemini unavailable'));
      jest
        .spyOn(ai as any, 'generateWithGroq')
        .mockRejectedValue(new Error('Groq unavailable'));
      const ollamaSpy = jest
        .spyOn(ai as any, 'generateWithOllama')
        .mockResolvedValue(JSON.stringify(sampleClipsPayload));

      const fetchMock = mockFetchJson(200, {});

      const clips = await ai.detectClips(
        '0.0s: Transcript falling through to Ollama when NVIDIA key is absent.',
        'https://example.com/video.mp4',
        1
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(ollamaSpy).toHaveBeenCalledTimes(1);
      expect(ai.lastTelemetry?.provider_used).toBe('Ollama');
      expect(clips).toHaveLength(1);
    });

    it.each([401, 403])(
      'fails fast without NVIDIA retry loop on HTTP %i and falls through to Ollama cleanly',
      async (statusCode) => {
        const ai = new AIService();
        jest
          .spyOn(ai as any, 'generateWithGemini')
          .mockRejectedValue(new Error('Gemini 429'));
        jest
          .spyOn(ai as any, 'generateWithGroq')
          .mockRejectedValue(new Error('Groq 429'));
        const ollamaSpy = jest
          .spyOn(ai as any, 'generateWithOllama')
          .mockResolvedValue(JSON.stringify(sampleClipsPayload));

        const fetchMock = mockFetchJson(statusCode, { error: 'unauthorized' });

        const clips = await ai.detectClips(
          '0.0s: Transcript where NVIDIA returns auth error and falls through to Ollama.',
          'https://example.com/video.mp4',
          1
        );

        // Fail-fast: StageExecutor must not retry retryable=false 401/403 errors
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(ollamaSpy).toHaveBeenCalledTimes(1);
        expect(ai.lastTelemetry?.provider_used).toBe('Ollama');
        expect(clips).toHaveLength(1);
      }
    );

    it('rejects cleanly when NVIDIA returns 401 and Ollama also fails', async () => {
      const ai = new AIService();
      jest.spyOn(ai as any, 'sleep').mockResolvedValue(undefined);
      jest
        .spyOn(ai as any, 'generateWithGemini')
        .mockRejectedValue(new Error('Gemini 429'));
      jest
        .spyOn(ai as any, 'generateWithGroq')
        .mockRejectedValue(new Error('Groq 429'));
      jest
        .spyOn(ai as any, 'generateWithOllama')
        .mockRejectedValue(new Error('Ollama offline'));

      const fetchMock = mockFetchJson(401, { error: 'unauthorized' });

      await expect(
        ai.detectClips(
          '0.0s: Transcript where all providers fail including Ollama.',
          'https://example.com/video.mp4',
          1
        )
      ).rejects.toThrow(/AI detection failed|Ollama offline|quota exceeded \(429\)/i);

      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  describe('rerankFinalistsHeadToHead NVIDIA fallback', () => {
    const baseClips: any[] = [
      { id: 'c0', start_time: 0, end_time: 20, title: 'A', hook: 'h0', virality_score: 82 },
      { id: 'c1', start_time: 30, end_time: 50, title: 'B', hook: 'h1', virality_score: 81 },
      { id: 'c2', start_time: 60, end_time: 80, title: 'C', hook: 'h2', virality_score: 80 },
    ];

    it('falls back to NVIDIA when Gemini and Groq throw and reorders valid permutation', async () => {
      const ai = new AIService();
      jest
        .spyOn(ai as any, 'generateWithGemini')
        .mockRejectedValue(new Error('429 quota exceeded'));
      jest
        .spyOn(ai as any, 'generateWithGroq')
        .mockRejectedValue(new Error('Groq rate limit'));
      const fetchMock = mockFetchJson(200, {
        choices: [
          {
            message: {
              content: '<think>Clip 2 has the strongest open loop.</think>[2, 0, 1]',
            },
          },
        ],
      });

      const reranked = await ai.rerankFinalistsHeadToHead(baseClips, 'viral');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(reranked.map((c) => c.id)).toEqual(['c2', 'c0', 'c1']);
    });

    it('returns original order when Gemini, Groq, and NVIDIA all fail', async () => {
      const ai = new AIService();
      jest
        .spyOn(ai as any, 'generateWithGemini')
        .mockRejectedValue(new Error('Gemini failed'));
      jest
        .spyOn(ai as any, 'generateWithGroq')
        .mockRejectedValue(new Error('Groq failed'));
      mockFetchJson(503, { error: 'service unavailable' });

      const reranked = await ai.rerankFinalistsHeadToHead(baseClips, 'viral');
      expect(reranked.map((c) => c.id)).toEqual(['c0', 'c1', 'c2']);
    });
  });

  describe('healthCheck NVIDIA fallback', () => {
    it('returns true when Gemini and Groq fail but NVIDIA responds pong', async () => {
      const ai = new AIService();
      jest
        .spyOn(ai as any, 'generateWithGemini')
        .mockRejectedValue(new Error('Gemini down'));
      jest
        .spyOn(ai as any, 'generateWithGroq')
        .mockRejectedValue(new Error('Groq down'));
      const fetchMock = mockFetchJson(200, {
        choices: [{ message: { content: 'pong' } }],
      });

      const healthy = await ai.healthCheck();
      expect(healthy).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
