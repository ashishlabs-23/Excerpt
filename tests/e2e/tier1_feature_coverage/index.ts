/**
 * index.ts — Tier 1 Feature Coverage Suite Aggregator.
 *
 * Imports and registers all 125 Tier 1 E2E test cases across Features 01 to 25:
 *   - Features 01-05: features_01_05.test.ts (25 tests)
 *   - Features 06-10: features_06_10.test.ts (25 tests)
 *   - Features 11-15: features_11_15.test.ts (25 tests)
 *   - Features 16-20: features_16_20.test.ts (25 tests)
 *   - Features 21-25: features_21_25.test.ts (25 tests)
 */

import { TestContext } from '../harness/TestContext';
import { registerFeatures01To05 } from './features_01_05.test';
import { registerFeatures06To10 } from './features_06_10.test';
import { registerFeatures11To15 } from './features_11_15.test';
import { registerFeatures16To20 } from './features_16_20.test';
import { registerFeatures21To25 } from './features_21_25.test';

export function registerTier1Tests(context?: TestContext): void {
  registerFeatures01To05();
  registerFeatures06To10();
  registerFeatures11To15();
  registerFeatures16To20();
  registerFeatures21To25();
}

export {
  registerFeatures01To05,
  registerFeatures06To10,
  registerFeatures11To15,
  registerFeatures16To20,
  registerFeatures21To25,
};
