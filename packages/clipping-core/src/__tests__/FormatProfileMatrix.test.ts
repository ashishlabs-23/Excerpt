import {
  FORMAT_PROFILES,
  getFormatProfile,
  getEnabledFormatProfiles,
  createRenderPlan,
  parseAspectRatio,
} from '../index';

describe('Canonical FormatProfile Matrix (1080-1920, 1920-1080, Opt-In 1080-1080)', () => {
  it('exposes vertical 1080-1920 and landscape 1920-1080 by default, keeping 1080-1080 opt-in', () => {
    const defaultProfiles = getEnabledFormatProfiles(false);
    expect(defaultProfiles.map((p) => p.id)).toEqual(['1080-1920', '1920-1080']);

    const withSquare = getEnabledFormatProfiles(true);
    expect(withSquare.map((p) => p.id)).toEqual(['1080-1920', '1920-1080', '1080-1080']);
    expect(FORMAT_PROFILES['1080-1080'].optInOnly).toBe(true);
  });

  it('produces valid dimensions, crop modes, caption safe zones, and RenderPlans across enabled profiles', () => {
    const candidate = {
      id: 'cand-1',
      clipId: 'clip-1',
      startSec: 10,
      endSec: 42,
      score: 92,
    };

    for (const profile of getEnabledFormatProfiles(true)) {
      expect(profile.width).toBeGreaterThanOrEqual(1080);
      expect(profile.height).toBeGreaterThanOrEqual(1080);
      expect(profile.captionSafeZone.marginBottomPx).toBeGreaterThan(0);
      expect(profile.captionSafeZone.maxLines).toBeGreaterThanOrEqual(1);

      const resolved = getFormatProfile(profile.id);
      expect(resolved.id).toBe(profile.id);

      if (profile.id !== '1080-1080') {
        const aspect = parseAspectRatio(profile.id);
        const plan = createRenderPlan({
          jobId: 'job-matrix-1',
          requestedClips: 1,
          acceptedClips: [candidate],
          aspectRatio: aspect,
          generationMode: 'quality',
        });

        expect(plan.renderJobs).toHaveLength(1);
        expect(plan.expectedArtifacts).toBeGreaterThanOrEqual(1);
        expect(plan.acceptedCandidates).toBe(1);
        expect(plan.renderJobs[0].aspectRatio).toBe(profile.id);
        expect(plan.renderJobs[0].expectedOutputs).toEqual({
          video: true,
          thumbnail: true,
          subtitle: true,
        });
        expect(plan.captionPolicy?.required).toBe(true);
      }
    }
  });
});
