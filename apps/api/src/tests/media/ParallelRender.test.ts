import { VideoProcessor } from '../../services/videoProcessor';
import fs from 'fs';
import path from 'path';

describe('Parallel Chunked Render Pipeline', () => {
  let processor: VideoProcessor;

  beforeEach(() => {
    processor = new VideoProcessor();
  });

  it('delegates to renderSinglePassClip directly when duration <= 60s', async () => {
    const singlePassSpy = jest.spyOn(processor, 'renderSinglePassClip').mockResolvedValue('/tmp/output.mp4');

    const result = await processor.renderParallelChunkedClip({
      inputPath: '/tmp/input.mp4',
      outputPath: '/tmp/output.mp4',
      start: 0,
      duration: 45,
    }, 2);

    expect(result).toBe('/tmp/output.mp4');
    expect(singlePassSpy).toHaveBeenCalledWith(expect.objectContaining({
      duration: 45,
      enableParallelChunking: false,
    }));

    singlePassSpy.mockRestore();
  });

  it('splits long clips (>60s) into N parallel chunk renders and calls concatVideoChunks', async () => {
    const singlePassSpy = jest.spyOn(processor, 'renderSinglePassClip').mockImplementation(async (opts) => {
      // Mock creating the output file
      return opts.outputPath;
    });

    const concatSpy = jest.spyOn(processor, 'concatVideoChunks').mockResolvedValue('/tmp/output.mp4');

    const result = await processor.renderParallelChunkedClip({
      inputPath: '/tmp/input.mp4',
      outputPath: '/tmp/output.mp4',
      cleanOutputPath: '/tmp/clean.mp4',
      start: 10,
      duration: 80,
    }, 2);

    expect(result).toBe('/tmp/output.mp4');
    // Verify 2 chunk renders were executed for captioned + clean
    expect(singlePassSpy).toHaveBeenCalledTimes(2);

    // Chunk 0: start 10, duration 40
    expect(singlePassSpy).toHaveBeenCalledWith(expect.objectContaining({
      start: 10,
      duration: 40,
      isChunk: true,
    }));

    // Chunk 1: start 50, duration 40
    expect(singlePassSpy).toHaveBeenCalledWith(expect.objectContaining({
      start: 50,
      duration: 40,
      isChunk: true,
    }));

    // Verify concat was invoked for both captioned and clean
    expect(concatSpy).toHaveBeenCalledTimes(2);

    singlePassSpy.mockRestore();
    concatSpy.mockRestore();
  });
});
