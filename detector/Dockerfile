# Gundil NVR person detector (docker compose service "detector").
# GPU=0 (default): ONNX Runtime on the CPU.
# GPU=1: ONNX Runtime with CUDA for NVIDIA GPUs (CUDA and cuDNN come as pip
#        packages, about 2 GB more); the host needs the NVIDIA driver and the
#        NVIDIA Container Toolkit (see docker-compose.gpu.yml).
#        Pinned to CUDA 12 so that older GPUs work too: ONNX Runtime 1.22.0
#        (kernels for sm_60-sm_90 + PTX) and cuDNN 9.10.2, the last cuDNN that
#        supports Pascal (GTX 10xx, Quadro P). ONNX Runtime 1.27+ uses CUDA 13,
#        which fails on Pascal ("CUBLAS failure 8").
FROM python:3.12-slim
ARG GPU=0
WORKDIR /app
COPY requirements.txt fetch_model.py ./
RUN pip install --no-cache-dir -r requirements.txt \
 && if [ "$GPU" = 1 ]; then pip install --no-cache-dir "onnxruntime-gpu[cuda,cudnn]==1.22.0" "nvidia-cudnn-cu12==9.10.2.21"; \
    else pip install --no-cache-dir onnxruntime==1.32.0; fi \
 && python fetch_model.py /app/model \
 && useradd --system --create-home detector
COPY detector.py ./
USER detector
ENV PYTHONUNBUFFERED=1 MODEL_PATH=/app/model/yolox_nano.onnx
CMD ["python", "detector.py"]
