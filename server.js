import express from "express";
import multer from "multer";
import { GoogleGenAI } from "@google/genai";
import ffmpegPath from "ffmpeg-static";
import ffprobeStatic from "ffprobe-static";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import archiver from "archiver";

const execFileAsync = promisify(execFile);
const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const MAX_FILE_MB = Number(process.env.MAX_FILE_MB || 450);
const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ["video/mp4", "video/quicktime", "video/webm", "video/x-msvideo", "video/x-matroska"];
    cb(allowed.includes(file.mimetype) ? null : new Error("Format video tidak didukung. Gunakan MP4, MOV, WEBM, AVI, atau MKV."), allowed.includes(file.mimetype));
  }
});

app.use(express.static("public"));
app.get("/api/health", (_req, res) => res.json({ ok: true, model: MODEL }));

function parseJson(text) {
  const clean = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const first = clean.indexOf("{");
  const last = clean.lastIndexOf("}");
  if (first < 0 || last < first) throw new Error("AI tidak mengembalikan format hasil yang benar.");
  return JSON.parse(clean.slice(first, last + 1));
}

async function waitForFile(ai, name) {
  let file = await ai.files.get({ name });
  for (let i = 0; i < 60 && file.state === "PROCESSING"; i++) {
    await new Promise(r => setTimeout(r, 2000));
    file = await ai.files.get({ name });
  }
  if (file.state !== "ACTIVE") throw new Error("Gemini gagal memproses video. Coba video yang lebih kecil atau format MP4.");
  return file;
}

app.post("/api/create-clips", upload.single("video"), async (req, res) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "clipper-"));
  let uploadedGeminiName;
  try {
    if (!process.env.GEMINI_API_KEY) throw new Error("API key belum dipasang di server.");
    if (!req.file) throw new Error("Pilih video terlebih dahulu.");

    const description = String(req.body.description || "").trim();
    const clipDuration = Number(req.body.duration || 15);
    const maxClips = Math.min(20, Math.max(1, Number(req.body.maxClips || 5)));
    if (!description) throw new Error("Isi deskripsi momen yang ingin dicari.");
    if (![15, 20, 30].includes(clipDuration)) throw new Error("Durasi klip harus 15, 20, atau 30 detik.");

    const inputPath = req.file.path;
    const { stdout: probeOut } = await execFileAsync(ffprobeStatic.path, [
      "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", inputPath
    ]);
    const videoDuration = Number(probeOut.trim());
    if (!Number.isFinite(videoDuration) || videoDuration < 1) throw new Error("Durasi video tidak dapat dibaca.");
    if (videoDuration < clipDuration) throw new Error(`Video harus berdurasi minimal ${clipDuration} detik untuk membuat klip dengan durasi tersebut.`);

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const uploaded = await ai.files.upload({
      file: inputPath,
      config: { mimeType: req.file.mimetype || "video/mp4", displayName: req.file.originalname }
    });
    uploadedGeminiName = uploaded.name;
    const activeFile = await waitForFile(ai, uploaded.name);

    const prompt = `
Analisis video ini untuk menemukan momen yang paling cocok dengan permintaan pengguna.
Permintaan pengguna: "${description}"
Durasi video: ${videoDuration.toFixed(2)} detik.
Durasi setiap klip yang diminta: ${clipDuration} detik.
Maksimal jumlah klip: ${maxClips}.

Pilih momen yang benar-benar terlihat/terdengar dan paling relevan. Jangan mengarang kejadian.
Untuk setiap momen, berikan timestamp titik tengah momen (dalam detik), judul pendek, dan alasan relevansi.
Pilih momen yang berbeda dan tidak saling tumpang tindih jika memungkinkan.
Pastikan rentang klip ${clipDuration} detik dapat diambil dari video. Titik tengah harus memungkinkan klip penuh.
Balas HANYA JSON valid dengan format:
{"clips":[{"center_seconds":42.5,"title":"Momen menarik","reason":"Sesuai deskripsi karena ..."}]}
Jika tidak ada momen yang cocok, kembalikan {"clips":[]}.
`;
    const result = await ai.models.generateContent({
      model: MODEL,
      contents: [{ role: "user", parts: [
        { fileData: { fileUri: activeFile.uri, mimeType: activeFile.mimeType || req.file.mimetype } },
        { text: prompt }
      ] }]
    });
    const parsed = parseJson(result.text || "");
    const candidates = Array.isArray(parsed.clips) ? parsed.clips : [];
    const safeCandidates = candidates
      .filter(c => Number.isFinite(Number(c.center_seconds)))
      .map(c => {
        const start = Math.max(0, Math.min(videoDuration - clipDuration, Number(c.center_seconds) - clipDuration / 2));
        return { start, end: start + clipDuration, title: String(c.title || "Momen pilihan").slice(0, 90), reason: String(c.reason || "").slice(0, 240) };
      })
      .sort((a, b) => a.start - b.start);

    const chosen = [];
    for (const c of safeCandidates) {
      if (chosen.every(x => c.end <= x.start || c.start >= x.end)) chosen.push(c);
      if (chosen.length >= maxClips) break;
    }
    if (!chosen.length) {
      await fs.rm(inputPath, { force: true });
      return res.status(200).json({ clips: [], message: "Tidak ditemukan momen yang cocok. Coba deskripsi yang lebih spesifik." });
    }

    const outputDir = path.join(tempDir, "clips");
    await fs.mkdir(outputDir, { recursive: true });
    const clips = [];
    for (let i = 0; i < chosen.length; i++) {
      const c = chosen[i];
      const filename = `clip-${String(i + 1).padStart(2, "0")}.mp4`;
      const outputPath = path.join(outputDir, filename);
      await execFileAsync(ffmpegPath, [
        "-y", "-ss", c.start.toFixed(3), "-i", inputPath, "-t", String(clipDuration),
        "-map", "0:v:0", "-map", "0:a?", "-c:v", "libx264", "-preset", "veryfast",
        "-crf", "23", "-c:a", "aac", "-movflags", "+faststart", outputPath
      ]);
      clips.push({
        id: i + 1, filename, title: c.title, reason: c.reason,
        start: Number(c.start.toFixed(1)), end: Number(c.end.toFixed(1)),
        url: `/api/download/${path.basename(tempDir)}/${filename}`
      });
    }

    const zipPath = path.join(tempDir, "all-clips.zip");
    await new Promise((resolve, reject) => {
      const output = fsSyncCreateWriteStream(zipPath);
      const archive = archiver("zip", { zlib: { level: 5 } });
      output.on("close", resolve);
      archive.on("error", reject);
      archive.pipe(output);
      archive.directory(outputDir, false);
      archive.finalize();
    });
    await fs.rm(inputPath, { force: true });
    res.json({ clips, zipUrl: `/api/download-zip/${path.basename(tempDir)}`, message: `Berhasil membuat ${clips.length} klip.` });
  } catch (err) {
    res.status(400).json({ error: err.message || "Terjadi kesalahan saat memproses video." });
  } finally {
    if (req.file?.path) await fs.rm(req.file.path, { force: true }).catch(() => {});
    if (uploadedGeminiName && process.env.DELETE_GEMINI_UPLOADS !== "false" && process.env.GEMINI_API_KEY) {
      try { const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }); await ai.files.delete({ name: uploadedGeminiName }); } catch {}
    }
    // Keep generated clips available for a short period; remove temp job after 6 hours.
    setTimeout(() => fs.rm(tempDir, { recursive: true, force: true }).catch(() => {}), 6 * 60 * 60 * 1000).unref?.();
  }
});

function fsSyncCreateWriteStream(file) {
  // Create a stream without exposing filesystem paths to the browser.
  return requireWriteStream(file);
}
function requireWriteStream(file) {
  return createWriteStream(file);
}
import { createWriteStream } from "node:fs";

app.get("/api/download/:job/:file", async (req, res) => {
  const file = path.basename(req.params.file);
  const full = path.join(os.tmpdir(), path.basename(req.params.job), "clips", file);
  try { await fs.access(full); res.download(full); } catch { res.status(404).send("File tidak ditemukan atau masa simpan sudah habis."); }
});
app.get("/api/download-zip/:job", async (req, res) => {
  const full = path.join(os.tmpdir(), path.basename(req.params.job), "all-clips.zip");
  try { await fs.access(full); res.download(full, "hasil-klip.zip"); } catch { res.status(404).send("File ZIP tidak ditemukan atau masa simpan sudah habis."); }
});

app.use((err, _req, res, _next) => res.status(400).json({ error: err.message || "Permintaan tidak valid." }));
app.listen(PORT, () => console.log(`AI Auto Clip Cutter running on ${PORT}`));
