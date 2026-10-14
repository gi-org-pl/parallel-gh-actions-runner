export type Level = 'info' | 'warn' | 'error';

export function log(
  level: Level,
  scope: string,
  message: string,
  context: Record<string, unknown> = {},
): void {
  const details = Object.keys(context).length
    ? ` ${JSON.stringify(context)}`
    : '';
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}${details}`;

  if (level === 'error') console.error(line);
  else console.log(line);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
