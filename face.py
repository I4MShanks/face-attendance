"""Face engine: finds faces, turns them into faceprints, and reads head direction.

Both models run on this computer's CPU. No image is saved or sent anywhere.
"""
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

MODELS = Path(__file__).parent / "docs" / "models"
WORK_WIDTH = 640


class PhotoError(ValueError):
    """The image can't be used."""


@dataclass
class Face:
    box: tuple          # x, y, w, h as fractions of the frame
    width_px: float     # face width in the 640-px working image
    turn: float         # head turn: 0 = facing the camera, + = the person's own left
    row: np.ndarray     # raw detector output, needed for alignment
    image: np.ndarray


class FaceEngine:
    def __init__(self):
        self._det = cv2.FaceDetectorYN.create(str(MODELS / "detector.onnx"), "", (320, 320), 0.8, 0.3, 50)
        self._rec = cv2.FaceRecognizerSF.create(str(MODELS / "recogniser.onnx"), "")

    def faces(self, jpeg: bytes) -> list[Face]:
        img = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR) if jpeg else None
        if img is None:
            raise PhotoError("That image couldn't be read.")
        h, w = img.shape[:2]
        if w != WORK_WIDTH:
            img = cv2.resize(img, (WORK_WIDTH, max(1, round(h * WORK_WIDTH / w))))
            h, w = img.shape[:2]
        self._det.setInputSize((w, h))
        _, rows = self._det.detect(img)
        out = []
        for r in rows if rows is not None else []:
            out.append(Face((float(r[0] / w), float(r[1] / h), float(r[2] / w), float(r[3] / h)),
                            float(r[2]), head_turn(r), r, img))
        return sorted(out, key=lambda f: -f.width_px)

    def faceprint(self, face: Face) -> np.ndarray:
        crop = self._rec.alignCrop(face.image, face.row)
        v = self._rec.feature(crop).flatten().astype("float32")
        return v / np.linalg.norm(v)


def head_turn(r) -> float:
    """How far the nose sits from the midpoint of the eyes, relative to eye spacing.

    Measured along the line between the eyes, so tilting the head doesn't count.
    A flat photo keeps almost the same value however it is moved or tilted.
    """
    a, b, nose = np.array(r[4:6]), np.array(r[6:8]), np.array(r[8:10])   # left-in-image eye first
    if a[0] > b[0]:
        a, b = b, a
    axis = b - a
    d = float(np.dot(axis, axis))
    return float(np.dot(nose - (a + b) / 2, axis) / d) if d > 1 else 0.0
