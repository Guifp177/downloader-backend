// Backend online para baixar vídeos/áudios.
// Deploy pronto para Render.com (plano Free).
//
// Endpoints:
//   POST /analyze  { url }                       -> { title, thumbnail, duration, videoFormats, audioFormats }
//   POST /download { url, mode, formatId, ... }  -> stream do arquivo (attachment)
//
// Requisitos: Node >= 18. Instala yt-dlp e ffmpeg automaticamente via npm.

import express from "express";
import cors from "cors";
import { spawn } from "child_process";
import ytdlp from "youtube-dl-exec";
import ffmpegPath from "ffmpeg-static";

const app = express();
app.use(cors()); // uso pessoal — libera geral. Restrinja com { origin: "https://seu-site" } se quiser.
app.use(express.json({ limit: "1mb" }));

app.get("/", (_req, res) => res.json({ ok: true, service: "downloader-backend" }));

// -------------------- ANALYZE --------------------
app.post("/analyze", async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== "string") return res.status(400).json({ error: "URL obrigatória" });

  try {
    const info = await ytdlp(url, {
      dumpSingleJson: true,
      noWarnings: true,
      noCallHome: true,
      preferFreeFormats: true,
      youtubeSkipDashManifest: true,
    });

    const formats = Array.isArray(info.formats) ? info.formats : [];

    // Vídeos progressivos (com áudio) ou só vídeo — agrupamos por altura.
    const videoBuckets = new Map();
    for (const f of formats) {
      if (!f.height) continue;
      if (f.vcodec === "none") continue;
      const key = f.height;
      const existing = videoBuckets.get(key);
      const score = (f.acodec !== "none" ? 1000 : 0) + (f.tbr || 0);
      if (!existing || score > existing._score) {
        videoBuckets.set(key, { ...f, _score: score });
      }
    }
    const videoFormats = [...videoBuckets.values()]
      .sort((a, b) => b.height - a.height)
      .map((f) => ({
        id: String(f.format_id),
        label: `${f.height}p${f.ext ? ` · ${f.ext.toUpperCase()}` : ""}`,
        ext: f.ext || "mp4",
        height: f.height,
      }));

    const audioFormats = formats
      .filter((f) => f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none"))
      .map((f) => ({
        id: String(f.format_id),
        label: `${f.ext?.toUpperCase() || "AUDIO"}${f.abr ? ` · ${Math.round(f.abr)} kbps` : ""}`,
        ext: f.ext || "m4a",
        bitrate: f.abr,
      }));

    res.json({
      title: info.title || "Sem título",
      thumbnail: info.thumbnail || (info.thumbnails?.at(-1)?.url ?? ""),
      duration: info.duration || 0,
      uploader: info.uploader || info.channel || "",
      videoFormats: videoFormats.length ? videoFormats : [{ id: "best", label: "Melhor disponível", ext: "mp4" }],
      audioFormats,
    });
  } catch (err) {
    console.error("analyze error:", err?.stderr || err?.message || err);
    res.status(500).json({ error: "Falha ao analisar URL. Verifique se o link é público e suportado." });
  }
});

// -------------------- DOWNLOAD --------------------
// Streams: yt-dlp (stdout) -> ffmpeg (stdin) -> HTTP response.
app.post("/download", async (req, res) => {
  const { url, mode, videoHeight, audioExt = "mp3", audioBitrate = 192, trim } = req.body || {};
  if (!url) return res.status(400).json({ error: "URL obrigatória" });
  if (mode !== "audio" && mode !== "video") return res.status(400).json({ error: "mode inválido" });

  // Seleção de formato para yt-dlp
  let ytFormat;
  if (mode === "audio") {
    ytFormat = "bestaudio/best";
  } else {
    ytFormat = videoHeight
      ? `bestvideo[height<=${videoHeight}]+bestaudio/best[height<=${videoHeight}]/best`
      : "best";
  }

  // Nome do arquivo
  const ext = mode === "audio" ? audioExt : "mp4";
  const safeName = `download-${Date.now()}.${ext}`;
  res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
  res.setHeader(
    "Content-Type",
    mode === "audio"
      ? (audioExt === "mp3" ? "audio/mpeg" : audioExt === "wav" ? "audio/wav" : "audio/mp4")
      : "video/mp4",
  );

  // yt-dlp escreve mídia bruta em stdout.
  const ytBin = ytdlp.exec ? null : null; // usamos spawn manual via binário do pacote
  const ytdlpBinaryPath = (await import("youtube-dl-exec")).default.constants
    ? undefined
    : undefined;

  // youtube-dl-exec expõe o binário via .exec — mas para stream cru, chamamos spawn direto.
  // O binário fica em node_modules/youtube-dl-exec/bin/yt-dlp
  const ytdlpPath = new URL("./node_modules/youtube-dl-exec/bin/yt-dlp", import.meta.url).pathname;

  const ytArgs = [
    url,
    "-f", ytFormat,
    "-o", "-",
    "--no-warnings",
    "--no-call-home",
    "--quiet",
  ];
  // Merge de video+audio precisa passar por ffmpeg externo se saída for stdout — o próprio ffmpeg abaixo cuida.

  const yt = spawn(ytdlpPath, ytArgs, { stdio: ["ignore", "pipe", "pipe"] });

  // Argumentos do ffmpeg (converte/corta/remuxa)
  const ff = ["-hide_banner", "-loglevel", "error", "-i", "pipe:0"];
  if (trim && typeof trim.start === "number" && typeof trim.end === "number") {
    ff.push("-ss", String(trim.start), "-to", String(trim.end));
  }
  if (mode === "audio") {
    ff.push("-vn");
    if (audioExt === "mp3") ff.push("-c:a", "libmp3lame", "-b:a", `${audioBitrate}k`, "-f", "mp3");
    else if (audioExt === "wav") ff.push("-c:a", "pcm_s16le", "-f", "wav");
    else ff.push("-c:a", "aac", "-b:a", `${audioBitrate}k`, "-f", "ipod"); // m4a
  } else {
    // Vídeo: remuxa para mp4 fragmentado (streamável em stdout)
    ff.push("-c:v", "copy", "-c:a", "aac", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4");
  }
  ff.push("pipe:1");

  const ffmpeg = spawn(ffmpegPath, ff, { stdio: ["pipe", "pipe", "pipe"] });

  yt.stdout.pipe(ffmpeg.stdin);
  ffmpeg.stdout.pipe(res);

  yt.stderr.on("data", (d) => console.error("[yt-dlp]", d.toString()));
  ffmpeg.stderr.on("data", (d) => console.error("[ffmpeg]", d.toString()));

  const cleanup = () => { try { yt.kill(); } catch {} try { ffmpeg.kill(); } catch {} };
  res.on("close", cleanup);

  yt.on("error", (e) => { console.error("yt spawn err", e); if (!res.headersSent) res.status(500).end("yt-dlp erro"); cleanup(); });
  ffmpeg.on("error", (e) => { console.error("ffmpeg spawn err", e); if (!res.headersSent) res.status(500).end("ffmpeg erro"); cleanup(); });

  ffmpeg.on("close", (code) => {
    if (code !== 0 && !res.writableEnded) {
      console.error("ffmpeg exit", code);
    }
    res.end();
  });
});

const port = process.env.PORT || 3001;
app.listen(port, () => console.log(`downloader-backend on :${port}`));
