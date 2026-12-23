"use strict";
const app = document.getElementById("app");
const $ = (s, el = app) => el.querySelector(s);
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const day = t => new Date(t).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
const clock = t => t ? t.slice(11, 16) : "";
const word = s => s ? s[0].toUpperCase() + s.slice(1) : "Absent";
const onWebsite = typeof localApi === "function";     // no Python server: everything runs in this page
let state = {}, stopView = () => {};

async function api(method, url, body, raw) {
  if (onWebsite) return localApi(method, url, body);
  let r;
  try {
    r = await fetch(url, { method, body: raw ? body : body && JSON.stringify(body), headers: body ? { "Content-Type": raw ? "image/jpeg" : "application/json" } : {} });
  } catch { throw Object.assign(new Error("The app has stopped. Start it again with python app.py."), { status: 0 }); }
  const data = await r.json().catch(() => null);
  if (!r.ok) {
    const msg = typeof data?.detail === "string" ? data.detail : "Check what you entered and try again.";
    throw Object.assign(new Error(msg), { status: r.status });
  }
  return data;
}
function toast(text) {
  const t = document.getElementById("toast");
  t.textContent = text; t.classList.add("on");
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove("on"), 3500);
}
const guard = fn => async e => {
  e?.preventDefault?.();
  try { await fn(e); } catch (err) { if (err.status === 401) return go(); toast(err.message); }
};
function confirmBox(title, text, yes) {
  return new Promise(done => {
    const d = document.createElement("dialog");
    d.innerHTML = `<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="acts"><button value="y">${esc(yes)}</button><button class="plain" value="">Cancel</button></div>`;
    d.addEventListener("click", e => { if (e.target.tagName === "BUTTON") d.close(e.target.value); });
    d.addEventListener("close", () => { d.remove(); done(d.returnValue === "y"); });
    document.body.append(d); d.showModal();
  });
}

/* ---------- camera ---------- */
async function camera(host, url, onView) {
  // Sends one frame at a time and passes each answer to onView. Returns a stop function.
  const cam = document.createElement("div");
  cam.className = "cam"; cam.innerHTML = `<video muted playsinline aria-label="Live camera"></video><div class="box" hidden></div>`;
  host.replaceChildren(cam);
  const video = $("video", cam), box = $(".box", cam);
  let on = true, stream;
  const stop = () => { on = false; stream?.getTracks().forEach(t => t.stop()); };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 960 }, facingMode: "user" }, audio: false });
  } catch (e) {
    const why = e.name === "NotAllowedError" ? "Camera access is blocked. Allow it from the icon in the address bar, then reload."
      : e.name === "NotReadableError" ? "Another app is using the camera. Close it, then reload."
      : "No camera was found. Connect one, then reload.";
    onView({ state: "error", text: "Camera is off", detail: why }); return { cam, stop };
  }
  if (!on) { stop(); return { cam, stop }; }
  video.srcObject = stream; await video.play().catch(() => {});
  if (onWebsite) {
    try { await Engine.load(f => on && onView({ state: "loading", text: "Getting ready", detail: f < 1 ? `Downloading the face models, ${Math.round(f * 100)}%` : "Starting the face models" })); }
    catch (e) { onView({ state: "error", text: "Can't scan yet", detail: e.message }); return { cam, stop }; }
    if (!on) return { cam, stop };
  }
  const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d", { willReadFrequently: true });
  (async () => {
    while (on) {
      const t0 = performance.now();
      if (video.videoWidth && url()) {
        // crop to the 4:3 area the person sees, so the outline lines up
        const vw = video.videoWidth, vh = video.videoHeight, w = Math.min(vw, vh * 4 / 3), h = Math.min(vh, vw * 3 / 4);
        canvas.width = 640; canvas.height = 480;
        ctx.drawImage(video, (vw - w) / 2, (vh - h) / 2, w, h, 0, 0, 640, 480);
        const blob = onWebsite ? canvas : await new Promise(r => canvas.toBlob(r, "image/jpeg", .88));
        const target = url();
        try {
          const v = await api("POST", target, blob, true);
          if (!on) return;
          box.hidden = !v.box;
          if (v.box) {
            const [x, y, bw, bh] = v.box;
            Object.assign(box.style, { left: (1 - x - bw) * 100 + "%", top: y * 100 + "%", width: bw * 100 + "%", height: bh * 100 + "%" });
          }
          await onView(v);
        } catch (e) {
          if (!on) return;
          await onView({ state: "error", text: "Scanning paused", detail: e.message, status: e.status });
          await new Promise(r => setTimeout(r, 1500));
        }
      }
      await new Promise(r => setTimeout(r, Math.max(20, 110 - (performance.now() - t0))));
    }
  })();
  return { cam, stop };
}

/* ---------- PIN ---------- */
function gate() {
  const first = !state.has_pin;
  app.innerHTML = `<form class="gate"><h1>${first ? "Create a teacher PIN" : "Enter the teacher PIN"}</h1>
    <p class="soft">${first ? "The PIN protects the student list and the attendance records. Use 4 to 12 digits, and write it down." + (onWebsite ? " Faces and records are saved only in this browser. Nothing is uploaded." : "") : "The PIN opens the student list and the attendance records."}</p>
    <label>PIN<input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,12}" title="4 to 12 digits" required autofocus autocomplete="off"></label>
    <div class="error" role="alert"></div>
    <button>${first ? "Create PIN" : "Open"}</button>
    ${!first && state.session ? `<a class="button plain" href="#scanner">Back to scanner</a>` : ""}</form>`;
  $("input").focus();
  $("form").onsubmit = async e => {
    e.preventDefault();
    try {
      await api("POST", first ? "/api/pin" : "/api/login", { pin: e.target.pin.value });
      if (location.hash === "#scanner" || location.hash === "#teacher") location.hash = "#classes";
      await go();
    } catch (err) { $(".error").textContent = err.message; e.target.pin.select(); }
  };
}

/* ---------- teacher shell ---------- */
function shell(page, html) {
  app.innerHTML = `<header class="top"><b>Face attendance</b><nav>
    <a href="#classes" ${page === "classes" ? 'aria-current="page"' : ""}>Classes</a>
    <a href="#students" ${page === "students" ? 'aria-current="page"' : ""}>Students</a></nav>
    <button id="lock">Lock</button></header><main>${html}</main>`;
  $("#lock").onclick = guard(async () => { await api("POST", "/api/lock"); await go(); });
}
const openScanner = guard(async () => { await api("POST", "/api/lock"); location.hash = "#scanner"; });

async function classes() {
  const { sessions, students } = await api("GET", "/api/sessions");
  const live = sessions.find(s => !s.ended_at);
  shell("classes", `
    ${live ? `<section class="open"><h1>${esc(live.title)} is open</h1>
      <p class="soft">${live.present} of ${students} marked. Started at ${clock(live.started_at)}.</p>
      <div class="acts"><button id="scan">Open scanner</button><a class="button plain" href="#class/${live.id}">View register</a><button class="plain danger" id="end">End class</button></div></section>` : ""}
    <div class="cols"><section><div class="head"><h2>Past classes</h2></div>
      ${sessions.some(s => s.ended_at) ? `<table class="register"><thead><tr><th>Class</th><th>Date</th><th>Marked</th></tr></thead><tbody>
        ${sessions.filter(s => s.ended_at).map(s => `<tr><td class="name"><a href="#class/${s.id}">${esc(s.title)}</a></td><td>${day(s.started_at)}</td><td>${s.present} of ${students}</td></tr>`).join("")}</tbody></table>`
        : `<div class="empty">Finished classes appear here, each with its register.</div>`}</section>
    <section><h2 style="margin-bottom:18px">Start a class</h2>
      ${students ? `<form><label>Class name<input name="title" maxlength="80" required placeholder="CS F111, Lecture 12"></label>
        <label>Mark late after (minutes)<input name="late" type="number" min="0" max="600" placeholder="Leave empty for no late mark"></label>
        <button>Start class</button>${live ? `<p class="soft" style="margin-top:12px">This ends ${esc(live.title)}.</p>` : ""}</form>`
        : `<p style="margin-bottom:18px">Add your students first, so the scanner has faces to recognise.</p><a class="button" href="#students">Add students</a>`}
    </section></div>`);
  if (live) {
    $("#scan").onclick = openScanner;
    $("#end").onclick = guard(async () => {
      if (await confirmBox(`End ${live.title}?`, "The scanner stops, and anyone not marked is absent. You can still correct the register by hand.", "End class")) {
        await api("POST", `/api/sessions/${live.id}/end`); toast("Class ended"); go();
      }
    });
  }
  const f = $("form");
  if (f) f.onsubmit = guard(async () => {
    await api("POST", "/api/sessions", { title: f.title.value, late_after: f.late.value === "" ? null : +f.late.value });
    await openScanner();
  });
}

async function classPage(id) {
  const { session: s, rows } = await api("GET", `/api/sessions/${id}`);
  const count = k => rows.filter(r => (r.status || "absent") === k).length;
  shell("classes", `<div class="head"><div><h1>${esc(s.title)}</h1>
      <p class="soft">${day(s.started_at)}, ${clock(s.started_at)}${s.ended_at ? " to " + clock(s.ended_at) : ", still open"}. ${count("present")} present, ${count("late")} late, ${count("absent")} absent.</p></div>
      <button id="csv">Download CSV</button></div>
    <div class="wide"><table class="register"><thead><tr><th class="id">ID number</th><th>Name</th><th>Status</th><th>Time</th><th>Marked by</th><th></th></tr></thead><tbody>
    ${rows.map(r => `<tr><td class="id">${esc(r.roll)}</td><td class="name">${esc(r.name)}</td><td class="${r.status || "absent"}">${word(r.status)}</td><td>${clock(r.at)}</td><td>${esc(r.method === "face" ? "Face" : r.method === "teacher" ? "Teacher" : "")}</td>
      <td class="act"><button class="plain ${r.status ? "danger" : ""}" data-id="${r.id}" data-on="${r.status ? 1 : ""}">${r.status ? "Remove mark" : "Mark present"}</button></td></tr>`).join("")}
    </tbody></table></div>`);
  $("#csv").onclick = guard(async () => {
    const url = `/api/sessions/${s.id}/csv`, a = document.createElement("a");
    a.href = onWebsite ? URL.createObjectURL(new Blob(["\ufeff" + await api("GET", url)], { type: "text/csv" })) : url;
    a.download = `attendance_${s.started_at.slice(0, 10)}_${s.id}.csv`;
    a.click();
  });
  app.querySelectorAll("[data-id]").forEach(b => b.onclick = guard(async () => {
    await api(b.dataset.on ? "DELETE" : "PUT", `/api/sessions/${s.id}/marks/${b.dataset.id}`); await classPage(id);
  }));
}

async function students() {
  const list = await api("GET", "/api/students");
  shell("students", `<div class="cols"><section><div class="head"><h1>Students</h1><span class="soft">${list.length} added</span></div>
    ${list.length ? `<table class="register"><thead><tr><th class="id">ID number</th><th>Name</th><th></th></tr></thead><tbody>${list.map(s => `<tr><td class="id">${esc(s.roll)}</td><td class="name">${esc(s.name)}</td>
      <td class="act"><button class="plain" data-re="${s.id}">Rescan</button><button class="plain danger" data-del="${s.id}">Delete</button></td></tr>`).join("")}</tbody></table>`
      : `<div class="empty">No students yet. Add the first one with the form.</div>`}</section>
    <section id="panel"><h2 style="margin-bottom:18px">Add a student</h2><form>
      <label>Name<input name="name" maxlength="80" required autocomplete="off"></label>
      <label>ID number<input name="roll" maxlength="40" required autocomplete="off"></label>
      <label class="check"><input type="checkbox" name="consent" required><span>The student agrees to have their face scanned. The app stores a numeric faceprint ${onWebsite ? "in this browser" : "on this computer"}, not a photo. Deleting the student erases it.</span></label>
      <div class="error" role="alert"></div><button>Scan face</button></form></section></div>`);
  const scan = async ({ id }, name) => {
    $("#panel").innerHTML = `<h2>${esc(name)}</h2><div id="cam" style="margin:14px 0"></div><p id="say" aria-live="polite" style="font-size:21px;font-weight:700;min-height:2.9em">Starting camera</p><div class="bar"><i></i></div><button class="plain" id="cancel" style="margin-top:14px">Cancel</button>`;
    $("#cancel").onclick = () => go();
    $("#panel").scrollIntoView({ block: "nearest" });
    let gone = false, cam;
    stopView = () => { gone = true; cam?.stop(); };
    cam = await camera($("#cam"), () => `/api/scan/${id}/frame`, v => {
      const say = $("#say"); if (gone || !say) return;
      const text = v.detail ? `${v.text}. ${v.detail}` : v.text;
      if (say.textContent !== text) say.textContent = text;
      if (v.progress != null) $(".bar i").style.width = v.progress * 100 + "%";
      if (v.state === "saved") { cam?.stop(); gone = true; toast(v.text); go(); }
      if (v.state === "duplicate") { cam?.stop(); gone = true; $(".bar").hidden = true; $("#cancel").textContent = "Back to form"; }
    });
    if (gone) cam.stop();
  };
  const f = $("form");
  f.onsubmit = async e => {
    e.preventDefault();
    try { await scan(await api("POST", "/api/students", { name: f.name.value, roll: f.roll.value, consent: f.consent.checked }), f.name.value); }
    catch (err) { if (err.status === 401) return go(); const x = $(".error"); if (x) x.textContent = err.message; else toast(err.message); }
  };
  app.querySelectorAll("[data-re]").forEach(b => b.onclick = guard(async () => { stopView(); await scan(await api("POST", `/api/students/${b.dataset.re}/rescan`), list.find(s => s.id == b.dataset.re).name); }));
  app.querySelectorAll("[data-del]").forEach(b => b.onclick = guard(async () => {
    const s = list.find(s => s.id == b.dataset.del);
    if (await confirmBox(`Delete ${s.name}?`, "This erases their faceprint and all their attendance records. It can't be undone.", "Delete student")) { await api("DELETE", `/api/students/${s.id}`); toast("Student deleted"); go(); }
  }));
}

/* ---------- scanner ---------- */
const arrow = d => `<svg viewBox="0 0 100 100" fill="none" stroke="currentColor" stroke-width="13" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d === "left" ? '<path d="M88 50H14M44 18 12 50l32 32"/>' : '<path d="M12 50h74M56 18l32 32-32 32"/>'}</svg>`;

async function scanner() {
  document.getElementById("toast").classList.remove("on");
  if (!state.session) { location.hash = "#classes"; return go(); }
  app.innerHTML = `<div class="kiosk"><main class="stage" style="max-width:none;margin:0"><div class="say" aria-live="assertive"><strong>Starting camera</strong><span></span></div><div id="cam" style="width:100%;display:grid;place-items:center"></div></main>
    <aside class="side"><header><h2>${esc(state.session.title)}</h2><p class="soft" id="count"></p></header><div class="list"><table class="register"><tbody></tbody></table></div><footer><a class="button plain" href="#teacher">Teacher</a></footer></aside></div>`;
  let key = null, seen = new Set(), firstLoad = true, gone = false, cam;
  stopView = () => { gone = true; cam?.stop(); };
  const refresh = async () => {
    const d = await api("GET", "/api/live");
    if (gone) return;
    if (!d.session) { state.session = null; location.hash = "#teacher"; return; }
    const marked = d.rows.filter(r => r.status).sort((a, b) => b.at.localeCompare(a.at));
    $("#count").textContent = marked.length ? `${marked.length} of ${d.total} marked` : `Nobody marked yet. ${d.total} in the list.`;
    $("tbody").innerHTML = marked.map(r => `<tr class="${!firstLoad && !seen.has(r.roll) ? "fresh" : ""}"><td class="id">${clock(r.at)}</td><td class="name">${esc(r.name)}</td><td class="${r.status}">${word(r.status)}</td></tr>`).join("");
    seen = new Set(marked.map(r => r.roll)); firstLoad = false;
  };
  const begin = async () => { key = (await api("POST", "/api/scan")).id; };
  const show = v => {
    const k = $(".kiosk"); if (!k) return;
    k.dataset.state = v.state;
    const put = (el, t) => { if (el.textContent !== t) el.textContent = t; };
    put($(".say strong"), v.text);
    put($(".say span"), v.detail || (v.state === "challenge" ? `Turn ${Math.min(v.step, v.steps)} of ${v.steps}` : ""));
    const c = $(".cam"); if (!c) return;
    let e = $(".edge", c);
    if (v.want === "left" || v.want === "right") {
      if (!e || !e.classList.contains(v.want)) { e?.remove(); c.insertAdjacentHTML("beforeend", `<div class="edge ${v.want}"><i></i>${arrow(v.want)}</div>`); e = $(".edge", c); }
      $("i", e).style.height = v.progress * 100 + "%";
    } else e?.remove();
  };
  await refresh(); await begin();
  if (gone) return;
  cam = await camera($("#cam"), () => key && `/api/scan/${key}/frame`, async v => {
    if (gone) return;
    show(v);
    if (v.status === 404) return begin().catch(() => {});
    if (v.status === 409) return refresh();
    if (["marked", "already", "unknown"].includes(v.state)) {
      if (v.state === "marked") await refresh();
      await new Promise(r => setTimeout(r, v.state === "unknown" ? 3500 : 2600));
      if (!gone) await begin();
    }
  });
  if (gone) cam.stop();
}

/* ---------- routes ---------- */
async function go() {
  stopView(); stopView = () => {};
  try {
    state = await api("GET", "/api/state");
    const h = location.hash.slice(1);
    if (!state.has_pin) return gate();
    if (h === "scanner" && state.session) return await scanner();
    if (!state.teacher) return gate();
    if (h === "students") return await students();
    if (h.startsWith("class/")) return await classPage(+h.slice(6));
    return await classes();
  } catch (e) {
    if (e.status === 401) { state.teacher = false; return gate(); }
    app.innerHTML = `<div class="gate"><h1>Something stopped</h1><p>${esc(e.message)}</p><button onclick="location.reload()">Reload</button></div>`;
  }
}
addEventListener("hashchange", go);
go();
if (onWebsite) Engine.load().catch(() => {});   // start downloading early; errors show when the camera opens
