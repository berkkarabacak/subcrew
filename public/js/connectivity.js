export const NO_INTERNET = 'This server has no internet connection.';

export const canSeeConnectivity = ({ serverMode, me, guest }) =>
  !guest && (me?.role ? me.role === 'owner' : !serverMode);

// Codex writes this warning after a minute of reconnecting. Use the same evidence
// for a page opened mid-session and for updates while Home is already open.
export function connectionChange({ type, content }) {
  if (type === 'warning' && /^(ChatGPT|OpenAI API) cannot be reached at the moment\. It keeps trying\.$/.test(content)) return true;
  if (['assistant', 'tool', 'tool_result', 'tool_error', 'memory', 'prompt', 'user'].includes(type) ||
      (type === 'result' && content.startsWith('Finished'))) return false;
  return null;
}
