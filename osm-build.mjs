// Extrait France d'OpenStreetMap → fichiers par département pour L'onde de choc (contacts publics des petites entreprises).
// Lancé chaque semaine sur le VPS (voir installer-osm.sh). Lit sur l'entrée standard la sortie OPL d'osmium
// (déjà filtrée : commerces, artisans, bureaux, santé, quelques services) et écrit /var/lib/orcajob-osm/<dept>.json
// au même format que l'ancien service Overpass ({ elements: [{ type, id, tags }] }), pour que le serveur Orcajob
// le lise sans changement. Données ODbL, « © les contributeurs d'OpenStreetMap ». Aucune donnée de candidat.
//
// Version 2 (24/11) : la v1 a été arrêtée faute de mémoire (serveur de 1,8 Go). Désormais :
//  - lecture par morceaux, ligne par ligne, sans file d'attente (la mémoire reste petite et constante) ;
//  - chaque établissement gardé est écrit tout de suite dans un fichier provisoire de son département ;
//  - à la fin seulement, chaque département est assemblé, un par un.
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';

const TYPES = { n: 'node', w: 'way', r: 'relation' };
const AMENITIES = new Set('pharmacy restaurant cafe bar fast_food dentist doctors veterinary clinic kindergarten childcare driving_school car_wash fuel'.split(' '));

/** Décode les étiquettes OPL : « k=v,k2=v2 », caractères spéciaux en %xx%. */
const dec = (s) => s.replace(/%([0-9a-f]+)%/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
export function oplTags(field) {
  const t = {};
  if (!field) return t;
  for (const kv of field.split(',')) { const i = kv.indexOf('='); if (i > 0) t[dec(kv.slice(0, i))] = dec(kv.slice(i + 1)); }
  return t;
}

/** Département à partir du code postal (Corse 2A/2B, outre-mer sur 3 chiffres). */
export function deptOfPostcode(pc) {
  const m = String(pc ?? '').trim().match(/^(\d{5})$/);
  if (!m) return null;
  const p = m[1];
  if (p.startsWith('97')) return p.slice(0, 3);
  if (p.startsWith('20')) return Number(p) < 20200 ? '2A' : '2B';
  return p.slice(0, 2) === '00' ? null : p.slice(0, 2);
}

export function keep(t) {
  if (!t.name) return false;
  if (!(t.shop || t.craft || t.office || t.healthcare || AMENITIES.has(t.amenity))) return false;
  return Boolean(t.email || t['contact:email'] || t.website || t['contact:website'] || t.url);
}

const KEEP_TAGS = ['name', 'shop', 'craft', 'office', 'healthcare', 'amenity', 'email', 'contact:email', 'website', 'contact:website', 'url',
  'phone', 'contact:phone', 'addr:postcode', 'addr:city', 'ref:FR:SIRET'];

/** Une ligne OPL → { dept, element } ou null. Seul le champ des étiquettes (« T… ») est lu. */
export function parseLine(line) {
  const type = TYPES[line[0]];
  if (!type) return null;
  const sp = line.indexOf(' ');
  const id = Number(line.slice(1, sp < 0 ? undefined : sp));
  const tPos = line.indexOf(' T');
  if (tPos < 0) return null;
  const end = line.indexOf(' ', tPos + 2);
  const tags = oplTags(line.slice(tPos + 2, end < 0 ? undefined : end));
  if (!keep(tags)) return null;
  const dept = deptOfPostcode(tags['addr:postcode']);
  if (!dept) return { dept: null };
  const small = {};
  for (const k of KEEP_TAGS) if (tags[k]) small[k] = tags[k];
  return { dept, element: { type, id, tags: small } };
}

async function main(out) {
  const tmp = `${out}/.lignes`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const pending = new Map(); // petits tampons par département, vidés régulièrement sur le disque
  let buffered = 0, seen = 0, kept = 0, noPostcode = 0;
  const flush = () => {
    for (const [dept, lines] of pending) if (lines.length) appendFileSync(`${tmp}/${dept}.ndjson`, lines.join('\n') + '\n');
    pending.clear(); buffered = 0;
  };
  let rest = '';
  const onLine = (line) => {
    seen++;
    const r = parseLine(line);
    if (!r) return;
    if (!r.dept) { noPostcode++; return; }
    if (!pending.has(r.dept)) pending.set(r.dept, []);
    pending.get(r.dept).push(JSON.stringify(r.element));
    kept++;
    if (++buffered >= 2000) flush();
  };
  // Lecture par morceaux : chaque morceau est traité entièrement avant de lire le suivant (pas d'accumulation).
  for await (const chunk of process.stdin) {
    const text = rest + chunk.toString('utf8');
    const lines = text.split('\n');
    rest = lines.pop() ?? '';
    // Une ligne géante (grande relation) n'est jamais gardée en entier au-delà de 1 Mo : elle ne nous intéresse pas.
    if (rest.length > 1_000_000) rest = '';
    for (const l of lines) if (l) onLine(l);
  }
  if (rest) onLine(rest);
  flush();
  // Assemblage, un département à la fois.
  const stamp = new Date().toISOString();
  let depts = 0;
  for (const f of readdirSync(tmp).filter((x) => x.endsWith('.ndjson'))) {
    const dept = f.replace('.ndjson', '');
    const elements = readFileSync(`${tmp}/${f}`, 'utf8').split('\n').filter(Boolean).join(',');
    const file = `${out}/${dept}.json`;
    writeFileSync(`${file}.tmp`, `{"generated":"${stamp}","source":"OpenStreetMap (ODbL)","elements":[${elements}]}`);
    renameSync(`${file}.tmp`, file);
    depts++;
  }
  rmSync(tmp, { recursive: true, force: true });
  writeFileSync(`${out}/_bilan.json`, JSON.stringify({ generated: stamp, lignes: seen, gardes: kept, sansCodePostal: noPostcode, departements: depts }));
  console.log(`OSM : ${kept} établissements gardés dans ${depts} départements (${noPostcode} sans code postal écartés, ${seen} lignes lues).`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv[2] ?? '/var/lib/orcajob-osm').catch((e) => { console.error(e); process.exit(1); });
}
