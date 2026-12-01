import os
import queue
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class Job:
    id: str
    kind: str
    cmd: list[str]
    cwd: Path
    status: str = "queued"
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    error: str | None = None


class ThermalSafeJobQueue:
    """Serialized single-worker queue with capped threads and low process priority."""

    def __init__(self, cache_dir: Path) -> None:
        self.cache_dir = cache_dir
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self._queue: queue.Queue[Job] = queue.Queue()
        self._jobs: dict[str, Job] = {}
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._worker = threading.Thread(target=self._run_loop, daemon=True)
        self._worker.start()

    def submit(self, kind: str, cmd: list[str], cwd: Path | None = None) -> Job:
        job_id = str(uuid.uuid4())[:8]
        job = Job(id=job_id, kind=kind, cmd=cmd, cwd=cwd or self.cache_dir)
        with self._lock:
            self._jobs[job_id] = job
            if len(self._jobs) > 100:
                oldest_keys = list(self._jobs.keys())[:-100]
                for k in oldest_keys:
                    del self._jobs[k]
        self._queue.put(job)
        return job

    def get(self, job_id: str) -> Job | None:
        with self._lock:
            return self._jobs.get(job_id)

    def _spawn_low_priority(self, cmd: list[str], cwd: Path) -> subprocess.Popen:
        env = os.environ.copy()
        env["TMPDIR"] = str(self.cache_dir)
        env["TEMP"] = str(self.cache_dir)
        env["TMP"] = str(self.cache_dir)

        kwargs: dict = {
            "cwd": str(cwd),
            "env": env,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "text": True,
            "encoding": "utf-8",
            "errors": "replace",
        }

        if os.name == "nt":
            kwargs["creationflags"] = subprocess.BELOW_NORMAL_PRIORITY_CLASS
        else:
            def _nice_child() -> None:
                try:
                    os.nice(10)
                except OSError:
                    pass

            kwargs["preexec_fn"] = _nice_child

        return subprocess.Popen(cmd, **kwargs)

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                job = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue

            job.status = "running"
            job.started_at = time.time()
            try:
                proc = self._spawn_low_priority(job.cmd, job.cwd)
                _, stderr = proc.communicate()
                if proc.returncode == 0:
                    job.status = "completed"
                else:
                    job.status = "failed"
                    job.error = (stderr or "").strip().splitlines()[-1] if stderr else f"Exit {proc.returncode}"
            except Exception as exc:
                job.status = "failed"
                job.error = str(exc)
            finally:
                job.finished_at = time.time()
                self._queue.task_done()

    def stop(self) -> None:
        self._stop_event.set()
