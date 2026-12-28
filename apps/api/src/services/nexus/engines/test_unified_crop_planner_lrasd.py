import contextlib
import importlib
import io
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import numpy as np


def _ensure_cv2_available():
    """Use real cv2 when installed; otherwise provide a minimal numpy/PIL shim for offline test environments."""
    try:
        import cv2  # noqa: F401
        return True
    except ModuleNotFoundError:
        from PIL import Image

        cv2_stub = types.ModuleType("cv2")
        cv2_stub.IMREAD_COLOR = 1
        cv2_stub.COLOR_BGR2GRAY = 6
        cv2_stub.COLOR_BGR2RGB = 4
        cv2_stub.COLOR_BGR2HSV = 40
        cv2_stub.RETR_EXTERNAL = 0
        cv2_stub.CHAIN_APPROX_SIMPLE = 2
        cv2_stub.THRESH_BINARY = 0
        cv2_stub.MORPH_RECT = 0
        cv2_stub.INTER_AREA = 3
        cv2_stub.INTER_LINEAR = 1
        cv2_stub.data = types.SimpleNamespace(haarcascades="")

        def imdecode(buf, _flag):
            arr = np.asarray(buf, dtype=np.uint8)
            img = Image.open(io.BytesIO(arr.tobytes())).convert("RGB")
            rgb = np.asarray(img, dtype=np.uint8)
            return rgb[:, :, ::-1].copy()

        def cvtColor(img, code):
            if code == cv2_stub.COLOR_BGR2GRAY:
                if img.ndim == 2:
                    return img
                return (
                    0.114 * img[:, :, 0] + 0.587 * img[:, :, 1] + 0.299 * img[:, :, 2]
                ).astype(np.uint8)
            if code in (cv2_stub.COLOR_BGR2RGB, cv2_stub.COLOR_BGR2HSV):
                return img[:, :, ::-1].copy() if img.ndim == 3 else img
            return img

        def resize(img, dsize, **_kwargs):
            w, h = int(dsize[0]), int(dsize[1])
            pil_img = Image.fromarray(img)
            return np.asarray(pil_img.resize((w, h)), dtype=img.dtype)

        class _KalmanFilter:
            def __init__(self, dynam_params, measure_params):
                self.transitionMatrix = np.eye(dynam_params, dtype=np.float32)
                self.measurementMatrix = np.zeros((measure_params, dynam_params), dtype=np.float32)
                self.processNoiseCov = np.eye(dynam_params, dtype=np.float32)
                self.measurementNoiseCov = np.eye(measure_params, dtype=np.float32)
                self.statePre = np.zeros((dynam_params, 1), dtype=np.float32)
                self.statePost = np.zeros((dynam_params, 1), dtype=np.float32)
                self.errorCovPre = np.eye(dynam_params, dtype=np.float32)
                self.errorCovPost = np.eye(dynam_params, dtype=np.float32)

            def predict(self):
                return self.statePost

            def correct(self, measurement):
                self.statePost[: measurement.shape[0], 0] = measurement[:, 0]
                return self.statePost

        class _CascadeClassifier:
            def __init__(self, _path):
                pass

            def detectMultiScale(self, *_args, **_kwargs):
                return ()

        cv2_stub.imdecode = imdecode
        cv2_stub.cvtColor = cvtColor
        cv2_stub.resize = resize
        cv2_stub.GaussianBlur = lambda img, _k, _s: img
        cv2_stub.Canny = lambda img, _t1, _t2: np.zeros_like(img, dtype=np.uint8)
        cv2_stub.findContours = lambda *_args, **_kwargs: ([], None)
        cv2_stub.contourArea = lambda _cnt: 0.0
        cv2_stub.arcLength = lambda _cnt, _c: 0.0
        cv2_stub.approxPolyDP = lambda cnt, _e, _c: cnt
        cv2_stub.boundingRect = lambda _cnt: (0, 0, 0, 0)
        cv2_stub.absdiff = lambda a, b: np.abs(a.astype(np.int16) - b.astype(np.int16)).astype(np.uint8)
        cv2_stub.threshold = lambda img, t, m, _type: (t, np.where(img > t, m, 0).astype(np.uint8))
        cv2_stub.inRange = lambda img, _lo, _hi: np.zeros(img.shape[:2], dtype=np.uint8)
        cv2_stub.getStructuringElement = lambda _shape, ksize: np.ones(ksize, dtype=np.uint8)
        cv2_stub.dilate = lambda img, _k, iterations=1: img
        cv2_stub.bitwise_and = lambda a, b: np.bitwise_and(a, b)
        cv2_stub.bitwise_not = lambda a: np.bitwise_not(a)
        cv2_stub.rectangle = lambda img, *_args, **_kwargs: img
        cv2_stub.moments = lambda _cnt: {"m00": 0.0, "m10": 0.0, "m01": 0.0}
        cv2_stub.KalmanFilter = _KalmanFilter
        cv2_stub.CascadeClassifier = _CascadeClassifier

        sys.modules["cv2"] = cv2_stub
        return False


HAS_REAL_CV2 = _ensure_cv2_available()

ENGINES_DIR = Path(__file__).resolve().parent
if str(ENGINES_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINES_DIR))

import unified_crop_planner as ucp  # noqa: E402


def _write_two_speaker_pgm(path: Path, width: int = 320, height: int = 180) -> None:
    """Write a grayscale PGM image: left speaker region dark (20), right speaker region bright (220)."""
    frame = np.full((height, width), 100, dtype=np.uint8)
    frame[:, : width // 2] = 20
    frame[:, width // 2 :] = 220
    header = f"P5\n{width} {height}\n255\n".encode("ascii")
    path.write_bytes(header + frame.tobytes())


class _FakeOnnxInput:
    def __init__(self, name: str, shape):
        self.name = name
        self.shape = shape


class UnifiedCropPlannerLrasdTests(unittest.TestCase):
    def test_default_backend_is_mar_when_unset(self):
        env = {
            k: v
            for k, v in os.environ.items()
            if k not in ("EXCERPT_ASD_BACKEND", "EXCERPT_LRASD_MODEL_PATH")
        }
        with mock.patch.dict(os.environ, env, clear=True):
            reloaded = importlib.reload(ucp)
            self.assertEqual(reloaded.get_active_asd_backend(), "mar")
            self.assertIsNone(reloaded._LRASD_SESSION)

    def test_run_lrasd_window_inference_shapes_and_zero_audio_fallback(self):
        recorded_feeds = []

        class _FakeSession:
            def get_inputs(self):
                return [
                    _FakeOnnxInput("input_visual", [1, 25, 112, 112]),
                    _FakeOnnxInput("input_audio", [1, 100, 13]),
                ]

            def run(self, _output_names, feed_dict):
                recorded_feeds.append(feed_dict)
                return [np.array([[2.5]], dtype=np.float32)]

        crops = [np.full((112, 112), 180, dtype=np.uint8) for _ in range(5)]
        score = ucp.run_lrasd_window_inference(_FakeSession(), crops, audio_mfcc=None)

        self.assertEqual(len(recorded_feeds), 1)
        vis = recorded_feeds[0]["input_visual"]
        aud = recorded_feeds[0]["input_audio"]
        self.assertEqual(vis.shape, (1, 25, 112, 112))
        self.assertEqual(vis.dtype, np.float32)
        self.assertEqual(aud.shape, (1, 100, 13))
        self.assertEqual(aud.dtype, np.float32)
        self.assertTrue(np.all(aud == 0.0))
        self.assertGreater(score, 0.85)
        self.assertLessEqual(score, 1.0)

    def test_generate_crop_plan_lrasd_selects_speaker_2_with_equal_area_and_zero_mar(self):
        seen_visual_shapes = []
        seen_audio_shapes = []

        class _Speaker2Session:
            def get_inputs(self):
                return [
                    _FakeOnnxInput("input_visual", [1, 25, 112, 112]),
                    _FakeOnnxInput("input_audio", [1, 100, 13]),
                ]

            def run(self, _output_names, feed_dict):
                vis = feed_dict["input_visual"]
                aud = feed_dict["input_audio"]
                seen_visual_shapes.append(tuple(vis.shape))
                seen_audio_shapes.append(tuple(aud.shape))
                # Speaker 1 crop is dark (~20), Speaker 2 crop is bright (~220).
                mean_val = float(np.mean(vis))
                # Handle both [0..255] or normalized [-1..1]/[0..1] visual scaling.
                is_bright = mean_val > 0.0 if np.min(vis) < 0 else (mean_val > 0.5 if np.max(vis) <= 1.0 else mean_val > 120.0)
                logit = 3.0 if is_bright else -3.0
                return [np.array([[logit]], dtype=np.float32)]

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = Path(tmpdir)
            frames_dir = tmp_path / "frames"
            frames_dir.mkdir()
            for i in range(6):
                _write_two_speaker_pgm(frames_dir / f"frame_{i:04d}.pgm")

            dummy_cascade = tmp_path / "haarcascade.xml"
            dummy_cascade.write_text("<opencv_storage/>", encoding="utf-8")

            equal_faces = [
                {
                    "cx": 0.25,
                    "cy": 0.5,
                    "area": 0.08,
                    "confidence": 0.9,
                    "bbox": [0.15, 0.25, 0.35, 0.75],
                },
                {
                    "cx": 0.75,
                    "cy": 0.5,
                    "area": 0.08,
                    "confidence": 0.9,
                    "bbox": [0.65, 0.25, 0.85, 0.75],
                },
            ]

            with mock.patch.dict(os.environ, {"OPENCV_FACE_CASCADE": str(dummy_cascade)}):
                with mock.patch.object(ucp, "_FACE_MESH_AVAILABLE", False), \
                     mock.patch.object(ucp, "_MEDIAPIPE_AVAILABLE", False), \
                     mock.patch.object(ucp, "_LRASD_SESSION", _Speaker2Session()), \
                     mock.patch.object(ucp, "detect_faces_haar", return_value=(equal_faces, [0.0, 0.0])):
                    stdout_buf = io.StringIO()
                    stderr_buf = io.StringIO()
                    with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
                        result = ucp.generate_crop_plan(frames_dir, duration=2.0)

        self.assertEqual(stdout_buf.getvalue(), "")
        self.assertEqual(result["status"], "success")
        self.assertEqual(result["stats"]["asd_backend"], "lrasd")
        self.assertFalse(result["stats"]["asd_fallback_used"])
        self.assertGreaterEqual(len(seen_visual_shapes), 2)
        self.assertTrue(all(s == (1, 25, 112, 112) for s in seen_visual_shapes))
        self.assertTrue(all(s == (1, 100, 13) for s in seen_audio_shapes))

        # Speaker 2 (cx=0.75, track=2) must win ScenePlanner selection over Speaker 1 (cx=0.25)
        selected_xs = [f["regions"][0]["x"] for f in result["frames_data"]]
        self.assertTrue(all(x > 0.65 for x in selected_xs), f"Expected speaker 2 (x>0.65), got {selected_xs}")

    def test_lrasd_runtime_error_falls_back_to_mar_and_keeps_stdout_clean(self):
        class _FailingSession:
            def get_inputs(self):
                return [
                    _FakeOnnxInput("input_visual", [1, 25, 112, 112]),
                    _FakeOnnxInput("input_audio", [1, 100, 13]),
                ]

            def run(self, _output_names, _feed_dict):
                raise RuntimeError("ONNX inference failure")

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = Path(tmpdir)
            frames_dir = tmp_path / "frames"
            frames_dir.mkdir()
            for i in range(4):
                _write_two_speaker_pgm(frames_dir / f"frame_{i:04d}.pgm")

            dummy_cascade = tmp_path / "haarcascade.xml"
            dummy_cascade.write_text("<opencv_storage/>", encoding="utf-8")

            equal_faces = [
                {
                    "cx": 0.25,
                    "cy": 0.5,
                    "area": 0.08,
                    "confidence": 0.9,
                    "bbox": [0.15, 0.25, 0.35, 0.75],
                },
                {
                    "cx": 0.75,
                    "cy": 0.5,
                    "area": 0.08,
                    "confidence": 0.9,
                    "bbox": [0.65, 0.25, 0.85, 0.75],
                },
            ]

            with mock.patch.dict(os.environ, {"OPENCV_FACE_CASCADE": str(dummy_cascade)}):
                with mock.patch.object(ucp, "_FACE_MESH_AVAILABLE", False), \
                     mock.patch.object(ucp, "_MEDIAPIPE_AVAILABLE", False), \
                     mock.patch.object(ucp, "_LRASD_SESSION", _FailingSession()), \
                     mock.patch.object(ucp, "detect_faces_haar", return_value=(equal_faces, [0.0, 0.0])), \
                     mock.patch.object(sys, "argv", ["unified_crop_planner.py", "--frames", str(frames_dir), "--duration", "1.5"]):
                    stdout_buf = io.StringIO()
                    stderr_buf = io.StringIO()
                    with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
                        ucp.main()

        parsed = json.loads(stdout_buf.getvalue().strip())
        self.assertEqual(parsed["status"], "success")
        self.assertTrue(parsed["stats"]["asd_fallback_used"])
        self.assertEqual(parsed["stats"]["asd_backend"], "mar")
        stderr_lower = stderr_buf.getvalue().lower()
        self.assertTrue(
            "lr-asd" in stderr_lower or "lrasd" in stderr_lower or "onnx" in stderr_lower,
            f"Expected LR-ASD fallback warning on stderr, got: {stderr_buf.getvalue()!r}",
        )


if __name__ == "__main__":
    unittest.main()
