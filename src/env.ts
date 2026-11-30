/** Whether an environment flag is set to something other than an explicit "off" value. */
export function envFlagEnabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return !!normalized && !["0", "false", "no", "off"].includes(normalized);
}

/** PI_CACHE_RETENTION=short (set for subagent children): every prompt-cache marker becomes 5-minute instead of 1-hour. */
export function shortCache(): boolean {
  return process.env.PI_CACHE_RETENTION?.trim().toLowerCase() === "short";
}
