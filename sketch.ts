// ============================================================================
//  Petri net DSL + simulator + visual editor — p5.js (global mode), TypeScript
//
//  DSL
//  ---
//    # comment            // comment
//    place p1 4                     place with 4 initial tokens
//    place buf cap 3                place with capacity 3
//    place p2, p3 2, p4 at 300 0    several per line; optional fixed position
//    transition t1, t2 at 100 50    transitions (optional fixed position)
//
//    p1 -> t1 -> p2                 arcs, chains allowed
//    p1 -2-> t1                     weighted arc (weight 2)
//    a, b -> t1 -> c, d             fan-in / fan-out (all pairs)
//    p -o t                         inhibitor arc: t fireable only if p is empty
//    p -3o t                        inhibitor with threshold: fireable if p < 3
//
//  Two kinds of state:
//    Net (intrinsic) — the code: places, transitions, arcs, initial marking m₀ and the layout ("at x y").
//                      The canvas and the code are always in sync: every visual edit, drag or
//                      Auto-layout rewrites the code; nodes typed without "at" get one on leaving the editor.
//    Run (extrinsic) — the marking m (plus the recorded sequence s that explains it). Never in the code;
//                      Reset sets m := m₀, "m₀ := m" adopts m into the code explicitly.
//  Every change goes through commands (a port of Undonete: github.com/tothambrus11/undonete-swift):
//  primitive EditSource / SetMarking / SetRun commands, composed into transactional composite commands
//  (move, clone, delete, rename, fire, …). One linear history (Z / Shift+Z, Ctrl/Cmd+Z / Ctrl+Y) undoes
//  whole composites, so the code and the marking always stay consistent.
//  The canvas always shows m. Firing is always manual (click a transition in Select).
//
//  Tools (toolbar; Esc or V returns to Select)
//  -------------------------------------------
//    V Select      default · click a transition to fire it · click a place +1 token (Shift / right-click −1)
//                  selection: click a name or an arc (Ctrl toggles), drag a rectangle on empty space
//                  (Ctrl inverts the selection inside it), Ctrl+A, Esc clears — clicking a node's body
//                  never selects. Dragging moves the selection (or the node); holding Ctrl clones instead.
//                  The drag is a virtual preview until release. Double-click a name to rename it,
//                  an arc to change its weight · Del deletes the selection · +/− on a single place
//    1 Place       click empty space to add a place
//    2 Transition  click empty space to add a transition
//    3 Arc         drag between nodes (Shift = inhibitor)
//    4 Delete      click a node or an arc
//
//  Anywhere: right-click a place −1 token · at the cursor: P place, T transition,
//  A arc (A again or click the target; Shift = inhibitor), D delete
//  View: scroll or middle-drag to pan · pinch or Ctrl/Cmd+scroll to zoom · Fit view
//  M = matrices pane
//  M = matrices pane, in the course's notation for a net ⟨P, T, Δ←, Δ→⟩: flow matrices F← / F→
//  (F←(I_P(p), I_T(t)) = Δ←(t, p)), incidence matrix C = F→ − F←, the characteristic vector s of the
//  fired sequence s ∈ T*, and the fundamental equation m′ = m + C·s; hover an entry for its derivation.
// ============================================================================

// ---------------------------------------------------------------------------
//  Types
// ---------------------------------------------------------------------------

type NodeKind = 'place' | 'trans';
type ArcKind = 'normal' | 'inhibitor';
type Mode = 'select' | 'place' | 'trans' | 'arc' | 'delete';

interface Point { x: number; y: number }

interface Decl {
  name: string;
  kind: NodeKind;
  tokens: number;
  cap: number;
  at: [number, number] | null;
  line: number;
}

interface RawArc {
  from: string;
  to: string;
  w: number;
  kind: ArcKind;
  line: number;
}

interface ParseResult {
  decls: Map<string, Decl>;
  arcs: RawArc[];
  errors: string[];
}

interface PNode extends Point {
  name: string;
  kind: NodeKind;
  init: number;
  tokens: number;
  cap: number;
  vx: number;
  vy: number;
  hasAt: boolean;   // position given in the source
  fixed: boolean;   // not moved by the force layout
  placed: boolean;
  inputs: Arc[];    // transitions only
  outputs: Arc[];   // transitions only
  flash: number;
  flashBad: number;   // feedback when clicked while not fireable
}

interface Arc {
  from: PNode;
  to: PNode;
  w: number;
  kind: ArcKind;
  curved: boolean;
  line: number;     // source line the arc was declared on
}

interface Net {
  nodes: PNode[];
  arcs: Arc[];
  byName: Map<string, PNode>;
}

interface FireAnim {
  t: PNode;
  phase: 0 | 1; // 0: tokens travel into t, 1: tokens travel out of t
  start: number;
  dur: number;
  mid: Map<string, number>; // marking shown while tokens travel (inputs consumed, outputs not yet produced)
}

interface Drag {
  n: PNode;          // the node under the mouse
  group: string[];   // the nodes that move / get cloned
  sx: number;        // screen position at press
  sy: number;
  wx: number;        // world position at press
  wy: number;
  ox: number;        // current offset (virtual until release)
  oy: number;
  moved: boolean;
  label: boolean;    // pressed on the name label
  ctrl: boolean;     // Ctrl / ⌘ held at press
}

interface ArcGeometry { s: Point; c: Point; e: Point }

type Marking = number[];

/** What undo restores: the marking plus the firing sequence s and the marking s started from. */

// ---------------------------------------------------------------------------
//  Constants & examples
// ---------------------------------------------------------------------------

const PANEL_W = 380;
const PLACE_R = 26;
const TRANS_H = 14; // half side of a transition square
const TOKEN_C: [number, number, number] = [16, 160, 150];
const SEL_C: [number, number, number] = [240, 130, 20];
const MAT_C: [number, number, number] = [45, 110, 230];
const DEL_C: [number, number, number] = [220, 50, 50];
const BG: [number, number, number] = [246, 247, 247];
const LABEL_C: [number, number, number] = [10, 120, 105];
const EXAMPLE_PLACEHOLDER = '— load example —';
const RESERVED = new Set(['place', 'places', 'transition', 'transitions', 'at', 'cap', 'tokens']);

const MODES: { id: Mode; label: string; key: string; hint: string }[] = [
  { id: 'select', label: '↖ Select', key: 'v', hint: 'Click a transition to fire · click a place +1, right-click −1 · select names or drag a rectangle (Ctrl inverts) · drag moves, Ctrl+drag clones' },
  { id: 'place', label: '○ Place', key: '1', hint: 'Click empty space to add a place · Esc returns to Select' },
  { id: 'trans', label: '■ Transition', key: '2', hint: 'Click empty space to add a transition · Esc returns to Select' },
  { id: 'arc', label: '→ Arc', key: '3', hint: 'Drag from a node to a node of the other kind · hold Shift for an inhibitor arc · Esc returns to Select' },
  { id: 'delete', label: '✕ Delete', key: '4', hint: 'Click a node or an arc to delete it · Esc returns to Select' },
];

const EXAMPLE_GROUPS: Record<string, Record<string, string>> = {
  'From the slides (07 · Petri nets)': {
    '3–8, 11 · Basic net': `# Slides 3–8 and 11: places, tokens, transitions, arcs
place p0 4 at 0 0
place p1   at 110 -80
place p2 2 at 110 80
place p3   at 220 0
transition t0 at 55 0
transition t1 at 165 0

p0 -> t0 -> p1 -> t1 -> p3
t1 -> p2 -> t0
`,

    '9 · Fireable or not': `# Slide 9: a transition is fireable iff its preconditions hold enough tokens
# left: fireable · middle: fireable · right: NOT fireable (a3 is empty)
place a1 4 at 0 0,   b1 2 at 160 0,   c1 at 80 -90
place a2 1 at 260 0, b2 2 at 420 0,   c2 at 340 -90
place a3 at 520 0,   b3 2 at 680 0,   c3 at 600 -90
transition t1 at 80 0, t2 at 340 0, t3 at 600 0

a1, b1 -> t1 -> c1
a2, b2 -> t2 -> c2
a3, b3 -> t3 -> c3
`,

    '10 · More out than in': `# Slide 10: a transition can produce more tokens than it consumed
place src 2 at 0 -90
place left 1 at -110 0
place right at 110 0
transition t at 0 0

src -> t -> left, right
`,

    '12 · Unbounded states': `# Slide 12: a self-loop on p0 makes p3 grow without bound
place p0 1 at 0 0
place p1   at 110 -80
place p2 2 at 110 80
place p3   at 220 0
transition t0 at 55 0
transition t1 at 165 0

p0 -> t0 -> p0
t0 -> p1 -> t1 -> p3
t1 -> p2 -> t0
`,

    '13 · Exercise (left net)': `# Slide 13, left net: write the equivalent finite state automaton
# (the right net on that slide is "12 · Unbounded states")
place p0 4 at 0 0
place p1   at 110 -80
place p2 3 at 110 80
place p3   at 220 0
transition t0 at 55 0
transition t1 at 165 0

p0 -> t0 -> p1 -> t1 -> p3
t1 -> p2 -> t0
`,

    '14 · Places as resources': `# Slide 14: places describe how resources are distributed;
# synchronization is modeled implicitly
place server 4 at 0 0
place buffer   at 110 -80
place capacity 3 at 110 80
place client   at 220 0
transition send at 55 0, receive at 165 0

server -> send -> buffer -> receive -> client
receive -> capacity -> send
`,

    '15 · Places as properties': `# Slide 15: places describe the state each component is in
place server_ready at -126 -138, server_running 1 at -252 50, server_sending at -126 50
place lock 1 at 0 50
place client_ready at 124 -138, client_receiving at 124 50, client_running 1 at 248 50
transition data_computed at -252 -44, server_acquire at -126 -44, server_release at -126 143
transition client_acquire at 124 -44, data_processed at 248 -44, client_release at 124 143

server_running -> data_computed -> server_ready -> server_acquire -> server_sending
server_sending -> server_release -> server_running
lock -> server_acquire
server_release -> lock

client_running -> data_processed -> client_ready -> client_acquire -> client_receiving
client_receiving -> client_release
lock -> client_acquire

# As drawn on the slide, these two arcs point INTO client_release:
lock -> client_release
client_running -> client_release
# To mirror the server side (so the client can cycle), replace them with:
#   client_release -> lock, client_running
`,

    '16 · Fork and wait': `# Slide 16: the parent forks a child, then waits for it
place p0 1 at 0 0, p1 at 120 0, p2 at 240 0
place child at 120 180
transition fork at 0 90, wait at 240 90

p0 -> fork -> p1, child
p1, child -> wait -> p2
`,

    '17 · Nondeterminism': `# Slide 17: after the fork, both work transitions are fireable —
# nondeterminism between the child and the parent
place p0 at 0 0, p1 1 at 110 0, p2 at 270 0, p3 at 380 0
place c0 1 at 110 180, c1 at 270 180
transition fork at 0 90, wait at 380 90
transition parent_work at 190 0, child_work at 190 180

p0 -> fork -> p1, c0
p1 -> parent_work -> p2
c0 -> child_work -> c1
p2, c1 -> wait -> p3
`,

    '18 · Mutex': `# Slide 18: mutual exclusion — one token in lock guards both critical sections
place cs1 at -120 0, lock 1 at 0 0, cs2 at 120 0
transition enter1 at -120 -110, exit1 at -120 110
transition enter2 at 120 -110, exit2 at 120 110

lock -> enter1 -> cs1 -> exit1 -> lock
lock -> enter2 -> cs2 -> exit2

# As drawn on the slide, this arc points INTO exit2:
lock -> exit2
# To release the lock like the left side, replace it with:
#   exit2 -> lock
`,

    '19 · Semaphore': `# Slide 19: semaphore — signal (V) adds a token, wait (P) takes one
# The slide shows no tokens: click places to add some (shift-click removes)
place before_signal at 0 0, after_signal at 220 0
place sem at 110 80
place before_wait at 0 160, critical at 220 160
transition signal at 110 0, wait at 110 160

before_signal -> signal -> after_signal
signal -> sem -> wait
before_wait -> wait -> critical
`,

    '21 · Bottom up: compose': `# Slide 21: compose small models — two components (left) merged (right)
place sbuf at 0 0, rbuf at 110 0
transition send at 0 -90, produce at 0 90, receive at 110 -90, consume at 110 90
produce -> sbuf -> send
receive -> rbuf -> consume

place buffer1 at 300 0, buffer2 at 410 0
transition send_receive at 355 -90, produce2 at 300 90, consume2 at 410 90
produce2 -> buffer1 -> send_receive -> buffer2 -> consume2
`,

    '22 · Bottom up: refactor': `# Slide 22: compose small models, and refactor
place buffer at 110 0
transition produce at 0 0, consume at 220 0

produce -> buffer -> consume
`,

    '23 · Top down: refine': `# Slide 23: refine a rough model iteratively — the buffer gets a capacity
place buffer at 110 -80
place capacity 3 at 110 80
transition send at 0 0, receive at 220 0

capacity -> send -> buffer -> receive -> capacity
`,
  },
  'More examples': {
    'Producer / consumer': `# Producer and consumer around a buffer of capacity 3
place ready_p 1, wait_p
place buffer cap 3
place ready_c 1, wait_c
transition produce, deposit, take, consume

ready_p -> produce -> wait_p -> deposit -> ready_p
deposit -> buffer -> take
ready_c -> take -> wait_c -> consume -> ready_c
`,

    'Mutual exclusion': `# Two processes share one critical section
place idle1 1, crit1, idle2 1, crit2
place mutex 1
transition enter1, exit1, enter2, exit2

idle1 -> enter1 -> crit1 -> exit1 -> idle1
idle2 -> enter2 -> crit2 -> exit2 -> idle2
exit1, exit2 -> mutex -> enter1, enter2
`,

    'Weights & inhibitor': `# 2 H2 + O2 -> 2 H2O, halted by an alarm
place H2 8, O2 5, H2O, alarm
transition burn, sensor

H2 -2-> burn
O2 -> burn -2-> H2O
H2O -4-> sensor -> alarm
alarm -o burn      # burn only while alarm is empty
`,

    'Dining philosophers': `# Three philosophers, forks taken atomically
place think0 1, think1 1, think2 1
place eat0, eat1, eat2
place fork0 1, fork1 1, fork2 1
transition take0, take1, take2, put0, put1, put2

think0 -> take0 -> eat0 -> put0 -> think0
think1 -> take1 -> eat1 -> put1 -> think1
think2 -> take2 -> eat2 -> put2 -> think2

fork0, fork1 -> take0
fork1, fork2 -> take1
fork2, fork0 -> take2
put0 -> fork0, fork1
put1 -> fork1, fork2
put2 -> fork2, fork0
`,
  },
};

const EXAMPLES: Record<string, string> = Object.assign({}, ...Object.values(EXAMPLE_GROUPS));

// ---------------------------------------------------------------------------
//  Parser
// ---------------------------------------------------------------------------

const IDENT = /^[A-Za-z_][\w']*$/;
const DECL_RE = /^(\s*)(places?|transitions?)\b\s*(.*)$/;

function splitComment(line: string): [string, string] {
  const i = line.search(/#|\/\//);
  return i < 0 ? [line, ''] : [line.slice(0, i), line.slice(i)];
}

/** Parses one arc line ("a, b -> t -2-> c"). Returns null (and reports) on a syntax error. */
function parseArcLine(line: string, ln: number, errors: string[]): RawArc[] | null {
  // groups:  1 normal arrow  2 its weight  3 inhibitor  4 its threshold  5 comma  6 identifier
  const re = /\s*(?:(-(?:(\d+)-)?>)|(-(\d*)o\b)|(,)|([A-Za-z_][\w']*))/y;
  const groups: string[][] = [[]];
  const ops: { w: number; kind: ArcKind }[] = [];
  let pos = 0;
  let expectName = true;

  while (pos < line.length) {
    if (!line.slice(pos).trim()) break;
    re.lastIndex = pos;
    const m = re.exec(line);
    if (!m) { errors.push(`line ${ln}: can't read "${line.slice(pos).trim()}"`); return null; }
    pos = re.lastIndex;

    if (m[1] || m[3]) {
      if (expectName) { errors.push(`line ${ln}: arrow without a node before it`); return null; }
      const w = m[1] ? (m[2] ? Number(m[2]) : 1) : (m[4] ? Number(m[4]) : 1);
      if (w < 1) { errors.push(`line ${ln}: weight must be at least 1`); return null; }
      ops.push({ w, kind: m[1] ? 'normal' : 'inhibitor' });
      groups.push([]);
      expectName = true;
    } else if (m[5]) {
      if (expectName) { errors.push(`line ${ln}: stray comma`); return null; }
      expectName = true;
    } else {
      if (!expectName) { errors.push(`line ${ln}: missing arrow or comma before "${m[6]}"`); return null; }
      groups[groups.length - 1].push(m[6]);
      expectName = false;
    }
  }
  if (!ops.length) { errors.push(`line ${ln}: expected a declaration or an arc ("a -> b")`); return null; }
  if (expectName) { errors.push(`line ${ln}: arc has no target`); return null; }

  const arcs: RawArc[] = [];
  ops.forEach((op, i) => {
    for (const from of groups[i])
      for (const to of groups[i + 1]) arcs.push({ from, to, w: op.w, kind: op.kind, line: ln });
  });
  return arcs;
}

function parseNet(src: string): ParseResult {
  const decls = new Map<string, Decl>();
  const rawArcs: RawArc[] = [];
  const errors: string[] = [];

  function parseDecl(kind: NodeKind, rest: string, ln: number): void {
    for (const part of rest.split(',')) {
      const toks = part.trim().split(/\s+/).filter(Boolean);
      if (!toks.length) { errors.push(`line ${ln}: empty declaration`); continue; }
      const name = toks[0];
      if (!IDENT.test(name) || RESERVED.has(name)) { errors.push(`line ${ln}: invalid name "${name}"`); continue; }
      const existing = decls.get(name);
      if (existing) {
        errors.push(`line ${ln}: "${name}" already declared on line ${existing.line}`);
        continue;
      }
      const d: Decl = { name, kind, tokens: 0, cap: Infinity, at: null, line: ln };
      let k = 1;
      let ok = true;
      const int = (what: string): number => {
        const v = toks[k++] ?? '';
        if (!/^\d+$/.test(v)) { errors.push(`line ${ln}: expected a number after ${what}`); ok = false; return 0; }
        return Number(v);
      };
      const coord = (): number => {
        const v = Number(toks[k++]);
        if (!Number.isFinite(v)) { errors.push(`line ${ln}: "at" needs two numbers`); ok = false; return 0; }
        return v;
      };
      while (ok && k < toks.length) {
        const t = toks[k];
        if (kind === 'place' && /^\d+$/.test(t)) { d.tokens = Number(t); k++; }
        else if (kind === 'place' && t === 'tokens') { k++; d.tokens = int('"tokens"'); }
        else if (kind === 'place' && t === 'cap') { k++; d.cap = int('"cap"'); }
        else if (t === 'at') { k++; const x = coord(); const y = coord(); d.at = [x, y]; }
        else {
          errors.push(`line ${ln}: unexpected "${t}" in ${kind === 'place' ? 'place' : 'transition'} "${name}"`);
          ok = false;
        }
      }
      if (ok && d.tokens > d.cap) errors.push(`line ${ln}: "${name}" starts with more tokens than its capacity`);
      if (ok) decls.set(name, d);
    }
  }

  src.split('\n').forEach((raw, i) => {
    const ln = i + 1;
    const line = splitComment(raw)[0].trim();
    if (!line) return;
    const m = line.match(DECL_RE);
    if (m) parseDecl(m[2].startsWith('place') ? 'place' : 'trans', m[3], ln);
    else rawArcs.push(...(parseArcLine(line, ln, errors) ?? []));
  });

  const arcs: RawArc[] = [];
  for (const a of rawArcs) {
    const A = decls.get(a.from);
    const B = decls.get(a.to);
    if (!A || !B) {
      errors.push(`line ${a.line}: unknown node "${!A ? a.from : a.to}" — declare it with place/transition`);
      continue;
    }
    if (A.kind === B.kind) {
      errors.push(`line ${a.line}: ${a.from} -> ${a.to} connects two ${A.kind === 'place' ? 'places' : 'transitions'}`);
      continue;
    }
    if (a.kind === 'inhibitor' && A.kind !== 'place') {
      errors.push(`line ${a.line}: inhibitor arcs go from a place to a transition`);
      continue;
    }
    arcs.push(a);
  }
  return { decls, arcs, errors };
}

// ---------------------------------------------------------------------------
//  Source rewriting (visual edits → DSL text)
// ---------------------------------------------------------------------------

function joinComment(code: string, comment: string): string {
  if (!comment) return code;
  return code.trim() ? `${code.trimEnd()}  ${comment}` : code + comment;
}

function formatDecl(d: Decl): string {
  const parts: string[] = [d.name];
  if (d.kind === 'place' && d.tokens) parts.push(String(d.tokens));
  if (d.kind === 'place' && d.cap < Infinity) parts.push(`cap ${d.cap}`);
  if (d.at) parts.push(`at ${Math.round(d.at[0])} ${Math.round(d.at[1])}`);
  return parts.join(' ');
}

function formatArc(a: RawArc): string {
  const w = a.w > 1 ? String(a.w) : '';
  return a.kind === 'normal'
    ? `${a.from} ${w ? `-${w}->` : '->'} ${a.to}`
    : `${a.from} -${w}o ${a.to}`;
}

/** Formats arcs, merging consecutive ones into chains ("a -> t -> b") where possible. */
function formatArcs(arcs: RawArc[]): string[] {
  const lines: string[] = [];
  let cur = '';
  let last: string | null = null;
  for (const a of arcs) {
    const arrow = formatArc(a).slice(a.from.length); // " -> to"
    if (last === a.from) cur += arrow;
    else { if (cur) lines.push(cur); cur = a.from + arrow; }
    last = a.to;
  }
  if (cur) lines.push(cur);
  return lines;
}

/** Rewrites the declaration of `name` in place; `fn` returns the new decl, or null to delete it. */
function editDecl(src: string, name: string, fn: (d: Decl) => Decl | null): string {
  const d = parseNet(src).decls.get(name);
  if (!d) return src;
  const lines = src.split('\n');
  const [code, comment] = splitComment(lines[d.line - 1]);
  const m = code.match(DECL_RE);
  if (!m) return src;
  const out: string[] = [];
  for (const part of m[3].split(',').map(p => p.trim()).filter(Boolean)) {
    if (part.split(/\s+/)[0] === name) {
      const nd = fn(d);
      if (nd) out.push(formatDecl(nd));
    } else out.push(part);
  }
  if (out.length) lines[d.line - 1] = joinComment(`${m[1]}${m[2]} ${out.join(', ')}`, comment);
  else if (comment) lines[d.line - 1] = m[1] + comment;
  else lines.splice(d.line - 1, 1);
  return lines.join('\n');
}

/**
 * Passes each arc line's arcs through `fn`. Lines where `fn` returns null stay verbatim;
 * otherwise the line is replaced by one "a -> b" line per returned arc.
 */
function editArcLines(src: string, fn: (arcs: RawArc[], ln: number) => RawArc[] | null): string {
  const out: string[] = [];
  src.split('\n').forEach((line, i) => {
    const [code, comment] = splitComment(line);
    if (!code.trim() || DECL_RE.test(code)) { out.push(line); return; }
    const arcs = parseArcLine(code.trim(), i + 1, []);
    const next = arcs && fn(arcs, i + 1);
    if (!next) { out.push(line); return; }
    const indent = code.match(/^\s*/)![0];
    if (!next.length) { if (comment) out.push(indent + comment); return; }
    formatArcs(next).forEach((t, k) => out.push(k === 0 ? joinComment(indent + t, comment) : indent + t));
  });
  return out.join('\n');
}

function freshName(prefix: string): string {
  const used = parseNet(currentSource()).decls;
  let i = 0;
  while (used.has(prefix + i)) i++;
  return prefix + i;
}

function insertDeclLine(src: string, line: string): string {
  const parsed = parseNet(src);
  const lines = src.split('\n');
  let at = 0;
  if (parsed.decls.size) at = Math.max(...[...parsed.decls.values()].map(d => d.line));
  else while (at < lines.length && !splitComment(lines[at])[0].trim() && lines[at].trim()) at++;
  lines.splice(at, 0, line);
  return lines.join('\n');
}

function appendLine(src: string, line: string): string {
  return src.endsWith('\n') ? src + line + '\n' : src + '\n' + line;
}

const sameArc = (r: RawArc, a: Arc): boolean =>
  r.from === a.from.name && r.to === a.to.name && r.kind === a.kind;

/** Identifies an arc across rebuilds of the net (selection, deletion). */
const arcKey = (a: Arc): string => `${a.from.name}>${a.to.name}>${a.kind}`;

// --- edit operations (composite commands over the code) -----------------------------

const roundPos = (v: number): number => Math.round(v);

/** Move nodes by (dx, dy): one EditSource per node, composed into one undo step. */
const MoveNodes = compositeFromActor<Project, { names: string[]; dx: number; dy: number }>({
  label: ({ names }) => `Move ${names.length === 1 ? names[0] : `${names.length} nodes`}`,
  compositeExecute({ names, dx, dy }, model, ex) {
    for (const name of names) {
      const n = net?.byName.get(name);
      if (!n) throw new Error(`no node "${name}"`);
      const at: [number, number] = [roundPos(n.x + dx), roundPos(n.y + dy)];
      ex.execute(EditSource, editDecl(model.source(), name, d => ({ ...d, at })), model);
    }
  },
});

/** A free name for a copy of `name`: p0 → p4, buffer → buffer2, … */
function cloneName(name: string, taken: Set<string>): string {
  const m = name.match(/^(.*?)(\d+)$/);
  const base = m ? m[1] : name;
  let i = m ? 0 : 2;
  while (taken.has(base + i) || RESERVED.has(base + i)) i++;
  return base + i;
}

/**
 * Clone nodes, offset by (dx, dy), with the arcs that run between them.
 * The copies keep the originals' m₀ and capacity. Returns the new names through `out`.
 */
const CloneNodes = compositeFromActor<Project, { names: string[]; dx: number; dy: number; out: string[] }>({
  label: ({ names }) => `Clone ${names.length === 1 ? names[0] : `${names.length} nodes`}`,
  compositeExecute({ names, dx, dy, out }, model, ex) {
    const parsed = parseNet(model.source());
    const taken = new Set(parsed.decls.keys());
    const rename = new Map<string, string>();
    for (const name of names) {
      const d = parsed.decls.get(name);
      const n = net?.byName.get(name);
      if (!d || !n) throw new Error(`no node "${name}"`);
      const copy = cloneName(name, taken);
      taken.add(copy);
      rename.set(name, copy);
      const kw = d.kind === 'place' ? 'place' : 'transition';
      const decl: Decl = { ...d, name: copy, at: [roundPos(n.x + dx), roundPos(n.y + dy)] };
      ex.execute(EditSource, insertDeclLine(model.source(), `${kw} ${formatDecl(decl)}`), model);
    }
    // arcs inside the cloned group
    for (const a of parsed.arcs) {
      const from = rename.get(a.from), to = rename.get(a.to);
      if (!from || !to) continue;
      ex.execute(EditSource, appendLine(model.source(), formatArc({ ...a, from, to })), model);
    }
    out.push(...rename.values());
    ex.execute(SetSelection, { nodes: out, arcs: [] }, model); // the copies become the selection
  },
});

/** Delete nodes (with their arcs) and arcs, as one undo step. */
const DeleteItems = compositeFromActor<Project, { nodes: string[]; arcs: string[] }>({
  label: ({ nodes, arcs }) => {
    const k = nodes.length + arcs.length;
    return k === 1 ? `Delete ${nodes[0] ?? 'arc'}` : `Delete ${k} items`;
  },
  compositeExecute({ nodes, arcs }, model, ex) {
    for (const key of arcs) {
      const arc = net?.arcs.find(a => arcKey(a) === key); // look up again: line numbers move
      if (!arc) continue; // already removed together with one of its nodes
      ex.execute(EditSource, editArcLines(model.source(), (list, ln) => {
        if (ln !== arc.line) return null;
        const i = list.findIndex(r => sameArc(r, arc));
        return i < 0 ? null : list.filter((_, k) => k !== i);
      }), model);
    }
    for (const name of nodes) {
      let s = editDecl(model.source(), name, () => null);
      s = editArcLines(s, list =>
        list.some(a => a.from === name || a.to === name) ? list.filter(a => a.from !== name && a.to !== name) : null);
      ex.execute(EditSource, s, model);
    }
    const sel = model.selection();
    const gone = new Set(nodes);
    ex.execute(SetSelection, {
      nodes: [...sel.nodes].filter(n => !gone.has(n)),
      arcs: [...sel.arcs].filter(k => !arcs.includes(k) && !k.split('>').slice(0, 2).some(n => gone.has(n))),
    }, model);
  },
});

function opMoveNodes(names: string[], dx: number, dy: number): void {
  if (!names.length || (Math.round(dx) === 0 && Math.round(dy) === 0)) return;
  execActor(MoveNodes, { names, dx, dy });
}

function opCloneNodes(names: string[], dx: number, dy: number): void {
  if (!names.length) return;
  const out: string[] = [];
  if (execActor(CloneNodes, { names, dx, dy, out })) {
    toast(`Cloned ${names.length === 1 ? names[0] : `${names.length} nodes`} → ${out.join(', ')}`, 'ok');
  }
}

function opDeleteItems(nodes: string[], arcs: string[]): void {
  if (!nodes.length && !arcs.length) return;
  execActor(DeleteItems, { nodes, arcs });
}

function opAddNode(kind: NodeKind, w: Point): void {
  const name = freshName(kind === 'place' ? 'p' : 't');
  const kw = kind === 'place' ? 'place' : 'transition';
  const src = insertDeclLine(currentSource(), `${kw} ${name} at ${roundPos(w.x)} ${roundPos(w.y)}`);
  transaction(`Add ${kind === 'place' ? 'place' : 'transition'} ${name}`, () => {
    applySource(src);
    changeSelection([name]);
  });
}

function opAddArc(from: PNode, to: PNode, inhibitor: boolean): void {
  const kind: ArcKind = inhibitor && from.kind === 'place' ? 'inhibitor' : 'normal';
  const existing = net?.arcs.find(a => a.from === from && a.to === to && a.kind === kind);
  if (existing) { opSetArc(existing, existing.w + 1, kind); return; } // same arc again → heavier
  applySource(appendLine(currentSource(), formatArc({ from: from.name, to: to.name, w: 1, kind, line: 0 })),
    `Add arc ${from.name} → ${to.name}`);
}

function opSetArc(arc: Arc, w: number, kind: ArcKind): void {
  applySource(editArcLines(currentSource(), (arcs, ln) => {
    if (ln !== arc.line) return null;
    const i = arcs.findIndex(r => sameArc(r, arc));
    if (i < 0) return null;
    return arcs.map((r, k) => k === i ? { ...r, w, kind } : r);
  }), `Change arc ${arc.from.name} → ${arc.to.name}`);
}

function opRename(oldName: string, newName: string): boolean {
  if (!IDENT.test(newName) || RESERVED.has(newName)) { alert(`"${newName}" is not a valid name.`); return false; }
  if (parseNet(currentSource()).decls.has(newName)) { alert(`"${newName}" already exists.`); return false; }
  const re = new RegExp(`(?<![\\w'])${oldName.replace(/'/g, "\\'")}(?![\\w'])`, 'g');
  const s = currentSource().split('\n').map(line => {
    const [code, comment] = splitComment(line);
    return code.replace(re, newName) + comment;
  }).join('\n');
  const ren = (x: string): string => (x === oldName ? newName : x);
  const ok = transaction(`Rename ${oldName} → ${newName}`, () => {
    renamePending = { from: oldName, to: newName };
    try { exec(EditSource, s); } finally { renamePending = null; }
    // the run refers to nodes by name too
    exec(SetRun, { seq: sequence.map(ren), start: new Map([...seqStart].map(([k, v]) => [ren(k), v])) });
    changeSelection([...selNodes].map(ren), [...selArcs].map(k => k.split('>').map((x, i) => (i < 2 ? ren(x) : x)).join('>')));
  });
  if (ok) {
    toast(`Renamed ${oldName} → ${newName}`, 'ok');
  }
  return ok;
}

/** While a rename is applied, the renamed node keeps its position and tokens. */
let renamePending: { from: string; to: string } | null = null;

/**
 * Writes run-time things into the code, which otherwise only holds the model:
 * `at`: every node's position (layout) · `tokens`: the current marking m as the new initial marking m₀.
 */
function bakeSource(src: string, n: Net, what: { at: boolean; tokens: boolean }, positions?: Map<string, Point>): string {
  const parsed = parseNet(src);
  if (parsed.errors.length) return src;
  const lines = src.split('\n');
  const declLines = new Set([...parsed.decls.values()].map(d => d.line));
  for (const ln of declLines) {
    const [code, comment] = splitComment(lines[ln - 1]);
    const m = code.match(DECL_RE);
    if (!m) continue;
    const parts = m[3].split(',').map(p => p.trim()).filter(Boolean);
    const next = parts.map(part => {
      const name = part.split(/\s+/)[0];
      const d = parsed.decls.get(name);
      const node = n.byName.get(name);
      if (!d || !node || d.line !== ln) return part;
      const pos = positions ? positions.get(name) : node;
      const baked: Decl = {
        ...d,
        tokens: what.tokens && node.kind === 'place' ? node.tokens : d.tokens,
        at: what.at && pos ? [Math.round(pos.x), Math.round(pos.y)] : d.at,
      };
      const sameAt = d.at === baked.at || (!!d.at && !!baked.at && d.at[0] === baked.at[0] && d.at[1] === baked.at[1]);
      return sameAt && baked.tokens === d.tokens ? part : formatDecl(baked);
    });
    if (next.some((t, i) => t !== parts[i])) {
      lines[ln - 1] = joinComment(`${m[1]}${m[2]} ${next.join(', ')}`, comment);
    }
  }
  return lines.join('\n');
}

/** Writes the positions of nodes the code doesn't place yet (e.g. typed without "at") into the code. */
function syncLayout(): void {
  if (!net || !net.nodes.some(n => !n.hasAt) || currentSource() !== modelSrc) return;
  applySource(bakeSource(modelSrc, net, { at: true, tokens: false }), 'Place new nodes');
}

/** m₀ := m: make the current marking the initial marking in the code (an explicit model change). */
function opAdoptMarking(): void {
  if (!net) return;
  const before = currentSource();
  applySource(bakeSource(before, net, { at: false, tokens: true }), 'm₀ := m');
  toast(currentSource() === before ? 'm already equals m₀' : 'm₀ := m: the current marking is now the initial marking in the code', 'ok');
}

// --- automatic layout with ELK (elkjs, "layered" algorithm) ------------------------

// The few elkjs types used here, declared inline so the sketch type-checks without the elkjs package.
// ELK itself is the global defined by elk.bundled.js (loaded with a <script> tag, see index.html).
interface ElkEdgeDef { id: string; sources: string[]; targets: string[] }
interface ElkGraph {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  layoutOptions?: Record<string, string>;
  children?: ElkGraph[];
  edges?: ElkEdgeDef[];
}
interface ElkApi { layout(graph: ElkGraph): Promise<ElkGraph> }
declare const ELK: (new () => ElkApi) | undefined;

let elkEngine: ElkApi | null = null;
let layoutBusy = false;

const ELK_OPTIONS: Record<string, string> = {
  'elk.algorithm': 'layered',
  'elk.direction': 'RIGHT',
  'elk.spacing.nodeNode': '46',
  'elk.layered.spacing.nodeNodeBetweenLayers': '60',
  'elk.layered.cycleBreaking.strategy': 'GREEDY',
  'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
  'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
  'elk.separateConnectedComponents': 'true',
  'elk.spacing.componentComponent': '60',
};

/** A node's box for ELK (shape + name label) and where the shape's centre sits inside it. */
function elkBox(n: PNode): { w: number; h: number; cx: number; cy: number } {
  textSize(LABEL_SIZE);
  const lw = textWidth(labelText(n)) + 8;
  if (n.kind === 'place') {
    const w = Math.max(PLACE_R * 2, lw);
    return { w, h: PLACE_R * 2 + LABEL_SIZE + 8, cx: w / 2, cy: PLACE_R };       // label below
  }
  const w = Math.max(TRANS_H * 2, lw);
  return { w, h: TRANS_H * 2 + LABEL_SIZE + 10, cx: w / 2, cy: LABEL_SIZE + 10 + TRANS_H }; // label above
}

/** Lays out the net with ELK; resolves to the centre of every node (centred on the origin). */
async function elkPositions(n: Net): Promise<Map<string, Point> | null> {
  if (typeof ELK === 'undefined') return null;
  elkEngine ??= new ELK();
  const boxes = new Map(n.nodes.map(x => [x.name, elkBox(x)]));
  const seen = new Set<string>();
  const edges: ElkEdgeDef[] = [];
  for (const a of n.arcs) {
    const k = `${a.from.name}>${a.to.name}`;
    if (seen.has(k)) continue;
    seen.add(k);
    edges.push({ id: `e${edges.length}`, sources: [`n:${a.from.name}`], targets: [`n:${a.to.name}`] });
  }
  const graph: ElkGraph = {
    id: 'root',
    layoutOptions: ELK_OPTIONS,
    children: n.nodes.map(x => ({ id: `n:${x.name}`, width: boxes.get(x.name)!.w, height: boxes.get(x.name)!.h })),
    edges,
  };
  const result = await elkEngine.layout(graph);
  const pos = new Map<string, Point>();
  for (const c of result.children ?? []) {
    const name = c.id.slice(2);
    const b = boxes.get(name)!;
    pos.set(name, { x: (c.x ?? 0) + b.cx, y: (c.y ?? 0) + b.cy });
  }
  if (pos.size) { // centre the drawing on the origin
    const xs = [...pos.values()].map(q => q.x), ys = [...pos.values()].map(q => q.y);
    const mx = (Math.min(...xs) + Math.max(...xs)) / 2, my = (Math.min(...ys) + Math.max(...ys)) / 2;
    for (const q of pos.values()) { q.x = Math.round(q.x - mx); q.y = Math.round(q.y - my); }
  }
  return pos;
}

/** Lays the whole net out with ELK and writes the positions into the code (one undo step). */
async function opAutoLayout(): Promise<void> {
  if (!net || layoutBusy) return;
  const n = net, srcBefore = modelSrc;
  layoutBusy = true;
  try {
    const pos = await elkPositions(n);
    if (!pos) { toast('ELK is not loaded (check index.html) — layout unchanged', 'warn'); return; }
    if (modelSrc !== srcBefore || net !== n) { toast('The net changed while laying out — try again', 'warn'); return; }
    const next = bakeSource(modelSrc, n, { at: true, tokens: false }, pos);
    if (next === modelSrc) { toast('Already laid out', 'info'); return; }
    applySource(next, 'Auto-layout (ELK)');
    requestFit();
    toast('Laid out with ELK', 'ok');
  } catch (e) {
    toast(`ELK layout failed: ${(e as Error).message}`, 'warn');
  } finally {
    layoutBusy = false;
  }
}

/** Loads an example; nodes without a position are laid out with ELK first (still one undo step). */
async function loadExample(src: string): Promise<void> {
  const parsed = parseNet(src);
  let final = src;
  const missing = [...parsed.decls.values()].filter(d => !d.at).map(d => d.name);
  if (!parsed.errors.length && missing.length) {
    try {
      const temp = buildNet(parsed, null);
      const pos = await elkPositions(temp);
      if (pos) {
        const only = new Map(missing.flatMap(name => (pos.has(name) ? [[name, pos.get(name)!] as [string, Point]] : [])));
        final = bakeSource(src, temp, { at: true, tokens: false }, only);
      }
    } catch { /* fall back to the built-in placement in loadSource */ }
  }
  loadSource(final);
}

// ---------------------------------------------------------------------------
//  Net model & layout
// ---------------------------------------------------------------------------

function buildNet(parsed: ParseResult, old: Net | null): Net {
  const nodes: PNode[] = [];
  const byName = new Map<string, PNode>();

  for (const d of parsed.decls.values()) {
    const prevName = renamePending && d.name === renamePending.to ? renamePending.from : d.name;
    const prev = old?.byName.get(prevName);
    const sameKind = !!prev && prev.kind === d.kind;
    const n: PNode = {
      name: d.name, kind: d.kind, init: d.tokens, cap: d.cap,
      tokens: sameKind ? Math.min(prev!.tokens, d.cap) : d.tokens,
      x: 0, y: 0, vx: 0, vy: 0, hasAt: d.at !== null, fixed: d.at !== null,
      placed: false, inputs: [], outputs: [], flash: 0, flashBad: 0,
    };
    if (d.at) {
      [n.x, n.y] = d.at;
      n.placed = true;
    } else if (sameKind) {
      n.x = prev!.x; n.y = prev!.y;
      n.placed = true;
    }
    nodes.push(n);
    byName.set(d.name, n);
  }

  const arcs: Arc[] = parsed.arcs.map(a => ({
    from: byName.get(a.from)!, to: byName.get(a.to)!, w: a.w, kind: a.kind, curved: false, line: a.line,
  }));
  for (const a of arcs) {
    if (a.to.kind === 'trans') a.to.inputs.push(a);
    else a.from.outputs.push(a);
  }
  for (const a of arcs) a.curved = arcs.some(b => b.from === a.to && b.to === a.from);

  layoutUnplaced(nodes, arcs);
  return { nodes, arcs, byName };
}

/** Layered initial layout (BFS depth → column) for nodes without a position. */
function layoutUnplaced(nodes: PNode[], arcs: Arc[]): void {
  const un = nodes.filter(n => !n.placed);
  if (!un.length) return;

  const succ = new Map<PNode, PNode[]>(nodes.map(n => [n, []]));
  const indeg = new Map<PNode, number>(nodes.map(n => [n, 0]));
  for (const a of arcs) {
    succ.get(a.from)!.push(a.to);
    indeg.set(a.to, indeg.get(a.to)! + 1);
  }

  const depth = new Map<PNode, number>();
  const queue: PNode[] = [];
  let qi = 0;
  const seed = (n: PNode): void => {
    if (!depth.has(n)) { depth.set(n, 0); queue.push(n); }
  };
  const run = (): void => {
    while (qi < queue.length) {
      const n = queue[qi++];
      for (const m of succ.get(n)!) {
        if (!depth.has(m)) { depth.set(m, depth.get(n)! + 1); queue.push(m); }
      }
    }
  };
  nodes.filter(n => indeg.get(n) === 0).forEach(seed);
  nodes.filter(n => n.kind === 'place' && n.init > 0).forEach(seed);
  run();
  for (const n of nodes) if (!depth.has(n)) { seed(n); run(); }

  const placed = nodes.filter(n => n.placed);
  const cx = placed.length ? placed.reduce((s, n) => s + n.x, 0) / placed.length : 0;
  const cy = placed.length ? placed.reduce((s, n) => s + n.y, 0) / placed.length : 0;

  const cols = new Map<number, PNode[]>();
  let maxD = 0;
  for (const n of un) {
    const d = depth.get(n)!;
    maxD = Math.max(maxD, d);
    if (!cols.has(d)) cols.set(d, []);
    cols.get(d)!.push(n);
  }
  for (const [d, col] of cols) {
    col.forEach((n, i) => {
      n.x = cx + (d - maxD / 2) * 120 + (Math.random() - 0.5) * 10;
      n.y = cy + (i - (col.length - 1) / 2) * 110 + (Math.random() - 0.5) * 10;
      n.placed = true;
    });
  }
}

/** One step of force-directed relaxation for nodes that are not fixed. */
function relax(net: Net): void {
  const ns = net.nodes;
  if (!ns.length) return;

  for (let i = 0; i < ns.length; i++) {
    for (let j = i + 1; j < ns.length; j++) {
      const a = ns[i], b = ns[j];
      let dx = b.x - a.x, dy = b.y - a.y;
      const d2 = Math.max(dx * dx + dy * dy, 100);
      const d = Math.sqrt(d2);
      const f = 9000 / d2;
      dx /= d; dy /= d;
      a.vx -= dx * f; a.vy -= dy * f;
      b.vx += dx * f; b.vy += dy * f;
    }
  }
  for (const a of net.arcs) {
    const A = a.from, B = a.to;
    const dx = B.x - A.x, dy = B.y - A.y;
    const d = Math.hypot(dx, dy) || 1;
    const f = (d - 120) * 0.02;
    A.vx += dx / d * f; A.vy += dy / d * f;
    B.vx -= dx / d * f; B.vy -= dy / d * f;
    if (dx < 80) { const g = (80 - dx) * 0.006; A.vx -= g; B.vx += g; } // gentle left→right flow
  }

  const cx = ns.reduce((s, n) => s + n.x, 0) / ns.length;
  const cy = ns.reduce((s, n) => s + n.y, 0) / ns.length;
  for (const n of ns) {
    if (n.fixed || (drag && drag.n === n && drag.moved)) { n.vx = n.vy = 0; continue; }
    n.vx += (cx - n.x) * 0.002;
    n.vy += (cy - n.y) * 0.002;
    n.vx *= 0.8; n.vy *= 0.8;
    const sp = Math.hypot(n.vx, n.vy);
    if (sp > 20) { n.vx *= 20 / sp; n.vy *= 20 / sp; }
    n.x += n.vx; n.y += n.vy;
  }
}

// ---------------------------------------------------------------------------
//  Semantics
// ---------------------------------------------------------------------------

function isEnabled(t: PNode): boolean {
  for (const a of t.inputs) {
    if (a.kind === 'inhibitor') { if (a.from.tokens >= a.w) return false; }
    else if (a.from.tokens < a.w) return false;
  }
  const delta = new Map<PNode, number>();
  for (const a of t.inputs) if (a.kind === 'normal') delta.set(a.from, (delta.get(a.from) ?? 0) - a.w);
  for (const a of t.outputs) delta.set(a.to, (delta.get(a.to) ?? 0) + a.w);
  for (const [p, dv] of delta) if (p.tokens + dv > p.cap) return false;
  return true;
}

const transitionsOf = (): PNode[] => net ? net.nodes.filter(n => n.kind === 'trans') : [];
const enabledTransitions = (): PNode[] => transitionsOf().filter(isEnabled);
// ===========================================================================
//  Undonete — composable, command-based undo/redo.
//  A TypeScript port of the design of github.com/tothambrus11/undonete-swift:
//  a command type executes an instruction once and returns a "done" command that can be
//  undone / redone; composite commands run sub-commands through an executor and roll back
//  everything they did if one of them fails.
// ===========================================================================

/** An executed command: can be undone and redone. */
interface Command<M> {
  readonly label: string;
  undo(model: M): void;
  redo(model: M): void;
}

/** A kind of command: executes an instruction for the first time, capturing what undo/redo need. */
interface CommandType<M, I> {
  execute(instruction: I, model: M): { done: Command<M>; hadEffect: boolean };
}

interface CommandManager<M> {
  execute<I>(type: CommandType<M, I>, instruction: I, model: M): { done: Command<M>; hadEffect: boolean };
}

/** Linear undo/redo history. Only commands that had an effect are recorded. */
class LinearCommandManager<M> implements CommandManager<M> {
  private undoStack: Command<M>[] = [];
  private redoStack: Command<M>[] = [];

  execute<I>(type: CommandType<M, I>, instruction: I, model: M): { done: Command<M>; hadEffect: boolean } {
    const result = type.execute(instruction, model);
    if (result.hadEffect) {
      this.undoStack.push(result.done);
      this.redoStack = [];
    }
    return result;
  }

  undo(model: M): Command<M> | null {
    const done = this.undoStack.pop();
    if (!done) return null;
    done.undo(model);
    this.redoStack.push(done);
    return done;
  }

  redo(model: M): Command<M> | null {
    const done = this.redoStack.pop();
    if (!done) return null;
    done.redo(model);
    this.undoStack.push(done);
    return done;
  }

  clear(): void { this.undoStack = []; this.redoStack = []; }
  get canUndo(): boolean { return this.undoStack.length > 0; }
  get canRedo(): boolean { return this.redoStack.length > 0; }
}

/** Collects the sub-commands executed by a composite command. */
class CommandExecutor<M> implements CommandManager<M> {
  private stack: Command<M>[] = [];

  execute<I>(type: CommandType<M, I>, instruction: I, model: M): { done: Command<M>; hadEffect: boolean } {
    const result = type.execute(instruction, model);
    if (result.hadEffect) this.stack.push(result.done);
    return result;
  }

  extractUndoStack(): Command<M>[] {
    const stack = this.stack;
    this.stack = [];
    return stack;
  }

  undoAll(model: M): void {
    for (let i = this.stack.length - 1; i >= 0; i--) this.stack[i].undo(model);
    this.stack = [];
  }
}

interface CompositeInstruction<M> {
  label: string;
  run: (model: M, executor: CommandExecutor<M>) => void;
}

/** Transactional composite: its sub-commands form one undo step; a failure rolls all of them back. */
class CompositeCommand<M> implements Command<M> {
  private constructor(readonly label: string, private readonly children: Command<M>[]) {}

  static execute<M>(instruction: CompositeInstruction<M>, model: M): { done: Command<M>; hadEffect: boolean } {
    const executor = new CommandExecutor<M>();
    try {
      instruction.run(model, executor);
    } catch (error) {
      executor.undoAll(model);
      throw error;
    }
    const children = executor.extractUndoStack();
    return { done: new CompositeCommand(instruction.label, children), hadEffect: children.length > 0 };
  }

  undo(model: M): void {
    for (let i = this.children.length - 1; i >= 0; i--) this.children[i].undo(model);
  }

  redo(model: M): void {
    for (const child of this.children) child.redo(model);
  }
}

/** A reusable composite command defined by how it is composed (Undonete's `CompositeActor`). */
interface CompositeActor<M, I> {
  label(instruction: I): string;
  compositeExecute(instruction: I, model: M, executor: CommandExecutor<M>): void;
}

function compositeFromActor<M, I>(actor: CompositeActor<M, I>): CommandType<M, I> {
  return {
    execute: (instruction, model) => CompositeCommand.execute<M>({
      label: actor.label(instruction),
      run: (m, executor) => actor.compositeExecute(instruction, m, executor),
    }, model),
  };
}

// ===========================================================================
//  The project model and its primitive commands
// ===========================================================================

/** The run (extrinsic state): the recorded sequence s, its start marking m and the replay cursor. */
interface RunState {
  seq: string[];
  start: Map<string, number>;
  recording: boolean;
  cursorStep: number | null;
}

/**
 * The project: the net's code (intrinsic, including the layout) and the run (extrinsic: the
 * marking m and the recording). Commands only touch the project through this interface.
 */
interface NetSelection { nodes: Set<string>; arcs: Set<string> }

interface Project {
  selection(): NetSelection;
  setSelection(s: NetSelection): void;
  source(): string;
  setSource(src: string): void;
  marking(): Map<string, number>;
  setMarking(m: Map<string, number>): void;
  run(): RunState;
  setRun(r: RunState): void;
}

const currentMarking = (): Map<string, number> =>
  new Map((net?.nodes ?? []).filter(n => n.kind === 'place').map(n => [n.name, n.tokens]));
const initMarking = (): Map<string, number> =>
  new Map((net?.nodes ?? []).filter(n => n.kind === 'place').map(n => [n.name, n.init]));
const sameMap = (a: Map<string, number>, b: Map<string, number>): boolean =>
  a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

const project: Project = {
  selection: () => ({ nodes: new Set(selNodes), arcs: new Set(selArcs) }),
  setSelection(sel) {
    selNodes = new Set(sel.nodes);
    selArcs = new Set(sel.arcs);
    renderHighlight();
  },
  source: () => modelSrc,
  setSource(src) {
    modelSrc = src;
    showSource(src);
    reparse(freshBuild);
    freshBuild = false;
  },
  marking: currentMarking,
  setMarking(m) {
    anim = null;
    for (const n of net?.nodes ?? []) if (n.kind === 'place') n.tokens = m.get(n.name) ?? n.init;
    matKey = '';
  },
  run: () => ({ seq: [...sequence], start: new Map(seqStart), recording, cursorStep }),
  setRun(r) {
    sequence = [...r.seq];
    seqStart = new Map(r.start);
    recording = r.recording;
    cursorStep = r.cursorStep;
    matKey = '';
  },
};

const NO_EFFECT: Command<Project> = { label: '', undo() { /* nothing */ }, redo() { /* nothing */ } };

/** Replace the code. Keeps the marking of places that still exist (it is captured for undo/redo). */
const EditSource: CommandType<Project, string> = {
  execute(next, model) {
    const before = model.source();
    if (next === before) return { done: NO_EFFECT, hadEffect: false };
    const markBefore = model.marking();
    model.setSource(next);
    const markAfter = model.marking();
    return {
      hadEffect: true,
      done: {
        label: 'Edit the code',
        undo: m => { m.setSource(before); m.setMarking(markBefore); },
        redo: m => { m.setSource(next); m.setMarking(markAfter); },
      },
    };
  },
};

/** Set the current marking m. */
const SetMarking: CommandType<Project, Map<string, number>> = {
  execute(next, model) {
    const before = model.marking();
    const after = new Map(next);
    if (sameMap(before, after)) return { done: NO_EFFECT, hadEffect: false };
    model.setMarking(after);
    return {
      hadEffect: true,
      done: { label: 'Change the marking', undo: m => m.setMarking(before), redo: m => m.setMarking(after) },
    };
  },
};

const sameSet = (a: Set<string>, b: Set<string>): boolean => a.size === b.size && [...a].every(x => b.has(x));

/** Describes a selection for undo/redo messages. */
function describeSelection(s: NetSelection): string {
  const names = [...s.nodes];
  const k = names.length + s.arcs.size;
  if (k === 0) return 'Clear the selection';
  if (!s.arcs.size && names.length <= 3) return `Select ${names.join(', ')}`;
  return `Select ${k} item${k === 1 ? '' : 's'}`;
}

/** Change the selection (part of the project, so it is undone/redone with everything else). */
const SetSelection: CommandType<Project, { nodes: Iterable<string>; arcs: Iterable<string> }> = {
  execute(next, model) {
    const before = model.selection();
    const after: NetSelection = { nodes: new Set(next.nodes), arcs: new Set(next.arcs) };
    if (sameSet(before.nodes, after.nodes) && sameSet(before.arcs, after.arcs)) return { done: NO_EFFECT, hadEffect: false };
    model.setSelection(after);
    return {
      hadEffect: true,
      done: { label: describeSelection(after), undo: m => m.setSelection(before), redo: m => m.setSelection(after) },
    };
  },
};

/** Set the selection — one undo step of its own, or part of the composite being built. */
/** (Not called `select`: p5's global mode already defines a global `select`.) */
function changeSelection(nodes: Iterable<string>, arcs: Iterable<string> = []): void {
  exec(SetSelection, { nodes, arcs });
}

/** Change (part of) the run: recording, sequence, start marking, cursor. */
const SetRun: CommandType<Project, Partial<RunState>> = {
  execute(patch, model) {
    const before = model.run();
    const after: RunState = { ...before, ...patch };
    const same = before.recording === after.recording && before.cursorStep === after.cursorStep &&
      before.seq.join(',') === after.seq.join(',') && sameMap(before.start, after.start);
    if (same) return { done: NO_EFFECT, hadEffect: false };
    model.setRun(after);
    return { hadEffect: true, done: { label: 'Change the run', undo: m => m.setRun(before), redo: m => m.setRun(after) } };
  },
};

// --- the history and transactions ------------------------------------------------

const commandHistory = new LinearCommandManager<Project>();
let executor: CommandExecutor<Project> | null = null; // the composite currently being built, if any
const CompositeType = CompositeCommand as unknown as CommandType<Project, CompositeInstruction<Project>>;

/** Executes a command — inside the current composite if there is one, else as its own history step. */
function exec<I>(type: CommandType<Project, I>, instruction: I): boolean {
  return (executor ?? commandHistory).execute(type, instruction, project).hadEffect;
}

/**
 * Runs `body` as one composite command (one undo step, rolled back as a whole if it throws).
 * Nested transactions become nested composites of the enclosing one.
 */
function transaction(label: string, body: () => void): boolean {
  const nested = executor !== null;
  try {
    exec(CompositeType, {
      label,
      run: (_model, ex) => {
        const outer = executor;
        executor = ex;
        try { body(); } finally { executor = outer; }
      },
    });
    return true;
  } catch (error) {
    if (nested) throw error; // let the enclosing composite roll back too
    toast(`${label} failed and was rolled back: ${(error as Error).message}`, 'warn');
    return false;
  }
}

/** Runs a reusable composite (a `CompositeActor`) as a history step or inside the current composite. */
function execActor<I>(actor: CommandType<Project, I>, instruction: I): boolean {
  try {
    return exec(actor, instruction);
  } catch (error) {
    if (executor) throw error;
    toast(`Failed and rolled back: ${(error as Error).message}`, 'warn');
    return false;
  }
}

/**
 * A change to the code. While the run is untouched (m = m₀) the marking follows the new m₀;
 * a recording that no longer explains the marking is stopped. All of it is one undo step.
 */
function applySource(next: string, label = 'Edit the net'): void {
  if (next === modelSrc) return;
  transaction(label, () => {
    const pristine = !!net && net.nodes.every(n => n.kind !== 'place' || n.tokens === n.init);
    exec(EditSource, next);
    if (pristine && net) exec(SetMarking, initMarking());
    if (recording && !stateEquationHolds()) {
      exec(SetRun, { recording: false });
      toast('■ Recording stopped: the net was edited', 'warn');
    }
  });
}

function undo(): void {
  replay = null;
  const done = commandHistory.undo(project);
  toast(done ? `↶ Undo: ${done.label}` : 'Nothing to undo', 'info');
}

function redo(): void {
  replay = null;
  const done = commandHistory.redo(project);
  toast(done ? `↷ Redo: ${done.label}` : 'Nothing to redo', 'info');
}

// ===========================================================================
//  Run operations (all through commands)
// ===========================================================================

function startRecording(): void {
  if (!net) return;
  replay = null;
  transaction('Start recording', () =>
    exec(SetRun, { seq: [], start: currentMarking(), recording: true, cursorStep: 0 }));
  toast('● Recording — fire transitions on the canvas', 'rec');
  if (mode !== 'select') setMode('select');
}

function stopRecording(): void {
  if (!recording) return;
  transaction('Stop recording', () => exec(SetRun, { recording: false }));
  toast(`■ Recording stopped — ${sequence.length} firing${sequence.length === 1 ? '' : 's'} recorded`, 'info');
}

function clearRecording(): void {
  replay = null;
  transaction('Clear the recording', () =>
    exec(SetRun, { seq: [], start: new Map(), recording: false, cursorStep: null }));
  toast('Recording cleared', 'info');
}

/** Is t fireable from marking m (by place name)? Same rules as isEnabled. */
function enabledIn(t: PNode, m: Map<string, number>): boolean {
  const tok = (p: PNode): number => m.get(p.name) ?? p.init;
  for (const a of t.inputs) {
    if (a.kind === 'inhibitor') { if (tok(a.from) >= a.w) return false; }
    else if (tok(a.from) < a.w) return false;
  }
  const delta = new Map<PNode, number>();
  for (const a of t.inputs) if (a.kind === 'normal') delta.set(a.from, (delta.get(a.from) ?? 0) - a.w);
  for (const a of t.outputs) delta.set(a.to, (delta.get(a.to) ?? 0) + a.w);
  for (const [p, dv] of delta) if (tok(p) + dv > p.cap) return false;
  return true;
}

/** The marking after firing t from m, and the one halfway (inputs consumed, outputs not yet produced). */
function firingResult(t: PNode, m: Map<string, number>): { mid: Map<string, number>; after: Map<string, number> } {
  const mid = new Map(m);
  for (const a of t.inputs) if (a.kind === 'normal') mid.set(a.from.name, (mid.get(a.from.name) ?? 0) - a.w);
  const after = new Map(mid);
  for (const a of t.outputs) after.set(a.to.name, (after.get(a.to.name) ?? 0) + a.w);
  return { mid, after };
}

function recordingStart(): Map<string, number> {
  return new Map((net?.nodes ?? []).filter(n => n.kind === 'place').map(n => [n.name, seqStart.get(n.name) ?? n.init]));
}

function startReplay(): void {
  if (!net || !sequence.length) return;
  transaction('Start the replay', () => {
    if (recording) exec(SetRun, { recording: false });
    exec(SetMarking, recordingStart());
    exec(SetRun, { cursorStep: 0 });
  });
  replay = { i: 0, next: millis() + 500 };
  toast(`▶ Replaying ${sequence.length} firing${sequence.length === 1 ? '' : 's'} from m`, 'info');
  if (mode !== 'select') setMode('select');
}

function stopReplay(msg = '⏹ Replay stopped'): void {
  if (!replay) return;
  replay = null;
  toast(msg, 'info');
}

function replayTick(): void {
  if (!replay || !net) return;
  const gap = Math.max(180, animDur() * 0.5);
  if (anim) { replay.next = millis() + gap; return; }
  if (millis() < replay.next) return;
  if (replay.i >= sequence.length) {
    replay = null;
    toast('✓ Replay finished — the canvas shows m′', 'ok');
    return;
  }
  const name = sequence[replay.i];
  const t = net.byName.get(name);
  if (!t || t.kind !== 'trans' || !isEnabled(t)) {
    const why = t && t.kind === 'trans' ? `: ${whyNotFireable(t).join('; ')}` : ' (it no longer exists)';
    if (t) t.flashBad = 1;
    replay = null;
    toast(`Replay stopped at step ${(cursorStep ?? 0) + 1}: ${name} is not fireable${why}`, 'warn');
    return;
  }
  const r = replay;
  fire(t, true);
  r.i++;
  r.next = millis() + gap;
}

/** Shows the marking after the first k firings of the recording (one undo step). */
function jumpToStep(k: number): void {
  if (!net || recording) return;
  replay = null;
  let m = recordingStart();
  let reached = 0;
  let last: PNode | null = null;
  for (let i = 0; i < k; i++) {
    const t = net.byName.get(sequence[i]);
    if (!t || t.kind !== 'trans' || !enabledIn(t, m)) {
      toast(`Step ${i + 1} (${sequence[i]}) is not fireable here — showing the marking after step ${i}`, 'warn');
      break;
    }
    m = firingResult(t, m).after;
    reached = i + 1;
    last = t;
  }
  transaction(reached === 0 ? 'Show the start marking m' : `Show step ${reached}`, () => {
    exec(SetMarking, m);
    exec(SetRun, { cursorStep: reached });
  });
  if (last) last.flash = 1;
  if (mode !== 'select') setMode('select');
  if (reached === k) {
    toast(k === 0 ? 'Showing m, the marking where the recording starts' : `Showing the marking after step ${k} (${sequence[k - 1]})`, 'info');
  }
}

/** Why a transition is not fireable from the current marking. */
function whyNotFireable(t: PNode): string[] {
  const out: string[] = [];
  for (const a of t.inputs) {
    const p = a.from;
    if (a.kind === 'inhibitor') {
      if (p.tokens >= a.w) out.push(`${p.name} must hold fewer than ${a.w} (inhibitor arc) but has ${p.tokens}`);
    } else if (p.tokens < a.w) {
      out.push(`${p.name} has ${p.tokens} token${p.tokens === 1 ? '' : 's'}, needs ${a.w}`);
    }
  }
  if (!out.length) {
    const delta = new Map<PNode, number>();
    for (const a of t.inputs) if (a.kind === 'normal') delta.set(a.from, (delta.get(a.from) ?? 0) - a.w);
    for (const a of t.outputs) delta.set(a.to, (delta.get(a.to) ?? 0) + a.w);
    for (const [p, dv] of delta) if (p.tokens + dv > p.cap) out.push(`${p.name} would exceed its capacity ${p.cap}`);
  }
  return out;
}

/** Fires t: one command (marking + recording); the token animation is only a view on top of it. */
function fire(t: PNode, fromReplay = false): boolean {
  if (!isEnabled(t)) {
    t.flashBad = 1;
    toast(`${t.name} is not fireable: ${whyNotFireable(t).join('; ')}`, 'warn');
    return false;
  }
  if (replay && !fromReplay) stopReplay('⏹ Replay stopped (you fired a transition)');
  const { mid, after } = firingResult(t, currentMarking());
  const ok = transaction(fromReplay ? `Replay ${t.name}` : `Fire ${t.name}`, () => {
    exec(SetMarking, after);
    if (recording) exec(SetRun, { seq: [...sequence, t.name], cursorStep: sequence.length + 1 });
    else if (fromReplay) exec(SetRun, { cursorStep: (cursorStep ?? 0) + 1 });
    else exec(SetRun, { cursorStep: null }); // the canvas left the recorded path
  });
  if (!ok) return false;
  t.flash = 1;
  const dur = animDur();
  if (dur >= 30) anim = { t, phase: 0, start: millis(), dur, mid };
  return true;
}

/** m := m₀: back to the initial marking from the code. */
function resetMarking(): void {
  replay = null;
  transaction('Reset m := m₀', () => {
    if (recording) exec(SetRun, { recording: false });
    exec(SetMarking, initMarking());
    exec(SetRun, { cursorStep: null });
  });
  toast('⟲ m := m₀: back to the initial marking', 'info');
}

// ---------------------------------------------------------------------------
//  State
// ---------------------------------------------------------------------------

type El = ReturnType<typeof createDiv>;

interface UI {
  src: El;
  hl: El;
  err: El;
  modeButtons: Map<Mode, El>;
}

let net: Net | null = null;
let lastParse: ParseResult = { decls: new Map(), arcs: [], errors: [] };
let anim: FireAnim | null = null;
let recording = false;
let replay: { i: number; next: number } | null = null;  // replaying the recorded sequence
let cursorStep: number | null = null;  // the canvas shows the marking after this many recorded steps
let sequence: string[] = [];                  // firing sequence s since Reset / load / manual token change
let seqStart = new Map<string, number>();      // marking m that s starts from
let netVersion = 0;
let lastAuto = 0;
let drag: Drag | null = null;
let mode: Mode = 'select';
let selNodes = new Set<string>();   // selected nodes (by name)
let selArcs = new Set<string>();    // selected arcs (by arcKey)
let marquee: { sx: number; sy: number; ctrl: boolean; baseNodes: Set<string>; baseArcs: Set<string>; moved: boolean } | null = null;
let arcDraft: PNode | null = null;
let arcByKey = false; // arc started with the A key: finish with A or a click on the target
let pan: { sx: number; sy: number; ox: number; oy: number; moved: boolean } | null = null;
let userView = false;  // the user zoomed/panned: stop auto-fitting until "Fit view"
let modelSrc = '';     // the code as the project model has it (the editor may hold uncommitted typing)
let freshBuild = false; // the next build of the net starts from scratch (loading an example)
let fitUntil = 0; // the view re-fits until this time

let toastBox: HTMLDivElement | null = null;

/** Short feedback message at the bottom of the canvas. */
function toast(msg: string, kind: 'info' | 'ok' | 'warn' | 'rec' = 'info'): void {
  if (!toastBox) {
    toastBox = document.createElement('div');
    toastBox.className = 'pn-toasts';
    document.body.appendChild(toastBox);
  }
  while (toastBox.children.length >= 3) toastBox.firstElementChild!.remove();
  const el = document.createElement('div');
  el.className = `pn-toast ${kind}`;
  el.textContent = msg;
  toastBox.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  window.setTimeout(() => { el.classList.remove('show'); window.setTimeout(() => el.remove(), 250); },
    kind === 'warn' ? 4200 : 2600);
}

/** Smoothly fit the view to the net over the next moment. */
function requestFit(): void {
  userView = false;
  fitUntil = millis() + 900;
}
const view = { s: 1, ox: 0, oy: 0 };
let ui: UI;
let canvasEl: HTMLCanvasElement;
let parseTimer: number | undefined;

/** Duration of each half of the firing animation (fixed; the former speed slider at 90%). */
const ANIM_MS = 75;
const animDur = (): number => ANIM_MS;
const currentSource = (): string => String(ui.src.value());

// ---------------------------------------------------------------------------
//  UI
// ---------------------------------------------------------------------------

/** Append inline CSS (p5's one-argument .style() is typed as a getter). */
function css(el: El, rules: string): El {
  el.elt.style.cssText += rules;
  return el;
}

const EDITOR_FONT = '13px/1.5 Menlo, Consolas, "DejaVu Sans Mono", monospace';

const STYLE = `
  .pn-hl, .pn-src { position:absolute; inset:0; margin:0; box-sizing:border-box; padding:8px;
    border:1px solid transparent; border-radius:6px; font:${EDITOR_FONT}; tab-size:2;
    white-space:pre; overflow:hidden; letter-spacing:0; }
  .pn-hl { background:#12191b; color:#e6f0f0; pointer-events:none; border-color:#3a4a50; }
  .pn-src { background:transparent; color:transparent; caret-color:#fff; resize:none; outline:none; overflow:auto; }
  .pn-src::selection { background:rgba(130,170,255,.35); color:transparent; }
  .pn-src:focus { border-color:#2f8f88; }
  .hl-c { color:#6b7d80; font-style:italic; }
  .hl-k { color:#c792ea; font-weight:bold; }
  .hl-o { color:#82aaff; }
  .hl-n { color:#f78c6c; }
  .hl-a { color:#89ddff; font-weight:bold; }
  .hl-p { color:#7fdbca; }
  .hl-t { color:#ffcb6b; }
  .hl-u { color:#ff5370; text-decoration:underline wavy #ff5370; }
  .hl-err { background:rgba(255,83,112,.18); display:inline-block; min-width:100%; }
  .hl-src { background:rgba(80,140,255,.28); display:inline-block; min-width:100%; }
  .hl-sel { background:rgba(240,130,20,.2); display:inline-block; min-width:100%; }
  .pn-btn { padding:5px 10px; border:1px solid #cfd8d8; border-radius:6px; background:#fff; color:#1f2a2e;
    cursor:pointer; font:12.5px Helvetica, Arial, sans-serif; }
  .pn-btn:hover { border-color:#2f8f88; }
  .pn-mat { position:absolute; top:84px; right:16px; width:540px; height:min(640px, calc(100vh - 140px));
    min-width:280px; min-height:160px; display:none; flex-direction:column; background:#fff; border:1px solid #cfd8d8;
    border-radius:10px; box-shadow:0 10px 32px rgba(0,0,0,.18); font:12.5px Helvetica, Arial, sans-serif;
    color:#1f2a2e; resize:both; overflow:hidden; z-index:5; }
  .pn-mat.open { display:flex; }
  .pn-mat-head { display:flex; align-items:center; gap:8px; padding:8px 8px 8px 14px; background:#1f2a2e; color:#fff;
    cursor:move; user-select:none; }
  .pn-mat-head b { flex:1; font-size:13px; }
  .pn-mat-x { background:none; border:0; color:#fff; font-size:18px; line-height:1; cursor:pointer; padding:0 6px; }
  .pn-mat-body { overflow:auto; padding:4px 14px 14px; flex:1; }
  .pn-mat h4 { margin:14px 0 5px; font-size:12.5px; }
  .pn-mat h4 span { font-weight:normal; color:#7a8a8c; }
  .pn-mat table { border-collapse:collapse; font:12px Menlo, Consolas, monospace; }
  .pn-mat th, .pn-mat td { padding:3px 8px; text-align:center; border:1px solid #e3e9e9; }
  .pn-mat th { color:rgb(10,120,105); font-weight:600; background:#f6f8f8; }
  .pn-mat th.corner { background:#fff; border-color:#fff #e3e9e9 #e3e9e9 #fff; color:#9aa9ab; font-weight:normal; }
  .pn-mat td.z { color:#b9c3c4; }
  .pn-mat td.neg { color:#c0392b; }
  .pn-mat td.pos { color:#1f7a3d; }
  .pn-mat td.ok { color:#1f7a3d; }
  .pn-mat td.bad { color:#c0392b; font-weight:bold; }
  .pn-mat [data-id] { cursor:help; }
  .pn-mat .hov { background:#2d6ee6 !important; color:#fff !important; }
  .pn-mat .src { background:#d6e4ff !important; }
  .pn-mat .seq { font:12px Menlo, Consolas, monospace; color:#33484b; margin:2px 0 6px; word-break:break-word; }
  .pn-mat .note { color:#7a8a8c; font-size:11.5px; margin-top:12px; line-height:1.45; }
  .arr { display:inline-block; position:relative; }
  .arr > span { position:absolute; left:50%; transform:translateX(-50%); top:-0.6em; font-size:.85em; line-height:1; font-weight:normal; }
  .vec { font-weight:bold; }
  .pn-mat h4 { line-height:1.9; }
  .pn-mat sub { font-size:.75em; }
  .pn-mat .part { margin:16px -14px 4px; padding:5px 14px; background:#eef3f3; color:#1f2a2e; font-size:11.5px;
    border-top:1px solid #dfe7e8; border-bottom:1px solid #dfe7e8; }
  .pn-mat .part:first-child, .pn-mat details > .part { margin-top:0; }
  .pn-mat summary.part { cursor:pointer; list-style:none; }
  .pn-mat summary.part::before { content:'▾ '; color:#7a8a8c; }
  .pn-mat details:not([open]) > summary.part::before { content:'▸ '; }
  .pn-mat .part span { font-weight:bold; text-transform:uppercase; letter-spacing:.06em; margin-right:6px; }
  .pn-mat .part.run { background:#fdf0ef; border-color:#f3d6d2; }
  .pn-mat .rec-bar { display:flex; gap:6px; margin:4px 0 6px; }
  .pn-mat .rec-bar .pn-btn:disabled { opacity:.4; cursor:default; }
  .pn-mat .rec-bar .rec-on { background:#c62828; border-color:#c62828; color:#fff; }
  .pn-mat .status { margin:2px 0 6px; color:#33484b; }
  .pn-mat .rec-dot { display:inline-block; width:9px; height:9px; border-radius:50%; background:#c62828; margin-right:6px;
    animation:pnpulse 1s ease-in-out infinite; vertical-align:middle; }
  @keyframes pnpulse { 50% { opacity:.25; } }
  .pn-mat .chips { display:flex; flex-wrap:wrap; align-items:center; gap:4px; margin:4px 0 8px; }
  .pn-mat .chip { font:12px Menlo, Consolas, monospace; padding:3px 7px; border:1px solid #cfd8d8; border-radius:12px;
    background:#fff; cursor:pointer; color:#1f2a2e; }
  .pn-mat .chip small { color:#9aa9ab; margin-right:4px; font-size:10px; }
  .pn-mat .chip.start { font-weight:bold; }
  .pn-mat .chip.cur { background:#1f2a2e; color:#fff; border-color:#1f2a2e; }
  .pn-mat .chip.cur small { color:#9fb3b5; }
  .pn-mat .chip.next { border-style:dashed; color:#c62828; cursor:default; }
  .pn-mat .sep { color:#9aa9ab; }
  .pn-mat .explain, .pn-mat .legend { color:#33484b; margin:4px 0 8px; line-height:1.45; }
  .pn-mat .legend { color:#7a8a8c; font-size:11.5px; }
  .pn-mat .eq { display:flex; align-items:flex-start; gap:8px; overflow-x:auto; padding-bottom:4px; }
  .pn-mat .eq .op { align-self:center; font:18px Menlo, Consolas, monospace; color:#33484b; }
  .pn-mat td.res { font-weight:bold; }
  .pn-mat .check { margin:6px 0 0; color:#33484b; }
  .pn-mat .check.ok { color:#1f7a3d; }
  .pn-mat .check.bad { color:#c0392b; font-weight:bold; }
  .pn-tip { position:fixed; z-index:10; pointer-events:none; background:#1f2a2e; color:#e6f0f0;
    font:12px/1.55 Menlo, Consolas, monospace; padding:8px 11px; border-radius:6px; white-space:pre;
    box-shadow:0 4px 14px rgba(0,0,0,.25); display:none; }
  .pn-toasts { position:fixed; bottom:44px; left:calc(${PANEL_W}px + (100vw - ${PANEL_W}px) / 2); transform:translateX(-50%);
    display:flex; flex-direction:column; align-items:center; gap:6px; z-index:20; pointer-events:none; }
  .pn-toast { background:#1f2a2e; color:#fff; padding:7px 14px; border-radius:8px; font:13px Helvetica, Arial, sans-serif;
    box-shadow:0 4px 16px rgba(0,0,0,.2); opacity:0; transform:translateY(8px); transition:opacity .2s, transform .2s;
    max-width:min(640px, 70vw); text-align:center; }
  .pn-toast.show { opacity:1; transform:none; }
  .pn-toast.warn { background:#b23a2a; }
  .pn-toast.ok { background:#1f7a3d; }
  .pn-toast.rec { background:#c62828; }
  .pn-check { display:flex; align-items:center; gap:5px; padding:0 6px; color:#1f2a2e; cursor:pointer;
    font:12.5px Helvetica, Arial, sans-serif; user-select:none; }
  .pn-check input { accent-color:#2f8f88; margin:0; cursor:pointer; }
  .pn-btn.on { background:#1f2a2e; border-color:#1f2a2e; color:#fff; }
`;

function setup(): void {
  canvasEl = createCanvas(windowWidth, windowHeight).elt as HTMLCanvasElement;
  canvasEl.addEventListener('contextmenu', e => e.preventDefault()); // right-click removes tokens
  // middle button pans the canvas: suppress the browser's autoscroll / paste-on-middle-click
  canvasEl.addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); });
  canvasEl.addEventListener('auxclick', e => { if (e.button === 1) e.preventDefault(); });
  // Safari reports trackpad pinches as gesture events instead of ctrl+wheel
  let gestureScale = 1;
  type Gesture = Event & { scale: number };
  canvasEl.addEventListener('gesturestart', e => { e.preventDefault(); gestureScale = 1; });
  canvasEl.addEventListener('gesturechange', e => {
    e.preventDefault();
    const g = e as Gesture;
    zoomAt(mouseX, mouseY, g.scale / gestureScale);
    gestureScale = g.scale;
  });
  document.body.style.margin = '0';
  document.body.style.overflow = 'hidden';
  textFont('sans-serif');
  createElement('style', STYLE);
  ui = buildUI();
  setMode('select');
  loadSource(Object.values(EXAMPLES)[0]);
  commandHistory.clear();
}

function windowResized(): void {
  resizeCanvas(windowWidth, windowHeight);
  requestFit();
}

function buildUI(): UI {
  const panel = css(createDiv(), `
    position:absolute; left:0; top:0; width:${PANEL_W}px; height:100%;
    box-sizing:border-box; padding:14px; display:flex; flex-direction:column; gap:8px;
    background:#1f2a2e; color:#dfe7e8; font:13px Helvetica, Arial, sans-serif;`);
  const child = (el: El, rules = '', parent: El = panel): El => css(el.parent(parent), rules);

  child(createDiv('<b style="font-size:17px">Petri net</b> <span style="opacity:.6">DSL, simulator &amp; editor</span>'));

  // examples
  const examples = child(createSelect(), 'padding:4px; font-size:13px');
  const select = examples.elt as HTMLSelectElement;
  select.add(new Option(EXAMPLE_PLACEHOLDER));
  for (const [group, items] of Object.entries(EXAMPLE_GROUPS)) {
    const og = document.createElement('optgroup');
    og.label = group;
    for (const k of Object.keys(items)) og.appendChild(new Option(k));
    select.appendChild(og);
  }
  select.addEventListener('change', () => {
    const k = select.value;
    if (k in EXAMPLES) void loadExample(EXAMPLES[k]);
    select.value = EXAMPLE_PLACEHOLDER;
    select.blur();
  });

  child(createDiv(`<div style="font-size:11px; letter-spacing:.06em; text-transform:uppercase; opacity:.6">
    Net <span style="text-transform:none; letter-spacing:0">— the model: places, transitions, arcs, initial marking m₀</span></div>`));

  // editor: highlighted <pre> under a transparent <textarea>
  const box = child(createDiv(), 'position:relative; flex:1; min-height:0');
  const hl = createElement('pre').parent(box).addClass('pn-hl');
  const src = createElement('textarea').parent(box).addClass('pn-src');
  const ta = src.elt as HTMLTextAreaElement;
  ta.spellcheck = false;
  ta.wrap = 'off';
  ta.addEventListener('scroll', syncScroll);
  ta.addEventListener('blur', () => { commitTyping(); syncLayout(); });
  ta.addEventListener('input', () => {
    renderHighlight();
    window.clearTimeout(parseTimer);
    parseTimer = window.setTimeout(commitTyping, 250);
  });
  ta.addEventListener('keydown', e => { // Tab inserts two spaces
    if (e.key !== 'Tab') return;
    e.preventDefault();
    ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end');
    ta.dispatchEvent(new Event('input'));
  });

  const err = child(createDiv(''), 'color:#ff8a80; white-space:pre-wrap; min-height:16px; font-size:12px');

  // simulation controls (run state: never written to the code)
  child(createDiv(`<div style="font-size:11px; letter-spacing:.06em; text-transform:uppercase; opacity:.6; margin-top:2px">
    Run <span style="text-transform:none; letter-spacing:0">— simulation state, not saved in the code</span></div>`));
  const row = child(createDiv(), 'display:flex; gap:6px');
  const btn = (label: string, fn: () => void): El =>
    child(createButton(label).mousePressed(fn),
      'flex:1; padding:6px 0; border:0; border-radius:5px; background:#2f8f88; color:white; cursor:pointer; font-size:13px',
      row);
  btn('⟲ Reset', () => resetMarking()).attribute('title', 'm := m₀: back to the initial marking from the code');
  btn('m₀ := m', opAdoptMarking).attribute('title', 'Write the current marking into the code as the new initial marking');


  child(createDiv(`<span style="opacity:.65; font-size:11.5px; line-height:1.5">
    <code>place p 3 cap 5 at x y</code> · <code>transition t</code><br>
    <code>a -> t -> b</code> · <code>a -2-> t</code> · <code>a, b -> t</code> · <code>p -o t</code><br>
    <b>At the cursor:</b> P place · T transition · A arc (A again or click the target; Shift = inhibitor) · D delete · right-click −1 token<br>
    <b>Select:</b> click a name or arc (Ctrl toggles) · drag a rectangle (Ctrl inverts) · Ctrl+A all · drag moves, Ctrl+drag clones<br>
    <b>View:</b> scroll or middle-drag to pan · pinch or Ctrl+scroll to zoom<br>
    <b>Keys:</b> V / Esc select · 1–4 tools · Z / Ctrl+Z undo · Shift+Z / Ctrl+Y redo (net and marking together) · M matrices</span>`));

  // mode toolbar over the canvas
  const bar = css(createDiv(), `position:absolute; top:10px; left:${PANEL_W + 12}px; right:12px; z-index:4;
    display:flex; gap:4px; flex-wrap:wrap; align-items:center;`);
  const modeButtons = new Map<Mode, El>();
  for (const m of MODES) {
    const b = createButton(m.label).parent(bar).addClass('pn-btn').mousePressed(() => setMode(m.id));
    b.attribute('title', `${m.hint} (key ${m.key})`);
    modeButtons.set(m.id, b);
  }
  css(createDiv(), 'width:12px').parent(bar);
  createButton('↶ Undo').parent(bar).addClass('pn-btn').mousePressed(undo)
    .attribute('title', 'Undo the last change — to the net or to the marking (Z, Ctrl/⌘+Z)');
  createButton('↷ Redo').parent(bar).addClass('pn-btn').mousePressed(redo)
    .attribute('title', 'Redo (Shift+Z, Ctrl/⌘+Shift+Z, Ctrl+Y)');
  css(createDiv(), 'width:8px').parent(bar);
  createButton('Auto-layout').parent(bar).addClass('pn-btn').mousePressed(() => { void opAutoLayout(); })
    .attribute('title', 'Lay the net out with ELK (layered) and write the positions into the code');
  createButton('Fit view').parent(bar).addClass('pn-btn').mousePressed(requestFit)
    .attribute('title', 'Zoom and pan so the whole net is visible');
  createButton('∑ Matrices').parent(bar).addClass('pn-btn').mousePressed(() => toggleMatrices())
    .attribute('title', 'Flow and incidence matrices, recording, characteristic vector and fundamental equation (M)');

  toolbarEl = bar.elt as HTMLElement;
  buildMatrixPane();
  return { src, hl, err, modeButtons };
}

function setMode(m: Mode): void {
  mode = m;
  arcDraft = null;
  for (const [id, b] of ui.modeButtons) {
    if (id === m) b.addClass('on'); else b.removeClass('on');
  }
  renderHighlight();
}


function syncScroll(): void {
  const ta = ui.src.elt as HTMLTextAreaElement;
  ui.hl.elt.scrollTop = ta.scrollTop;
  ui.hl.elt.scrollLeft = ta.scrollLeft;
}

// --- source management ------------------------------------------------------

function loadSource(src: string, label = 'Load example'): void {
  replay = null;
  transaction(label, () => {
    changeSelection([]);
    freshBuild = true;
    exec(EditSource, src);
    exec(SetMarking, initMarking());
    exec(SetRun, { seq: [], start: new Map(), recording: false, cursorStep: null });
    // the layout is part of the code: write positions for nodes that have none
    if (net && net.nodes.some(n => !n.hasAt)) exec(EditSource, bakeSource(modelSrc, net, { at: true, tokens: false }));
  });
  freshBuild = false;
  userView = false;
  updateView(true);
}

/** Puts the model's code into the editor (keeping scroll position and caret). */
function showSource(src: string): void {
  if (!ui) return;
  const ta = ui.src.elt as HTMLTextAreaElement;
  const before = ta.value;
  if (before === src) return;
  const focused = document.activeElement === ta;
  const caret = ta.selectionStart, end = ta.selectionEnd;
  let k = 0;
  while (k < before.length && k < src.length && before[k] === src[k]) k++;
  const shift = src.length - before.length;
  const { scrollTop, scrollLeft } = ta;
  ta.value = src;
  ta.scrollTop = scrollTop; ta.scrollLeft = scrollLeft;
  if (focused) ta.setSelectionRange(caret >= k ? caret + shift : caret, end >= k ? end + shift : end);
}

/** Typing in the editor becomes a command once it pauses (or the editor loses focus). */
function commitTyping(): void {
  window.clearTimeout(parseTimer);
  if (currentSource() !== modelSrc) applySource(currentSource(), 'Type in the code');
}

/** Rebuilds the net from the model's code. Does not change the marking or the run. */
function reparse(fresh = false): void {
  const parsed = parseNet(modelSrc);
  lastParse = parsed;
  if (parsed.errors.length) {
    const shown = parsed.errors.slice(0, 4).map(escapeHtml).join('\n');
    const more = parsed.errors.length > 4 ? `\n… ${parsed.errors.length - 4} more` : '';
    ui.err.html(shown + more);
    renderHighlight();
    return;
  }
  ui.err.html('');
  const built = buildNet(parsed, fresh ? null : net);
  net = built;
  if (fresh) for (let i = 0; i < 300; i++) relax(built); // settle nodes without a position
  netVersion++;
  renderHighlight();
}

// --- syntax highlighting ----------------------------------------------------

function escapeHtml(s: string): string {
  const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
  return s.replace(/[&<>]/g, c => map[c]);
}

function highlightCode(code: string, decls: Map<string, Decl>): string {
  const isDecl = DECL_RE.test(code);
  const re = /(\s+)|(-(?:\d+-)?>|-\d*o\b)|(-?\d+(?:\.\d+)?)|([A-Za-z_][\w']*)|(.)/g;
  const span = (cls: string, t: string): string => `<span class="${cls}">${escapeHtml(t)}</span>`;
  let out = '';
  let first = true;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    if (m[1]) { out += m[1]; continue; }
    if (m[2]) out += span('hl-a', m[2]);
    else if (m[3]) out += span('hl-n', m[3]);
    else if (m[4]) {
      const w = m[4];
      if (first && isDecl) out += span('hl-k', w);
      else if (isDecl && (w === 'at' || w === 'cap' || w === 'tokens')) out += span('hl-o', w);
      else {
        const d = decls.get(w);
        out += span(d ? (d.kind === 'place' ? 'hl-p' : 'hl-t') : 'hl-u', w);
      }
    } else out += escapeHtml(m[5]);
    first = false;
  }
  return out;
}

function renderHighlight(): void {
  if (!ui) return;
  const src = currentSource();
  const parsed = parseNet(src);
  const errLines = new Set(parsed.errors.map(e => Number(/^line (\d+)/.exec(e)?.[1])));
  const selLines = new Set<number>();
  const shown = shownSelection();
  for (const k of shown.nodes) { const d = parsed.decls.get(k); if (d) selLines.add(d.line); }
  for (const a of net?.arcs ?? []) if (shown.arcs.has(arcKey(a))) selLines.add(a.line);
  const srcLines = new Set(matHover?.lines ?? []);
  const html = src.split('\n').map((line, i) => {
    const [code, comment] = splitComment(line);
    let h = highlightCode(code, parsed.decls);
    if (comment) h += `<span class="hl-c">${escapeHtml(comment)}</span>`;
    if (errLines.has(i + 1)) return `<span class="hl-err">${h || ' '}</span>`;
    if (srcLines.has(i + 1)) return `<span class="hl-src">${h || ' '}</span>`;
    if (selLines.has(i + 1)) return `<span class="hl-sel">${h || ' '}</span>`;
    return h;
  }).join('\n');
  ui.hl.elt.innerHTML = html + '\n ';
  syncScroll();
}

// ---------------------------------------------------------------------------
//  Matrices: flow matrices F← / F→, incidence C, characteristic vector s
// ---------------------------------------------------------------------------

interface Mats {
  places: PNode[];
  trans: PNode[];
  pre: number[][];   // F← [I_P(p)][I_T(t)] = Δ←(t, p)
  post: number[][];  // F→ [I_P(p)][I_T(t)] = Δ→(t, p)
  C: number[][];
  sigma: number[];   // characteristic vector s [I_T(t)]
  m0: number[];      // marking m when s started [I_P(p)]
  cs: number[];      // C·s
  mc: number[];      // m′ = m + C·s
  ma: number[];      // marking on the canvas
}

/** What a hovered matrix entry was computed from. */
interface MatHover {
  cells: string[];
  arcs: Arc[];
  nodes: PNode[];
  lines: number[];
  tip: string;
}

let matOpen = false;
let netOpen = true; // the pane's Net section is expanded
let matKey = '';
let matHoverId: string | null = null;
let matHover: MatHover | null = null;
let matPane: HTMLDivElement;
let matBody: HTMLDivElement;
let matTip: HTMLDivElement;

function computeMats(n: Net): Mats {
  const places = n.nodes.filter(x => x.kind === 'place');
  const trans = n.nodes.filter(x => x.kind === 'trans');
  const pi = new Map(places.map((p, i) => [p, i]));
  const ti = new Map(trans.map((t, i) => [t, i]));
  const zero = (): number[][] => places.map(() => trans.map(() => 0));
  const pre = zero(), post = zero();
  for (const a of n.arcs) {
    if (a.kind !== 'normal') continue; // inhibitor arcs test, they don't move tokens
    if (a.from.kind === 'place') pre[pi.get(a.from)!][ti.get(a.to)!] += a.w;
    else post[pi.get(a.to)!][ti.get(a.from)!] += a.w;
  }
  const C = places.map((_, i) => trans.map((_, j) => post[i][j] - pre[i][j]));
  const sigma = trans.map(t => sequence.filter(x => x === t.name).length);
  const m0 = places.map(p => seqStart.get(p.name) ?? p.tokens);
  const cs = places.map((_, i) => trans.reduce((s, _, j) => s + C[i][j] * sigma[j], 0));
  const mc = places.map((_, i) => m0[i] + cs[i]);
  const ma = places.map(p => p.tokens);
  return { places, trans, pre, post, C, sigma, m0, cs, mc, ma };
}

function stateEquationHolds(): boolean {
  if (!net || anim) return true;
  if (sequence.some(name => net!.byName.get(name)?.kind !== 'trans')) return false;
  if (net.nodes.some(n => n.kind === 'place' && !seqStart.has(n.name))) return false;
  const m = computeMats(net);
  return m.mc.every((v, i) => v === m.ma[i]);
}

/**
 * Typesets the course notation in already-escaped HTML: F←/F→/Δ←/Δ→ get their arrow above the
 * letter, and the bold vector letters 𝐬 / 𝐦 become bold s / m.
 */
const mathify = (html: string): string => html
  .replace(/([FΔ])([←→])/g, '<span class="arr">$1<span>$2</span></span>')
  .replace(/𝐬/g, '<b class="vec">s</b>')
  .replace(/𝐦/g, '<b class="vec">m</b>');

const fmtNum = (v: number): string => (v < 0 ? `−${-v}` : String(v));
const paren = (v: number): string => (v < 0 ? `(${fmtNum(v)})` : String(v));

function buildMatrixPane(): void {
  matPane = document.createElement('div');
  matPane.className = 'pn-mat';
  matPane.innerHTML = `<div class="pn-mat-head"><b>∑ Matrices</b>
    <button class="pn-mat-x" title="Close (M)">×</button></div><div class="pn-mat-body"></div>`;
  document.body.appendChild(matPane);
  matBody = matPane.querySelector('.pn-mat-body') as HTMLDivElement;
  matTip = document.createElement('div');
  matTip.className = 'pn-tip';
  document.body.appendChild(matTip);

  (matPane.querySelector('.pn-mat-x') as HTMLButtonElement).addEventListener('click', () => toggleMatrices(false));

  // drag the pane by its header
  const head = matPane.querySelector('.pn-mat-head') as HTMLDivElement;
  head.addEventListener('pointerdown', e => {
    if ((e.target as Element).closest('.pn-mat-x')) return;
    const r = matPane.getBoundingClientRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    const move = (ev: PointerEvent): void => {
      matPane.style.left = `${Math.max(0, Math.min(window.innerWidth - 80, ev.clientX - dx))}px`;
      matPane.style.top = `${Math.max(0, Math.min(window.innerHeight - 40, ev.clientY - dy))}px`;
      matPane.style.right = 'auto';
    };
    const up = (): void => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  // hover → highlight sources + tooltip
  matBody.addEventListener('mousemove', e => {
    const cell = (e.target as Element).closest('[data-id]') as HTMLElement | null;
    const id = cell?.dataset.id ?? null;
    if (id !== matHoverId) setMatHover(id);
    if (matHover) placeTip(e.clientX, e.clientY);
  });
  matBody.addEventListener('mouseleave', () => setMatHover(null));
  matBody.addEventListener('click', e => {
    const target = e.target as Element;
    if (target.closest('summary.part')) { // collapse / expand the Net section
      e.preventDefault();
      netOpen = !netOpen;
      renderMatrices(true);
      return;
    }
    const action = (target.closest('[data-action]') as HTMLElement | null)?.dataset.action;
    if (action === 'record') startRecording();
    else if (action === 'stop') stopRecording();
    else if (action === 'replay') startReplay();
    else if (action === 'stopreplay') stopReplay();
    else if (action === 'clear') clearRecording();
    const step = (target.closest('[data-step]') as HTMLElement | null)?.dataset.step;
    if (step !== undefined && !action) {
      if (recording) toast('Stop recording to jump to a step', 'warn');
      else if (replay) toast('Stop the replay to jump to a step', 'warn');
      else jumpToStep(Number(step));
    }
    renderMatrices(true);
  });
}

function toggleMatrices(open = !matOpen): void {
  matOpen = open;
  matPane.classList.toggle('open', open);
  if (!open) setMatHover(null);
  renderMatrices(true);
}

function placeTip(x: number, y: number): void {
  const r = matTip.getBoundingClientRect();
  const left = x + 16 + r.width > window.innerWidth ? x - 16 - r.width : x + 16;
  const top = y + 16 + r.height > window.innerHeight ? y - 16 - r.height : y + 16;
  matTip.style.left = `${Math.max(4, left)}px`;
  matTip.style.top = `${Math.max(4, top)}px`;
}

function setMatHover(id: string | null): void {
  matHoverId = id;
  matHover = id && net ? describeCell(id, computeMats(net)) : null;
  matBody.querySelectorAll('.hov, .src').forEach(el => el.classList.remove('hov', 'src'));
  if (matHover && id) {
    matBody.querySelectorAll(`[data-id="${id}"]`).forEach(el => el.classList.add('hov'));
    for (const c of matHover.cells) matBody.querySelectorAll(`[data-id="${c}"]`).forEach(el => el.classList.add('src'));
    matTip.innerHTML = mathify(escapeHtml(matHover.tip));
    matTip.style.display = 'block';
  } else {
    matTip.style.display = 'none';
  }
  renderHighlight();
}

function renderMatrices(force = false): void {
  if (!matOpen || !ui) return;
  if (anim && !force) return; // wait until the firing animation is done
  const key = net
    ? [netVersion, sequence.join(','), net.nodes.map(n => `${n.tokens}/${n.init}`).join(','), [...seqStart].join(','),
      recording, replay?.i ?? '-', cursorStep ?? '-'].join('|')
    : 'none';
  if (key === matKey && !force) return;
  matKey = key;

  if (!net) { matBody.innerHTML = '<p class="note">Fix the errors in the editor first.</p>'; return; }
  const M = computeMats(net);
  if (!M.places.length || !M.trans.length) {
    matBody.innerHTML = '<p class="note">The net needs at least one place and one transition.</p>';
    return;
  }
  const esc = escapeHtml;
  const tHead = (corner: string): string =>
    `<tr><th class="corner">${corner}</th>${M.trans.map((t, j) => `<th data-id="tr:0:${j}">${esc(t.name)}</th>`).join('')}</tr>`;
  const cls = (x: number, signed: boolean): string => (x === 0 ? 'z' : signed ? (x < 0 ? 'neg' : 'pos') : '');
  const matrix = (id: string, v: number[][], signed: boolean): string =>
    `<table>${tHead('P \\ T')}${M.places.map((p, i) => `<tr><th data-id="pl:${i}:0">${esc(p.name)}</th>${
      v[i].map((x, j) => `<td data-id="${id}:${i}:${j}" class="${cls(x, signed)}">${fmtNum(x)}</td>`).join('')
    }</tr>`).join('')}</table>`;
  const initVec = `<table><tr><th class="corner"></th><th>m₀</th></tr>${M.places.map((p, i) =>
    `<tr><th data-id="pl:${i}:0">${esc(p.name)}</th><td data-id="init:${i}:0" class="${cls(p.init, false)}">${p.init}</td></tr>`).join('')}</table>`;

  // ---- run: recording controls, the sequence s, the fundamental equation
  const n = sequence.length;
  const has = n > 0 || recording;
  const btn = (action: string, label: string, enabled: boolean, title: string, extra = ''): string =>
    `<button class="pn-btn ${extra}" data-action="${action}" ${enabled ? '' : 'disabled'} title="${title}">${label}</button>`;
  const controls = `<div class="rec-bar">
    ${recording
      ? btn('stop', '■ Stop recording', true, 'Stop recording the firing sequence', 'rec-on')
      : btn('record', '● Record', !replay, 'Start a new recording from the current marking')}
    ${replay
      ? btn('stopreplay', '⏹ Stop replay', true, 'Stop the replay')
      : btn('replay', '▶ Replay', n > 0 && !recording, 'Go back to m and fire the recorded sequence again')}
    ${btn('clear', 'Clear', has && !recording && !replay, 'Forget the recording')}
  </div>`;

  let status: string;
  if (recording) status = `<span class="rec-dot"></span><b>Recording</b> — fire transitions on the canvas. ${n} firing${n === 1 ? '' : 's'} so far.`;
  else if (replay) status = `<b>Replaying</b> step ${Math.min(replay.i, n)} of ${n}…`;
  else if (n) status = `${n} firing${n === 1 ? '' : 's'} recorded. <b>Replay</b> it, or click a step to show the marking there.`;
  else status = 'Nothing recorded. Press <b>● Record</b>, then fire transitions on the canvas.';

  const chips = has ? `<div class="chips">${
    [`<span class="chip start ${cursorStep === 0 ? 'cur' : ''}" data-step="0" data-id="step:0:0">m</span>`,
      ...sequence.map((t, k) => `<span class="sep">→</span><span class="chip ${cursorStep === k + 1 ? 'cur' : ''}" data-step="${k + 1}" data-id="step:0:${k + 1}"><small>${k + 1}</small>${esc(t)}</span>`),
      recording ? '<span class="sep">→</span><span class="chip next">…</span>' : ''].join('')
  }</div>` : '';

  let equation = '';
  if (has) {
    const placeRows = (cell: (i: number) => string, head: string, withNames: boolean): string =>
      `<table class="vec"><tr>${withNames ? '<th class="corner"></th>' : ''}<th>${head}</th></tr>${
        M.places.map((p, i) => `<tr>${withNames ? `<th data-id="pl:${i}:0">${esc(p.name)}</th>` : ''}${cell(i)}</tr>`).join('')}</table>`;
    const mPrime = placeRows(i => `<td data-id="mc:${i}:0" class="res">${fmtNum(M.mc[i])}</td>`, '𝐦′', true);
    const mStart = placeRows(i => `<td data-id="m0:${i}:0">${M.m0[i]}</td>`, '𝐦', false);
    const cMat = `<table><tr>${M.trans.map((t, j) => `<th data-id="tr:0:${j}">${esc(t.name)}</th>`).join('')}</tr>${
      M.places.map((_, i) => `<tr>${M.C[i].map((x, j) => `<td data-id="C:${i}:${j}" class="${cls(x, true)}">${fmtNum(x)}</td>`).join('')}</tr>`).join('')}</table>`;
    const sVec = `<table class="vec"><tr><th class="corner"></th><th>𝐬</th></tr>${M.trans.map((t, j) =>
      `<tr><th data-id="tr:0:${j}">${esc(t.name)}</th><td data-id="sig:0:${j}" class="${cls(M.sigma[j], false)}">${M.sigma[j]}</td></tr>`).join('')}</table>`;
    const counts = M.trans.map((t, j) => `${esc(t.name)} ${M.sigma[j]}×`).join(', ');
    const matches = M.ma.every((v, i) => v === M.mc[i]);
    const check = recording
      ? (matches ? '<p class="check ok">✓ 𝐦′ is exactly the marking on the canvas.</p>'
        : '<p class="check bad">✗ 𝐦′ differs from the canvas.</p>')
      : cursorStep === n ? '<p class="check ok">✓ The canvas shows 𝐦′, the marking at the end of s.</p>'
        : '<p class="check">𝐦′ is the marking reached by firing s from 𝐦.</p>';
    equation = `
      <p class="explain"><b>𝐬</b> counts how often each transition occurs in s: ${counts || '—'}.
      Each firing of t adds column t of C to the marking, so firing s from 𝐦 gives:</p>
      <div class="eq">
        <div class="term">${mPrime}</div><div class="op">=</div>
        <div class="term">${mStart}</div><div class="op">+</div>
        <div class="term">${cMat}</div><div class="op">·</div>
        <div class="term">${sVec}</div>
      </div>
      <p class="legend">𝐦: marking when the recording started · C: incidence matrix · 𝐬: characteristic vector of s</p>
      ${check}`;
  }

  const inhib = net.arcs.filter(a => a.kind === 'inhibitor');
  const caps = M.places.filter(p => p.cap < Infinity);
  const notes = [
    'Rows follow I<sub>P</sub> and columns follow I<sub>T</sub> (declaration order, from 0). Hover any entry to see how it is computed and where it comes from.',
    inhib.length ? `Inhibitor arcs (${inhib.map(a => `${esc(a.from.name)} -o ${esc(a.to.name)}`).join(', ')}) only test a place, so they are not in Δ← / F←.` : '',
    caps.length ? `Capacities (${caps.map(p => `${esc(p.name)} ≤ ${p.cap}`).join(', ')}) restrict which transitions are fireable but are not part of these matrices.` : '',
    'The fundamental equation only uses C, so it ignores fireability: a sequence with the right 𝐬 can still be impossible to fire.',
  ].filter(Boolean);

  matBody.innerHTML = mathify(`
    <details class="netpart" ${netOpen ? 'open' : ''}><summary class="part"><span>Net</span> intrinsic — computed from the code</summary>
    <h4>Flow matrix F← <span>(input) — F←(I<sub>P</sub>(p), I<sub>T</sub>(t)) = Δ←(t, p), the preconditions</span></h4>${matrix('pre', M.pre, false)}
    <h4>Flow matrix F→ <span>(output) — F→(I<sub>P</sub>(p), I<sub>T</sub>(t)) = Δ→(t, p), the postconditions</span></h4>${matrix('post', M.post, false)}
    <h4>Incidence matrix C = F→ − F← <span>— net effect of firing each transition once</span></h4>${matrix('C', M.C, true)}
    <h4>Initial marking m₀ <span>— declared in the code</span></h4>${initVec}
    </details>
    <div class="part run"><span>Run</span> extrinsic — the simulation, never saved in the code</div>
    <h4>Firing sequence s ∈ T*</h4>
    ${controls}<p class="status">${status}</p>${chips}
    ${equation ? `<h4>Fundamental equation 𝐦′ = 𝐦 + C𝐬</h4>${equation}` : ''}
    ${notes.map(x => `<p class="note">${x}</p>`).join('')}`);
  if (matHoverId) setMatHover(matHoverId);
}

function describeCell(id: string, M: Mats): MatHover | null {
  if (!net) return null;
  const [kind, a, b] = id.split(':');
  const i = Number(a), j = Number(b);
  const p = M.places[i], t = M.trans[j];
  const declLine = (n: PNode): number[] => {
    const d = lastParse.decls.get(n.name);
    return d ? [d.line] : [];
  };
  const arcsBetween = (from: PNode, to: PNode, k: ArcKind = 'normal'): Arc[] =>
    net!.arcs.filter(x => x.from === from && x.to === to && x.kind === k);
  const arcLines = (arcs: Arc[]): string =>
    arcs.map(x => `  ${formatArc({ from: x.from.name, to: x.to.name, w: x.w, kind: x.kind, line: 0 })}   (line ${x.line})`).join('\n');
  // arrows are typeset above F / Δ, so they take no width of their own
  const pad = (head: string): string => ' '.repeat([...head.replace(/([FΔ])[←→]/g, '$1')].length);

  switch (kind) {
    case 'pl': {
      const arcs = net.arcs.filter(x => x.from === p || x.to === p);
      return { cells: [], arcs, nodes: [p], lines: declLine(p),
        tip: `place ${p.name},  I_P(${p.name}) = ${i}\nm(${p.name}) = ${p.tokens} now, ${p.init} initially` };
    }
    case 'tr': {
      const arcs = net.arcs.filter(x => x.from === t || x.to === t);
      const ins = t.inputs.filter(x => x.kind === 'normal').map(x => x.from.name);
      const outs = t.outputs.map(x => x.to.name);
      return { cells: [], arcs, nodes: [t], lines: declLine(t),
        tip: `transition ${t.name},  I_T(${t.name}) = ${j}\n` +
          `input places:  ${ins.length ? ins.join(', ') : '—'}\noutput places: ${outs.length ? outs.join(', ') : '—'}\n` +
          `${isEnabled(t) ? 'fireable' : 'not fireable'} from the current marking` };
    }
    case 'pre':
    case 'post': {
      const isPre = kind === 'pre';
      const arcs = isPre ? arcsBetween(p, t) : arcsBetween(t, p);
      const inh = isPre ? arcsBetween(p, t, 'inhibitor') : [];
      const v = isPre ? M.pre[i][j] : M.post[i][j];
      const F = isPre ? 'F←' : 'F→', D = isPre ? 'Δ←' : 'Δ→';
      const dir = isPre ? `${p.name} → ${t.name}` : `${t.name} → ${p.name}`;
      const head = `${F}(${p.name}, ${t.name}) `;
      let tip = `${head}= ${D}(${t.name}, ${p.name})\n${pad(head)}= ${v}\n`;
      if (arcs.length) {
        tip += `weight of the arc${arcs.length > 1 ? 's' : ''} ${dir}:\n${arcLines(arcs)}`;
        if (arcs.length > 1) tip += `\n  = ${arcs.map(x => x.w).join(' + ')}`;
        tip += isPre
          ? `\n→ ${p.name} is an input place of ${t.name}: firing ${t.name} consumes ${v} token(s) from it`
          : `\n→ ${p.name} is an output place of ${t.name}: firing ${t.name} produces ${v} token(s) in it`;
      } else {
        tip += `no arc ${dir}, so ${p.name} is not ${isPre ? 'an input' : 'an output'} place of ${t.name}`;
      }
      if (inh.length) tip += `\n\ninhibitor arc ignored (it only tests ${p.name}):\n${arcLines(inh)}`;
      return { cells: [], arcs: [...arcs, ...inh], nodes: [p, t], lines: [...arcs, ...inh].map(x => x.line), tip };
    }
    case 'C': {
      const arcs = [...arcsBetween(p, t), ...arcsBetween(t, p)];
      const head = `C(${p.name}, ${t.name}) `;
      const c = M.C[i][j];
      const tip = `${head}= F→(${p.name}, ${t.name}) − F←(${p.name}, ${t.name})\n` +
        `${pad(head)}= ${M.post[i][j]} − ${M.pre[i][j]}\n${pad(head)}= ${fmtNum(c)}\n` +
        (c === 0 ? `→ firing ${t.name} leaves ${p.name} unchanged`
          : `→ firing ${t.name} ${c > 0 ? 'adds' : 'removes'} ${Math.abs(c)} token(s) ${c > 0 ? 'to' : 'from'} ${p.name}`);
      return { cells: [`pre:${i}:${j}`, `post:${i}:${j}`], arcs, nodes: [p, t], lines: arcs.map(x => x.line), tip };
    }
    case 'sig': {
      const pos = sequence.map((x, k) => (x === t.name ? k + 1 : 0)).filter(Boolean);
      let tip = `𝐬(I_T(${t.name})) = number of occurrences of ${t.name} in s = ${M.sigma[j]}`;
      if (pos.length) tip += `\n${t.name} is step${pos.length > 1 ? 's' : ''} ${pos.slice(0, 20).join(', ')}${pos.length > 20 ? ', …' : ''} of s`;
      else tip += sequence.length ? `\n${t.name} does not occur in s` : '\ns = ϵ (empty)';
      return { cells: pos.map(k => `step:0:${k}`), arcs: [], nodes: [t], lines: [], tip };
    }
    case 'init': {
      const tip = `m₀(${p.name}) = ${p.init}\ninitial marking of ${p.name}, declared in the code` +
        (p.tokens !== p.init ? `\n(the run currently has m(${p.name}) = ${p.tokens})` : '');
      return { cells: [], arcs: [], nodes: [p], lines: declLine(p), tip };
    }
    case 'm0': {
      let tip = `𝐦(I_P(${p.name})) = ${M.m0[i]}\ntokens in ${p.name} when the recording started`;
      tip += M.m0[i] === p.init ? `\n(= m₀(${p.name}), the initial marking)` : `\n(≠ m₀(${p.name}) = ${p.init}: the run had moved on)`;
      return { cells: [], arcs: [], nodes: [p], lines: [], tip };
    }
    case 'step': {
      const k = j;
      if (k === 0) {
        return { cells: [], arcs: [], nodes: [], lines: [],
          tip: `𝐦: the marking where the recording starts\n${M.places.map((q, x) => `${q.name}=${M.m0[x]}`).join('  ')}${recording ? '' : '\nclick to show it on the canvas'}` };
      }
      const name = sequence[k - 1];
      const tn = net.byName.get(name);
      const isT = !!tn && tn.kind === 'trans';
      return { cells: isT ? [`sig:0:${M.trans.indexOf(tn!)}`] : [], arcs: tn ? net.arcs.filter(x => x.from === tn || x.to === tn) : [],
        nodes: tn ? [tn] : [], lines: [],
        tip: `step ${k} of s: fire ${name}${recording ? '' : '\nclick to show the marking after this step'}` };
    }
    case 'mc': {
      const terms = M.trans.map((tt, k) => ({ tt, k, c: M.C[i][k], v: M.sigma[k] }));
      const head = `𝐦′(${p.name}) `;
      const tip = `${head}= 𝐦(${p.name}) + Σ_{t ∈ T} C(${p.name}, t) · 𝐬(t)\n` +
        `${pad(head)}= ${M.m0[i]} + ${terms.map(x => `${paren(x.c)}·${x.v}`).join(' + ')}\n` +
        `${pad(head)}= ${fmtNum(M.mc[i])}` +
        (recording ? (M.mc[i] === M.ma[i] ? `\n✓ ${p.name} holds ${M.ma[i]} on the canvas` : `\n✗ ${p.name} holds ${M.ma[i]} on the canvas`) : '');
      const cells = [`m0:${i}:0`, ...terms.flatMap(x => [`C:${i}:${x.k}`, `sig:0:${x.k}`])];
      const arcs = net.arcs.filter(x => x.kind === 'normal' && (x.from === p || x.to === p));
      return { cells, arcs, nodes: [p], lines: [], tip };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
//  View transform (auto-fit the net into the area right of the panel)
// ---------------------------------------------------------------------------

let TOP_BAR = 64;   // canvas area starts below the toolbar and the mode hint
let hintY = 46;
let toolbarEl: HTMLElement | null = null;

/** Follow the toolbar's real height (it wraps on narrow windows). */
function measureToolbar(): void {
  if (!toolbarEl) return;
  const bottom = toolbarEl.getBoundingClientRect().bottom;
  hintY = bottom + 8;
  TOP_BAR = hintY + 20;
}

function updateView(snap: boolean): void {
  if (!net || !net.nodes.length) return;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of net.nodes) {
    x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y);
    x1 = Math.max(x1, n.x); y1 = Math.max(y1, n.y);
  }
  x0 -= 60; y0 -= 60; x1 += 60; y1 += 60;
  const availW = width - PANEL_W, availH = height - 30 - TOP_BAR;
  const s = Math.min(1.6, (availW - 40) / (x1 - x0), (availH - 20) / (y1 - y0));
  const ox = PANEL_W + availW / 2 - s * (x0 + x1) / 2;
  const oy = TOP_BAR + availH / 2 - s * (y0 + y1) / 2;
  const k = snap ? 1 : 0.08;
  view.s += (s - view.s) * k;
  view.ox += (ox - view.ox) * k;
  view.oy += (oy - view.oy) * k;
}

const toWorld = (mx: number, my: number): Point => ({
  x: (mx - view.ox) / view.s,
  y: (my - view.oy) / view.s,
});

// ---------------------------------------------------------------------------
//  Drawing
// ---------------------------------------------------------------------------

function draw(): void {
  measureToolbar();
  renderMatrices();
  background(...BG);
  if (net) {
    // the view only re-fits when asked (Fit view, loading, resizing)
    const fitting = !userView && !pan && millis() < fitUntil && !drag;
    if (fitting) updateView(false);
    stepAnim();
    replayTick();

    const w = toWorld(mouseX, mouseY);
    const overCanvas = mouseX > PANEL_W && mouseY > TOP_BAR && mouseY < height - 30;
    const hoverNode = overCanvas && !drag ? hitNode(w) : null;
    const hoverArc = overCanvas && !hoverNode && !drag && !pan?.moved ? hitArc(w) : null;
    const hoverC: RGB = mode === 'delete' ? DEL_C : [...SEL_C, 150] as RGB;

    // dragging is only a preview: moved nodes are drawn displaced, clones as ghosts
    const dragging = drag?.moved ? drag : null;
    const cloning = !!dragging && cloneHeld();
    const shifted = dragging && !cloning ? new Set(dragging.group) : null;
    const shift = (set: Set<string>, sign: number): void => {
      for (const n of net!.nodes) if (set.has(n.name)) { n.x += sign * dragging!.ox; n.y += sign * dragging!.oy; }
    };

    push();
    translate(view.ox, view.oy);
    scale(view.s);
    if (shifted) shift(shifted, 1);
    const mh = matHover;
    const shown = shownSelection();
    for (const a of net.arcs) {
      const hl = mh?.arcs.includes(a) ? MAT_C : shown.arcs.has(arcKey(a)) ? SEL_C : a === hoverArc ? hoverC : null;
      drawArc(a, hl);
    }
    if (arcDraft) drawArcDraft(arcDraft, w, hoverNode);
    for (const n of net.nodes) {
      // in Select, only the name selects, so only hovering the name highlights the node
      const hovered = n === hoverNode && (mode !== 'select' || onLabel(n, w));
      const hl = mh?.nodes.includes(n) ? MAT_C : shown.nodes.has(n.name) ? SEL_C
        : hovered || (n === drag?.n && (mode !== 'select' || drag.label)) ? hoverC : null;
      if (n.kind === 'place') drawPlace(n, hl);
      else drawTransition(n, hl);
    }
    if (shifted) shift(shifted, -1);
    if (cloning) drawCloneGhost(dragging!);
    drawParticles();
    pop();

    drawMarquee();
    updateCursor(hoverNode, hoverArc);
  } else {
    cursor(ARROW);
  }
  drawModeHint();
  drawStatus();
}


function stepAnim(): void {
  if (!anim) return;
  if ((millis() - anim.start) / anim.dur < 1) return;
  if (anim.phase === 0) {
    anim.phase = 1;
    anim.start = millis();
  } else {
    anim = null;
  }
}

const bezierAt = (p0: Point, c: Point, p1: Point, t: number): Point => ({
  x: (1 - t) * (1 - t) * p0.x + 2 * (1 - t) * t * c.x + t * t * p1.x,
  y: (1 - t) * (1 - t) * p0.y + 2 * (1 - t) * t * c.y + t * t * p1.y,
});

/** Point on the boundary of node n in the direction of (tx, ty). */
function clipToward(n: Point & { kind: NodeKind }, tx: number, ty: number): Point {
  const dx = tx - n.x, dy = ty - n.y;
  if (n.kind === 'place') {
    const d = Math.hypot(dx, dy) || 1;
    return { x: n.x + dx / d * (PLACE_R + 2), y: n.y + dy / d * (PLACE_R + 2) };
  }
  const m = Math.max(Math.abs(dx), Math.abs(dy)) || 1;
  const r = (TRANS_H + 2) / m;
  return { x: n.x + dx * r, y: n.y + dy * r };
}

function arcGeom(a: Arc): ArcGeometry {
  const A = a.from, B = a.to;
  const k = a.curved ? 0.22 : 0; // bend opposite arcs apart
  const c: Point = { x: (A.x + B.x) / 2 - (B.y - A.y) * k, y: (A.y + B.y) / 2 + (B.x - A.x) * k };
  return { s: clipToward(A, c.x, c.y), c, e: clipToward(B, c.x, c.y) };
}

type RGB = [number, number, number] | [number, number, number, number];

function drawArrowShape(g: ArcGeometry, kind: ArcKind, curved: boolean, col: RGB, weight: number): void {
  const { s, c, e } = g;
  let dx = e.x - c.x, dy = e.y - c.y;
  const d = Math.hypot(dx, dy) || 1;
  dx /= d; dy /= d;
  const back = kind === 'inhibitor' ? 10 : 8;
  const end: Point = { x: e.x - dx * back, y: e.y - dy * back };

  stroke(...(col as [number, number, number])); strokeWeight(weight); noFill();
  if (curved) {
    // sample the quadratic curve (works in p5 1.x and 2.x)
    beginShape();
    for (let i = 0; i <= 24; i++) {
      const p = bezierAt(s, c, end, i / 24);
      vertex(p.x, p.y);
    }
    endShape();
  } else {
    line(s.x, s.y, end.x, end.y);
  }

  if (kind === 'inhibitor') {
    fill(255);
    circle(e.x - dx * 5, e.y - dy * 5, 10);
  } else {
    fill(...(col as [number, number, number])); noStroke();
    triangle(
      e.x, e.y,
      e.x - dx * 11 - dy * 5.5, e.y - dy * 11 + dx * 5.5,
      e.x - dx * 11 + dy * 5.5, e.y - dy * 11 - dx * 5.5,
    );
  }
}

const LABEL_SIZE = 12;
const WEIGHT_R = 9;

/** The text drawn under a place / above a transition. */
const labelText = (n: PNode): string => n.name + (n.kind === 'place' && n.cap < Infinity ? `  ≤${n.cap}` : '');

/** Bounding box of a node's label, in world coordinates. */
function labelBox(n: PNode): { x0: number; y0: number; x1: number; y1: number } {
  textSize(LABEL_SIZE);
  const w = textWidth(labelText(n)) / 2 + 3;
  const top = n.kind === 'place' ? n.y + PLACE_R + 4 : n.y - TRANS_H - 8 - LABEL_SIZE - 2;
  return { x0: n.x - w, y0: top, x1: n.x + w, y1: top + LABEL_SIZE + 4 };
}

/** Centre of an arc's weight label (only drawn when the weight is > 1). */
function weightLabelPos(a: Arc): Point | null {
  if (a.w <= 1) return null;
  const { s, c, e } = arcGeom(a);
  const m = bezierAt(s, c, e, 0.5);
  const px = -(e.y - s.y), py = e.x - s.x;
  const pd = Math.hypot(px, py) || 1;
  return { x: m.x + px / pd * 11, y: m.y + py / pd * 11 };
}

const opaque = (c: RGB): [number, number, number] => [c[0], c[1], c[2]];

function drawArc(a: Arc, hl: RGB | null): void {
  const g = arcGeom(a);
  drawArrowShape(g, a.kind, a.curved, hl ?? [40, 40, 40], hl ? 3 : 2);

  const l = weightLabelPos(a);
  if (l) {
    noStroke(); fill(...BG, 230); circle(l.x, l.y, WEIGHT_R * 2);
    fill(...(hl ? opaque(hl) : LABEL_C)); textAlign(CENTER, CENTER); textSize(LABEL_SIZE); textStyle(BOLD);
    text(a.w, l.x, l.y);
    textStyle(NORMAL);
  }
}

function drawArcDraft(from: PNode, w: Point, target: PNode | null): void {
  const ok = !!target && target.kind !== from.kind;
  const end = ok ? target! : { ...w, kind: (from.kind === 'place' ? 'trans' : 'place') as NodeKind };
  const s = clipToward(from, end.x, end.y);
  const e = ok ? clipToward(target!, from.x, from.y) : w;
  const inhibitor = keyIsDown(SHIFT) && from.kind === 'place';
  drawArrowShape({ s, c: { x: (s.x + e.x) / 2, y: (s.y + e.y) / 2 }, e }, inhibitor ? 'inhibitor' : 'normal', false,
    ok ? [16, 160, 150] : [150, 150, 150], 2);
}

/** The clones a Ctrl+drag would create, drawn translucent (nothing is in the model yet). */
function drawCloneGhost(d: Drag): void {
  if (!net) return;
  const group = new Set(d.group);
  const nodes = net.nodes.filter(n => group.has(n.name));
  for (const n of nodes) { n.x += d.ox; n.y += d.oy; }
  const ctx = drawingContext as CanvasRenderingContext2D;
  ctx.save();
  ctx.globalAlpha = 0.5;
  for (const a of net.arcs) if (group.has(a.from.name) && group.has(a.to.name)) drawArc(a, null);
  for (const n of nodes) {
    if (n.kind === 'place') drawPlace(n, [45, 110, 230]);
    else drawTransition(n, [45, 110, 230]);
  }
  ctx.restore();
  for (const n of nodes) { n.x -= d.ox; n.y -= d.oy; }
}

function drawMarquee(): void {
  if (!marquee?.moved) return;
  const x = Math.min(marquee.sx, mouseX), y = Math.min(marquee.sy, mouseY);
  stroke(45, 110, 230); strokeWeight(1); fill(45, 110, 230, 22);
  rect(x, y, Math.abs(mouseX - marquee.sx), Math.abs(mouseY - marquee.sy));
}

function drawRing(n: PNode, hl: RGB): void {
  noFill(); stroke(...(hl as [number, number, number])); strokeWeight(3);
  if (n.kind === 'place') circle(n.x, n.y, PLACE_R * 2 + 10);
  else { rectMode(CENTER); rect(n.x, n.y, TRANS_H * 2 + 10, TRANS_H * 2 + 10, 4); rectMode(CORNER); }
}

function drawPlace(p: PNode, hl: RGB | null): void {
  if (hl) drawRing(p, hl);
  stroke(30); strokeWeight(2.5); fill(222);
  circle(p.x, p.y, PLACE_R * 2);

  noStroke();
  fill(...TOKEN_C);
  // the canvas shows the current marking m; while a firing animates, the tokens still in flight are left out
  const n = anim?.mid.get(p.name) ?? p.tokens;
  if (n === 1) {
    circle(p.x, p.y, 11);
  } else if (n > 1 && n <= 6) {
    const r = n <= 4 ? 8 : 10;
    const off = -HALF_PI + PI / n;
    for (let i = 0; i < n; i++) {
      circle(p.x + r * cos(off + TWO_PI * i / n), p.y + r * sin(off + TWO_PI * i / n), 10);
    }
  } else if (n === 7) {
    circle(p.x, p.y, 9);
    for (let i = 0; i < 6; i++) circle(p.x + 12 * cos(TWO_PI * i / 6), p.y + 12 * sin(TWO_PI * i / 6), 9);
  } else if (n > 7) {
    textAlign(CENTER, CENTER); textSize(17); textStyle(BOLD);
    text(n, p.x, p.y + 1);
    textStyle(NORMAL);
  }

  fill(...(hl ? opaque(hl) : LABEL_C)); textAlign(CENTER, TOP); textSize(LABEL_SIZE);
  if (hl) textStyle(BOLD);
  text(labelText(p), p.x, p.y + PLACE_R + 6);
  textStyle(NORMAL);
}

function drawTransition(t: PNode, hl: RGB | null): void {
  const en = !anim && isEnabled(t);
  rectMode(CENTER);
  if (en && mode === 'select') {
    const pulse = 0.5 + 0.5 * sin(millis() / 220);
    noStroke(); fill(...TOKEN_C, 60 + 60 * pulse);
    rect(t.x, t.y, TRANS_H * 2 + 14, TRANS_H * 2 + 14, 6);
  }
  rectMode(CORNER);
  if (hl) drawRing(t, hl);
  rectMode(CENTER);
  t.flash *= 0.9;
  t.flashBad *= 0.93;
  const shake = t.flashBad > 0.05 ? Math.sin(millis() * 0.09) * 5 * t.flashBad : 0;
  stroke(15); strokeWeight(2);
  let c = lerpColor(color(15), color(...TOKEN_C), t.flash);
  if (t.flashBad > 0.05) c = lerpColor(c, color(...DEL_C), t.flashBad);
  fill(c);
  rect(t.x + shake, t.y, TRANS_H * 2, TRANS_H * 2);
  rectMode(CORNER);

  noStroke();
  fill(...(hl ? opaque(hl) : LABEL_C));
  textAlign(CENTER, BOTTOM); textSize(LABEL_SIZE);
  if (hl) textStyle(BOLD);
  text(labelText(t), t.x, t.y - TRANS_H - 8);
  textStyle(NORMAL);
}

function drawParticles(): void {
  if (!anim) return;
  const raw = constrain((millis() - anim.start) / anim.dur, 0, 1);
  const e = raw < 0.5 ? 2 * raw * raw : 1 - Math.pow(-2 * raw + 2, 2) / 2; // ease in-out
  const arcs = anim.phase === 0 ? anim.t.inputs.filter(a => a.kind === 'normal') : anim.t.outputs;
  noStroke(); fill(...TOKEN_C);
  for (const a of arcs) {
    const g = arcGeom(a);
    for (let k = 0; k < Math.min(a.w, 6); k++) {
      const p = bezierAt(g.s, g.c, g.e, constrain(e - k * 0.07, 0, 1));
      circle(p.x, p.y, 10);
    }
  }
}

function drawModeHint(): void {
  const m = MODES.find(x => x.id === mode)!;
  noStroke(); fill(120); textAlign(LEFT, TOP); textSize(12);
  text(m.hint, PANEL_W + 14, hintY);

  // run indicator (top right)
  const x = width - 16, y = hintY + 7;
  textAlign(RIGHT, CENTER); textSize(12.5); textStyle(BOLD);
  if (recording) {
    const label = `REC · ${sequence.length} firing${sequence.length === 1 ? '' : 's'}`;
    fill(198, 40, 40); text(label, x, y);
    const pulse = 0.5 + 0.5 * Math.sin(millis() / 250);
    fill(198, 40, 40, 120 + 135 * pulse);
    circle(x - textWidth(label) - 10, y, 10);
  } else if (replay) {
    fill(45, 110, 230); text(`▶ REPLAY · step ${Math.min(replay.i + (anim ? 0 : 1), sequence.length)} / ${sequence.length}`, x, y);
  }
  textStyle(NORMAL);
}

function drawStatus(): void {
  const y = height - 30;
  noStroke(); fill(255); rect(PANEL_W, y, width - PANEL_W, 30);
  stroke(225); line(PANEL_W, y, width, y); noStroke();
  textAlign(LEFT, CENTER); textSize(12.5);
  if (!net) {
    fill(120);
    text('Fix the errors in the editor to see the net.', PANEL_W + 14, y + 15);
    return;
  }
  let x = PANEL_W + 14;
  const en = enabledTransitions().length;
  const marking = net.nodes.filter(n => n.kind === 'place').map(n => `${n.name}=${n.tokens}`).join('  ');
  const changed = net.nodes.some(n => n.kind === 'place' && n.tokens !== n.init);
  if (en || anim) { fill(...TOKEN_C); text(`${en} fireable`, x, y + 15); }
  else { fill(200, 50, 50); text('deadlock — no transition is fireable', x, y + 15); }
  x += en || anim ? 90 : 230;
  fill(110);
  text(`m: ${marking}${changed ? '   (≠ m₀ · Reset to go back)' : '   (= m₀)'}`, x, y + 15, width - x - 10);
}

// ---------------------------------------------------------------------------
//  Hit testing & input
// ---------------------------------------------------------------------------

function hitNode(w: Point): PNode | null {
  if (!net) return null;
  for (let i = net.nodes.length - 1; i >= 0; i--) {
    const n = net.nodes[i];
    const hit = n.kind === 'place'
      ? dist(w.x, w.y, n.x, n.y) <= PLACE_R
      : Math.abs(w.x - n.x) <= TRANS_H + 4 && Math.abs(w.y - n.y) <= TRANS_H + 4;
    if (hit) return n;
  }
  // the name label counts as part of its node
  for (let i = net.nodes.length - 1; i >= 0; i--) {
    const n = net.nodes[i];
    const b = labelBox(n);
    if (w.x >= b.x0 && w.x <= b.x1 && w.y >= b.y0 && w.y <= b.y1) return n;
  }
  return null;
}

function distToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function hitArc(w: Point): Arc | null {
  if (!net) return null;
  // the weight label counts as part of its arc
  for (const a of net.arcs) {
    const l = weightLabelPos(a);
    if (l && Math.hypot(w.x - l.x, w.y - l.y) <= WEIGHT_R + 2) return a;
  }
  let best: Arc | null = null;
  let bestD = 7 / view.s;
  for (const a of net.arcs) {
    const g = arcGeom(a);
    let prev = g.s;
    for (let i = 1; i <= 16; i++) {
      const p = bezierAt(g.s, g.c, g.e, i / 16);
      const d = distToSegment(w, prev, p);
      if (d < bestD) { bestD = d; best = a; }
      prev = p;
    }
  }
  return best;
}

function updateCursor(hoverNode: PNode | null, hoverArc: Arc | null): void {
  if (mouseX < PANEL_W) return;
  if (drag?.moved) { cursor(cloneHeld() ? 'copy' : 'grabbing'); return; }
  if (pan?.moved) { cursor('grabbing'); return; }
  if (marquee) { cursor(CROSS); return; }
  switch (mode) {
    case 'place': case 'trans': cursor(hoverNode ? 'grab' : CROSS); break;
    case 'arc': cursor(hoverNode || arcDraft ? CROSS : ARROW); break;
    case 'delete': cursor(hoverNode || hoverArc ? HAND : ARROW); break;
    case 'select':
      if (hoverNode) cursor(onLabel(hoverNode, toWorld(mouseX, mouseY)) ? 'text' : HAND);
      else cursor(hoverArc ? HAND : ARROW);
  }
}

const onCanvas = (e?: Event): boolean => !!e && e.target === canvasEl && mouseY > TOP_BAR - 10 && mouseY < height - 30;

function zoomAt(mx: number, my: number, factor: number): void {
  const ns = Math.max(0.15, Math.min(5, view.s * factor));
  const r = ns / view.s;
  view.ox = mx - (mx - view.ox) * r;
  view.oy = my - (my - view.oy) * r;
  view.s = ns;
  userView = true;
}

function finishArc(target: PNode | null, inhibitor: boolean): void {
  if (arcDraft && target && target.kind !== arcDraft.kind) opAddArc(arcDraft, target, inhibitor);
  arcDraft = null;
  arcByKey = false;
}

/** Changes a place's tokens in the current marking m by ±1 (run state; the code keeps m₀). */
function changeTokens(n: PNode, delta: number): void {
  if (n.kind !== 'place') return;
  const next = n.tokens + delta;
  if (next < 0) { toast(`${n.name} is already empty`, 'warn'); return; }
  if (next > n.cap) { toast(`${n.name} is at its capacity ${n.cap}`, 'warn'); return; }
  if (replay) stopReplay();
  const m = currentMarking();
  m.set(n.name, next);
  const wasRecording = recording;
  transaction(`${delta > 0 ? '+' : '−'}${Math.abs(delta)} token ${delta > 0 ? 'in' : 'from'} ${n.name}`, () => {
    exec(SetMarking, m);
    if (recording) exec(SetRun, { recording: false });
    exec(SetRun, { cursorStep: null });
  });
  if (wasRecording) toast('■ Recording stopped: tokens were changed by hand', 'warn');
}

/** Is the point on the node's name label rather than its body? */
function onLabel(n: PNode, w: Point): boolean {
  const body = n.kind === 'place'
    ? dist(w.x, w.y, n.x, n.y) <= PLACE_R
    : Math.abs(w.x - n.x) <= TRANS_H + 4 && Math.abs(w.y - n.y) <= TRANS_H + 4;
  return !body;
}

function mousePressed(e?: MouseEvent): void {
  if (!onCanvas(e) || !net) return;
  const w = toWorld(mouseX, mouseY);
  const n = hitNode(w);
  const a = n ? null : hitArc(w);
  const ctrl = !!e && (e.ctrlKey || e.metaKey);

  if (e!.button === 2) { if (n) changeTokens(n, -1); return; } // right click
  if (e!.button === 1) { // middle button: pan from anywhere, even over nodes
    pan = { sx: mouseX, sy: mouseY, ox: view.ox, oy: view.oy, moved: false };
    return;
  }
  if (e!.button !== 0) return;
  if (arcDraft && arcByKey) { finishArc(n, keyIsDown(SHIFT)); return; }

  switch (mode) {
    case 'place':
    case 'trans':
      if (!n) { opAddNode(mode, w); return; }
      break;
    case 'arc':
      if (n) { arcDraft = n; return; }
      break;
    case 'delete':
      if (n) opDeleteItems([n.name], []);
      else if (a) opDeleteItems([], [arcKey(a)]);
      if (n || a) return;
      break;
    case 'select':
      if (a) { // arcs are selected by clicking them (or their weight label)
        const k = arcKey(a);
        if (ctrl) changeSelection(selNodes, toggled(selArcs, [k]));
        else changeSelection([], [k]);
        return;
      }
      if (n && onLabel(n, w) && !ctrl && !selNodes.has(n.name)) {
        // a click on a name selects that node (a group stays selected so it can be dragged)
        changeSelection([n.name]);
      }
      break;
  }
  if (n) {
    // drag the selection if the node is part of it, otherwise just this node
    const group = mode === 'select' && selNodes.has(n.name) ? [...selNodes].filter(x => net!.byName.has(x)) : [n.name];
    drag = { n, group, sx: mouseX, sy: mouseY, wx: w.x, wy: w.y, ox: 0, oy: 0, moved: false, label: onLabel(n, w), ctrl };
  } else if (mode === 'select') {
    marquee = { sx: mouseX, sy: mouseY, ctrl, baseNodes: new Set(selNodes), baseArcs: new Set(selArcs), moved: false };
  } else {
    pan = { sx: mouseX, sy: mouseY, ox: view.ox, oy: view.oy, moved: false };
  }
}

interface Box { x0: number; y0: number; x1: number; y1: number }

const boxesTouch = (a: Box, b: Box): boolean => a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;

function circleTouchesBox(c: Point, r: number, b: Box): boolean {
  const qx = Math.max(b.x0, Math.min(c.x, b.x1)), qy = Math.max(b.y0, Math.min(c.y, b.y1));
  return Math.hypot(c.x - qx, c.y - qy) <= r;
}

/** Does the segment p–q touch the box? (Liang–Barsky clipping) */
function segmentTouchesBox(p: Point, q: Point, b: Box): boolean {
  let t0 = 0, t1 = 1;
  const dx = q.x - p.x, dy = q.y - p.y;
  const edges: [number, number][] = [[-dx, p.x - b.x0], [dx, b.x1 - p.x], [-dy, p.y - b.y0], [dy, b.y1 - p.y]];
  for (const [pp, qq] of edges) {
    if (pp === 0) { if (qq < 0) return false; continue; }
    const t = qq / pp;
    if (pp < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
    else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return true;
}

/** Does the node's shape or its name label touch the box? */
function nodeTouchesBox(n: PNode, b: Box): boolean {
  const shape = n.kind === 'place'
    ? circleTouchesBox(n, PLACE_R, b)
    : boxesTouch({ x0: n.x - TRANS_H, y0: n.y - TRANS_H, x1: n.x + TRANS_H, y1: n.y + TRANS_H }, b);
  return shape || boxesTouch(labelBox(n), b);
}

/** Does any part of the arc (its line, arrowhead or weight label) touch the box? */
function arcTouchesBox(a: Arc, b: Box): boolean {
  const g = arcGeom(a);
  let prev = g.s;
  for (let i = 1; i <= 16; i++) {
    const q = bezierAt(g.s, g.c, g.e, i / 16);
    if (segmentTouchesBox(prev, q, b)) return true;
    prev = q;
  }
  const l = weightLabelPos(a);
  return !!l && circleTouchesBox(l, WEIGHT_R, b);
}

/** Everything the marquee touches (nodes by shape or label, arcs by any part), in world coordinates. */
function itemsInMarquee(): { nodes: string[]; arcs: string[] } {
  if (!net || !marquee) return { nodes: [], arcs: [] };
  const p = toWorld(marquee.sx, marquee.sy), q = toWorld(mouseX, mouseY);
  const box: Box = { x0: Math.min(p.x, q.x), y0: Math.min(p.y, q.y), x1: Math.max(p.x, q.x), y1: Math.max(p.y, q.y) };
  return {
    nodes: net.nodes.filter(n => nodeTouchesBox(n, box)).map(n => n.name),
    arcs: net.arcs.filter(a => arcTouchesBox(a, box)).map(arcKey),
  };
}

/** `base` with the membership of `items` flipped. */
function toggled(base: Set<string>, items: Iterable<string>): Set<string> {
  const out = new Set(base);
  for (const k of items) if (!out.delete(k)) out.add(k);
  return out;
}

/** The selection the marquee would make: replace, or (with Ctrl) invert inside the rectangle. */
function marqueeSelection(): NetSelection | null {
  if (!marquee) return null;
  const { nodes, arcs } = itemsInMarquee();
  return marquee.ctrl
    ? { nodes: toggled(marquee.baseNodes, nodes), arcs: toggled(marquee.baseArcs, arcs) }
    : { nodes: new Set(nodes), arcs: new Set(arcs) };
}

/** What to draw as selected: the marquee's preview while it is dragged, else the selection. */
function shownSelection(): NetSelection {
  return (marquee?.moved && marqueeSelection()) || { nodes: selNodes, arcs: selArcs };
}

function mouseDragged(): void {
  if (pan) {
    if (!pan.moved && dist(mouseX, mouseY, pan.sx, pan.sy) > 3) pan.moved = true;
    if (pan.moved) {
      view.ox = pan.ox + mouseX - pan.sx;
      view.oy = pan.oy + mouseY - pan.sy;
      userView = true;
    }
    return;
  }
  if (marquee) {
    if (!marquee.moved && dist(mouseX, mouseY, marquee.sx, marquee.sy) > 3) marquee.moved = true;
    return; // the selection is only previewed until the mouse is released
  }
  if (!drag) return;
  if (!drag.moved && dist(mouseX, mouseY, drag.sx, drag.sy) > 4) drag.moved = true;
  if (drag.moved) {
    // a virtual preview only: the model changes when the mouse is released
    const w = toWorld(mouseX, mouseY);
    drag.ox = w.x - drag.wx;
    drag.oy = w.y - drag.wy;
  }
}

/** While dragging, Ctrl (or ⌘) decides between moving and cloning. */
const cloneHeld = (): boolean => keyIsDown(CONTROL) || keyIsDown(91) || keyIsDown(93) || keyIsDown(224);

function mouseReleased(e?: MouseEvent): void {
  if (e && e.button === 1) { pan = null; return; }
  if (e && e.button !== 0) return;
  pan = null;
  if (marquee) {
    const m = marquee;
    const sel = m.moved ? marqueeSelection() : null;
    marquee = null;
    if (sel) changeSelection(sel.nodes, sel.arcs);
    else if (!m.ctrl) changeSelection([]); // click on empty space
    renderHighlight();
    return;
  }
  if (arcDraft && !arcByKey) {
    finishArc(hitNode(toWorld(mouseX, mouseY)), keyIsDown(SHIFT));
    return;
  }
  if (!drag) return;
  const d = drag;
  drag = null;
  if (d.moved) {
    if (cloneHeld()) opCloneNodes(d.group, d.ox, d.oy);
    else opMoveNodes(d.group, d.ox, d.oy);
    return;
  }
  if (mode !== 'select') return;
  if (d.label) {
    // a click on a name: select it (Ctrl toggles it)
    if (d.ctrl) changeSelection(toggled(selNodes, [d.n.name]), selArcs);
    else changeSelection([d.n.name]);
    return;
  }
  if (d.ctrl) return; // Ctrl+click on a body does nothing (Ctrl+drag clones)
  if (d.n.kind === 'trans') fire(d.n);
  else changeTokens(d.n, keyIsDown(SHIFT) ? -1 : 1);
}

function doubleClicked(e?: MouseEvent): void {
  if (!onCanvas(e) || !net || mode !== 'select') return;
  const w = toWorld(mouseX, mouseY);
  const n = hitNode(w);
  if (n && !onLabel(n, w)) return; // double-clicking the body would fire / add tokens twice
  if (n) {
    const name = window.prompt(`Rename ${n.kind === 'place' ? 'place' : 'transition'} "${n.name}" to:`, n.name);
    if (name && name.trim() !== n.name) opRename(n.name, name.trim());
    return;
  }
  const a = hitArc(w);
  if (a) {
    const cur = a.kind === 'inhibitor' ? `o${a.w > 1 ? a.w : ''}` : String(a.w);
    const v = window.prompt(
      `Arc ${a.from.name} → ${a.to.name}\nWeight (e.g. 2), or "o" / "o3" for an inhibitor arc:`, cur);
    if (v === null) return;
    const m = v.trim().match(/^(o)?(\d*)$/i);
    if (!m || (!m[1] && !m[2])) { alert('Expected a number, "o", or "o" followed by a number.'); return; }
    const w2 = m[2] ? Math.max(1, Number(m[2])) : 1;
    if (m[1] && a.from.kind !== 'place') { alert('Only arcs from a place to a transition can be inhibitors.'); return; }
    opSetArc(a, w2, m[1] ? 'inhibitor' : 'normal');
  }
}

/** Two-finger scroll / mouse wheel pans; pinch or Ctrl(⌘)+scroll zooms around the cursor. */
function mouseWheel(e?: WheelEvent): boolean | void {
  if (!onCanvas(e) || !net) return;
  const ev = e!;
  const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 400 : 1; // lines / pages → pixels
  if (ev.ctrlKey || ev.metaKey) {
    zoomAt(mouseX, mouseY, Math.exp(-ev.deltaY * unit * 0.01));
  } else {
    view.ox -= ev.deltaX * unit;
    view.oy -= ev.deltaY * unit;
    userView = true;
  }
  return false; // don't scroll or zoom the page
}

function keyPressed(e?: KeyboardEvent): boolean | void {
  const active = document.activeElement;
  if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT' || active.tagName === 'SELECT')) return;

  // undo / redo the whole state (net + marking)
  const mod = !!e && (e.ctrlKey || e.metaKey);
  if ((key === 'z' || key === 'Z') && (e?.shiftKey)) { redo(); return false; }
  if (key === 'z' || key === 'Z') { undo(); return false; }
  if (mod && (key === 'y' || key === 'Y')) { redo(); return false; }
  const m = !(e && (e.ctrlKey || e.metaKey || e.altKey)) ? MODES.find(x => x.key === key.toLowerCase()) : undefined;
  if (m) { setMode(m.id); return false; }
  if ((key === 'm' || key === 'M') && !(e && (e.ctrlKey || e.metaKey))) { toggleMatrices(); return false; }
  if (key === 'Escape') {
    arcDraft = null; arcByKey = false;
    if (mode !== 'select') setMode('select');
    else changeSelection([]);
    return false;
  }

  // shortcuts acting at the mouse cursor
  const overCanvas = !!net && mouseX > PANEL_W && mouseY > TOP_BAR - 10 && mouseY < height - 30;
  const k = key.toLowerCase();
  if (overCanvas && !(e && (e.ctrlKey || e.metaKey || e.altKey))) {
    const w = toWorld(mouseX, mouseY);
    const n = hitNode(w);
    if (k === 'p' && !n) { opAddNode('place', w); return false; }
    if (k === 't' && !n) { opAddNode('trans', w); return false; }
    if (k === 'a') {
      if (arcDraft) finishArc(n, !!e?.shiftKey);
      else if (n) { arcDraft = n; arcByKey = true; }
      return false;
    }
    if (k === 'd') {
      if (n) opDeleteItems([n.name], []);
      else { const a = hitArc(w); if (a) opDeleteItems([], [arcKey(a)]); }
      return false;
    }
  }

  if (key === 'Delete' || key === 'Backspace') {
    opDeleteItems([...selNodes].filter(n => net?.byName.has(n)),
      [...selArcs].filter(k => net?.arcs.some(a => arcKey(a) === k)));
    return false;
  }
  if (e && (e.ctrlKey || e.metaKey) && (key === 'a' || key === 'A') && net) { // select all
    changeSelection(net.nodes.map(n => n.name), net.arcs.map(arcKey));
    return false;
  }
  const only = selNodes.size === 1 && !selArcs.size ? [...selNodes][0] : null;
  const sel = only && net ? net.byName.get(only) : undefined;
  if (sel && sel.kind === 'place' && (key === '+' || key === '=')) changeTokens(sel, 1);
  if (sel && sel.kind === 'place' && (key === '-' || key === '_')) changeTokens(sel, -1);
}

// p5 global mode looks these up on window; make sure bundlers/modules don't hide them.
Object.assign(window, {
  setup, draw, windowResized, mousePressed, mouseDragged, mouseReleased, doubleClicked, mouseWheel, keyPressed,
});