export const NO_INTERNET = 'This server has no internet connection.';

export const canSeeConnections = ({ serverMode, me, guest }) =>
  !guest && (me ? me.role === 'owner' : !serverMode);

// Codex writes this warning only after a minute of reconnecting. Later work clears it.
export function connectionChange({ type, content }) {
  if (type === 'warning' && /^(ChatGPT|OpenAI API) cannot be reached at the moment\. It keeps trying\.$/.test(content)) return true;
  // A stopped Codex also writes an "Ended (cancelled)" result, which isn't progress.
  if (type === 'result' && content.startsWith('Finished')) return false;
  if (['assistant', 'tool', 'tool_result', 'tool_error', 'memory'].includes(type)) return false;
  return null;
}
