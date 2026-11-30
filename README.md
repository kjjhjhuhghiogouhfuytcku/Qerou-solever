# QUREO Solver — Vercel deployment edition

## Architecture
- Website/API: Vercel Node.js Functions (`api/[...path].js`)
- Durable task queue: Upstash Redis REST
- Existing question/progress storage API: PostgreSQL (`DATABASE_URL`)
- Agent: Python process on your own Android Termux device (`agent_worker.py`)

The web function does not keep tasks in RAM. Jobs are encrypted before being stored in Redis (AES-256-GCM using `AGENT_SECRET`) and expire after 10 minutes. The agent receives a job only after authenticating with the same secret.

## 1) Create the Upstash Redis database
1. Create a Redis database in Upstash.
2. Copy its REST URL and REST token.
3. In Vercel → Project → Settings → Environment Variables, add:
   - `UPSTASH_REDIS_REST_URL` = your Upstash REST URL
   - `UPSTASH_REDIS_REST_TOKEN` = your Upstash REST token
   - `AGENT_SECRET` = a long random secret (at least 24 characters)
   - `DATABASE_URL` = PostgreSQL connection string (optional for the queue; required for the question/progress API)
4. Add variables to Production, Preview, and Development as needed.
5. Redeploy after adding variables.

Do not publish or send your Redis token or AGENT_SECRET to anyone.

## 2) Deploy to Vercel
1. Upload this folder to a GitHub repository (the folder contents, not an extra nested ZIP directory).
2. In Vercel choose Add New → Project and import that repository.
3. Framework Preset: Other.
4. Build Command: `npm run vercel-build`
5. Output Directory: `public`
6. Install Command: `npm install`
7. Deploy. Open `https://YOUR-PROJECT.vercel.app/api/health`; it should return `ok: true`.

## 3) Start the Agent on Android Termux
Install Python dependencies:
```bash
pkg update -y
pkg install python -y
pip install -r requirements.txt
```
Set the same values you entered in Vercel:
```bash
export SERVER_URL="https://YOUR-PROJECT.vercel.app"
export AGENT_SECRET="THE_EXACT_SAME_SECRET_FROM_VERCEL"
python agent_worker.py
```
Keep Termux open and the process running while using the website. The agent must be online for login and chapter-sync tasks.

## 4) Important behavior and limitations
- The UI queues a task and checks its status; it no longer holds a Vercel request open for minutes.
- Agent tasks are encrypted in Redis at rest and are deleted from the stored job record after a result is received. Redis jobs expire after 10 minutes.
- Login credentials are sent from the browser to your Vercel API and relayed to your authenticated agent. Use only your own account. Do not share credentials or secrets.
- `solve_chapter_questions` in the supplied project currently sends a chapter-start/synchronization request; it does not answer or submit the chapter's questions. The UI therefore reports task completion, not that the chapter has been solved.
- QUREO API behavior can change; test with your own account and follow your school's platform rules.
- The existing 42 chapter records are placeholders. PostgreSQL-backed question/progress routes need a valid `DATABASE_URL`.
- Vercel functions are stateless; Redis is required for task handoff. Do not replace it with an in-memory Map.
