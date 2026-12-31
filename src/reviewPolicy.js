export const DEFAULT_REVIEW_PATHS = [
  'auth', 'oauth', 'signin', 'sign-in', 'login', 'token',
  'permission*', 'role', 'roles', 'payment*', 'billing', 'checkout',
  'database', 'db', 'migration*', 'schema',
].join('\n');

export const REVIEW_PATHS_LIMIT = 4000;
export const REVIEW_PATH_COUNT_LIMIT = 40;
export const REVIEW_PATH_LENGTH_LIMIT = 120;
export const REVIEW_ANSWER_LIMIT = 100_000;
export const SUBSCRIPTION_REVIEW_AGENTS = ['codex', 'kimi', 'antigravity'];

export function reviewPaths(value) {
  if (value == null) return DEFAULT_REVIEW_PATHS;
  if (typeof value !== 'string' || value.length > REVIEW_PATHS_LIMIT || /[\0\r]/.test(value)) {
    throw Object.assign(new Error(`Enter at most ${REVIEW_PATH_COUNT_LIMIT} path patterns and ${REVIEW_PATHS_LIMIT} characters.`), { status: 400 });
  }
  const lines = value.split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length > REVIEW_PATH_COUNT_LIMIT || lines.some(line => line.length > REVIEW_PATH_LENGTH_LIMIT || /[\x01-\x08\x0b\x0c\x0e-\x1f]/.test(line))) {
    throw Object.assign(new Error(`Use at most ${REVIEW_PATH_COUNT_LIMIT} patterns, each at most ${REVIEW_PATH_LENGTH_LIMIT} characters.`), { status: 400 });
  }
  return lines.join('\n');
}

const normalizePath = file => String(file).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
const escapeRegex = text => text.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');

function globSource(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        out += pattern[i + 2] === '/' ? '(?:.*/)?' : '.*';
        i += pattern[i + 2] === '/' ? 2 : 1;
      } else out += '[^/]*';
    } else if (char === '?') out += '[^/]';
    else out += escapeRegex(char);
  }
  return out;
}

function pathMatcher(pattern) {
  const normalized = normalizePath(pattern.trim()).toLowerCase();
  if (!normalized) return null;
  if (normalized.includes('/')) {
    const regex = new RegExp(`^${globSource(normalized)}$`, 'i');
    return file => regex.test(normalizePath(file));
  }
  const regex = new RegExp(`(?<![a-z0-9])${globSource(normalized)}(?![a-z0-9])`, 'i');
  return file => regex.test(normalizePath(file));
}

export function changedPathList(changed) {
  if (Array.isArray(changed)) return [...new Set(changed.map(normalizePath))].sort();
  return [...new Set(['added', 'changed', 'removed'].flatMap(kind => (changed?.[kind] ?? []).map(normalizePath)))].sort();
}

export function matchingReviewPaths(patterns, changed) {
  const files = changedPathList(changed);
  const matchers = String(patterns ?? '').split('\n').map(pathMatcher).filter(Boolean);
  if (!matchers.length) return [];
  return files.filter(file => matchers.some(matches => matches(file)));
}

export function reviewEligibility({ trigger, status, stopped = false, changedCount = 0, reviewOf = null, reviewRepairOf = null, reviewPaths: paths = '', matches = [] }) {
  const excluded = reviewOf != null || reviewRepairOf != null || trigger === 'schedule' || trigger === 'continue';
  const due = !excluded && changedCount > 0 && Boolean(String(paths).trim()) && matches.length > 0;
  if (reviewOf != null) return { planned: false, due: false, reason: 'A review session is not reviewed.' };
  if (reviewRepairOf != null) return { planned: false, due: false, reason: 'A repair session is not reviewed again.' };
  if (trigger === 'schedule') return { planned: false, due: false, reason: 'Scheduled sessions are not reviewed.' };
  if (trigger === 'continue') return { planned: false, due: false, reason: 'Keep-going sessions are not reviewed.' };
  if (stopped) return { planned: false, due, reason: 'The session was stopped.' };
  if (status !== 'success') return { planned: false, due, reason: 'Only a successful session can be reviewed.' };
  if (!changedCount) return { planned: false, due: false, reason: 'The session changed no files.' };
  if (!String(paths).trim()) return { planned: false, due: false, reason: 'Review risky changes is off.' };
  if (!matches.length) return { planned: false, due: false, reason: 'No changed files match the review paths.' };
  return { planned: true, due: true, matches };
}

export function chooseReviewAgent(currentAgent, ready, order = SUBSCRIPTION_REVIEW_AGENTS) {
  const candidates = order.filter(agent => SUBSCRIPTION_REVIEW_AGENTS.includes(agent));
  const other = candidates.find(agent => agent !== currentAgent && ready(agent));
  if (other) return other;
  return candidates.includes(currentAgent) && ready(currentAgent) ? currentAgent : null;
}

export function validateReviewAnswer(text, changed) {
  if (typeof text !== 'string' || text.length > REVIEW_ANSWER_LIMIT) return null;
  let source = text.trim();
  const fenced = source.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) source = fenced[1];
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object' || !Array.isArray(parsed.findings) || parsed.findings.length > 10) return null;
  const allowed = new Set(changedPathList(changed));
  const findings = [];
  for (const item of parsed.findings) {
    if (!item || Array.isArray(item) || typeof item !== 'object') return null;
    const file = typeof item.file === 'string' ? normalizePath(item.file.trim()) : '';
    const problem = typeof item.problem === 'string' ? item.problem.trim() : '';
    if (!file || file.includes('..') || file.length > 300 || !allowed.has(file) ||
        !Number.isSafeInteger(item.line) || item.line < 1 || item.line > 10_000_000 ||
        !problem || problem.length > 1000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(problem)) return null;
    findings.push({ file, line: item.line, problem });
  }
  return findings;
}

export function isSecretPath(file) {
  const path = normalizePath(file);
  const name = path.split('/').at(-1);
  return /^\.env(?:\..*)?$/i.test(name) ||
    /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|credentials?(?:[.-].*)?|secrets?(?:[.-].*)?|auth(?:entication)?\.json|tokens?\.json|service-account\.json|\.npmrc|\.pypirc|\.netrc|\.git-credentials)$/i.test(name) ||
    /\.(?:pem|key|p12|pfx|jks|keystore|secret|secrets)$/i.test(name);
}
