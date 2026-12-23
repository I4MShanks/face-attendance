"use strict";
/* The website version's stand-in for the Python server (app.py, scan.py and db.py).
   Everything is kept in this browser's local storage. Nothing is uploaded. */
const localApi = (() => {
  // --- settings, the same as scan.py ---
  const MATCH = 0.50, MARGIN = 0.08, TURN = 0.30, STILL = 0.22, SAME_WHILE_TURNED = 0.35, MIN_FACE = 85;
  const CHALLENGE_MS = 15000, ENROL_FRAMES = 6, WRONG_TURNS_ALLOWED = 2;

  const KEY = "face-attendance-v1";
  const fail = (status, text) => { throw Object.assign(new Error(text), { status }); };
  function load() {
    try { return JSON.parse(localStorage.getItem(KEY)) || { pin: null, next: 1, students: [], sessions: [] }; }
    catch { fail(500, "This browser is blocking storage. Allow site data for this page, then reload."); }
  }
  function save(db) {
    try { localStorage.setItem(KEY, JSON.stringify(db)); }
    catch { fail(500, "This browser couldn't save that. Its storage is full or blocked."); }
  }
  const pad = n => String(n).padStart(2, "0");
  function now() {
    const d = new Date(), o = -d.getTimezoneOffset(), a = Math.abs(o);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${o < 0 ? "-" : "+"}${pad(a / 60 | 0)}:${pad(a % 60)}`;
  }

  // --- teacher PIN. On a website this only hides the pages; it can't stop someone with developer tools. ---
  let signedIn = false; try { signedIn = sessionStorage.getItem(KEY) === "teacher"; } catch { /* stays locked */ }
  const setSignedIn = on => { signedIn = on; try { on ? sessionStorage.setItem(KEY, "teacher") : sessionStorage.removeItem(KEY); } catch { /* memory only */ } };
  let wrongPins = 0, pinBlockedUntil = 0;
  async function hash(pin, salt) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: Uint8Array.from(salt), iterations: 300000 }, key, 256);
    return Array.from(new Uint8Array(bits), b => b.toString(16).padStart(2, "0")).join("");
  }

  // --- records ---
  const openSession = db => db.sessions.find(s => !s.ended_at) || null;
  const byRoll = (a, b) => a.roll.localeCompare(b.roll, undefined, { numeric: true });
  const publicSession = s => { const { marks, wrong, ...rest } = s; return rest; };
  function rows(db, s) {
    return [...db.students].sort(byRoll).map(p => ({ id: p.id, roll: p.roll, name: p.name, at: null, status: null, method: null, ...s.marks[p.id] }));
  }
  function mark(session, id, method, canBeLate = true) {
    if (session.marks[id]) return session.marks[id];
    const at = now(), late = canBeLate && session.late_after != null && new Date(at) - new Date(session.started_at) > session.late_after * 60000;
    return session.marks[id] = { at, status: late ? "late" : "present", method };
  }

  // --- camera flows, ported from scan.py ---
  const view = (state, text, faces, extra) => ({ state, text, box: faces?.length ? faces[0].box : null, ...extra });
  function problem(faces, minFace = MIN_FACE) {
    if (!faces.length) return "Look at the camera";
    if (faces.length > 1 && faces[1].width > 0.6 * faces[0].width) return "One person at a time, please";
    if (faces[0].width < minFace) return "Move closer";
    if (faces[0].brightness < 40) return "Too dark. Face the light";
    return null;
  }
  function bestMatch(print, people) {
    const s = people.map(p => ({ p, score: Engine.dot(print, p.print) })).sort((a, b) => b.score - a.score);
    return !s.length || s[0].score < MATCH || (s[1] && s[0].score - s[1].score < MARGIN) ? null : s[0].p;
  }

  class AttendanceScan {
    constructor() { this.reset(); }
    reset() { this.stage = "look"; this.prints = []; this.turns = []; this.tries = 0; this.wrongFace = 0; this.who = null; }
    newChallenge() {
      this.steps = [0, 1].map(() => crypto.getRandomValues(new Uint8Array(1))[0] & 1 ? "left" : "right");
      this.step = 0; this.needCentre = false; this.deadline = performance.now() + CHALLENGE_MS;
    }
    finish(state, text, extra) { this.stage = "done"; return this.result = view(state, text, null, extra); }
    blocked() { return this.finish("unknown", "Head turns didn't match", { detail: "Ask your teacher to mark you." }); }

    async frame(canvas) {
      if (this.stage === "done") return this.result;
      const faces = await Engine.faces(canvas);
      const bad = problem(faces, this.stage === "look" ? MIN_FACE : MIN_FACE * 0.55);
      const db = load(), session = openSession(db);
      if (!session) fail(409, "No class is open.");
      return this.stage === "look" ? this.look(faces, bad, db, session) : this.challenge(faces, bad, db, session);
    }

    async look(faces, bad, db, session) {
      if (bad) { this.prints = []; this.turns = []; return view("look", bad, faces); }
      const f = faces[0];
      if (Math.abs(f.turn) > STILL) return view("look", "Face the camera", faces);
      this.prints.push(await Engine.faceprint(f)); this.turns.push(f.turn);
      if (this.prints.length < 3) return view("look", "Hold still", faces);
      const mean = Engine.average(this.prints), steady = this.prints.every(p => Engine.dot(p, mean) > 0.7);
      const base = [...this.turns].sort((a, b) => a - b)[1];
      this.prints = []; this.turns = [];
      const who = steady ? bestMatch(mean, db.students) : null;
      if (!who) {
        if (++this.tries < 3) return view("look", "Hold still", faces);
        return this.finish("unknown", "Not recognised", { detail: "Ask your teacher to add you or mark you." });
      }
      const done = session.marks[who.id];
      if (done) return this.finish("already", who.name, { detail: `Already marked at ${done.at.slice(11, 16)}.` });
      if ((session.wrong[who.id] || 0) > WRONG_TURNS_ALLOWED) return this.blocked();
      Object.assign(this, { who, print: mean, base, stage: "challenge", lost: 0 });
      this.newChallenge();
      return this.ask(faces, 0);
    }

    ask(faces, progress, text) {
      const want = this.needCentre ? "centre" : this.steps[this.step];
      return view("challenge", text || (this.needCentre ? "Now face the camera" : `Turn your head to your ${want}`), faces,
        { want, progress: Math.max(0, Math.min(1, progress)), step: Math.min(this.step + 1, 2), steps: 2 });
    }

    async challenge(faces, bad, db, session) {
      if (performance.now() > this.deadline) { this.reset(); return view("look", "That took too long. Look at the camera", faces); }
      if (bad) {
        if (++this.lost > 6) { this.reset(); return view("look", bad, faces); }   // someone else may have stepped in
        return this.ask(faces, 0, faces.length ? bad : null);
      }
      this.lost = 0;
      const f = faces[0], moved = f.turn - this.base, alike = Engine.dot(await Engine.faceprint(f), this.print);
      if (this.needCentre) {
        if (Math.abs(moved) > STILL / 2 + 0.05) return this.ask(faces, 0);
        if (alike < MATCH) {
          if (++this.wrongFace > 8) { this.reset(); return view("look", "Look at the camera", faces); }
          return this.ask(faces, 0);
        }
        this.needCentre = false; this.wrongFace = 0;
        if (this.step === this.steps.length) {
          if (!db.students.some(p => p.id === this.who.id)) { this.reset(); return view("look", "Look at the camera", faces); }
          const m = mark(session, this.who.id, "face"); save(db);
          return this.finish("marked", this.who.name, { status: m.status, detail: `Marked ${m.status} at ${m.at.slice(11, 16)}` });
        }
        return this.ask(faces, 0);
      }
      const sign = this.steps[this.step] === "left" ? 1 : -1;     // + is the person's own left
      if (moved * sign >= TURN && alike >= SAME_WHILE_TURNED) { this.step++; this.needCentre = true; return this.ask(faces, 0); }
      if (moved * sign <= -TURN) {
        session.wrong[this.who.id] = (session.wrong[this.who.id] || 0) + 1; save(db);
        if (session.wrong[this.who.id] > WRONG_TURNS_ALLOWED) return this.blocked();
        this.newChallenge(); this.needCentre = true;
        return this.ask(faces, 0, "Other way. Face the camera first");
      }
      return this.ask(faces, moved * sign / TURN);
    }
  }

  class EnrolScan {
    constructor(roll, name, id) { Object.assign(this, { roll, name, id, prints: [], last: -1e9, result: null }); }
    async frame(canvas) {
      if (this.result) return this.result;
      const faces = await Engine.faces(canvas), say = (t, n = this.prints.length) => view("enrol", t, faces, { progress: n / ENROL_FRAMES });
      const bad = problem(faces);
      if (bad) return say(bad);
      if (Math.abs(faces[0].turn) > STILL) return say("Face the camera");
      if (performance.now() - this.last < 350) return say("Hold still");
      this.last = performance.now();
      const p = await Engine.faceprint(faces[0]);
      if (this.prints.length && Engine.dot(p, Engine.average(this.prints)) < 0.6) { this.prints = []; return say("Hold still"); }
      this.prints.push(p);
      if (this.prints.length < ENROL_FRAMES) return say("Hold still");
      const mean = Engine.average(this.prints), db = load();
      const twin = db.students.find(s => s.id !== this.id && Engine.dot(mean, s.print) >= MATCH);
      if (twin) return this.result = view("duplicate", `This face is already saved as ${twin.name} (${twin.roll})`);
      const print = mean.map(x => +x.toFixed(5));
      if (this.id) { const s = db.students.find(s => s.id === this.id); if (!s) fail(404, "That student isn't in the list."); s.print = print; }
      else db.students.push({ id: db.next++, roll: this.roll, name: this.name, print, added_at: now() });
      save(db);
      return this.result = view("saved", this.id ? `${this.name}'s face updated` : `${this.name} added`, null, { progress: 1 });
    }
  }

  let scan = null, scanId = 0;
  const begin = s => { scan = s; return { id: String(++scanId) }; };
  const cell = v => { v = String(v); if ("=+-@\t\r".includes(v[0])) v = "'" + v; return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };

  // --- the same addresses the Python server answers ---
  return async function (method, url, body) {
    const [, a, b, c, d] = url.slice(1).split("/"), route = `${method} ${a}`;
    if (route === "POST scan" && c === "frame") {
      if (!scan || b !== String(scanId)) fail(404, "This scan has expired.");
      if (scan instanceof EnrolScan && !signedIn) fail(401, "Enter the teacher PIN first.");
      return scan.frame(body);
    }
    const db = load();
    if (route === "GET state") { const s = openSession(db); return { has_pin: !!db.pin, teacher: signedIn && !!db.pin, session: s && publicSession(s) }; }
    if (route === "POST pin") {
      if (db.pin) fail(409, "A PIN is already set.");
      if (!/^\d{4,12}$/.test(body.pin)) fail(422, "Use 4 to 12 digits.");
      const salt = Array.from(crypto.getRandomValues(new Uint8Array(16)));
      db.pin = { salt, hash: await hash(body.pin, salt) }; save(db); return setSignedIn(true);
    }
    if (route === "POST login") {
      if (Date.now() < pinBlockedUntil) fail(429, "Too many wrong PINs. Wait a minute and try again.");
      if (!db.pin || await hash(body.pin, db.pin.salt) !== db.pin.hash) {
        if (++wrongPins >= 5) { wrongPins = 0; pinBlockedUntil = Date.now() + 60000; }
        fail(403, "That PIN is wrong.");
      }
      wrongPins = 0; return setSignedIn(true);
    }
    if (route === "POST lock") return setSignedIn(false);
    if (route === "POST scan") { if (!openSession(db)) fail(409, "No class is open."); return begin(new AttendanceScan()); }
    if (route === "GET live") {
      const s = openSession(db); if (!s) return { session: null, rows: [] };
      const r = rows(db, s); return { session: publicSession(s), total: r.length, rows: r };
    }
    if (!signedIn) fail(401, "Enter the teacher PIN first.");

    if (a === "students") {
      if (method === "GET") return [...db.students].sort(byRoll).map(({ print, ...s }) => s);
      const s = db.students.find(s => s.id === +b);
      if (method === "POST" && !b) {
        const roll = body.roll.trim(), name = body.name.trim();
        if (!roll || !name) fail(422, "Enter both a name and an ID number.");
        if (!body.consent) fail(422, "The student has to agree before you scan their face.");
        if (db.students.some(s => s.roll.toLowerCase() === roll.toLowerCase())) fail(409, `${roll} is already in the list. Use Rescan to update their face.`);
        return begin(new EnrolScan(roll, name));
      }
      if (!s) fail(404, "That student isn't in the list.");
      if (method === "POST") return begin(new EnrolScan(s.roll, s.name, s.id));
      db.students = db.students.filter(x => x !== s);
      db.sessions.forEach(x => { delete x.marks[s.id]; delete x.wrong[s.id]; });
      return save(db);
    }
    if (a === "sessions") {
      if (!b && method === "GET") return { students: db.students.length, sessions: [...db.sessions].reverse().map(s => ({ ...publicSession(s), present: Object.keys(s.marks).length })) };
      if (!b) {
        const title = body.title.trim(); if (!title) fail(422, "Give the class a name.");
        const live = openSession(db); if (live) live.ended_at = now();
        const s = { id: db.next++, title, late_after: body.late_after, started_at: now(), ended_at: null, marks: {}, wrong: {} };
        db.sessions.push(s); save(db); return { id: s.id };
      }
      const s = db.sessions.find(s => s.id === +b); if (!s) fail(404, "That class isn't in the records.");
      if (c === "end") { s.ended_at ||= now(); return save(db); }
      if (c === "marks") {
        if (method === "DELETE") delete s.marks[d];
        else { if (!db.students.some(p => p.id === +d)) fail(404, "That student isn't in the list."); mark(s, +d, "teacher", !s.ended_at); }
        return save(db);
      }
      if (c === "csv") return [["Class", "Date", "ID number", "Name", "Status", "Time", "Marked by"],
        ...rows(db, s).map(r => [s.title, s.started_at.slice(0, 10), r.roll, r.name, r.status || "absent", (r.at || "").slice(11, 19), r.method || ""])]
        .map(r => r.map(cell).join(",")).join("\r\n") + "\r\n";
      return { session: publicSession(s), rows: rows(db, s) };
    }
    fail(404, "Not found.");
  };
})();
