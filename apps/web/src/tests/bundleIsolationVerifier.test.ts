import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'roundset-isolation-'));
  roots.push(root);
  for (const dir of ['scripts','dist/assets/nested','src/pages']) mkdirSync(path.join(root,dir), {recursive:true});
  const script = path.join(root,'scripts','verify-bundle-isolation.mjs');
  copyFileSync(fileURLToPath(new URL('../../scripts/verify-bundle-isolation.mjs', import.meta.url)),script);
  writeFileSync(path.join(root,'dist/assets/main.js'),'export const candidate = true;');
  writeFileSync(path.join(root,'src/pages/InterviewPage.tsx'),'export const interview = true;');
  const run = () => execFileSync(process.execPath,[script], { encoding:'utf8', stdio:'pipe' });
  return { root, run };
}
describe('recursive production isolation verifier', () => {
  it('accepts a clean candidate bundle', () => { expect(fixture().run()).toContain('[PASS]'); });
  it('rejects nested WASM, tampered JSEP WASM, and model assets', () => {
    const {root,run} = fixture();
    writeFileSync(path.join(root,'dist/assets/nested/runtime.wasm'),'synthetic');
    expect(run).toThrow();
    rmSync(path.join(root,'dist/assets/nested/runtime.wasm'));
    writeFileSync(path.join(root,'dist/assets/ort-wasm-simd-threaded.jsep-FAKE0000.wasm'),'tampered');
    expect(run).toThrow();
    rmSync(path.join(root,'dist/assets/ort-wasm-simd-threaded.jsep-FAKE0000.wasm'));
    writeFileSync(path.join(root,'dist/assets/nested/model.onnx'),'synthetic');
    expect(run).toThrow();
  });
  it('rejects laboratory or remote model strings in nested worker modules', () => {
    const {root,run} = fixture();
    const worker=path.join(root,'dist/assets/nested/worker.mjs');
    for (const forbidden of ['Welcome to your practice interview.','VoiceLabPage','cdn.jsdelivr.net/npm/onnxruntime-web','cdn.jsdelivr.net/npm/@ricky0123/vad-web']) {
      writeFileSync(worker,JSON.stringify(forbidden));
      expect(run).toThrow();
    }
  });
});
