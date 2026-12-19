export interface CaptionLanguagePolicy {
  code: string;
  name: string;
  maxCharsPerLine: number;
  maxWordsPerPhrase: number;
  rtl: boolean;
  fontFallback: string;
  fillerWords: string[];
  isFallback?: boolean;
}

export const LANGUAGE_POLICIES: Record<string, CaptionLanguagePolicy> = {
  en: {
    code: 'en',
    name: 'English',
    maxCharsPerLine: 14,
    maxWordsPerPhrase: 2,
    rtl: false,
    fontFallback: 'Montserrat',
    fillerWords: ['um', 'uh', 'like', 'you know', 'actually', 'basically'],
  },
  es: {
    code: 'es',
    name: 'Spanish',
    maxCharsPerLine: 16,
    maxWordsPerPhrase: 2,
    rtl: false,
    fontFallback: 'Montserrat',
    fillerWords: ['eh', 'este', 'o sea', 'bueno', 'pues'],
  },
  fr: {
    code: 'fr',
    name: 'French',
    maxCharsPerLine: 16,
    maxWordsPerPhrase: 2,
    rtl: false,
    fontFallback: 'Montserrat',
    fillerWords: ['euh', 'ben', 'du coup', 'genre'],
  },
  de: {
    code: 'de',
    name: 'German',
    maxCharsPerLine: 16,
    maxWordsPerPhrase: 2,
    rtl: false,
    fontFallback: 'Montserrat',
    fillerWords: ['äh', 'ähm', 'also', 'halt'],
  },
  hi: {
    code: 'hi',
    name: 'Hindi',
    maxCharsPerLine: 16,
    maxWordsPerPhrase: 3,
    rtl: false,
    fontFallback: 'Noto Sans Devanagari',
    fillerWords: ['मतलब', 'तो', 'यानी'],
  },
  ja: {
    code: 'ja',
    name: 'Japanese',
    maxCharsPerLine: 10,
    maxWordsPerPhrase: 4,
    rtl: false,
    fontFallback: 'Noto Sans CJK JP',
    fillerWords: ['えーと', 'あの', 'まあ'],
  },
  ar: {
    code: 'ar',
    name: 'Arabic',
    maxCharsPerLine: 16,
    maxWordsPerPhrase: 2,
    rtl: true,
    fontFallback: 'Noto Sans Arabic',
    fillerWords: ['يعني', 'آه'],
  },
};

export function getLanguagePolicy(lang?: string | null): CaptionLanguagePolicy {
  const normalized = (lang || 'en').trim().toLowerCase().split(/[-_]/)[0];
  if (LANGUAGE_POLICIES[normalized]) {
    return LANGUAGE_POLICIES[normalized];
  }
  return { ...LANGUAGE_POLICIES.en, isFallback: true };
}
