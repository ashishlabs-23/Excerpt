import fs from 'fs';
import path from 'path';
import { KineticCaptionGenerator } from '../services/kineticCaptionGenerator';

describe('KineticCaptionGenerator', () => {
    let generator: KineticCaptionGenerator;
    const tempOutputFile = path.join(__dirname, 'temp_test_captions.ass');

    beforeEach(() => {
        generator = new KineticCaptionGenerator();
    });

    afterEach(() => {
        if (fs.existsSync(tempOutputFile)) {
            fs.unlinkSync(tempOutputFile);
        }
    });

    it('generates non-overlapping contiguous events', () => {
        const words = [
            { start: 1.0, end: 1.5, word: 'Welcome' },
            { start: 1.5, end: 1.8, word: 'to' },
            { start: 1.8, end: 2.1, word: 'the' },
            { start: 2.1, end: 2.5, word: 'show' }
        ];

        generator.generateASS(words, tempOutputFile);
        expect(fs.existsSync(tempOutputFile)).toBe(true);

        const content = fs.readFileSync(tempOutputFile, 'utf-8');
        const lines = content.split('\n');
        
        // Find Dialogue events
        const dialogueLines = lines.filter(l => l.startsWith('Dialogue:'));
        expect(dialogueLines.length).toBe(4);

        const timeIntervals: { start: string; end: string }[] = [];
        dialogueLines.forEach(line => {
            // Dialogue: 0,0:00:01.00,0:00:01.50,...
            const parts = line.split(',');
            const start = parts[1];
            const end = parts[2];
            timeIntervals.push({ start, end });
        });

        // Verify that the end of each line matches the start of the next line exactly
        for (let i = 0; i < timeIntervals.length - 1; i++) {
            expect(timeIntervals[i].end).toBe(timeIntervals[i+1].start);
        }
    });

    it('handles overlapping input start times by enforcing strictly increasing starts', () => {
        // Words starting at the same time
        const words = [
            { start: 1.0, end: 1.5, word: 'Welcome' },
            { start: 1.0, end: 1.8, word: 'to' },
            { start: 1.8, end: 2.1, word: 'the' }
        ];

        generator.generateASS(words, tempOutputFile);
        const content = fs.readFileSync(tempOutputFile, 'utf-8');
        const lines = content.split('\n');
        const dialogueLines = lines.filter(l => l.startsWith('Dialogue:'));
        
        const timeIntervals: { start: string; end: string }[] = [];
        dialogueLines.forEach(line => {
            const parts = line.split(',');
            timeIntervals.push({ start: parts[1], end: parts[2] });
        });

        // Verify no overlaps (each starts at the end of the previous one)
        for (let i = 0; i < timeIntervals.length - 1; i++) {
            expect(timeIntervals[i].end).toBe(timeIntervals[i+1].start);
        }
    });

    it('enforces safe wrapping and prevents horizontal overflow on multi-word phrases', () => {
        const words = [
            { start: 0.5, end: 0.8, word: 'OFF' },
            { start: 0.8, end: 1.4, word: 'MASSIVE' },
            { start: 1.4, end: 2.0, word: 'CLIFFS' }
        ];

        generator.generateASS(words, tempOutputFile, 'tiktok');
        const content = fs.readFileSync(tempOutputFile, 'utf-8');

        // Check header safety attributes
        expect(content).toContain('WrapStyle: 0');
        // Check MarginL, MarginR, MarginV (MarginV was intentionally raised to 380px for TikTok/Reels UI clearance)
        expect(content).toContain('80,80,380');

        // Verify that long phrases are chunked safely rather than cramming all 3 into one line
        const dialogueLines = content.split('\n').filter(l => l.startsWith('Dialogue:'));
        expect(dialogueLines.length).toBe(3);

        // First event should only contain at most 2 words, preventing "OFF MASSIVE CLIFFS" horizontal overflow
        const firstLine = dialogueLines[0];
        expect(firstLine).not.toContain('CLIFFS');
    });

    it('applies custom fontSize, position, and color options correctly', () => {
        const words = [
            { start: 0.2, end: 0.8, word: 'Custom' },
            { start: 0.8, end: 1.4, word: 'Styling' }
        ];

        // Test top alignment and custom yellow color (#facc15 -> BGR &H0015CCFA&)
        generator.generateASS(words, tempOutputFile, 'submagic', 2.0, {
            fontSize: 36,
            position: 'top',
            color: '#facc15',
        });
        const content = fs.readFileSync(tempOutputFile, 'utf-8');

        // Check alignment is 8 (top center) and marginV is 220
        expect(content).toContain(',8,80,80,220,1');
        // Check font size scaled (36 * (52/28) = 67)
        expect(content).toContain(',67,');
        // Check highlight color has BGR value for #facc15 (&H0015CCFA&)
        expect(content).toContain('&H0015CCFA&');
    });

    it('calculates continuous vertical margin correctly from yPercent', () => {
        const words = [
            { start: 0.1, end: 0.9, word: 'Positioning' }
        ];

        // yPercent: 35% from the top -> 65% from the bottom on a 1920 canvas -> MarginV = 1248
        generator.generateASS(words, tempOutputFile, 'submagic', 2.0, {
            yPercent: 35,
        });
        const content = fs.readFileSync(tempOutputFile, 'utf-8');

        // Check alignment is 2 and marginV is 1248
        expect(content).toContain(',2,80,80,1248,1');
    });

    it('assigns distinct highlight colors per speaker when multiple speakers appear', () => {
        const words = [
            { start: 0.1, end: 0.6, word: 'Hello', speaker: 'S1' },
            { start: 0.7, end: 1.2, word: 'There', speaker: 'S2' },
        ];

        generator.generateASS(words, tempOutputFile, 'submagic', 2.0);
        const content = fs.readFileSync(tempOutputFile, 'utf-8');
        const dialogueLines = content.split('\n').filter(l => l.startsWith('Dialogue:'));
        expect(dialogueLines.length).toBe(2);
        // S1 gets preset highlight (&H009948EC&), S2 gets cyan (&H00FFFF00&)
        expect(dialogueLines[0]).toContain('&H009948EC&');
        expect(dialogueLines[1]).toContain('&H00FFFF00&');
    });

    it('masks profanity only when censorProfanity option is enabled', () => {
        expect(KineticCaptionGenerator.maskProfanity('fucking')).toBe('f******');
        expect(KineticCaptionGenerator.maskProfanity('shit!')).toBe('s***!');
        expect(KineticCaptionGenerator.maskProfanity('amazing')).toBe('amazing');

        const words = [{ start: 0.1, end: 0.7, word: 'fucking' }];
        generator.generateASS(words, tempOutputFile, 'submagic', 2.0, { censorProfanity: true });
        const content = fs.readFileSync(tempOutputFile, 'utf-8');
        expect(content).toContain('F******');
        expect(content.toLowerCase()).not.toContain('fucking');
    });

    it('emits distinct libass motion curves for hormozi_pop, neon_bounce, and clean_minimal', () => {
        const words = [{ start: 0.1, end: 0.8, word: 'boom' }];

        generator.generateASS(words, tempOutputFile, 'hormozi_pop', 2.0);
        const pop = fs.readFileSync(tempOutputFile, 'utf-8');
        expect(pop).toContain('\\frz-3');
        expect(pop).toContain('\\fscx128');

        generator.generateASS(words, tempOutputFile, 'neon_bounce', 2.0);
        const neon = fs.readFileSync(tempOutputFile, 'utf-8');
        expect(neon).toContain('\\blur3');
        expect(neon).toContain('\\fscx120');

        generator.generateASS(words, tempOutputFile, 'clean_minimal', 2.0);
        const minimal = fs.readFileSync(tempOutputFile, 'utf-8');
        expect(minimal).toContain('\\alpha&H60&');
        expect(minimal).not.toContain('\\fscx128');
    });
});
