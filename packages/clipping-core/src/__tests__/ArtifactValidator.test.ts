import {
  ArtifactValidator,
  MediaProbeData,
} from '../contracts/ArtifactValidator';
import { PipelineError, ErrorCategory } from '../types/errorTaxonomy';

describe('ArtifactValidator (Pure Zero-I/O)', () => {
  const validProbeData: MediaProbeData = {
    filePath: '/tmp/test_media.mp4',
    fileSizeBytes: 2048000,
    durationSec: 42.5,
    videoStreams: [
      {
        codec: 'h264',
        width: 1920,
        height: 1080,
        fps: 30,
        durationSec: 42.5,
        bitrate: 4000000,
      },
    ],
    audioStreams: [
      {
        codec: 'aac',
        durationSec: 42.5,
        bitrate: 192000,
        sampleRate: 48000,
        channels: 2,
      },
    ],
    formatTags: {
      title: 'Valid Video',
    },
  };

  it('validates a complete media container with both video and audio streams', () => {
    const result = ArtifactValidator.validate(validProbeData);
    expect(result.isValid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('validates an audio-only container', () => {
    const audioOnly: MediaProbeData = {
      filePath: '/tmp/podcast.m4a',
      fileSizeBytes: 500000,
      durationSec: 120.0,
      videoStreams: [],
      audioStreams: [
        {
          codec: 'aac',
          durationSec: 120.0,
          sampleRate: 44100,
          channels: 2,
        },
      ],
    };
    const result = ArtifactValidator.validate(audioOnly);
    expect(result.isValid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('validates a video-only container', () => {
    const videoOnly: MediaProbeData = {
      filePath: '/tmp/silent.mp4',
      fileSizeBytes: 150000,
      durationSec: 10.0,
      videoStreams: [
        {
          codec: 'h264',
          width: 1280,
          height: 720,
          fps: 24,
        },
      ],
      audioStreams: [],
    };
    const result = ArtifactValidator.validate(videoOnly);
    expect(result.isValid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('rejects temporary part files (.part and .ytdl)', () => {
    const partFile: MediaProbeData = {
      ...validProbeData,
      filePath: '/tmp/download.mp4.part',
    };
    const resultPart = ArtifactValidator.validate(partFile);
    expect(resultPart.isValid).toBe(false);
    expect(resultPart.errors.some((e) => e.includes('Temporary part file'))).toBe(true);

    const ytdlFile: MediaProbeData = {
      ...validProbeData,
      filePath: '/tmp/download.mp4.ytdl',
    };
    const resultYtdl = ArtifactValidator.validate(ytdlFile);
    expect(resultYtdl.isValid).toBe(false);
    expect(resultYtdl.errors.some((e) => e.includes('Temporary part file'))).toBe(true);
  });

  it('rejects corrupt or undersized files under 1000 bytes', () => {
    const undersized: MediaProbeData = {
      ...validProbeData,
      fileSizeBytes: 420,
    };
    const result = ArtifactValidator.validate(undersized);
    expect(result.isValid).toBe(false);
    expect(result.errors.some((e) => e.includes('minimum required is 1000 bytes'))).toBe(true);
  });

  it('rejects non-positive or NaN durations', () => {
    const zeroDur: MediaProbeData = {
      ...validProbeData,
      durationSec: 0,
    };
    expect(ArtifactValidator.validate(zeroDur).isValid).toBe(false);

    const negDur: MediaProbeData = {
      ...validProbeData,
      durationSec: -5.0,
    };
    expect(ArtifactValidator.validate(negDur).isValid).toBe(false);

    const nanDur: MediaProbeData = {
      ...validProbeData,
      durationSec: NaN,
    };
    expect(ArtifactValidator.validate(nanDur).isValid).toBe(false);
  });

  it('rejects containers with zero video and zero audio streams', () => {
    const emptyContainer: MediaProbeData = {
      ...validProbeData,
      videoStreams: [],
      audioStreams: [],
    };
    const result = ArtifactValidator.validate(emptyContainer);
    expect(result.isValid).toBe(false);
    expect(result.errors.some((e) => e.includes('No valid video or audio streams found'))).toBe(true);
  });

  it('rejects invalid video stream dimensions (width <= 0 or height <= 0)', () => {
    const invalidDimensions: MediaProbeData = {
      ...validProbeData,
      videoStreams: [
        {
          codec: 'h264',
          width: 0,
          height: -10,
        },
      ],
    };
    const result = ArtifactValidator.validate(invalidDimensions);
    expect(result.isValid).toBe(false);
    expect(result.errors.some((e) => e.includes('Invalid video stream width'))).toBe(true);
    expect(result.errors.some((e) => e.includes('Invalid video stream height'))).toBe(true);
  });

  it('warns when video stream codec is unknown or missing', () => {
    const unknownCodec: MediaProbeData = {
      ...validProbeData,
      videoStreams: [
        {
          codec: 'unknown',
          width: 1920,
          height: 1080,
        },
      ],
    };
    const result = ArtifactValidator.validate(unknownCodec);
    expect(result.isValid).toBe(true);
    expect(result.warnings.some((w) => w.includes('Video stream codec is unknown'))).toBe(true);
  });

  it('rejects null or non-object probeData gracefully', () => {
    const result = ArtifactValidator.validate(null as any);
    expect(result.isValid).toBe(false);
    expect(result.errors.some((e) => e.includes('non-null object'))).toBe(true);
  });

  it('constructs a canonical MediaArtifact when probeData is valid', () => {
    const artifact = ArtifactValidator.validateAndBuildArtifact(
      validProbeData,
      'https://example.com/source.mp4',
      'uploaded_mp4',
      'job-test-123'
    );

    expect(artifact.id).toBe('job-test-123');
    expect(artifact.sourceType).toBe('uploaded_mp4');
    expect(artifact.sourceUrl).toBe('https://example.com/source.mp4');
    expect(artifact.storagePath).toBe(validProbeData.filePath);
    expect(artifact.localPath).toBe(validProbeData.filePath);
    expect(artifact.durationSec).toBe(42.5);
    expect(artifact.width).toBe(1920);
    expect(artifact.height).toBe(1080);
    expect(artifact.fps).toBe(30);
    expect(artifact.videoCodec).toBe('h264');
    expect(artifact.audioCodec).toBe('aac');
    expect(artifact.hasAudio).toBe(true);
    expect(artifact.sampleRate).toBe(48000);
    expect(artifact.channels).toBe(2);
    expect(artifact.fileSizeBytes).toBe(2048000);
    expect(artifact.metadata).toEqual({ title: 'Valid Video' });
  });

  it('throws a non-retryable PipelineError with DOWNLOAD category on invalid probeData', () => {
    const corruptProbeData: MediaProbeData = {
      ...validProbeData,
      fileSizeBytes: 50,
      durationSec: -1,
    };

    expect(() => {
      ArtifactValidator.validateAndBuildArtifact(
        corruptProbeData,
        'https://example.com/source.mp4',
        'uploaded_mp4',
        'job-fail-123'
      );
    }).toThrow(PipelineError);

    try {
      ArtifactValidator.validateAndBuildArtifact(
        corruptProbeData,
        'https://example.com/source.mp4',
        'uploaded_mp4',
        'job-fail-123'
      );
    } catch (err: any) {
      expect(err).toBeInstanceOf(PipelineError);
      expect(err.category).toBe(ErrorCategory.DOWNLOAD);
      expect(err.stage).toBe('download_validation');
      expect(err.jobId).toBe('job-fail-123');
      expect(err.retryable).toBe(false);
      expect(err.message).toContain('DOWNLOAD_CORRUPT_ARTIFACT');
    }
  });
});
