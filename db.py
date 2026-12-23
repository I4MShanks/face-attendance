"""Storage: one SQLite file, attendance.db. Faceprints are number lists, not photos."""
import hashlib
import os
import secrets
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

import numpy as np

PATH = Path(os.environ.get("ATTENDANCE_DB", Path(__file__).parent / "attendance.db"))

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS students(
  id INTEGER PRIMARY KEY, roll TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL,
  print BLOB NOT NULL, added_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, late_after INTEGER,
  started_at TEXT NOT NULL, ended_at TEXT);
CREATE TABLE IF NOT EXISTS marks(
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  at TEXT NOT NULL, status TEXT NOT NULL, method TEXT NOT NULL,
  PRIMARY KEY(session_id, student_id));
"""


def now() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


@contextmanager
def connect():
    con = sqlite3.connect(PATH, timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys=ON")
    con.execute("PRAGMA secure_delete=ON")   # deleted faceprints are overwritten on disk
    try:
        with con:
            yield con
    finally:
        con.close()


def init():
    with connect() as c:
        c.executescript(SCHEMA)


# --- teacher PIN -----------------------------------------------------------

def _hash(pin: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac("sha256", pin.encode(), bytes.fromhex(salt), 300_000).hex()


def has_pin() -> bool:
    with connect() as c:
        return c.execute("SELECT 1 FROM settings WHERE key='pin'").fetchone() is not None


def set_pin(pin: str):
    salt = secrets.token_hex(16)
    with connect() as c:
        c.execute("INSERT INTO settings VALUES('pin',?)", (f"{salt}${_hash(pin, salt)}",))


def check_pin(pin: str) -> bool:
    with connect() as c:
        row = c.execute("SELECT value FROM settings WHERE key='pin'").fetchone()
    if not row:
        return False
    salt, want = row["value"].split("$")
    return secrets.compare_digest(_hash(pin, salt), want)


# --- students --------------------------------------------------------------

def students():
    with connect() as c:
        return [dict(r) for r in c.execute("SELECT id, roll, name, added_at FROM students ORDER BY roll")]


def prints():
    """Every student with their faceprint, for matching."""
    with connect() as c:
        rows = c.execute("SELECT id, roll, name, print FROM students").fetchall()
    return [(dict(id=r["id"], roll=r["roll"], name=r["name"]), np.frombuffer(r["print"], "float32")) for r in rows]


def save_student(roll, name, print_, student_id=None):
    blob = print_.astype("float32").tobytes()
    with connect() as c:
        if student_id:
            c.execute("UPDATE students SET print=? WHERE id=?", (blob, student_id))
        else:
            c.execute("INSERT INTO students(roll,name,print,added_at) VALUES(?,?,?,?)", (roll, name, blob, now()))


def delete_student(student_id):
    with connect() as c:
        c.execute("DELETE FROM students WHERE id=?", (student_id,))


# --- sessions and marks ----------------------------------------------------

def sessions():
    with connect() as c:
        return [dict(r) for r in c.execute(
            "SELECT s.*, (SELECT COUNT(*) FROM marks m WHERE m.session_id=s.id) AS present "
            "FROM sessions s ORDER BY s.id DESC")]


def open_session():
    with connect() as c:
        r = c.execute("SELECT * FROM sessions WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1").fetchone()
    return dict(r) if r else None


def start_session(title, late_after):
    with connect() as c:
        c.execute("UPDATE sessions SET ended_at=? WHERE ended_at IS NULL", (now(),))
        return c.execute("INSERT INTO sessions(title,late_after,started_at) VALUES(?,?,?)",
                         (title, late_after, now())).lastrowid


def end_session(session_id):
    with connect() as c:
        c.execute("UPDATE sessions SET ended_at=? WHERE id=? AND ended_at IS NULL", (now(), session_id))


def register(session_id):
    """The session and every student in it, marked or absent."""
    with connect() as c:
        s = c.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone()
        if not s:
            return None
        rows = c.execute(
            "SELECT st.id, st.roll, st.name, m.at, m.status, m.method FROM students st "
            "LEFT JOIN marks m ON m.student_id=st.id AND m.session_id=? ORDER BY st.roll", (session_id,)).fetchall()
    return dict(s), [dict(r) for r in rows]


def get_mark(session_id, student_id):
    with connect() as c:
        r = c.execute("SELECT * FROM marks WHERE session_id=? AND student_id=?", (session_id, student_id)).fetchone()
    return dict(r) if r else None


def mark(session, student_id, method):
    at = now()
    late = session["late_after"] is not None and (
        datetime.fromisoformat(at) - datetime.fromisoformat(session["started_at"])
    ).total_seconds() > session["late_after"] * 60
    with connect() as c:
        c.execute("INSERT OR IGNORE INTO marks VALUES(?,?,?,?,?)",
                  (session["id"], student_id, at, "late" if late else "present", method))
    return get_mark(session["id"], student_id)


def unmark(session_id, student_id):
    with connect() as c:
        c.execute("DELETE FROM marks WHERE session_id=? AND student_id=?", (session_id, student_id))
