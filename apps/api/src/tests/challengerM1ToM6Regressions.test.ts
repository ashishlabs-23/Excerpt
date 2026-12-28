import fs from 'fs';
import os from 'os';
import path from 'path';
import { AIService } from '../services/aiService';
import { firebaseDb } from '../services/firebaseService';
import { ClipRerenderService } from '../services/render/ClipRerenderService';
import { StorageService } from '../services/storageService';

describe('Gate 2 Challenger Regression Tests (M2 & M6)', () => {
  const originalEnv: Record<string, string | undefined> = {};
  const originalFetch = global.fetch;
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'excerpt-challenger-'));
    for (const key of ['NVIDIA_API_KEY', 'GROQ_API_KEY', 'GOOGLE_AI_API_KEY', 'ACTIVE_QUEUE_PATH']) {
      originalEnv[key] = process.env[key];
    }
    process.env.ACTIVE_QUEUE_PATH = path.join(tempRoot, 'active_queue.json');
    process.env.NVIDIA_API_KEY = 'nvapi-challenger-test';
    delete process.env.GROQ_API_KEY;
    delete process.env.GOOGLE_AI_API_KEY;
    firebaseDb.clearAllJobs();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    global.fetch = originalFetch;
    firebaseDb.clearAllJobs();
    for (const [key, val] of Object.entries(originalEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  });

  it('M6: ClipRerenderService falls back to firebaseDb.createRenderJob when Supabase insert resolves with { error }', async () => {
    const storage = StorageService.getInstance();
    jest.spyOn(storage, 'checkObjectExists').mockResolvedValue(false);

    const service = new ClipRerenderService();
    (service as any).db = {
      getSupabase: () => ({
        from: () => ({
          insert: jest.fn().mockResolvedValue({
            data: null,
            error: { message: 'relation "render_jobs" does not exist' },
          }),
        }),
      }),
    };

    await service.enqueueRerender(
      {
        id: 'clip-sb-err',
        job_id: 'job-sb-err',
        start_time: 5,
        end_time: 25,
        metadata: {},
      },
      {
        clipId: 'clip-sb-err',
        userId: 'owner-1',
        censorProfanity: true,
      }
    );

    const queue = firebaseDb.readQueue();
    expect(Array.isArray(queue.render_jobs)).toBe(true);
    expect(queue.render_jobs).toHaveLength(1);
    expect(queue.render_jobs[0].payload).toMatchObject({
      clipId: 'clip-sb-err',
      censorProfanity: true,
    });
  });

  it('M2: rerankFinalistsHeadToHead rejects duplicate, out-of-range, and null/empty-string index arrays', async () => {
    const ai = new AIService();
    const clips: any[] = [
      { id: 'c0', start_time: 0, end_time: 20, title: 'A', hook: 'h0', virality_score: 82 },
      { id: 'c1', start_time: 30, end_time: 50, title: 'B', hook: 'h1', virality_score: 81 },
      { id: 'c2', start_time: 60, end_time: 80, title: 'C', hook: 'h2', virality_score: 80 },
    ];

    for (const invalidOutput of ['[2, 2, 0, 1]', '[2, 99, 0, 1]', '[null, 2, 1]', '["", 2, 1]']) {
      jest.spyOn(ai as any, 'generateWithGemini').mockResolvedValueOnce(invalidOutput);
      const result = await ai.rerankFinalistsHeadToHead(clips, 'viral');
      expect(result.map((c) => c.id)).toEqual(['c0', 'c1', 'c2']);
    }
  });

  it('M2: generateWithNvidia retries transient HTTP 500 when retries=2', async () => {
    const ai = new AIService();
    let calls = 0;
    global.fetch = jest.fn(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false,
          status: 500,
          text: async () => 'Internal Server Error',
          json: async () => ({}),
        } as any;
      }
      return {
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({ choices: [{ message: { content: 'pong' } }] }),
      } as any;
    }) as any;

    const out = await (ai as any).generateWithNvidia('sys', 'usr', 2);
    expect(calls).toBe(2);
    expect(out).toBe('pong');
  });

  it('M2: generateWithNvidia strips unclosed <think> containing bracketed clip refs before final JSON array', async () => {
    const ai = new AIService();
    jest.spyOn(ai as any, 'generateWithGemini').mockRejectedValue(new Error('Gemini down'));
    jest.spyOn(ai as any, 'generateWithGroq').mockRejectedValue(new Error('Groq down'));

    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '',
      json: async () => ({
        choices: [
          {
            message: {
              content: '<think>Comparing [0] vs [1] and [2], final ranking is [2, 0, 1]',
            },
          },
        ],
      }),
    })) as any;

    const clips: any[] = [
      { id: 'c0', start_time: 0, end_time: 20, title: 'A', hook: 'h0', virality_score: 82 },
      { id: 'c1', start_time: 30, end_time: 50, title: 'B', hook: 'h1', virality_score: 81 },
      { id: 'c2', start_time: 60, end_time: 80, title: 'C', hook: 'h2', virality_score: 80 },
    ];

    const reranked = await ai.rerankFinalistsHeadToHead(clips, 'viral');
    expect(reranked.map((c) => c.id)).toEqual(['c2', 'c0', 'c1']);
  });
});
