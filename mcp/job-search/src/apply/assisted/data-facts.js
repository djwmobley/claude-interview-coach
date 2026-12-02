// @ts-check
/**
 * Assisted apply: the owner's own data files as read-only facts for derived answers. A HARD-CODED allow-list
 * (never a directory walk), each path resolved with realpath and rejected when it leaves the data directory or
 * sits under data/project-background/ (sensitive; never used for an application). Total: a missing,
 * unreadable or forbidden file contributes empty text and nothing here ever throws.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Files read by name, relative to the data directory. */
export const DATA_FACT_FILES = Object.freeze(['profile.md', 'project-index.md', 'companies.md', 'skills.md', 'certifications.md', 'education.md']);
/** The one directory read by glob (*.md, non-recursive). */
export const DATA_FACT_PROJECTS_DIR = 'projects';
const FORBIDDEN_DIR = 'project-background';

/**
 * @typedef {Object} DataFacts
 * @property {Record<string, string>} files file name -> text ('' when missing, unreadable or forbidden)
 * @property {string[]} employerCorpus project-index.md, companies.md and every projects/*.md text (the texts a
 *   "worked for X" absence check searches); only the non-empty ones
 */

/** @returns {DataFacts} */
function empty() {
  return { files: {}, employerCorpus: [] };
}

/**
 * @param {string} realRoot realpath of the data directory
 * @param {string} abs candidate file path
 * @returns {string} the file's text, '' when forbidden or unreadable
 */
function readAllowed(realRoot, abs) {
  try {
    const real = fs.realpathSync(abs);
    const rel = path.relative(realRoot, real);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
    if (rel.split(path.sep).some((seg) => seg.toLowerCase() === FORBIDDEN_DIR)) return '';
    if (!fs.statSync(real).isFile()) return '';
    return fs.readFileSync(real, 'utf8');
  } catch {
    return '';
  }
}

/**
 * @param {string} dataDir
 * @returns {DataFacts}
 */
export function loadDataFacts(dataDir) {
  const facts = empty();
  let realRoot;
  try {
    realRoot = fs.realpathSync(dataDir);
  } catch {
    return facts;
  }
  for (const name of DATA_FACT_FILES) facts.files[name] = readAllowed(realRoot, path.join(realRoot, name));
  /** @type {string[]} */
  let projectFiles = [];
  try {
    projectFiles = fs.readdirSync(path.join(realRoot, DATA_FACT_PROJECTS_DIR)).filter((n) => n.toLowerCase().endsWith('.md')).sort();
  } catch {
    projectFiles = [];
  }
  const projectTexts = projectFiles.map((n) => readAllowed(realRoot, path.join(realRoot, DATA_FACT_PROJECTS_DIR, n)));
  facts.employerCorpus = [facts.files['project-index.md'], facts.files['companies.md'], ...projectTexts].filter((t) => typeof t === 'string' && t.length > 0);
  return facts;
}
