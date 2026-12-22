// A small, position-preserving parser for the subset of bash/zsh that coding
// agents write. It does not execute or expand anything. When it meets syntax it
// does not understand it throws ShellSyntaxError, and callers treat the command
// as "unknown" instead of guessing.

export class ShellSyntaxError extends Error {}

const OPERATORS = ['&&', '||', ';;', '|&', ';', '|', '&', '(', ')', '\n'];
const REDIRECT = /^(?:\d+|\{\w+\})?(?:&>>|&>|<<<|<<-|<<|<>|<&|>&|>>|>\||<|>)/;
const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;

export function tokenize(src) {
  const tokens = [];
  const pendingHeredocs = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
    if (ch === '\\' && (src[i + 1] === '\n' || src.startsWith('\r\n', i + 1))) {
      i += src[i + 1] === '\n' ? 2 : 3;
      continue;
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }

    const redirect = REDIRECT.exec(src.slice(i, i + 24));
    if (redirect && !/^[<>]\(/.test(src.slice(i, i + 2))) {
      const start = i;
      const op = redirect[0].replace(/^(?:\d+|\{\w+\})/, '');
      const fd = redirect[0].slice(0, redirect[0].length - op.length);
      i += redirect[0].length;
      while (src[i] === ' ' || src[i] === '\t') i++;
      const target = readWord(src, i);
      if (target.end === i) throw new ShellSyntaxError(`redirect without target at ${start}`);
      i = target.end;
      tokens.push({ type: 'redirect', op, fd, target, start, end: i });
      if (op === '<<' || op === '<<-') pendingHeredocs.push({ tag: target.value, dash: op === '<<-' });
      continue;
    }

    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (op) {
      tokens.push({ type: 'op', op, start: i, end: i + op.length });
      i += op.length;
      if (op === '\n') i = skipHeredocs(src, i, pendingHeredocs);
      continue;
    }

    const word = readWord(src, i);
    if (word.end === i) throw new ShellSyntaxError(`unexpected "${ch}" at ${i}`);
    tokens.push({ type: 'word', ...word });
    i = word.end;
  }
  return tokens;
}

function skipHeredocs(src, i, pending) {
  while (pending.length) {
    const { tag, dash } = pending.shift();
    for (;;) {
      if (i >= src.length) return i;
      let eol = src.indexOf('\n', i);
      if (eol === -1) eol = src.length;
      let line = src.slice(i, eol).replace(/\r$/, '');
      if (dash) line = line.replace(/^\t+/, '');
      i = Math.min(eol + 1, src.length);
      if (line === tag) break;
    }
  }
  return i;
}

// Reads one shell word. `value` is the word with quotes removed; `subs` lists the
// ranges of $(...) substitutions; `quoted` tells keywords from quoted text.
function readWord(src, start) {
  let i = start;
  let value = '';
  let quoted = false;
  const subs = [];

  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      if (src[i + 1] === '\n') { i += 2; continue; }
      value += src[i + 1] ?? '';
      quoted = true;
      i += 2;
    } else if (ch === "'") {
      const close = src.indexOf("'", i + 1);
      if (close === -1) throw new ShellSyntaxError('unterminated single quote');
      value += src.slice(i + 1, close);
      quoted = true;
      i = close + 1;
    } else if (ch === '"') {
      const close = endOfDoubleQuote(src, i, subs);
      value += src.slice(i + 1, close - 1).replace(/\\(["\\$`])/g, '$1').replace(/\\\n/g, '');
      quoted = true;
      i = close;
    } else if (ch === '$' && src[i + 1] === "'") {
      let j = i + 2;
      while (j < src.length && src[j] !== "'") j += src[j] === '\\' ? 2 : 1;
      if (j >= src.length) throw new ShellSyntaxError("unterminated $'");
      value += src.slice(i + 2, j);
      quoted = true;
      i = j + 1;
    } else if ((ch === '$' || ch === '<' || ch === '>') && src[i + 1] === '(') {
      const close = endOfParen(src, i + 1);
      if (ch === '$' && src[i + 2] !== '(') subs.push({ start: i + 2, end: close - 1 });
      value += src.slice(i, close);
      i = close;
    } else if (ch === '$' && src[i + 1] === '{') {
      const close = endOfBrace(src, i + 1);
      value += src.slice(i, close);
      i = close;
    } else if (ch === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== '`') j += src[j] === '\\' ? 2 : 1;
      if (j >= src.length) throw new ShellSyntaxError('unterminated backtick');
      value += src.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '(' && /=$/.test(value) && ASSIGNMENT.test(value)) {
      const close = endOfParen(src, i); // array literal: a=(x y)
      value += src.slice(i, close);
      i = close;
    } else if (/[\s;|&()<>]/.test(ch)) {
      break;
    } else {
      value += ch;
      i++;
    }
  }
  return { value, raw: src.slice(start, i), quoted, subs, start, end: i };
}

function endOfDoubleQuote(src, open, subs) {
  let i = open + 1;
  while (i < src.length) {
    if (src[i] === '\\') i += 2;
    else if (src[i] === '"') return i + 1;
    else if (src[i] === '$' && src[i + 1] === '(') {
      const close = endOfParen(src, i + 1);
      if (src[i + 2] !== '(') subs?.push({ start: i + 2, end: close - 1 });
      i = close;
    } else i++;
  }
  throw new ShellSyntaxError('unterminated double quote');
}

function endOfParen(src, open) {
  let depth = 0;
  let i = open;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === "'") {
      const close = src.indexOf("'", i + 1);
      if (close === -1) break;
      i = close + 1;
      continue;
    }
    if (ch === '"') { i = endOfDoubleQuote(src, i); continue; }
    if (ch === '(') depth++;
    if (ch === ')' && --depth === 0) return i + 1;
    i++;
  }
  throw new ShellSyntaxError('unterminated parenthesis');
}

function endOfBrace(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return i + 1;
  }
  throw new ShellSyntaxError('unterminated ${');
}

/**
 * AST:
 *   list      { type:'list', items:[chain], start, end }
 *   chain     { pipelines:[pipeline], ops:['&&'|'||'], background, start, end }
 *   pipeline  { negated, commands:[command], start, end }
 *   command   simple | subshell | brace | if | loop | opaque
 */
export function parse(src) {
  const parser = new Parser(tokenize(src), src);
  const list = parser.list(() => false);
  if (!parser.done()) throw new ShellSyntaxError(`unexpected "${parser.peek().op ?? parser.peek().raw}"`);
  return list;
}

class Parser {
  constructor(tokens, src) {
    this.tokens = tokens;
    this.src = src;
    this.pos = 0;
  }

  peek() { return this.tokens[this.pos]; }
  done() { return this.pos >= this.tokens.length; }
  isOp(...ops) { const t = this.peek(); return t?.type === 'op' && ops.includes(t.op); }
  isKeyword(...words) { const t = this.peek(); return t?.type === 'word' && !t.quoted && words.includes(t.raw); }
  skipNewlines() { while (this.isOp('\n')) this.pos++; }
  lastEnd() { return this.tokens[this.pos - 1]?.end ?? 0; }

  expectKeyword(word) {
    if (!this.isKeyword(word)) throw new ShellSyntaxError(`expected "${word}"`);
    this.pos++;
  }

  list(stop) {
    const items = [];
    for (;;) {
      while (this.isOp(';', '\n')) this.pos++;
      if (this.done() || stop()) break;
      const chain = this.chain();
      if (this.isOp('&')) { chain.background = true; this.pos++; }
      items.push(chain);
      if (!this.done() && !stop() && !chain.background && !this.isOp(';', '\n')) {
        throw new ShellSyntaxError(`unexpected "${this.peek().op ?? this.peek().raw}"`);
      }
    }
    return { type: 'list', items, start: items[0]?.start ?? this.lastEnd(), end: items.at(-1)?.end ?? this.lastEnd() };
  }

  chain() {
    const pipelines = [this.pipeline()];
    const ops = [];
    while (this.isOp('&&', '||')) {
      ops.push(this.peek().op);
      this.pos++;
      this.skipNewlines();
      pipelines.push(this.pipeline());
    }
    return { pipelines, ops, background: false, start: pipelines[0].start, end: pipelines.at(-1).end };
  }

  pipeline() {
    const start = this.peek()?.start ?? this.lastEnd();
    let negated = false;
    while (this.isKeyword('!')) { negated = !negated; this.pos++; }
    if (this.isKeyword('time')) this.pos++;
    const commands = [this.command()];
    while (this.isOp('|', '|&')) {
      commands.at(-1).pipesStderr = this.peek().op === '|&';
      this.pos++;
      this.skipNewlines();
      commands.push(this.command());
    }
    return { negated, commands, start, end: this.lastEnd() };
  }

  command() {
    const token = this.peek();
    if (!token) throw new ShellSyntaxError('expected a command');
    const start = token.start;
    let node;
    if (this.isOp('(')) {
      if (this.startsArithmetic(token)) node = this.arithmetic();
      else {
        this.pos++;
        const body = this.list(() => this.isOp(')'));
        if (!this.isOp(')')) throw new ShellSyntaxError('expected ")"');
        this.pos++;
        node = { type: 'subshell', body };
      }
    } else if (this.isKeyword('{')) {
      this.pos++;
      const body = this.list(() => this.isKeyword('}'));
      this.expectKeyword('}');
      node = { type: 'brace', body };
    } else if (this.isKeyword('if')) node = this.ifCommand();
    else if (this.isKeyword('while', 'until')) {
      this.pos++;
      const condition = this.list(() => this.isKeyword('do'));
      node = { type: 'loop', condition, body: this.doBody() };
    } else if (this.isKeyword('for', 'select')) {
      while (!this.done() && !this.isKeyword('do')) this.pos++;
      node = { type: 'loop', body: this.doBody() };
    } else if (this.isKeyword('[[')) {
      while (!this.done() && !this.isKeyword(']]')) this.pos++;
      this.expectKeyword(']]');
      node = { type: 'opaque' };
    } else if (this.isKeyword('case', 'function', 'coproc')) {
      throw new ShellSyntaxError(`"${token.raw}" is not supported`);
    } else node = this.simple();

    if (node.type !== 'simple') {
      node.redirects = [];
      while (this.peek()?.type === 'redirect') { node.redirects.push(this.peek()); this.pos++; }
    }
    return Object.assign(node, { start, end: this.lastEnd() });
  }

  // Like bash: `((` is arithmetic only when the inner parenthesis is closed by `))`.
  startsArithmetic(token) {
    return this.src[token.end] === '(' && this.src[endOfParen(this.src, token.end)] === ')';
  }

  arithmetic() {
    let depth = 0;
    while (!this.done()) {
      if (this.isOp('(')) depth++;
      if (this.isOp(')')) depth--;
      this.pos++;
      if (depth === 0) return { type: 'opaque' };
    }
    throw new ShellSyntaxError('unterminated ((');
  }

  doBody() {
    while (this.isOp(';', '\n')) this.pos++;
    this.expectKeyword('do');
    const body = this.list(() => this.isKeyword('done'));
    this.expectKeyword('done');
    return body;
  }

  ifCommand() {
    const branches = [];
    this.pos++;
    const condition = this.list(() => this.isKeyword('then'));
    this.expectKeyword('then');
    const inBranch = () => this.isKeyword('elif', 'else', 'fi');
    branches.push(this.list(inBranch));
    const conditions = [condition];
    while (this.isKeyword('elif')) {
      this.pos++;
      conditions.push(this.list(() => this.isKeyword('then')));
      this.expectKeyword('then');
      branches.push(this.list(inBranch));
    }
    if (this.isKeyword('else')) { this.pos++; branches.push(this.list(inBranch)); }
    this.expectKeyword('fi');
    return { type: 'if', conditions, branches };
  }

  simple() {
    const assignments = [];
    const words = [];
    const redirects = [];
    while (!this.done()) {
      const token = this.peek();
      if (token.type === 'redirect') redirects.push(token);
      else if (token.type === 'word') {
        if (!words.length && ASSIGNMENT.test(token.raw)) assignments.push(token);
        else words.push(token);
      } else break;
      this.pos++;
    }
    if (this.isOp('(')) throw new ShellSyntaxError('function definitions are not supported');
    if (!words.length && !assignments.length && !redirects.length) {
      throw new ShellSyntaxError('expected a command');
    }
    return { type: 'simple', assignments, words, redirects };
  }
}
