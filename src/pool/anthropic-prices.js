// Anthropic's list prices in USD per million tokens, used for hourly spend, checked 2026-12-05.
export const ANTHROPIC_PRICES = Object.freeze({
  // Input, output, cache read, 5-minute cache write, 1-hour cache write.
  "claude-fable-5-2": [8, 40, 0.20, 10, 16],
  "claude-fable-5-1": [10, 50, 0.25, 12.5, 20],
  "claude-fable-5": [10, 50, 1.00, 12.5, 20],
  "claude-opus-5-6": [4, 20, 0.20, 5, 8],
  "claude-opus-5-5": [4, 20, 0.20, 5, 8],
  "claude-opus-5": [5, 25, 0.50, 6.25, 10],
  "claude-sonnet-5-6": [2, 10, 0.10, 2.5, 4],
  "claude-sonnet-5-5": [2, 10, 0.10, 2.5, 4],
  "claude-sonnet-5": [2, 10, 0.20, 2.5, 4],
  "claude-haiku-5-5": [0.10, 0.50, 0.01, 0.125, 0.20],
});
