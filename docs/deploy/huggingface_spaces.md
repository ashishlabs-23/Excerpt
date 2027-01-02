# Deploy Excerpt API to Hugging Face Spaces (Free Tier)

Hugging Face Spaces **Docker SDK (CPU Basic)** gives **2 vCPU / 16 GB RAM / 50 GB disk** for **$0** (no credit card) — solving Render Free's 384 MB OOM kills mid-render.

## 1. Create the Space
1. Go to https://huggingface.co/new-space
2. **Space name:** `excerpt-api`
3. **License:** `MIT` (or private)
4. **SDK:** `Docker` (blank template)
5. **Hardware:** `CPU basic · 2 vCPU · 16 GB · Free`
6. Click **Create Space**.

## 2. Add `README.md` YAML Header in the Space
HF Spaces requires this frontmatter at the top of the Space repo's `README.md`:

```yaml
---
title: Excerpt API
emoji: 🎬
colorFrom: yellow
colorTo: gray
sdk: docker
app_port: 7860
---
```

## 3. Add Secrets in **Space → Settings → Variables and secrets**
Add the **top block (`44` keys)** from your local `.env` as **New secret** entries (use fresh rotated keys):
- Override these 4 values:
  - `PORT=7860`
  - `NODE_ENV=production`
  - `DB_PROVIDER=firebase`
  - `EXCERPT_HW_ACCEL=cpu`
  - `PUBLIC_BASE_URL=https://<your-hf-username>-excerpt-api.hf.space`
  - `CORS_ORIGIN=https://excerpt-d0ab8.web.app,https://excerpt-d0ab8.firebaseapp.com`

## 4. Push This Repo Using `Dockerfile.hf` as `Dockerfile`
```powershell
git remote add hf https://huggingface.co/spaces/<your-hf-username>/excerpt-api
# Copy Dockerfile.hf -> Dockerfile in the HF Space repo (or push from a staging branch)
```
Then HF builds automatically and serves at:
```text
https://<your-hf-username>-excerpt-api.hf.space/health/details
```

## 5. Point the Live Frontend at HF Spaces
Once `/health/details` returns `200 OK` with `database: "firebase"` and `storage: "connected"`, share your HF Space URL and we'll rebuild `apps/web` (`NEXT_PUBLIC_API_URL=https://<your-hf-username>-excerpt-api.hf.space`) and redeploy Firebase Hosting.
