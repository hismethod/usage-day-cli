const cap = (w: string) => w[0]!.toUpperCase() + w.slice(1);
const words = (tail: string) =>
  tail
    .split('-')
    .filter(Boolean)
    .map((w) => ` ${cap(w)}`)
    .join('');

/**
 * The thinking-effort tail some tools put on a model id (`claude-opus-5-5-medium`, Antigravity's
 * `gemini-4-hydrogen-high`). Not `max`: that one names models (`codex-max`).
 */
const EFFORT = /-(?:minimal|low|medium|high|xhigh)$/;

/** One model whatever effort it ran at (#297): the id without that tail, so its tokens add up on one line. */
export function modelBaseId(id: string): string {
  return id.replace(EFFORT, '');
}

/**
 * A model id as people say it (#254). Known families go by their shape, never by a list of models
 * (model-limits.ts's rule): `claude-opus-5-5` → `Opus 5.5`, `claude-3-5-sonnet` → `Sonnet 3.5`,
 * `gpt-5.5-codex-mini` → `GPT-5.5 Codex Mini`, `gemini-3-pro` → `Gemini 3 Pro`. Anything else, a
 * longer name included, stays the id (without its release date).
 */
export function modelDisplayName(id: string): string {
  const base = modelBaseId(id.replace(/(?:[-@]20\d{6}|-20\d\d-\d\d-\d\d)$/, ''));
  let m = /^claude-([a-z]+)-(\d+)(?:-(\d))?$/.exec(base);
  if (m) return `${cap(m[1]!)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
  m = /^claude-(\d+)(?:-(\d))?-([a-z]+)$/.exec(base);
  if (m) return `${cap(m[3]!)} ${m[1]}${m[2] ? `.${m[2]}` : ''}`;
  m = /^gpt-(\d+(?:\.\d+)?)((?:-[a-z]+){0,2})$/.exec(base);
  if (m) return `GPT-${m[1]}${words(m[2]!)}`;
  m = /^gemini-(\d+(?:\.\d+)?)((?:-[a-z]+){0,2})$/.exec(base);
  if (m) return `Gemini ${m[1]}${words(m[2]!)}`;
  // Open-weight GPT (`gpt-oss-120b`) and Codex's own helpers (`codex-auto-review`), seen in the people's logs (#297).
  m = /^gpt-oss-(\d+)b$/.exec(base);
  if (m) return `GPT-OSS ${m[1]}B`;
  m = /^codex((?:-[a-z]+){1,3})$/.exec(base);
  if (m) return `Codex${words(m[1]!)}`;
  return base;
}
