# Colab Track B: LR-ASD ONNX Export & CPU/GPU Benchmark

Verified live on Google Colab (`Tesla T4 15 GB`, `Python 3.13.18`) using `Junhua-Liao/LR-ASD` (`weight/finetuning_TalkSet.model`, `836,640` params / `0.84M`, MIT license).

## Verified Benchmark Results (`1s` clip = `25` frames `112x112` + `100x13` MFCC)

| Backend | Artifact Size | Latency / 1s Clip | Max Abs Diff vs PyTorch | Cosine Similarity |
|---|---:|---:|---:|---:|
| PyTorch Tesla T4 GPU | `3.43 MB` | **`9.32 ms`** | `0.00000` | `1.000000` |
| **FP32 ONNX (CPUExecutionProvider)** | **`3.36 MB`** | **`149.5 ms`** (6.7× faster than realtime) | **`0.00000`** | **`1.000000`** |
| INT8 Dynamic ONNX (CPUExecutionProvider) | `1.28 MB` | `850.1 ms` (5.7× slower on non-VNNI x86) | `0.05863` | `0.999598` |

## Key Engineering Finding
- **Use FP32 ONNX (`3.36 MB`), NOT dynamic INT8 ONNX**, for CPU-only laptops & standard x86 workers: FP32 is **5.7× faster** and numerically **identical** to PyTorch (`cosine = 1.000000`).
- **ONNX Export Fix Required:** TorchScript exports `audioEncoder/pool1/MaxPool` and `pool2/MaxPool` with 3D attrs (`[1, 1, 3]` kernel, `[1, 1, 2]` stride, 6-int pads) on a 4D NCHW tensor, causing `ShapeInferenceError`. Trim those 2 nodes' `kernel_shape`, `strides`, and `dilations` to 2D (`[-2:]`, `[1, 1]`) and `pads` to `[p[1], p[2], p[4], p[5]]` before loading in `onnxruntime`.

## Production Deployment Recommendation
- Keep **MediaPipe MAR + `AutoFlipKinematicEngine` (`minSpeakerSwitchHoldMs=1000`)** on `384 MB` Render Free dynos.
- Enable **FP32 `lr_asd_fp32_2d.onnx` (`3.36 MB`)** on dedicated/paid workers (`1536 MB+` RAM) or GPU laptops — roughly `~9 seconds` CPU total per 60s single-speaker clip.
