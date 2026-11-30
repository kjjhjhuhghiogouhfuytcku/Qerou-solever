#!/usr/bin/env python3
"""QUREO Solver Termux Agent for the Vercel + Upstash deployment."""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import requests

SERVER_URL = os.getenv("SERVER_URL", "").rstrip("/")
AGENT_SECRET = os.getenv("AGENT_SECRET", "")
POLL_SECONDS = int(os.getenv("POLL_SECONDS", "3"))
ROOT = Path(__file__).resolve().parent
AGENT_SCRIPT = ROOT / "agent.py"

def api_headers():
    return {"Authorization": f"Bearer {AGENT_SECRET}", "Content-Type": "application/json"}

def execute_job(job):
    payload = {
        "action": "solve_chapter" if job.get("type") == "solve" else "login",
        "student_id": job.get("student_id", ""),
        "password": job.get("password", "")
    }
    if job.get("type") == "solve":
        payload["chapter_id"] = job.get("chapter_id")
    completed = subprocess.run(
        [sys.executable, str(AGENT_SCRIPT)],
        input=json.dumps(payload, ensure_ascii=False),
        text=True,
        capture_output=True,
        timeout=330
    )
    lines = [line.strip() for line in completed.stdout.splitlines() if line.strip()]
    if completed.returncode != 0 or not lines:
        message = (completed.stderr or completed.stdout or "Agent process failed")[-700:]
        return {"ok": False, "error": message}
    try:
        return json.loads(lines[-1])
    except json.JSONDecodeError:
        return {"ok": False, "error": "Agent returned an invalid response."}

def main():
    if not SERVER_URL.startswith("https://"):
        raise SystemExit("Set SERVER_URL to your deployed https://...vercel.app URL")
    if len(AGENT_SECRET) < 24:
        raise SystemExit("Set AGENT_SECRET (same value as Vercel environment variable)")
    print("[QUREO] Termux Agent started.")
    print("[QUREO] Keep this process running while using the website.")
    while True:
        try:
            response = requests.get(
                f"{SERVER_URL}/api/agent/poll",
                headers=api_headers(),
                timeout=20
            )
            response.raise_for_status()
            job = response.json().get("job")
            if not job:
                time.sleep(POLL_SECONDS)
                continue
            print(f"[QUREO] Received task: {job.get('type')} ({job.get('id')})")
            try:
                result = execute_job(job)
            except subprocess.TimeoutExpired:
                result = {"ok": False, "error": "انتهت مهلة تنفيذ الـ Agent."}
            except Exception as exc:
                result = {"ok": False, "error": str(exc)[:500]}
            requests.post(
                f"{SERVER_URL}/api/agent/result",
                headers=api_headers(),
                json={"id": job.get("id"), "result": result},
                timeout=20
            ).raise_for_status()
            print("[QUREO] Task result sent.")
        except requests.RequestException as exc:
            print(f"[QUREO] Connection issue: {exc}")
            time.sleep(5)
        except KeyboardInterrupt:
            print("\n[QUREO] Agent stopped.")
            break
        except Exception as exc:
            print(f"[QUREO] Error: {exc}")
            time.sleep(5)

if __name__ == "__main__":
    main()
