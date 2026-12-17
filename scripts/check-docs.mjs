#!/usr/bin/env node
// Checks relative markdown links in README.md and docs/**, and that every site from the requirements
// appears in the source catalog. With --extract <dir>, writes each ```mermaid block to <dir>/<n>.mmd.
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { ROOT } from './lib/wf.mjs';

const files = [join(ROOT, 'README.md'), ...readdirSync(join(ROOT, 'docs', 'architecture')).filter((f) => f.endsWith('.md')).map((f) => join(ROOT, 'docs', 'architecture', f))];
const errors = [];
const extractIdx = process.argv.indexOf('--extract');
const outDir = extractIdx > 0 ? process.argv[extractIdx + 1] : null;
if (outDir) mkdirSync(outDir, { recursive: true });
let n = 0;

for (const f of files) {
  const md = readFileSync(f, 'utf8');
  for (const m of md.matchAll(/\]\((?!https?:|mailto:|#)([^)\s]+)\)/g)) {
    const target = resolve(dirname(f), m[1].split('#')[0]);
    if (!existsSync(target)) errors.push(`${f.replace(ROOT + '/', '')}: broken link ${m[1]}`);
  }
  if (outDir) {
    for (const m of md.matchAll(/```mermaid\n([\s\S]*?)```/g)) writeFileSync(join(outDir, `${String(++n).padStart(2, '0')}.mmd`), m[1]);
  }
}

const SITES = ['Upwork', 'Freelancer.com', 'Fiverr', 'Guru', 'PeoplePerHour', 'Contra', 'Toptal', 'Truelancer', 'Flexing It', 'Topcoder', '99designs',
  'Workana', 'Malt', 'Twine', 'Bark', 'Himalayas', 'Jobicy', 'Remote OK', 'Remotive', 'We Work Remotely', 'LinkedIn', 'Indeed', 'Naukri', 'Foundit',
  'Glassdoor', 'Wellfound', 'Internshala', 'Cutshort', 'Instahyre', 'Hirist', 'iimjobs', 'Shine', 'TimesJobs', 'FlexJobs', 'Dice', 'ZipRecruiter',
  'Greenhouse', 'Lever', 'Ashby', 'Workable', 'Gmail', 'Microsoft 365', 'IMAP'];
const catalog = readFileSync(join(ROOT, 'docs', 'architecture', '02-source-catalog.md'), 'utf8');
for (const s of SITES) if (!catalog.includes(s)) errors.push(`02-source-catalog.md: missing ${s}`);

if (errors.length) {
  console.error(errors.map((e) => `✗ ${e}`).join('\n'));
  process.exit(1);
}
console.log(`✓ ${files.length} docs: links ok, ${SITES.length} sources covered${outDir ? `, ${n} mermaid blocks extracted` : ''}`);
