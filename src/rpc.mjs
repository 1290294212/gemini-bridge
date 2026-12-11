import http2 from 'node:http2';
import { lengthDelimited, parse } from '../vendor/gemini-app2api/native-wire/protobuf.mjs';

const fault = code => Object.assign(new Error(code), { code, status: 503 });
const METHODS = new Set([
  'SetCloudCodeURL', 'GetAllCascadeTrajectories', 'GetCascadeTrajectory', 'CancelCascadeInvocation',
]);
export const stringField = (number, text) => lengthDelimited(number, Buffer.from(text));

function integer(field) {
  if (!field || field.wire !== 0) return undefined;
  let value = 0, shift = 0;
  for (const byte of field.payload) {
    value += (byte & 127) * 2 ** shift;
    if (!(byte & 128)) return Number.isSafeInteger(value) ? value : undefined;
    shift += 7;
  }
  return undefined;
}
function unique(fields, number) {
  const matches = fields.filter(field => field.number === number);
  if (matches.length > 1) throw fault('HOST_RPC_INVALID_RESPONSE');
  return matches[0];
}

// History is opaque: only top-level status is decoded. The vendored parser has
// a 16MiB limit, so larger full trajectories require a bounded field scan.
export function decodeStatus(bytes) {
  if (bytes.length <= 16 * 1024 * 1024) return integer(unique(parse(bytes), 2));
  let offset = 0, status, count = 0;
  function read() {
    let value = 0, shift = 0;
    for (let index = 0; index < 10; index++) {
      if (offset >= bytes.length) throw fault('HOST_RPC_INVALID_RESPONSE');
      const byte = bytes[offset++];
      value += (byte & 127) * 2 ** shift;
      if (!Number.isSafeInteger(value)) throw fault('HOST_RPC_INVALID_RESPONSE');
      if (!(byte & 128)) return value;
      shift += 7;
    }
    throw fault('HOST_RPC_INVALID_RESPONSE');
  }
  while (offset < bytes.length) {
    const key = read(), number = Math.floor(key / 8), wire = key % 8;
    if (!number) throw fault('HOST_RPC_INVALID_RESPONSE');
    if (wire === 0) {
      const value = read();
      if (number === 2) {
        if (++count > 1) throw fault('HOST_RPC_INVALID_RESPONSE');
        status = value;
      }
    } else if (wire === 2) {
      const size = read();
      offset += size;
    } else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else throw fault('HOST_RPC_INVALID_RESPONSE');
    if (offset > bytes.length) throw fault('HOST_RPC_INVALID_RESPONSE');
  }
  return status;
}

export function decodeSummaries(bytes) {
  return parse(bytes).filter(field => field.number === 1 && field.wire === 2).map(entry => {
    const fields = parse(entry.payload), key = unique(fields, 1), value = unique(fields, 2);
    if (key?.wire !== 2 || value?.wire !== 2) throw fault('HOST_RPC_INVALID_RESPONSE');
    const summary = parse(value.payload);
    const status = integer(unique(summary, 5)), busy = integer(unique(summary, 21));
    if (busy !== undefined && busy !== 0 && busy !== 1) throw fault('HOST_RPC_INVALID_RESPONSE');
    return { conversationId: key.payload.toString('utf8'), status, notFullyIdle: busy === 1 };
  });
}

export function createRpc({
  address = process.env.ANTIGRAVITY_LS_ADDRESS, token = process.env.ANTIGRAVITY_CSRF_TOKEN,
  timeoutMs = 10000, maxResponseBytes = 32 * 1024 * 1024,
} = {}) {
  let url;
  try {
    url = new URL(address?.includes('://') ? address : 'http://' + address);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || !url.port || url.username || url.password || url.pathname !== '/'
      || url.search || url.hash || typeof token !== 'string' || !token) throw Error();
  } catch { throw fault('HOST_RPC_CONFIG_INVALID'); }

  async function call(method, bytes = Buffer.alloc(0)) {
    if (!METHODS.has(method) || !Buffer.isBuffer(bytes) || bytes.length > 4096) {
      throw fault('HOST_RPC_CONFIG_INVALID');
    }
    return new Promise((resolve, reject) => {
      const session = http2.connect(url.origin);
      let request, done = false, status, grpcStatus, size = 0;
      const chunks = [];
      function finish(error, value) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        request?.close();
        session.destroy();
        error ? reject(error) : resolve(value);
      }
      const timer = setTimeout(() => finish(fault('HOST_RPC_TIMEOUT')), timeoutMs);
      session.on('error', () => finish(fault('HOST_RPC_FAILED')));
      request = session.request({
        ':method': 'POST', ':path': '/exa.language_server_pb.LanguageServerService/' + method,
        'content-type': 'application/grpc', te: 'trailers', 'x-codeium-csrf-token': token,
      });
      const headers = values => {
        if (values[':status'] !== undefined) status = Number(values[':status']);
        if (values['grpc-status'] !== undefined) grpcStatus = Number(values['grpc-status']);
      };
      request.on('response', headers);
      request.on('trailers', headers);
      request.on('error', () => finish(fault('HOST_RPC_FAILED')));
      request.on('data', chunk => {
        size += chunk.length;
        if (size > maxResponseBytes + 5) return finish(fault('HOST_RPC_RESPONSE_TOO_LARGE'));
        chunks.push(chunk);
      });
      request.on('end', () => {
        const framed = Buffer.concat(chunks);
        if (method === 'GetCascadeTrajectory' && status === 200 && grpcStatus === 5) {
          return finish(fault('HOST_CONVERSATION_NOT_FOUND'));
        }
        if (status !== 200 || grpcStatus !== 0) return finish(fault('HOST_RPC_FAILED'));
        if (framed.length < 5 || framed[0] !== 0 || framed.readUInt32BE(1) !== framed.length - 5) {
          return finish(fault('HOST_RPC_INVALID_RESPONSE'));
        }
        finish(null, framed.subarray(5));
      });
      const header = Buffer.alloc(5);
      header.writeUInt32BE(bytes.length, 1);
      request.end(Buffer.concat([header, bytes]));
    });
  }
  return Object.freeze({
    async setEndpoint(endpoint) { await call('SetCloudCodeURL', stringField(1, endpoint)); },
    async getStatus(cid) { return decodeStatus(await call('GetCascadeTrajectory', stringField(1, cid))); },
    async list() { return decodeSummaries(await call('GetAllCascadeTrajectories')); },
    async cancel(cid) { await call('CancelCascadeInvocation', stringField(1, cid)); },
  });
}
