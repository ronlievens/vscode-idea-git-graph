const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

class Node {
  constructor(tag = '') {
    this.tag = tag; this.tagName = tag.toUpperCase(); this.children = []; this.attributes = {}; this.style = {}; this.dataset = {};
    this.className = ''; this.textContent = ''; this.clientHeight = 320; this.scrollTop = 0;
    this.classList = { contains: (name) => this.className.split(' ').includes(name), add: (name) => { this.className += ' ' + name; }, remove: name => { this.className = this.className.split(' ').filter(value => value !== name).join(' '); } };
    this.events = {};
  }
  click() { this.events.click(); }
  removeAttribute(key) { delete this.attributes[key]; }
  append(...nodes) { this.children.push(...nodes); }
  prepend(...nodes) { this.children.unshift(...nodes); }
  get firstChild() { return this.children[0]; }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(name, callback) { this.events[name] = callback; }
  querySelector() { return null; }
}

function setup(timers = { setTimeout, clearTimeout }, Element = Node) {
  const body = new Element('body');
  const document = { body, createElement: (tag) => new Element(tag), createElementNS: (_, tag) => new Element(tag), createDocumentFragment: () => new Element('fragment'), createTextNode: (text) => Object.assign(new Element('#text'), { textContent: text }) };
  const window = { addEventListener(name, callback, capture) {
    const old = window[name];
    window[name] = !old ? callback : event => {
      if (capture) callback(event);
      old(event);
      if (!capture) callback(event);
    };
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../media/collapseRows.js'), 'utf8'), { window });
  const messages = [];
  let lastRequest = 0;
  let savedState;
  const getState = () => savedState;
  const setState = value => savedState = value;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../media/activity.js'), 'utf8'), { window });
  require('../out/src/queryParser');
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../out/webview/main.js'), 'utf8'), { GraphQuery, document, window, acquireVsCodeApi: () => ({ getState, setState, postMessage({ requestId, ...message }) {
    if (!Number.isSafeInteger(requestId) || requestId <= lastRequest) throw new Error('Non-monotonic graph request');
    lastRequest = requestId;
    messages.push(message);
  } }), ResizeObserver: class { observe() {} }, Intl, Date, ...timers });
  const send = (data) => window.message({ data });
  const all = (node = body) => [node, ...node.children.flatMap(all)];
  const byClass = (name) => all().find((node) => node.className.split(' ').includes(name));
  return { send, byClass, all, messages, window, body, document, getState, setState };
}


function wideGraph(count) {
  class CanvasElement extends Node {}
  let draw, arcs = 0;
  const graph = setup({ clearTimeout, setTimeout, requestAnimationFrame(fn) { draw = fn; return 1; },
    getComputedStyle: () => ({ getPropertyValue: () => 'blue' }) }, CanvasElement);
  const { send, byClass, body, window, all } = graph;
  const list = byClass('commit-list');
  window.devicePixelRatio = 2;
  body.matches = () => false;
  const context = { setTransform() {}, clearRect() {}, beginPath() {}, setLineDash() {},
    moveTo() {}, lineTo() {}, stroke() {}, fill() {}, arc() { arcs++; } };
  CanvasElement.prototype.getContext = () => context;
  CanvasElement.prototype.getBoundingClientRect = () => ({ left: 0, width: 140 });
  CanvasElement.prototype.isConnected = true;
  CanvasElement.prototype.querySelector = function(selector) {
    return selector === '.graph' ? this.children.find(n => n.className === 'graph' || n.attributes.class === 'graph') : null;
  };
  send({ type: 'init', collapseLongEdges: false });
  const commits = Array.from({ length: count }, (_, i) => ({ hash: String(i), parents: i+64 < count ? [String(i+64)] : [] }));
  send({ type: 'state', state: { commits } });
  list.scrollHeight = count * 32;
  return {
    scroll(index) { list.scrollTop = index * 32; list.events.scroll(); draw(); },
    stats() {
      const nodes = all();
      return { rows: nodes.filter(n => n.classList.contains('commit-row')).length,
        canvases: nodes.filter(n => n.tag === 'canvas').length, width: byClass('graph-canvas').width, arcs };
    }
  };
}
module.exports = { Node, setup, wideGraph };
