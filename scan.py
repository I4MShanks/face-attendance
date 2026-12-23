"""The two camera flows: marking attendance, and adding a student.

Each takes one frame at a time and answers with what to tell the person next.
All decisions are made here on the server, never in the browser.
"""
import random
import time

import numpy as np

import db

# --- settings you can tune -------------------------------------------------
MATCH = 0.50        # how alike two faceprints must be (0-1). Higher = stricter.
MARGIN = 0.08       # the best match must beat the second-best by this much
TURN = 0.30         # how far the head must turn
STILL = 0.22        # a head turned less than this counts as facing the camera
SAME_WHILE_TURNED = 0.35   # the turned face must still look like the same person
MIN_FACE = 85       # smallest usable face, in pixels, in a 640-px-wide frame
CHALLENGE_SECONDS = 15
ENROL_FRAMES = 6
WRONG_TURNS_ALLOWED = 2   # per student per class; one more and the teacher must mark them
# ---------------------------------------------------------------------------


wrong_turns: dict[tuple, int] = {}      # (session id, student id) -> count


def unit(v):
    return v / np.linalg.norm(v)


def best_match(print_, people):
    """The matching student, or None if nobody is close enough or two are too close."""
    if not people:
        return None
    scores = sorted(((float(print_ @ p), who) for who, p in people), key=lambda s: -s[0])
    top, who = scores[0]
    if top < MATCH or (len(scores) > 1 and top - scores[1][0] < MARGIN):
        return None
    return who


def problem(faces, min_face=MIN_FACE):
    """What stops this frame being usable, in words for the person, or None."""
    if not faces:
        return "Look at the camera"
    f = faces[0]
    if len(faces) > 1 and faces[1].width_px > 0.6 * f.width_px:
        return "One person at a time, please"
    if f.width_px < min_face:
        return "Move closer"
    h, w = f.image.shape[:2]
    x, y, bw, bh = (max(0, int(v)) for v in f.row[:4])
    patch = f.image[y:y + bh, x:x + bw]
    if patch.size and patch.mean() < 40:
        return "Too dark. Face the light"
    return None


def view(state, text, faces=(), **extra):
    return {"state": state, "text": text, "box": faces[0].box if faces else None, **extra}


class AttendanceScan:
    """Recognise the person, ask for two random head turns, then mark them."""

    def __init__(self, engine):
        self.engine = engine
        self.touched = time.monotonic()
        self.reset()

    def reset(self):
        self.stage = "look"
        self.prints, self.turns = [], []
        self.tries = 0
        self.wrong_face = 0
        self.who = None

    def new_challenge(self):
        self.steps = [random.choice(("left", "right")) for _ in range(2)]
        self.step = 0
        self.need_centre = False
        self.deadline = time.monotonic() + CHALLENGE_SECONDS

    def frame(self, jpeg, session):
        self.touched = time.monotonic()
        if self.stage == "done":
            return self.result
        faces = self.engine.faces(jpeg)
        # a turned head looks narrower, so allow smaller faces during the turns
        bad = problem(faces, MIN_FACE if self.stage == "look" else MIN_FACE * 0.55)
        if self.stage == "look":
            return self.look(faces, bad, session)
        return self.challenge(faces, bad, session)

    def look(self, faces, bad, session):
        if bad:
            self.prints, self.turns = [], []
            return view("look", bad, faces)
        f = faces[0]
        if abs(f.turn) > STILL:
            return view("look", "Face the camera", faces)
        self.prints.append(self.engine.faceprint(f))
        self.turns.append(f.turn)
        if len(self.prints) < 3:
            return view("look", "Hold still", faces)
        mean = unit(np.mean(self.prints, axis=0))
        steady = all(float(p @ mean) > 0.7 for p in self.prints)
        base = float(np.median(self.turns))
        self.prints, self.turns = [], []
        who = best_match(mean, db.prints()) if steady else None
        if who is None:
            self.tries += 1
            if self.tries < 3:
                return view("look", "Hold still", faces)
            return self.finish("unknown", "Not recognised", detail="Ask your teacher to add you or mark you.")
        done = db.get_mark(session["id"], who["id"])
        if done:
            return self.finish("already", who["name"], detail=f"Already marked at {done['at'][11:16]}.", roll=who["roll"])
        if wrong_turns.get((session["id"], who["id"]), 0) > WRONG_TURNS_ALLOWED:
            return self.blocked()
        self.who, self.print, self.base = who, mean, base
        self.stage = "challenge"
        self.lost = 0
        self.new_challenge()
        return self.ask(faces, 0)

    def ask(self, faces, progress, text=None):
        want = "centre" if self.need_centre else self.steps[self.step]
        say = "Now face the camera" if self.need_centre else f"Turn your head to your {want}"
        return view("challenge", text or say, faces, want=want, progress=round(max(0, min(1, progress)), 2),
                    step=self.step + 1, steps=len(self.steps))

    def challenge(self, faces, bad, session):
        if time.monotonic() > self.deadline:
            self.reset()
            return view("look", "That took too long. Look at the camera", faces)
        if bad:
            self.lost += 1
            if self.lost > 6:       # the face left, so someone else may have stepped in
                self.reset()
                return view("look", bad, faces)
            return self.ask(faces, 0, bad if faces else None)
        self.lost = 0
        f = faces[0]
        moved = f.turn - self.base   # + is the person's own left
        alike = float(self.engine.faceprint(f) @ self.print)

        if self.need_centre:
            if abs(moved) > STILL / 2 + 0.05:
                return self.ask(faces, 0)
            if alike < MATCH:
                self.lost_identity()
                return self.ask(faces, 0) if self.stage == "challenge" else view("look", "Look at the camera", faces)
            self.need_centre = False
            self.wrong_face = 0
            if self.step == len(self.steps):
                m = db.mark(session, self.who["id"], "face")
                return self.finish("marked", self.who["name"], roll=self.who["roll"], status=m["status"],
                                   detail=("Marked late at " if m["status"] == "late" else "Marked present at ") + m["at"][11:16])
            return self.ask(faces, 0)

        sign = 1 if self.steps[self.step] == "left" else -1
        if moved * sign >= TURN and alike >= SAME_WHILE_TURNED:
            self.step += 1
            self.need_centre = True
            return view("challenge", "Now face the camera", faces, want="centre", progress=0,
                        step=min(self.step + 1, 2), steps=2)
        if moved * sign <= -TURN:
            key = (session["id"], self.who["id"])
            wrong_turns[key] = wrong_turns.get(key, 0) + 1
            if wrong_turns[key] > WRONG_TURNS_ALLOWED:
                return self.blocked()
            self.new_challenge()
            self.need_centre = True
            return view("challenge", "Other way. Face the camera first", faces, want="centre", progress=0, step=1, steps=2)
        return self.ask(faces, moved * sign / TURN)

    def lost_identity(self):
        self.wrong_face += 1
        if self.wrong_face > 8:
            self.wrong_face = 0
            self.reset()

    def blocked(self):
        return self.finish("unknown", "Head turns didn't match", detail="Ask your teacher to mark you.")

    def finish(self, state, text, **extra):
        self.stage = "done"
        self.result = view(state, text, **extra)
        return self.result


class EnrolScan:
    """Collect several clear frames and save their average as the student's faceprint."""

    def __init__(self, engine, roll, name, student_id=None):
        self.engine, self.roll, self.name, self.student_id = engine, roll, name, student_id
        self.touched = time.monotonic()
        self.prints, self.last, self.result = [], 0.0, None

    def frame(self, jpeg):
        self.touched = time.monotonic()
        if self.result:
            return self.result
        faces = self.engine.faces(jpeg)
        n = len(self.prints) / ENROL_FRAMES
        bad = problem(faces)
        if bad:
            return view("enrol", bad, faces, progress=n)
        f = faces[0]
        if abs(f.turn) > STILL:
            return view("enrol", "Face the camera", faces, progress=n)
        if time.monotonic() - self.last < 0.35:      # spread frames out for variety
            return view("enrol", "Hold still", faces, progress=n)
        self.last = time.monotonic()
        p = self.engine.faceprint(f)
        if self.prints and float(p @ unit(np.mean(self.prints, axis=0))) < 0.6:
            self.prints = []
            return view("enrol", "Hold still", faces, progress=0)
        self.prints.append(p)
        if len(self.prints) < ENROL_FRAMES:
            return view("enrol", "Hold still", faces, progress=len(self.prints) / ENROL_FRAMES)
        mean = unit(np.mean(self.prints, axis=0))
        for who, other in db.prints():
            if who["id"] != self.student_id and float(mean @ other) >= MATCH:
                self.result = view("duplicate", f"This face is already saved as {who['name']} ({who['roll']})")
                return self.result
        db.save_student(self.roll, self.name, mean, self.student_id)
        self.result = view("saved", f"{self.name} added" if not self.student_id else f"{self.name}'s face updated", progress=1)
        return self.result
