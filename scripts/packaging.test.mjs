import assert from 'node:assert/strict';
import { access, readFile, readdir } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');
const pkg = JSON.parse(await read('package.json'));
const names = (await readdir(new URL('skills/', root), { withFileTypes: true }))
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name);

function frontmatter(text) {
  const block = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
  assert.ok(block, 'has frontmatter');
  return Object.fromEntries(block.split('\n').map((line) => {
    const [, key, value] = /^([a-z-]+): (.+)$/.exec(line) ?? assert.fail(`unexpected frontmatter line: ${line}`);
    // An unquoted ": " or " #" changes the meaning of a plain YAML scalar.
    assert.doesNotMatch(value, /: | #/);
    return [key, value];
  }));
}

for (const name of names) {
  test(`${name} follows the Agent Skills format and stands alone`, async () => {
    const text = await read(`skills/${name}/SKILL.md`);
    const meta = frontmatter(text);
    assert.equal(meta.name, name);
    assert.match(name, /^[a-z\d]+(-[a-z\d]+)*$/);
    assert.ok(meta.description.length <= 1024);
    assert.match(meta.description, /Use when /);
    assert.ok(meta.compatibility.length <= 500);
    assert.equal(meta.license, pkg.license);
    assert.ok(text.split('\n').length < 500);
    // npx skills copies files as they are: nothing may depend on an installer.
    // Shell calls do not share variables, so a skill must not rely on any.
    assert.doesNotMatch(text, /\$[A-Z][A-Z_]+|Installed replay commands/);
  });
}

test('every install pin matches package.json (exact tag or ^0.x range)', async () => {
  const files = ['README.md', 'docs/setup.md', 'docs/usage.md', 'install.sh'];
  let pins = 0;
  for (const file of files) {
    for (const [, version] of (await read(file)).matchAll(/github:vispector\/visual-qa#v(\d[\w.-]*\w)/g)) {
      assert.equal(version, pkg.version, file);
      pins += 1;
    }
    // A `#semver:^0.N` range must include this release line (0.x: minor is the breaking level).
    for (const [, line] of (await read(file)).matchAll(/github:vispector\/visual-qa#semver:\^(0\.\d+)(?![\d.])/g)) {
      assert.ok(pkg.version.startsWith(`${line}.`), `${file}: ${line} does not include ${pkg.version}`);
      pins += 1;
    }
  }
  assert.ok(pins >= 2);
  assert.ok((await read('runtime/local-server.mjs')).includes(`version: '${pkg.version}'`));
});

test('package commands exist', async () => {
  for (const path of Object.values(pkg.bin)) {
    await access(new URL(path, root));
    assert.match(await read(path), /^#!\/usr\/bin\/env node\n/);
  }
});
