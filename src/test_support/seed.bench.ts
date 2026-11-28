// Seed throughput, by hand (not in CI): pnpm bench:seed, SEED_MB=1000 pnpm bench:seed.
// Builds a seed file of ~SEED_MB with the lib, then times writing it into a
// plain and an encrypted pool, next to a raw OPFS write of the same bytes.
import { inject, it } from "vitest";
import { BrowserPlatform } from "../platform/browser";
import { fillSeedSchema, readPages, rows, seed } from "./seed";

declare module "vitest" {
  export interface ProvidedContext {
    seedMb: number;
  }
}

const uid = () => crypto.randomUUID();
/** label padding per invoice: ~3.8 KB of file per invoice with its FTS and index (measured) */
const PAD = 1500;
const mb = (bytes: number) => (bytes / 1e6).toFixed(0);
const rate = (bytes: number, ms: number) => `${((bytes / 1e6 / ms) * 1000).toFixed(0)} Mo/s`;

async function open(dbName: string, encryptionKey?: string) {
  const p = new BrowserPlatform({ dbName, namespace: uid(), ...(encryptionKey ? { encryptionKey } : {}) });
  await p.start();
  return p;
}

async function removePool(dbName: string) {
  const pools = await (await navigator.storage.getDirectory()).getDirectoryHandle("sync-sqlite");
  for (let attempt = 0; ; attempt++) {
    try {
      return await pools.removeEntry(dbName, { recursive: true });
    } catch (e) {
      if (attempt >= 20) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

async function rawOpfsWrite(file: Uint8Array<ArrayBuffer>, chunk: number): Promise<number> {
  const root = await navigator.storage.getDirectory();
  const name = `raw-${uid()}`;
  const handle = await root.getFileHandle(name, { create: true });
  const t = performance.now();
  const w = await handle.createWritable();
  for (let i = 0; i < file.length; i += chunk) await w.write(file.subarray(i, i + chunk));
  await w.close();
  const ms = performance.now() - t;
  await root.removeEntry(name);
  return ms;
}

it("seed throughput", async () => {
  const target = inject("seedMb");
  const sourceName = `bench-source-${uid()}`;
  // an encrypted source: its pages keep the cipher's reserved bytes, so the seed fits both targets
  const source = await open(sourceName, "source-key");
  let t = performance.now();
  await fillSeedSchema(source, Math.ceil((target * 1e6) / 3800), PAD);
  const file = await readPages(source);
  await source.close();
  await removePool(sourceName);
  console.log(`${navigator.userAgent}\nseed de ${mb(file.length)} Mo construit en ${((performance.now() - t) / 1000).toFixed(0)} s`);

  for (const key of [undefined, "k1"]) {
    const dbName = `bench-${uid()}`;
    const p = await open(dbName, key);
    t = performance.now();
    await seed(p, file);
    const seedMs = performance.now() - t;
    t = performance.now();
    const check = await rows(p, "PRAGMA quick_check");
    const checkMs = performance.now() - t;
    await p.close();
    await removePool(dbName);
    console.log(
      `base ${key ? "chiffrée" : "en clair"} : seed ${(seedMs / 1000).toFixed(1)} s = ${rate(file.length, seedMs)}` +
        ` · quick_check ${(checkMs / 1000).toFixed(1)} s (${check[0]})`,
    );
  }
  const rawMs = await rawOpfsWrite(file, 16 << 20);
  console.log(`OPFS brut (même fichier, morceaux de 16 Mo) : ${rate(file.length, rawMs)}`);
});
