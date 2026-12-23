import type { FileChange, StatusEntry } from './gitService';

interface LocalFile extends FileChange { headBlob?: string; indexBlob?: string; }

export function parseStatus(output: string, includeBlobs = false): StatusEntry[] {
  const records = output.split('\0');
  const entries: StatusEntry[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const kind = record[0];
    if (kind === '?') {
      entries.push({ index: '?', workingTree: '?', path: record.slice(2) });
      continue;
    }
    if (kind !== '1' && kind !== '2' && kind !== 'u') continue;
    // Only the fixed metadata fields are space-delimited. Paths can contain any whitespace.
    const fields = record.split(' ');
    const path = fields.slice(kind === 'u' ? 10 : kind === '2' ? 9 : 8).join(' ');
    if (kind === 'u') {
      entries.push({ index: 'U', workingTree: 'U', path });
      continue;
    }
    const [index, workingTree] = fields[1].replace(/\./g, ' ');
    const entry: StatusEntry = { index, workingTree, path };
    if (includeBlobs) { entry.headBlob = fields[6]; entry.indexBlob = fields[7]; }
    if (kind === '2') entry.originalPath = records[++i];
    entries.push(entry);
  }
  return entries;
}

export function groupChanges(entries: StatusEntry[]) {
  const groups: Record<'conflicts' | 'staged' | 'changes' | 'untracked', LocalFile[]> = {
    conflicts: [], staged: [], changes: [], untracked: []
  };
  for (const { index, workingTree, path, originalPath, headBlob, indexBlob } of entries) {
    if (index === 'U') groups.conflicts.push({ status: 'U', path });
    else if (index === '?') groups.untracked.push({ status: '?', path });
    else {
      if (index !== ' ') groups.staged.push({ status: index, path, originalPath, headBlob, indexBlob });
      if (workingTree !== ' ') groups.changes.push({ status: workingTree, path, indexBlob,
        originalPath: workingTree === 'R' || workingTree === 'C' ? originalPath : undefined });
    }
  }
  return groups;
}
