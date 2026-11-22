/**
 * TestContext.ts — Unified Test Execution Context, Assertions & Results Aggregation.
 *
 * Provides:
 *   - Test case registration: registerTest(testCase)
 *   - Deterministic assertion utilities (assert, assertEquals, assertDeepEquals, assertThrows, assertRejects, assertGeometricGate)
 *   - Execution timing metrics, structured logging, and result reporting.
 */

import { Class1GateResult } from './Class1GateValidator';

export interface TestCase {
  id: string;
  tier: 1 | 2 | 3 | 4;
  featureId?: number;
  scenario: string;
  execute: (context: TestContext) => Promise<void> | void;
}

export interface TestResult {
  id: string;
  tier: 1 | 2 | 3 | 4;
  featureId?: number;
  scenario: string;
  passed: boolean;
  durationMs: number;
  error?: string;
  assertionCount: number;
  logs: string[];
  metrics: Record<string, any>;
}

export class AssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssertionError';
  }
}

// Global test registry for test files
const registeredSuites: TestCase[] = [];

export function registerTest(testCase: TestCase): void {
  // Prevent duplicate registration by ID
  const existingIdx = registeredSuites.findIndex(t => t.id === testCase.id);
  if (existingIdx >= 0) {
    registeredSuites[existingIdx] = testCase;
  } else {
    registeredSuites.push(testCase);
  }
}

export function getRegisteredTests(): TestCase[] {
  return [...registeredSuites];
}

export function clearRegisteredTests(): void {
  registeredSuites.length = 0;
}

export class TestContext {
  public readonly testId: string;
  public readonly tier: 1 | 2 | 3 | 4;
  public readonly scenario: string;
  public readonly featureId?: number;

  private _assertionCount = 0;
  private readonly _logs: string[] = [];
  private readonly _metrics: Record<string, any> = {};

  constructor(testCase: Pick<TestCase, 'id' | 'tier' | 'scenario' | 'featureId'>) {
    this.testId = testCase.id;
    this.tier = testCase.tier;
    this.scenario = testCase.scenario;
    this.featureId = testCase.featureId;
  }

  public get assertionCount(): number {
    return this._assertionCount;
  }

  public get logs(): string[] {
    return [...this._logs];
  }

  public get metrics(): Record<string, any> {
    return { ...this._metrics };
  }

  public log(message: string): void {
    this._logs.push(`[${new Date().toISOString()}] ${message}`);
  }

  public recordMetric(key: string, value: any): void {
    this._metrics[key] = value;
  }

  /**
   * Asserts that condition evaluates to truthy.
   */
  public assert(condition: boolean, message?: string): void {
    this._assertionCount++;
    if (!condition) {
      throw new AssertionError(message || `Assertion failed for test ${this.testId}`);
    }
  }

  /**
   * Asserts strict primitive or reference equality (===).
   */
  public assertEquals<T>(actual: T, expected: T, message?: string): void {
    this._assertionCount++;
    if (actual !== expected) {
      const msg = message
        ? `${message} — Expected: ${JSON.stringify(expected)}, Actual: ${JSON.stringify(actual)}`
        : `Assertion failed: expected ${JSON.stringify(expected)}, but got ${JSON.stringify(actual)}`;
      throw new AssertionError(msg);
    }
  }

  /**
   * Asserts deep structural equality between two objects/arrays.
   */
  public assertDeepEquals<T>(actual: T, expected: T, message?: string): void {
    this._assertionCount++;
    const actualStr = JSON.stringify(this.sortObjectKeys(actual));
    const expectedStr = JSON.stringify(this.sortObjectKeys(expected));

    if (actualStr !== expectedStr) {
      const msg = message
        ? `${message}\nExpected: ${expectedStr}\nActual:   ${actualStr}`
        : `Deep equality assertion failed:\nExpected: ${expectedStr}\nActual:   ${actualStr}`;
      throw new AssertionError(msg);
    }
  }

  /**
   * Asserts that a synchronous function throws an error.
   */
  public assertThrows(
    fn: () => any,
    expectedError?: string | RegExp | Function,
    message?: string
  ): void {
    this._assertionCount++;
    let threw = false;
    let thrownError: any = null;

    try {
      fn();
    } catch (err: any) {
      threw = true;
      thrownError = err;
    }

    if (!threw) {
      throw new AssertionError(message || `Expected function to throw, but it succeeded without error.`);
    }

    if (expectedError) {
      this.verifyErrorMatch(thrownError, expectedError, message);
    }
  }

  /**
   * Asserts that an asynchronous function rejects.
   */
  public async assertRejects(
    fn: () => Promise<any>,
    expectedError?: string | RegExp | Function,
    message?: string
  ): Promise<void> {
    this._assertionCount++;
    let rejected = false;
    let rejectionError: any = null;

    try {
      await fn();
    } catch (err: any) {
      rejected = true;
      rejectionError = err;
    }

    if (!rejected) {
      throw new AssertionError(message || `Expected async function to reject, but it resolved successfully.`);
    }

    if (expectedError) {
      this.verifyErrorMatch(rejectionError, expectedError, message);
    }
  }

  /**
   * Asserts that a Class1GateResult passes with 0 head cutoffs, 0 chin cutoffs, and 0 subtitle collisions.
   */
  public assertGeometricGate(gateResult: Class1GateResult, message?: string): void {
    this._assertionCount += 4;
    if (!gateResult.passed) {
      const details = gateResult.violations.join('\n  - ');
      const msg = message
        ? `${message}\nClass 1 Geometric Gate Failed:\n  - ${details}`
        : `Class 1 Geometric Gate Failed (HeadCutoffs: ${gateResult.headCutoffs}, ChinCutoffs: ${gateResult.chinCutoffs}, SubtitleCollisions: ${gateResult.subtitleCollisions}):\n  - ${details}`;
      throw new AssertionError(msg);
    }

    if (gateResult.headCutoffs !== 0) {
      throw new AssertionError(`Class 1 Gate Violation: headCutoffs must be 0, found ${gateResult.headCutoffs}`);
    }
    if (gateResult.chinCutoffs !== 0) {
      throw new AssertionError(`Class 1 Gate Violation: chinCutoffs must be 0, found ${gateResult.chinCutoffs}`);
    }
    if (gateResult.subtitleCollisions !== 0) {
      throw new AssertionError(`Class 1 Gate Violation: subtitleCollisions must be 0, found ${gateResult.subtitleCollisions}`);
    }
  }

  private verifyErrorMatch(actualError: any, expected: string | RegExp | Function, baseMessage?: string): void {
    const errorMsg = actualError?.message || String(actualError);

    if (typeof expected === 'string') {
      if (!errorMsg.includes(expected)) {
        throw new AssertionError(
          `${baseMessage ? baseMessage + ' — ' : ''}Expected error message to include "${expected}", but got "${errorMsg}"`
        );
      }
    } else if (expected instanceof RegExp) {
      if (!expected.test(errorMsg)) {
        throw new AssertionError(
          `${baseMessage ? baseMessage + ' — ' : ''}Expected error message to match regex ${expected}, but got "${errorMsg}"`
        );
      }
    } else if (typeof expected === 'function') {
      if (!(actualError instanceof expected)) {
        throw new AssertionError(
          `${baseMessage ? baseMessage + ' — ' : ''}Expected error to be instance of ${expected.name}, but got ${actualError?.constructor?.name || typeof actualError}`
        );
      }
    }
  }

  private sortObjectKeys(obj: any): any {
    if (obj === null || typeof obj !== 'object') {
      return obj;
    }
    if (Array.isArray(obj)) {
      return obj.map(item => this.sortObjectKeys(item));
    }
    const sorted: Record<string, any> = {};
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = this.sortObjectKeys(obj[key]);
    }
    return sorted;
  }
}
