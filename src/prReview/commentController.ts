import type * as vscode from 'vscode';
import { join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isRecord, isRepositoryPath } from '../validation';
import { t } from '../l10n';
import { ReviewSession, ReviewSessionData, ReviewSessionStore, reviewRevisionScheme, reviewRevisionUri } from './reviewSession';

const threadStateKey = 'ideaGitGraph.reviewThreads';
const maxThreads = 500;
const maxAge = 30 * 24 * 60 * 60 * 1000;

export interface ReviewCommentData {
  id: string;
  body: string;
  author: string;
  createdAt: number;
}

export interface ReviewThreadData {
  id: string;
  sessionId: string;
  repository: string;
  document: string;
  path: string;
  revision: string;
  range: [number, number];
  comments: ReviewCommentData[];
  pending: boolean;
  resolved: boolean;
  updatedAt: number;
}

type WorkspaceState = Pick<vscode.Memento, 'get' | 'update'>;

export function suggestionReplacement(body: string): string | undefined {
  const match = /(?:^|\n)```suggestion[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```(?:\n|$)/i.exec(body);
  return match?.[1];
}

export function rangeFromLines(start: number, end: number) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start)
    throw new Error(t('Invalid review comment range'));
  return [start, end] as [number, number];
}

function validComment(value: unknown): value is ReviewCommentData {
  return isRecord(value) && typeof value.id === 'string' && typeof value.body === 'string' &&
    typeof value.author === 'string' && Number.isFinite(value.createdAt);
}

function validThread(value: unknown): value is ReviewThreadData {
  return isRecord(value) && typeof value.id === 'string' && typeof value.sessionId === 'string' &&
    typeof value.repository === 'string' && typeof value.document === 'string' &&
    typeof value.path === 'string' && isRepositoryPath(value.path) &&
    typeof value.revision === 'string' && Array.isArray(value.range) && value.range.length === 2 &&
    value.range.every(line => Number.isSafeInteger(line) && line >= 0) && value.range[1] >= value.range[0] &&
    Array.isArray(value.comments) && value.comments.every(validComment) &&
    typeof value.pending === 'boolean' && typeof value.resolved === 'boolean' &&
    Number.isFinite(value.updatedAt);
}

export class ReviewThreadStore {
  constructor(private readonly state: WorkspaceState, private readonly now = () => Date.now()) {}

  async list(sessionId?: string) {
    const stored = this.state.get<unknown>(threadStateKey, []);
    const values = Array.isArray(stored) ? stored.filter(validThread) : [];
    const active = values.filter(thread => this.now() - thread.updatedAt <= maxAge)
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, maxThreads);
    if (!Array.isArray(stored) || active.length !== stored.length) await this.state.update(threadStateKey, active);
    return sessionId ? active.filter(thread => thread.sessionId === sessionId) : active;
  }

  async put(thread: ReviewThreadData) {
    if (!validThread(thread)) throw new Error(t('Invalid review comment thread'));
    if (this.now() - thread.updatedAt > maxAge) return;
    const values = (await this.list()).filter(item => item.id !== thread.id);
    values.unshift(thread);
    await this.state.update(threadStateKey, values.slice(0, maxThreads));
  }

  async remove(id: string) {
    await this.state.update(threadStateKey, (await this.list()).filter(thread => thread.id !== id));
  }
}

function pathForDocument(uri: vscode.Uri, session: ReviewSessionData): { path: string; revision: string } | undefined {
  if (uri.scheme === reviewRevisionScheme) {
    let data: unknown;
    try { data = JSON.parse(uri.query); } catch { return undefined; }
    if (!isRecord(data) || data.repository !== session.repository || !isRepositoryPath(data.path) ||
        typeof data.revision !== 'string' || ![session.mergeBase, session.head].includes(data.revision)) return undefined;
    return { path: data.path, revision: data.revision };
  }
  if (uri.scheme !== 'file') return undefined;
  const path = relative(session.repository, uri.fsPath).split(sep).join('/');
  return isRepositoryPath(path) ? { path, revision: session.head } : undefined;
}

function markdownBody(body: string) {
  const vscode = require('vscode') as typeof import('vscode');
  const markdown = new vscode.MarkdownString(body, true);
  markdown.isTrusted = false;
  return markdown;
}

export function reviewExportMarkdown(session: ReviewSessionData, threads: ReviewThreadData[]) {
  const lines = [`# Review: ${session.baseRef} ... ${session.headRef}`, ''];
  for (const thread of threads.filter(item => item.sessionId === session.id)) {
    lines.push(`## ${thread.path}:${thread.range[0] + 1}${thread.range[1] !== thread.range[0] ? `-${thread.range[1] + 1}` : ''}`);
    lines.push(`**${thread.pending ? 'Pending' : 'Submitted'} · ${thread.resolved ? 'Resolved' : 'Unresolved'}**`, '');
    for (const comment of thread.comments) lines.push(`**${comment.author}**`, '', comment.body, '');
  }
  return lines.join('\n');
}

export function registerReviewComments(context: vscode.ExtensionContext, sessions: ReviewSessionStore) {
  const vscode = require('vscode') as typeof import('vscode');
  const controller = vscode.comments.createCommentController('idea-git-graph.review', 'IDEA Git Review');
  controller.options = { placeHolder: t('Leave a local review comment') };
  const store = new ReviewThreadStore(context.workspaceState);
  const nativeThreads = new Map<string, vscode.CommentThread>();
  const nativeIds = new WeakMap<vscode.CommentThread, string>();
  const commentIds = new WeakMap<vscode.Comment, string>();
  let active: ReviewSession | undefined;

  function asComment(comment: ReviewCommentData): vscode.Comment {
    const item: vscode.Comment = {
      body: markdownBody(comment.body),
      mode: vscode.CommentMode.Preview,
      author: { name: comment.author },
      timestamp: new Date(comment.createdAt),
      contextValue: suggestionReplacement(comment.body) === undefined ? 'reviewComment' : 'reviewSuggestion'
    };
    commentIds.set(item, comment.id);
    return item;
  }

  function sync(thread: ReviewThreadData, native?: vscode.CommentThread) {
    if (!active || active.data.id !== thread.sessionId) return;
    const uri = vscode.Uri.parse(thread.document);
    const comments = thread.comments.map(asComment);
    let item = native ?? nativeThreads.get(thread.id);
    if (!item) {
      item = controller.createCommentThread(uri, new vscode.Range(thread.range[0], 0, thread.range[1], 0), comments);
      nativeThreads.set(thread.id, item);
      nativeIds.set(item, thread.id);
    } else item.comments = comments;
    nativeThreads.set(thread.id, item);
    nativeIds.set(item, thread.id);
    item.range = new vscode.Range(thread.range[0], 0, thread.range[1], 0);
    item.state = thread.resolved ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
    item.contextValue = thread.pending ? 'reviewPending' : 'reviewSubmitted';
    item.label = thread.pending ? t('Pending local review') : t('Submitted local review');
    item.canReply = true;
  }

  async function activate(session: ReviewSession | undefined) {
    for (const thread of nativeThreads.values()) thread.dispose();
    nativeThreads.clear();
    active = session;
    if (session) await session.save();
    await vscode.commands.executeCommand('setContext', 'ideaGitGraph.reviewActive', !!session);
    if (!session) return;
    for (const item of await store.list(session.data.id)) sync(item);
  }

  controller.commentingRangeProvider = {
    provideCommentingRanges(document) {
      if (!active || !pathForDocument(document.uri, active.data) || document.lineCount === 0) return [];
      return [new vscode.Range(0, 0, document.lineCount - 1, 0)];
    }
  };

  const commands: vscode.Disposable[] = [];
  commands.push(vscode.commands.registerCommand('ideaGitGraph.review.reply', async (reply: vscode.CommentReply) => {
    if (!active || !reply?.thread || typeof reply.text !== 'string' || !reply.text.trim()) return;
    const location = pathForDocument(reply.thread.uri, active.data);
    if (!location || !reply.thread.range) return;
    const priorId = nativeIds.get(reply.thread);
    const threads = await store.list(active.data.id);
    const prior = threads.find(thread => thread.id === priorId);
    const id = prior?.id ?? randomUUID();
    const now = Date.now();
    const item: ReviewThreadData = prior ? {
      ...prior, comments: [...prior.comments, { id: `${id}-${now}`, body: reply.text, author: 'You', createdAt: now }], updatedAt: now
    } : {
      id, sessionId: active.data.id, repository: active.data.repository, document: reply.thread.uri.toString(),
      path: location.path, revision: location.revision,
      range: rangeFromLines(reply.thread.range.start.line, reply.thread.range.end.line),
      comments: [{ id: `${id}-${now}`, body: reply.text, author: 'You', createdAt: now }],
      pending: true, resolved: false, updatedAt: now
    };
    await store.put(item);
    sync(item, reply.thread);
  }));

  commands.push(vscode.commands.registerCommand('ideaGitGraph.review.submit', async (thread: vscode.CommentThread) => {
    const id = nativeIds.get(thread);
    if (!id) return;
    const item = (await store.list(active?.data.id)).find(value => value.id === id);
    if (!item) return;
    item.pending = false;
    item.updatedAt = Date.now();
    await store.put(item);
    sync(item, thread);
  }));

  for (const resolved of [true, false]) {
    commands.push(vscode.commands.registerCommand(`ideaGitGraph.review.${resolved ? 'resolve' : 'unresolve'}`, async (thread: vscode.CommentThread) => {
      const id = nativeIds.get(thread);
      if (!id) return;
      const item = (await store.list(active?.data.id)).find(value => value.id === id);
      if (!item) return;
      item.resolved = resolved;
      item.updatedAt = Date.now();
      await store.put(item);
      sync(item, thread);
    }));
  }

  commands.push(vscode.commands.registerCommand('ideaGitGraph.review.delete', async (thread: vscode.CommentThread) => {
    const id = nativeIds.get(thread);
    if (!id) return;
    await store.remove(id);
    nativeThreads.delete(id);
    thread.dispose();
  }));

  commands.push(vscode.commands.registerCommand('ideaGitGraph.review.applySuggestion', async (comment: vscode.Comment) => {
    const commentId = commentIds.get(comment);
    const items = await store.list(active?.data.id);
    const item = items.find(thread => thread.comments.some(value => value.id === commentId));
    const body = item?.comments.find(value => value.id === commentId)?.body;
    const replacement = body && suggestionReplacement(body);
    if (!item || replacement === undefined) return;
    const uri = vscode.Uri.file(join(item.repository, item.path));
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(item.range[0], 0, item.range[1] + 1, 0), replacement + '\n');
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error(t('Could not apply the review suggestion.'));
  }));

  commands.push(vscode.commands.registerCommand('ideaGitGraph.review.export', async () => {
    if (!active) return;
    const contents = reviewExportMarkdown(active.data, await store.list(active.data.id));
    const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file('review.md'), filters: { Markdown: ['md'] } });
    if (target) await vscode.workspace.fs.writeFile(target, Buffer.from(contents, 'utf8'));
  }));

  context.subscriptions.push(controller, ...commands, {
    dispose: () => { void activate(undefined); }
  });
  return {
    activate,
    get active() { return active; },
    async commentCount(session: ReviewSessionData, path: string) {
      return (await store.list(session.id)).filter(thread => thread.path === path)
        .reduce((count, thread) => count + thread.comments.length, 0);
    },
    async exportMarkdown(session: ReviewSessionData) {
      return reviewExportMarkdown(session, await store.list(session.id));
    }
  };
}
