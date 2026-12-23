# Face attendance

Students look at one shared laptop, turn their head when asked, and get marked present. Everything runs on that laptop. After the first install it works without internet.

## Start it

You need Python 3.10 or newer and a webcam.

- **Windows:** unzip the folder, then double-click `start_windows.bat`.
- **Mac or Linux:** run `sh start_mac_linux.sh` in the folder.

The first start downloads the libraries. Then your browser opens http://localhost:8000. Allow the camera when it asks.

## Use it

1. Create a teacher PIN.
2. In **Students**, add each person: name, ID number, their agreement, then a face scan.
3. In **Classes**, start a class. The scanner opens and the teacher pages lock.
4. Each student looks at the camera and follows two head-turn prompts.
5. Choose **Teacher**, enter the PIN, and end the class. Open its register to correct marks or download a CSV.

Forgot the PIN? Stop the app and run `.venv\Scripts\python app.py --reset-pin` (Mac/Linux: `.venv/bin/python app.py --reset-pin`).

## How it works

1. **Find the face.** YuNet finds the face and the position of the eyes and nose.
2. **Recognise it.** SFace turns the face into 128 numbers, a faceprint. The app compares it with every saved faceprint using cosine similarity. A match needs 0.50 or more and a clear lead over the second-best student.
3. **Check it's a live person.** The app asks for two head turns in a random order. In a real turn the nose moves relative to the eyes. In a flat photo it doesn't. The face must stay the same person throughout. Three wrong turns block that student for the class, and the teacher marks them by hand.
4. **Record it.** SQLite allows one mark per student per class.

| File | Job |
|---|---|
| `face.py` | Face detection, faceprints, head direction |
| `scan.py` | Attendance and enrolment steps, with tunable settings at the top |
| `db.py` | Storage |
| `app.py` | Web server, PIN, CSV |
| `static/` | The screens |

## Limits

- **Video replay.** A video of the right person turning their head can sometimes pass, and someone picking clips to match the prompts could pass. Stopping that needs a depth or infrared camera, or a trained anti-spoofing model.
- **Lookalikes.** Identical twins may be confused.
- **Lighting.** Strong backlight and very dark rooms cause misses.
- **Privacy.** Faceprints are biometric data. They are stored unencrypted in `attendance.db`, so protect that file. Get each person's agreement, offer a non-face option (the teacher can mark by hand), and delete the data when the demo ends.

## Credits

YuNet (MIT) and SFace (Apache 2.0) come from the OpenCV Zoo. The font is Schibsted Grotesk (SIL OFL).
