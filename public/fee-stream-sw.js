/**
 * Service Worker Range proxy for seekable progressive FEE (FRC-0120) streaming.
 *
 * Intercepts `/__fee_stream/<sessionId>` requests from <audio> and <video>
 * elements, forwards the HTTP Range request to the owning window's
 * FeeStreamingSession over a MessageChannel, and returns `206 Partial Content`
 * with zero-copy ArrayBuffer transfer.
 */

const STREAM_PREFIX = '/__fee_stream/';
const DEFAULT_CHUNK_WINDOW = 512 * 1024; // 512 KiB per open-ended range request

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function parseRangeHeader(header, totalLength) {
  if (!header) {
    // No Range request: serve the FULL body with 200. Returning only the
    // first chunk here (as this once did) truncates the file at 512KiB
    // while claiming that short length as complete.
    if (totalLength <= 0) return null;
    return { start: 0, end: totalLength - 1, isPartial: false };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return null;
  const [, startStr, endStr] = match;
  let start;
  let end;
  if (startStr === '' && endStr !== '') {
    // Suffix range: bytes=-N
    const suffix = Number(endStr);
    start = Math.max(0, totalLength - suffix);
    end = totalLength - 1;
  } else {
    start = Number(startStr);
    if (endStr === '') {
      end = Math.min(totalLength - 1, start + DEFAULT_CHUNK_WINDOW - 1);
    } else {
      end = Math.min(totalLength - 1, Number(endStr));
    }
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalLength) {
    return null;
  }
  return { start, end, isPartial: true };
}

function askClient(client, payload) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => reject(new Error('FEE stream session timed out')), 30000);
    channel.port1.onmessage = (ev) => {
      clearTimeout(timer);
      if (ev.data && ev.data.error) {
        reject(new Error(ev.data.error));
      } else {
        resolve(ev.data);
      }
    };
    client.postMessage(payload, [channel.port2]);
  });
}

async function handleFeeStreamRequest(event) {
  const url = new URL(event.request.url);
  const sessionId = decodeURIComponent(url.pathname.slice(STREAM_PREFIX.length));
  if (!sessionId) {
    return new Response('Missing session ID', { status: 400 });
  }

  // Find the controlling client (prefer event.clientId, fall back to any window client)
  let client = event.clientId ? await self.clients.get(event.clientId) : null;
  if (!client) {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    client = all[0] || null;
  }
  if (!client) {
    return new Response('No active FEE stream client', { status: 503 });
  }

  try {
    // 1. Get session metadata (totalLength, mimeType)
    const meta = await askClient(client, { type: 'FEE_STREAM_META', sessionId });
    const totalLength = meta.totalLength;
    const mimeType = meta.mimeType || 'application/octet-stream';

    if (event.request.method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'Content-Type': mimeType,
          'Content-Length': String(totalLength),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        },
      });
    }

    const rangeHeader = event.request.headers.get('range');
    const parsed = parseRangeHeader(rangeHeader, totalLength);
    if (!parsed) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${totalLength}` },
      });
    }

    // 2. Ask the page's FeeStreamingSession to decrypt [start, end + 1)
    const result = await askClient(client, {
      type: 'FEE_STREAM_RANGE',
      sessionId,
      start: parsed.start,
      end: parsed.end + 1,
    });

    const bytes = result.buffer;
    const actualEnd = parsed.start + bytes.byteLength - 1;
    const headers = {
      'Content-Type': mimeType,
      'Content-Length': String(bytes.byteLength),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };

    if (rangeHeader) {
      headers['Content-Range'] = `bytes ${parsed.start}-${actualEnd}/${totalLength}`;
      return new Response(bytes, { status: 206, headers });
    }
    return new Response(bytes, { status: 200, headers });
  } catch (err) {
    return new Response(err instanceof Error ? err.message : String(err), { status: 500 });
  }
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith(STREAM_PREFIX)) {
    event.respondWith(handleFeeStreamRequest(event));
  }
});
