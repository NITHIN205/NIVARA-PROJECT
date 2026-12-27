# pothole.onnx

Pothole detector used by the camera AI in Drive mode (`js/pothole-camera.js`). It runs in the visitor's browser.

- **From:** https://github.com/sushant758/Pothole-Detection-Project (`model/pothole_best.onnx`, unchanged)
- **Model:** Ultralytics YOLO26n, fine-tuned for one class, "pothole". 640 × 640 input.
- **Licence:** AGPL-3.0 (stated in the model file, https://ultralytics.com/license)
- **Trained on:** RDD2022 India (CC BY-SA 4.0), "Pothole Detection in Indian Roads" (Roboflow Universe), and a Kaggle pothole dataset
- **Author's validation result:** precision 0.84, recall 0.70, mAP50 0.80 on 880 images

`../video/pothole-sample.mp4` is from https://github.com/moetohfe/pothole-vision (MIT), slowed down and re-encoded.
