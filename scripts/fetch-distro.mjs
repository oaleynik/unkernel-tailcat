import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fetchDistro } from "unkernel/node";

const distro = process.argv[2] || "debian";
const outDir = resolve("public/distros");
const outPath = resolve(outDir, `${distro}.erofs`);

console.log(`Fetching unkernel distro "${distro}"…`);
const cachedPath = await fetchDistro(distro, {
  cacheDir: resolve(".unkernel-cache"),
  onProgress: (p) => {
    if (p.stage === "download" && p.total) {
      const pct = Math.round(((p.loaded ?? 0) / p.total) * 100);
      process.stdout.write(`\rDownloading ${p.file ?? distro}: ${pct}%`);
    } else if (p.stage === "done") {
      process.stdout.write("\n");
    }
  },
});

await mkdir(outDir, { recursive: true });
await copyFile(cachedPath, outPath);
console.log(`Saved ${outPath}`);
