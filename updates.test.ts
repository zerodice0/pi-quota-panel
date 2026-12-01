import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { headCommit, updatesLine } from './updates.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
const commit = (repo: string, name: string) => { writeFileSync(join(repo, name), name); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', name); return git(repo, 'rev-parse', 'HEAD'); };

test('headCommit follows the checkout through loose refs, packed refs, a detached head and a worktree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-updates-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
    git(repo, 'init', '-q');
    const first = commit(repo, 'a');
    assert.equal(headCommit(join(repo, 'src', 'deep')), first);
    const second = commit(repo, 'b');
    assert.equal(headCommit(repo), second);
    git(repo, 'pack-refs', '--all');
    assert.equal(headCommit(repo), second);
    git(repo, 'checkout', '-q', '--detach', first);
    assert.equal(headCommit(repo), first);
    git(repo, 'checkout', '-q', '-');
    const tree = join(dir, 'tree');
    git(repo, 'worktree', 'add', '-q', '-b', 'side', tree);
    assert.equal(headCommit(tree), second);
    const third = commit(tree, 'c');
    assert.equal(headCommit(tree), third);
    assert.equal(headCommit(repo), second);
    assert.equal(headCommit(dir), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('one line names every updated extension', () => {
  assert.equal(updatesLine(new Map()), undefined);
  assert.equal(updatesLine(new Map([['pi-team', { loaded: 'a2981d5aaaa', current: 'b7a2ceb0000' }], ['pi-mailbox', { loaded: '1111111222', current: '3333333444' }]])),
    'updated on disk, /reload to use: pi-team a2981d5→b7a2ceb, pi-mailbox 1111111→3333333');
});
