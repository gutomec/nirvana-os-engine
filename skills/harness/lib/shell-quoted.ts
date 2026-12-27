/** A text quoted for a POSIX shell: inside double quotes, with what the shell would expand escaped. */
export function shellQuoted(text: string): string {
  return `"${text.replace(/(["\\$`])/g, "\\$1")}"`;
}
