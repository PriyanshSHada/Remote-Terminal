/** Remove presentation markup from speech without changing the displayed reply. */
export function speechText(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-+*]\s+)/gm, '')
    .replace(/\\([*_`~])/g, '$1')
    .replace(/[*_~`]+/g, '')
    .trim();
}
