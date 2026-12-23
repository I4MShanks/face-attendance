"""Face attendance. Run:  python app.py   then open http://localhost:8000"""
import csv
import io
import re
import secrets
import sqlite3
import sys
import threading
import time
import webbrowser
from pathlib import Path

import uvicorn
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware

import db
from face import FaceEngine, PhotoError
from scan import AttendanceScan, EnrolScan

WEB = Path(__file__).parent / "docs"
db.init()
engine = FaceEngine()
lock = threading.Lock()          # the models handle one frame at a time
scans: dict[str, object] = {}
logins: dict[str, float] = {}
LOGIN_SECONDS = 2 * 3600
pin_fails = {"count": 0, "until": 0.0}

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1"])


# --- teacher sign-in -------------------------------------------------------

def signed_in(request: Request) -> bool:
    return logins.get(request.cookies.get("teacher", ""), 0) > time.time()


def teacher(request: Request):
    if not signed_in(request):
        raise HTTPException(401, "Enter the teacher PIN first.")


def sign_in(response: Response):
    token = secrets.token_urlsafe(32)
    logins[token] = time.time() + LOGIN_SECONDS
    response.set_cookie("teacher", token, httponly=True, samesite="strict")


class Pin(BaseModel):
    pin: str = Field(pattern=r"^\d{4,12}$")


@app.get("/api/state")
def state(request: Request):
    return {"has_pin": db.has_pin(), "teacher": signed_in(request), "session": db.open_session()}


@app.post("/api/pin")
def create_pin(body: Pin, response: Response):
    if db.has_pin():
        raise HTTPException(409, "A PIN is already set.")
    db.set_pin(body.pin)
    sign_in(response)


@app.post("/api/login")
def login(body: Pin, response: Response):
    if time.time() < pin_fails["until"]:
        raise HTTPException(429, "Too many wrong PINs. Wait a minute and try again.")
    if not db.check_pin(body.pin):
        pin_fails["count"] += 1
        if pin_fails["count"] >= 5:
            pin_fails.update(count=0, until=time.time() + 60)
        raise HTTPException(403, "That PIN is wrong.")
    pin_fails["count"] = 0
    sign_in(response)


@app.post("/api/lock")
def lock_teacher(request: Request, response: Response):
    logins.pop(request.cookies.get("teacher", ""), None)
    response.delete_cookie("teacher")


# --- students --------------------------------------------------------------

class NewStudent(BaseModel):
    roll: str = Field(min_length=1, max_length=40)
    name: str = Field(min_length=1, max_length=80)
    consent: bool


def add_scan(scan) -> dict:
    cutoff = time.monotonic() - 300
    for k in [k for k, s in list(scans.items()) if s.touched < cutoff]:
        scans.pop(k, None)
    key = secrets.token_urlsafe(16)
    scans[key] = scan
    return {"id": key}


@app.get("/api/students", dependencies=[Depends(teacher)])
def list_students():
    return db.students()


@app.post("/api/students", dependencies=[Depends(teacher)])
def enrol(body: NewStudent):
    roll, name = body.roll.strip(), body.name.strip()
    if not roll or not name:
        raise HTTPException(422, "Enter both a name and an ID number.")
    if not body.consent:
        raise HTTPException(422, "The student has to agree before you scan their face.")
    if any(s["roll"].lower() == roll.lower() for s in db.students()):
        raise HTTPException(409, f"{roll} is already in the list. Use Rescan to update their face.")
    return add_scan(EnrolScan(engine, roll, name))


@app.post("/api/students/{student_id}/rescan", dependencies=[Depends(teacher)])
def rescan(student_id: int):
    for s in db.students():
        if s["id"] == student_id:
            return add_scan(EnrolScan(engine, s["roll"], s["name"], student_id))
    raise HTTPException(404, "That student isn't in the list.")


@app.delete("/api/students/{student_id}", dependencies=[Depends(teacher)])
def remove_student(student_id: int):
    db.delete_student(student_id)


# --- camera frames ---------------------------------------------------------

@app.post("/api/scan")
def start_scan():
    if not db.open_session():
        raise HTTPException(409, "No class is open.")
    return add_scan(AttendanceScan(engine))


@app.post("/api/scan/{key}/frame")
async def frame(key: str, request: Request):
    scan = scans.get(key)
    if scan is None:
        raise HTTPException(404, "This scan has expired.")
    if isinstance(scan, EnrolScan):
        teacher(request)
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > 2_000_000:
            raise HTTPException(413, "That image is too large.")

    def work():
        with lock:
            if isinstance(scan, EnrolScan):
                return scan.frame(bytes(data))
            session = db.open_session()
            if not session:
                raise HTTPException(409, "No class is open.")
            return scan.frame(bytes(data), session)
    try:
        return await run_in_threadpool(work)
    except PhotoError as e:
        raise HTTPException(422, str(e))
    except sqlite3.IntegrityError:
        raise HTTPException(409, "That ID number was just added by someone else.")


# --- classes ---------------------------------------------------------------

class NewSession(BaseModel):
    title: str = Field(min_length=1, max_length=80)
    late_after: int | None = Field(default=None, ge=0, le=600)


def load_register(session_id: int):
    found = db.register(session_id)
    if not found:
        raise HTTPException(404, "That class isn't in the records.")
    return found


@app.get("/api/sessions", dependencies=[Depends(teacher)])
def list_sessions():
    return {"sessions": db.sessions(), "students": len(db.students())}


@app.post("/api/sessions", dependencies=[Depends(teacher)])
def new_session(body: NewSession):
    if not body.title.strip():
        raise HTTPException(422, "Give the class a name.")
    return {"id": db.start_session(body.title.strip(), body.late_after)}


@app.post("/api/sessions/{session_id}/end", dependencies=[Depends(teacher)])
def finish_session(session_id: int):
    db.end_session(session_id)


@app.get("/api/sessions/{session_id}", dependencies=[Depends(teacher)])
def show_session(session_id: int):
    session, rows = load_register(session_id)
    return {"session": session, "rows": rows}


@app.get("/api/live")
def live():
    """What the scanner screen shows: the open class and who is marked so far."""
    session = db.open_session()
    if not session:
        return {"session": None, "rows": []}
    _, rows = load_register(session["id"])
    return {"session": session, "total": len(rows),
            "rows": [{k: r[k] for k in ("roll", "name", "at", "status")} for r in rows]}


@app.put("/api/sessions/{session_id}/marks/{student_id}", dependencies=[Depends(teacher)])
def mark_by_hand(session_id: int, student_id: int):
    session, rows = load_register(session_id)
    if not any(r["id"] == student_id for r in rows):
        raise HTTPException(404, "That student isn't in the list.")
    if session["ended_at"]:
        session = {**session, "late_after": None}   # corrections after class count as present
    db.mark(session, student_id, "teacher")


@app.delete("/api/sessions/{session_id}/marks/{student_id}", dependencies=[Depends(teacher)])
def remove_mark(session_id: int, student_id: int):
    db.unmark(session_id, student_id)


def safe_cell(v: str) -> str:
    """Stop spreadsheet apps running a name such as '=cmd()' as a formula."""
    return "'" + v if v[:1] in "=+-@\t\r" else v


@app.get("/api/sessions/{session_id}/csv", dependencies=[Depends(teacher)])
def export(session_id: int):
    session, rows = load_register(session_id)
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(["Class", "Date", "ID number", "Name", "Status", "Time", "Marked by"])
    for r in rows:
        w.writerow([safe_cell(session["title"]), session["started_at"][:10], safe_cell(r["roll"]), safe_cell(r["name"]),
                    r["status"] or "absent", (r["at"] or "")[11:19], r["method"] or ""])
    name = f"attendance_{session['started_at'][:10]}_{session_id}.csv"
    return Response("\ufeff" + out.getvalue(), media_type="text/csv",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


# --- pages -----------------------------------------------------------------

@app.middleware("http")
async def no_cache(request: Request, call_next):
    r = await call_next(request)
    r.headers["Cache-Control"] = "no-store"
    return r


@app.get("/")
def index():
    # docs/ is also the public website, which runs without a server. Drop its extra scripts here.
    page = (WEB / "index.html").read_text(encoding="utf-8")
    return HTMLResponse(re.sub(r"<!-- website only.*?<!-- end website only -->\n", "", page, flags=re.S))


app.mount("/", StaticFiles(directory=WEB), name="web")

if __name__ == "__main__":
    if "--reset-pin" in sys.argv:
        with db.connect() as con:
            con.execute("DELETE FROM settings WHERE key='pin'")
        raise SystemExit("PIN removed. Start the app again to create a new one.")
    print("\n  Face attendance is running. Open  http://localhost:8000\n")
    threading.Timer(1.5, webbrowser.open, ["http://localhost:8000"]).start()
    uvicorn.run(app, host="127.0.0.1", port=8000, log_level="warning")
