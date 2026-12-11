import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
export const pluginName = manifest.name;
export const displayName = manifest.displayName;
export const version = manifest.version;
