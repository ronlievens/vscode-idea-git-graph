import type * as vscode from 'vscode';
import { gitText } from '../gitProcess';
import { GitService, FileChange } from '../gitService';
import { isHash, isRecord, isRepositoryPath } from '../validation';
import { t } from '../l10n';

const stateKey = 'ideaGitGraph.reviewSessions';
const maxSessions = 12;
const maxAge = 30 * 24 * 60 * 60 * 1000;

export interface ReviewSessionData {
  id: string;
  repository: string;
  baseRef: string;
  headRef: string;
  base: string;
  head: string;
  mergeBase: string;
  files: FileChange[];
  viewed: string[];
  commitRange?: [string, string];
  updatedAt: number;
}

type WorkspaceState = Pick<vscode.Memento, 'get' | 'update'>;

function validFile(value: unknown): value is FileChange {
  return isRecord(value) && typeof value.status === 'string' &&
    typeof value.path === 'string' && isRepositoryPath(value.path) &&
    (value.originalPath === undefined || (typeof value.originalPath === 'string' && isRepositoryPath(value.originalPath)));
}

function validSession(value: unknown): value is ReviewSessionData {
  return isRecord(value) && typeof value.id === 'string' && typeof value.repository === 'string' &&
    typeof value.baseRef === 'string' && typeof value.headRef === 'string' &&
    isHash(value.base) && isHash(value.head) && isHash(value.mergeBase) &&
    Array.isArray(value.files) && value.files.every(validFile) &&
    Array.isArray(value.viewed) && value.viewed.every(path => typeof path === 'string' && isRepositoryPath(path)) &&
    Number.isFinite(value.updatedAt) &&
    (value.commitRange === undefined || (Array.isArray(value.commitRange) && value.commitRange.length === 2 &&
      value.commitRange.every(isHash)));
}

export class ReviewSession {
  readonly viewed: Set<string>;
  commitRange?: [string, string];

  private constructor(readonly data: ReviewSessionData, private readonly store: ReviewSessionStore) {
    this.viewed = new Set(data.viewed);
    this.commitRange = data.commitRange;
  }

  static async open(git: GitService, baseRef: string, headRef: string, store: ReviewSessionStore, signal?: AbortSignal) {
    const [base, head] = await Promise.all([git.revision(baseRef, signal), git.revision(headRef, signal)]);
    const mergeBase = await git.mergeBase(base, head, signal);
    const id = JSON.stringify([git.repository, mergeBase, head]);
    const previous = await store.get(id);
    const diff = previous?.commitRange
      ? await git.diff(previous.commitRange[1], previous.commitRange[0], { patch: false, signal })
      : await git.diff(head, mergeBase, { patch: false, signal });
    const data: ReviewSessionData = {
      id, repository: git.repository, baseRef, headRef, base, head, mergeBase,
      files: diff.files, viewed: previous?.viewed ?? [],
      ...(previous?.commitRange && { commitRange: previous.commitRange }),
      updatedAt: Date.now()
    };
    const session = new ReviewSession(data, store);
    await session.save();
    return session;
  }

  markViewed(path: string, viewed = true) {
    if (!this.data.files.some(file => file.path === path || file.originalPath === path))
      throw new Error(t('File is not part of this review.'));
    if (viewed) this.viewed.add(path);
    else this.viewed.delete(path);
    return this.save();
  }

  async setCommitRange(git: GitService, range?: [string, string]) {
    if (range && !range.every(isHash)) throw new Error(t('Invalid commit range'));
    let files: FileChange[];
    if (range) {
      const [from, to] = range;
      const [rangeBase, rangeHead, reviewBase] = await Promise.all([
        git.mergeBase(from, to), git.mergeBase(to, this.data.head), git.mergeBase(this.data.mergeBase, from)
      ]);
      if (rangeBase !== from || rangeHead !== to || reviewBase !== this.data.mergeBase)
        throw new Error(t('Commit range must be inside the active review.'));
      files = (await git.diff(to, from, { patch: false })).files;
    } else files = (await git.diff(this.data.head, this.data.mergeBase, { patch: false })).files;
    this.commitRange = range;
    this.data.files = files;
    return this.save();
  }

  async save() {
    this.data.viewed = [...this.viewed];
    this.data.commitRange = this.commitRange;
    this.data.updatedAt = Date.now();
    await this.store.put(this.data);
  }
}

export class ReviewSessionStore {
  constructor(private readonly state: WorkspaceState, private readonly now = () => Date.now()) {}

  private async sessions(): Promise<ReviewSessionData[]> {
    const values = this.state.get<unknown>(stateKey, []);
    const valid = Array.isArray(values) ? values.filter(validSession) : [];
    const active = valid.filter(session => this.now() - session.updatedAt <= maxAge)
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, maxSessions);
    if (!Array.isArray(values) || active.length !== values.length) await this.state.update(stateKey, active);
    return active;
  }

  async get(id: string) {
    return (await this.sessions()).find(session => session.id === id);
  }

  async list() {
    return this.sessions();
  }

  async put(session: ReviewSessionData) {
    if (!validSession(session)) throw new Error(t('Invalid review session'));
    if (this.now() - session.updatedAt > maxAge) return;
    const sessions = (await this.sessions()).filter(item => item.id !== session.id);
    sessions.unshift(session);
    await this.state.update(stateKey, sessions.slice(0, maxSessions));
  }

  async remove(id: string) {
    await this.state.update(stateKey, (await this.sessions()).filter(session => session.id !== id));
  }
}

export const reviewRevisionScheme = 'idea-git-review';

export function reviewRevisionUri(Uri: typeof import('vscode').Uri, session: ReviewSessionData, side: 'base' | 'head', path: string, revision?: string) {
  if (!isRepositoryPath(path)) throw new Error(t('Invalid repository path'));
  const hash = revision ?? (side === 'base' ? session.mergeBase : session.head);
  if (hash !== '' && !isHash(hash)) throw new Error(t('Invalid revision'));
  return Uri.from({
    scheme: reviewRevisionScheme,
    path: '/' + path,
    query: JSON.stringify({ repository: session.repository, revision: hash, path })
  });
}

export async function reviewRevisionContent(uri: Pick<vscode.Uri, 'query'>, resolveRepository: (repository: string) => Promise<string | undefined>) {
  let value: unknown;
  try { value = JSON.parse(uri.query); }
  catch { throw new Error(t('Invalid review revision URI')); }
  if (!isRecord(value) || typeof value.repository !== 'string' ||
      (value.revision !== '' && !isHash(value.revision)) || typeof value.revision !== 'string' ||
      !isRepositoryPath(value.path)) throw new Error(t('Invalid review revision URI'));
  if (!value.revision) return '';
  const repository = await resolveRepository(value.repository);
  if (!repository) throw new Error(t('Repository is no longer open.'));
  return gitText(repository, ['show', '--no-textconv', value.revision + ':' + value.path]);
}

export function registerReviewRevisionProvider(context: vscode.ExtensionContext, resolveRepository: (repository: string) => Promise<string | undefined>) {
  const vscode = require('vscode') as typeof import('vscode');
  const provider = vscode.workspace.registerTextDocumentContentProvider(reviewRevisionScheme, {
    provideTextDocumentContent: uri => reviewRevisionContent(uri, resolveRepository)
  });
  context.subscriptions.push(provider);
  return provider;
}
