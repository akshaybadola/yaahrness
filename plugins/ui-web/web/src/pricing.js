/**
 * Model prices (USD per 1M tokens) for the live session cost in the stats line.
 *
 * Models are matched by regex against the deployment/model name logged on each assistant event,
 * first match wins (so put specific patterns before general ones). `cached: null` = not published:
 * cache reads are billed at the input price. Cache writes are billed at the input price.
 *
 * Example: costOf('gpt-6.1-sol', {prompt_tokens: 1e6, completion_tokens: 1e5})  // 3
 */
export const PRICES = [
  { match: /deepseek.*v4[.-]?1.*flash.*fireworks/i, input: 0.375, output: 1.5, cached: 0.008 },
  { match: /deepseek.*v4[.-]?1.*flash/i, input: 0.3, output: 1.2, cached: 0.006 },
  { match: /deepseek.*v4.*pro/i, input: 1.74, output: 3.48, cached: 0.145 },
  { match: /deepseek.*v3[.-]?2/i, input: 0.58, output: 1.68, cached: null },
  { match: /deepseek.*v3/i, input: 1.14, output: 4.56, cached: null },
  { match: /gpt-?6[.-]?1.*sol/i, input: 2.0, output: 10.0, cached: 0.1 },
  { match: /claude.*opus.*5[.-]?5.*fast|opus.*fast/i, input: 8.0, output: 40.0, cached: 0.4 },
  { match: /claude.*opus.*5[.-]?5|opus-?5[.-]?5/i, input: 4.0, output: 20.0, cached: 0.2 },
  { match: /claude.*sonnet.*5[.-]?5|sonnet-?5[.-]?5/i, input: 2.0, output: 10.0, cached: 0.1 },
]

/** Price entry for a model name, or null when unknown. */
export const priceFor = (model) => (model && PRICES.find((p) => p.match.test(model))) || null

/**
 * Cost in USD of one reply's usage (OpenAI-shaped; prompt_tokens includes cached and written).
 *
 * @returns {number|null} null when the model has no price
 */
export function costOf(model, u) {
  const p = priceFor(model)
  if (!p || !u) {
    return null
  }
  const inp = u.prompt_tokens ?? u.input_tokens ?? 0
  const out = u.completion_tokens ?? u.output_tokens ?? 0
  const cached = p.cached == null ? 0 : u.prompt_tokens_details?.cached_tokens || 0
  return ((inp - cached) * p.input + cached * p.cached + out * p.output) / 1e6
}
