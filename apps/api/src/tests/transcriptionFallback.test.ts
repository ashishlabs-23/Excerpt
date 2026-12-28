import fs from 'fs';
import os from 'os';
import path from 'path';
import { TranscriptionService } from '../services/transcriptionService';
import { TranscriptionCircuitBreaker } from '../services/TranscriptionCircuitBreaker';
import { VideoProcessor } from '../services/videoProcessor';

describe('M5 OpenAI whisper-1 Fallback Normalization', () => {
  const originalEnv: Record<string, string | undefined> = {};
  const originalFetch = global.fetch;
  let tempDir: string;

  beforeEach(() => {
    for (const key of ['GROQ_API_KEY', 'OPENAI_API_KEY']) {
      originalEnv[key] = process.env[key];
    }
    process.env.GROQ_API_KEY = 'groq-test-expired-key';
    process.env.OPENAI_API_KEY = 'sk-openai-test-key';
    TranscriptionCircuitBreaker.getInstance().recordSuccess();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'excerpt-m5-transcribe-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    global.fetch = originalFetch;
    TranscriptionCircuitBreaker.getInstance().recordSuccess();
    for (const [key, val] of Object.entries(originalEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  function createAudioStub(name = 'sample.wav'): string {
    const p = path.join(tempDir, name);
    fs.writeFileSync(p, Buffer.from('RIFF mock audio payload'));
    return p;
  }

  function mockGroqThenOpenAI(
    groqStatus: number,
    openAiData: unknown,
    openAiReqId = 'oa-req-123'
  ) {
    const fn = jest.fn(async (url: any, _init?: any) => {
      const target = String(url);
      if (target.includes('api.groq.com')) {
        return {
          ok: false,
          status: groqStatus,
          headers: new Headers({ 'x-request-id': 'groq-err-1' }),
          text: async () => JSON.stringify({ error: { message: `Groq ${groqStatus}` } }),
        } as any;
      }
      if (target.includes('api.openai.com/v1/audio/transcriptions')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-request-id': openAiReqId }),
          json: async () => openAiData,
          text: async () => JSON.stringify(openAiData),
        } as any;
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    });
    global.fetch = fn as any;
    return fn;
  }

  it('falls back to OpenAI whisper-1 on Groq 401 via transcribe() and normalizes text, segments, words, and telemetry', async () => {
    const service = new TranscriptionService();
    const videoPath = path.join(tempDir, 'clip_source.mp4');
    fs.writeFileSync(videoPath, Buffer.from('mock mp4'));

    jest.spyOn(VideoProcessor.prototype, 'extractAudio').mockImplementation(async (_v, out) => {
      fs.writeFileSync(out, Buffer.alloc(1024, 0x11));
      return out;
    });

    const fetchMock = mockGroqThenOpenAI(401, {
      text: 'Hello world. Second line here.',
      segments: [
        { start: 0, end: 1.5, text: ' Hello world. ' },
        { start: 1.5, end: 3.2, text: ' Second line here. ' },
      ],
      words: [
        { word: 'Hello', start: 0.0, end: 0.6, probability: 0.96 },
        { word: 'world.', start: 0.65, end: 1.4, confidence: 0.91 },
      ],
    });

    const result = await service.transcribe(videoPath);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [oaUrl, oaInit] = fetchMock.mock.calls[1];
    expect(oaUrl).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(oaInit.headers.Authorization).toBe('Bearer sk-openai-test-key');
    expect((oaInit.body as FormData).get('model')).toBe('whisper-1');

    expect(result.text).toBe(
      '[0.0s - 1.5s]: Hello world.\n[1.5s - 3.2s]: Second line here.'
    );
    expect(result.segments).toHaveLength(2);
    expect(result.words).toEqual([
      { word: 'Hello', start: 0, end: 0.6, confidence: 0.96 },
      { word: 'world.', start: 0.65, end: 1.4, confidence: 0.91 },
    ]);
    expect(result.telemetry).toMatchObject({
      provider: 'openai',
      model: 'whisper-1',
      outcome: 'success',
      httpStatus: 200,
      providerRequestId: 'oa-req-123',
      retryable: false,
      circuitBreakerState: 'CLOSED',
    });
  });

  it('falls back to OpenAI whisper-1 on Groq 429 after retries and extracts segment-nested words when top-level words are absent', async () => {
    const service = new TranscriptionService();
    const audioPath = createAudioStub();

    const fetchMock = mockGroqThenOpenAI(429, {
      text: 'Nested words test',
      segments: [
        {
          start: 2,
          end: 4.5,
          text: 'Nested words test',
          words: [
            { word: 'Nested', start: 2.0, end: 2.5, probability: 0.88 },
            { word: 'words', start: 2.6, end: 3.1 },
          ],
        },
      ],
    });

    const result = await (service as any)._transcribeChunk(audioPath, undefined, 3);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.text).toBe('[2.0s - 4.5s]: Nested words test');
    expect(result.words).toEqual([
      { word: 'Nested', start: 2, end: 2.5, confidence: 0.88 },
      { word: 'words', start: 2.6, end: 3.1, confidence: 1 },
    ]);
    expect(result.telemetry).toMatchObject({
      provider: 'openai',
      model: 'whisper-1',
      outcome: 'success',
      httpStatus: 200,
    });
  });

  it('coerces non-finite segment start/end to finite numbers without NaN and falls back to oaData.text.trim() when segments are empty', async () => {
    const service = new TranscriptionService();
    const audioMalformed = createAudioStub('malformed.wav');

    mockGroqThenOpenAI(401, {
      text: 'Fallback text',
      segments: [
        { start: undefined, end: 'bad', text: 'First bad segment' },
        { start: 2.5, end: Number.NaN, text: 'Second partial segment' },
      ],
    });

    const malformedRes = await (service as any)._transcribeChunk(audioMalformed);
    expect(malformedRes.segments).toHaveLength(2);
    for (const seg of malformedRes.segments) {
      expect(Number.isFinite(seg.start)).toBe(true);
      expect(Number.isFinite(seg.end)).toBe(true);
    }
    expect(malformedRes.segments[0].start).toBe(0);
    expect(malformedRes.segments[0].end).toBe(0);
    expect(malformedRes.segments[1].start).toBe(2.5);
    expect(malformedRes.segments[1].end).toBe(2.5);
    expect(malformedRes.text).toContain('[0.0s - 0.0s]: First bad segment');
    expect(malformedRes.text).toContain('[2.5s - 2.5s]: Second partial segment');

    const audioEmptySegs = createAudioStub('empty_segs.wav');
    mockGroqThenOpenAI(401, {
      text: '   Plain OpenAI fallback transcript   ',
      segments: [],
      words: [],
    });

    const emptySegsRes = await (service as any)._transcribeChunk(audioEmptySegs);
    expect(emptySegsRes.segments).toEqual([]);
    expect(emptySegsRes.text).toBe('Plain OpenAI fallback transcript');
    expect(emptySegsRes.telemetry).toMatchObject({
      provider: 'openai',
      model: 'whisper-1',
      outcome: 'success',
      httpStatus: 200,
    });
  });
});
