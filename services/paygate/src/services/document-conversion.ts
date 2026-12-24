import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { documentBlocks, renderPdf } from './pdf-document.js';
import type { PdfOptions } from './pdf-document.js';

/**
 * AN APP'S OWN DOCUMENT AS A PDF, IN A THREAD OF ITS OWN.
 *
 * Terms arrive as whatever the app's server sends, and reading HTML or
 * Markdown can take a time that has nothing to do with its length. All apps
 * share one process, so the work is done beside it, for a limited time and
 * with limited memory. What does not finish is not attached; the confirmation
 * links the document instead.
 */

/** Long for terms: some 400 printed pages. A PDF the app serves itself is not converted and may be larger. */
export const MAX_TEXT_BYTES = 1024 * 1024;
const TIME_MS = 20_000;
const MEMORY = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 };

interface Job { contentType: string; body: Uint8Array; options: PdfOptions }

export async function convertDocument(contentType: string, body: Buffer, options: PdfOptions, limits: { timeMs?: number } = {}): Promise<Buffer> {
  if (body.length > MAX_TEXT_BYTES) {
    throw new Error(`The document is ${body.length} bytes of ${contentType.split(';')[0]}; at most ${MAX_TEXT_BYTES} are set as a PDF. Serve a longer one as a PDF.`);
  }
  const timeMs = limits.timeMs ?? TIME_MS;
  const job: Job = { contentType, body: new Uint8Array(body), options };
  const worker = new Worker(__filename, { workerData: { documentConversion: job }, resourceLimits: MEMORY });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Setting the document as a PDF took longer than ${timeMs / 1000} s`)), timeMs);
      worker.once('message', (answer: { pdf?: Uint8Array; error?: string }) => {
        if (answer.pdf) resolve(Buffer.from(answer.pdf));
        else reject(new Error(answer.error));
      });
      worker.once('error', reject);
      worker.once('exit', (code) => reject(new Error(`Setting the document as a PDF ended early (${code})`)));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

async function convert({ contentType, body, options }: Job): Promise<Uint8Array> {
  const blocks = documentBlocks(contentType, Buffer.from(body));
  if (blocks.length === 0) throw new Error(`The document (${contentType.split(';')[0]}) is without any text`);
  return new Uint8Array(await renderPdf(blocks, options));
}

const job = isMainThread ? undefined : (workerData as { documentConversion?: Job } | null)?.documentConversion;
if (job) {
  convert(job).then(
    (pdf) => parentPort!.postMessage({ pdf }),
    (err: unknown) => parentPort!.postMessage({ error: err instanceof Error ? err.message : String(err) }),
  );
}
