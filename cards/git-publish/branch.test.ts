import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { publish, openMergeRequest, projectOf, type Fetch } from './index'

let dir: string, oldTmp: string | undefined, remote: string, seed: string, app: string
const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
const rg = (...a: string[]) => execFileSync('git', ['--git-dir', remote, ...a], { encoding: 'utf8' }).trim()
const write = (root: string, p: string, t: string) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t) }
const url = () => `file://${remote}`
const commitOn = (branch: string, p: string, t: string) => { g(seed, 'checkout', '-q', branch); write(seed, p, t); g(seed, 'add', '-A'); g(seed, 'commit', '-qm', `edit ${p}`); g(seed, 'push', '-q', 'origin', branch) }

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'br-')))
  oldTmp = process.env.TMPDIR; fs.mkdirSync(path.join(dir, 'tmp')); process.env.TMPDIR = path.join(dir, 'tmp') // keeps publish's temp clones out of the shared tmp folder
  remote = path.join(dir, 'remote.git'); seed = path.join(dir, 'seed'); app = path.join(dir, 'app')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  execFileSync('git', ['init', '-q', '-b', 'main', seed])
  g(seed, 'config', 'user.email', 't@example.com'); g(seed, 'config', 'user.name', 'T'); g(seed, 'remote', 'add', 'origin', remote)
  write(seed, 'workspace/ui/a.tsx', 'a'); write(seed, 'workspace/ui/b.tsx', 'b'); write(seed, 'workspace/skills/s.md', 's')
  g(seed, 'add', '-A'); g(seed, 'commit', '-qm', 'init'); g(seed, 'push', '-q', '-u', 'origin', 'main')
  write(app, 'ui/a.tsx', 'a-mine'); write(app, 'ui/b.tsx', 'b'); write(app, 'skills/s.md', 's')
})
afterEach(() => { if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp; fs.rmSync(dir, { recursive: true, force: true }) })

const opts = (more = {}) => ({ url: url(), branch: 'user/ann', base: 'main', mirror: { from: app, to: 'workspace', only: ['ui/a.tsx'] }, message: 'my change', run: undefined, ...more })

describe('commit to a personal branch', () => {
  it('creates the branch from main and sends only the listed files; main is untouched', async () => {
    const r = await publish(opts())
    expect(r.status).toBe('published')
    expect(rg('show', 'user/ann:workspace/ui/a.tsx')).toBe('a-mine')
    expect(rg('show', 'main:workspace/ui/a.tsx')).toBe('a')
    expect(rg('diff', '--name-only', 'main', 'user/ann')).toBe('workspace/ui/a.tsx')
  })

  it('does not delete repo files that are missing locally unless they are listed', async () => {
    fs.rmSync(path.join(app, 'skills/s.md'))
    await publish(opts())
    expect(rg('show', 'user/ann:workspace/skills/s.md')).toBe('s')
    await publish(opts({ mirror: { from: app, to: 'workspace', only: [], remove: ['skills/s.md'] }, message: 'drop skill' }))
    expect(() => rg('show', 'user/ann:workspace/skills/s.md')).toThrow()
  })

  it('adds to the same branch on the next commit and brings in main when it moved', async () => {
    await publish(opts())
    commitOn('main', 'workspace/ui/b.tsx', 'b-main')
    write(app, 'skills/s.md', 's2')
    const r = await publish(opts({ mirror: { from: app, to: 'workspace', only: ['skills/s.md'] }, message: 'second' }))
    expect(r.status).toBe('published')
    expect(rg('show', 'user/ann:workspace/ui/b.tsx')).toBe('b-main')
    expect(rg('show', 'user/ann:workspace/ui/a.tsx')).toBe('a-mine')
    expect(rg('show', 'user/ann:workspace/skills/s.md')).toBe('s2')
  })

  it('stops with the file names, changing nothing, when main edited a file the branch also edited', async () => {
    await publish(opts())
    const before = rg('rev-parse', 'user/ann')
    commitOn('main', 'workspace/ui/a.tsx', 'a-main')
    write(app, 'skills/s.md', 's2')
    const r = await publish(opts({ mirror: { from: app, to: 'workspace', only: ['skills/s.md'] } }))
    expect(r.status).toBe('failed')
    expect(r.text).toContain('workspace/ui/a.tsx')
    expect(rg('rev-parse', 'user/ann')).toBe(before)
  })
})

describe('after the merge request landed', () => {
  it('restarts the branch from main when all its changes are already on main, then commits on top', async () => {
    await publish(opts())
    commitOn('main', 'workspace/ui/a.tsx', 'a-mine') // squash-merge: same content, different commit
    write(app, 'skills/s.md', 's3')
    const r = await publish(opts({ mirror: { from: app, to: 'workspace', only: ['skills/s.md'] }, message: 'next' }))
    expect(r.status).toBe('published')
    expect(rg('diff', '--name-only', 'main', 'user/ann')).toBe('workspace/skills/s.md')
    expect(rg('rev-list', '--count', 'main..user/ann')).toBe('1')
  })
})

describe('share as a merge request', () => {
  const mk = (routes: Record<string, any>) => {
    const calls: { url: string; method: string; body?: any; token?: string }[] = []
    const fetch: Fetch = async (u, init) => {
      calls.push({ url: u, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined, token: init?.headers?.['PRIVATE-TOKEN'] })
      const key = Object.keys(routes).find((k) => u.includes(k))
      const v = key ? routes[key] : { status: 404, body: {} }
      return { ok: v.status < 300, status: v.status, text: async () => JSON.stringify(v.body) }
    }
    return { fetch, calls }
  }
  const base = { url: 'git@gitlab.com:grp/proj.git', token: 'T', branch: 'user/ann', title: 'Ann: change', description: 'why' }

  it('reads both address forms', () => {
    expect(projectOf('git@gitlab.com:grp/sub/proj.git')).toEqual({ host: 'gitlab.com', path: 'grp/sub/proj' })
    expect(projectOf('https://gitlab.com/grp/proj.git')).toEqual({ host: 'gitlab.com', path: 'grp/proj' })
  })

  it('opens one with reviewers and squash, using the token as a header', async () => {
    const { fetch, calls } = mk({
      '/repository/branches/': { status: 200, body: {} }, 'state=opened': { status: 200, body: [] },
      '/repository/compare': { status: 200, body: { commits: [{ id: 'x' }] } }, '/users?': { status: 200, body: [{ id: 3, username: 'carey2' }, { id: 7, username: 'Carey' }] },
      '/merge_requests': { status: 201, body: { iid: 5, web_url: 'https://gitlab.com/grp/proj/-/merge_requests/5', reviewers: [{ username: 'Carey' }] } }
    })
    const r = await openMergeRequest({ ...base, reviewers: ['carey'], fetch })
    expect(r).toMatchObject({ status: 'opened', iid: 5, reviewers: ['Carey'] })
    expect(r.text).toContain('Reviewer: Carey.')
    expect(calls.find((c) => c.url.includes('/users?'))!.url).toBe('https://gitlab.com/api/v4/users?username=carey')
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.body).toMatchObject({ source_branch: 'user/ann', target_branch: 'main', reviewer_ids: [7], squash: true })
    expect(calls.every((c) => c.token === 'T' && !c.url.includes('T@'))).toBe(true)
  })

  it('builds the title and description from the branch commits when not given', async () => {
    const { fetch, calls } = mk({
      '/repository/branches/': { status: 200, body: {} }, 'state=opened': { status: 200, body: [] },
      '/repository/compare': { status: 200, body: { commits: [{ title: 'Merge main into user/ann' }, { title: 'Add owner column', message: 'Add owner column\n\nWhy: BDMs asked.' }] } },
      '/merge_requests': { status: 201, body: { iid: 6, web_url: 'u' } }
    })
    await openMergeRequest({ url: base.url, token: 'T', branch: 'user/ann', fetch })
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.body.title).toBe('Add owner column')
    expect(post.body.description).toContain('Why: BDMs asked.')
    expect(post.body.description).not.toContain('Merge main')
  })

  it('never takes a fuzzy first hit, and says when no reviewer was attached', async () => {
    const { fetch, calls } = mk({
      '/repository/branches/': { status: 200, body: {} }, 'state=opened': { status: 200, body: [] },
      '/repository/compare': { status: 200, body: { commits: [{ title: 'x' }] } }, '/users?': { status: 200, body: [{ id: 3, username: 'someone-else' }] },
      '/merge_requests': { status: 201, body: { iid: 8, web_url: 'u', reviewers: [] } }
    })
    const r = await openMergeRequest({ ...base, reviewers: ['carey'], fetch })
    expect(calls.find((c) => c.method === 'POST')!.body.reviewer_ids).toBeUndefined()
    expect(r.text).toMatch(/No reviewer was attached \(asked for carey; not found on GitLab: carey\)/)
  })

  it('reuses an open one, never opening a second', async () => {
    const { fetch, calls } = mk({ '/repository/branches/': { status: 200, body: {} }, 'state=opened': { status: 200, body: [{ iid: 3, web_url: 'u' }] } })
    expect(await openMergeRequest({ ...base, fetch })).toMatchObject({ status: 'existing', iid: 3 })
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  it('says to commit first when the branch is not on GitLab, and explains a bad token', async () => {
    expect((await openMergeRequest({ ...base, fetch: mk({}).fetch })).text).toMatch(/Commit first/)
    expect((await openMergeRequest({ ...base, fetch: mk({ '/repository/branches/': { status: 401, body: {} } }).fetch })).text).toMatch(/token/)
  })

  it('reports nothing to share when the branch adds no commits', async () => {
    const { fetch } = mk({ '/repository/branches/': { status: 200, body: {} }, 'state=opened': { status: 200, body: [] }, '/repository/compare': { status: 200, body: { commits: [] } } })
    expect((await openMergeRequest({ ...base, fetch })).status).toBe('nothing')
  })
})
