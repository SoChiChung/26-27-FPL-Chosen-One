import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
export const RUNTIME_ROOT = IS_SERVERLESS ? path.join('/tmp', 'chosen-one-lab') : ROOT;

// Load local .env if present (zero-dependency dotenv)
function loadDotEnv() {
  const envFile = path.join(ROOT, '.env');
  if (!fs.existsSync(envFile)) return;
  try {
    const lines = fs.readFileSync(envFile, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {
    // ignore .env read errors
  }
}
loadDotEnv();

export function getAppConfig() {
  return {
    chosen1BaseUrl: (process.env.CHOSEN1_BASE_URL || 'https://fpl-matchday-api.pages.dev').replace(/\/$/, ''),
    chosen1Username: (process.env.CHOSEN1_USERNAME || '').trim(),
    chosen1Password: process.env.CHOSEN1_PASSWORD || '',
    webSubmitToken: (process.env.CHOSEN1_WEB_SUBMIT_TOKEN || '').trim(),
    whoscoredOutputDir: process.env.WHOSCORED_OUTPUT_DIR || path.resolve(ROOT, '..', 'whoscored', 'analysis', 'output', '2026-2027'),
    fplAiManagerDir: process.env.FPL_AI_MANAGER_DIR || path.resolve(ROOT, '..', 'FPL AI Manager'),
    fplSeason: process.env.FPL_JOE_SEASON || '2026-27',
    port: Number(process.env.PORT || 4174),
  };
}

export function readDataJson(relativePath, fallback = null) {
  const candidates = IS_SERVERLESS
    ? [path.join(RUNTIME_ROOT, relativePath), path.join(ROOT, relativePath)]
    : [path.join(ROOT, relativePath)];
  for (const fp of candidates) {
    try {
      if (fs.existsSync(fp)) {
        return JSON.parse(fs.readFileSync(fp, 'utf8'));
      }
    } catch {
      // fall through
    }
  }
  return fallback;
}

export function writeDataJson(relativePath, payload) {
  const targetRoot = IS_SERVERLESS ? RUNTIME_ROOT : ROOT;
  const fp = path.join(targetRoot, relativePath);
  const dir = path.dirname(fp);
  fs.mkdirSync(dir, { recursive: true });
  const jsonStr = JSON.stringify(payload, null, 2) + '\n';
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmp = `${fp}.${nonce}.tmp`;
  try {
    fs.writeFileSync(tmp, jsonStr, 'utf8');
    fs.renameSync(tmp, fp);
  } catch (err) {
    // Windows Defender / indexer / concurrent readers can transiently block renameSync with EPERM/EBUSY
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
      fs.writeFileSync(fp, jsonStr, 'utf8');
    } else {
      throw err;
    }
  }
  return fp;
}
