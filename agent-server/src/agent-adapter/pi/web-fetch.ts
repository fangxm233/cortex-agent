import { Type } from '@sinclair/typebox';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { saveToolOutput } from './bash-output-cap.js';

export const WEB_FETCH_MAX_REDIRECTS = 5;
export const WEB_FETCH_TIMEOUT_MS = 30_000;
export const WEB_FETCH_MAX_BYTES = 5 * 1024 * 1024;
/** The most characters of a page the model is shown inline. A longer page is saved whole to the
 *  session's tool-results folder and the model gets its start and the file's path: every later step
 *  re-reads what stays in the context. */
export const WEB_FETCH_INLINE_CHARACTERS = 20_000;
export const WEB_FETCH_TRUNCATION_MARKER =
  '\n\n[Content truncated: WebFetch size limit exceeded.]';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REMOVED_HTML_ELEMENTS = ['script', 'style', 'noscript', 'iframe'] as const;
const EMBEDDED_IMAGE_MARKER = '[Embedded image omitted]';

const WebFetchParameters = Type.Object({
  url: Type.String({ description: 'The HTTP or HTTPS URL to fetch.' }),
  prompt: Type.Optional(Type.String({
    description: 'Compatibility-only; ignored. Returns content without summarizing.',
  })),
});

type ResponseKind = 'html' | 'text';

interface AbortScope {
  signal: AbortSignal;
  didTimeout(): boolean;
  dispose(): void;
}

interface ReadResult {
  text: string;
  truncated: boolean;
}

function parseHttpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('WebFetch requires a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('WebFetch only supports HTTP and HTTPS URLs.');
  }
  return url;
}

function createAbortScope(parentSignal: AbortSignal | undefined): AbortScope {
  const controller = new AbortController();
  let timedOut = false;
  const abortFromParent = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener('abort', abortFromParent, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, WEB_FETCH_TIMEOUT_MS);
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    dispose: () => {
      clearTimeout(timeout);
      parentSignal?.removeEventListener('abort', abortFromParent);
    },
  };
}

function discardResponse(response: Response): void {
  const cancellation = response.body?.cancel();
  cancellation?.catch(() => {});
}

function resolveRedirect(response: Response, currentUrl: URL): URL {
  const location = response.headers.get('location');
  if (!location) throw new Error('WebFetch received a redirect without a Location header.');
  let resolved: string;
  try {
    resolved = new URL(location, currentUrl).toString();
  } catch {
    throw new Error(`WebFetch received an invalid redirect target: ${location}`);
  }
  return parseHttpUrl(resolved);
}

async function fetchWithRedirects(initialUrl: URL, signal: AbortSignal): Promise<Response> {
  let currentUrl = initialUrl;
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetch(currentUrl.toString(), { redirect: 'manual', signal });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    if (redirects >= WEB_FETCH_MAX_REDIRECTS) {
      discardResponse(response);
      throw new Error(`WebFetch redirect limit exceeded (${WEB_FETCH_MAX_REDIRECTS}).`);
    }
    try {
      currentUrl = resolveRedirect(response, currentUrl);
    } finally {
      discardResponse(response);
    }
  }
}

function rejectContentType(response: Response, message: string): never {
  discardResponse(response);
  throw new Error(message);
}

function unsupportedContentType(response: Response, mediaType: string): never {
  const kind = mediaType.startsWith('text/') ? 'text' : 'binary';
  return rejectContentType(
    response,
    `WebFetch rejected unsupported ${kind} content-type: ${mediaType}.`,
  );
}

function classifyResponse(response: Response): ResponseKind {
  const rawContentType = response.headers.get('content-type');
  if (!rawContentType) {
    return rejectContentType(response, 'WebFetch response is missing Content-Type.');
  }
  const mediaType = rawContentType.split(';', 1)[0].trim().toLowerCase();
  if (mediaType === 'text/html') return 'html';
  const isApplicationJson = mediaType === 'application/json'
    || (mediaType.startsWith('application/') && mediaType.endsWith('+json'));
  if (mediaType === 'text/plain' || isApplicationJson) return 'text';
  return unsupportedContentType(response, mediaType);
}

async function consumeBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<ReadResult> {
  const decoder = new TextDecoder();
  let text = '';
  let byteCount = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + decoder.decode(), truncated: false };
    const remaining = WEB_FETCH_MAX_BYTES - byteCount;
    if (value.byteLength > remaining) {
      text += decoder.decode(value.subarray(0, remaining), { stream: true }) + decoder.decode();
      await reader.cancel().catch(() => {});
      return { text, truncated: true };
    }
    text += decoder.decode(value, { stream: true });
    byteCount += value.byteLength;
  }
}

async function readResponseBody(response: Response): Promise<ReadResult> {
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  try {
    return await consumeBody(reader);
  } finally {
    reader.releaseLock();
  }
}

function htmlToMarkdown(html: string): string {
  const converter = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
  });
  converter.use(gfm);
  converter.remove([...REMOVED_HTML_ELEMENTS]);
  converter.addRule('embedded-image', {
    filter: (node) => node.nodeName === 'IMG'
      && /^\s*data:/i.test(node.getAttribute('src') ?? ''),
    replacement: () => EMBEDDED_IMAGE_MARKER,
  });
  return converter.turndown(html);
}

/** The first `max` UTF-16 units of `text`, never splitting a surrogate pair. */
function sliceChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max;
  return text.slice(0, end);
}

/** The inline part of a long page: its start, cut back to a line end when one is near. */
function inlineHead(text: string): string {
  const head = sliceChars(text, WEB_FETCH_INLINE_CHARACTERS);
  const cut = head.lastIndexOf('\n');
  return cut > WEB_FETCH_INLINE_CHARACTERS * 0.8 ? head.slice(0, cut) : head;
}

export interface FetchedWebContent {
  /** The page as Markdown (HTML) or as sent (JSON / text). */
  text: string;
  /** The body was cut at {@link WEB_FETCH_MAX_BYTES}. */
  sourceTruncated: boolean;
}

/** What the model is shown: a short page whole; a long one as its start plus where the rest is. */
export async function webFetchOutput(
  page: FetchedWebContent,
  outputDir: string,
  toolCallId: string,
): Promise<string> {
  if (page.text.length <= WEB_FETCH_INLINE_CHARACTERS) {
    return page.sourceTruncated ? page.text + WEB_FETCH_TRUNCATION_MARKER : page.text;
  }
  const head = inlineHead(page.text);
  let file: string;
  try {
    file = await saveToolOutput(page.text, outputDir, toolCallId);
  } catch {
    return head + WEB_FETCH_TRUNCATION_MARKER;
  }
  const total = page.text.length.toLocaleString('en-US');
  const source = page.sourceTruncated ? ' (the download itself stopped at the 5MB limit)' : '';
  return `${head}\n\n[Content truncated: showing the first ${head.length.toLocaleString('en-US')} of ${total} characters${source}. `
    + `Full text saved to: ${file} — read that file (with an offset) for the rest.]`;
}

export async function fetchWebContent(
  inputUrl: string,
  parentSignal?: AbortSignal,
): Promise<FetchedWebContent> {
  const url = parseHttpUrl(inputUrl);
  const abortScope = createAbortScope(parentSignal);
  try {
    const response = await fetchWithRedirects(url, abortScope.signal);
    if (!response.ok) {
      discardResponse(response);
      throw new Error(`WebFetch HTTP ${response.status} ${response.statusText || 'error'}.`);
    }
    const kind = classifyResponse(response);
    const body = await readResponseBody(response);
    const text = kind === 'html' ? htmlToMarkdown(body.text) : body.text;
    return { text, sourceTruncated: body.truncated };
  } catch (error) {
    if (abortScope.didTimeout()) {
      throw new Error(`WebFetch timed out after ${WEB_FETCH_TIMEOUT_MS} ms.`);
    }
    throw error;
  } finally {
    abortScope.dispose();
  }
}

/** PI's web_fetch, saving a long page's full text under `outputDir` (the session's tool-results
 *  folder, as for bash) instead of returning it inline. */
export function createWebFetchTool(outputDir: string): ToolDefinition<typeof WebFetchParameters> {
  return {
    name: 'web_fetch',
    label: 'WebFetch',
    description:
      'Fetch HTTP(S) content locally: HTML as Markdown, JSON/text unchanged. No summarization. '
      + `A page longer than ${WEB_FETCH_INLINE_CHARACTERS.toLocaleString('en-US')} characters is saved to a file; `
      + 'you get its start and the file path.',
    parameters: WebFetchParameters,
    async execute(toolCallId, params, signal, _onUpdate, _ctx) {
      const page = await fetchWebContent(params.url, signal);
      const text = await webFetchOutput(page, outputDir, toolCallId);
      return { content: [{ type: 'text', text }], details: undefined };
    },
  };
}
