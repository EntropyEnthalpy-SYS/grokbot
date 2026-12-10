import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ImageStudio } from "../src/agent/images.ts";
import { PhotoSearch, pickedNumbers } from "../src/links/photos.ts";

/** A noisy picture (so it isn't icon-sized) in the given format. */
function picture(name: string, size = "1600x800"): Buffer {
  const path = join(mkdtempSync(join(tmpdir(), "pic-")), name);
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", `nullsrc=s=${size},geq=random(1)*255:128:128`, "-frames:v", "1", path]);
  return readFileSync(path);
}

function photoSearch(files: Record<string, { data: Buffer; status?: number }>, body: unknown, answer: string) {
  const looked: { prompt: string; images: number }[] = [];
  const downloaded: string[] = [];
  const search = new PhotoSearch({
    tavilyKey: "k",
    fetchImpl: (async () => Response.json(body)) as typeof fetch,
    download: async (url) => {
      downloaded.push(url);
      const file = files[url];
      if (!file) throw new Error("ENOTFOUND");
      return { url, status: file.status ?? 200, contentType: "image/jpeg", data: file.data, truncated: false };
    },
    look: async (_system, prompt, images) => (looked.push({ prompt, images: images.length }), answer),
  });
  return { search, looked, downloaded };
}

test("photos: only real, distinct picture files reach the model, 1080p ones first; its picks come back in its order, up to 2560 px", async () => {
  const a = picture("a.jpg");
  const hd = picture("hd.jpg", "3000x1500");
  const b = picture("b.png", "300x400");
  const { search, looked, downloaded } = photoSearch(
    {
      "https://cdn/a.jpg": { data: a },
      "https://cdn/same.jpg": { data: a },
      "https://cdn/login.jpg": { data: Buffer.from("<html>" + "x".repeat(20_000)) },
      // ffmpeg would open the files a playlist names.
      "https://cdn/playlist.jpg": { data: Buffer.from("#EXTM3U\nfile:///etc/passwd\n" + "#".repeat(20_000)) },
      "https://cdn/403.jpg": { data: a, status: 403 },
      "https://cdn/b.png": { data: b },
      "https://cdn/thumb.jpg": { data: picture("thumb.jpg", "280x280") },
      "https://cdn/hd.jpg": { data: hd },
    },
    {
      images: [
        { url: "https://cdn/a.jpg", title: "Ju Jingyi at an event" }, { url: "https://cdn/same.jpg" }, { url: "https://cdn/login.jpg" }, { url: "https://cdn/playlist.jpg" },
        { url: "https://cdn/403.jpg" }, { url: "https://cdn/gone.jpg" }, { url: "https://lookaside.instagram.com/x.jpg" }, { url: "https://cdn/site-logo.png" },
        { url: "https://cdn/thumb.jpg" }, { url: "https://cdn/hd.jpg", title: "Ju Jingyi HD" },
      ],
      results: [{ url: "https://page.example/star", title: "Star page", images: [{ url: "https://cdn/b.png" }, { url: "https://cdn/a.jpg" }] }],
    },
    "2, 1, 9",
  );
  const photos = await search.find("鞠婧祎 写真", 3);
  assert.equal(looked[0]!.images, 3);
  assert.match(looked[0]!.prompt, /1\. Ju Jingyi HD \(cdn, 3000×1500\)\n2\. Ju Jingyi at an event \(page\.example, 1600×800\)\n3\. Star page \(page\.example, 300×400\)/);
  assert.ok(!downloaded.some((url) => /instagram|logo/.test(url)));
  assert.deepEqual(photos.map((p) => p.source), ["https://page.example/star", "https://cdn/hd.jpg"]);
  const size = (data: Buffer) => execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height", "-of", "csv=p=0", "-"], { input: data, encoding: "utf8" }).trim();
  assert.deepEqual(photos.map((p) => size(p.data)), ["mjpeg,1600,800", "mjpeg,2560,1280"], "JPEG for Telegram: shrunk to 2560, never enlarged");
});

test("photos: nothing is posted when the model rejects all, and nothing is shown to it when no file could be used", async () => {
  const body = { images: [{ url: "https://cdn/a.jpg" }], results: [] };
  assert.deepEqual(await photoSearch({ "https://cdn/a.jpg": { data: picture("a.jpg") } }, body, "none").search.find("x", 3), []);
  const empty = photoSearch({}, body, "1");
  assert.deepEqual(await empty.search.find("x", 3), []);
  assert.equal(empty.looked.length, 0);
  assert.deepEqual(pickedNumbers("3, 1, 3, 12, 0", 8), [3, 1]);
});

test("photos: a transparent background becomes white, not black", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "pic-")), "clear.png");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "nullsrc=s=300x300,geq=random(1)*255:128:128,format=rgba,colorchannelmixer=aa=0", "-frames:v", "1", path]);
  const { search } = photoSearch({ "https://cdn/clear.png": { data: readFileSync(path) } }, { images: [{ url: "https://cdn/clear.png" }] }, "1");
  const [found] = await search.find("snoopy", 1);
  const pixels = execFileSync("ffmpeg", ["-v", "error", "-i", "-", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "gray", "-"], { input: found!.data });
  assert.ok(pixels[0]! > 250, `average brightness ${pixels[0]}`);
});

test("find_photos: one request uses one of the member's daily images; a failed search tells the model not to fake it", async () => {
  const images = new ImageStudio(async () => Buffer.from(""), 1);
  const found = [{ data: Buffer.from("1"), source: "https://a/" }, { data: Buffer.from("2"), source: "https://b/" }];
  const asked: number[] = [];
  const tool = images.photoTool("k", { find: async (_q: string, count: number) => (asked.push(count), found) } as never);
  const turn = images.begin("k", { userId: 5, unlimited: false });
  assert.equal((await tool.execute("1", { query: "x", count: 99 })).isError, false);
  assert.deepEqual([asked, turn.found], [[4], found]);
  assert.match(JSON.stringify(await tool.execute("2", { query: "y" })), /today's limit/);

  const broken = images.photoTool("k2", { find: async () => Promise.reject(new Error("HTTP 432")) } as never);
  images.begin("k2", { userId: 6, unlimited: true });
  const failed = await broken.execute("1", { query: "x" });
  assert.equal(failed.isError, true);
  assert.match(JSON.stringify(failed), /HTTP 432[\s\S]*Don't draw a real person/);
});
