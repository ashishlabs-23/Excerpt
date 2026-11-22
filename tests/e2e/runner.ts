#!/usr/bin/env node
/**
 * runner.ts — Enterprise Standalone E2E Test Runner for Excerpt.
 *
 * Features:
 *   - Auto-injection of PATH and NODE_PATH for external dependency cache (C:\Excerpt_Cache\node_modules)
 *   - Tier filtering: --tier=1, --tier=2, --tier=3, --tier=4, or all
 *   - Feature filtering: --feature=X
 *   - Self-check / smoke mode: --smoke
 *   - Formatted ASCII results summary table
 *   - TAP v13 compliant output stream
 *   - Structured results JSON generation (tests/e2e/results.json)
 *   - Deterministic exit code: 0 on full pass, 1 on any failure
 */

import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';

// ---------------------------------------------------------------------------
// 1. ENVIRONMENT INJECTION (C:\Excerpt_Cache)
// ---------------------------------------------------------------------------
const cacheDir = 'C:\\Excerpt_Cache\\node_modules';
const cacheBin = 'C:\\Excerpt_Cache\\node_modules\\.bin';

if (fs.existsSync(cacheDir)) {
  const currentPath = process.env.PATH || '';
  if (!currentPath.includes(cacheBin)) {
    process.env.PATH = `${cacheBin};${currentPath}`;
  }
  const currentNodePath = process.env.NODE_PATH || '';
  if (!currentNodePath.includes(cacheDir)) {
    process.env.NODE_PATH = currentNodePath ? `${cacheDir};${currentNodePath}` : cacheDir;
    try {
      // Refresh Node's internal module lookup paths
      const Module = require('module');
      if (typeof Module._initPaths === 'function') {
        Module._initPaths();
      }
    } catch {
      // Ignore in ESM/tsx mode
    }
  }
}

// ---------------------------------------------------------------------------
// 2. IMPORTS AFTER ENV RESOLUTION
// ---------------------------------------------------------------------------
import {
  TestContext,
  TestCase,
  TestResult,
  getRegisteredTests,
  clearRegisteredTests,
  registerTest,
} from './harness/TestContext';
import { Class1GateValidator } from './harness/Class1GateValidator';
import { SyntheticMediaGenerator } from './harness/SyntheticMediaGenerator';
import { MockServer } from './harness/MockServer';
import {
  FIXTURE_GEOMETRY_PERFECT,
  FIXTURE_GEOMETRY_HEAD_CUTOFF,
  FIXTURE_GEOMETRY_CHIN_CUTOFF,
  FIXTURE_GEOMETRY_SUBTITLE_COLLISION,
  FIXTURE_PROBE_VERTICAL_1080P,
  FIXTURE_PROBE_LANDSCAPE_1080P,
  FIXTURE_PROBE_SILENT,
  createMockRenderPlan,
  createMockClipProject,
  TALKNET_ACTIVE_SPEAKER_TIMELINE,
  LOUDNESS_SPIKE_TIMELINE,
} from './fixtures';

// ---------------------------------------------------------------------------
// 3. CLI ARGUMENT PARSER
// ---------------------------------------------------------------------------
interface CliArgs {
  tier?: 1 | 2 | 3 | 4;
  feature?: number;
  testId?: string;
  smoke?: boolean;
  help?: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  for (const arg of argv.slice(2)) {
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--smoke') {
      args.smoke = true;
    } else if (arg.startsWith('--tier=')) {
      const val = parseInt(arg.split('=')[1], 10);
      if ([1, 2, 3, 4].includes(val)) {
        args.tier = val as 1 | 2 | 3 | 4;
      }
    } else if (arg.startsWith('--feature=')) {
      args.feature = parseInt(arg.split('=')[1], 10);
    } else if (arg.startsWith('--id=')) {
      args.testId = arg.split('=')[1];
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// 4. BUILT-IN HARNESS SMOKE SUITE
// ---------------------------------------------------------------------------
function registerHarnessSmokeTests(): void {
  registerTest({
    id: 'SMOKE-01',
    tier: 1,
    featureId: 23,
    scenario: 'Class 1 Gate Validator: Validates compliant geometric frame with zero violations',
    execute: (ctx) => {
      const result = Class1GateValidator.validateFrame(FIXTURE_GEOMETRY_PERFECT);
      ctx.assertEquals(result.passed, true, 'Compliant frame must pass Class 1 gate');
      ctx.assertEquals(result.headCutoffs, 0, 'Head cutoffs must be 0');
      ctx.assertEquals(result.chinCutoffs, 0, 'Chin cutoffs must be 0');
      ctx.assertEquals(result.subtitleCollisions, 0, 'Subtitle collisions must be 0');
      ctx.assertGeometricGate(result);
    },
  });

  registerTest({
    id: 'SMOKE-02',
    tier: 1,
    featureId: 23,
    scenario: 'Class 1 Gate Validator: Accurately flags head cutoff when headroom is < 5%',
    execute: (ctx) => {
      const result = Class1GateValidator.validateFrame(FIXTURE_GEOMETRY_HEAD_CUTOFF);
      ctx.assertEquals(result.passed, false, 'Head cutoff must trigger failure');
      ctx.assertEquals(result.headCutoffs, 1, 'Exactly 1 head cutoff violation expected');
      ctx.assert(result.violations.some(v => v.includes('Head Cutoff')), 'Violation string must mention Head Cutoff');
      ctx.assertThrows(() => ctx.assertGeometricGate(result), 'Class 1 Geometric Gate Failed', 'assertGeometricGate must throw on head cutoff');
    },
  });

  registerTest({
    id: 'SMOKE-03',
    tier: 1,
    featureId: 23,
    scenario: 'Class 1 Gate Validator: Accurately flags chin cutoff when chin extends past cropBottom',
    execute: (ctx) => {
      const result = Class1GateValidator.validateFrame(FIXTURE_GEOMETRY_CHIN_CUTOFF);
      ctx.assertEquals(result.passed, false, 'Chin cutoff must trigger failure');
      ctx.assertEquals(result.chinCutoffs, 1, 'Exactly 1 chin cutoff violation expected');
      ctx.assert(result.violations.some(v => v.includes('Chin Cutoff')), 'Violation string must mention Chin Cutoff');
      ctx.assertThrows(() => ctx.assertGeometricGate(result), 'Class 1 Geometric Gate Failed', 'assertGeometricGate must throw on chin cutoff');
    },
  });

  registerTest({
    id: 'SMOKE-04',
    tier: 1,
    featureId: 23,
    scenario: 'Class 1 Gate Validator: Flags collision when subtitles overlap face box',
    execute: (ctx) => {
      const result = Class1GateValidator.validateFrame(FIXTURE_GEOMETRY_SUBTITLE_COLLISION);
      ctx.assertEquals(result.passed, false, 'Subtitle collision must trigger failure');
      ctx.assertEquals(result.subtitleCollisions, 1, 'Exactly 1 subtitle collision violation expected');
      ctx.assert(result.violations.some(v => v.includes('Subtitle Collision')), 'Violation string must mention Subtitle Collision');
      ctx.assertThrows(() => ctx.assertGeometricGate(result), 'Class 1 Geometric Gate Failed', 'assertGeometricGate must throw on subtitle collision');
    },
  });

  registerTest({
    id: 'SMOKE-05',
    tier: 1,
    featureId: 10,
    scenario: 'Synthetic Media Generator: Generates compliant binary ISO BMFF MP4 header',
    execute: (ctx) => {
      const buffer = SyntheticMediaGenerator.generateMp4Buffer({ durationSec: 15.0 });
      ctx.assert(buffer.length >= 136, 'MP4 buffer must contain ftyp and moov boxes');
      const headerStr = buffer.toString('binary', 0, 48);
      ctx.assert(headerStr.includes('ftyp'), 'Header must contain ftyp box');
      ctx.assert(headerStr.includes('isom'), 'Header must contain isom brand');
      ctx.assert(buffer.includes(Buffer.from('moov')), 'Buffer must contain moov box');
      ctx.assert(buffer.includes(Buffer.from('mvhd')), 'Buffer must contain mvhd box');
    },
  });

  registerTest({
    id: 'SMOKE-06',
    tier: 1,
    featureId: 10,
    scenario: 'Synthetic Media Generator: Generates compliant 44-byte RIFF/WAVE PCM audio buffer',
    execute: (ctx) => {
      const wav = SyntheticMediaGenerator.generateWavBuffer({ durationSec: 0.5, sampleRate: 48000, channels: 2 });
      ctx.assert(wav.length >= 44, 'WAV buffer must have at least 44-byte header');
      ctx.assertEquals(wav.toString('ascii', 0, 4), 'RIFF', 'WAV magic must be RIFF');
      ctx.assertEquals(wav.toString('ascii', 8, 12), 'WAVE', 'WAV format must be WAVE');
      ctx.assertEquals(wav.toString('ascii', 12, 16), 'fmt ', 'WAV fmt chunk required');
      ctx.assertEquals(wav.readUInt16LE(20), 1, 'AudioFormat must be 1 (PCM)');
      ctx.assertEquals(wav.readUInt16LE(22), 2, 'NumChannels must be 2 (stereo)');
      ctx.assertEquals(wav.readUInt32LE(24), 48000, 'SampleRate must be 48000');
    },
  });

  registerTest({
    id: 'SMOKE-07',
    tier: 1,
    featureId: 7,
    scenario: 'MockServer: In-process probe handler serves HTTP 206 Partial Content byte ranges',
    execute: (ctx) => {
      const dummyPayload = Buffer.alloc(1000, 0xaa);
      const server = new MockServer({ content: dummyPayload, contentType: 'video/mp4' });

      // Test Range Request bytes=0-499
      const res = server.handleRequest('GET', '/video.mp4', { range: 'bytes=0-499' });
      ctx.assertEquals(res.statusCode, 206, 'Byte range request must return HTTP 206');
      ctx.assertEquals(res.headers['Content-Range'], 'bytes 0-499/1000');
      ctx.assertEquals(res.headers['Content-Length'], '500');
      ctx.assertEquals(res.headers['Content-Type'], 'video/mp4');
      ctx.assertEquals(res.body.length, 500, 'Returned body length must match range slice');
    },
  });

  registerTest({
    id: 'SMOKE-08',
    tier: 1,
    featureId: 7,
    scenario: 'MockServer: Returns HTTP 416 when requested range is unsatisfiable',
    execute: (ctx) => {
      const dummyPayload = Buffer.alloc(500, 0xbb);
      const server = new MockServer({ content: dummyPayload });

      const res = server.handleRequest('GET', '/video.mp4', { range: 'bytes=1000-2000' });
      ctx.assertEquals(res.statusCode, 416, 'Out of bounds range must return HTTP 416');
      ctx.assertEquals(res.headers['Content-Range'], 'bytes */500');
    },
  });

  registerTest({
    id: 'SMOKE-09',
    tier: 1,
    featureId: 8,
    scenario: 'Fixtures: MediaProbeData and RenderPlan schemas adhere to pure zero-I/O contracts',
    execute: (ctx) => {
      ctx.assertEquals(FIXTURE_PROBE_VERTICAL_1080P.videoStreams[0].width, 1080);
      ctx.assertEquals(FIXTURE_PROBE_VERTICAL_1080P.videoStreams[0].height, 1920);
      ctx.assertEquals(FIXTURE_PROBE_LANDSCAPE_1080P.videoStreams[0].width, 1920);
      ctx.assertEquals(FIXTURE_PROBE_LANDSCAPE_1080P.videoStreams[0].height, 1080);
      ctx.assertEquals(FIXTURE_PROBE_SILENT.audioStreams.length, 0);

      const plan = createMockRenderPlan({ requestedClips: 4 });
      ctx.assertEquals(plan.requestedClips, 4);
      ctx.assertEquals(plan.renderJobs.length, 4);

      const proj = createMockClipProject();
      ctx.assert(Boolean(proj.contentHash), 'ClipProject must contain deterministic content hash');
      ctx.assertEquals(proj.version, 1);
    },
  });

  registerTest({
    id: 'SMOKE-10',
    tier: 1,
    featureId: 18,
    scenario: 'Fixtures: TalkNet MAR and ITU-R BS.1770-4 loudness datasets maintain mathematical properties',
    execute: (ctx) => {
      // TalkNet MAR active talker score: S = 3.5 * MAR + 0.5 * area + 0.2 * conf
      const frame = TALKNET_ACTIVE_SPEAKER_TIMELINE[0];
      const speakerAScore = 3.5 * frame.mar + 0.5 * frame.faceArea + 0.2 * frame.conf;
      ctx.assert(speakerAScore > 1.2, `Speaker A score must be > 1.2 (got ${speakerAScore})`);

      // Loudness timeline has a clear crest above baseline
      const maxEnergy = Math.max(...LOUDNESS_SPIKE_TIMELINE.map(p => p.energy));
      const minEnergy = Math.min(...LOUDNESS_SPIKE_TIMELINE.map(p => p.energy));
      ctx.assert(maxEnergy > 0.8, 'Loudness crest must be > 0.8');
      ctx.assert(minEnergy <= 0.15, 'Loudness trough must be <= 0.15');
    },
  });
}

// ---------------------------------------------------------------------------
// 5. TEST SUITE DISCOVERY
// ---------------------------------------------------------------------------
async function discoverAndLoadTestSuites(baseDir: string): Promise<void> {
  const tierDirs = [
    'tier1_feature_coverage',
    'tier2_boundary_corner',
    'tier3_cross_feature',
    'tier4_real_world',
  ];

  for (const tDir of tierDirs) {
    const fullPath = path.join(baseDir, tDir);
    if (!fs.existsSync(fullPath)) continue;

    const files = fs.readdirSync(fullPath).filter(f => f.endsWith('.test.ts') || f.endsWith('.test.js'));
    for (const file of files) {
      const filePath = path.join(fullPath, file);
      try {
        const fileUrl = pathToFileURL(filePath).href;
        await import(fileUrl);
      } catch (err: any) {
        console.error(`[Runner Warning] Failed to import test suite: ${filePath}`, err.message);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 6. EXECUTION ENGINE
// ---------------------------------------------------------------------------
async function runTests(testsToRun: TestCase[]): Promise<TestResult[]> {
  const results: TestResult[] = [];

  for (const testCase of testsToRun) {
    const ctx = new TestContext(testCase);
    const start = performance.now();
    let passed = false;
    let error: string | undefined;

    try {
      await testCase.execute(ctx);
      passed = true;
    } catch (err: any) {
      passed = false;
      error = err?.message || String(err);
    }
    const durationMs = Math.round(performance.now() - start);

    results.push({
      id: testCase.id,
      tier: testCase.tier,
      featureId: testCase.featureId,
      scenario: testCase.scenario,
      passed,
      durationMs,
      error,
      assertionCount: ctx.assertionCount,
      logs: ctx.logs,
      metrics: ctx.metrics,
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// 7. FORMATTED REPORTING (TABLE, TAP & JSON)
// ---------------------------------------------------------------------------
function printResultsTable(results: TestResult[]): void {
  const line = '═'.repeat(105);
  console.log('\n' + line);
  console.log(` EXCERPT E2E ENTERPRISE TEST RUNNER REPORT`);
  console.log(line);
  console.log(
    ` ${'#'.padEnd(4)} | ${'ID'.padEnd(10)} | ${'Tier'.padEnd(5)} | ${'Status'.padEnd(7)} | ${'Time'.padEnd(7)} | ${'Asserts'.padEnd(7)} | ${'Scenario'.padEnd(52)}`
  );
  console.log('-'.repeat(105));

  results.forEach((r, idx) => {
    const num = String(idx + 1).padEnd(4);
    const id = r.id.padEnd(10);
    const tier = `T${r.tier}`.padEnd(5);
    const status = (r.passed ? 'PASS' : 'FAIL').padEnd(7);
    const time = `${r.durationMs}ms`.padEnd(7);
    const asserts = String(r.assertionCount).padEnd(7);
    const scenario = r.scenario.length > 50 ? r.scenario.slice(0, 47) + '...' : r.scenario.padEnd(52);

    console.log(` ${num} | ${id} | ${tier} | ${status} | ${time} | ${asserts} | ${scenario}`);
    if (!r.passed && r.error) {
      console.log(`      └─► ERROR: ${r.error}`);
    }
  });

  console.log(line);
  const total = results.length;
  const passed = results.filter(r => r.passed).length;
  const failed = total - passed;
  const totalDuration = results.reduce((acc, r) => acc + r.durationMs, 0);

  console.log(` SUMMARY: ${passed}/${total} Passed (${failed} Failed) in ${totalDuration}ms`);
  console.log(line + '\n');
}

function printTapReport(results: TestResult[]): void {
  console.log('TAP version 13');
  console.log(`1..${results.length}`);
  results.forEach((r, idx) => {
    const status = r.passed ? 'ok' : 'not ok';
    const num = idx + 1;
    const desc = `[T${r.tier}] ${r.id}: ${r.scenario} (${r.durationMs}ms, ${r.assertionCount} asserts)`;
    console.log(`${status} ${num} - ${desc}`);
    if (!r.passed && r.error) {
      console.log(`  ---`);
      console.log(`  message: "${r.error.replace(/"/g, '\\"')}"`);
      console.log(`  severity: fail`);
      console.log(`  ...`);
    }
  });
  console.log(`# tests ${results.length}`);
  console.log(`# pass  ${results.filter(r => r.passed).length}`);
  console.log(`# fail  ${results.filter(r => !r.passed).length}`);
}

function saveResultsJson(results: TestResult[], outputPath: string): void {
  const summary = {
    executedAt: new Date().toISOString(),
    total: results.length,
    passed: results.filter(r => r.passed).length,
    failed: results.filter(r => !r.passed).length,
    totalDurationMs: results.reduce((acc, r) => acc + r.durationMs, 0),
    results,
  };
  fs.writeFileSync(outputPath, JSON.stringify(summary, null, 2), 'utf-8');
}

// ---------------------------------------------------------------------------
// 8. MAIN ENTRYPOINT
// ---------------------------------------------------------------------------
export async function main(): Promise<number> {
  const args = parseCliArgs(process.argv);

  if (args.help) {
    console.log(`
Excerpt E2E Test Suite Runner
Usage:
  npx tsx tests/e2e/runner.ts [options]

Options:
  --tier=1|2|3|4    Filter test execution to specific tier
  --feature=N       Filter test execution to specific feature ID (1-25)
  --id=TEST_ID      Filter by exact test ID
  --smoke           Run built-in infrastructure and harness smoke checks
  --help, -h        Show this help message
`);
    return 0;
  }

  const baseDir = __dirname;

  // Load external suites if present
  await discoverAndLoadTestSuites(baseDir);

  // If no external suites registered or --smoke passed, register built-in smoke tests
  const currentlyRegistered = getRegisteredTests();
  if (currentlyRegistered.length === 0 || args.smoke) {
    registerHarnessSmokeTests();
  }

  // Filter tests based on CLI arguments
  let testsToRun = getRegisteredTests();
  if (args.tier) {
    testsToRun = testsToRun.filter(t => t.tier === args.tier);
  }
  if (args.feature) {
    testsToRun = testsToRun.filter(t => t.featureId === args.feature);
  }
  if (args.testId) {
    testsToRun = testsToRun.filter(t => t.id === args.testId);
  }

  if (testsToRun.length === 0) {
    console.log('\n[Runner] No test cases matched the specified criteria.');
    return 0;
  }

  console.log(`\n[Runner] Executing ${testsToRun.length} E2E test cases...`);
  const results = await runTests(testsToRun);

  // Print results
  printResultsTable(results);
  printTapReport(results);

  // Save results.json
  const resultsJsonPath = path.join(baseDir, 'results.json');
  try {
    saveResultsJson(results, resultsJsonPath);
    console.log(`[Runner] Detailed results saved to: ${resultsJsonPath}`);
  } catch (err: any) {
    console.error(`[Runner Warning] Failed to write results.json: ${err.message}`);
  }

  const allPassed = results.every(r => r.passed);
  return allPassed ? 0 : 1;
}

// Execute CLI when run directly
if (require.main === module || process.argv[1]?.endsWith('runner.ts') || process.argv[1]?.endsWith('runner.js')) {
  main()
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error('[Runner Fatal Error]', err);
      process.exit(1);
    });
}
