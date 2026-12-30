import type { Ref } from './gitService';
import type * as vscode from 'vscode';
import { isRecord } from './validation';

// A v2 SHA-1 pack index uses at least 28 bytes per object. Estimate size
// from filesystem metadata so the first page never waits for a history walk.
export function largePackedHistory(indexBytes: number) {
  return indexBytes >= 28 * 100000;
}

const columns = ['graph', 'repo', 'subject', 'author', 'date', 'hash'];
export function graphColumns(value: unknown, unified = false) {
  const valid = Array.isArray(value) ? [...new Set(value.filter((key): key is string => columns.includes(key)))] : [];
  return valid.length ? valid : columns.filter(key => key !== 'hash' && (unified || key !== 'repo'));
}

export function presentationSettings(vs: typeof vscode, uri: vscode.Uri, unified: boolean) {
  function read() {
    const config = vs.workspace.getConfiguration('ideaGitGraph', uri);
    const setting = config.inspect?.<string[]>('graph.columns');
    const custom = setting?.workspaceFolderValue ?? setting?.workspaceValue ?? setting?.globalValue;
    return {
      columns: graphColumns(custom, unified),
      showAvatars: config.get('graph.showAvatars', false),
      showTimeline: config.get('graph.showTimeline', false),
      collapseLongEdges: config.get('graph.collapseLongEdges', true),
      highlightOwnCommits: config.get('graph.highlightOwnCommits', true),
      dimMergeCommits: config.get('graph.dimMergeCommits', true)
    };
  }
  function update(raw: unknown) {
    if (!isRecord(raw)) return false;
    const key = raw.type === 'setColumns' ? 'columns' : raw.type === 'setCollapseLongEdges' ? 'collapseLongEdges'
      : raw.type === 'setGraphOption' && typeof raw.key === 'string' &&
        ['showTimeline', 'showAvatars', 'highlightOwnCommits', 'dimMergeCommits'].includes(raw.key) ? raw.key : undefined;
    if (!key) return false;
    const value = key === 'columns' ? graphColumns(raw.columns, unified) : key === 'collapseLongEdges' ? raw.collapseLongEdges : raw.value;
    if (key !== 'columns' && typeof value !== 'boolean') return false;
    const config = vs.workspace.getConfiguration('ideaGitGraph', uri);
    const setting = config.inspect('graph.' + key);
    const target = setting?.workspaceFolderValue !== undefined ? vs.ConfigurationTarget.WorkspaceFolder
      : setting?.workspaceValue !== undefined ? vs.ConfigurationTarget.Workspace : vs.ConfigurationTarget.Global;
    return config.update('graph.' + key, value, target);
  }
  return { read, update };
}

// Reverse topological order classifies parents before their children.
export function branchClassifier(refs: Ref[], email: string, name: string) {
  const tips = new Map<string, string[]>();
  for (const ref of refs) {
    if (!/^refs\/(heads|remotes)\//.test(ref.name)) continue;
    const names = tips.get(ref.hash) ?? [];
    names.push(ref.name);
    tips.set(ref.hash, names);
  }
  const matches = new Set<string>();
  const branches: string[] = [];
  let tail = '';
  return {
    branches,
    consume(chunk: string) {
      const lines = (tail + chunk).split('\n');
      tail = lines.pop()!;
      for (const line of lines) {
        const [hash, parents, authorEmail, authorName] = line.split('\0');
        if ((email && email === authorEmail) || (name && name === authorName) ||
            parents?.split(' ').some(parent => matches.has(parent))) {
          matches.add(hash);
          const names = tips.get(hash);
          if (names) for (const name of names) branches.push(name);
        }
        tips.delete(hash);
        if (!tips.size) return true;
      }
      return false;
    }
  };
}
