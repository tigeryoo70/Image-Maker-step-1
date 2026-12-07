import 'dotenv/config';
import express, { Request, Response } from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const OPENAI_BASE = 'https://api.openai.com/v1';

const ROLE_LABELS: Record<string, string> = {
  base: 'Base image',
  reference: 'Reference image',
};

const OPENAI_LEGACY_SIZES = [
  { size: '1024x1024', ratio: 1 },
  { size: '1536x1024', ratio: 1536 / 1024 },
  { size: '1024x1536', ratio: 1024 / 1536 },
];

const OPENAI_TARGET_AREA = 2_000_000;

function round16(n: number) {
  return Math.max(16, Math.round(n / 16) * 16);
}

function parseRatio(ratio: string | undefined): number | null {
  if (!ratio || ratio === 'AUTO') return null;
  const [w, h] = ratio.split(':').map(Number);
  if (!w || !h) return null;
  return w / h;
}

function legacyOpenAISize(ratio: string | undefined): string {
  const target = parseRatio(ratio);
  if (!target) return 'auto';
  let best = OPENAI_LEGACY_SIZES[0];
  let bestDiff = Infinity;
  for (const opt of OPENAI_LEGACY_SIZES) {
    const diff = Math.abs(Math.log(opt.ratio / target));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = opt;
    }
  }
  return best.size;
}

function customOpenAISize(ratio: string | undefined): string {
  const target = parseRatio(ratio);
  if (!target) return 'auto';
  const width = Math.min(3840, round16(Math.sqrt(OPENAI_TARGET_AREA * target)));
  const height = Math.min(3840, round16(Math.sqrt(OPENAI_TARGET_AREA / target)));
  return `${width}x${height}`;
}

const OPENAI_QUALITY_BY_RESOLUTION: Record<string, string> = {
  AUTO: 'auto',
  '1K': 'low',
  '2K': 'medium',
  '4K': 'high',
};

function isLegacyOpenAIModel(model: string | undefined): boolean {
  return /^gpt-image-1(\b|[-_]|$)/i.test(model || '');
}

async function handleGemini(req: Request, res: Response) {
  const { model, prompt, images = [], ratio, resolution } = req.body || {};
  const apiKey = req.body?.apiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(400).json({ error: 'Missing API key' });
  if (!model) return res.status(400).json({ error: 'Missing model name' });

  const parts: any[] = [{ text: prompt || '' }];
  for (const img of images) {
    if (img?.data && img?.mimeType) {
      if (img.role && ROLE_LABELS[img.role]) {
        parts.push({ text: `${ROLE_LABELS[img.role]}:` });
      }
      parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
    }
  }

  const generationConfig: Record<string, any> = { responseModalities: ['IMAGE', 'TEXT'] };
  const imageConfig: Record<string, any> = {};
  if (ratio && ratio !== 'AUTO') imageConfig.aspectRatio = ratio;
  if (resolution && resolution !== 'AUTO') imageConfig.imageSize = resolution;
  if (Object.keys(imageConfig).length) generationConfig.imageConfig = imageConfig;

  const url = `${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  try {
    const geminiRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig,
      }),
    });

    const json = (await geminiRes.json()) as any;
    if (!geminiRes.ok) {
      return res.status(geminiRes.status).json({
        error: json?.error?.message || 'Gemini API error',
        details: json,
      });
    }

    const candidateParts = json?.candidates?.[0]?.content?.parts || [];
    const imagePart = candidateParts.find((p: any) => p.inlineData?.data);
    const textPart = candidateParts.find((p: any) => p.text)?.text;

    if (!imagePart) {
      return res.status(502).json({
        error: 'Model did not return an image',
        text: textPart,
        details: json,
      });
    }

    return res.json({
      image: `data:${imagePart.inlineData.mimeType};base64,${imagePart.inlineData.data}`,
      text: textPart || null,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Request failed' });
  }
}

async function handleOpenAI(req: Request, res: Response) {
  const { model, prompt, images = [], ratio, resolution } = req.body || {};
  const apiKey = req.body?.apiKey || process.env.OPENAI_API_KEY;
  if (!apiKey) return res.status(400).json({ error: 'Missing API key' });
  if (!model) return res.status(400).json({ error: 'Missing model name' });

  const size = isLegacyOpenAIModel(model) ? legacyOpenAISize(ratio) : customOpenAISize(ratio);
  const quality = OPENAI_QUALITY_BY_RESOLUTION[resolution] || 'auto';
  const usableImages = images.filter((img: any) => img?.data && img?.mimeType);

  let promptText = prompt || '';
  if (usableImages.length > 1) {
    promptText += '\n\n(The first image is the base to edit; the following image(s) are reference only.)';
  }

  try {
    let openaiRes: any;
    if (usableImages.length === 0) {
      openaiRes = await fetch(`${OPENAI_BASE}/images/generations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, prompt: promptText, size, quality, n: 1 }),
      });
    } else {
      const form = new FormData();
      form.append('model', model);
      form.append('prompt', promptText);
      form.append('size', size);
      form.append('quality', quality);
      for (const img of usableImages) {
        const ext = img.mimeType.split('/')[1] || 'png';
        const blob = new Blob([Buffer.from(img.data, 'base64')], { type: img.mimeType });
        form.append('image[]', blob, `image.${ext}`);
      }
      openaiRes = await fetch(`${OPENAI_BASE}/images/edits`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
      });
    }

    const json = (await openaiRes.json()) as any;
    if (!openaiRes.ok) {
      return res.status(openaiRes.status).json({
        error: json?.error?.message || 'OpenAI API error',
        details: json,
      });
    }

    const b64 = json?.data?.[0]?.b64_json;
    if (!b64) {
      return res.status(502).json({ error: 'Model did not return an image', details: json });
    }

    return res.json({ image: `data:image/png;base64,${b64}`, text: null });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Request failed' });
  }
}

// API Routes
app.post('/api/generate', async (req: Request, res: Response) => {
  const provider = req.body?.provider || 'gemini';
  if (provider === 'openai') return handleOpenAI(req, res);
  return handleGemini(req, res);
});

app.get('/api/vworld/search', async (req: Request, res: Response) => {
  const apiKey = process.env.VWORLD_API_KEY;
  if (!apiKey) return res.status(400).json({ error: 'VWORLD_API_KEY is not set in environment' });
  const query = req.query.query as string;
  if (!query) return res.status(400).json({ error: 'Missing query' });

  const type = req.query.type === 'place' ? 'place' : 'address';
  const url = new URL('https://api.vworld.kr/req/search');
  url.searchParams.set('service', 'search');
  url.searchParams.set('request', 'search');
  url.searchParams.set('version', '2.0');
  url.searchParams.set('crs', 'EPSG:4326');
  url.searchParams.set('size', '10');
  url.searchParams.set('page', '1');
  url.searchParams.set('query', query);
  url.searchParams.set('type', type);
  if (type === 'address') url.searchParams.set('category', 'road');
  url.searchParams.set('format', 'json');
  url.searchParams.set('errorformat', 'json');
  url.searchParams.set('key', apiKey);

  try {
    const vworldRes = await fetch(url.toString());
    const json = await vworldRes.json();
    return res.json(json);
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'VWorld search request failed' });
  }
});

app.get('/api/health', (_req: Request, res: Response) => res.json({ ok: true }));

// Vite middleware in dev or Static serving in prod
async function startServer() {
  const port = Number(process.env.PORT) || 3000;
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`[server] Server listening on http://0.0.0.0:${port}`);
  });
}

startServer();
