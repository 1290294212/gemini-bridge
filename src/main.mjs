import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAccounts } from './accounts.mjs';
import { createGemini } from './gemini.mjs';
import { createHost, fault, publicError } from './host.mjs';
import { isAppData, listenForChecks, newPipe } from './route-gate.mjs';
import { createAdmin } from './admin.mjs';

/** Import-safe entry point; test dependencies never contact a real language server. */
export async function startRuntime({ env = process.env, dependencies = {} } = {}) {
  if (typeof env.ANTIGRAVITY_SIDECAR_UI_TOKEN !== 'string'
    || !env.ANTIGRAVITY_SIDECAR_UI_TOKEN.trim()) throw fault('ADMIN_TOKEN_REQUIRED', 503);
  const port = Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535
    || !env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) throw fault('ADMIN_CONFIG_INVALID', 503);
  const dataDir = path.join(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'gemini-bridge-for-antigravity');
  const routePipe = process.platform === 'win32' ? newPipe() : null;
  const host = await (dependencies.createHost ?? createHost)({
    dataDir, routePipe,
    accounts: dependencies.createAccounts ?? createAccounts,
    gemini: dependencies.createGemini ?? (options => createGemini({ ...options, splitProtocol: true })),
    ...dependencies.hostOptions,
  });
  let admin, stopGate;
  try {
    if (!dependencies.createHost && await isAppData(dataDir)) stopGate = await listenForChecks(host, undefined, routePipe);
    admin = await (dependencies.createAdmin ?? createAdmin)({
      host, token: env.ANTIGRAVITY_SIDECAR_UI_TOKEN, port,
      ...dependencies.adminOptions,
    });
  } catch (error) { await stopGate?.(); await host.close(); throw error; }
  let closePromise;
  return Object.freeze({
    host, admin,
    close() {
      // Host restores native routing before management/account resources disappear.
      closePromise ??= (async () => {
        const stopped = stopGate?.();
        const result = await host.close();
        await stopped;
        await admin.close();
        return result;
      })();
      return closePromise;
    },
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let runtime, ending = false;
  const stop = async () => {
    if (ending) return;
    ending = true;
    try {
      const result = await runtime?.close();
      if (result?.restoreStatus === 'failed') process.stderr.write('Gemini Bridge for Antigravity: HOST_RESTORE_FAILED\n');
      if (result?.storageStatus === 'failed') process.stderr.write('Gemini Bridge for Antigravity: CONTINUATION_STORAGE_FAILED\n');
    } catch { process.stderr.write('Gemini Bridge for Antigravity: HOST_SHUTDOWN_FAILED\n'); }
    process.exitCode = 0;
  };
  try {
    runtime = await startRuntime();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.once('SIGHUP', stop);
  } catch (error) {
    process.stderr.write('Gemini Bridge for Antigravity: ' + publicError(error).body.error.code + '\n');
    process.exitCode = 1;
  }
}
