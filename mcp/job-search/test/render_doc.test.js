// @ts-check
/**
 * render_doc preflight: one fixture per check that fails it, one clean
 * fixture (copy of output/markdown/20260302-default-cto.md) that passes,
 * lock detection, and a render through a stubbed execFile (no Python).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { preflight, renderDoc, renderToPath, detectLocked, checkOutputName, loadStyleConfig, readProjectIndexCompanies, resolveSource, checkResumeStructure } from '../src/core/render.js';
import { tool as renderDocTool, sanitizeCompanyForFilename } from '../src/tools/render_doc.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLEAN = path.join(HERE, 'fixtures', 'render', 'clean-resume.md');
const EM = '\u2014';
const EN = '\u2013';

/** A temp repo root with tools/, data/project-index.md, and fixtures we mutate. */
let root = '';
const style = loadStyleConfig();
const companies = ['Northwind Advisory', 'VitalCore', 'Beacon Trading Academy', 'Lumaire Global', 'Verdalux', 'Jenkon'];

/** @param {string} name @param {string} text */
function fixture(name, text) {
  const p = path.join(root, 'fx', name);
  fs.writeFileSync(p, text, 'utf8');
  return path.join('fx', name);
}

/** @param {string} name */
function failing(checks, name) {
  const c = checks.find((x) => x.name === name);
  assert.ok(c, `check ${name} present`);
  return c;
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'render-test-'));
  fs.mkdirSync(path.join(root, 'fx'));
  fs.mkdirSync(path.join(root, 'tools'));
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'tools', 'md_to_docx.py'), '# stub\n');
  fs.writeFileSync(path.join(root, 'tools', 'cover_letter_to_docx.py'), '# stub\n');
  fs.writeFileSync(path.join(root, 'tools', 'cheatsheet_to_docx.py'), '# stub\n');
  fs.writeFileSync(path.join(root, 'data', 'project-index.md'), companies.map((c) => `## x.md\n- **Client:** ${c}\n`).join('\n'));
  fs.copyFileSync(CLEAN, path.join(root, 'fx', 'clean.md'));
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// Normalize CRLF so the \n-based mutations below work in an autocrlf checkout too.
const clean = () => fs.readFileSync(CLEAN, 'utf8').replace(/\r\n/g, '\n');

describe('render_doc preflight', () => {
  test('clean resume passes every applicable check (Northwind Advisory omitted by explicit approval)', () => {
    const r = preflight({ kind: 'resume', source: 'fx/clean.md', outName: 'Jordan Reyes - CTO', allowMissing: ['Northwind Advisory'], allowProjection: true, allowPmp: true }, { root, style });
    const fails = r.checks.filter((c) => c.result === 'fail');
    assert.deepEqual(fails, [], JSON.stringify(fails));
    assert.equal(r.ok, true);
    assert.equal(r.checks.length, 13);
    for (const c of r.checks) assert.ok(['pass', 'fail', 'not-applicable'].includes(c.result));
  });

  test('role inclusion fails without approval and names the missing role', () => {
    const r = preflight({ kind: 'resume', source: 'fx/clean.md', outName: 'Jordan Reyes - CTO' }, { root, style });
    const c = failing(r.checks, 'role_inclusion');
    assert.equal(c.result, 'fail');
    assert.match(String(c.detail), /Northwind Advisory/);
    assert.equal(r.ok, false);
  });

  test('real data/project-index.md parses company names', () => {
    const real = readProjectIndexCompanies();
    if (real === null) return; // data/ is gitignored; absent on a fresh clone
    assert.ok(real.includes('Jenkon'));
    assert.ok(real.includes('Immunotec'));
  });

  test('em-dash anywhere fails with line numbers', () => {
    const src = fixture('em.md', clean().replace('Technology executive', `Technology executive ${EM} yes`));
    const r = preflight({ kind: 'resume', source: src, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style });
    const c = failing(r.checks, 'em_dash');
    assert.equal(c.result, 'fail');
    assert.deepEqual(c.lines, [8]);
  });

  test('en-dash outside a Year - Year range fails; the company line range passes', () => {
    const src = fixture('en.md', clean().replace('board level', `board ${EN} level`));
    const r = preflight({ kind: 'resume', source: src, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style });
    const c = failing(r.checks, 'en_dash');
    assert.equal(c.result, 'fail');
    assert.equal(c.lines.length, 1);
  });

  test('scare quotes: a single quoted word fails; a quoted phrase does not', () => {
    const bad = fixture('sq.md', clean().replace('board level', 'board "alignment" level'));
    const r = preflight({ kind: 'resume', source: bad, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style });
    assert.equal(failing(r.checks, 'scare_quotes').result, 'fail');
    const curly = fixture('sq2.md', clean().replace('board level', 'board \u201Coverseeing\u201D level'));
    assert.equal(failing(preflight({ kind: 'resume', source: curly, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style }).checks, 'scare_quotes').result, 'fail');
    const phrase = fixture('sq3.md', clean().replace('board level', 'board "two words" level'));
    assert.equal(failing(preflight({ kind: 'resume', source: phrase, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style }).checks, 'scare_quotes').result, 'pass');
  });

  test('buzzwords from config fail with the word named', () => {
    const src = fixture('bz.md', clean().replace('Took over', 'Spearheaded and leveraged'));
    const c = failing(preflight({ kind: 'resume', source: src, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style }).checks, 'buzzwords');
    assert.equal(c.result, 'fail');
    assert.match(String(c.detail), /spearheaded/);
    assert.match(String(c.detail), /leveraged/);
  });

  test('problem-comparison reframe fails', () => {
    const src = fixture('pc.md', clean().replace('Technology executive', 'This is not a technology problem. It is a leadership problem. Technology executive'));
    const c = failing(preflight({ kind: 'resume', source: src, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style }).checks, 'problem_comparison');
    assert.equal(c.result, 'fail');
    assert.deepEqual(c.lines, [8]);
  });

  test('resume structure: # in name line, ## in summary, - bullets, comma in role title, table rows', () => {
    const cases = [
      ['name-hash', (t) => t.replace(/^Jordan Reyes/, '# Jordan Reyes'), /name line/],
      ['summary-heading', (t) => t.replace('Technology executive', '## Summary\nTechnology executive'), /block 1/],
      ['dash-bullets', (t) => t.replace('· Took over', '- Took over'), /middle dot/],
      ['title-comma', (t) => t.replace('Chief Technology Officer\nVitalCore', 'Chief Technology Officer, Global\nVitalCore'), /commas in role titles/],
      ['table', (t) => t.replace('EXPERIENCE', 'EXPERIENCE\n| a | b |\n|---|---|'), /tables/],
      ['no-tagline-pipes', (t) => t.replace('Chief Technology Officer | AI & Digital Transformation | Global Commerce & Payments', 'Chief Technology Officer'), /tagline/],
    ];
    for (const [name, mutate, re] of cases) {
      const src = fixture(`st-${name}.md`, /** @type {(t: string) => string} */ (mutate)(clean()));
      const c = failing(preflight({ kind: 'resume', source: src, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style }).checks, 'resume_structure');
      assert.equal(c.result, 'fail', name);
      assert.match(String(c.detail), re, name);
      assert.ok(c.lines.length > 0, name);
    }
  });

  // Pure checkResumeStructure unit tests with inline line arrays (amendments
  // A1, A2, A3, A5). Each case supplies just enough header/summary/
  // competency filler to satisfy the 4-block minimum; the interesting
  // content is always in the last (body) block.
  /** @param {string[]} bodyLines */
  function wrap(bodyLines) {
    return ['Jordan Reyes', 'Contact info here', 'Tagline | separated | parts', '---', 'Summary text.', '---', 'Competency list', '---', ...bodyLines];
  }

  test('A1: bullet opener is a total classification, not an allow-list', () => {
    // A real bullet, correctly spaced, is fine.
    assert.equal(checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, '· Real bullet text'])).result, 'pass');
    // Two spaces after the dot is not "one space then non-space".
    const twoSpaces = checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, '·  Two spaces after the dot']));
    assert.equal(twoSpaces.result, 'fail');
    assert.match(String(twoSpaces.detail), /middle dot followed by one space/);
    // An unlisted bullet glyph (not in the -,* allow-list this replaces) still fails.
    for (const glyph of ['•', '‣', '◦', '⁃', '∙']) {
      const r = checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, `${glyph} Unlisted glyph`]));
      assert.equal(r.result, 'fail', glyph);
      assert.match(String(r.detail), /middle dot/, glyph);
    }
    // Content-legitimate openers ($ ( " ' £ €) are not mistaken for bullets.
    for (const opener of ['$100K target bonus.', '(Confidential client) engagement.', '"Quoted phrase" opens a sentence.', "'Single quoted' opens a sentence.", '£50,000 budget line.', '€2M contract value.']) {
      const r = checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, opener]));
      assert.equal(r.result, 'pass', opener);
    }
  });

  test('A2: a pipe-shaped, non-company line right after a company line is refused', () => {
    const bad = checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, 'Some | Fragment']));
    assert.equal(bad.result, 'fail');
    assert.match(String(bad.detail), /description line after a company line must not contain \|/);
    // No pipe at all in the description: fine.
    assert.equal(checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, 'Plain description, no pipe.'])).result, 'pass');
    // Straight into a bullet, no description: fine.
    assert.equal(checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, '· Straight to the bullet'])).result, 'pass');
    // Two consecutive real company lines, no role title between them
    // (concurrent roles at the same employer): not flagged. City fields use
    // no comma here so the (pre-existing, unrelated) "no commas in role
    // titles" check does not also fire by misreading the first company
    // line as the second one's role title.
    assert.equal(checkResumeStructure(wrap(['Role', `Acme | Remote | 2020 ${EN} 2021`, `Beta | Remote | 2020 ${EN} 2021`, '· Bullet'])).result, 'pass');
  });

  test('A3: an all-caps line inside a job is refused; a real section heading is not', () => {
    // Sits directly after a company line, before any bullets.
    const afterCompany = checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, 'AWS GCP AZURE', '· Bullet text']));
    assert.equal(afterCompany.result, 'fail');
    assert.match(String(afterCompany.detail), /section heading and splits the job/);
    // Directly followed by a bullet (even if preceded by one too).
    const beforeBullet = checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, '· First bullet', 'AWS GCP AZURE', '· Second bullet']));
    assert.equal(beforeBullet.result, 'fail');
    // A real section heading as the first line of the body block: not flagged.
    assert.equal(checkResumeStructure(wrap(['EXPERIENCE', 'Role', `Acme | City, ST | 2020 ${EN} 2021`, '· Bullet'])).result, 'pass');
    // EDUCATION -> trailing note (no pipe, one-pipe school line) -> CERTIFICATIONS:
    // the note is not a "description" under the strict COMPANY_LINE regex
    // (only one pipe), so CERTIFICATIONS is not misread as sitting inside a job.
    assert.equal(
      checkResumeStructure(wrap(['EDUCATION', 'Bachelor of Science | Minor: Something', `Some University | 2010 ${EN} 2013`, 'Completed while employed full-time', 'CERTIFICATIONS', 'PMP (Expired 2017), Project Management Institute'])).result,
      'pass',
    );
  });

  test('A5: continuation lines must be indented with two or more literal ASCII spaces', () => {
    assert.equal(checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, '· Bullet text', '  continued with two spaces'])).result, 'pass');
    assert.equal(checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, '· Bullet text', '   continued with three spaces'])).result, 'pass');
    const oneSpace = checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, '· Bullet text', ' continued with one space']));
    assert.equal(oneSpace.result, 'fail');
    assert.match(String(oneSpace.detail), /two or more ASCII spaces/);
    const tabLed = checkResumeStructure(wrap(['Role', `Acme | City, ST | 2020 ${EN} 2021`, '· Bullet text', '\tcontinued with a tab']));
    assert.equal(tabLed.result, 'fail');
    assert.match(String(tabLed.detail), /two or more ASCII spaces/);
  });

  test('PMP wording: Lapsed or a variant fails; exact string passes; N/A when absent', () => {
    const lapsed = fixture('pmp1.md', clean().replace('PMP (Expired 2017), Project Management Institute', 'PMP (Lapsed 2017), Project Management Institute'));
    assert.equal(failing(preflight({ kind: 'resume', source: lapsed, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style }).checks, 'pmp_wording').result, 'fail');
    const variant = fixture('pmp2.md', clean().replace('PMP (Expired 2017), Project Management Institute', 'PMP, Project Management Institute (expired)'));
    assert.equal(failing(preflight({ kind: 'resume', source: variant, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style }).checks, 'pmp_wording').result, 'fail');
    const none = fixture('pmp3.md', 'Hello\nno cert here\n');
    assert.equal(failing(preflight({ kind: 'cheatsheet', source: none }, { root, style }).checks, 'pmp_wording').result, 'not-applicable');
  });

  describe('resume claim checks', () => {
    const BULLET_SRC = '· Completed a formal agentic automation study identifying projected paths to a 50%\n  reduction in companywide labor hours; equipped the field sales team to\n  analyze their own performance data with AI tools.';
    /** @param {string} bullet @param {Record<string, unknown>} [extra] */
    const run = (bullet, extra = {}) => {
      const src = fixture(`claim-${Math.random().toString(36).slice(2)}.md`, clean().replace(BULLET_SRC, bullet));
      return preflight({ kind: 'resume', source: src, outName: 'N', allowMissing: ['Northwind Advisory'], ...extra }, { root, style }).checks;
    };
    const proj = (checks) => failing(checks, 'projection_without_scenario_ask').result;

    test('baseline: the replaced bullet exists in the fixture', () => {
      assert.ok(clean().includes(BULLET_SRC));
    });

    for (const [label, bullet] of [
      ['50 percent', '· Ran a study showing a 50 percent cut in labor hours.'],
      ['halved labor hours', '· Study of how automation halved labor hours.'],
      ['labour spelling', '· Study projecting a 50% cut in labour hours.'],
      ['man-hours', '· Study projecting a 50% cut in man-hours.'],
      ['split across a continuation line', '· Completed a study identifying a 50%\n  reduction in companywide labor hours.'],
    ]) {
      test(`projection fails without a scenario ask: ${label}`, () => {
        assert.equal(proj(run(bullet)), 'fail');
      });
    }

    test('projection allowed only when labeled projected and with no savings or dollars', () => {
      assert.equal(proj(run('· A study with a projected 50% cut in labor hours.', { allowProjection: true })), 'pass');
      assert.equal(proj(run('· A study with a 50% cut in labor hours.', { allowProjection: true })), 'fail');
      assert.equal(proj(run('· Projected 50% cut in labor hours; saved $1M.', { allowProjection: true })), 'fail');
      assert.equal(proj(run('· Projected 50% cut in labor hours; delivered earlier.', { allowProjection: true })), 'fail');
    });

    test('a 50% figure without labor hours, or hours without a figure, passes', () => {
      assert.equal(proj(run('· Grew revenue 50% year over year.')), 'pass');
      assert.equal(proj(run('· Tracked labor hours weekly.')), 'pass');
    });

    test('PMP fails unless the posting asks; exact wording still enforced when allowed', () => {
      const base = (extra = {}) => preflight({ kind: 'resume', source: 'fx/clean.md', outName: 'N', allowMissing: ['Northwind Advisory'], allowProjection: true, ...extra }, { root, style }).checks;
      assert.equal(failing(base(), 'pmp_not_requested').result, 'fail');
      assert.equal(failing(base({ allowPmp: true }), 'pmp_not_requested').result, 'pass');
      const lapsed = fixture('pmp-allowed-bad.md', clean().replace('PMP (Expired 2017), Project Management Institute', 'PMP (Lapsed 2017), Project Management Institute'));
      const checks = preflight({ kind: 'resume', source: lapsed, outName: 'N', allowMissing: ['Northwind Advisory'], allowProjection: true, allowPmp: true }, { root, style }).checks;
      assert.equal(failing(checks, 'pmp_wording').result, 'fail');
      const spelled = fixture('pmp-spelled.md', clean().replace('PMP (Expired 2017), Project Management Institute', 'Project Management Professional'));
      assert.equal(failing(preflight({ kind: 'resume', source: spelled, outName: 'N', allowMissing: ['Northwind Advisory'], allowProjection: true }, { root, style }).checks, 'pmp_not_requested').result, 'fail');
    });

    test('Monat: SAP with $10M or $20M in one body bullet fails, even split across a continuation line', () => {
      const sap = (checks) => failing(checks, 'sap_budget_conflation').result;
      assert.equal(sap(run('· Governed the SAP S/4HANA upgrade within a $10M budget.')), 'fail');
      assert.equal(sap(run('· Governed the SAP upgrade and\n  a $20 million IT budget.')), 'fail');
      assert.equal(sap(run('· Governed the SAP S/4HANA upgrade.')), 'pass');
    });

    test('competencies line holding $20M+ and SAP S/4HANA passes; clean resume passes both', () => {
      const withSap = fixture('sap-comp.md', clean().replace('($20M+) ·', '($20M+) · SAP S/4HANA ·'));
      const checks = preflight({ kind: 'resume', source: withSap, outName: 'N', allowMissing: ['Northwind Advisory'], allowProjection: true, allowPmp: true }, { root, style }).checks;
      assert.equal(failing(checks, 'sap_budget_conflation').result, 'pass');
    });

    test('handler derives allow flags from the listing description, never from caller args', async () => {
      /** @type {any[]} */
      const seen = [];
      const mk = (description) => ({
        withClient: async (fn) => fn({ query: async () => ({ rows: description === undefined ? [] : [{ description }] }) }),
        renderDocFn: async (req) => { seen.push(req); return { ok: false, code: 'X', checks: [] }; },
      });
      await renderDocTool.handler({ kind: 'resume', source: 'fx/clean.md', listingId: 5, checkOnly: true, force: false, reuse_existing: false, allowPmp: true, allowProjection: true }, /** @type {any} */ (mk('We need PMP and Scenario Modeling')));
      await renderDocTool.handler({ kind: 'resume', source: 'fx/clean.md', listingId: 5, checkOnly: true, force: false, reuse_existing: false, allowPmp: true, allowProjection: true }, /** @type {any} */ (mk('plain posting')));
      await renderDocTool.handler({ kind: 'resume', source: 'fx/clean.md', checkOnly: true, force: false, reuse_existing: false }, /** @type {any} */ (mk('PMP scenario modeling')));
      assert.deepEqual([seen[0].allowPmp, seen[0].allowProjection], [true, true]);
      assert.deepEqual([seen[1].allowPmp, seen[1].allowProjection], [false, false]);
      assert.deepEqual([seen[2].allowPmp, seen[2].allowProjection], [false, false]);
    });

    test('non-resume kinds are not-applicable', () => {
      const cs = fixture('cs-claims.md', 'PMP and a 50% cut in labor hours\n');
      const checks = preflight({ kind: 'cheatsheet', source: cs }, { root, style }).checks;
      for (const n of ['projection_without_scenario_ask', 'pmp_not_requested', 'sap_budget_conflation']) assert.equal(failing(checks, n).result, 'not-applicable');
    });
  });

  test('Jenkon title: comma form fails; PMO form fails; correct passes', () => {
    const comma = fixture('jk1.md', clean().replace('Director of Program Management\nJenkon', 'Director, Program Management Office\nJenkon'));
    const c = failing(preflight({ kind: 'resume', source: comma, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style }).checks, 'jenkon_title');
    assert.equal(c.result, 'fail');
    const pmo = fixture('jk2.md', clean().replace('Director of Program Management\nJenkon', 'Director of PMO\nJenkon'));
    assert.equal(failing(preflight({ kind: 'resume', source: pmo, outName: 'N', allowMissing: ['Northwind Advisory'] }, { root, style }).checks, 'jenkon_title').result, 'fail');
  });

  test('output naming: outName required for outward kinds; datestamps refused; cheatsheet may default', () => {
    assert.equal(checkOutputName('resume', undefined, '20260302-default-cto').result, 'fail');
    assert.equal(checkOutputName('resume', '20260302-default-cto', 'x').result, 'fail');
    assert.equal(checkOutputName('cover_letter', 'Jordan Reyes - 2026-08-24', 'x').result, 'fail');
    assert.equal(checkOutputName('resume', 'Jordan Reyes - CTO.docx', 'x').result, 'fail');
    assert.equal(checkOutputName('resume', 'bad/name', 'x').result, 'fail');
    assert.equal(checkOutputName('resume', 'Jordan Reyes - CTO', 'x').result, 'pass');
    assert.equal(checkOutputName('cheatsheet', undefined, '20260303-baker-tilly-cheatsheet').result, 'pass');
    assert.equal(checkOutputName('cheatsheet', 'Baker Tilly cheat sheet', 'x').result, 'pass');
  });

  test('non-resume kinds skip structure and role inclusion (not-applicable), still run lexical checks', () => {
    const src = fixture('cl.md', `Jordan Reyes\nHouston\n\nAugust 2026\n\nDear team,\n\nI leveraged nothing ${EM} really.\n\nJordan`);
    const r = preflight({ kind: 'cover_letter', source: src, outName: 'Jordan Reyes - Cover Letter' }, { root, style });
    assert.equal(failing(r.checks, 'resume_structure').result, 'not-applicable');
    assert.equal(failing(r.checks, 'role_inclusion').result, 'not-applicable');
    assert.equal(failing(r.checks, 'em_dash').result, 'fail');
    assert.equal(failing(r.checks, 'buzzwords').result, 'fail');
  });

  test('source path is validated: absolute, escaping, wrong extension, missing', () => {
    assert.throws(() => resolveSource('C:/x.md', 'resume', root), /repo-relative/);
    assert.throws(() => resolveSource('../x.md', 'resume', root), /inside the repo/);
    assert.throws(() => resolveSource('fx/clean.txt', 'resume', root), /must be one of/);
    assert.throws(() => resolveSource('fx/nope.md', 'resume', root), /not found/);
    assert.throws(() => resolveSource('fx/clean.md', 'poster', root), /kind must be/);
  });
});

describe('render_doc rendering', () => {
  test('checkOnly returns checks without touching the converter', async () => {
    let called = 0;
    const r = await renderDoc({ kind: 'resume', source: 'fx/clean.md', outName: 'Jordan Reyes - CTO', checkOnly: true, allowPmp: true, allowProjection: true, allowMissing: ['Northwind Advisory'] }, { root, style, execFile: /** @type {any} */ (async () => { called++; }) });
    assert.equal(r.ok, true);
    assert.equal(called, 0);
    assert.equal(r.output_path, undefined);
  });

  test('preflight failure blocks rendering', async () => {
    let called = 0;
    const r = await renderDoc({ kind: 'resume', source: 'fx/clean.md', outName: 'Jordan Reyes - CTO' }, { root, style, execFile: /** @type {any} */ (async () => { called++; }) });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'PREFLIGHT_FAILED');
    assert.equal(called, 0);
  });

  test('render calls the converter with file-path args only and reports bytes and output_path', async () => {
    /** @type {any[]} */
    const calls = [];
    const exec = async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      calls.push({ cmd, args });
      fs.writeFileSync(args[2], Buffer.alloc(1234));
      return { stdout: '', stderr: '' };
    };
    const r = await renderDoc({ kind: 'resume', source: 'fx/clean.md', outName: 'Jordan Reyes - CTO', allowPmp: true, allowProjection: true, allowMissing: ['Northwind Advisory'] }, { root, style, execFile: /** @type {any} */ (exec) });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.bytes, 1234);
    assert.equal(r.output_path, path.join('output', 'resumes', 'Jordan Reyes - CTO.docx'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'python');
    assert.equal(calls[0].args.length, 3);
    assert.ok(calls[0].args[0].endsWith('md_to_docx.py'));
    assert.ok(path.isAbsolute(calls[0].args[1]) && path.isAbsolute(calls[0].args[2]));
    // Second render without force refuses to overwrite.
    const again = await renderDoc({ kind: 'resume', source: 'fx/clean.md', outName: 'Jordan Reyes - CTO', allowPmp: true, allowProjection: true, allowMissing: ['Northwind Advisory'] }, { root, style, execFile: /** @type {any} */ (exec) });
    assert.equal(again.code, 'EXISTS');
    const forced = await renderDoc({ kind: 'resume', source: 'fx/clean.md', outName: 'Jordan Reyes - CTO', allowPmp: true, allowProjection: true, allowMissing: ['Northwind Advisory'], force: true }, { root, style, execFile: /** @type {any} */ (exec) });
    assert.equal(forced.ok, true);
  });

  test('LOCKED: Word owner file beside the target blocks regeneration', async () => {
    const outDir = path.join(root, 'output', 'coverletters');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'Jordan Reyes - Cover.docx'), 'x');
    fs.writeFileSync(path.join(outDir, '~$rdan Reyes - Cover.docx'), 'lock');
    const src = fixture('cl-ok.txt', 'Jordan Reyes\nHouston\n\nAugust 2026\n\nDear team,\n\nHello.\n\nJordan');
    let called = 0;
    const r = await renderDoc({ kind: 'cover_letter', source: src, outName: 'Jordan Reyes - Cover', force: true }, { root, style, execFile: /** @type {any} */ (async () => { called++; }) });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'LOCKED');
    assert.equal(called, 0);
    assert.equal(detectLocked(path.join(outDir, 'nothing.docx')).locked, false);
  });

  test('LOCKED: a file that cannot be opened read-write is detected on Windows', async () => {
    const outDir = path.join(root, 'output', 'cheatsheets');
    fs.mkdirSync(outDir, { recursive: true });
    const target = path.join(outDir, 'held.docx');
    fs.writeFileSync(target, 'x');
    if (process.platform !== 'win32') return;
    // No child process (a spawned PowerShell trips Windows Defender): the read-only attribute makes the
    // r+ open fail with EPERM, the same branch detectLocked takes for a Word share lock.
    fs.chmodSync(target, 0o444);
    try {
      const d = detectLocked(target);
      assert.equal(d.locked, true, d.reason);
    } finally {
      fs.chmodSync(target, 0o666);
    }
  });

  test('converter failure surfaces as RENDER_FAILED with stderr tail', async () => {
    const exec = async () => {
      const e = /** @type {any} */ (new Error('exit 1'));
      e.stderr = 'Traceback: boom';
      throw e;
    };
    const src = fixture('cs.md', '# Cheat sheet\n\nPlain content.\n');
    const r = await renderDoc({ kind: 'cheatsheet', source: src, outName: 'Sheet' }, { root, style, execFile: /** @type {any} */ (exec) });
    assert.equal(r.code, 'RENDER_FAILED');
    assert.match(String(r.message), /boom/);
  });
});

describe('renderToPath: renders to an explicit target, bypassing the outName-derived path', () => {
  test('renders to the given absolute target and reports it as output_path', async () => {
    const outDir = path.join(root, 'output', 'resumes');
    fs.mkdirSync(outDir, { recursive: true });
    const target = path.join(outDir, 'Jordan Reyes - CTO - Acme.docx');
    const exec = async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      fs.writeFileSync(args[2], Buffer.alloc(42));
      return { stdout: '', stderr: '' };
    };
    const r = await renderToPath({ kind: 'resume', source: 'fx/clean.md', outName: 'Jordan Reyes - CTO', allowPmp: true, allowProjection: true, allowMissing: ['Northwind Advisory'] }, target, { root, style, execFile: /** @type {any} */ (exec) });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.bytes, 42);
    assert.equal(r.output_path, path.relative(root, target));
    assert.ok(fs.existsSync(target));
  });

  test('preflight failure still blocks rendering, exactly like renderDoc', async () => {
    let called = 0;
    const target = path.join(root, 'output', 'resumes', 'Whatever - Acme.docx');
    const r = await renderToPath({ kind: 'resume', source: 'fx/clean.md', outName: 'Jordan Reyes - CTO' }, target, { root, style, execFile: /** @type {any} */ (async () => { called++; }) });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'PREFLIGHT_FAILED');
    assert.equal(called, 0);
  });

  test('refuses to overwrite an existing target without force, like renderDoc', async () => {
    const target = path.join(root, 'output', 'resumes', 'Jordan Reyes - CTO - Existing.docx');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'already here');
    const r = await renderToPath({ kind: 'resume', source: 'fx/clean.md', outName: 'Jordan Reyes - CTO', allowPmp: true, allowProjection: true, allowMissing: ['Northwind Advisory'] }, target, { root, style, execFile: /** @type {any} */ (async () => {}) });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'EXISTS');
  });
});

describe('sanitizeCompanyForFilename (render_doc sibling-naming rule)', () => {
  test('letters, digits, spaces, and hyphens survive unchanged (aside from whitespace collapse and trim)', () => {
    assert.equal(sanitizeCompanyForFilename('Acme Robotics'), 'Acme Robotics');
    assert.equal(sanitizeCompanyForFilename('  Acme   Robotics  '), 'Acme Robotics');
    assert.equal(sanitizeCompanyForFilename('Baker-Tilly'), 'Baker-Tilly');
    assert.equal(sanitizeCompanyForFilename('Acme 123'), 'Acme 123');
  });

  test('slashes, colons, and quotes are folded to spaces, not left in the filename', () => {
    assert.equal(sanitizeCompanyForFilename('Acme/Beta'), 'Acme Beta');
    assert.equal(sanitizeCompanyForFilename('Acme: A Robotics Co'), 'Acme A Robotics Co');
    assert.equal(sanitizeCompanyForFilename('O\'Brien & Co "Group"'), 'O Brien Co Group');
    assert.equal(sanitizeCompanyForFilename('Weird<>|?*Name'), 'Weird Name');
  });

  test('unicode letters are preserved (any script counts as a letter)', () => {
    assert.equal(sanitizeCompanyForFilename('Ünïcode Cömpany'), 'Ünïcode Cömpany');
    assert.equal(sanitizeCompanyForFilename('株式会社Acme'), '株式会社Acme');
  });

  test('very long company names are capped at 40 characters and re-trimmed', () => {
    const long = 'A'.repeat(60);
    const r = sanitizeCompanyForFilename(long);
    assert.equal(r.length, 40);
    assert.equal(r, 'A'.repeat(40));
    // A truncation that lands mid-word still trims any trailing space cleanly.
    const words = 'Word '.repeat(20); // 100 chars, truncates inside a trailing "Word"
    const r2 = sanitizeCompanyForFilename(words);
    assert.ok(r2.length <= 40);
    assert.equal(r2, r2.trim());
  });

  test('a name that sanitizes to nothing (all punctuation, or all hyphens) returns null, not an empty or bare-hyphen string', () => {
    assert.equal(sanitizeCompanyForFilename('---'), null);
    assert.equal(sanitizeCompanyForFilename('***'), null);
    assert.equal(sanitizeCompanyForFilename('   '), null);
    assert.equal(sanitizeCompanyForFilename(''), null);
  });

  test('null, undefined, and non-string company values all fall back to null (caller uses the listingId-only name)', () => {
    assert.equal(sanitizeCompanyForFilename(null), null);
    assert.equal(sanitizeCompanyForFilename(undefined), null);
    assert.equal(sanitizeCompanyForFilename(42), null);
    assert.equal(sanitizeCompanyForFilename({}), null);
  });
});

describe('render_doc tool: reuse_existing schema rules (submit-on-resume spec section 2)', () => {
  test('reuse_existing and force together are rejected with VALIDATION before renderDoc ever runs, no DB touched', async () => {
    const deps = { withClient: async () => { throw new Error('withClient must never be called'); } };
    await assert.rejects(
      () => renderDocTool.handler({ kind: 'resume', source: 'fx/clean.md', reuse_existing: true, force: true }, /** @type {any} */ (deps)),
      (/** @type {any} */ err) => err.code === 'VALIDATION' && /mutually exclusive/.test(err.message),
    );
  });

  test('reuse_existing without listingId never touches the DB and returns the raw EXISTS result unmodified', async () => {
    let withClientCalled = false;
    const existsResult = { ok: false, code: 'EXISTS', checks: [], output_path: 'output\\resumes\\X.docx', hint: 'target exists' };
    const deps = {
      withClient: async (fn) => { withClientCalled = true; return fn({}); },
      renderDocFn: async () => existsResult,
    };
    const r = await renderDocTool.handler(
      { kind: 'resume', source: 'fx/clean.md', reuse_existing: true },
      /** @type {any} */ (deps),
    );
    // reuse_existing is set, but listingId is absent -- the reuse branch's own guard
    // (`a.listingId !== undefined`) must never fire, so this falls through to the plain "return the raw
    // renderDoc result" path, exactly as if reuse_existing had never been passed.
    assert.equal(withClientCalled, false);
    assert.deepEqual(r, existsResult);
  });

  test('reuse_existing with listingId on an EXISTS result calls reuseExistingDocument via withClient', async () => {
    const existsResult = { ok: false, code: 'EXISTS', checks: [], output_path: 'output\\resumes\\X.docx', hint: 'target exists' };
    let withClientCalled = false;
    const deps = {
      withClient: async (fn) => { withClientCalled = true; return fn({}); },
      renderDocFn: async () => existsResult,
    };
    // reuseExistingDocument itself is not stubbed here (it is exercised directly, against a real DB and
    // real files, in test/render-doc-link.test.js) -- this test only proves the tool handler reaches
    // withClient with the EXISTS output_path when reuse_existing+listingId are both present. It is
    // expected to reject (no real file behind this fake client), which is enough to prove the branch fired.
    await assert.rejects(() => renderDocTool.handler(
      { kind: 'resume', source: 'fx/clean.md', reuse_existing: true, listingId: 42 },
      /** @type {any} */ (deps),
    ));
    assert.equal(withClientCalled, true);
  });
});
