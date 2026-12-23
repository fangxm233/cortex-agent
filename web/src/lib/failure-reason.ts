/** The reason a failed request gave, for the description line of a failure toast — or undefined
 *  when it gave none (the toast's title already says what failed). */
export function failureReason(error: unknown): string | undefined {
  if (error instanceof Error && error.message.trim()) return error.message;
  return undefined;
}
