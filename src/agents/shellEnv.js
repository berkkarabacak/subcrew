import { getSetting } from '../settings.js';

// Project commands share the user's toolchain, never the app's credentials or control environment.
export function shellEnv() {
  const keys = ['api_key', 'github_token', 'openrouter_key', 'openai_key', 'github_client_secret',
    'google_client_secret', 'smtp_password', 'vapid_key'].map(getSetting).filter(Boolean);
  return Object.fromEntries(Object.entries(process.env).filter(([name, value]) =>
    !/^(?:RUNNER_|OPENROUTER_|ANTHROPIC_|OPENAI_|CLAUDE_)|(?:^|_)(?:TOKEN|SECRET|PASSWORD|KEY|CREDENTIALS?)(?:_|$)/i.test(name)
    && !keys.some((key) => value.includes(key))));
}
