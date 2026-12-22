import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

// Use the actual native messaging protocol and an isolated SQLite file. Only
// YouTube Music is simulated. No profile, saved account or network is used.
export async function nativeFixture(t, {initialize = true} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'mmrpgs-fixture-'));
  let child;
  async function close() {
    if (child.exitCode !== null) return;
    const exited = once(child, 'close');
    child.stdin.end();
    assert.equal((await exited)[0], 0);
  }
  async function restart() {
    if (child) await close();
    child = spawn(process.env.PYTHON || 'python3', [
      '-I', '-c', 'import sys; sys.path.insert(0,sys.argv[1]); import host; host.serve(sys.argv[2],sys.stdin.buffer,sys.stdout.buffer)',
      fileURLToPath(new URL('../native', import.meta.url)), directory
    ], {stdio: ['pipe', 'pipe', 'inherit']});
    const pending = new Map();
    let buffer = Buffer.alloc(0);
    let next = 1;
    child.stdout.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const size = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0, littleEndian);
        if (buffer.length < size + 4) break;
        const reply = JSON.parse(buffer.subarray(4, size + 4));
        buffer = buffer.subarray(size + 4);
        const handler = pending.get(reply.id);
        if (reply.part !== undefined) {
          const parts = handler.fragments ??= [];
          assert.equal(parts.length, reply.part);
          parts.push(reply.text);
          if (parts.length < reply.parts) continue;
          reply.result = JSON.parse(parts.join(''));
        }
        pending.delete(reply.id);
        if (reply.ok) handler.resolve(reply.result);
        else handler.reject(new Error(reply.error));
      }
    });
    child.on('close', () => {
      for (const {reject} of pending.values()) reject(new Error('Native helper stopped before replying.'));
    });
    ui.db = (op, data = {}) => new Promise((resolve, reject) => {
      const id = next++;
      pending.set(id, {resolve, reject});
      const body = Buffer.from(JSON.stringify({id, account: 'fixture', version: '4.0.0', op, data}));
      child.stdin.write(Buffer.concat([Buffer.from(new Uint32Array([body.length]).buffer), body]));
    });
  }
  const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  const ui = {restart, checkpoint() {}, report() {}, post() {throw Error('Unexpected request.');}};
  await restart();
  t.after(async () => {await close(); await rm(directory, {recursive: true, force: true});});
  if (initialize) {
    await ui.db('refresh.begin', {mode: 'all', playlists: []});
    await ui.db('refresh.finish');
  }
  return ui;
}
