/**
 * The config repo's two names while it is renamed (argus-config#1966, map argus-config#1401).
 * Removed with the other old-name aliases in argus-config#1406.
 */
const OLD_NAME = 'deanjstone-hl/argus-config'
const NEW_NAME = 'deanjstone-hl/config'

/** One comparison key for a repo: lower-cased, with the config repo's old name read as its new one. */
export function repoKey(repo: string): string {
  const name = repo.toLowerCase()
  return name === OLD_NAME ? NEW_NAME : name
}

/** The same for `owner/repo#N` (or a store-only `ticket:<id>`, which has no repo). */
export function issueKey(issue: string): string {
  const at = issue.lastIndexOf('#')
  if (at === -1) return issue.toLowerCase()
  return repoKey(issue.slice(0, at)) + issue.slice(at)
}

/** The config repo's issue under its other name; null for any other repo or store-only ticket. */
export function otherIssueName(issue: string): string | null {
  const at = issue.lastIndexOf('#')
  if (at === -1) return null
  const repo = issue.slice(0, at).toLowerCase()
  if (repo === OLD_NAME) return NEW_NAME + issue.slice(at)
  if (repo === NEW_NAME) return OLD_NAME + issue.slice(at)
  return null
}
