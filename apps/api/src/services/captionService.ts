import fs from 'fs';
import { BrandPreset } from '@excerpt/clipping-core';
import { KineticCaptionGenerator, CaptionPreset } from './kineticCaptionGenerator';

export class CaptionService {
    private kineticGenerator = new KineticCaptionGenerator();

    generateASS(
        words: {start: number; end: number; word: string}[],
        outputPath: string,
        preset: CaptionPreset | string = 'hormozi',
        clipDurationSec?: number,
        options?: {
            fontSize?: number;
            position?: 'bottom' | 'middle' | 'top';
            yPercent?: number;
            color?: string;
            aspectRatio?: '9:16' | '16:9' | '1:1' | '1920-1080' | '1080-1920' | string;
            framingMode?: string;
            headlineText?: string;
            speakerFaces?: Array<{ x: number; y: number; width?: number; height?: number; w?: number; h?: number }>;
            language?: string;
            brandPreset?: Partial<BrandPreset>;
            censorProfanity?: boolean;
        }
    ) {
        this.kineticGenerator.generateASS(words, outputPath, preset, clipDurationSec, options);
    }
}

