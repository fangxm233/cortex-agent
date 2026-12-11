// RFC 5545 text mechanics: content lines, parameters, TEXT escaping, 75-octet folding, and the
// BEGIN/END component tree.

export interface IcsProp {
  name: string;
  params: Record<string, string>;
  value: string;
}

export interface IcsComponent {
  name: string;
  props: IcsProp[];
  children: IcsComponent[];
}

const FOLD_OCTETS = 75;

export function escapeText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

export function unescapeText(text: string): string {
  return text.replace(/\\([\\;,nN])/g, (_m, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}

/** Split a line into chunks of at most 75 octets without cutting a UTF-8 character. */
export function foldLine(line: string): string {
  const out: string[] = [];
  let chunk = '';
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch, 'utf8');
    const limit = out.length === 0 ? FOLD_OCTETS : FOLD_OCTETS - 1;
    if (bytes + size > limit) {
      out.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += ch;
    bytes += size;
  }
  out.push(chunk);
  return out.join('\r\n ');
}

function paramValue(value: string): string {
  return /[;:,"]/.test(value) ? `"${value.replace(/"/g, '')}"` : value;
}

export function propLine(name: string, value: string, params: Record<string, string> = {}): string {
  const head = [name, ...Object.entries(params).map(([k, v]) => `${k}=${paramValue(v)}`)].join(';');
  return foldLine(`${head}:${value}`);
}

export function unfold(text: string): string[] {
  return text.replace(/\r\n|\r/g, '\n').replace(/\n[ \t]/g, '').split('\n').filter((line) => line.length > 0);
}

/** Index of the ':' that ends the name and parameters (a quoted parameter may contain one). */
function valueStart(line: string): number {
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ':' && !quoted) return i;
  }
  return -1;
}

function splitParams(head: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let current = '';
  for (const ch of head) {
    if (ch === '"') quoted = !quoted;
    if (ch === ';' && !quoted) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts;
}

export function parseLine(line: string): IcsProp | null {
  const colon = valueStart(line);
  if (colon < 0) return null;
  const [name, ...rawParams] = splitParams(line.slice(0, colon));
  const params: Record<string, string> = {};
  for (const p of rawParams) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) };
}

/** The component tree of a calendar file; stray lines outside any component are ignored. */
export function parseComponents(text: string): IcsComponent[] {
  const root: IcsComponent = { name: 'ROOT', props: [], children: [] };
  const stack: IcsComponent[] = [root];
  for (const line of unfold(text)) {
    const prop = parseLine(line);
    if (!prop) continue;
    const top = stack[stack.length - 1];
    if (prop.name === 'BEGIN') {
      const child: IcsComponent = { name: prop.value.toUpperCase(), props: [], children: [] };
      top.children.push(child);
      stack.push(child);
    } else if (prop.name === 'END') {
      if (stack.length > 1) stack.pop();
    } else top.props.push(prop);
  }
  return root.children;
}

export function prop(c: IcsComponent, name: string): IcsProp | undefined {
  return c.props.find((p) => p.name === name);
}

export function props(c: IcsComponent, name: string): IcsProp[] {
  return c.props.filter((p) => p.name === name);
}

export function textOf(c: IcsComponent, name: string): string | undefined {
  const p = prop(c, name);
  return p ? unescapeText(p.value) : undefined;
}

/** Every component of these types, at any depth. */
export function findAll(components: IcsComponent[], names: ReadonlySet<string>): IcsComponent[] {
  const out: IcsComponent[] = [];
  const walk = (list: IcsComponent[]) => {
    for (const c of list) {
      if (names.has(c.name)) out.push(c);
      else walk(c.children);
    }
  };
  walk(components);
  return out;
}
