import sys
import unittest
from pathlib import Path

import numpy as np

ENGINES_DIR = Path(__file__).resolve().parent
if str(ENGINES_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINES_DIR))

import test_unified_crop_planner_lrasd as base_test  # noqa: F401, E402
import unified_crop_planner as ucp  # noqa: E402


class _FakeInput:
    def __init__(self, name: str, shape):
        self.name = name
        self.shape = shape


class UnifiedCropPlannerChallengerRegressionTests(unittest.TestCase):
    def test_score_tracks_lrasd_rank5_dynamic_temporal_does_not_collapse_window_to_one_frame(self):
        seen_shapes = []

        class _Rank5DynamicTemporalSession:
            def get_inputs(self):
                return [
                    _FakeInput("input_visual", [1, 1, "T", 112, 112]),
                    _FakeInput("input_audio", [1, "AT", 13]),
                ]

            def run(self, _output_names, feed_dict):
                seen_shapes.append(tuple(feed_dict["input_visual"].shape))
                return [np.array([[1.5]], dtype=np.float32)]

        crops = [np.full((112, 112), 120, dtype=np.uint8) for _ in range(10)]
        track_crops = {1: [(i, i * 0.04, crops[i]) for i in range(10)]}

        ucp.score_tracks_lrasd(track_crops, audio_path=None, session=_Rank5DynamicTemporalSession())

        # A 10-frame track with default window size 25 should execute in 1 temporal window, not 10 single-frame calls.
        self.assertEqual(seen_shapes, [(1, 1, 10, 112, 112)])


if __name__ == "__main__":
    unittest.main()
