// Run only under the verified DSH runtime. Its YAML dependency may reside in ASAR.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { validate } from './provider-patch.mjs';

try {
  const { parseDocument, isSeq, isMap, isAlias, visit } = createRequire(process.argv[2])('yaml');
  const doc = parseDocument(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(0)), { logLevel: 'silent' });
  if (doc.errors.length || !isSeq(doc.contents)) throw Error();
  const rows = doc.contents.items.filter(row => isMap(row) && row.get('id') === 'llm-pi-ai');
  if (rows.length !== 1) throw Error();
  const row = rows[0];
  const providers = row.getIn(['config', 'providers']);
  if (!isMap(providers) || row.has('disabled') || row.get('name') !== '@deepseek-ai/dsh-llm-pi-ai') throw Error();
  // No tags, interpolation, aliases, secret fields or unrelated plugin settings.
  visit(providers, (_, node) => {
    if (node?.tag || isAlias(node) || /^(apiKey|headers|token|password|secret)$/i.test(node?.key?.value)) throw Error();
  });
  const config = { providers: providers.toJS(doc, { maxAliasCount: 0 }) };
  const metadata = validate([{ id: row.get('id'), name: row.get('name'), config }]);
  process.stdout.write(JSON.stringify({ ...metadata, providers: JSON.stringify(config.providers) }));
} catch { process.exitCode = 1; }
