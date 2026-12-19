import { execFile } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

// Allowed base directories for all video/frame processing
export function getAllowedBaseDirs(): string[] {
  return [
    path.resolve(process.cwd(), 'temp'),
    path.resolve(os.tmpdir()),
    process.env.EXCERPT_TEMP_DIR ? path.resolve(process.env.EXCERPT_TEMP_DIR) : null,
    process.env.EXCERPT_CACHE_DIR ? path.resolve(process.env.EXCERPT_CACHE_DIR) : null,
    'C:\\Excerpt_Cache',
  ].filter(Boolean) as string[];
}

export function isInsideAllowedBaseDir(candidatePath: string, allowedDirs: string[] = getAllowedBaseDirs()): boolean {
  const resolved = path.resolve(candidatePath);
  const resolvedLower = resolved.toLowerCase();
  return allowedDirs.some((base) => {
    const baseResolved = path.resolve(base);
    const baseLower = baseResolved.toLowerCase();
    const baseWithSep = baseLower.endsWith(path.sep) ? baseLower : baseLower + path.sep;
    return resolvedLower === baseLower || resolvedLower.startsWith(baseWithSep);
  });
}

/**
 * Resolves a Python engine/script name across dev (src/), compiled (dist/),
 * monorepo root, and Docker layouts without allowing path traversal.
 */
export function resolvePythonScriptPath(scriptName: string): string | null {
  if (!scriptName || scriptName.includes('..') || scriptName.includes('/') || scriptName.includes('\\')) {
    return null;
  }

  const candidates = [
    path.resolve(__dirname, '..', 'services', 'nexus', 'engines', scriptName), // src/lib or dist/src/lib (Docker)
    path.resolve(__dirname, '..', '..', 'src', 'services', 'nexus', 'engines', scriptName), // dist/lib
    path.resolve(__dirname, '..', '..', '..', 'src', 'services', 'nexus', 'engines', scriptName), // dist/src/lib (local)
    path.resolve(process.cwd(), 'apps', 'api', 'src', 'services', 'nexus', 'engines', scriptName), // monorepo root
    path.resolve(process.cwd(), 'src', 'services', 'nexus', 'engines', scriptName), // apps/api cwd
    path.resolve(__dirname, '..', '..', 'scripts', scriptName), // legacy src/lib -> scripts
    path.resolve(process.cwd(), 'apps', 'api', 'scripts', scriptName), // legacy monorepo root
    path.resolve(process.cwd(), 'scripts', scriptName), // legacy cwd / Docker
  ];

  return candidates.find((p) => fs.existsSync(p)) || null;
}

// Shell metacharacters to reject to prevent injection
const SHELL_META_REGEX = /[;|&$`\n]/;

/**
 * Hardened helper to safely spawn Python analysis scripts.
 * Prevents path traversal and shell injection vulnerabilities.
 *
 * @param scriptName Name of the python script to run
 * @param args Array of arguments to pass
 * @param timeoutMs Execution timeout in milliseconds (default: 120s)
 */
export async function safeSpawnPython(
  scriptName: string,
  args: string[],
  timeoutMs: number = 120000
): Promise<string> {
  // 1. Resolve and assert script exists
  const scriptPath = resolvePythonScriptPath(scriptName);

  if (!scriptPath) {
    throw new Error(`[Security] Script not found: ${scriptName}`);
  }

  // 2. Validate arguments
  const allowedDirs = getAllowedBaseDirs();
  for (const arg of args) {
    // Reject shell metacharacters
    if (SHELL_META_REGEX.test(arg)) {
      throw new Error(`[Security] Disallowed shell metacharacter in argument: ${arg}`);
    }

    // Validate path arguments (absolute paths or args containing directory separators)
    if (path.isAbsolute(arg) || arg.includes('/') || arg.includes('\\')) {
      const resolvedPath = path.resolve(arg);
      if (!isInsideAllowedBaseDir(resolvedPath, allowedDirs)) {
        throw new Error(`[Security] Path argument traversal attempt. Outside allowed directory: ${resolvedPath}`);
      }
    }
  }

  // 3. ExecFile (safe from shell injection as it doesn't spawn a shell)
  const pythonBin = process.platform === 'win32' ? 'python' : 'python3';

  try {
    const { stdout } = await execFileAsync(pythonBin, [scriptPath, ...args], {
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 10 * 1024 * 1024, // 10MB
    });
    return stdout;
  } catch (error: any) {
    const stderr = error.stderr || '';
    const stdout = error.stdout || '';
    throw new Error(`[PythonExec] Failed to execute ${scriptName}: ${error.message || error}\nSTDERR: ${stderr}\nSTDOUT: ${stdout}`);
  }
}
