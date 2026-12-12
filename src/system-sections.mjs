import { createHash } from 'node:crypto';

// Match only the single-text, line-delimited layout observed in Antigravity.
// Gaps, role, tags and order are part of the layout. Never elide a change
// outside a recognized section or reinterpret additional host metadata.
const known = new Set(['identity','terminal_sandbox','artifacts','conversation_transcript',
  'guidelines','communication_style','slash_commands','messaging','subagents','skills',
  'featured_plugins','user_rules','user_information']);
const digest = text => createHash('sha256').update(text).digest('hex');
const objectWith = (v, keys) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));

function parse(value) {
  if (!objectWith(value,['role','parts']) || !['user','system'].includes(value.role)
    || !Array.isArray(value.parts) || value.parts.length !== 1 || !objectWith(value.parts[0],['text'])) return null;
  const text = value.parts[0].text;
  if (typeof text !== 'string' || !text.isWellFormed()) return null;
  const marker = /^<(\/?)([A-Za-z][\w.-]*)>(?=\r?$)/gm;
  const blocks = new Map(), layout = [value.role];
  let offset = 0, open;
  for (const match of text.matchAll(marker)) {
    const [,close,name] = match;
    if (!known.has(name)) return null;
    if (!close) {
      const gap = text.slice(offset,match.index);
      if (open || blocks.has(name) || !/^\s*$/.test(gap)) return null;
      layout.push(gap,name);
      open = match;
    } else {
      if (!open || open[2] !== name) return null;
      offset = match.index + match[0].length;
      blocks.set(name,text.slice(open.index,offset));
      open = null;
    }
  }
  const tail = text.slice(offset);
  if (open || !blocks.size || !/^\s*$/.test(tail)) return null;
  layout.push(tail);
  return { layout: digest(JSON.stringify(layout)), blocks };
}

export function sectionIndex(value) {
  const parsed = parse(value);
  if (!parsed) return null;
  return { layout:parsed.layout, hashes:new Map(Array.from(parsed.blocks, ([name,text])=>[name,digest(text)])) };
}

export function sectionDelta(previous,value) {
  if (!previous) return null;
  const parsed = parse(value);
  if (!parsed || parsed.layout !== previous.layout) return null;
  const updates = {};
  for (const [name,text] of parsed.blocks) {
    if (previous.hashes.get(name) === digest(text)) continue;
    if (name === 'terminal_sandbox' || name === 'identity') return null;
    updates[name] = text;
  }
  return Object.keys(updates).length ? updates : null;
}
