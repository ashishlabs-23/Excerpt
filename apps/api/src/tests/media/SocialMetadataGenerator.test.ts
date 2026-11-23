/**
 * SocialMetadataGenerator.test.ts
 */

import { SocialMetadataGenerator } from '../../services/intelligence/SocialMetadataGenerator';

describe('SocialMetadataGenerator', () => {
  it('generates multi-platform metadata bundle for TikTok, Shorts, and Reels', () => {
    const bundle = SocialMetadataGenerator.generateBundle({
      title: 'How to scale your startup to $10M',
      hookText: 'Most founders make this fatal mistake.',
      category: 'business',
      viralityScore: 92,
    });

    expect(bundle.tiktok.headline).toContain('Wait for the end');
    expect(bundle.tiktok.hashtags).toContain('#fyp');
    expect(bundle.tiktok.hashtags).toContain('#entrepreneur');

    expect(bundle.youtubeShorts.hashtags).toContain('#Shorts');
    expect(bundle.youtubeShorts.callToAction).toContain('Subscribe');

    expect(bundle.instagramReels.callToAction).toContain('Save this reel');
    expect(bundle.suggestedStickers).toContain('🔥');
  });
});
