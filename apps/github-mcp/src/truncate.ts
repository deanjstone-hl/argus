export const truncateOutput = (text: string, maxCharacters: number): string => {
  if (text.length <= maxCharacters) return text
  return `${text.slice(0, maxCharacters)}\n[truncated: showing ${maxCharacters} of ${text.length} characters]`
}
