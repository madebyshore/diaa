// @ts-check
/**
 * mirror-videos.mjs — post-`nuxt generate` step for the STATIC production
 * build only (`pnpm run build`). Never runs for `build:ssr`.
 *
 * Why this exists: every project video is a raw Sanity file asset
 * (2160×3840 H.264 at ~14 Mbps, ~138 MB across 12 files) and the site
 * served them straight from `cdn.sanity.io/files/...` to every visitor.
 * That counts against the Sanity project's bandwidth quota, which is on the
 * free plan and was at 80%. Vercel (Pro, 1 TB) can serve the same bytes from
 * the static output instead, so after the site is generated this script:
 *
 *   1. walks the generated `.html` and `.json` files for Sanity VIDEO URLs
 *      (`https://cdn.sanity.io/files/<project>/<dataset>/<hash>.mp4|webm|mov`),
 *      in both plain form (`<video src>`, `_payload.json`) and the `\u002F`
 *      escaped form Nuxt's inline payload uses inside the HTML;
 *   2. downloads each unique video once and re-encodes it smaller with
 *      ffmpeg (from the `ffmpeg-static` devDependency);
 *   3. writes the result to `<public>/media/<hash>-v1.mp4`;
 *   4. rewrites every reference to `/media/<hash>-v1.mp4`.
 *
 * Image URLs (`cdn.sanity.io/images/...`) are deliberately NOT touched:
 * they go through Sanity's image pipeline (resizing, srcset rungs) and are
 * not the bandwidth problem.
 *
 * The SSR preview build keeps live Sanity URLs on purpose — editors upload
 * new draft videos there, and a build-time mirror would never see them.
 * That is why this runs from the `build` script and not from a Nuxt hook.
 *
 * Failure policy: an encode failure (or a missing ffmpeg binary) falls back
 * to publishing the original file unchanged, with a loud warning; that is a
 * bigger file, not a broken site. A DOWNLOAD failure exits non-zero, because
 * carrying on would leave a reference pointing at a file that doesn't exist.
 */

import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Encode settings. Bump ENCODE_VERSION whenever any of the other values here
// change: the version is part of every published filename, and `/media/*`
// is served with an immutable Cache-Control header, so a new encode under
// an old name would never reach browsers that already cached the old one.
//
// Measured on the 20 MB source: 1440w / CRF 26 → 7.7 MB, 1080w / CRF 28 →
// 3.8 MB. 1440 keeps the detail cover sharp on a 2× desktop display.
// ---------------------------------------------------------------------------

/** Encode-settings version, appended to every output filename. */
const ENCODE_VERSION = "v1";
/** Maximum output width in px; smaller sources are never upscaled. */
const MAX_WIDTH = 1440;
/** x264 constant rate factor (lower = better quality, bigger file). */
const CRF = 26;
/** x264 speed/efficiency preset. */
const PRESET = "medium";
/** How many originals to download from Sanity at once. Encodes run one at a time. */
const DOWNLOAD_CONCURRENCY = 4;
/** Attempts per download before the build is failed. */
const DOWNLOAD_ATTEMPTS = 3;

/** apps/fe — this file lives in apps/fe/scripts/. */
const FE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * Where `nuxt generate` may have written the static site. Locally Nitro uses
 * its `static` preset (`.output/public`). On Vercel it auto-detects the
 * `vercel-static` preset and writes the Build Output API layout instead
 * (`.vercel/output/static`), which Vercel deploys in preference to
 * vercel.json's `outputDirectory`. Both are checked; see resolvePublicDir().
 */
const PUBLIC_DIR_CANDIDATES = [
  join(FE_ROOT, ".vercel", "output", "static"),
  join(FE_ROOT, ".output", "public"),
];

/**
 * Persistent cache across builds, so an unchanged video is neither
 * downloaded from Sanity (the quota we are protecting) nor re-encoded.
 * Best-effort: locally this survives between builds; on Vercel it only
 * helps if the build cache restores node_modules, which is not guaranteed.
 */
const CACHE_DIR = join(FE_ROOT, "node_modules", ".cache", "sanity-video-mirror");
const CACHE_ORIGINALS_DIR = join(CACHE_DIR, "originals");
const CACHE_ENCODED_DIR = join(CACHE_DIR, "encoded");

/** Public URL path (and directory name under the public dir) for mirrored videos. */
const MEDIA_SEGMENT = "media";

/** File extensions treated as video. Everything else under /files/ is left alone. */
const VIDEO_EXTENSIONS = ["mp4", "webm", "mov"];

/**
 * Matches a Sanity video file URL in any of the encodings found in the
 * generated output. The path separator is one of:
 *   `/`        plain HTML attributes and JSON payloads
 *   `\u002F`   Nuxt's inline `<script>` payload inside the HTML (devalue)
 *   `\/`       JSON with escaped slashes (not seen today; handled anyway)
 * Each separator is matched independently, but a real URL uses one style
 * throughout. A trailing `?query` or `#fragment`, if ever present, is left
 * in place after the rewritten path (harmless on a static file).
 *
 * Capture groups: 1 project, 2 dataset, 3 hash, 4 extension.
 */
const SEP = String.raw`(?:\/|\\u002[Ff]|\\\/)`;
const VIDEO_URL_PATTERN = new RegExp(
  String.raw`https:${SEP}${SEP}cdn\.sanity\.io${SEP}files${SEP}([A-Za-z0-9]+)${SEP}([A-Za-z0-9_-]+)${SEP}([0-9a-f]{40})\.(${VIDEO_EXTENSIONS.join("|")})`,
  "g",
);

/**
 * @typedef {object} VideoRef
 * @property {string} hash      Sanity asset hash (content hash, 40 hex chars).
 * @property {string} ext       Original file extension.
 * @property {string} url       Canonical, unescaped download URL.
 */

/**
 * @typedef {object} MirrorResult
 * @property {VideoRef} ref
 * @property {string} fileName      Filename written under `<public>/media/`.
 * @property {number} originalBytes Size of the Sanity original (0 if unknown on a cache hit).
 * @property {number} outputBytes   Size of the published file.
 * @property {boolean} cacheHit     True when neither download nor encode ran.
 * @property {boolean} encoded      False when the original was published unchanged.
 */

/**
 * Picks the directory `nuxt generate` just wrote. A CLI argument wins
 * (`node scripts/mirror-videos.mjs path/to/public`); otherwise, of the
 * known candidates that contain an `index.html`, the most recently written
 * one is used — so a stale `.output/public` left over from a local build
 * can never shadow a fresh `.vercel/output/static`, or vice versa.
 *
 * @returns {Promise<string>}
 */
async function resolvePublicDir() {
  const argDir = process.argv[2];
  if (argDir) {
    return resolve(argDir);
  }

  /** @type {{ dir: string, mtimeMs: number } | null} */
  let newest = null;
  for (const dir of PUBLIC_DIR_CANDIDATES) {
    const indexFile = join(dir, "index.html");
    if (!existsSync(indexFile)) continue;
    const { mtimeMs } = await stat(indexFile);
    if (!newest || mtimeMs > newest.mtimeMs) {
      newest = { dir, mtimeMs };
    }
  }

  if (!newest) {
    throw new Error(
      `[media] no generated site found (looked for index.html in ${PUBLIC_DIR_CANDIDATES.map((d) => relative(FE_ROOT, d)).join(", ")}). Run nuxt generate first.`,
    );
  }
  return newest.dir;
}

/**
 * Recursively lists every `.html` and `.json` file under `dir`. Those are
 * the only file types in the generated output that carry Sanity video URLs
 * (the JS chunks never do — URLs arrive as data, not code).
 *
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function listContentFiles(dir) {
  /** @type {string[]} */
  const files = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await listContentFiles(fullPath);
      files.push(...nested);
    } else if (entry.name.endsWith(".html") || entry.name.endsWith(".json")) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * Scans the given files and returns one VideoRef per unique asset hash.
 *
 * @param {string[]} files
 * @returns {Promise<Map<string, VideoRef>>}
 */
async function collectVideoRefs(files) {
  /** @type {Map<string, VideoRef>} */
  const refs = new Map();
  for (const file of files) {
    const content = await readFile(file, "utf8");
    for (const match of content.matchAll(VIDEO_URL_PATTERN)) {
      const [, project, dataset, hash, ext] = match;
      if (refs.has(hash)) continue;
      refs.set(hash, {
        hash,
        ext,
        url: `https://cdn.sanity.io/files/${project}/${dataset}/${hash}.${ext}`,
      });
    }
  }
  return refs;
}

/**
 * Resolves the ffmpeg binary shipped by `ffmpeg-static`. Returns null (and
 * the caller falls back to publishing originals) when the package is
 * missing or its postinstall never downloaded the binary — pnpm 10 skips
 * dependency install scripts unless the package is listed under
 * `onlyBuiltDependencies` in pnpm-workspace.yaml.
 *
 * @returns {Promise<string | null>}
 */
async function resolveFfmpeg() {
  try {
    const mod = await import("ffmpeg-static");
    /** @type {string | null} */
    const binaryPath = mod.default ?? null;
    if (binaryPath && existsSync(binaryPath)) {
      return binaryPath;
    }
    console.warn(`[media] WARNING: ffmpeg-static is installed but its binary is missing (${binaryPath}).`);
    return null;
  } catch (error) {
    console.warn(`[media] WARNING: could not load ffmpeg-static: ${String(error)}`);
    return null;
  }
}

/**
 * Downloads `url` to `destination`, writing to a temp file first and
 * renaming at the end so an interrupted download never leaves a truncated
 * file that a later build would mistake for a cache hit. Retries a few
 * times on network or HTTP errors before giving up.
 *
 * @param {string} url
 * @param {string} destination
 * @returns {Promise<void>}
 */
async function downloadFile(url, destination) {
  const tempPath = `${destination}.download`;
  /** @type {unknown} */
  let lastError = null;

  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      // `Readable.fromWeb` expects Node's web-stream type; fetch's body is
      // the DOM ReadableStream type in the checker's eyes, same object.
      const body = Readable.fromWeb(/** @type {import("node:stream/web").ReadableStream} */ (response.body));
      await pipeline(body, createWriteStream(tempPath));
      await rename(tempPath, destination);
      return;
    } catch (error) {
      lastError = error;
      await rm(tempPath, { force: true });
      console.warn(`[media] download attempt ${attempt}/${DOWNLOAD_ATTEMPTS} failed for ${url}: ${String(error)}`);
    }
  }
  throw new Error(`download failed after ${DOWNLOAD_ATTEMPTS} attempts: ${url} (${String(lastError)})`);
}

/**
 * Runs `worker` over `items` with at most `limit` in flight at once.
 * Collects every rejection instead of stopping at the first, so one bad
 * download still lets the others finish (and get cached) before the build
 * fails.
 *
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<void>} worker
 * @returns {Promise<unknown[]>} The errors, empty when everything succeeded.
 */
async function runWithConcurrency(items, limit, worker) {
  /** @type {unknown[]} */
  const errors = [];
  let nextIndex = 0;

  /** Pulls the next item until the queue is drained. */
  async function lane() {
    while (nextIndex < items.length) {
      const item = items[nextIndex];
      nextIndex += 1;
      try {
        await worker(item);
      } catch (error) {
        errors.push(error);
      }
    }
  }

  const lanes = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) {
    lanes.push(lane());
  }
  await Promise.all(lanes);
  return errors;
}

/**
 * Re-encodes `input` to `output` with the settings at the top of this file:
 * audio stripped (these are muted loops), scaled down to MAX_WIDTH, H.264
 * in yuv420p for universal playback, and `+faststart` so the moov atom sits
 * at the front and the browser can start playing before the file finishes.
 * Writes to a temp file and renames on success, for the same cache-safety
 * reason as downloadFile().
 *
 * @param {string} ffmpegPath
 * @param {string} input
 * @param {string} output
 * @returns {Promise<void>}
 */
async function encodeVideo(ffmpegPath, input, output) {
  const tempPath = `${output}.encoding.mp4`;
  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    input,
    "-an",
    "-vf",
    // The single quotes are ffmpeg filtergraph quoting (the comma inside
    // min() would otherwise split the filter chain), not shell quoting.
    `scale='min(${MAX_WIDTH},iw)':-2`,
    "-c:v",
    "libx264",
    "-crf",
    String(CRF),
    "-preset",
    PRESET,
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    tempPath,
  ];

  await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(undefined);
      } else {
        reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`));
      }
    });
  });

  await rename(tempPath, output);
}

/**
 * Formats a byte count as megabytes for the log.
 *
 * @param {number} bytes
 * @returns {string}
 */
function formatMB(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Produces the published file for one video and copies it into
 * `<public>/media/`. Order of preference:
 *   1. cached encode for this ENCODE_VERSION → copy, no network, no ffmpeg;
 *   2. encode the (cached or freshly downloaded) original → cache + copy;
 *   3. encode impossible or failed → publish the original unchanged under
 *      `<hash>.<ext>`. The Sanity hash is a content hash, so that name is
 *      still safe to cache immutably. Not cached as an encode, so the next
 *      build with a working ffmpeg tries again.
 * The original must already be in the cache unless (1) applies; the caller
 * downloads first.
 *
 * @param {VideoRef} ref
 * @param {string | null} ffmpegPath
 * @param {string} mediaDir
 * @returns {Promise<MirrorResult>}
 */
async function mirrorOne(ref, ffmpegPath, mediaDir) {
  const encodedName = `${ref.hash}-${ENCODE_VERSION}.mp4`;
  const encodedCachePath = join(CACHE_ENCODED_DIR, encodedName);
  const originalCachePath = join(CACHE_ORIGINALS_DIR, `${ref.hash}.${ref.ext}`);
  const originalBytes = existsSync(originalCachePath) ? (await stat(originalCachePath)).size : 0;

  if (existsSync(encodedCachePath)) {
    await copyFile(encodedCachePath, join(mediaDir, encodedName));
    const outputBytes = (await stat(encodedCachePath)).size;
    return { ref, fileName: encodedName, originalBytes, outputBytes, cacheHit: true, encoded: true };
  }

  if (ffmpegPath) {
    try {
      await encodeVideo(ffmpegPath, originalCachePath, encodedCachePath);
      await copyFile(encodedCachePath, join(mediaDir, encodedName));
      const outputBytes = (await stat(encodedCachePath)).size;
      return { ref, fileName: encodedName, originalBytes, outputBytes, cacheHit: false, encoded: true };
    } catch (error) {
      console.warn(`[media] WARNING: encode failed for ${ref.hash}, publishing the original unchanged.`);
      console.warn(`[media]          ${String(error)}`);
    }
  } else {
    console.warn(`[media] WARNING: no ffmpeg, publishing the original of ${ref.hash} unchanged (${formatMB(originalBytes)}).`);
  }

  const fallbackName = `${ref.hash}.${ref.ext}`;
  await copyFile(originalCachePath, join(mediaDir, fallbackName));
  return { ref, fileName: fallbackName, originalBytes, outputBytes: originalBytes, cacheHit: false, encoded: false };
}

/**
 * Replaces every Sanity video URL in the given files with its mirrored
 * `/media/...` path, keeping the separator style of each match (`/`,
 * `\u002F` or `\/`) so the inline JSON payload stays valid and decodes to
 * the same string the `<video src>` attribute carries — the home → detail
 * hand-off moves one live `<video>` element, so the two must agree.
 *
 * @param {string[]} files
 * @param {Map<string, string>} fileNameByHash
 * @returns {Promise<number>} How many files changed.
 */
async function rewriteReferences(files, fileNameByHash) {
  let rewrittenCount = 0;
  for (const file of files) {
    const content = await readFile(file, "utf8");
    const updated = content.replace(VIDEO_URL_PATTERN, (match, _project, _dataset, hash) => {
      const fileName = fileNameByHash.get(hash);
      if (!fileName) return match;
      let separator = "/";
      if (/\\u002[Ff]/.test(match)) separator = String.raw`\u002F`;
      else if (match.includes("\\/")) separator = "\\/";
      return `${separator}${MEDIA_SEGMENT}${separator}${fileName}`;
    });
    if (updated !== content) {
      await writeFile(file, updated);
      rewrittenCount += 1;
    }
  }
  return rewrittenCount;
}

/**
 * Entry point: find → download (parallel) → encode (sequential) → copy →
 * rewrite → report. Exits non-zero only on download failure or an
 * unexpected error.
 *
 * @returns {Promise<void>}
 */
async function main() {
  const publicDir = await resolvePublicDir();
  const mediaDir = join(publicDir, MEDIA_SEGMENT);
  console.log(`[media] mirroring Sanity videos into ${relative(FE_ROOT, mediaDir)}/ (encode ${ENCODE_VERSION}: ${MAX_WIDTH}w, CRF ${CRF}, ${PRESET})`);

  const files = await listContentFiles(publicDir);
  const refs = [...(await collectVideoRefs(files)).values()];
  console.log(`[media] found ${refs.length} unique video(s) across ${files.length} html/json file(s)`);
  if (refs.length === 0) return;

  await mkdir(CACHE_ORIGINALS_DIR, { recursive: true });
  await mkdir(CACHE_ENCODED_DIR, { recursive: true });
  await mkdir(mediaDir, { recursive: true });

  // Download only what is needed: an encoded cache hit needs nothing, and
  // a cached original (e.g. after an ENCODE_VERSION bump) needs no network.
  const toDownload = refs.filter((ref) => {
    const encodedCached = existsSync(join(CACHE_ENCODED_DIR, `${ref.hash}-${ENCODE_VERSION}.mp4`));
    const originalCached = existsSync(join(CACHE_ORIGINALS_DIR, `${ref.hash}.${ref.ext}`));
    return !encodedCached && !originalCached;
  });
  if (toDownload.length > 0) {
    console.log(`[media] downloading ${toDownload.length} original(s) from Sanity`);
  }
  const downloadErrors = await runWithConcurrency(toDownload, DOWNLOAD_CONCURRENCY, async (ref) => {
    await downloadFile(ref.url, join(CACHE_ORIGINALS_DIR, `${ref.hash}.${ref.ext}`));
  });
  if (downloadErrors.length > 0) {
    for (const error of downloadErrors) {
      console.error(`[media] ERROR: ${String(error)}`);
    }
    console.error(`[media] ${downloadErrors.length} download(s) failed; references left untouched, failing the build.`);
    process.exit(1);
  }

  const needsEncode = refs.some((ref) => !existsSync(join(CACHE_ENCODED_DIR, `${ref.hash}-${ENCODE_VERSION}.mp4`)));
  const ffmpegPath = needsEncode ? await resolveFfmpeg() : null;

  /** @type {MirrorResult[]} */
  const results = [];
  for (const ref of refs) {
    const result = await mirrorOne(ref, ffmpegPath, mediaDir);
    results.push(result);
    const sizes = result.originalBytes > 0
      ? `${formatMB(result.originalBytes)} → ${formatMB(result.outputBytes)}`
      : formatMB(result.outputBytes);
    const status = result.cacheHit ? "cache hit" : result.encoded ? "cache miss, encoded" : "cache miss, ORIGINAL (not encoded)";
    console.log(`[media]   ${result.fileName}  ${sizes}  (${status})`);
  }

  /** @type {Map<string, string>} */
  const fileNameByHash = new Map();
  for (const result of results) {
    fileNameByHash.set(result.ref.hash, result.fileName);
  }
  const rewrittenCount = await rewriteReferences(files, fileNameByHash);

  let totalOriginal = 0;
  let totalOutput = 0;
  let cacheHits = 0;
  let unencoded = 0;
  for (const result of results) {
    totalOriginal += result.originalBytes;
    totalOutput += result.outputBytes;
    if (result.cacheHit) cacheHits += 1;
    if (!result.encoded) unencoded += 1;
  }
  const originalLabel = totalOriginal > 0 ? `${formatMB(totalOriginal)} → ` : "";
  console.log(
    `[media] done: ${results.length} video(s), ${originalLabel}${formatMB(totalOutput)}, ${cacheHits} cache hit(s), ${rewrittenCount} file(s) rewritten`,
  );
  if (unencoded > 0) {
    console.warn(`[media] WARNING: ${unencoded} video(s) shipped as unencoded originals — check ffmpeg.`);
  }
}

main().catch((error) => {
  console.error(`[media] ERROR: ${error instanceof Error ? error.stack : String(error)}`);
  process.exit(1);
});
