import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BUILTIN_RULES_DIR, loadLayeredRules, loadRules, parseRuleFrontmatter, MAX_CONTEXT_CHARS, ruleGlobToRegex,
  ruleMatchesPath,
} from '../../../defaults/hooks/cortex-context-lib.mjs';
import { loadCortexRules } from '../../../src/domain/memory/rules-loader.js';
import { AgentsMDInjector } from '../../../src/domain/memory/agents-md-injector.js';

const RULES_HOOK = path.resolve(__dirname, '../../../defaults/hooks/rules-loader.mjs');

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('only the paths key holds rule paths', () => {
  const tagged = parseRuleFrontmatter('---\ntitle: global\ntags:\n  - meta\n  - "style"\n---\nbody\n');
  assert.deepEqual(tagged, { paths: [], body: 'body\n' });

  const block = parseRuleFrontmatter('---\nowner: me\npaths:\n  - "context/**/AGENTS.md"\n\n  # comment\n  - \'x/*.md\'\nnext:\n  - not-a-path\n---\nb');
  assert.deepEqual(block.paths, ['context/**/AGENTS.md', 'x/*.md']);

  const flow = parseRuleFrontmatter('---\r\npaths: ["src/{a,b}/**", docs/*.md]\r\n---\r\nb');
  assert.deepEqual(flow, { paths: ['src/{a,b}/**', 'docs/*.md'], body: 'b' });

  assert.deepEqual(parseRuleFrontmatter('---\npaths: "only/**"\n---\n').paths, ['only/**']);
  assert.deepEqual(parseRuleFrontmatter('no frontmatter\n- x\n'), { paths: [], body: 'no frontmatter\n- x\n' });
});

test('rules load in file-name order on both sides', () => {
  const dir = tmp('rules-order-');
  try {
    for (const name of ['c.md', 'a.md', 'b.md']) fs.writeFileSync(path.join(dir, name), `${name}\n`);
    fs.writeFileSync(path.join(dir, 'scoped.md'), '---\npaths:\n  - "x/**"\n---\nscoped\n');
    fs.writeFileSync(path.join(dir, 'tagged.md'), '---\ntags:\n  - y\n---\ntagged\n');
    assert.deepEqual(loadRules(dir).map((r) => r.file), ['a.md', 'b.md', 'c.md', 'scoped.md', 'tagged.md']);
    assert.deepEqual(loadCortexRules(dir, null), ['a.md\n', 'b.md\n', 'c.md\n', 'tagged\n']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('user rules overlay the shipped ones by file name', () => {
  const builtin = tmp('rules-builtin-');
  const user = tmp('rules-user-');
  try {
    fs.writeFileSync(path.join(builtin, 'a.md'), 'shipped a\n');
    fs.writeFileSync(path.join(builtin, 'b.md'), 'shipped b\n');
    fs.writeFileSync(path.join(user, 'b.md'), 'my b\n');
    fs.writeFileSync(path.join(user, 'c.md'), 'my c\n');
    const rules = loadLayeredRules(user, builtin);
    assert.deepEqual(rules.map((r) => [r.file, r.body, r.path]), [
      ['a.md', 'shipped a\n', path.join(builtin, 'a.md')],
      ['b.md', 'my b\n', path.join(user, 'b.md')],
      ['c.md', 'my c\n', path.join(user, 'c.md')],
    ]);
    assert.deepEqual(loadCortexRules(user, builtin), ['shipped a\n', 'my b\n', 'my c\n']);
    assert.deepEqual(loadLayeredRules(user, null).map((r) => r.file), ['b.md', 'c.md']);
  } finally {
    fs.rmSync(builtin, { recursive: true, force: true });
    fs.rmSync(user, { recursive: true, force: true });
  }
});

test('the shipped rules load in place from an empty home', () => {
  const shipped = fs.readdirSync(BUILTIN_RULES_DIR).filter((f) => f.endsWith('.md')).length;
  assert.ok(shipped > 0);
  assert.equal(loadLayeredRules(path.join(tmp('rules-empty-'), 'rules')).length, shipped);
});

test('rules-loader hook applies a scoped rule once per session and ignores non-path lists', () => {
  const home = tmp('rules-hook-home-');
  try {
    fs.mkdirSync(path.join(home, 'rules'));
    fs.writeFileSync(path.join(home, 'rules', 'scoped.md'), '---\npaths:\n  - "proj/**"\n---\nSCOPED RULE\n');
    fs.writeFileSync(path.join(home, 'rules', 'tagged.md'), '---\ntags:\n  - "proj/**"\n---\nTAGGED GLOBAL\n');
    const run = () => {
      const result = spawnSync(process.execPath, [RULES_HOOK], {
        input: JSON.stringify({ session_id: 'rules-s1', tool_name: 'Read', tool_input: { file_path: path.join(home, 'proj', 'a.md') } }),
        encoding: 'utf8',
        env: { ...process.env, CORTEX_HOME: home },
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const first = run();
    assert.match(first, /SCOPED RULE/);
    assert.doesNotMatch(first, /TAGGED GLOBAL/);
    assert.equal(run(), '', 'deduped within the session');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'tmp', 'rules-cache', 'rules-s1.json'), 'utf8')), ['scoped.md']);
    assert.match(first, new RegExp(`Applied rule from ${path.join(home, 'rules', 'scoped.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('rule globs match whole paths: * within a segment, ** across them, {a,b} either', () => {
  const re = (glob: string, p: string) => ruleGlobToRegex(glob).test(p);
  assert.ok(re('context/**', 'context/projects/x/STATUS.md'));
  assert.ok(!re('context/**', 'src/context/Theme.tsx'), 'anchored at the start');
  assert.ok(!re('context/*.md', 'context/a.md.bak'), 'anchored at the end');
  assert.ok(re('context/**/AGENTS.md', 'context/AGENTS.md'), 'a ** segment may stand for none');
  assert.ok(re('context/**/AGENTS.md', 'context/a/b/AGENTS.md'));
  assert.ok(!re('context/projects/*/STATUS.md', 'context/projects/a/b/STATUS.md'), '* stays in one segment');
  assert.ok(re('src/{a,b}/*.ts', 'src/b/x.ts') && !re('src/{a,b}/*.ts', 'src/c/x.ts'));
  assert.ok(re('notes/?.md', 'notes/x.md') && !re('notes/?.md', 'notes/xy.md'));
  assert.ok(re('a+b(c).md', 'a+b(c).md'), 'regex characters are literal');
});

test('relative rule globs are anchored at the Cortex home; absolute ones match the absolute path', () => {
  const home = '/home/u/.cortex';
  assert.ok(ruleMatchesPath('context/**', '/home/u/.cortex/context/OVERVIEW.md', { home }));
  assert.ok(!ruleMatchesPath('context/**', '/home/u/code/web/src/context/Theme.tsx', { home }),
    "a repository's context/ folder is not the home's");
  assert.ok(!ruleMatchesPath('context/**', '/home/u/.cortex-old/context/x.md', { home }));
  assert.ok(ruleMatchesPath('context/*.md', 'context/x.md', { home, cwd: home }), 'a relative path is taken against cwd');
  assert.ok(!ruleMatchesPath('context/*.md', 'context/x.md', { home, cwd: '/home/u/code' }));
  assert.ok(ruleMatchesPath('/srv/data/**', '/srv/data/run/log.txt', { home }));
  assert.ok(!ruleMatchesPath('/srv/data/**', '/home/u/srv/data/x', { home }));
});

test('rules-loader hook leaves files outside the Cortex home alone', () => {
  const home = tmp('rules-hook-anchor-');
  try {
    fs.mkdirSync(path.join(home, 'rules'));
    fs.writeFileSync(path.join(home, 'rules', 'meta.md'), '---\npaths:\n  - "context/**"\n---\nMETA RULE\n');
    const read = (file: string, sessionId: string) => spawnSync(process.execPath, [RULES_HOOK], {
      input: JSON.stringify({ session_id: sessionId, tool_name: 'Read', tool_input: { file_path: file } }),
      encoding: 'utf8',
      env: { ...process.env, CORTEX_HOME: home },
    }).stdout;
    assert.equal(read('/repo/web/src/context/Theme.tsx', 'anchor-1'), '');
    assert.match(read(path.join(home, 'context', 'OVERVIEW.md'), 'anchor-2'), /META RULE/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('MCP-side injection keeps to the same inline budget and leaves overflow uncached', () => {
  const cacheDir = tmp('agents-budget-');
  try {
    const inj = new AgentsMDInjector({ sessionId: 'budget', cacheDir });
    const big = 'x'.repeat(MAX_CONTEXT_CHARS - 300);
    const entries = [
      { path: '/r/a/AGENTS.md', content: big, mtimeMs: 1 },
      { path: '/r/AGENTS.md', content: 'second', mtimeMs: 1 },
    ];
    const first = inj.buildBlocks('lab', entries);
    assert.equal(first.length, 2);
    assert.ok(first[0].text.includes(big));
    assert.match(first[1].text, /1 AGENTS rule file\(s\) were too large to inline here[\s\S]*- lab:\/r\/AGENTS\.md/);

    const second = inj.buildBlocks('lab', entries);
    assert.equal(second.length, 1, 'the inlined entry is cached, the overflowed one is offered again');
    assert.ok(second[0].text.includes('second'));
    assert.equal(inj.buildBlocks('lab', entries).length, 0);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});
