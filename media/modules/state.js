const vscode = acquireVsCodeApi();
let requestId = 0;
const send = message => vscode.postMessage({ ...message, requestId: ++requestId });
const state = { commits: [], refs: {}, filters: {}, selected: null, compare: null, details: null, hasMore: false };

const locale = 'en';
const session = {
  selectedHashes: [],
  rootScopes: [],
  previewGeneration: undefined,
  detailRequest: 0,
  rootNames: [],
  positions: new Map(),
  filterTimer: undefined,
  refSearchTimer: undefined,
  selectionAnchor: null,
  containing: undefined,
  visibleRows: new Map(),
  rawRows: undefined,
  collapseLongEdges: true,
  multiSelection: new Set(),
  visibleStart: -1,
  graphWidth: 16,
  columns: ['graph', 'subject', 'author', 'date'],
  cherryPicked: new Set(),
  userEmail: '',
  focusFilesRequest: undefined,
  syntaxOpen: false,
  generation: 0,
  pendingJump: undefined,
  trackingGeneration: undefined,
  selectedSidebarRef: undefined,
  windowOffset: 0
};

export { locale, send, session, state, vscode };
