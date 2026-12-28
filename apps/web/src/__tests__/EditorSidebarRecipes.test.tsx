import React from 'react';
import ReactDOMServer from 'react-dom/server';
import {
  EditorSidebar,
  EditorRecipe,
  RECIPES_STORAGE_KEY,
  normalizeRecipe,
  loadRecipesFromStorage,
  saveRecipeToStorage,
  deleteRecipeFromStorage,
} from '../components/EditorSidebar';

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
}

describe('R3 — EditorSidebar Recipes & Audio/Safety Toggles', () => {
  const baseProps = {
    captionsEnabled: true,
    onToggleCaptions: jest.fn(),
    faceCenteringEnabled: true,
    onToggleFaceCentering: jest.fn(),
    onExport: jest.fn(),
    isExporting: false,
    clipId: 'clip-recipes-1',
    words: [
      { word: 'Hello', start: 0.1, end: 0.4 },
      { word: 'world', start: 0.5, end: 0.9 },
    ],
    clipMeta: {
      id: 'clip-recipes-1',
      title: 'Recipes Test Clip',
      duration: 25,
      viralityScore: 84,
    },
    captionStyle: 'Submagic',
    onChangeCaptionStyle: jest.fn(),
    cropOffset: 0,
    onChangeCropOffset: jest.fn(),
    framingMode: 'smart_crop' as const,
    onChangeFramingMode: jest.fn(),
    thumbnailTime: 1.0,
    onSelectThumbnailTime: jest.fn(),
    thumbnailTitle: 'Test Hook',
    onChangeThumbnailTitle: jest.fn(),
    readinessScore: 88,
    socialPreviewMode: 'tiktok' as const,
    onChangeSocialPreviewMode: jest.fn(),
  };

  it('uses the canonical storage key excerpt_recipes_v1', () => {
    expect(RECIPES_STORAGE_KEY).toBe('excerpt_recipes_v1');
  });

  it('SSR renders Recipes controls and opt-in audio/safety switches without throwing', () => {
    const html = ReactDOMServer.renderToString(<EditorSidebar {...baseProps} />);

    expect(html).toContain('Micro SFX');
    expect(html).toContain('Voice Denoise (afftdn)');
    expect(html).toContain('Censor Profanity');
    expect(html).toContain('Recipes');
    expect(html).toContain('Save Recipe');
    expect(html).toContain('aria-label="Recipe name"');
  });

  it('respects controlled audio/safety props when passed explicitly', () => {
    const html = ReactDOMServer.renderToString(
      <EditorSidebar
        {...baseProps}
        enableMicroSfx={true}
        enableVoiceDenoise={true}
        censorProfanity={true}
      />
    );

    expect(html).toContain('aria-label="Toggle micro SFX"');
    expect(html).toContain('aria-label="Toggle voice denoise"');
    expect(html).toContain('aria-label="Toggle censor profanity"');
  });

  describe('normalizeRecipe', () => {
    it('normalizes all 7 fields and maps legacy aspect ratios, framing modes, and caption themes', () => {
      expect(
        normalizeRecipe({
          name: '  Podcast Clean  ',
          aspectRatio: '9:16',
          framingMode: 'fit_blur',
          captionStyle: 'hormozi',
          enableMicroSfx: 1,
          enableVoiceDenoise: true,
          censorProfanity: 0,
        })
      ).toEqual({
        name: 'Podcast Clean',
        aspectRatio: '1080-1920',
        framingMode: 'ambient_blur',
        captionStyle: 'Hormozi',
        enableMicroSfx: true,
        enableVoiceDenoise: true,
        censorProfanity: false,
      });

      expect(
        normalizeRecipe({
          name: 'Landscape YouTube',
          aspectRatio: '16:9',
          framingMode: 'unknown_mode',
          captionStyle: 'unknown_theme',
          enableMicroSfx: false,
          enableVoiceDenoise: false,
          censorProfanity: true,
        })
      ).toEqual({
        name: 'Landscape YouTube',
        aspectRatio: '1920-1080',
        framingMode: 'smart_crop',
        captionStyle: 'Submagic',
        enableMicroSfx: false,
        enableVoiceDenoise: false,
        censorProfanity: true,
      });

      expect(
        normalizeRecipe({
          name: '1920x1080 Variant',
          aspectRatio: '1920x1080',
          framingMode: 'split_stack',
          captionStyle: 'submagic',
        })
      )?.toMatchObject({
        aspectRatio: '1920-1080',
        framingMode: 'split_stack',
        captionStyle: 'Submagic',
      });
    });

    it('rejects null, non-objects, and empty or whitespace-only names', () => {
      expect(normalizeRecipe(null)).toBeNull();
      expect(normalizeRecipe('Podcast')).toBeNull();
      expect(normalizeRecipe({ name: '' })).toBeNull();
      expect(normalizeRecipe({ name: '   ' })).toBeNull();
      expect(normalizeRecipe({ aspectRatio: '9:16' })).toBeNull();
    });
  });

  describe('loadRecipesFromStorage, saveRecipeToStorage & deleteRecipeFromStorage', () => {
    it('saves, loads, overwrites case-insensitively by name, and deletes recipes cleanly', () => {
      const storage = createMemoryStorage();
      const first: EditorRecipe = {
        name: 'Podcast Clean',
        aspectRatio: '1080-1920',
        framingMode: 'smart_crop',
        captionStyle: 'Submagic',
        enableMicroSfx: false,
        enableVoiceDenoise: true,
        censorProfanity: false,
      };
      const second: EditorRecipe = {
        name: 'Gaming Stack',
        aspectRatio: '1080-1920',
        framingMode: 'split_stack',
        captionStyle: 'MrBeast',
        enableMicroSfx: true,
        enableVoiceDenoise: false,
        censorProfanity: true,
      };

      saveRecipeToStorage(first, storage);
      saveRecipeToStorage(second, storage);
      expect(loadRecipesFromStorage(storage)).toHaveLength(2);

      // Overwrite existing recipe using different casing + surrounding whitespace
      const updatedFirst: EditorRecipe = {
        ...first,
        name: '  podcast clean ',
        aspectRatio: '1920-1080',
        captionStyle: 'Minimal',
        enableMicroSfx: true,
      };
      const afterOverwrite = saveRecipeToStorage(updatedFirst, storage);
      expect(afterOverwrite).toHaveLength(2);
      expect(afterOverwrite[0]).toEqual({
        ...updatedFirst,
        name: 'podcast clean',
      });

      const persistedRaw = JSON.parse(storage.getItem(RECIPES_STORAGE_KEY)!);
      expect(persistedRaw).toHaveLength(2);

      const afterDelete = deleteRecipeFromStorage('GAMING STACK', storage);
      expect(afterDelete).toHaveLength(1);
      expect(afterDelete[0].name).toBe('podcast clean');
      expect(loadRecipesFromStorage(storage)).toHaveLength(1);
    });

    it('rejects empty-name saves without mutating existing recipes', () => {
      const storage = createMemoryStorage();
      const valid: EditorRecipe = {
        name: 'Keep Me',
        aspectRatio: '1080-1920',
        framingMode: 'fit_letterbox',
        captionStyle: 'TikTok',
        enableMicroSfx: false,
        enableVoiceDenoise: false,
        censorProfanity: false,
      };
      saveRecipeToStorage(valid, storage);

      const result = saveRecipeToStorage({ ...valid, name: '   ' }, storage);
      expect(result).toEqual([valid]);
      expect(loadRecipesFromStorage(storage)).toEqual([valid]);
    });

    it('survives malformed JSON, non-array payloads, SecurityError, QuotaExceededError, and null storage', () => {
      const malformed = createMemoryStorage({ [RECIPES_STORAGE_KEY]: '{not-valid-json' });
      expect(loadRecipesFromStorage(malformed)).toEqual([]);

      const nonArray = createMemoryStorage({ [RECIPES_STORAGE_KEY]: '{"name":"bad"}' });
      expect(loadRecipesFromStorage(nonArray)).toEqual([]);

      const mixed = createMemoryStorage({
        [RECIPES_STORAGE_KEY]: JSON.stringify([
          { name: '' },
          { name: 'Valid', aspectRatio: '9:16', framingMode: 'fit_blur', captionStyle: 'neon' },
          { name: 'valid', aspectRatio: '16:9' }, // duplicate case-insensitive name
        ]),
      });
      expect(loadRecipesFromStorage(mixed)).toEqual([
        {
          name: 'Valid',
          aspectRatio: '1080-1920',
          framingMode: 'ambient_blur',
          captionStyle: 'Neon',
          enableMicroSfx: false,
          enableVoiceDenoise: false,
          censorProfanity: false,
        },
      ]);

      const throwingStorage: Storage = {
        length: 0,
        clear: () => {},
        key: () => null,
        removeItem: () => {},
        getItem: () => {
          const err = new Error('Blocked');
          err.name = 'SecurityError';
          throw err;
        },
        setItem: () => {
          const err = new Error('Quota exceeded');
          err.name = 'QuotaExceededError';
          throw err;
        },
      };

      expect(loadRecipesFromStorage(throwingStorage)).toEqual([]);
      expect(() =>
        saveRecipeToStorage(
          {
            name: 'Resilient',
            aspectRatio: '1080-1920',
            framingMode: 'smart_crop',
            captionStyle: 'Submagic',
            enableMicroSfx: false,
            enableVoiceDenoise: false,
            censorProfanity: false,
          },
          throwingStorage
        )
      ).not.toThrow();
      expect(() => deleteRecipeFromStorage('Resilient', throwingStorage)).not.toThrow();

      expect(loadRecipesFromStorage(null)).toEqual([]);
    });
  });
});
