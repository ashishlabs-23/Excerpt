/**
 * SocialMetadataGenerator.ts
 *
 * Generates platform-tailored viral metadata (headlines, hooks, descriptions, hashtags)
 * optimized for TikTok, YouTube Shorts, and Instagram Reels algorithms.
 *
 * Pure computation — zero external network dependencies.
 */

export interface ClipMetadataInput {
  title: string;
  hookText?: string;
  summary?: string;
  words?: Array<{ word: string; start: number; end: number }>;
  viralityScore?: number;
  category?: string;
}

export interface PlatformMetadata {
  headline: string;
  caption: string;
  hashtags: string[];
  callToAction: string;
  recommendedCoverFrameSec: number;
}

export interface SocialMetadataBundle {
  tiktok: PlatformMetadata;
  youtubeShorts: PlatformMetadata;
  instagramReels: PlatformMetadata;
  suggestedStickers: string[];
}

export class SocialMetadataGenerator {
  private static readonly CATEGORY_HASHTAGS: Record<string, string[]> = {
    business: ['#entrepreneur', '#business', '#startup', '#money', '#investing', '#finance'],
    tech: ['#techtok', '#technology', '#coding', '#ai', '#developer', '#futuretech'],
    gaming: ['#gaming', '#gamer', '#gametok', '#twitch', '#gameplay', '#clips'],
    sports: ['#sports', '#highlights', '#athlete', '#fitness', '#hype', '#clutch'],
    podcast: ['#podcast', '#podcasts', '#mindset', '#interview', '#deepdive', '#wisdom'],
    default: ['#viral', '#trending', '#fyp', '#foryou', '#shorts', '#foryoupage'],
  };

  /**
   * Generates tailored metadata across major short-form platforms.
   */
  public static generateBundle(input: ClipMetadataInput): SocialMetadataBundle {
    const rawTitle = (input.title || 'Must-Watch Moment').trim();
    const hook = (input.hookText || rawTitle).trim();
    const category = (input.category || 'default').toLowerCase();
    const catTags = SocialMetadataGenerator.CATEGORY_HASHTAGS[category] || SocialMetadataGenerator.CATEGORY_HASHTAGS.default;

    // Pick top keywords from title for targeted tags
    const titleKeywords = rawTitle
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .split(/\s+/)
      .filter(w => w.length > 3)
      .slice(0, 3)
      .map(w => `#${w}`);

    // TikTok: Curiosity-gap question/cliffhanger + 4-6 hashtags
    const tiktokHeadline = rawTitle.endsWith('?') ? rawTitle : `Wait for the end... ${rawTitle}`;
    const tiktok: PlatformMetadata = {
      headline: tiktokHeadline,
      caption: `${hook} What would you do? 👇`,
      hashtags: Array.from(new Set([...catTags.slice(0, 4), ...titleKeywords, '#fyp', '#viral'])),
      callToAction: 'Follow for more daily clips!',
      recommendedCoverFrameSec: 1.2,
    };

    // YouTube Shorts: Declarative, punchy, searchable + #Shorts tag
    const youtubeShorts: PlatformMetadata = {
      headline: rawTitle.length > 50 ? `${rawTitle.slice(0, 47)}...` : rawTitle,
      caption: `${hook}\n\nSubscribe to the channel for more highlights!`,
      hashtags: ['#Shorts', ...catTags.slice(0, 3), ...titleKeywords],
      callToAction: 'Subscribe for part 2!',
      recommendedCoverFrameSec: 0.8,
    };

    // Instagram Reels: Aesthetic, narrative summary + clean line breaks
    const instagramReels: PlatformMetadata = {
      headline: rawTitle,
      caption: `${rawTitle}\n.\n${hook}\n.\nDrop your thoughts in the comments! 💬`,
      hashtags: Array.from(new Set([...catTags.slice(0, 5), '#reels', '#explorepage', ...titleKeywords])),
      callToAction: 'Save this reel for later 📌',
      recommendedCoverFrameSec: 1.5,
    };

    return {
      tiktok,
      youtubeShorts,
      instagramReels,
      suggestedStickers: ['🔥', '🤯', '👇', '🎯', '⚡'],
    };
  }
}
