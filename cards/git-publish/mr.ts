/** Opens (or finds) a GitLab merge request from a branch: the "Share" half of commit-then-share. */

export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

export interface MergeRequestOptions {
  /** The repository address (https://host/group/project[.git] or git@host:group/project.git). */
  url: string
  /** The sharing user's own token (api scope). Sent as a header, never put in an address. */
  token: string
  /** The branch holding the user's commits. */
  branch: string
  /** The branch to merge into (default 'main'). */
  target?: string
  /** Default: the commit's subject, or "<branch>: N changes". */
  title?: string
  /** Default: the branch's commit messages, newest last, so the reviewer reads the why and what changed. */
  description?: string
  /** GitLab usernames to ask for review. Resolved to ids; unknown names are ignored. */
  reviewers?: string[]
  fetch?: Fetch
}

export interface MergeRequestResult {
  status: 'opened' | 'existing' | 'nothing' | 'failed'
  text: string
  webUrl?: string
  iid?: number
  /** Who GitLab attached as reviewer (read back, not assumed). */
  reviewers?: string[]
}

/** host and URL-encoded project path from either kind of repository address. */
export function projectOf(url: string): { host: string; path: string } | undefined {
  const ssh = /^[\w.-]+@([\w.-]+):(.+?)(?:\.git)?\/?$/.exec(url)
  if (ssh) return { host: ssh[1], path: ssh[2] }
  try {
    const u = new URL(url)
    return { host: u.host, path: u.pathname.replace(/^\/|\/$/g, '').replace(/\.git$/, '') }
  } catch { return undefined }
}

export async function openMergeRequest(o: MergeRequestOptions): Promise<MergeRequestResult> {
  const p = projectOf(o.url)
  if (!p) return { status: 'failed', text: `I can't read the repository address ${o.url}.` }
  const f = o.fetch ?? (globalThis.fetch as unknown as Fetch)
  const target = o.target ?? 'main'
  const api = `https://${p.host}/api/v4/projects/${encodeURIComponent(p.path)}`
  const headers = { 'PRIVATE-TOKEN': o.token, 'Content-Type': 'application/json' }
  const call = async (path: string, method = 'GET', body?: unknown, root = api) => {
    const r = await f(`${root}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    let json: any
    try { json = JSON.parse(text) } catch { json = undefined }
    return { ok: r.ok, status: r.status, json, text }
  }
  const why = (r: { status: number; json: any; text: string }) =>
    r.status === 401 ? 'GitLab did not accept your token (401). Check it under Settings.' : r.status === 403 ? 'Your token cannot do this (403). It needs the api scope.' : `GitLab said ${r.status}: ${r.json?.message ? JSON.stringify(r.json.message) : r.text.slice(0, 200)}`

  const branch = encodeURIComponent(o.branch)
  const mine = await call(`/repository/branches/${branch}`)
  if (!mine.ok) return { status: 'failed', text: mine.status === 404 ? `Your branch ${o.branch} isn't on GitLab yet. Commit first, then share.` : why(mine) }

  const open = await call(`/merge_requests?state=opened&source_branch=${branch}&target_branch=${encodeURIComponent(target)}`)
  if (!open.ok) return { status: 'failed', text: why(open) }
  if (Array.isArray(open.json) && open.json.length) {
    const m = open.json[0]
    return { status: 'existing', text: `Your merge request is already open: !${m.iid}. New commits on ${o.branch} are in it.`, webUrl: m.web_url, iid: m.iid }
  }

  const cmp = await call(`/repository/compare?from=${encodeURIComponent(target)}&to=${branch}`)
  const commits: { title?: string; message?: string }[] = cmp.ok && Array.isArray(cmp.json?.commits) ? cmp.json.commits : []
  if (cmp.ok && !commits.length) return { status: 'nothing', text: `Nothing to share: ${o.branch} has no commits that ${target} lacks.` }
  const real = commits.filter((c) => !/^Merge /.test(c.title ?? ''))
  const title = o.title ?? (real.length === 1 ? real[0].title : `${o.branch}: ${real.length || commits.length} changes`) ?? o.branch
  const description = o.description ?? real.map((c) => (c.message ?? c.title ?? '').trim()).join('\n\n---\n\n').slice(0, 6000)

  // Exact lookup on the instance's /users (the project's members search is a fuzzy match and returns other people).
  // Only an exact username is accepted, never the first hit.
  const ids: number[] = []
  const missing: string[] = []
  for (const name of o.reviewers ?? []) {
    const u = await call(`/users?username=${encodeURIComponent(name)}`, 'GET', undefined, `https://${p.host}/api/v4`)
    const hit = u.ok && Array.isArray(u.json) ? u.json.find((x: { username?: string }) => x.username?.toLowerCase() === name.toLowerCase()) : undefined
    if (hit?.id) ids.push(hit.id); else missing.push(name)
  }
  const made = await call('/merge_requests', 'POST', {
    source_branch: o.branch, target_branch: target, title, description,
    remove_source_branch: false, squash: true, ...(ids.length ? { reviewer_ids: ids } : {})
  })
  if (!made.ok) return { status: 'failed', text: why(made) }
  // Say who GitLab actually attached: it drops a reviewer who can't review (for example the author on some plans).
  const got: string[] = Array.isArray(made.json.reviewers) ? made.json.reviewers.map((x: { username: string }) => x.username) : []
  const asked = o.reviewers ?? []
  const who = got.length ? `Reviewer: ${got.join(', ')}.` : asked.length ? `No reviewer was attached (asked for ${asked.join(', ')}${missing.length ? `; not found on GitLab: ${missing.join(', ')}` : ''}). Add one on the merge request.` : ''
  return { status: 'opened', text: `Opened merge request !${made.json.iid} for review. ${who}`.trim(), webUrl: made.json.web_url, iid: made.json.iid, reviewers: got }
}
