import fs from 'fs';
import path from 'path';
import child_process from 'child_process';
import { TranscriptionService } from '../../services/transcriptionService';
import { VideoProcessor, getBinaryPath } from '../../services/videoProcessor';

describe('TranscriptionChunkAccuracy & Sample-Accurate Audio Slicing (P0 Defect Fix)', () => {
  let service: TranscriptionService;
  const mockTempDir = path.join(__dirname, '../../../../temp/transcription_accuracy_test');

  beforeAll(() => {
    if (!fs.existsSync(mockTempDir)) {
      fs.mkdirSync(mockTempDir, { recursive: true });
    }
  });

  afterAll(() => {
    try {
      if (fs.existsSync(mockTempDir)) {
        fs.rmSync(mockTempDir, { recursive: true, force: true });
      }
    } catch {}
  });

  beforeEach(() => {
    service = new TranscriptionService();
    jest.restoreAllMocks();
  });

  describe('1. Sample-Accurate FFmpeg Slicing Arguments (_splitAudio)', () => {
    test('_splitAudio uses -accurate_seek, pcm_s16le 16kHz mono WAV and eliminates -c copy', async () => {
      const mockInput = path.join(mockTempDir, 'mock_input.mp3');
      fs.writeFileSync(mockInput, Buffer.alloc(1024));

      // Mock VideoProcessor.prototype.getVideoDuration to 1300 seconds (yielding 3 chunks: 0-600, 600-1200, 1200-1300)
      jest.spyOn(VideoProcessor.prototype, 'getVideoDuration').mockResolvedValue(1300);

      const capturedInvocations: Array<{ file: string; args: string[] }> = [];
      const execFileSpy = jest.spyOn(child_process, 'execFile').mockImplementation(
        ((file: any, args: any, callback: any) => {
          capturedInvocations.push({ file, args });
          // Create dummy chunk file so it exists
          const chunkPath = args[args.length - 1];
          fs.writeFileSync(chunkPath, Buffer.from('RIFF mock wav data'));
          callback(null, '', '');
          return {} as any;
        }) as any
      );

      const chunks = await (service as any)._splitAudio(mockInput);

      expect(chunks).toHaveLength(3);
      expect(capturedInvocations).toHaveLength(3);

      for (let i = 0; i < capturedInvocations.length; i++) {
        const { file, args } = capturedInvocations[i];

        // 1. Cross-platform ffmpeg binary path
        const expectedFfmpeg = getBinaryPath('ffmpeg');
        expect(file).toBe(expectedFfmpeg);

        // 2. Strict sample-accurate seek flag
        expect(args).toContain('-accurate_seek');

        // 3. Absolute elimination of packet-stream copy (-c copy)
        expect(args).not.toContain('copy');
        const cIndex = args.indexOf('-c');
        if (cIndex !== -1) {
          expect(args[cIndex + 1]).not.toBe('copy');
        }

        // 4. Exact 16kHz mono uncompressed PCM audio re-encoding parameters
        const caIndex = args.indexOf('-c:a');
        expect(caIndex).toBeGreaterThan(-1);
        expect(args[caIndex + 1]).toBe('pcm_s16le');

        const arIndex = args.indexOf('-ar');
        expect(arIndex).toBeGreaterThan(-1);
        expect(args[arIndex + 1]).toBe('16000');

        const acIndex = args.indexOf('-ac');
        expect(acIndex).toBeGreaterThan(-1);
        expect(args[acIndex + 1]).toBe('1');

        // 5. Output file must be a .wav container
        const outPath = args[args.length - 1];
        expect(outPath.endsWith('.wav')).toBe(true);
        expect(chunks[i].endsWith('.wav')).toBe(true);
      }

      // Cleanup created dummy chunks
      for (const c of chunks) {
        try { fs.unlinkSync(c); } catch {}
      }
      try { fs.unlinkSync(mockInput); } catch {}
    });

    test('_splitAudio handles zero, negative, or invalid duration cleanly without throwing', async () => {
      const mockInput = path.join(mockTempDir, 'mock_zero_dur.mp3');
      fs.writeFileSync(mockInput, Buffer.alloc(512));

      jest.spyOn(VideoProcessor.prototype, 'getVideoDuration').mockResolvedValue(0);
      const chunksZero = await (service as any)._splitAudio(mockInput);
      expect(chunksZero).toEqual([]);

      jest.spyOn(VideoProcessor.prototype, 'getVideoDuration').mockResolvedValue(-10);
      const chunksNeg = await (service as any)._splitAudio(mockInput);
      expect(chunksNeg).toEqual([]);

      jest.spyOn(VideoProcessor.prototype, 'getVideoDuration').mockResolvedValue(NaN);
      const chunksNaN = await (service as any)._splitAudio(mockInput);
      expect(chunksNaN).toEqual([]);

      try { fs.unlinkSync(mockInput); } catch {}
    });
  });

  describe('2. MIME Type & Container Format in _transcribeChunk', () => {
    test('_transcribeChunk handles .wav files sending audio/wav and audio.wav', async () => {
      const mockWavPath = path.join(mockTempDir, 'test_sample.wav');
      fs.writeFileSync(mockWavPath, Buffer.from('RIFF mock wav data'));

      let capturedBody: any = null;
      global.fetch = jest.fn().mockImplementation(async (url: any, init: any) => {
        capturedBody = init.body;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-request-id': 'req_wav_123' }),
          json: async () => ({
            text: 'Hello world',
            segments: [{ start: 0, end: 1.5, text: 'Hello world', words: [] }],
          }),
        } as any;
      });

      const result = await (service as any)._transcribeChunk(mockWavPath);
      expect(result.text).toContain('Hello world');
      expect(capturedBody).toBeInstanceOf(FormData);

      // Verify formData contains audio.wav
      const fileEntry = capturedBody.get('file');
      expect(fileEntry).toBeDefined();
      expect(fileEntry.type).toBe('audio/wav');
      expect(fileEntry.name).toBe('audio.wav');

      try { fs.unlinkSync(mockWavPath); } catch {}
    });

    test('_transcribeChunk preserves audio/mpeg and audio.mp3 for legacy .mp3 files', async () => {
      const mockMp3Path = path.join(mockTempDir, 'test_sample.mp3');
      fs.writeFileSync(mockMp3Path, Buffer.from('mock mp3 data'));

      let capturedBody: any = null;
      global.fetch = jest.fn().mockImplementation(async (url: any, init: any) => {
        capturedBody = init.body;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-request-id': 'req_mp3_123' }),
          json: async () => ({
            text: 'Testing mp3',
            segments: [{ start: 0, end: 1.0, text: 'Testing mp3', words: [] }],
          }),
        } as any;
      });

      const result = await (service as any)._transcribeChunk(mockMp3Path);
      expect(result.text).toContain('Testing mp3');
      expect(capturedBody).toBeInstanceOf(FormData);

      const fileEntry = capturedBody.get('file');
      expect(fileEntry).toBeDefined();
      expect(fileEntry.type).toBe('audio/mpeg');
      expect(fileEntry.name).toBe('audio.mp3');

      try { fs.unlinkSync(mockMp3Path); } catch {}
    });
  });

  describe('3. Guaranteed Temp File Cleanup via try ... finally', () => {
    test('cleans up intermediate audioPath and all .wav chunks on successful multi-chunk transcription', async () => {
      const mockVideo = path.join(mockTempDir, 'video_large.mp4');
      const expectedAudio = path.join(mockTempDir, 'video_large_audio.mp3');
      fs.writeFileSync(mockVideo, 'mock video data');

      jest.spyOn(VideoProcessor.prototype, 'extractAudio').mockImplementation(async (_v, out) => {
        // Create 25 MB dummy audio to trigger neural chunking
        const buffer = Buffer.alloc(25 * 1024 * 1024);
        fs.writeFileSync(out, buffer);
        return out;
      });

      const chunk1 = path.join(mockTempDir, 'chunk_000.wav');
      const chunk2 = path.join(mockTempDir, 'chunk_001.wav');

      jest.spyOn(service as any, '_splitAudio').mockImplementation(async () => {
        fs.writeFileSync(chunk1, 'chunk1');
        fs.writeFileSync(chunk2, 'chunk2');
        return [chunk1, chunk2];
      });

      jest.spyOn(service as any, '_transcribeChunk').mockImplementation(async (c: any) => ({
        text: `Transcribed ${path.basename(c)}`,
        segments: [{ start: 0, end: 10, text: `Segment from ${path.basename(c)}`, words: [] }],
        words: [],
      }));

      const result = await service.transcribe(mockVideo);

      expect(result.segments).toHaveLength(2);
      // Guarantee both chunks and intermediate audioPath are deleted
      expect(fs.existsSync(chunk1)).toBe(false);
      expect(fs.existsSync(chunk2)).toBe(false);
      expect(fs.existsSync(expectedAudio)).toBe(false);

      try { fs.unlinkSync(mockVideo); } catch {}
    });

    test('guarantees cleanup of all created temporary .wav chunks even when _transcribeChunk throws an error', async () => {
      const mockVideo = path.join(mockTempDir, 'video_error.mp4');
      const expectedAudio = path.join(mockTempDir, 'video_error_audio.mp3');
      fs.writeFileSync(mockVideo, 'mock video');

      jest.spyOn(VideoProcessor.prototype, 'extractAudio').mockImplementation(async (_v, out) => {
        fs.writeFileSync(out, Buffer.alloc(22 * 1024 * 1024));
        return out;
      });

      const chunk1 = path.join(mockTempDir, 'chunk_err_000.wav');
      const chunk2 = path.join(mockTempDir, 'chunk_err_001.wav');
      const chunk3 = path.join(mockTempDir, 'chunk_err_002.wav');

      jest.spyOn(service as any, '_splitAudio').mockImplementation(async () => {
        fs.writeFileSync(chunk1, 'chunk1');
        fs.writeFileSync(chunk2, 'chunk2');
        fs.writeFileSync(chunk3, 'chunk3');
        return [chunk1, chunk2, chunk3];
      });

      // Fail on chunk 2
      let callCount = 0;
      jest.spyOn(service as any, '_transcribeChunk').mockImplementation(async () => {
        callCount++;
        if (callCount === 2) {
          throw new Error('TRANSCRIPTION_TIMEOUT: Groq fetch aborted after 90s');
        }
        return { text: 'ok', segments: [], words: [] };
      });

      await expect(service.transcribe(mockVideo)).rejects.toThrow('TRANSCRIPTION_TIMEOUT');

      // Crucial assertion: despite exception, ALL chunks and audioPath must be wiped from disk
      expect(fs.existsSync(chunk1)).toBe(false);
      expect(fs.existsSync(chunk2)).toBe(false);
      expect(fs.existsSync(chunk3)).toBe(false);
      expect(fs.existsSync(expectedAudio)).toBe(false);

      try { fs.unlinkSync(mockVideo); } catch {}
    });

    test('transcribes short audio (< 20MB) in a single pass without splitting and unlinks audioPath', async () => {
      const mockVideo = path.join(mockTempDir, 'video_short.mp4');
      const expectedAudio = path.join(mockTempDir, 'video_short_audio.mp3');
      fs.writeFileSync(mockVideo, 'mock short video');

      jest.spyOn(VideoProcessor.prototype, 'extractAudio').mockImplementation(async (_v, out) => {
        // 5 MB audio
        fs.writeFileSync(out, Buffer.alloc(5 * 1024 * 1024));
        return out;
      });

      const splitAudioSpy = jest.spyOn(service as any, '_splitAudio');
      jest.spyOn(service as any, '_transcribeChunk').mockResolvedValue({
        text: 'Short audio transcript',
        segments: [{ start: 0, end: 5.0, text: 'Short audio transcript', words: [] }],
        words: [],
      });

      const result = await service.transcribe(mockVideo);

      expect(splitAudioSpy).not.toHaveBeenCalled();
      expect(result.text).toBe('Short audio transcript');
      expect(fs.existsSync(expectedAudio)).toBe(false);

      try { fs.unlinkSync(mockVideo); } catch {}
    });

    test('handles empty audio file (0 bytes) gracefully returning empty transcript', async () => {
      const mockVideo = path.join(mockTempDir, 'video_empty.mp4');
      const expectedAudio = path.join(mockTempDir, 'video_empty_audio.mp3');
      fs.writeFileSync(mockVideo, 'empty');

      jest.spyOn(VideoProcessor.prototype, 'extractAudio').mockImplementation(async (_v, out) => {
        fs.writeFileSync(out, Buffer.alloc(0)); // 0-byte file
        return out;
      });

      const result = await service.transcribe(mockVideo);
      expect(result).toEqual({ text: '', segments: [], words: [] });
      expect(fs.existsSync(expectedAudio)).toBe(false);

      try { fs.unlinkSync(mockVideo); } catch {}
    });
  });
});
