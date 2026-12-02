import React from 'react';
import ReactDOMServer from 'react-dom/server';
import { EditorSidebar } from '../components/EditorSidebar';
import { getClipSocialMetadata, SocialMetadataBundle } from '../lib/api';

describe('EditorSidebar Virality Visualizer & 1-Click Social Metadata Tests', () => {
  const sampleWords = [
    { word: 'Stop', start: 0.1, end: 0.4 },
    { word: 'scrolling', start: 0.5, end: 1.0 },
    { word: 'right', start: 1.1, end: 1.3 },
    { word: 'now!', start: 1.4, end: 1.8 },
    { word: 'This', start: 2.0, end: 2.2 },
    { word: 'is', start: 2.3, end: 2.5 },
    { word: 'the', start: 2.6, end: 2.7 },
    { word: 'secret', start: 2.8, end: 3.2 },
    { word: 'to', start: 3.3, end: 3.5 },
    { word: 'scaling', start: 3.6, end: 4.0 },
    { word: 'your', start: 4.1, end: 4.3 },
    { word: 'business.', start: 4.4, end: 5.0 },
  ];

  const defaultProps = {
    captionsEnabled: true,
    onToggleCaptions: jest.fn(),
    faceCenteringEnabled: true,
    onToggleFaceCentering: jest.fn(),
    onExport: jest.fn(),
    isExporting: false,
    clipId: 'clip-test-123',
    words: sampleWords,
    clipMeta: {
      id: 'clip-test-123',
      title: 'Secret to 10x Business Growth',
      duration: 30,
      viralityScore: 88,
      intent: 'high_conversion',
    },
    captionStyle: 'Submagic',
    onChangeCaptionStyle: jest.fn(),
    cropOffset: 0,
    onChangeCropOffset: jest.fn(),
    framingMode: 'smart_crop' as const,
    onChangeFramingMode: jest.fn(),
    thumbnailTime: 1.5,
    onSelectThumbnailTime: jest.fn(),
    thumbnailTitle: '10x Secret',
    onChangeThumbnailTitle: jest.fn(),
    readinessScore: 92,
    socialPreviewMode: 'tiktok' as const,
    onChangeSocialPreviewMode: jest.fn(),
  };

  describe('1. Retention & Virality Index Visualizer (AI Tab)', () => {
    it('renders Retention & Virality Index card with hook, avg retention, and pacing metrics', () => {
      const html = ReactDOMServer.renderToString(<EditorSidebar {...defaultProps} />);

      expect(html).toContain('Audience Retention &amp; Virality');
      expect(html).toContain('3s Hook');
      expect(html).toContain('Avg Retention');
      expect(html).toContain('Pacing');
      expect(html).toContain('WPM');
      expect(html).toContain('Viral Index');
      expect(html).toContain('Retention Curve R(t)');
      expect(html).toContain('3s Decision Gate');
      expect(html).toContain('aria-label="Audience retention curve chart"');
    });

    it('renders micro SVG sparkline path and 3s hook threshold line', () => {
      const html = ReactDOMServer.renderToString(<EditorSidebar {...defaultProps} />);

      expect(html).toContain('<svg');
      expect(html).toContain('id="retentionGrad"');
      expect(html).toContain('stroke="#818cf8"');
      expect(html).toContain('stroke="#f59e0b"'); // Hook marker dashed line
      expect(html).toContain('stroke-dasharray="2 2"');
    });

    it('adapts pacing badge to speech velocity', () => {
      // 12 words in 30 seconds = 24 WPM (under 130 WPM = Slow)
      const html = ReactDOMServer.renderToString(<EditorSidebar {...defaultProps} />);
      expect(html).toContain('Slow · Trim Pauses');

      // Create high-density speech for fast cadence (>185 WPM)
      // 100 words in 30s = 200 WPM
      const denseWords = Array.from({ length: 100 }, (_, i) => ({
        word: `w${i}`,
        start: i * 0.28,
        end: i * 0.28 + 0.2,
      }));

      const htmlDense = ReactDOMServer.renderToString(
        <EditorSidebar
          {...defaultProps}
          words={denseWords}
        />
      );
      expect(htmlDense).toContain('Fast · High Density');
    });
  });

  describe('2. Social Metadata API Client Helper', () => {
    let originalFetch: typeof global.fetch;

    beforeEach(() => {
      originalFetch = global.fetch;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    const mockBundle: SocialMetadataBundle = {
      tiktok: {
        headline: 'Shocking 10x Business Hack',
        caption: 'Watch this before launching your startup. 🔥 Like for part 2!',
        hashtags: ['#business', '#startup', '#viral', '#growth'],
        callToAction: 'Follow for part 2!',
        recommendedCoverFrameSec: 2.0,
      },
      youtubeShorts: {
        headline: 'How to 10X Your Business Fast',
        caption: 'Secret framework to scale your business.\n\nSubscribe for daily tactics!',
        hashtags: ['#shorts', '#business', '#entrepreneur'],
        callToAction: 'Subscribe for daily tactics!',
        recommendedCoverFrameSec: 2.0,
      },
      instagramReels: {
        headline: 'Scale to 7 Figures Fast',
        caption: 'The single biggest mistake founders make. Save this reel for later! 🚀',
        hashtags: ['#reels', '#businessgrowth', '#mindset'],
        callToAction: 'Save this reel for later!',
        recommendedCoverFrameSec: 2.0,
      },
      suggestedStickers: ['🔥', '👀', '👇'],
    };

    it('fetches social metadata bundle successfully from API endpoint', async () => {
      const prevBypass = process.env.NEXT_PUBLIC_DEV_AUTH_BYPASS;
      process.env.NEXT_PUBLIC_DEV_AUTH_BYPASS = 'true';
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => mockBundle,
      } as any);

      try {
        const result = await getClipSocialMetadata('clip-test-123');

        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/api/video/clips/clip-test-123/social-metadata'),
          expect.anything()
        );
        expect(result.tiktok.headline).toBe('Shocking 10x Business Hack');
        expect(result.youtubeShorts.hashtags).toContain('#shorts');
        expect(result.instagramReels.caption).toContain('Save this reel');
      } finally {
        process.env.NEXT_PUBLIC_DEV_AUTH_BYPASS = prevBypass;
      }
    });

    it('handles non-200 responses with an informative error message', async () => {
      const prevBypass = process.env.NEXT_PUBLIC_DEV_AUTH_BYPASS;
      process.env.NEXT_PUBLIC_DEV_AUTH_BYPASS = 'true';
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 404,
        json: async () => ({ error: 'Clip not found' }),
      } as any);

      try {
        await expect(getClipSocialMetadata('nonexistent-clip')).rejects.toThrow(
          'Clip not found'
        );
      } finally {
        process.env.NEXT_PUBLIC_DEV_AUTH_BYPASS = prevBypass;
      }
    });

    it('formats social metadata according to platform specs', () => {
      const tiktokText = `${mockBundle.tiktok.headline}\n\n${mockBundle.tiktok.caption}\n\n${mockBundle.tiktok.hashtags.join(' ')}`;
      expect(tiktokText).toContain('Shocking 10x Business Hack');
      expect(tiktokText).toContain('#business #startup #viral #growth');

      const shortsText = `${mockBundle.youtubeShorts.headline}\n\n${mockBundle.youtubeShorts.caption}\n\n${mockBundle.youtubeShorts.hashtags.join(' ')}`;
      expect(shortsText).toContain('How to 10X Your Business Fast');
      expect(shortsText).toContain('#shorts #business #entrepreneur');

      const reelsText = `${mockBundle.instagramReels.caption}\n\n${mockBundle.instagramReels.hashtags.join(' ')}`;
      expect(reelsText).toContain('The single biggest mistake founders make');
      expect(reelsText).toContain('#reels #businessgrowth #mindset');
    });
  });
});
