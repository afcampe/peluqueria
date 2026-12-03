// Cliente mínimo de almacenamiento compatible con S3 (iDrive e2, Impossible Cloud, AWS, MinIO…) con firma SigV4
// hecha con node:crypto y fetch: sin dependencias. Solo lo que necesitan las copias de seguridad: subir (sencilla o
// por partes), listar, descargar y borrar. Se evita el SDK de AWS porque pesa decenas de megas para cuatro
// operaciones y porque sus versiones recientes añaden sumas CRC32 que varios proveedores compatibles rechazan.
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

const EMPTY_HASH = crypto.createHash('sha256').update('').digest('hex');
const sha256hex = (data: crypto.BinaryLike) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key: crypto.BinaryLike | crypto.KeyObject, data: string) => crypto.createHmac('sha256', key).update(data).digest();

/** Codificación URI de SigV4 (RFC 3986: solo quedan sin codificar A-Z a-z 0-9 - _ . ~). */
export const uriEncode = (str: string) =>
  encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodeKey = (key: string) => String(key).split('/').map(uriEncode).join('/');

interface SignOpts {
  method: string; url: URL; headers?: Record<string, string>; payloadHash?: string;
  accessKey: string; secretKey: string; region: string; service?: string; date?: Date;
}

/** Firma una petición con AWS Signature Version 4 y devuelve las cabeceras que hay que enviar. */
export function signRequest({ method, url, headers = {}, payloadHash = EMPTY_HASH, accessKey, secretKey, region, service = 's3', date = new Date() }: SignOpts) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const all: Record<string, string> = { ...headers, host: url.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash };
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
  const names = Object.keys(lower).sort();
  const query = [...url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [method, url.pathname || '/', query, names.map((n) => `${n}:${lower[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, day), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');
  return {
    ...headers,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
}

// ---------------------------------------------------------------- XML (lo justo, sin dependencias)
// Las respuestas que se leen aquí son planas: <Key>…</Key>, <IsTruncated>…</IsTruncated>, <Error><Code>…
const unescapeXml = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Primer valor de una etiqueta, o null. */
export function xmlValue(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? unescapeXml(m[1].trim()) : null;
}

/** Todos los bloques de una etiqueta (p. ej. cada <Contents>…</Contents>). */
export const xmlBlocks = (xml: string, tag: string) =>
  [...xml.matchAll(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]);

export interface S3Error extends Error { status?: number; code?: string }

async function s3Error(res: Response, what: string): Promise<S3Error> {
  let code = '';
  let message = '';
  try {
    const body = await res.text();
    code = xmlValue(body, 'Code') ?? '';
    message = xmlValue(body, 'Message') ?? '';
  } catch { /* sin cuerpo */ }
  const err: S3Error = new Error(`Error del almacenamiento al ${what}: HTTP ${res.status}${code ? ` ${code}` : ''}${message ? ` · ${message}` : ''}`);
  err.status = res.status;
  err.code = code;
  return err;
}

export interface S3Options {
  endpoint: string; region?: string; bucket: string; accessKey: string; secretKey: string;
  forcePathStyle?: boolean; partSize?: number; timeout?: number; retries?: number;
  fetch?: typeof globalThis.fetch;
}

export interface S3Object { key: string; size: number; lastModified: Date | null }

/** Crea un cliente para un bucket. `timeout` limita cada petición y `retries` los reintentos (ante red o 5xx). */
export function createS3Client(opts: S3Options) {
  const endpoint = new URL(/^https?:\/\//i.test(opts.endpoint) ? opts.endpoint : `https://${opts.endpoint}`);
  const region = opts.region || 'us-east-1';
  const pathStyle = opts.forcePathStyle !== false;
  const partSize = opts.partSize || 16 * 1024 * 1024; // S3 exige al menos 5 MB por parte (salvo la última)
  const doFetch = opts.fetch || globalThis.fetch;
  const base = endpoint.pathname.replace(/\/+$/, '');

  function urlFor(key = '', query: Record<string, string> = {}) {
    const u = new URL(endpoint.href);
    if (!pathStyle) u.hostname = `${opts.bucket}.${endpoint.hostname}`;
    const prefix = pathStyle ? `${base}/${uriEncode(opts.bucket)}` : base;
    u.pathname = key ? `${prefix}/${encodeKey(key)}` : (prefix || '/');
    u.search = '';
    for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    return u;
  }

  async function request(method: string, key: string, { query = {}, body, headers = {}, what, timeout = 120_000 }: {
    query?: Record<string, string>; body?: Buffer | string; headers?: Record<string, string>; what: string; timeout?: number;
  }) {
    const url = urlFor(key, query);
    const payloadHash = body ? sha256hex(body) : EMPTY_HASH;
    const signed = signRequest({ method, url, headers, payloadHash, accessKey: opts.accessKey, secretKey: opts.secretKey, region });
    const res = await doFetch(url, {
      method, headers: signed, body,
      signal: AbortSignal.timeout(opts.timeout ? Math.min(opts.timeout, timeout) : timeout),
    });
    if (!res.ok) throw await s3Error(res, what);
    return res;
  }

  async function withRetry<T>(fn: () => Promise<T>, tries = opts.retries || 3): Promise<T> {
    for (let i = 1; ; i++) {
      try { return await fn(); } catch (e) {
        const err = e as S3Error;
        if (i >= tries || (err.status && err.status < 500 && err.status !== 429)) throw err;
        await new Promise((r) => setTimeout(r, 1000 * i));
      }
    }
  }

  const client = {
    region,
    pathStyle,

    async putObject(key: string, body: Buffer, { contentType = 'application/octet-stream' } = {}) {
      const res = await withRetry(() => request('PUT', key, { body, headers: { 'content-type': contentType }, what: 'subir la copia', timeout: 600_000 }));
      return { etag: res.headers.get('etag') };
    },

    /** Sube un stream: si cabe en una parte, con un PUT; si no, por partes (multipart). */
    async uploadStream(key: string, stream: AsyncIterable<Buffer | string> & { destroy?: () => void }, { contentType = 'application/octet-stream' } = {}) {
      let chunks: Buffer[] = [];
      let buffered = 0;
      let size = 0;
      let uploadId: string | null = null;
      const parts: Array<{ partNumber: number; etag: string | null }> = [];
      const sendPart = async () => {
        const body = Buffer.concat(chunks);
        chunks = [];
        buffered = 0;
        if (!uploadId) {
          const res = await request('POST', key, { query: { uploads: '' }, headers: { 'content-type': contentType }, what: 'empezar la subida por partes' });
          uploadId = xmlValue(await res.text(), 'UploadId');
          if (!uploadId) throw new Error('El almacenamiento no ha devuelto el identificador de la subida por partes.');
        }
        const partNumber = parts.length + 1;
        const res = await withRetry(() => request('PUT', key, { query: { partNumber: String(partNumber), uploadId: uploadId! }, body, what: `subir la parte ${partNumber}`, timeout: 600_000 }));
        parts.push({ partNumber, etag: res.headers.get('etag') });
      };
      try {
        for await (const chunk of stream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
          chunks.push(buf);
          buffered += buf.length;
          size += buf.length;
          if (buffered >= partSize) await sendPart();
        }
        if (!uploadId) {
          await client.putObject(key, Buffer.concat(chunks), { contentType });
          return { size, parts: 1 };
        }
        if (buffered) await sendPart();
        const body = `<CompleteMultipartUpload>${parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
        const res = await request('POST', key, { query: { uploadId }, body, headers: { 'content-type': 'application/xml' }, what: 'terminar la subida por partes', timeout: 600_000 });
        // Algunos proveedores responden 200 con un <Error> en el cuerpo.
        const text = await res.text();
        if (/<Error>/.test(text)) throw new Error(`Error del almacenamiento al terminar la subida: ${xmlValue(text, 'Code') ?? ''} ${xmlValue(text, 'Message') ?? ''}`.trim());
        return { size, parts: parts.length };
      } catch (err) {
        if (uploadId) { try { await request('DELETE', key, { query: { uploadId }, what: 'cancelar la subida' }); } catch { /* lo limpia la regla del bucket */ } }
        (stream as Readable).destroy?.();
        throw err;
      }
    },

    /** Una página del listado (ListObjectsV2). S3 devuelve como mucho 1000 objetos por página. */
    async listPage(prefix = '', { token = null, maxKeys = 1000 }: { token?: string | null; maxKeys?: number } = {}) {
      const query: Record<string, string> = { 'list-type': '2', prefix, 'max-keys': String(maxKeys) };
      if (token) query['continuation-token'] = token;
      const res = await withRetry(() => request('GET', '', { query, what: 'listar las copias' }));
      const body = await res.text();
      const items: S3Object[] = xmlBlocks(body, 'Contents').map((c) => ({
        key: xmlValue(c, 'Key') ?? '',
        size: Number(xmlValue(c, 'Size')) || 0,
        lastModified: xmlValue(c, 'LastModified') ? new Date(xmlValue(c, 'LastModified')!) : null,
      })).filter((o) => o.key);
      const next = xmlValue(body, 'IsTruncated') === 'true' ? xmlValue(body, 'NextContinuationToken') : null;
      return { items, next };
    },

    /** Lista todos los objetos con ese prefijo, página a página. */
    async listObjects(prefix = '', { maxKeys = 1000, maxPages = 100 } = {}) {
      const out: S3Object[] = [];
      let token: string | null = null;
      let pages = 0;
      do {
        const page: { items: S3Object[]; next: string | null } = await client.listPage(prefix, { token, maxKeys });
        out.push(...page.items);
        token = page.next;
        pages++;
      } while (token && pages < maxPages);
      return out;
    },

    /** Descarga un objeto. */
    async getObject(key: string) {
      const res = await request('GET', key, { what: 'descargar la copia', timeout: 3_600_000 });
      return {
        stream: Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
        size: Number(res.headers.get('content-length')) || null,
      };
    },

    async deleteObject(key: string) {
      await request('DELETE', key, { what: 'borrar una copia antigua' });
    },
  };
  return client;
}

export type S3Client = ReturnType<typeof createS3Client>;
